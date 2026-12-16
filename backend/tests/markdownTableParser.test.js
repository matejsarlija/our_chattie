'use strict';

// Wave 2 — deterministic Markdown pipe-table parser for mistral-ocr output.
// Real-fixture coverage loads sanitized slices straight (read-only) from
// ocr_transcripts of run 50628f96 for kerum.pdf and KERUM 127.pdf.

const path = require('node:path');
const Database = require('better-sqlite3');
const {
    parseMarkdownTableBlocks,
    formatTableRow,
    hasMarkdownPipeTables,
} = require('../court-analysis/extraction/markdownTableParser');
const { classifyTableKind } = require('../court-analysis/extraction/tableKind');

const DB_PATH = path.join(__dirname, '..', 'data', 'analysis', 'analysis.db');
const RUN_ID = '50628f96-db4a-4f7f-8fdd-1480cf28624a';

function openReadOnly() {
    return new Database(DB_PATH, { readonly: true, fileMustExist: true });
}

function pageRangesFromPageMap(text, pageMapJson) {
    const pageMap = JSON.parse(pageMapJson || '{}');
    const ranges = [];
    let cursor = 0;
    for (const key of Object.keys(pageMap).map(Number).sort((a, b) => a - b)) {
        const pageText = String(pageMap[key] || '');
        if (!pageText) continue;
        const found = text.indexOf(pageText, cursor);
        if (found < 0) continue;
        ranges.push({ pageNumber: key, startIndex: found, endIndex: found + pageText.length });
        cursor = found + pageText.length;
    }
    return ranges;
}

function extractSlice(text, anchor, before = 200, after = 4200) {
    const idx = text.toLowerCase().indexOf(anchor.toLowerCase());
    if (idx < 0) return null;
    return text.slice(Math.max(0, idx - before), Math.min(text.length, idx + after));
}

describe('markdownTableParser (Wave 2, $0)', () => {
    test('detects pipe tables and ignores plain prose', () => {
        expect(hasMarkdownPipeTables('| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |')).toBe(true);
        expect(hasMarkdownPipeTables('Običan tekst bez tablica i bez ijedne crtice.')).toBe(false);
        expect(hasMarkdownPipeTables('| samo | jedna |\n| crta |')).toBe(false);
    });

    test('parses a creditor schedule with OIB, HRK amounts, isplatni red context, and total row', () => {
        const text = [
            'Dužnik: Kerum d.o.o. u stečaju, OIB: 66124057488',
            '',
            '## 1. Tablica prijavljenih tražbina stečajnih vjerovnika',
            '',
            'Prvi viši isplatni red',
            '',
            '| Radni broj prijavljene tražbine | Ime i prezime / naziv vjerovnika | OIB vjerovnika | Adresa | Iznos prijavljene tražbine | Iznos priznate tražbine | Iznos osporene tražbine |',
            '| --- | --- | --- | --- | --- | --- | --- |',
            '| 1. | Željka Kerum Topalušić | 08697489827 | Mostarska 83, Split | 47.024,69 kn | 78.510,57 kuna | / |',
            '| 2. | Josip Komar | 27759560625 | Tolanac 57, Kaštel-Štari | 7.505,40 kn | 13.505,40 kuna | / |',
            '| Ukupno | | | | 54.530,09 kn | 92.015,97 kuna | / |',
        ].join('\n');
        const res = parseMarkdownTableBlocks({ text, pageRanges: [{ pageNumber: 1, startIndex: 0, endIndex: text.length }] });
        expect(res.fallbackBlocks).toHaveLength(0);
        expect(res.tableBlocks).toHaveLength(1);
        const block = res.tableBlocks[0];
        expect(block.tableKind).toBe('creditor_schedule');
        expect(block.fallback).toBe(false);
        const lineItems = res.tableRows.filter((r) => r.rowKind === 'line_item');
        expect(lineItems).toHaveLength(2);
        expect(lineItems[0]).toMatchObject({
            rbr: '1',
            creditor: 'Željka Kerum Topalušić',
            oib: '08697489827',
            amountHrk: 47024.69,
            establishedHrk: 78510.57,
            authorityLevel: 'operative',
            tableKind: 'creditor_schedule',
        });
        expect(lineItems[0].isplatniRed).toMatch(/viši isplatni red|visi isplatni red/i);
        // row source offsets point into the row-aligned normalized text
        expect(res.normalizedText.slice(lineItems[0].sourceStartIndex, lineItems[0].sourceEndIndex)).toBe(lineItems[0].quote);
        const totals = res.tableRows.filter((r) => r.rowKind !== 'line_item');
        expect(totals).toHaveLength(1);
        expect(totals[0].rowKind).toBe('total');
        expect(totals[0].amountHrk).toBe(54530.09);
        // row-aligned normalized text carries header-prefixed chunks
        expect(res.normalizedText).toContain('[[TABLE');
        expect(res.retrievalSections.length).toBeGreaterThan(0);
        expect(res.retrievalSections[0].tableKind).toBe('creditor_schedule');
        // parsed table range stripped from LLM prose
        expect(res.llmText).not.toContain('Željka Kerum Topalušić');
        expect(res.llmText).toContain('Prvi viši isplatni red');
        expect(formatTableRow(lineItems[0])).toContain('R.br.: 1');
        expect(formatTableRow(lineItems[0])).toContain('08697489827');
    });

    test('multi-page pipe table with carried-over repeated headers stays one block', () => {
        const header = '| R.br. | Naziv | Iznos |';
        const sep = '| --- | --- | --- |';
        const rows1 = Array.from({ length: 18 }, (_, i) => `| ${i + 1}. | Vjerovnik ${i + 1} | ${1000 + i},00 EUR |`).join('\n');
        const rows2 = Array.from({ length: 12 }, (_, i) => `| ${i + 19}. | Vjerovnik ${i + 19} | ${2000 + i},00 EUR |`).join('\n');
        const page1 = `Uvod stranice 1.\n${header}\n${sep}\n${rows1}`;
        const page2 = `${header}\n${sep}\n${rows2}`;
        const text = `${page1}\n\n\n${page2}`;
        const pageRanges = [
            { pageNumber: 1, startIndex: 0, endIndex: page1.length },
            { pageNumber: 2, startIndex: page1.length + 3, endIndex: text.length },
        ];
        const res = parseMarkdownTableBlocks({ text, pageRanges });
        expect(res.tableBlocks).toHaveLength(1);
        expect(res.tableRows.filter((r) => r.rowKind === 'line_item')).toHaveLength(30);
        // 15-20 row chunks: 30 rows split into header-prefixed groups
        expect(res.retrievalSections.every((s) => s.rowCount >= 15 && s.rowCount <= 20)).toBe(true);
        expect(res.retrievalSections.reduce((sum, s) => sum + s.rowCount, 0)).toBe(30);
    });

    test('wrapped/continued rows merge into the previous row without splitting it', () => {
        const text = [
            '| R.br. | Opis | Iznos |',
            '| --- | --- | --- |',
            '| 1. | Dugačka opisna stavka koja je | 1.234.567,89 EUR |',
            '| | prebačena na drugi red tablice | |',
            '| 2. | Druga stavka | 100,00 EUR |',
        ].join('\n');
        const res = parseMarkdownTableBlocks({ text, pageRanges: [{ pageNumber: 1, startIndex: 0, endIndex: text.length }] });
        const items = res.tableRows.filter((r) => r.rowKind === 'line_item');
        expect(items).toHaveLength(2);
        expect(items[0].description).toContain('prebačena na drugi red tablice');
        expect(items[0].amountEur).toBe(1234567.89);
    });

    test('Croatian and US numeric formats both parse; subtotal vs total rowKind', () => {
        const text = [
            'II. viši isplatni red',
            '| R.br. | Vjerovnik | Iznos |',
            '| --- | --- | --- |',
            '| 1. | A | 1.234.567,89 |',
            '| 2. | B | 1,234,567.89 |',
            '| Ukupno II. viši isplatni red | | 2.469.135,78 |',
            '| Sveukupno | | 5.000.000,00 |',
        ].join('\n');
        const res = parseMarkdownTableBlocks({ text, pageRanges: [] });
        const items = res.tableRows.filter((r) => r.rowKind === 'line_item');
        expect(items[0].amountEur ?? items[0].amountHrk).toBe(1234567.89);
        expect(items[1].amountEur ?? items[1].amountHrk).toBe(1234567.89);
        const kinds = res.tableRows.filter((r) => r.rowKind !== 'line_item').map((r) => r.rowKind).sort();
        expect(kinds).toEqual(['subtotal', 'total']);
    });

    test('classifies balance_sheet_gl / pnl_rdg so they are not creditor schedules', () => {
        const gl = [
            'Bruto bilanca na dan 31.12.2018.',
            '| | Analitički konto | Opis | Saldo analitičkog konta |',
            '| --- | --- | --- | --- |',
            '| | 01200 | Ulaganje u softver | 4.312,50 |',
            '| Grupa 01 | | | 57.162,20 |',
        ].join('\n');
        const pnl = [
            'Račun dobiti i gubitka za 2018.',
            '| Konto | Prihodi | Rashodi |',
            '| --- | --- | --- |',
            '| 4000 | 100.000,00 | 0,00 |',
            '| 5000 | 0,00 | 80.000,00 |',
        ].join('\n');
        const resGl = parseMarkdownTableBlocks({ text: gl, pageRanges: [] });
        const resPnl = parseMarkdownTableBlocks({ text: pnl, pageRanges: [] });
        expect(resGl.tableBlocks[0].tableKind).toBe('balance_sheet_gl');
        expect(resPnl.tableBlocks[0].tableKind).toBe('pnl_rdg');
        expect(resGl.tableRows[0].tableKind).toBe('balance_sheet_gl');
    });

    test('< 70% aligned rows → LLM fallback block with injected header context, no parsed rows', () => {
        const text = [
            'Tablica ispitanih tražbina',
            '| R.br. | Naziv | OIB | Iznos |',
            '| --- | --- | --- | --- |',
            '| 1. | A | 12345678901 | 10,00 | extra | cells | here |',
            '| 2. | B | 12345678902 | 20,00 | more | stuff |',
            '| 3. | C | 12345678903 | 30,00 |',
        ].join('\n');
        const res = parseMarkdownTableBlocks({ text, pageRanges: [{ pageNumber: 1, startIndex: 0, endIndex: text.length }] });
        expect(res.tableBlocks[0].fallback).toBe(true);
        expect(res.tableBlocks[0].rowCount).toBe(0);
        expect(res.tableRows).toHaveLength(0);
        expect(res.fallbackBlocks).toHaveLength(1);
        expect(res.fallbackBlocks[0].headerContext).toContain('Tablica ispitanih tražbina');
        expect(res.fallbackBlocks[0].alignment).toBeLessThan(0.7);
        // fallback table stays in the LLM text
        expect(res.llmText).toContain('| 1. | A |');
    });

    describe('real mistral-ocr fixtures from run 50628f96 (read-only)', () => {
        let db;
        beforeAll(() => { db = openReadOnly(); });
        afterAll(() => { db?.close(); });

        test('kerum.pdf / KERUM 127.pdf real mistral-ocr transcripts parse at $0', () => {
            // The two files' OCR transcripts are identified by their letterheads
            // (kerum.pdf: "KERUM d.o.o. u stečaju / Zrinjsko Frankopanska 68";
            // KERUM 127.pdf: "KERUM doo, Split / U STEČAJU / 12.St-2/2013").
            const transcripts = db.prepare("SELECT content_hash, text, page_map_json FROM ocr_transcripts WHERE engine = 'mistral-ocr' AND page_count > 1").all();
            const byPipes = (list) => list.sort((a, b) => ((b.text.match(/\|/g) || []).length) - ((a.text.match(/\|/g) || []).length));
            const kerumPdf = byPipes(transcripts.filter((t) => /KERUM d\.?o\.?o\.? u stečaju[\s\S]{0,120}Zrinjsko Frankopanska/i.test(t.text)))[0];
            const kerum127 = byPipes(transcripts.filter((t) => /KERUM doo, Split[\s\S]{0,120}U STEČAJU[\s\S]{0,80}12\.?St-2\/2013/i.test(t.text)))[0];
            expect(kerumPdf).toBeTruthy();
            expect(kerum127).toBeTruthy();
            for (const [label, transcript] of [['kerum.pdf', kerumPdf], ['KERUM 127.pdf', kerum127]]) {
                expect(hasMarkdownPipeTables(transcript.text)).toBe(true);
                const pageRanges = pageRangesFromPageMap(transcript.text, transcript.page_map_json);
                const res = parseMarkdownTableBlocks({ text: transcript.text, pageRanges });
                expect(res.tableBlocks.length).toBeGreaterThan(0);
                expect(res.tableRows.length).toBeGreaterThan(0);
                const amountRows = res.tableRows.filter((r) => r.amountHrk !== null || r.amountEur !== null);
                expect(amountRows.length).toBeGreaterThan(0);
                for (const row of res.tableRows.slice(0, 30)) {
                    expect(row.sourceStartIndex).toBeLessThan(row.sourceEndIndex);
                    expect(res.normalizedText.slice(row.sourceStartIndex, row.sourceEndIndex)).toBe(row.quote);
                }
                const kinds = new Set(res.tableBlocks.map((b) => b.tableKind));
                expect([...kinds].some((k) => ['creditor_schedule', 'distribution_list', 'balance_sheet_gl', 'bank_statement', 'unknown'].includes(k))).toBe(true);
            }
        });

        test('real slice: creditor schedule block parses rows with Croatian amounts and isplatni red', () => {
            const transcript = db.prepare(
                "SELECT text, page_map_json FROM ocr_transcripts WHERE content_hash = ? AND engine = 'mistral-ocr'",
            ).get('8ea887791e756756f0e66f86b0fc0f2c4b28ebdaa43b777dda57c2e3403ff7c0');
            expect(transcript).toBeTruthy();
            const slice = extractSlice(transcript.text, 'Tablica prijavljenih tražbina', 100, 6000);
            expect(slice).toBeTruthy();
            const res = parseMarkdownTableBlocks({ text: slice, pageRanges: [{ pageNumber: 1, startIndex: 0, endIndex: slice.length }] });
            const block = res.tableBlocks.find((b) => !b.fallback);
            expect(block).toBeTruthy();
            expect(block.tableKind).toBe('creditor_schedule');
            const first = res.tableRows.find((r) => r.rowKind === 'line_item' && /Kerum/i.test(r.creditor || ''));
            expect(first).toBeTruthy();
            expect(first.amountHrk).toBeCloseTo(78510.57, 2);
            expect(first.establishedHrk).toBeCloseTo(78510.57, 2);
            expect(first.isplatniRed).toMatch(/viši isplatni red|visi isplatni red/i);
            expect(first.authorityLevel).toBe('operative');
        });

        test('real kerum.pdf 60-page transcript: GL-style analitički konto tables classify as balance_sheet_gl, not creditor_schedule', () => {
            const transcript = db.prepare(
                "SELECT text FROM ocr_transcripts WHERE content_hash = ? AND engine = 'mistral-ocr'",
            ).get('9e638079ed42982574b8a6c547a48c88916be64e1c2ecd47a43d58d61d3a23b1');
            expect(transcript).toBeTruthy();
            const res = parseMarkdownTableBlocks({ text: transcript.text, pageRanges: [] });
            const glBlocks = res.tableBlocks.filter((b) => !b.fallback && b.tableKind === 'balance_sheet_gl');
            expect(glBlocks.length).toBeGreaterThan(10);
            expect(glBlocks.every((b) => b.tableKind === 'balance_sheet_gl')).toBe(true);
            expect(res.tableBlocks.some((b) => b.tableKind === 'creditor_schedule')).toBe(false);
            const zemljiste = res.tableRows.find((r) => /Zemljište/i.test(r.description || ''));
            expect(zemljiste).toBeTruthy();
            expect(zemljiste.amountHrk ?? zemljiste.amountEur).toBeGreaterThan(0);
            // a row from the first GL table: account 020112 "Piva" 8.979.318,92
            const piva = res.tableRows.find((r) => /Piva/.test(r.description || ''));
            expect(piva).toBeTruthy();
            expect(piva.amountHrk ?? piva.amountEur).toBeCloseTo(8979318.92, 2);
        });
    });

    describe('classifyTableKind with real Croatian diacritics', () => {
        test('folds diacritics before matching tableKind patterns', () => {
            expect(classifyTableKind(['Naziv', 'Razdoblje', 'Prihod', 'Rashod'], 'Račun dobiti i gubitka')).toBe('pnl_rdg');
            expect(classifyTableKind(['Opis troška', 'Iznos'], 'Troškovi stečajnog postupka')).toBe('estate_costs');
            expect(classifyTableKind(['Datum', 'Opis', 'Duguje', 'Potražuje'], 'Izvod iz žiro računa')).toBe('bank_statement');
            expect(classifyTableKind(['Konto', 'Opis', 'Duguje', 'Potražuje', 'Saldo'], 'Bruto bilanca - Analitički konto')).toBe('balance_sheet_gl');
            expect(classifyTableKind(['R.br.', 'Vjerovnik', 'OIB', 'Iznos prijavljene tražbine'], 'Tablica prijavljenih tražbina')).toBe('creditor_schedule');
            expect(classifyTableKind(['Nekretnina', 'Kupac', 'Kupovnina'], 'Prodaja nekretnina na javnoj dražbi')).toBe('asset_sales');
            expect(classifyTableKind(['Opis', 'Vrijednost'], 'TABELA X Popis dugotrajne materijalne imovine stečajnog dužnika')).toBe('valuation');
        });
    });

    describe('Wave 2 self-play table parser hardening', () => {
        test('merges sub-header row after separator and prioritizes Saldo over opening 0,00 in GL tables', () => {
            const md = [
                'Bruto bilanca po analitičkim kontima',
                '|   | Analitički |   | Poč. i pre. stanje | Poč. i pre. stanje | Promet | Promet | Sklo analitičkog |',
                '| --- | --- | --- | --- | --- | --- | --- | --- |',
                '|   | konto | Opis | dupuje | potražuje | dupuje | potražuje | konta |',
                '| Sintetika 240 | 2406 | Obveze po raznim Rješenjima | 0,00 | 86.795,30 | 0,00 | 230.000,00 | 316.795,30 |',
                '|   | 2408 | Kamata na PDV | 0,00 | 0,00 | 3.128,74 | 3.128,74 | 3.128,74 |',
            ].join('\n');
            const res = parseMarkdownTableBlocks({ text: md, pageRanges: [{ pageNumber: 32, startIndex: 0, endIndex: md.length }] });
            expect(res.tableBlocks[0].tableKind).toBe('balance_sheet_gl');
            expect(res.tableRows[0].description).toBe('Obveze po raznim Rješenjima');
            expect(res.tableRows[0].amountHrk).toBeCloseTo(316795.30, 2);
            expect(res.tableRows[1].amountHrk).toBeCloseTo(3128.74, 2);
        });

        test('does not eat first data row as header on continuation pages with | --- | under row 16', () => {
            const md = [
                'TABELA X Popis dugotrajne materijalne imovine stečajnog dužnika',
                '| 16. | Stan u zgradi Petra Svačića 6, Zadar | E-33 | ZU 12604 | 957.770,06 | Nema zabilježbe |',
                '| --- | --- | --- | --- | --- | --- |',
                '| 17. | Parkiralište uz objekt na Gružu | / | ZU 2874 | 170.643,65 | Nema zabilježbe |',
                '| 18. | Šumski dvor, Zagreb | / | ZU 12860 | 31.030.267,25 | Ovr-13103/16 |',
            ].join('\n');
            const res = parseMarkdownTableBlocks({ text: md, pageRanges: [{ pageNumber: 31, startIndex: 0, endIndex: md.length }] });
            expect(res.tableBlocks[0].tableKind).toBe('valuation');
            expect(res.tableRows).toHaveLength(3);
            expect(res.tableRows[0].rbr).toBe('16');
            expect(res.tableRows[0].amountHrk).toBeCloseTo(957770.06, 2);
            expect(res.tableRows[2].amountHrk).toBeCloseTo(31030267.25, 2);
        });

        test('promotes embedded Valuta | EUR | HRK header under a company banner row', () => {
            const md = [
                '| COAST D.O.O-SPLIT, OIB:17660229327 | | | | |',
                '| --- | --- | --- | --- | --- |',
                '| DUŽNIK: KERUM DOO | | | | |',
                '| Valuta | | EUR | | HRK |',
                '| DOSPJELA GLAVNICA | | 275.077,14 | | 2.066.684,26 |',
                '| DOSPJELA KAMATA | | 16.640,53 | | 125.022,10 |',
            ].join('\n');
            const res = parseMarkdownTableBlocks({ text: md, pageRanges: [{ pageNumber: 3, startIndex: 0, endIndex: md.length }] });
            expect(res.tableRows).toHaveLength(2);
            expect(res.tableRows[0].description).toBe('DOSPJELA GLAVNICA');
            expect(res.tableRows[0].amountEur).toBeCloseTo(275077.14, 2);
            expect(res.tableRows[0].amountHrk).toBeCloseTo(2066684.26, 2);
        });

        test('preserves banner context for tableKind on Coast d.o.o. and classifies PDV vendor invoices as estate_costs', () => {
            const coast = [
                '| COAST D.O.O-SPLIT, OIB:17660229327 | | | | |',
                '| --- | --- | --- | --- | --- |',
                '| STANJE DOSPJELIH OBVEZA NA DAN 12.07.2022 | | | | |',
                '| Valuta | | EUR | | HRK |',
                '| DOSPJELA GLAVNICA | | 275.077,14 | | 2.066.684,26 |',
                '| DOSPJELA KAMATA | | 16.640,53 | | 125.022,10 |',
            ].join('\n');
            const coastRes = parseMarkdownTableBlocks({ text: coast, pageRanges: [{ pageNumber: 1, startIndex: 0, endIndex: coast.length }] });
            expect(coastRes.tableBlocks[0].tableKind).toBe('creditor_schedule');
            expect(classifyTableKind(['Opis usluge', 'Količina', 'Osnovica', 'PDV', 'Ukupno'], 'RAČUN br. 2-2025')).toBe('estate_costs');
        });

        test('parses OCR multi-comma numbers (355,134,652,89) and infers EUR on post-2023 tables', () => {
            const md = [
                'Iznosi tražbina i troškova postupka na dan 13.10.2025.',
                '| Naziv | Vrijednost |',
                '| --- | --- |',
                '| Iznos prijavljenih tražbina razlučnih vjerovnika | 355,134,652,89 |',
                '| Iznos naplaćenih tražbina razlučnih vjerovnika | 7.650.840,77 |',
            ].join('\n');
            const res = parseMarkdownTableBlocks({ text: md, pageRanges: [{ pageNumber: 1, startIndex: 0, endIndex: md.length }] });
            expect(res.tableBlocks[0].tableKind).toBe('creditor_schedule');
            expect(res.tableRows[0].amountEur).toBeCloseTo(355134652.89, 2);
            expect(res.tableRows[1].amountEur).toBeCloseTo(7650840.77, 2);
        });

        test('merges spanned unit sub-headers (jutro | čhv | m2) and never merges UKUPNO into previous row', () => {
            const md = [
                'IZVADAK IZ ZEMLJIŠNE KNJIGE',
                '| Rbr. | Broj zemljišta | Oznaka zemljišta | Površina | | | Primjedba |',
                '| --- | --- | --- | --- | --- | --- | --- |',
                '| | | | jutro | čhv | m2 | |',
                '| 1. | 1221 | VINOGRAD | | | 500 | |',
                '| 2. | 1223 | VRT | | | 200 | |',
                '| | | UKUPNO: | | | 700 | |',
            ].join('\n');
            const res = parseMarkdownTableBlocks({ text: md, pageRanges: [{ pageNumber: 5, startIndex: 0, endIndex: md.length }] });
            expect(res.tableRows.some((r) => r.description === 'jutro')).toBe(false);
            expect(res.tableRows.find((r) => r.rbr === '2')?.description).toBe('VRT');
        });
    });
});
