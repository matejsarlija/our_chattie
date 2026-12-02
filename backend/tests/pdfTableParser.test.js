'use strict';

const fs = require('node:fs');
const path = require('node:path');
const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js');
const { inspectPdfBuffer } = require('../court-analysis/extraction/pdfText');
const { parsePdfTableBlocks } = require('../court-analysis/extraction/pdfTableParser');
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
    });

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
    });

    test('falls back a poorly aligned table block with its detected header context', () => {
        const text = 'TABELA I\nR. NAZIV OIB IZNOS\n1.\n2.\n3.';
        const parsed = parsePdfTableBlocks({
            text,
            pageRanges: [{ pageNumber: 1, startIndex: 0, endIndex: text.length }],
            pageSpans: [{
                pageNumber: 1,
                spans: [
                    { text: 'R.', x: 10, y: 10, width: 10, startIndex: 10, endIndex: 12 },
                    { text: 'NAZIV', x: 100, y: 10, width: 30, startIndex: 13, endIndex: 18 },
                    { text: 'OIB', x: 200, y: 10, width: 20, startIndex: 19, endIndex: 22 },
                    { text: 'IZNOS', x: 300, y: 10, width: 30, startIndex: 23, endIndex: 28 },
                    { text: '1.', x: 10, y: 30, width: 10 },
                    { text: '2.', x: 10, y: 40, width: 10 },
                    { text: '3.', x: 10, y: 50, width: 10 },
                ],
            }],
        });

        expect(parsed.fallbackBlocks).toHaveLength(1);
        expect(parsed.fallbackBlocks[0].alignment).toBe(0);
        expect(parsed.fallbackBlocks[0].headerContext).toContain('NAZIV');
        expect(parsed.tableRows).toHaveLength(0);
        expect(parsed.llmText).toContain('1.');
    });
});
