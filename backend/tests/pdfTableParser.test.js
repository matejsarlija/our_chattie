'use strict';

const fs = require('node:fs');
const path = require('node:path');
const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js');
const { buildAnalysisMessages } = require('../court-analysis/extraction/prompts');
const { getExtractionTaskType } = require('../court-analysis/extraction/documentAnalyzer');
const { inspectPdfBuffer } = require('../court-analysis/extraction/pdfText');
const { parsePdfTableBlocks, formatTableRow } = require('../court-analysis/extraction/pdfTableParser');
const { buildRetrievalChunks } = require('../court-analysis/reasoning/retrieval/chunker');
const { resolveFactRetrievalChunkIds } = require('../court-analysis/reasoning/retrieval/factChunkResolver');
const { validateExtraction } = require('../court-analysis/reasoning/schema/extractionSchema');
const { applyGroundingToAnalysis } = require('../court-analysis/reasoning/ledger/grounding');

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'real-documents', '66124057408', 'entries', '19-ST-22013');
const diobeniPath = path.join(FIXTURE_DIR, 'Diobeni popis.pdf');
const finalAccountPath = path.join(FIXTURE_DIR, 'Završni račun.pdf');
const hasKerumFixtures = fs.existsSync(diobeniPath) && fs.existsSync(finalAccountPath);

function inspectFixture(filePath) {
    const name = path.basename(filePath);
    const inspected = fs.readFileSync(filePath);
    return inspectPdfBuffer(inspected, { fileName: name });
}

describe('pdfTableParser with unmocked pdf.js', () => {
    test('uses pdf.js viewport transforms for rotated and skewed text matrices', () => {
        expect(jest.isMockFunction(pdfjsLib.getDocument)).toBe(false);
        const transformed = pdfjsLib.Util.transform([0, 1, -1, 0, 792, 0], [1, 0.25, 0.1, 1, 100, 200]);
        expect(transformed[4]).toBe(592);
        expect(transformed[5]).toBe(100);
        expect(transformed.slice(0, 4).every(Number.isFinite)).toBe(true);
    });

    (hasKerumFixtures ? test : test.skip)('extracts all Diobeni creditors deterministically and leaves prose for LLM segments', async () => {
        const inspected = await inspectFixture(diobeniPath);
        const parsed = parsePdfTableBlocks(inspected);
        const lineItems = parsed.tableRows.filter((row) => row.rowKind === 'line_item');
        const totals = parsed.tableRows.filter((row) => row.rowKind !== 'line_item');

        expect(inspected.docLane).toBe('creditor_schedule');
        expect(inspected.pageSpans).toHaveLength(12);
        expect(lineItems).toHaveLength(201);
        expect(lineItems[0]).toMatchObject({ rbr: '1', creditor: 'Vodovod doo', oib: '89406825003' });
        expect(lineItems[0].quote).toContain('Vodovod doo');
        expect(parsed.normalizedText.slice(lineItems[0].sourceStartIndex, lineItems[0].sourceEndIndex)).toBe(lineItems[0].quote);
        expect(totals).toHaveLength(1);
        expect(totals[0].rowKind).toBe('total');
        expect(parsed.tableBlocks[0]).toMatchObject({ tableNumber: 'I', candidateRows: 201, alignedRows: 201, fallback: false });
        const invalidOibRows = parsed.tableRows.filter((row) => row.oibInvalid);
        expect(invalidOibRows).toEqual(expect.arrayContaining([
            expect.objectContaining({ rbr: '198', oib: null, oibInvalid: expect.any(String) }),
            expect.objectContaining({ rbr: '200', oib: null, oibInvalid: expect.any(String) }),
        ]));
        expect(parsed.retrievalSections.every((section) => section.tableNumber === 'I' && section.rowCount >= 15 && section.rowCount <= 20)).toBe(true);

        const chunks = buildRetrievalChunks(parsed.normalizedText, {
            docId: 'diobeni',
            tableSections: parsed.retrievalSections,
        });
        const tableChunks = chunks.filter((chunk) => chunk.metadata.tableNumber);
        expect(tableChunks).toHaveLength(parsed.retrievalSections.length);
        expect(tableChunks.every((chunk) => chunk.text === parsed.normalizedText.slice(chunk.metadata.startIndex, chunk.metadata.endIndex))).toBe(true);
        const facts = validateExtraction({ tableRows: parsed.tableRows }).value;
        const analysis = {
            documentParties: facts.documentParties,
            amounts: facts.amounts,
            propertyFlow: facts.propertyFlow,
            proceduralEvents: facts.proceduralEvents,
        };
        resolveFactRetrievalChunkIds(analysis, chunks, parsed.normalizedText);
        applyGroundingToAnalysis(analysis, parsed.normalizedText);
        const resolvedFacts = Object.values(analysis).flat();
        expect(resolvedFacts.every((fact) => fact.grounded === true)).toBe(true);
        for (const fact of resolvedFacts) {
            const evidenceChunk = chunks.find((chunk) => chunk.id === fact.sourceChunkId);
            expect(evidenceChunk).toBeDefined();
            expect(fact.sourceStartIndex).toBeGreaterThanOrEqual(0);
            expect(fact.sourceStartIndex).toBeLessThan(fact.sourceEndIndex);
            expect(fact.sourceEndIndex).toBeLessThanOrEqual(evidenceChunk.text.length);
            expect(evidenceChunk.text.slice(fact.sourceStartIndex, fact.sourceEndIndex)).toBe(fact.quote);
        }
        expect(parsed.llmText).toContain('Prijedlog završne diobe');
        expect(parsed.llmText).not.toContain('Vodovod doo');
    }, 30000);

    (hasKerumFixtures ? test : test.skip)('keeps Završni račun table blocks separate from narrative pages', async () => {
        const inspected = await inspectFixture(finalAccountPath);
        const parsed = parsePdfTableBlocks(inspected);
        const blocksByNumber = new Map(parsed.tableBlocks.map((block) => [block.tableNumber, block]));

        expect(inspected.docLane).toBe('creditor_schedule');
        expect([...blocksByNumber.keys()]).toEqual(['I', 'II', 'III', 'IV']);
        expect(blocksByNumber.get('I')).toMatchObject({ candidateRows: 26, alignedRows: 26, fallback: false });
        expect(parsed.propertyFlow.length).toBe(26);
        expect(parsed.proceduralEvents.length).toBeGreaterThan(0);
        expect(parsed.llmText).toContain('TABELA I');
        expect(parsed.llmText).toContain('U završnom računu prikazano je unovčenje stečajne mase');
        expect(parsed.tableRows.some((row) => row.pageNumber === 38 && row.quote.length > 600)).toBe(false);
        expect(parsed.llmText).not.toContain('TABELA IV');
        expect(parsed.llmText).not.toContain('Zgrada u Gružu');
        expect(parsed.tableBlocks.every((block) => block.alignment >= 0.7)).toBe(true);
        const chunks = buildRetrievalChunks(parsed.normalizedText, {
            docId: 'zavrsni-racun',
            tableSections: parsed.retrievalSections,
        }).filter((chunk) => chunk.metadata.tableNumber);
        expect(new Set(chunks.map((chunk) => chunk.metadata.tableNumber))).toEqual(new Set(['I', 'II', 'III', 'IV']));
        expect(chunks.every((chunk) => chunk.text.startsWith(`[[TABLE ${chunk.metadata.tableNumber}]]`))).toBe(true);
        expect(chunks.every((chunk) => (chunk.text.match(/\[\[TABLE (?:IV|III|II|I)\]\]/g) || []).length === 1)).toBe(true);
        expect(parsed.retrievalSections.every((section) => section.rowCount <= 20)).toBe(true);
    }, 30000);

    test('falls back an unaligned table to ExtractTableChunk with Page-1 headers and preserves its rows', () => {
        const text = 'Popis vjerovnika - Završni obračun diobe\nTABELA I\nR. NAZIV OIB IZNOS\n1.\n2.\n3.';
        const parsed = parsePdfTableBlocks({
            text,
            pageRanges: [{ pageNumber: 1, startIndex: 0, endIndex: text.length }],
            pageSpans: [{
                pageNumber: 1,
                spans: [
                    { text: 'Popis vjerovnika - Završni obračun diobe', x: 320, y: 1, width: 120, startIndex: 0, endIndex: 38 },
                    { text: 'R.', x: 10, y: 10, width: 10, startIndex: 38, endIndex: 40 },
                    { text: 'NAZIV', x: 100, y: 10, width: 30, startIndex: 41, endIndex: 46 },
                    { text: 'OIB', x: 200, y: 10, width: 20, startIndex: 47, endIndex: 50 },
                    { text: 'IZNOS', x: 300, y: 10, width: 30, startIndex: 51, endIndex: 56 },
                    { text: '1.', x: 10, y: 30, width: 10 },
                    { text: '2.', x: 10, y: 40, width: 10 },
                    { text: '3.', x: 10, y: 50, width: 10 },
                ],
            }],
        });
        const fallback = parsed.fallbackBlocks[0];
        const messages = buildAnalysisMessages('', parsed.llmText, { tableHeaderContext: fallback.headerContext });

        expect(fallback.alignment).toBeLessThan(0.7);
        expect(fallback.headerContext).toContain('Popis vjerovnika - Završni obračun diobe');
        expect(getExtractionTaskType({ densityClass: 'prose' }, fallback.headerContext)).toBe('ExtractTableChunk');
        expect(messages[1].content).toContain(fallback.headerContext);
        expect(parsed.tableRows).toHaveLength(0);
        for (const ordinal of ['1.', '2.', '3.']) expect(parsed.llmText).toContain(ordinal);
    });

    test('extracts isplatniRed + contestedEur deterministically, excludes prose from headerContext, recognizes "Ukupan trošak" (#7)', () => {
        const headerWords = ['R.br.', 'Naziv vjerovnika', 'OIB', 'Isplatni red', 'Utvrđeno (EUR)', 'Osporen (EUR)'];
        const headerX = [10, 120, 240, 300, 380, 460];
        const rowWords = ['1.', 'Kerum d.o.o.', '66124057408', 'II', '10.000,00', '2.500,00'];
        const lines = [
            { y: 1, words: ['TABELA II — Viši isplatni red'], xs: [600] },
            { y: 6, words: ['ELEKTRA u stečaju 599/2023, vjerovnik u postupku'], xs: [50] },
            { y: 10, words: headerWords, xs: headerX },
            { y: 30, words: rowWords, xs: headerX },
            { y: 50, words: ['Ukupan trošak', '12.500,00'], xs: [120, 380] },
        ];
        const text = lines.map((line) => line.words.join(' ')).join('\n');
        // compute span offsets
        let cursor = 0;
        const spans = [];
        for (const line of lines) {
            let lineStart = cursor;
            for (let i = 0; i < line.words.length; i += 1) {
                const word = line.words[i];
                const startIndex = text.indexOf(word, lineStart);
                spans.push({
                    text: word,
                    x: line.xs[i],
                    y: line.y,
                    width: word.length * 5,
                    startIndex,
                    endIndex: startIndex + word.length,
                });
                lineStart = startIndex + word.length;
            }
            cursor = text.indexOf('\n', lineStart) + 1;
        }
        const parsed = parsePdfTableBlocks({
            text,
            pageRanges: [{ pageNumber: 1, startIndex: 0, endIndex: text.length }],
            pageSpans: [{ pageNumber: 1, spans }],
        });

        expect(parsed.tableBlocks).toHaveLength(1);
        const block = parsed.tableBlocks[0];
        expect(block.tableNumber).toBe('II');
        expect(block.fallback).toBe(false);
        // Body prose with a case number is not pulled into headerContext...
        expect(block.headerContext).not.toContain('ELEKTRA');
        // ...while the TABELA heading (with the rank phrase) is.
        expect(block.headerContext).toContain('Viši isplatni red');

        const row = parsed.tableRows.find((r) => r.rowKind === 'line_item');
        expect(row).toBeDefined();
        expect(row.creditor).toBe('Kerum d.o.o.');
        expect(row.oib).toBe('66124057408');
        expect(row.isplatniRed).toBe('II');
        expect(row.contestedEur).toBe(2500);
        expect(row.establishedEur).toBe(10000);

        // "Ukupan trošak ..." is recognized as a total line
        const totals = parsed.tableRows.filter((r) => r.rowKind !== 'line_item');
        expect(totals).toHaveLength(1);
        expect(totals[0].rowKind).toBe('total');
        expect(totals[0].establishedEur).toBe(12500);

        // Deterministic rows flow into the schema fields (expandTableRows via validateExtraction)
        const facts = validateExtraction({ tableRows: parsed.tableRows }).value;
        const lineItem = facts.amounts.find((a) => a.amountRole === 'line_item' && !a.description.includes('osporeno'));
        expect(lineItem.isplatniRed).toBe('II');
        const contested = facts.amounts.find((a) => a.description.includes('osporeno'));
        expect(contested.amountEur).toBe(2500);
    });

    test('falls back to header-context isplatniRed when the table has no rank column (#7)', () => {
        const headerWords = ['R.br.', 'Naziv vjerovnika', 'OIB', 'Utvrđeno (EUR)'];
        const headerX = [10, 120, 240, 380];
        const rowWords = ['1.', 'Kerum d.o.o.', '66124057408', '10.000,00'];
        const lines = [
            { y: 1, words: ['TABELA III — Niži isplatni red'], xs: [600] },
            { y: 10, words: headerWords, xs: headerX },
            { y: 30, words: rowWords, xs: headerX },
        ];
        const text = lines.map((line) => line.words.join(' ')).join('\n');
        let cursor = 0;
        const spans = [];
        for (const line of lines) {
            let lineStart = cursor;
            for (let i = 0; i < line.words.length; i += 1) {
                const word = line.words[i];
                const startIndex = text.indexOf(word, lineStart);
                spans.push({ text: word, x: line.xs[i], y: line.y, width: word.length * 5, startIndex, endIndex: startIndex + word.length });
                lineStart = startIndex + word.length;
            }
            cursor = text.indexOf('\n', lineStart) + 1;
        }
        const parsed = parsePdfTableBlocks({
            text,
            pageRanges: [{ pageNumber: 1, startIndex: 0, endIndex: text.length }],
            pageSpans: [{ pageNumber: 1, spans }],
        });
        const row = parsed.tableRows.find((r) => r.rowKind === 'line_item');
        expect(row).toBeDefined();
        expect(row.isplatniRed).toBe('iii nizi isplatni red');
        expect(row.contestedEur).toBeNull();
    });

    test('preserves Croatian thousands-separated numbers in formatTableRow without amputating leading digits (#1)', () => {
        const formatted = formatTableRow({
            rbr: '2',
            rowKind: 'line_item',
            creditor: 'Lager Bašić doo',
            oib: '49617677906',
            address: 'Trgovačka ul.3, Donji Stupnik',
            cells: [
                { header: 'R.br.', value: '2.' },
                { header: 'Vjerovnik', value: 'Lager Bašić doo' },
                { header: 'Prijavljeno', value: '11.979,36' },
                { header: 'Utvrđeno', value: '1.589,93' },
                { header: 'Namireno', value: '122.879,24' },
            ],
        });
        expect(formatted).toContain('R.br.: 2');
        expect(formatted).not.toContain('R.br.: 2 | 2.');
        expect(formatted).toContain('11.979,36');
        expect(formatted).toContain('1.589,93');
        expect(formatted).toContain('122.879,24');
    });

    test('parses non-Roman creditor schedules without TABELA I..IV headings while ignoring prose (#7.1)', () => {
        const headerWords = ['R.br.', 'Naziv vjerovnika', 'OIB', 'Isplatni red', 'Utvrđeno (EUR)', 'Osporeno (EUR)'];
        const headerX = [10, 80, 220, 320, 420, 520];
        const row1 = ['1.', 'INA d.d.', '27759560625', 'II.', '7.121,93', '0,00'];
        const row2 = ['2.', 'HEP d.d.', '66124057408', 'II.', '15.000,00', '2.500,00'];
        const lines = [
            { y: 1, words: ['Tablice ispitanih tražbina stečajnih vjerovnika'], xs: [200] },
            { y: 10, words: headerWords, xs: headerX },
            { y: 30, words: row1, xs: headerX },
            { y: 50, words: row2, xs: headerX },
        ];
        const text = lines.map((line) => line.words.join(' ')).join('\n');
        let cursor = 0;
        const spans = [];
        for (const line of lines) {
            let lineStart = cursor;
            for (let i = 0; i < line.words.length; i += 1) {
                const word = line.words[i];
                const startIndex = text.indexOf(word, lineStart);
                spans.push({ text: word, x: line.xs[i], y: line.y, width: word.length * 5, startIndex, endIndex: startIndex + word.length });
                lineStart = startIndex + word.length;
            }
            cursor = text.indexOf('\n', lineStart) + 1;
        }
        const parsed = parsePdfTableBlocks({
            text,
            pageRanges: [{ pageNumber: 1, startIndex: 0, endIndex: text.length }],
            pageSpans: [{ pageNumber: 1, spans }],
        });

        expect(parsed.tableBlocks).toHaveLength(1);
        expect(parsed.tableBlocks[0].fallback).toBe(false);
        expect(parsed.tableRows).toHaveLength(2);
        expect(parsed.tableRows[0]).toMatchObject({
            rbr: '1',
            creditor: 'INA d.d.',
            oib: '27759560625',
            establishedEur: 7121.93,
            isplatniRed: 'II.',
        });
        expect(parsed.tableRows[1]).toMatchObject({
            rbr: '2',
            creditor: 'HEP d.d.',
            oib: '66124057408',
            establishedEur: 15000,
            contestedEur: 2500,
            isplatniRed: 'II.',
        });
        expect(parsed.propertyFlow).toHaveLength(0);
        expect(parsed.proceduralEvents).toHaveLength(0);

        const proseText = 'Stečajni upravitelj izvješćuje sud da je postupak u tijeku bez tablice.';
        const proseParsed = parsePdfTableBlocks({
            text: proseText,
            pageRanges: [{ pageNumber: 1, startIndex: 0, endIndex: proseText.length }],
            pageSpans: [{
                pageNumber: 1,
                spans: [{ text: proseText, x: 20, y: 10, width: 300, startIndex: 0, endIndex: proseText.length }],
            }],
        });
        expect(proseParsed.tableRows).toHaveLength(0);
    });
});
