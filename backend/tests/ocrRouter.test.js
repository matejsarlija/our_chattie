'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PDFDocument } = require('pdf-lib');
const { createSqliteStore } = require('../services/sqliteStore');
const {
    selectOcrPages,
    transcribeDocumentViaStageT,
    resetOcrPageCacheForTests,
    isMistralFilesBalanceExhausted,
    isGarbledEmbeddedText,
    assembleOcrTranscript,
    GEMMA_RASTER_MODEL,
} = require('../court-analysis/extraction/ocrRouter');

async function createBlankPdfBuffer(pageCount) {
    const doc = await PDFDocument.create();
    for (let i = 0; i < pageCount; i += 1) {
        doc.addPage([200, 300]);
    }
    return Buffer.from(await doc.save());
}

describe('Stage T ocrRouter', () => {
    let tmpDir;
    let sqliteStore;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-router-'));
        sqliteStore = createSqliteStore({ dataDir: path.join(tmpDir, 'db') });
        resetOcrPageCacheForTests();
    });

    afterEach(() => {
        sqliteStore?.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('transcribes a 36-page scan in 15+15+6 page windows and merges pages 1..36 in order', async () => {
        const pdfPath = path.join(tmpDir, 'scan36.pdf');
        fs.writeFileSync(pdfPath, await createBlankPdfBuffer(36));

        const windowLengths = [];
        const mistralOcr = jest.fn(async (messages) => {
            const dataUrl = messages[0].content.find((p) => p.type === 'file').file.file_data;
            const b64 = dataUrl.replace(/^data:application\/pdf;base64,/, '');
            const subPdf = await PDFDocument.load(Buffer.from(b64, 'base64'));
            const count = subPdf.getPageCount();
            windowLengths.push(count);
            const offset = windowLengths.slice(0, -1).reduce((a, b) => a + b, 0);
            const parts = Array.from({ length: count }, (_, idx) => ({
                type: 'text',
                text: `Mistral stranica ${offset + idx + 1}`,
            }));
            return {
                content: '',
                annotations: [{ file: { content: parts } }],
            };
        });

        const preflightDoc = {
            filePath: pdfPath,
            fileName: 'scan36.pdf',
            docClass: 'scanned_full',
            pageCount: 36,
            ocrPages: Array.from({ length: 36 }, (_, idx) => idx + 1),
            pageAnalyses: [],
        };

        const progressEvents = [];
        const result = await transcribeDocumentViaStageT({
            preflightDoc,
            sqliteStore,
            progressCallback: (ev) => progressEvents.push(ev),
            clients: { mistralOcr },
        });

        expect(windowLengths).toEqual([15, 15, 6]);
        expect(mistralOcr).toHaveBeenCalledTimes(3);
        expect(result.error).toBeNull();
        expect(result.ocrEngine).toBe('mistral-ocr');
        expect(result.pages).toBe(36);
        expect(result.truncated).toBe(false);
        expect(result.skippedPageRanges).toEqual([]);
        expect(result.text.indexOf('Mistral stranica 1')).toBeLessThan(result.text.indexOf('Mistral stranica 16'));
        expect(result.text.indexOf('Mistral stranica 16')).toBeLessThan(result.text.indexOf('Mistral stranica 36'));

        const ocrCounters = progressEvents.filter((ev) => ev?.metadata?.stage === 'ocr');
        expect(ocrCounters.at(-1).metadata).toMatchObject({ pagesDone: 36, pagesTotal: 36 });

        // Warm rerun hits SQLite ocr_transcripts at $0
        const warm = await transcribeDocumentViaStageT({ preflightDoc, sqliteStore, clients: { mistralOcr } });
        expect(mistralOcr).toHaveBeenCalledTimes(3);
        expect(warm.fromCache).toBe(true);
        expect(warm.text).toBe(result.text);
    });

    test('explicit MAX_DOC_OCR_PAGES=60 caps an 80-page scan at 40 head + 20 tail with skippedPageRanges', async () => {
        const all80 = Array.from({ length: 80 }, (_, idx) => idx + 1);
        const selection = selectOcrPages(all80, 60);
        expect(selection.truncated).toBe(true);
        expect(selection.selectedPages).toHaveLength(60);
        expect(selection.selectedPages.slice(0, 40)).toEqual(all80.slice(0, 40));
        expect(selection.selectedPages.slice(40)).toEqual(all80.slice(60, 80));
        expect(selection.skippedPageRanges).toEqual([{ from: 41, to: 60 }]);

        const pdfPath = path.join(tmpDir, 'scan80.pdf');
        fs.writeFileSync(pdfPath, await createBlankPdfBuffer(80));
        const mistralOcr = jest.fn(async (messages) => {
            const dataUrl = messages[0].content.find((p) => p.type === 'file').file.file_data;
            const subPdf = await PDFDocument.load(Buffer.from(dataUrl.replace(/^data:application\/pdf;base64,/, ''), 'base64'));
            const count = subPdf.getPageCount();
            return {
                content: Array.from({ length: count }, (_, idx) => `=== STRANICA ${idx + 1} ===\nOk text`).join('\n'),
            };
        });

        const prevCap = process.env.MAX_DOC_OCR_PAGES;
        process.env.MAX_DOC_OCR_PAGES = '60';
        try {
            const result = await transcribeDocumentViaStageT({
                preflightDoc: {
                    filePath: pdfPath,
                    fileName: 'scan80.pdf',
                    docClass: 'scanned_full',
                    pageCount: 80,
                    ocrPages: all80,
                    pageAnalyses: [],
                },
                sqliteStore,
                clients: { mistralOcr },
            });

            expect(result.pages).toBe(60);
            expect(result.truncated).toBe(true);
            expect(result.skippedPageRanges).toEqual([{ from: 41, to: 60 }]);
            expect(result.reasonCode).toBe('ocr-page-cap');
        } finally {
            if (prevCap === undefined) delete process.env.MAX_DOC_OCR_PAGES;
            else process.env.MAX_DOC_OCR_PAGES = prevCap;
        }
    });

    test('merges hybrid_mixed digital pages 1-3 with OCR pages 4-12 in exact 1..12 order', async () => {
        const pdfPath = path.join(tmpDir, 'hybrid12.pdf');
        fs.writeFileSync(pdfPath, await createBlankPdfBuffer(12));

        const sentOcrPages = [];
        const mistralOcr = jest.fn(async (messages) => {
            const dataUrl = messages[0].content.find((p) => p.type === 'file').file.file_data;
            const subPdf = await PDFDocument.load(Buffer.from(dataUrl.replace(/^data:application\/pdf;base64,/, ''), 'base64'));
            const count = subPdf.getPageCount();
            sentOcrPages.push(count);
            return {
                content: Array.from({ length: count }, (_, idx) => `=== STRANICA ${idx + 1} ===\nOCR str ${idx + 4}`).join('\n'),
            };
        });

        const preflightDoc = {
            filePath: pdfPath,
            fileName: 'hybrid12.pdf',
            docClass: 'hybrid_mixed',
            pageCount: 12,
            digitalPages: [1, 2, 3],
            ocrPages: [4, 5, 6, 7, 8, 9, 10, 11, 12],
            pageAnalyses: [
                { pageNumber: 1, hasUsableText: true, text: 'Digital str 1' },
                { pageNumber: 2, hasUsableText: true, text: 'Digital str 2' },
                { pageNumber: 3, hasUsableText: true, text: 'Digital str 3' },
            ],
        };

        const result = await transcribeDocumentViaStageT({
            preflightDoc,
            sqliteStore,
            clients: { mistralOcr },
        });

        expect(sentOcrPages).toEqual([9]);
        expect(result.method).toBe('hybrid');
        expect(result.pages).toBe(12);
        expect(result.text.indexOf('Digital str 1')).toBeLessThan(result.text.indexOf('Digital str 3'));
        expect(result.text.indexOf('Digital str 3')).toBeLessThan(result.text.indexOf('OCR str 4'));
        expect(result.text.indexOf('OCR str 4')).toBeLessThan(result.text.indexOf('OCR str 12'));

        // Warm rerun on hybrid_mixed hits whole-document SQLite ocr_transcripts cache at $0
        const warm = await transcribeDocumentViaStageT({
            preflightDoc,
            sqliteStore,
            clients: { mistralOcr },
        });
        expect(mistralOcr).toHaveBeenCalledTimes(1);
        expect(warm.fromCache).toBe(true);
        expect(warm.method).toBe('hybrid');
        expect(warm.ocrEngine).toBe(result.ocrEngine);
        expect(warm.pages).toBe(12);
        expect(warm.text).toBe(result.text);
    });
    test('reuses a SimHash-matched re-filed page without invoking OCR', async () => {
        const { computePageSimHash } = require('../court-analysis/extraction/pageSimHash');
        const pdfPath = path.join(tmpDir, 'duplicate-page.pdf');
        fs.writeFileSync(pdfPath, await createBlankPdfBuffer(1));
        const text = 'Završni račun vjerovnika, tablica tražbina i raspodjela sredstava na stranici.';
        const mistralOcr = jest.fn();
        const result = await transcribeDocumentViaStageT({
            preflightDoc: {
                filePath: pdfPath,
                fileName: 'duplicate-page.pdf',
                docClass: 'scanned_full',
                pageCount: 1,
                ocrPages: [1],
                pageAnalyses: [{ pageNumber: 1, hasUsableText: false, text }],
            },
            knownPageTexts: [{ docId: 'earlier-doc', pageNumber: 3, text, hash: computePageSimHash(text) }],
            sqliteStore,
            clients: { mistralOcr },
        });
        expect(mistralOcr).not.toHaveBeenCalled();
        expect(result.text).toBe(text);
        expect(result.pageOverlaps).toEqual([expect.objectContaining({ pageNumber: 1, docId: 'earlier-doc', similarity: 1 })]);
    });

    test('falls back to google/gemma-4-31b-it raster when Mistral fails and Gemini hits RECITATION', async () => {
        const pdfPath = path.join(tmpDir, 'fallback.pdf');
        fs.writeFileSync(pdfPath, await createBlankPdfBuffer(2));

        const mistralOcr = jest.fn().mockRejectedValue(new Error('Mistral 503 unavailable'));
        const gemmaRaster = jest.fn().mockResolvedValue({
            content: '=== STRANICA 1 ===\nGemma tekst 1\n=== STRANICA 2 ===\nGemma tekst 2',
            response_metadata: { model: GEMMA_RASTER_MODEL, finish_reason: 'stop' },
        });
        const mockWorkerPool = {
            run: jest.fn(async (_type, payload) => payload.pageNumbers.map((pageNumber) => ({
                pageNumber,
                buffer: Buffer.from(`jpeg-${pageNumber}`),
            }))),
        };

        const result = await transcribeDocumentViaStageT({
            preflightDoc: {
                filePath: pdfPath,
                fileName: 'fallback.pdf',
                docClass: 'scanned_full',
                pageCount: 2,
                ocrPages: [1, 2],
                pageAnalyses: [],
            },
            sqliteStore,
            workerPool: mockWorkerPool,
            clients: { mistralOcr, gemmaRaster },
        });

        expect(mistralOcr).toHaveBeenCalledTimes(1);
        expect(gemmaRaster).toHaveBeenCalledTimes(1);
        expect(result.ocrEngine).toBe('gemma-raster');
        expect(result.text).toContain('Gemma tekst 1');
        expect(result.text).toContain('Gemma tekst 2');

        // Verify Gemini escalation works when Gemma hits RECITATION
        resetOcrPageCacheForTests();
        const freshPath = path.join(tmpDir, 'fallback-gemini.pdf');
        fs.writeFileSync(freshPath, await createBlankPdfBuffer(1));
        const gemmaBlocked = jest.fn().mockResolvedValue({
            content: '',
            response_metadata: { finish_reason: 'recitation' },
        });
        const geminiRaster = jest.fn().mockResolvedValue({
            content: 'Gemini rescued page',
            response_metadata: { finish_reason: 'stop' },
        });

        const escalated = await transcribeDocumentViaStageT({
            preflightDoc: {
                filePath: freshPath,
                fileName: 'fallback-gemini.pdf',
                docClass: 'scanned_full',
                pageCount: 1,
                ocrPages: [1],
                pageAnalyses: [],
            },
            sqliteStore,
            workerPool: mockWorkerPool,
            clients: { mistralOcr, gemmaRaster: gemmaBlocked, geminiRaster },
        });

        expect(escalated.ocrEngine).toBe('gemini-raster');
        expect(escalated.text).toContain('Gemini rescued page');
    });

    test('determines page count automatically without preflightDoc and honors OCR_HARD_MAX_PAGES', async () => {
        const pdfPath = path.join(tmpDir, 'nopreflight.pdf');
        fs.writeFileSync(pdfPath, await createBlankPdfBuffer(4));
        const previousHardMax = process.env.OCR_HARD_MAX_PAGES;
        process.env.OCR_HARD_MAX_PAGES = '2';
        const mistralOcr = jest.fn();
        try {
            const rejected = await transcribeDocumentViaStageT({
                filePath: pdfPath,
                sqliteStore,
                clients: { mistralOcr },
            });
            expect(rejected.error).toBe('pdf-page-limit-exceeded');
            expect(mistralOcr).not.toHaveBeenCalled();
        } finally {
            if (previousHardMax === undefined) delete process.env.OCR_HARD_MAX_PAGES;
            else process.env.OCR_HARD_MAX_PAGES = previousHardMax;
        }
    });
    test('trips the credit latch and does not cascade after HTTP 402 from Mistral OCR', async () => {
        const pdfPath = path.join(tmpDir, 'credit-limited.pdf');
        fs.writeFileSync(pdfPath, await createBlankPdfBuffer(2));
        const error = Object.assign(new Error('Insufficient credits'), { status: 402 });
        const mistralOcr = jest.fn().mockRejectedValue(error);
        const gemmaRaster = jest.fn();
        const geminiRaster = jest.fn();
        const { createCreditExhaustedLatch } = require('../llm/creditLatch');
        const creditLatch = createCreditExhaustedLatch();

        await expect(transcribeDocumentViaStageT({
            preflightDoc: {
                filePath: pdfPath,
                fileName: 'credit-limited.pdf',
                docClass: 'scanned_full',
                pageCount: 2,
                ocrPages: [1, 2],
                pageAnalyses: [],
            },
            sqliteStore,
            creditLatch,
            clients: { mistralOcr, gemmaRaster, geminiRaster },
        })).rejects.toMatchObject({ status: 402 });

        expect(creditLatch.isTripped()).toBe(true);
        expect(gemmaRaster).not.toHaveBeenCalled();
        expect(geminiRaster).not.toHaveBeenCalled();
    });

    test('injects an [OCR TRUNCATED] boundary marker at the head/tail gap when MAX_DOC_OCR_PAGES caps a >60p scan (#4)', async () => {
        const all80 = Array.from({ length: 80 }, (_, idx) => idx + 1);
        const pdfPath = path.join(tmpDir, 'scan80-marker.pdf');
        fs.writeFileSync(pdfPath, await createBlankPdfBuffer(80));
        const prevCap = process.env.MAX_DOC_OCR_PAGES;
        process.env.MAX_DOC_OCR_PAGES = '60';
        const mistralOcr = jest.fn(async (messages) => {
            const dataUrl = messages[0].content.find((p) => p.type === 'file').file.file_data;
            const subPdf = await PDFDocument.load(Buffer.from(dataUrl.replace(/^data:application\/pdf;base64,/, ''), 'base64'));
            const count = subPdf.getPageCount();
            return {
                content: Array.from({ length: count }, (_, idx) => `=== STRANICA ${idx + 1} ===\nTekst stranice`).join('\n'),
            };
        });

        let result;
        try {
            result = await transcribeDocumentViaStageT({
                preflightDoc: {
                    filePath: pdfPath,
                    fileName: 'scan80-marker.pdf',
                    docClass: 'scanned_full',
                    pageCount: 80,
                    ocrPages: all80,
                    pageAnalyses: [],
                },
                sqliteStore,
                clients: { mistralOcr },
            });
        } finally {
            if (prevCap === undefined) delete process.env.MAX_DOC_OCR_PAGES;
            else process.env.MAX_DOC_OCR_PAGES = prevCap;
        }

        expect(result.truncated).toBe(true);
        expect(result.skippedPageRanges).toEqual([{ from: 41, to: 60 }]);
        expect(result.reasonCode).toBe('ocr-page-cap');
        const marker = '[OCR TRUNCATED: omitted pages 41–60]';
        expect(result.text).toContain(marker);
        // Marker sits exactly at the head/tail gap: after page 40's range, before page 61's
        const posMarker = result.text.indexOf(marker);
        const range40 = result.pageRanges.find((r) => r.pageNumber === 40);
        const range61 = result.pageRanges.find((r) => r.pageNumber === 61);
        expect(range40).toBeDefined();
        expect(range61).toBeDefined();
        expect(range40.endIndex).toBeLessThan(posMarker);
        expect(range61.startIndex).toBeGreaterThan(posMarker + marker.length);
        expect(result.text.slice(range40.startIndex, range40.endIndex)).toBe('Tekst stranice');
        expect(result.text.slice(range61.startIndex, range61.endIndex)).toBe('Tekst stranice');
        // Persisted transcript keeps the marker too
        const crypto = require('node:crypto');
        const contentHash = crypto.createHash('sha256').update(fs.readFileSync(pdfPath)).digest('hex');
        const stored = sqliteStore.getOcrTranscript({ contentHash });
        expect(stored.text).toContain(marker);
        expect(stored.truncated).toBe(true);
    });

    test('warm per-page OCR cache hits after writeCachedPage regardless of engine/modelId (#11)', async () => {
        const pdfPath = path.join(tmpDir, 'cache2.pdf');
        fs.writeFileSync(pdfPath, await createBlankPdfBuffer(2));
        const mistralOcr = jest.fn(async () => ({
            content: '=== STRANICA 1 ===\nPrva stranica teksta\n=== STRANICA 2 ===\nDruga stranica teksta',
        }));
        const preflightDoc = {
            filePath: pdfPath,
            fileName: 'cache2.pdf',
            docClass: 'scanned_full',
            pageCount: 2,
            ocrPages: [1, 2],
            pageAnalyses: [],
        };
        const first = await transcribeDocumentViaStageT({ preflightDoc, sqliteStore, clients: { mistralOcr } });
        expect(first.error).toBeNull();
        expect(mistralOcr).toHaveBeenCalledTimes(1);

        // Drop the whole-document transcript row + in-memory page cache so only the
        // per-page rows (modelId 'mistral-ocr', promptVersion 2) remain.
        const crypto = require('node:crypto');
        const contentHash = crypto.createHash('sha256').update(fs.readFileSync(pdfPath)).digest('hex');
        sqliteStore.db.prepare("DELETE FROM ocr_transcripts WHERE instr(content_hash, ':p') = 0").run();
        resetOcrPageCacheForTests();
        const prevProvider = process.env.OCR_PROVIDER;
        process.env.OCR_PROVIDER = 'raster'; // never construct a live client
        try {
            const second = await transcribeDocumentViaStageT({ preflightDoc, sqliteStore, clients: {} });
            expect(second.fromCache).toBe(true);
            expect(second.text).toBe(first.text);
            expect(second.pages).toBe(2);
            // enginesUsed.size === 0 → transcript still persisted (engine 'cache')
            const stored = sqliteStore.getOcrTranscript({ contentHash });
            expect(stored).not.toBeNull();
            expect(stored.engine).toBe('cache');
            expect(stored.text).toBe(first.text);
        } finally {
            if (prevProvider === undefined) delete process.env.OCR_PROVIDER;
            else process.env.OCR_PROVIDER = prevProvider;
        }
    });

    test('garbled embedded text on hybrid_mixed pages is re-OCR\'d via Stage T (#11)', async () => {
        expect(isGarbledEmbeddedText('OlB : IO()()3543913')).toBe(true);
        expect(isGarbledEmbeddedText('PROKURATOR d.o.o., OlB : IO()()3543913')).toBe(true);
        expect(isGarbledEmbeddedText('OIB: 66124057408')).toBe(false);
        expect(isGarbledEmbeddedText('Redoviti tekst stranice sa smislenim hrvatskim riječima i sadržajem.')).toBe(false);
        expect(isGarbledEmbeddedText('1. 12.345,67 EUR 2. 8.910,00 EUR 3. 45.678,90 EUR')).toBe(false);
        expect(isGarbledEmbeddedText('Ugovor o ustupu tražbina (dalje u tekstu: Cedent (C)) sklopljen dana 12.05.2024.')).toBe(false);

        const pdfPath = path.join(tmpDir, 'hybrid-garbled.pdf');
        fs.writeFileSync(pdfPath, await createBlankPdfBuffer(2));
        const mistralOcr = jest.fn(async () => ({
            content: '=== STRANICA 1 ===\nOčitan tekst prve stranice\n=== STRANICA 2 ===\nOčitan tekst druge stranice',
        }));
        const result = await transcribeDocumentViaStageT({
            preflightDoc: {
                filePath: pdfPath,
                fileName: 'hybrid-garbled.pdf',
                docClass: 'hybrid_mixed',
                pageCount: 2,
                digitalPages: [1],
                ocrPages: [2],
                pageAnalyses: [
                    { pageNumber: 1, hasUsableText: true, text: 'OlB : IO()()3543913' },
                    { pageNumber: 2, hasUsableText: false, text: '' },
                ],
            },
            sqliteStore,
            clients: { mistralOcr },
        });
        expect(mistralOcr).toHaveBeenCalledTimes(1);
        expect(result.method).toBe('hybrid');
        expect(result.text).toContain('Očitan tekst prve stranice');
        expect(result.text).not.toContain('IO()()');
        expect(result.pages).toBe(2);
    });

    test('assembleOcrTranscript inserts markers only at covered gaps and keeps page offsets', () => {
        const entries = [
            { pageNumber: 1, text: 'aaa' },
            { pageNumber: 2, text: 'bbb' },
            { pageNumber: 61, text: 'ccc' },
        ];
        const { text, pageRanges } = assembleOcrTranscript(entries, [{ from: 41, to: 60 }]);
        const marker = '[OCR TRUNCATED: omitted pages 41–60]';
        expect(text).toBe(`aaa\n\nbbb\n\n${marker}\n\nccc`);
        expect(pageRanges).toEqual([
            { pageNumber: 1, startIndex: 0, endIndex: 3 },
            { pageNumber: 2, startIndex: 5, endIndex: 8 },
            { pageNumber: 61, startIndex: 8 + 2 + marker.length + 2, endIndex: 8 + 2 + marker.length + 2 + 3 },
        ]);
        // No skipped ranges → plain join, no markers
        const plain = assembleOcrTranscript(entries, []);
        expect(plain.text).toBe('aaa\n\nbbb\n\nccc');
    });

    test('latches mistralFilesBalanceExhausted across subsequent docs without tripping creditLatch', async () => {
        const pdfDoc1 = await PDFDocument.create();
        pdfDoc1.addPage([200, 300]);
        const pdfPath1 = path.join(tmpDir, 'balance-doc1.pdf');
        fs.writeFileSync(pdfPath1, Buffer.from(await pdfDoc1.save()));

        const pdfDoc2 = await PDFDocument.create();
        pdfDoc2.addPage([200, 300]);
        pdfDoc2.addPage([200, 300]);
        const pdfPath2 = path.join(tmpDir, 'balance-doc2.pdf');
        fs.writeFileSync(pdfPath2, Buffer.from(await pdfDoc2.save()));

        const balanceError = Object.assign(new Error('Insufficient balance for files on OpenRouter'), { status: 402 });
        const mistralOcr = jest.fn().mockRejectedValue(balanceError);
        const gemmaRaster = jest.fn(async (messages) => {
            const imageCount = messages[0].content.filter((part) => part.type === 'image_url').length;
            if (imageCount === 1) {
                return {
                    content: 'Gemma doc1 page 1',
                    response_metadata: { model: GEMMA_RASTER_MODEL, finish_reason: 'stop' },
                };
            }
            return {
                content: '=== STRANICA 1 ===\nGemma doc2 page 1\n=== STRANICA 2 ===\nGemma doc2 page 2',
                response_metadata: { model: GEMMA_RASTER_MODEL, finish_reason: 'stop' },
            };
        });
        const mockWorkerPool = {
            run: jest.fn(async (_type, payload) => payload.pageNumbers.map((pageNumber) => ({
                pageNumber,
                buffer: Buffer.from(`jpeg-${pageNumber}`),
            }))),
        };
        const { createCreditExhaustedLatch } = require('../llm/creditLatch');
        const creditLatch = createCreditExhaustedLatch();

        const res1 = await transcribeDocumentViaStageT({
            preflightDoc: {
                filePath: pdfPath1,
                fileName: 'balance-doc1.pdf',
                docClass: 'scanned_full',
                pageCount: 1,
                ocrPages: [1],
                pageAnalyses: [],
            },
            sqliteStore,
            workerPool: mockWorkerPool,
            creditLatch,
            clients: { mistralOcr, gemmaRaster },
        });

        expect(mistralOcr).toHaveBeenCalledTimes(1);
        expect(isMistralFilesBalanceExhausted()).toBe(true);
        expect(creditLatch.isTripped()).toBe(false);
        expect(res1.ocrEngine).toBe('gemma-raster');
        expect(res1.text).toContain('Gemma doc1 page 1');

        const res2 = await transcribeDocumentViaStageT({
            preflightDoc: {
                filePath: pdfPath2,
                fileName: 'balance-doc2.pdf',
                docClass: 'scanned_full',
                pageCount: 2,
                ocrPages: [1, 2],
                pageAnalyses: [],
            },
            sqliteStore,
            workerPool: mockWorkerPool,
            creditLatch,
            clients: { mistralOcr, gemmaRaster },
        });

        // Mistral OCR must NOT be retried on subsequent docs once latched
        expect(mistralOcr).toHaveBeenCalledTimes(1);
        expect(creditLatch.isTripped()).toBe(false);
        expect(res2.ocrEngine).toBe('gemma-raster');
        expect(res2.text).toContain('Gemma doc2 page 1');
        expect(res2.text).toContain('Gemma doc2 page 2');
    });

    test('Wave 2 — default (no env cap) OCRs ALL pages of an 80-page scan, no truncation', async () => {
        const all80 = Array.from({ length: 80 }, (_, idx) => idx + 1);
        expect(selectOcrPages(all80).truncated).toBe(false);
        expect(selectOcrPages(all80).selectedPages).toHaveLength(80);
        expect(selectOcrPages(all80, null).selectedPages).toHaveLength(80);
        expect(selectOcrPages(all80, Infinity).truncated).toBe(false);

        const pdfPath = path.join(tmpDir, 'scan80-full.pdf');
        fs.writeFileSync(pdfPath, await createBlankPdfBuffer(80));
        const windowLengths = [];
        const mistralOcr = jest.fn(async (messages) => {
            const dataUrl = messages[0].content.find((p) => p.type === 'file').file.file_data;
            const subPdf = await PDFDocument.load(Buffer.from(dataUrl.replace(/^data:application\/pdf;base64,/, ''), 'base64'));
            const count = subPdf.getPageCount();
            windowLengths.push(count);
            const offset = windowLengths.slice(0, -1).reduce((a, b) => a + b, 0);
            return {
                content: Array.from({ length: count }, (_, idx) => `=== STRANICA ${idx + 1} ===\nStranica ${offset + idx + 1}`).join('\n'),
            };
        });

        const result = await transcribeDocumentViaStageT({
            preflightDoc: {
                filePath: pdfPath,
                fileName: 'scan80-full.pdf',
                docClass: 'scanned_full',
                pageCount: 80,
                ocrPages: all80,
                pageAnalyses: [],
            },
            sqliteStore,
            clients: { mistralOcr },
        });

        expect(windowLengths).toEqual([15, 15, 15, 15, 15, 5]);
        expect(result.error).toBeNull();
        expect(result.pages).toBe(80);
        expect(result.truncated).toBe(false);
        expect(result.skippedPageRanges).toEqual([]);
        expect(result.reasonCode ?? null).toBeNull();
        expect(result.text).toContain('Stranica 80');
        expect(result.pageRanges).toHaveLength(80);
    });

    test('Wave 2 — per-page SQLite resume: a mid-document failure keeps completed pages and resumes from the next uncached page', async () => {
        const all45 = Array.from({ length: 45 }, (_, idx) => idx + 1);
        const pdfPath = path.join(tmpDir, 'scan45.pdf');
        fs.writeFileSync(pdfPath, await createBlankPdfBuffer(45));

        let call = 0;
        let okWindows = 0;
        const sentPages = [];
        const mistralOcr = jest.fn(async (messages) => {
            call += 1;
            const dataUrl = messages[0].content.find((p) => p.type === 'file').file.file_data;
            const subPdf = await PDFDocument.load(Buffer.from(dataUrl.replace(/^data:application\/pdf;base64,/, ''), 'base64'));
            const count = subPdf.getPageCount();
            sentPages.push(count);
            if (call === 3) throw new Error('transient upstream 503 on window 3');
            okWindows += 1;
            const offset = (okWindows - 1) * 15;
            return {
                content: Array.from({ length: count }, (_, idx) => `=== STRANICA ${idx + 1} ===\nStranica ${offset + idx + 1}`).join('\n'),
            };
        });

        const preflightDoc = {
            filePath: pdfPath,
            fileName: 'scan45.pdf',
            docClass: 'scanned_full',
            pageCount: 45,
            ocrPages: all45,
            pageAnalyses: [],
        };
        const first = await transcribeDocumentViaStageT({ preflightDoc, sqliteStore, clients: { mistralOcr } });
        expect(sentPages).toEqual([15, 15, 15]);
        // windows 1-2 cached (30 pages), window 3 failed → partial keeps 30 pages
        expect(first.pages).toBe(30);
        expect(first.truncated).toBe(true);
        expect(first.error).toBe('ocr-partial');

        // Resume: only the uncached pages 31-45 are sent to OCR
        resetOcrPageCacheForTests();
        const second = await transcribeDocumentViaStageT({ preflightDoc, sqliteStore, clients: { mistralOcr } });
        expect(sentPages).toEqual([15, 15, 15, 15]);
        expect(second.pages).toBe(45);
        expect(second.truncated).toBe(false);
        expect(second.error).toBeNull();
        expect(second.text).toContain('Stranica 45');
        expect(second.pageRanges).toHaveLength(45);
        const crypto = require('node:crypto');
        const contentHash = crypto.createHash('sha256').update(fs.readFileSync(pdfPath)).digest('hex');
        const stored = sqliteStore.getOcrTranscript({ contentHash });
        expect(stored.text).toBe(second.text);
    });

    test('Wave 2 — bounded window concurrency: at most 3 windows in flight on a 90-page scan, and windows run in parallel', async () => {
        const all90 = Array.from({ length: 90 }, (_, idx) => idx + 1);
        const pdfPath = path.join(tmpDir, 'scan90.pdf');
        fs.writeFileSync(pdfPath, await createBlankPdfBuffer(90));
        let inFlight = 0;
        let maxInFlight = 0;
        const mistralOcr = jest.fn(async (messages) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 20));
            const dataUrl = messages[0].content.find((p) => p.type === 'file').file.file_data;
            const subPdf = await PDFDocument.load(Buffer.from(dataUrl.replace(/^data:application\/pdf;base64,/, ''), 'base64'));
            const count = subPdf.getPageCount();
            inFlight -= 1;
            return {
                content: Array.from({ length: count }, (_, idx) => `=== STRANICA ${idx + 1} ===\nS${idx + 1}`).join('\n'),
            };
        });

        const result = await transcribeDocumentViaStageT({
            preflightDoc: {
                filePath: pdfPath,
                fileName: 'scan90.pdf',
                docClass: 'scanned_full',
                pageCount: 90,
                ocrPages: all90,
                pageAnalyses: [],
            },
            sqliteStore,
            clients: { mistralOcr },
        });

        expect(result.pages).toBe(90);
        expect(mistralOcr).toHaveBeenCalledTimes(6);
        expect(maxInFlight).toBeGreaterThan(1);
        expect(maxInFlight).toBeLessThanOrEqual(3);
    });
});
