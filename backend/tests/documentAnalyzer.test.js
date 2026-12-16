'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSqliteStore } = require('../services/sqliteStore');
const { createCreditExhaustedLatch } = require('../llm/creditLatch');
const { PROMPT_HASH_V5 } = require('../court-analysis/extraction/prompts');
const { EXTRACTION_SCHEMA_VERSION } = require('../court-analysis/reasoning/schema/extractionSchema');
const { DOC_LANES, ROUTER_VERSION } = require('../court-analysis/extraction/docRouter');
const {
    analyzeClusterDocuments,
    checkTotalVsPartsClosure,
    buildCheckpointKey,
    buildAnalysisCoverage,
} = require('../court-analysis/extraction/documentAnalyzer');

describe('documentAnalyzer Stage T0.5, checkpoints, bisection, closure & bench_candidates', () => {
    let tmpDir;
    let sqliteStore;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-analyzer-'));
        sqliteStore = createSqliteStore({ dataDir: path.join(tmpDir, 'db') });
    });

    afterEach(() => {
        sqliteStore?.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('checkTotalVsPartsClosure flags >5% divergence between total and line_item sums', () => {
        const gaps = checkTotalVsPartsClosure({
            amounts: [
                { description: 'Stavka 1', amount: 100, currency: 'EUR', amountRole: 'line_item' },
                { description: 'Stavka 2', amount: 200, currency: 'EUR', amountRole: 'line_item' },
                { description: 'UKUPNO', amount: 1000, currency: 'EUR', amountRole: 'total' },
            ],
        });
        expect(gaps).toHaveLength(1);
        expect(gaps[0].code).toBe('total-parts-mismatch');
    });

    test('uses Stage T0.5 adminFastPath at $0 and skips LLM invocation', async () => {
        const adminTxt = path.join(tmpDir, 'poziv.txt');
        fs.writeFileSync(
            adminTxt,
            'Poslovni broj: St-2/2013-901\nSplit, 14.03.2026.\nSud poziva stranke na ročište dana 01.04.2026. bez troškovnika.',
            'utf8',
        );
        const invokeTask = jest.fn();
        const result = await analyzeClusterDocuments({
            files: [{
                filePath: adminTxt,
                text: 'Poziv na ročište.txt',
                role: 'admin',
                sourceEntryIndex: 3,
                detailLink: 'https://e-oglasna.pravosudje.hr/objave/abc-123',
            }],
            caseInfo: { participants: [] },
            sqliteStore,
            taskRouter: { invokeTask },
        });

        expect(invokeTask).not.toHaveBeenCalled();
        expect(result.individualAnalyses[0].adminFastPath).toBe(true);
        expect(result.individualAnalyses[0].aiResult.caseNumber).toBe('St-2/2013-901');
        expect(result.sourceDocuments[0]).toMatchObject({
            adminFastPath: true,
            sourceEntryIndex: 3,
            entryDisplayId: 'abc-123',
        });
        expect(result.sourceDocuments[0].docId).toMatch(/^[a-f0-9]{64}$/);
    });
    test('skips short noise attachments and counts them separately from failed coverage', async () => {
        const noiseText = path.join(tmpDir, 'punomoc.txt');
        fs.writeFileSync(noiseText, 'Punomoć priložena uz spis.', 'utf8');
        const invokeTask = jest.fn();
        const events = [];
        const result = await analyzeClusterDocuments({
            files: [{
                filePath: noiseText,
                text: 'Punomoć.pdf',
                pageCount: 1,
            }],
            caseInfo: { participants: [] },
            sqliteStore,
            taskRouter: { invokeTask },
            progressCallback: (event) => events.push(event),
        });

        expect(invokeTask).not.toHaveBeenCalled();
        expect(result.coverage).toMatchObject({
            analyzed: 0,
            skippedNoise: 1,
            failed: 0,
            total: 1,
            coverageRatio: 1,
            complete: true,
        });
        expect(result.coverage.skippedNoiseFiles[0]).toMatchObject({
            fileName: 'Punomoć.pdf',
            docLane: DOC_LANES.NOISE_ATTACHMENT,
            reasonCode: 'skipped-noise',
        });
        expect(result.coverage.failedFiles).toHaveLength(0);
        expect(events.find((event) => event.metadata?.reasonCode === 'skipped-noise')?.metadata.status).toBe('skipped');
    });

    test('injects Segment-1 parties into Segments 2..N, persists segment_checkpoints for $0 warm rerun, and harvests bench_candidates on closure mismatch', async () => {
        const bigTxt = path.join(tmpDir, 'diobeni.txt');
        const seg1Text = 'TRGOVAČKI SUD U SPLITU\nStranka: VJEROVNIK PRVI d.o.o., OIB: 12345678901\n';
        const seg2Padding = Array.from({ length: 160 }, (_, i) => `Redak ${i + 1}: Stavka diobe ${i + 1} EUR.`).join('\n');
        fs.writeFileSync(bigTxt, seg1Text + seg2Padding, 'utf8');

        const invokeTask = jest.fn(async (_taskType, messages) => {
            const promptText = String(messages);
            if (promptText.includes('(Segment 1/')) {
                return {
                    content: JSON.stringify({
                        caseNumber: 'St-2/2013',
                        decisionDate: '2026-04-01',
                        summary: 'Segment 1 sažetak.',
                        documentParties: [{
                            name: 'VJEROVNIK PRVI d.o.o.',
                            oib: '12345678901',
                            role: 'vjerovnik',
                            quote: 'VJEROVNIK PRVI d.o.o., OIB: 12345678901',
                        }],
                        amounts: [
                            { description: 'Stavka A', amount: 100, currency: 'EUR', amountRole: 'line_item', quote: 'Redak 1: Stavka diobe 1 EUR.' },
                            { description: 'Stavka B', amount: 200, currency: 'EUR', amountRole: 'line_item', quote: 'Redak 2: Stavka diobe 2 EUR.' },
                        ],
                    }),
                    usage_metadata: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
                    response_metadata: { finish_reason: 'stop', usageDetails: { cost_usd: 0.001 } },
                };
            }
            // Verify Segment-1 party roster was injected into Segment 2+ knownParties
            expect(promptText).toContain('VJEROVNIK PRVI d.o.o. (OIB: 12345678901');
            return {
                content: JSON.stringify({
                    summary: 'Segment 2 sažetak.',
                    amounts: [
                        { description: 'UKUPNO', amount: 900, currency: 'EUR', amountRole: 'total', quote: 'Redak 100: Stavka diobe 100 EUR.' },
                    ],
                }),
                usage_metadata: { input_tokens: 90, output_tokens: 40, total_tokens: 130 },
                response_metadata: { finish_reason: 'stop', usageDetails: { cost_usd: 0.001 } },
            };
        });

        const first = await analyzeClusterDocuments({
            files: [{ filePath: bigTxt, text: 'diobeni.txt', sourceEntryIndex: 0 }],
            caseInfo: { participants: [] },
            sqliteStore,
            taskRouter: { invokeTask },
        });
        const firstCalls = invokeTask.mock.calls.length;
        expect(firstCalls).toBeGreaterThanOrEqual(2);
        expect(first.individualAnalyses[0].aiResult._extractionGaps).toEqual(
            expect.arrayContaining([expect.objectContaining({ code: 'total-parts-mismatch' })]),
        );

        const candidates = sqliteStore.listBenchCandidates();
        expect(candidates).toHaveLength(1);
        expect(candidates[0].triggerReasons).toContain('total-parts-mismatch');

        // Warm rerun hits SQLite segment_checkpoints at $0 (zero new invokeTask calls)
        const second = await analyzeClusterDocuments({
            files: [{ filePath: bigTxt, text: 'diobeni.txt', sourceEntryIndex: 0 }],
            caseInfo: { participants: [] },
            sqliteStore,
            taskRouter: { invokeTask },
        });
        expect(invokeTask).toHaveBeenCalledTimes(firstCalls);
        expect(second.individualAnalyses[0].fromCache).toBe(true);
    });

    test('handles HTTP 402 CreditExhaustedLatch gracefully while still serving cached AdminFastPath docs', async () => {
        const cachedDoc = path.join(tmpDir, 'admin.txt');
        const paidDoc = path.join(tmpDir, 'paid.txt');
        fs.writeFileSync(cachedDoc, 'Poslovni broj: St-2/2013-50\nObavijest o ročištu.');
        fs.writeFileSync(paidDoc, 'Stečajna upraviteljica traži naplatu 5.000,00 EUR za troškove postupka.');

        const run = await sqliteStore.createAnalysisRun({ queryType: 'oib', queryValue: '12345678901', scanDepth: 'balanced' });
        const creditLatch = createCreditExhaustedLatch({ runId: run.id, sqliteStore });
        const invokeTask = jest.fn(async () => {
            const err = Object.assign(new Error('Insufficient credits'), { status: 402 });
            creditLatch.guard(err);
            throw err;
        });

        const result = await analyzeClusterDocuments({
            files: [
                { filePath: paidDoc, text: 'paid.txt', role: 'ruling', sourceEntryIndex: 0 },
                { filePath: cachedDoc, text: 'admin.txt', role: 'admin', sourceEntryIndex: 1 },
            ],
            caseInfo: { participants: [] },
            runId: run.id,
            sqliteStore,
            creditLatch,
            taskRouter: { invokeTask },
        });

        expect(result.partialReason).toBe('provider-credits-exhausted');
        expect(result.coverage.analyzed).toBe(1);
        expect(result.coverage.failed).toBe(1);
        expect(result.coverage.failedFiles[0]).toMatchObject({
            fileName: 'paid.txt',
            reasonCode: 'provider-credits-exhausted',
        });
        const persistedRun = await sqliteStore.getAnalysisRun({ id: run.id });
        expect(persistedRun.partial_reason).toBe('provider-credits-exhausted');
        const promptRow = sqliteStore.db.prepare('SELECT prompt_name, schema_version FROM prompt_registry WHERE prompt_name = ?').get('extraction_v5');
        expect(promptRow).toEqual({ prompt_name: 'extraction_v5', schema_version: 5 });
    });

    test('runs Stage T0 preflightClusterDocuments cleanly without TypeError and caches usable repaired segments', async () => {
        const pdfPath = path.join(tmpDir, 'sample.pdf');
        // Minimal valid PDF header (triggers real preflightClusterDocuments path without mocking pdfjs)
        fs.writeFileSync(pdfPath, '%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
        const run = await sqliteStore.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408', scanDepth: 'balanced' });

        const result = await analyzeClusterDocuments({
            files: [{ filePath: pdfPath, text: 'sample.pdf', role: 'ruling', sourceEntryIndex: 0 }],
            caseInfo: { participants: [] },
            runId: run.id,
            sqliteStore,
            taskRouter: { invokeTask: jest.fn() },
        });

        expect(result.preflightManifest).toMatchObject({
            totalDocs: 1,
            estimatedMinUsd: expect.any(Number),
            estimatedExpectedUsd: expect.any(Number),
        });
        const persisted = await sqliteStore.getAnalysisRun({ id: run.id });
        const preflightObj = typeof persisted.preflight_json === 'string'
            ? JSON.parse(persisted.preflight_json)
            : persisted.preflight_json;
        expect(preflightObj).toMatchObject({
            totalDocs: 1,
            estimatedExpectedUsd: expect.any(Number),
        });
        expect(result.stageTimings).toEqual(expect.objectContaining({
            preflightMs: expect.any(Number),
        }));
    });
    test('checkpoint keys and warm-preflight checks include the active doc lane and router version', () => {
        const checkpoint = {
            contentHash: 'content-hash',
            segmentId: 'segment-1',
            modelId: 'z-ai/glm-5.3-flash',
            docLane: DOC_LANES.CREDITOR_SCHEDULE,
            routerVersion: ROUTER_VERSION,
        };
        const key = buildCheckpointKey(checkpoint);
        expect(buildCheckpointKey({ ...checkpoint, docLane: DOC_LANES.ADMIN_NOTICE })).not.toBe(key);
        expect(buildCheckpointKey({ ...checkpoint, routerVersion: 'doc-router-v1' })).not.toBe(key);

        sqliteStore.putSegmentCheckpoint({
            checkpointKey: key,
            contentHash: checkpoint.contentHash,
            segmentId: checkpoint.segmentId,
            modelId: checkpoint.modelId,
            promptHash: PROMPT_HASH_V5,
            schemaVersion: EXTRACTION_SCHEMA_VERSION,
            docLane: checkpoint.docLane,
            routerVersion: checkpoint.routerVersion,
            parsed: { value: {} },
        });
        const activeScope = {
            promptHash: PROMPT_HASH_V5,
            schemaVersion: EXTRACTION_SCHEMA_VERSION,
            docLane: checkpoint.docLane,
            routerVersion: checkpoint.routerVersion,
        };
        expect(sqliteStore.hasSegmentCheckpointForContentHash(checkpoint.contentHash, activeScope)).toBe(true);
        expect(sqliteStore.hasSegmentCheckpointForContentHash(checkpoint.contentHash, {
            ...activeScope,
            docLane: DOC_LANES.ADMIN_NOTICE,
        })).toBe(false);
        expect(sqliteStore.hasSegmentCheckpointForContentHash(checkpoint.contentHash, {
            ...activeScope,
            routerVersion: 'doc-router-v1',
        })).toBe(false);
    });
    test('extracts table rows deterministically while sending only remaining prose to the LLM', async () => {
        const fixture = path.join(__dirname, 'fixtures', 'real-documents', '66124057408', 'entries', '19-ST-22013', 'Diobeni popis.pdf');
        if (!fs.existsSync(fixture)) return;
        const invokeTask = jest.fn(async () => ({
            content: JSON.stringify({ summary: 'Sažetak proznog dijela.' }),
            usage_metadata: { input_tokens: 80, output_tokens: 20, total_tokens: 100 },
            response_metadata: { finish_reason: 'stop', usageDetails: { cost_usd: 0.001 } },
        }));
        const result = await analyzeClusterDocuments({
            files: [{
                filePath: fixture,
                text: 'Diobeni popis.pdf',
                entryTitle: 'Diobeni popis',
                sourceEntryIndex: 0,
            }],
            caseInfo: { participants: [] },
            sqliteStore,
            taskRouter: { invokeTask },
        });

        const promptTexts = invokeTask.mock.calls.map(([, messages]) => String(messages));
        const amounts = result.individualAnalyses[0].aiResult.amounts;
        expect(promptTexts.length).toBeGreaterThan(0);
        expect(promptTexts.every((prompt) => !prompt.includes('Vodovod doo') && !prompt.includes('89406825003'))).toBe(true);
        expect(amounts.filter((entry) => entry.amountRole === 'line_item')).toHaveLength(201);
        expect(amounts.some((entry) => entry.description.startsWith('UKUPNO') && entry.amountRole === 'total')).toBe(true);
        const analyzed = result.individualAnalyses[0];
        const facts = [
            ...(analyzed.aiResult.documentParties || []),
            ...amounts,
            ...(analyzed.aiResult.propertyFlow || []),
            ...(analyzed.aiResult.proceduralEvents || []),
        ];
        expect(facts.every((fact) => fact.grounded === true)).toBe(true);
        for (const fact of facts) {
            const chunk = analyzed.retrievalChunks.find((candidate) => candidate.id === fact.sourceChunkId);
            expect(chunk).toBeDefined();
            expect(chunk.text.slice(fact.sourceStartIndex, fact.sourceEndIndex)).toBe(fact.quote);
        }
    });

    test('deduplicates identical concurrent .html files via inFlightByHash and handles 0-segment duplicate-page docs without throwing', async () => {
        const htmlPathA = path.join(tmpDir, 'objava-a.html');
        const htmlPathB = path.join(tmpDir, 'objava-b.html');
        const dupSchedPathA = path.join(tmpDir, 'diobeni-a.txt');
        const dupSchedPathB = path.join(tmpDir, 'diobeni-b.txt');
        const htmlContent = '<html><body><h1>Sudska objava St-2/2013</h1><p>Stečajni upravitelj predaje obračun diobe za vjerovnika Alfa d.o.o. u iznosu od 5.000,00 EUR.</p></body></html>';
        const schedBody = Array.from({ length: 12 }, (_, idx) => `Vjerovnik ${idx + 1} d.o.o. prijavljena tražbina ${(idx + 1) * 1000},00 EUR u I. viši isplatni red.`).join('\n');
        fs.writeFileSync(htmlPathA, htmlContent, 'utf8');
        fs.writeFileSync(htmlPathB, htmlContent, 'utf8');
        fs.writeFileSync(dupSchedPathA, `--- Stranica 1 ---\n${schedBody}`, 'utf8');
        // Different contentHash (extra space) so Stage T page-SimHash duplicate masking leaves 0 analysis segments
        fs.writeFileSync(dupSchedPathB, `--- Stranica 1 ---\n${schedBody} `, 'utf8');

        const run = await sqliteStore.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408', scanDepth: 'balanced' });
        const invokeTask = jest.fn(async () => {
            await new Promise((resolve) => setTimeout(resolve, 25));
            return {
                content: JSON.stringify({
                    caseNumber: 'St-2/2013',
                    decisionDate: '2025-02-01',
                    summary: 'Obračun diobe.',
                    decisionOutcome: null,
                    documentParties: [],
                    amounts: [],
                    propertyFlow: [],
                    proceduralEvents: [],
                    citedFilingReferences: [],
                }),
                usage_metadata: { input_tokens: 50, output_tokens: 20, total_tokens: 70 },
                response_metadata: { finish_reason: 'stop', usageDetails: { cost_usd: 0.0005 } },
            };
        });

        const htmlRes = await analyzeClusterDocuments({
            files: [
                { filePath: htmlPathA, text: 'objava-a.html', role: 'ruling', sourceEntryIndex: 0 },
                { filePath: htmlPathB, text: 'objava-b.html', role: 'ruling', sourceEntryIndex: 1 },
            ],
            caseInfo: { participants: [] },
            runId: run.id,
            sqliteStore,
            taskRouter: { invokeTask },
        });
        expect(invokeTask).toHaveBeenCalledTimes(1);
        expect(htmlRes.individualAnalyses[0].error).toBeUndefined();
        expect(htmlRes.individualAnalyses[1].error).toBeUndefined();
        expect(htmlRes.individualAnalyses[1].fromCache).toBe(true);

        const schedRes = await analyzeClusterDocuments({
            files: [
                { filePath: dupSchedPathA, text: 'diobeni-a.txt', entryTitle: 'Diobeni popis', role: 'submission', sourceEntryIndex: 2 },
                { filePath: dupSchedPathB, text: 'diobeni-b.txt', entryTitle: 'Diobeni popis', role: 'submission', sourceEntryIndex: 3 },
            ],
            caseInfo: { participants: [] },
            runId: run.id,
            sqliteStore,
            taskRouter: { invokeTask },
        });
        expect(schedRes.individualAnalyses).toHaveLength(2);
        expect(schedRes.individualAnalyses[0].error).toBeUndefined();
        expect(schedRes.individualAnalyses[1].error).toBeUndefined();
        expect(schedRes.individualAnalyses[1].aiResult).toBeTruthy();
    });

    test('propagates docLane across normal, adminFastPath, duplicate, and error returns, and sets explicit degraded reasonCode', async () => {
        const adminPath = path.join(tmpDir, 'poziv-lane.txt');
        const normalPathA = path.join(tmpDir, 'rjesenje-a.txt');
        const normalPathB = path.join(tmpDir, 'rjesenje-b.txt');
        const missingPath = path.join(tmpDir, 'missing.txt');

        fs.writeFileSync(adminPath, 'Poslovni broj: St-2/2013-901\nSud poziva stranke na ročište dana 01.04.2026.', 'utf8');
        const twoSegPadding = Array.from({ length: 160 }, (_, i) => `Redak ${i + 1}: Stavka ${i + 1} EUR.`).join('\n');
        fs.writeFileSync(normalPathA, `RJEŠENJE St-2/2013\n${twoSegPadding}`, 'utf8');
        fs.writeFileSync(normalPathB, `RJEŠENJE St-2/2013\n${twoSegPadding}`, 'utf8');

        const invokeTask = jest.fn(async (_taskType, messages) => {
            const promptText = String(messages);
            if (promptText.includes('(Segment 2/')) {
                throw new Error('Synthetic segment 2 failure');
            }
            return {
                content: JSON.stringify({
                    caseNumber: 'St-2/2013',
                    decisionDate: '2026-04-01',
                    summary: 'Djelomično rješenje.',
                    amounts: [
                        { description: 'Stavka 1', amount: 100, currency: 'EUR', amountRole: 'line_item', quote: 'Redak 1: Stavka 1 EUR.' },
                        { description: 'Stavka 2', amount: 200, currency: 'EUR', amountRole: 'line_item', quote: 'Redak 2: Stavka 2 EUR.' },
                        { description: 'UKUPNO', amount: 900, currency: 'EUR', amountRole: 'total', quote: 'Redak 3: Stavka 3 EUR.' },
                    ],
                }),
                usage_metadata: { input_tokens: 60, output_tokens: 30, total_tokens: 90 },
                response_metadata: { finish_reason: 'stop', usageDetails: { cost_usd: 0.001 } },
            };
        });

        const result = await analyzeClusterDocuments({
            files: [
                { filePath: adminPath, text: 'Poziv na ročište.txt', role: 'admin', sourceEntryIndex: 0 },
                { filePath: normalPathA, text: 'Rješenje-A.txt', entryTitle: 'Rješenje', sourceEntryIndex: 1 },
                { filePath: normalPathB, text: 'Rješenje-B.txt', entryTitle: 'Rješenje', sourceEntryIndex: 2 },
                { filePath: missingPath, text: 'Rješenje-missing.txt', entryTitle: 'Rješenje', sourceEntryIndex: 3 },
            ],
            caseInfo: { participants: [] },
            sqliteStore,
            taskRouter: { invokeTask },
        });

        const [adminItem, normalItem, dupItem, errItem] = result.individualAnalyses;
        expect(adminItem.docLane).toBe(DOC_LANES.ADMIN_NOTICE);
        expect(normalItem.docLane).toBe(DOC_LANES.COURT_RULING);
        expect(normalItem.degraded).toBe(true);
        expect(normalItem.reasonCode).toBe('chunk-failures');
        expect(dupItem.docLane).toBe(DOC_LANES.COURT_RULING);
        expect(dupItem.fromCache).toBe(true);
        expect(dupItem.reasonCode).toBeUndefined();
        expect(errItem.docLane).toBe(DOC_LANES.COURT_RULING);
        expect(errItem.aiResult).toBeNull();

        expect(result.sourceDocuments.every((doc) => Boolean(doc.docLane))).toBe(true);

        // Also verify closure-mismatch reasonCode when no chunk failures occurred
        const closureCov = buildAnalysisCoverage([
            { text: 'ok.txt', aiResult: { summary: 'ok' }, docLane: DOC_LANES.COURT_RULING },
            { text: 'noise.txt', aiResult: null, reasonCode: 'skipped-noise', skippedNoise: true, docLane: DOC_LANES.NOISE_ATTACHMENT },
            { text: 'fail.txt', aiResult: null, reasonCode: 'file-not-found', error: 'missing', docLane: DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING },
        ]);
        expect(closureCov).toMatchObject({
            analyzed: 1,
            skippedNoise: 1,
            failed: 1,
            total: 3,
        });
        expect(closureCov.failedFiles).toHaveLength(1);
        expect(closureCov.skippedNoiseFiles).toHaveLength(1);
    });

    test('sets reasonCode=closure-mismatch on degraded document when closureGaps occur without chunkFailures', async () => {
        const closurePath = path.join(tmpDir, 'closure.txt');
        fs.writeFileSync(closurePath, 'Ugovor o prodaji nekretnine.\nStavka 1: 100 EUR\nStavka 2: 200 EUR\nUKUPNO: 1000 EUR.', 'utf8');

        const invokeTask = jest.fn(async () => ({
            content: JSON.stringify({
                caseNumber: 'St-2/2013',
                summary: 'Ugovor.',
                amounts: [
                    { description: 'Stavka 1', amount: 100, currency: 'EUR', amountRole: 'line_item', quote: 'Stavka 1: 100 EUR' },
                    { description: 'Stavka 2', amount: 200, currency: 'EUR', amountRole: 'line_item', quote: 'Stavka 2: 200 EUR' },
                    { description: 'UKUPNO', amount: 1000, currency: 'EUR', amountRole: 'total', quote: 'UKUPNO: 1000 EUR.' },
                ],
            }),
            usage_metadata: { input_tokens: 40, output_tokens: 25, total_tokens: 65 },
            response_metadata: { finish_reason: 'stop', usageDetails: { cost_usd: 0.0005 } },
        }));

        const res = await analyzeClusterDocuments({
            files: [{ filePath: closurePath, text: 'closure.txt', sourceEntryIndex: 0 }],
            caseInfo: { participants: [] },
            sqliteStore,
            taskRouter: { invokeTask },
        });

        expect(res.individualAnalyses[0].degraded).toBe(true);
        expect(res.individualAnalyses[0].reasonCode).toBe('closure-mismatch');
        expect(res.sourceDocuments[0].reasonCode).toBe('closure-mismatch');
    });

    test('extracts standalone .jpg attachments via TranscribePage raster OCR and records scanned_image metadata', async () => {
        const jpgPath = path.join(tmpDir, 'racun-prilog.jpg');
        // Minimal valid JPEG SOI + APP0 + EOI bytes
        fs.writeFileSync(jpgPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]));

        const invokeTask = jest.fn(async (taskType, messages) => {
            if (taskType === 'TranscribePage') {
                const imgPart = messages[0].content.find((part) => part.type === 'image_url');
                expect(imgPart.image_url.url).toMatch(/^data:image\/jpeg;base64,/);
                return {
                    content: 'Poslovni broj: St-2/2013\nRačun br. 44/2026 za troškove stečajnog postupka: 500,00 EUR.',
                    response_metadata: { model: 'google/gemma-4-31b-it', finish_reason: 'stop' },
                };
            }
            return {
                content: JSON.stringify({
                    caseNumber: 'St-2/2013',
                    decisionDate: '2026-04-01',
                    summary: 'Račun za troškove postupka 500,00 EUR.',
                    amounts: [
                        {
                            description: 'Troškovi stečajnog postupka',
                            amount: 500,
                            currency: 'EUR',
                            amountRole: 'line_item',
                            quote: 'Račun br. 44/2026 za troškove stečajnog postupka: 500,00 EUR.',
                        },
                    ],
                }),
                usage_metadata: { input_tokens: 60, output_tokens: 30, total_tokens: 90 },
                response_metadata: { finish_reason: 'stop', usageDetails: { cost_usd: 0.001 } },
            };
        });

        const first = await analyzeClusterDocuments({
            files: [{ filePath: jpgPath, text: 'racun-prilog.jpg', entryTitle: 'Račun', sourceEntryIndex: 0 }],
            caseInfo: { participants: [] },
            sqliteStore,
            taskRouter: { invokeTask },
        });

        expect(invokeTask).toHaveBeenCalledWith(
            'TranscribePage',
            expect.any(Array),
            expect.objectContaining({ segmentId: 'page-1' }),
        );
        expect(first.coverage.analyzed).toBe(1);
        expect(first.coverage.failed).toBe(0);
        expect(first.individualAnalyses[0]).toMatchObject({
            docClass: 'scanned_image',
            pageCount: 1,
            ocrEngine: 'gemma-raster',
            docLane: DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING,
        });
        expect(first.individualAnalyses[0].aiResult.amounts[0]).toMatchObject({
            amount: 500,
            grounded: true,
        });
        expect(first.sourceDocuments[0]).toMatchObject({
            docClass: 'scanned_image',
            pageCount: 1,
            ocrEngine: 'gemma-raster',
            docLane: DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING,
        });

        // Warm rerun hits SQLite OCR + segment caches without calling invokeTask again
        const callsAfterFirst = invokeTask.mock.calls.length;
        const second = await analyzeClusterDocuments({
            files: [{ filePath: jpgPath, text: 'racun-prilog.jpg', entryTitle: 'Račun', sourceEntryIndex: 0 }],
            caseInfo: { participants: [] },
            sqliteStore,
            taskRouter: { invokeTask },
        });
        expect(invokeTask).toHaveBeenCalledTimes(callsAfterFirst);
        expect(second.individualAnalyses[0].fromCache).toBe(true);
        expect(second.individualAnalyses[0].docClass).toBe('scanned_image');
    });

    test('never blanks single-page creditor_schedule docs on pageSimHash overlap (#2)', async () => {
        const priorPath = path.join(tmpDir, 'racun-prior.txt');
        const singlePagePath = path.join(tmpDir, 'racun-adria.txt');
        const invoiceBody = 'Račun br. 2-2025\nAdria Rijeka d.o.o.\nIznos za naplatu: 84.150,00 EUR\nUsluge prijevoza i skladištenja robe u stečajnom postupku.';
        fs.writeFileSync(priorPath, `=== STRANICA 1 ===\n${invoiceBody}`, 'utf8');
        fs.writeFileSync(singlePagePath, `=== STRANICA 1 ===\n${invoiceBody}\nNapomena: kopija`, 'utf8');

        const invokeTask = jest.fn(async () => ({
            content: JSON.stringify({
                summary: 'Račun Adria Rijeka 84.150,00 EUR.',
                amounts: [{ description: 'Račun 2-2025', amount: 84150, currency: 'EUR', amountRole: 'line_item', quote: 'Iznos za naplatu: 84.150,00 EUR' }],
            }),
            usage_metadata: { input_tokens: 40, output_tokens: 20, total_tokens: 60 },
            response_metadata: { finish_reason: 'stop', usageDetails: { cost_usd: 0.001 } },
        }));

        const result = await analyzeClusterDocuments({
            files: [
                { filePath: priorPath, text: 'Prilog-1.txt', entryTitle: 'Diobni popis', sourceEntryIndex: 0 },
                { filePath: singlePagePath, text: 'Račun-Adria.txt', entryTitle: 'Diobni popis', sourceEntryIndex: 1 },
            ],
            caseInfo: { participants: [] },
            sqliteStore,
            taskRouter: { invokeTask },
        });

        expect(result.individualAnalyses).toHaveLength(2);
        expect(result.individualAnalyses[1].aiResult?.summary).toBe('Račun Adria Rijeka 84.150,00 EUR.');
        expect(result.individualAnalyses[1].aiResult?.amounts).toHaveLength(1);
    });

    test('clones and re-keys retrievalChunks and fact sourceChunkIds on intra-run duplicates (#3)', async () => {
        const docA = path.join(tmpDir, 'dup-owner-a.txt');
        const docB = path.join(tmpDir, 'dup-owner-b.txt');
        const body = Array.from({ length: 12 }, (_, i) => `Vjerovnik Mikulić d.o.o. OIB 12345678901 potražuje ${100 + i},00 EUR po računu.`).join('\n');
        fs.writeFileSync(docA, body, 'utf8');
        fs.writeFileSync(docB, body, 'utf8');

        const invokeTask = jest.fn(async () => ({
            content: JSON.stringify({
                summary: 'Prijava tražbine Mikulić d.o.o.',
                documentParties: [{ name: 'Mikulić d.o.o.', oib: '12345678901', role: 'vjerovnik', quote: 'Vjerovnik Mikulić d.o.o. OIB 12345678901' }],
                amounts: [{ description: 'Tražbina', amount: 100, currency: 'EUR', amountRole: 'line_item', quote: 'potražuje 100,00 EUR po računu.' }],
            }),
            usage_metadata: { input_tokens: 50, output_tokens: 30, total_tokens: 80 },
            response_metadata: { finish_reason: 'stop', usageDetails: { cost_usd: 0.001 } },
        }));

        const result = await analyzeClusterDocuments({
            files: [
                { filePath: docA, text: 'Podnesak-A.txt', entryTitle: 'Podnesak', sourceEntryIndex: 0 },
                { filePath: docB, text: 'Podnesak-B.txt', entryTitle: 'Podnesak', sourceEntryIndex: 1 },
            ],
            caseInfo: { participants: [] },
            sqliteStore,
            taskRouter: { invokeTask },
        });

        const [firstDoc, secondDoc] = result.individualAnalyses;
        expect(firstDoc.docId).not.toBe(secondDoc.docId);
        expect(secondDoc.fromCache).toBe(true);
        expect(secondDoc.retrievalChunks.length).toBeGreaterThan(0);
        expect(secondDoc.retrievalChunks.every((c) => c.metadata.docId === secondDoc.docId)).toBe(true);
        expect(secondDoc.retrievalChunks[0].id).not.toBe(firstDoc.retrievalChunks[0].id);
        const dupChunkIds = new Set(secondDoc.retrievalChunks.map((c) => c.id));
        expect(dupChunkIds.has(secondDoc.aiResult.amounts[0].sourceChunkId)).toBe(true);
        expect(dupChunkIds.has(secondDoc.aiResult.documentParties[0].sourceChunkId)).toBe(true);
    });

    test('preserves non-empty pageNumbers on court_ruling retrievalChunks after splitCroatianRuling (#5)', async () => {
        const rulingPath = path.join(tmpDir, 'rjesenje-pages.txt');
        const p1 = `=== STRANICA 1 ===\nTrgovački sud u Splitu\nPoslovni broj: St-2/2013-999\nRJEŠENJE\nI. Utvrđuje se tražbina vjerovnika u iznosu od 5.000,00 EUR po prijavi od 10.01.2024.`;
        const p2 = `=== STRANICA 2 ===\nOBRAZLOŽENJE\nStečajni upravitelj je ispitao prijavljenu tražbinu i utvrdio njezinu osnovanost temeljem dostavljene dokumentacije.`;
        fs.writeFileSync(rulingPath, `${p1}\n${p2}`, 'utf8');

        const invokeTask = jest.fn(async () => ({
            content: JSON.stringify({
                caseNumber: 'St-2/2013-999',
                summary: 'Rješenje o utvrđenju tražbine.',
                amounts: [{ description: 'Tražbina', amount: 5000, currency: 'EUR', amountRole: 'line_item', quote: 'iznosu od 5.000,00 EUR' }],
            }),
            usage_metadata: { input_tokens: 40, output_tokens: 20, total_tokens: 60 },
            response_metadata: { finish_reason: 'stop', usageDetails: { cost_usd: 0.001 } },
        }));

        const result = await analyzeClusterDocuments({
            files: [{ filePath: rulingPath, text: 'Rješenje.txt', entryTitle: 'Rješenje', sourceEntryIndex: 0 }],
            caseInfo: { participants: [] },
            sqliteStore,
            taskRouter: { invokeTask },
        });

        const rulingDoc = result.individualAnalyses[0];
        expect(rulingDoc.docLane).toBe(DOC_LANES.COURT_RULING);
        expect(rulingDoc.retrievalChunks.length).toBeGreaterThan(0);
        expect(rulingDoc.retrievalChunks.every((c) => Array.isArray(c.metadata.pageNumbers) && c.metadata.pageNumbers.length > 0)).toBe(true);
    });

    test('keeps earlier-dated creditor_schedule canonical even when later filing finishes first (#2 determinism)', async () => {
        const laterPath = path.join(tmpDir, 'later-schedule.txt');
        const earlierPath = path.join(tmpDir, 'earlier-schedule.txt');
        const sharedPage1 = 'Diobeni popis vjerovnika II. višeg isplatnog reda: Vodovod d.o.o. OIB 89406825003, iznos 75,58 EUR.';
        const uniquePage2Later = 'Zaključna rekapitulacija kasnijeg popisa za 2025. godinu i podaci o troškovima.';
        const uniquePage2Earlier = 'Zaključna rekapitulacija ranijeg popisa za 2020. godinu i napomena suca.';
        fs.writeFileSync(laterPath, `=== STRANICA 1 ===\n${sharedPage1}\n=== STRANICA 2 ===\n${uniquePage2Later}`, 'utf8');
        fs.writeFileSync(earlierPath, `=== STRANICA 1 ===\n${sharedPage1}\n=== STRANICA 2 ===\n${uniquePage2Earlier}`, 'utf8');

        const invokeTask = jest.fn(async (_taskType, messages) => {
            const promptText = messages.map((m) => m.content).join('\n');
            if (promptText.includes('2020. godinu') && promptText.includes('Vodovod d.o.o.')) {
                return {
                    content: JSON.stringify({
                        summary: 'Raniji diobeni popis sadrži obje stranice.',
                        amounts: [{ description: 'Vodovod', amount: 75.58, currency: 'EUR', amountRole: 'line_item', quote: 'iznos 75,58 EUR' }],
                    }),
                    usage_metadata: { input_tokens: 40, output_tokens: 20, total_tokens: 60 },
                    response_metadata: { finish_reason: 'stop', usageDetails: { cost_usd: 0.001 } },
                };
            }
            return {
                content: JSON.stringify({ summary: 'Kasniji popis s maskiranom prvom stranicom.', amounts: [] }),
                usage_metadata: { input_tokens: 40, output_tokens: 20, total_tokens: 60 },
                response_metadata: { finish_reason: 'stop', usageDetails: { cost_usd: 0.001 } },
            };
        });

        const result = await analyzeClusterDocuments({
            files: [
                { filePath: laterPath, text: 'Kasniji-diobeni.txt', entryTitle: 'Diobeni popis', entryDate: '2025-10-14', sourceEntryIndex: 0 },
                { filePath: earlierPath, text: 'Raniji-diobeni.txt', entryTitle: 'Diobeni popis', entryDate: '2020-01-10', sourceEntryIndex: 1 },
            ],
            caseInfo: { participants: [] },
            sqliteStore,
            taskRouter: { invokeTask },
        });

        const earlierDoc = result.individualAnalyses.find((d) => d.text === 'Raniji-diobeni.txt');
        const laterDoc = result.individualAnalyses.find((d) => d.text === 'Kasniji-diobeni.txt');
        expect(earlierDoc.pageOverlaps).toEqual([]);
        expect(earlierDoc.aiResult.amounts).toHaveLength(1);
        expect(laterDoc.pageOverlaps).toHaveLength(1);
        expect(laterDoc.pageOverlaps[0]).toMatchObject({ docId: earlierDoc.docId, pageNumber: 1, matchedPageNumber: 1 });
    });

    test('propagates OCR page-cap truncation into degraded:true + ocr-page-cap reasonCode (#4, explicit MAX_DOC_OCR_PAGES=60)', async () => {
        const { PDFDocument } = require('pdf-lib');
        const crypto = require('node:crypto');
        // Wave 2: the 60p head/tail cap is explicit via MAX_DOC_OCR_PAGES
        // (default is full-PDF OCR with no cap).
        const prevCap = process.env.MAX_DOC_OCR_PAGES;
        process.env.MAX_DOC_OCR_PAGES = '60';
        const pdfPath = path.join(tmpDir, 'kerum115.pdf');
        const pdfDoc = await PDFDocument.create();
        for (let i = 0; i < 115; i += 1) pdfDoc.addPage([200, 300]);
        const pdfBytes = Buffer.from(await pdfDoc.save());
        fs.writeFileSync(pdfPath, pdfBytes);
        const contentHash = crypto.createHash('sha256').update(pdfBytes).digest('hex');

        // Seed the whole-document OCR transcript cache as a truncated 60-page capture
        // (40p head + 20p tail) exactly as transcribeDocumentViaStageT would persist it.
        const head = Array.from({ length: 40 }, (_, i) => `Stranica ${i + 1} sadržaj`);
        const tail = Array.from({ length: 20 }, (_, i) => `Stranica ${96 + i} sadržaj`);
        const marker = '[OCR TRUNCATED: omitted pages 41–95]';
        const pageTexts = [...head, ...tail];
        const text = [...head, marker, ...tail].join('\n\n');
        const pageMap = Object.fromEntries(pageTexts.map((t, i) => [i < 40 ? i + 1 : 96 + (i - 40), t]));
        sqliteStore.putOcrTranscript({
            contentHash,
            engine: 'mistral-ocr',
            promptVersion: 2,
            modelId: 'or-mistral-ocr',
            pageCount: 60,
            text,
            pageMap,
            truncated: true,
        });

        const invokeTask = jest.fn(async () => ({
            content: JSON.stringify({ summary: 'Skraćeni OCR dokument.' }),
            usage_metadata: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            response_metadata: { finish_reason: 'stop', usageDetails: { cost_usd: 0.0001 } },
        }));

        // Mock worker pool: Stage T0 inspects the blank 115p PDF as scanned_full
        // (no embedded text), so analysis goes through the Stage T OCR path that
        // hits the seeded whole-document transcript cache — fully offline.
        const mockWorkerPool = {
            size: 2,
            run: jest.fn(async (type) => {
                expect(type).toBe('inspectPdf');
                return {
                    docClass: 'scanned_full',
                    pageCount: 115,
                    digitalPages: [],
                    ocrPages: Array.from({ length: 115 }, (_, i) => i + 1),
                    blankPages: Array.from({ length: 115 }, (_, i) => i + 1),
                    pageAnalyses: [],
                    pageRanges: [],
                    text: '',
                    method: null,
                    tableDense: false,
                    pageSpans: [],
                    reasonCode: null,
                    error: null,
                };
            }),
        };

        let result;
        try {
            result = await analyzeClusterDocuments({
                files: [{ filePath: pdfPath, text: 'kerum.pdf', sourceEntryIndex: 0 }],
                caseInfo: { participants: [] },
                sqliteStore,
                taskRouter: { invokeTask },
                workerPool: mockWorkerPool,
            });
        } finally {
            if (prevCap === undefined) delete process.env.MAX_DOC_OCR_PAGES;
            else process.env.MAX_DOC_OCR_PAGES = prevCap;
        }

        const item = result.individualAnalyses[0];
        expect(item.error).toBeUndefined();
        expect(item.truncated).toBe(true);
        expect(item.degraded).toBe(true);
        expect(item.reasonCode).toBe('ocr-page-cap');
        expect(item.skippedPageRanges).toEqual([{ from: 41, to: 95 }]);
        expect(item.extraction.truncated).toBe(true);
        expect(item.extraction.skippedPageRanges).toEqual([{ from: 41, to: 95 }]);
        // Coverage surfaces it as partial, not complete
        expect(result.coverage.partial).toBe(1);
        expect(result.coverage.complete).toBe(false);
    }, 30000);
});
