'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSqliteStore } = require('../../services/sqliteStore');
const { createOpenRouterClient } = require('../../llm/openrouterClient');
const { outputCapWarning } = require('../../llm/openrouterConfig');
const {
    validateExtraction,
    asFiniteNumberOrNull,
} = require('../../court-analysis/reasoning/schema/extractionSchema');
const { buildFactLedger } = require('../../court-analysis/reasoning/ledger/factLedger');
const { collectFlows, parseAmount } = require('../../court-analysis/reasoning/ledger/flow');
const { reconcileFlows } = require('../../court-analysis/reasoning/ledger/reconciliation');
const { buildCreditorDigest } = require('../../court-analysis/reasoning/ledger/creditorDigest');
const { generateClusterReport } = require('../../court-analysis/reasoning/synthesis/reportService');
const { verifyReport } = require('../../court-analysis/reasoning/synthesis/verifier');
const { analyzeClusterDocuments } = require('../../court-analysis/extraction/documentAnalyzer');
const logger = require('../../services/logger');

describe('Run 50628f96 Forensic Replay & Contract Suite ($0 offline)', () => {
    describe('Wave 1.1 — Dual Repair Routing, Valid-Empty Stop, outputCapWarning & llm_traces', () => {
        test('outputCapWarning logs actual maxTokens and finishReason instead of hardcoding 16384', () => {
            const msg = outputCapWarning('analysis', {
                fileName: 'kerum.pdf',
                segmentId: 'seg-1',
                runId: 'run-1',
                maxTokens: 4096,
                finishReason: 'length',
            });
            expect(msg).toContain('maxTokens=4096');
            expect(msg).toContain('finishReason=length');
            expect(msg).not.toContain('16384');
        });

        test('kerum.pdf valid-empty finish_reason=stop JSON fires 0 FullRepair and 0 outputCapWarning', async () => {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forensic-kerum-'));
            const txtPath = path.join(tmpDir, 'kerum.txt');
            fs.writeFileSync(txtPath, 'Potpis stečajnog upravitelja i pečat suda bez financijskih stavki.', 'utf8');

            const warnSpy = jest.spyOn(logger.agent, 'warn').mockImplementation(() => {});
            const invokeTask = jest.fn(async () => ({
                traceId: 'trace-empty-1',
                content: JSON.stringify({
                    caseNumber: null,
                    decisionDate: null,
                    summary: '',
                    keyClaims: [],
                    decisionOutcome: null,
                    documentParties: [],
                    amounts: [],
                    tableRows: [],
                    propertyFlow: [],
                    citedFilingReferences: [],
                    proceduralEvents: [],
                }),
                response_metadata: { finish_reason: 'stop' },
            }));

            try {
                const res = await analyzeClusterDocuments({
                    files: [{ filePath: txtPath, text: 'kerum.pdf', caseNumber: 'St-2/2013' }],
                    caseInfo: { caseNumber: 'St-2/2013' },
                    taskRouter: { invokeTask },
                });
                const list = res.individualAnalyses || res.documentAnalyses || res.analyses || [];
                expect(list).toHaveLength(1);
                const fullRepairCalls = invokeTask.mock.calls.filter(([taskType]) => taskType === 'FullRepair');
                expect(fullRepairCalls).toHaveLength(0);
                const capWarnings = warnSpy.mock.calls.filter(([msg]) => String(msg).includes('could not be parsed as JSON'));
                expect(capWarnings).toHaveLength(0);
            } finally {
                warnSpy.mockRestore();
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        });

        test('llm_traces round-trip persists request_params_json.reasoning, validation_errors_json, and grounding_stats_json', async () => {
            const store = createSqliteStore({ dbPath: ':memory:' });
            const run = await store.createAnalysisRun({ queryType: 'oib', queryValue: '12345678901' });
            const runId = run.analysisId || run.id;

            const origKey = process.env.OPENROUTER_API_KEY;
            const origFetch = global.fetch;
            process.env.OPENROUTER_API_KEY = 'test-key';
            global.fetch = jest.fn(async () => ({
                ok: true,
                headers: new Map([['content-type', 'application/json']]),
                json: async () => ({
                    id: 'gen-1',
                    model: 'meta/muse-ember',
                    provider: 'DeepInfra',
                    choices: [{
                        finish_reason: 'stop',
                        message: {
                            content: '{"summary":"Test"}',
                            reasoning: 'Internal reasoning trace',
                        },
                    }],
                    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
                }),
            }));

            try {
                const client = createOpenRouterClient({
                    model: 'meta/muse-ember',
                    reasoning: { max_tokens: 1536, exclude: true },
                    responseFormat: { type: 'json_object' },
                    traceStore: store,
                    runId,
                    taskType: 'ExtractDoc',
                    promptHash: 'hash-123',
                });
                const res = await client.invoke([{ role: 'user', content: 'hi' }]);
                expect(res.traceId).toBeTruthy();
                expect(res.response_metadata.reasoning).toBe('Internal reasoning trace');

                store.updateLlmTraceValidation(res.traceId, {
                    validationErrors: [{ field: 'amounts[0]', code: 'schema-mismatch' }],
                    groundingStats: { total: 2, grounded: 1, ungrounded: 1 },
                });

                const trace = store.getRunTrace({ runId, traceId: res.traceId });
                expect(trace).toBeTruthy();
                expect(trace.requestParams.reasoning).toEqual({ max_tokens: 1536, exclude: true });
                expect(trace.requestParams.response_format).toEqual({ type: 'json_object' });
                expect(trace.validationErrors).toEqual([{ field: 'amounts[0]', code: 'schema-mismatch' }]);
                expect(trace.groundingStats).toEqual({ total: 2, grounded: 1, ungrounded: 1 });
            } finally {
                global.fetch = origFetch;
                if (origKey === undefined) delete process.env.OPENROUTER_API_KEY;
                else process.env.OPENROUTER_API_KEY = origKey;
                store.close();
            }
        });

        test('primary trace preserves initialGaps in validation_errors_json even after successful FieldRepair', async () => {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forensic-gaps-'));
            const txtPath = path.join(tmpDir, 'podnesak.txt');
            fs.writeFileSync(txtPath, 'Kerum d.o.o. u stečaju plaća trošak od 1.000,00 EUR.', 'utf8');

            const store = createSqliteStore({ dbPath: ':memory:' });
            const run = await store.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });
            const runId = run.analysisId || run.id;

            let primaryTraceId = null;
            const invokeTask = jest.fn(async (taskType) => {
                if (taskType === 'ExtractProseChunk' || taskType === 'ExtractDoc') {
                    primaryTraceId = store.insertLlmTrace({
                        runId,
                        taskType,
                        promptHash: 'p-hash-1',
                        requestedModel: 'z-ai/glm-5.3-flash',
                        rawResponse: '{"amounts": "not-an-array"}',
                        finishReason: 'stop',
                    });
                    return {
                        traceId: primaryTraceId,
                        content: JSON.stringify({
                            caseNumber: 'St-2/2013',
                            summary: 'Plaćanje troška.',
                            amounts: 'not-an-array',
                            documentParties: [],
                            propertyFlow: [],
                            proceduralEvents: [],
                        }),
                        response_metadata: { finish_reason: 'stop' },
                    };
                }
                if (taskType === 'FieldRepair') {
                    return {
                        traceId: 'repair-trace-1',
                        content: JSON.stringify({
                            absent: false,
                            value: [{
                                description: 'Trošak postupka',
                                amount: 1000,
                                currency: 'EUR',
                                quote: 'Kerum d.o.o. u stečaju plaća trošak od 1.000,00 EUR.',
                            }],
                        }),
                        response_metadata: { finish_reason: 'stop' },
                    };
                }
                throw new Error(`Unexpected taskType: ${taskType}`);
            });

            try {
                await analyzeClusterDocuments({
                    files: [{ filePath: txtPath, text: 'podnesak.txt', caseNumber: 'St-2/2013' }],
                    caseInfo: { caseNumber: 'St-2/2013' },
                    taskRouter: { invokeTask },
                    sqliteStore: store,
                    runId,
                });
                const trace = store.getRunTrace({ runId, traceId: primaryTraceId });
                expect(trace).toBeTruthy();
                expect(trace.validationErrors).toEqual(expect.arrayContaining([
                    expect.objectContaining({ field: 'amounts', code: 'schema-mismatch' }),
                ]));
                expect(trace.groundingStats).toMatchObject({ total: 1, grounded: 1 });
            } finally {
                store.close();
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        });
    });

    describe('Wave 1.2 — Multi-Currency (CHF) & Croatian Single-Dot Thousands', () => {
        test('DDM Invest II AG 66.019.825,00 CHF preserves CHF, sets valueEur: null, and fires 0 FieldRepair gaps', () => {
            const validated = validateExtraction({
                caseNumber: 'St-2/2013',
                decisionDate: '2024-05-10',
                summary: 'Prijava tražbine DDM Invest II AG u CHF.',
                amounts: [{
                    description: 'DDM Invest II AG',
                    amount: '66.019.825,00',
                    currency: 'CHF',
                    recipientName: 'DDM Invest II AG',
                    quote: 'DDM Invest II AG potražuje 66.019.825,00 CHF',
                }],
                tableRows: [{
                    rbr: '1',
                    creditor: 'DDM Invest II AG',
                    amount: '66.019.825,00',
                    currency: 'CHF',
                    quote: '1 | DDM Invest II AG | 66.019.825,00 CHF',
                }],
            });

            expect(validated.valid).toBe(true);
            expect(validated.gaps).toHaveLength(0);
            expect(validated.value.amounts[0].currency).toBe('CHF');
            expect(validated.value.amounts[0].amount).toBe(66019825);

            const ledger = buildFactLedger([{
                id: 'doc-ddm',
                docId: 'doc-ddm',
                fileName: 'Podnesak_DDM.pdf',
                amounts: validated.value.amounts,
            }]);
            expect(ledger).toHaveLength(2);
            expect(ledger.every((row) => row.currency === 'CHF')).toBe(true);
            expect(ledger[0].value).toBe(66019825);
            expect(ledger[0].valueEur).toBeNull();
        });

        test('single-dot Croatian thousands ("10.000", "500.000") parse as 10000 and 500000', () => {
            expect(asFiniteNumberOrNull('10.000')).toBe(10000);
            expect(asFiniteNumberOrNull('500.000')).toBe(500000);
            expect(asFiniteNumberOrNull('63.38')).toBe(63.38);

            expect(parseAmount('10.000')).toBe(10000);
            expect(parseAmount('500.000')).toBe(500000);
            expect(parseAmount('63.38')).toBe(63.38);
        });
    });

    describe('Wave 1.3 — Producer-to-Consumer INA Triad & Post-2023 Majority Sanitizer', () => {
        test('INA Industrija nafte dd triad (7,121.93 EUR / 7,121.93 HRK / 53,660.16 HRK) via real validateExtraction -> buildFactLedger -> collectFlows -> reconcileFlows produces 0 conflicts', () => {
            const doc1 = validateExtraction({
                caseNumber: 'St-2/2013',
                decisionDate: '2018-06-15',
                amounts: [{
                    description: 'INA Industrija nafte dd',
                    amount: 53660.16,
                    currency: 'HRK',
                    recipientName: 'INA Industrija nafte dd',
                    recipientOib: '27759560625',
                    quote: 'INA Industrija nafte dd, OIB 27759560625: 53.660,16 kn',
                }],
            });
            const doc2 = validateExtraction({
                caseNumber: 'St-2/2013',
                decisionDate: '2023-03-10',
                amounts: [{
                    description: 'INA Industrija nafte dd',
                    amount: 7121.93,
                    currency: 'HRK', // mislabeled HRK on 2023 doc
                    recipientName: 'INA Industrija nafte dd',
                    recipientOib: '27759560625',
                    quote: 'INA Industrija nafte dd, OIB 27759560625: 7.121,93',
                }],
            });
            const doc3 = validateExtraction({
                caseNumber: 'St-2/2013',
                decisionDate: '2024-02-20',
                amounts: [{
                    description: 'INA Industrija nafte dd',
                    amount: 7121.93,
                    currency: 'EUR',
                    recipientName: 'INA Industrija nafte dd',
                    recipientOib: '27759560625',
                    quote: 'INA Industrija nafte dd, OIB 27759560625: 7.121,93 EUR',
                }],
            });

            const analyses = [
                { id: 'd1', docId: 'd1', fileName: 'Tablica2018.pdf', entryDate: '2018-06-15', sourceDocumentLinkId: 'L1', amounts: doc1.value.amounts },
                { id: 'd2', docId: 'd2', fileName: 'Dioba2023.pdf', entryDate: '2023-03-10', sourceDocumentLinkId: 'L2', amounts: doc2.value.amounts },
                { id: 'd3', docId: 'd3', fileName: 'Racun2024.pdf', entryDate: '2024-02-20', sourceDocumentLinkId: 'L3', amounts: doc3.value.amounts },
            ];

            const ledger = buildFactLedger(analyses);
            expect(ledger.length).toBe(3);
            const flows = collectFlows(analyses);
            expect(flows.entries.every((f) => f.amount === undefined)).toBe(true);
            const rec = reconcileFlows(flows, { analyses });
            expect(rec.conflicts).toHaveLength(0);
        });

        test('post-2023 EUR-majority document normalizes mislabeled HRK row without kn/HRK token to EUR while preserving sourceCurrency', () => {
            const amounts = [
                { description: 'Vjerovnik 1', amount: 1000, currency: 'EUR', quote: '1.000,00 EUR' },
                { description: 'Vjerovnik 2', amount: 2000, currency: 'EUR', quote: '2.000,00 EUR' },
                { description: 'Vjerovnik 3', amount: 3000, currency: 'EUR', quote: '3.000,00 EUR' },
                { description: 'Vjerovnik 4', amount: 4000, currency: 'EUR', quote: '4.000,00 EUR' },
                { description: 'Vjerovnik 5', amount: 5000, currency: 'EUR', quote: '5.000,00 EUR' },
                { description: 'Vjerovnik 6', amount: 7121.93, currency: 'HRK', quote: '7.121,93' },
                { description: 'Vjerovnik 7', amount: 753.45, currency: 'HRK', quote: '753,45 kn' },
            ];
            const ledger = buildFactLedger([{
                id: 'doc-post2023',
                docId: 'doc-post2023',
                entryDate: '2024-01-15',
                amounts,
            }]);

            const row6 = ledger.find((r) => r.description === 'Vjerovnik 6');
            const row7 = ledger.find((r) => r.description === 'Vjerovnik 7');
            expect(row6.currency).toBe('EUR');
            expect(row6.valueEur).toBe(7121.93);
            expect(row6.sourceCurrency).toBe('HRK');
            expect(row7.currency).toBe('HRK');
            expect(row7.valueEur).toBeCloseTo(100, 2);
        });
    });

    describe('Wave 1.4 — Verifier Long Table Chunks, FactLedger Wiring & Contradicted Warnings', () => {
        test('Završni račun 1,856-char and 2,937-char chunks are not truncated at 1600 chars and verify deterministically', async () => {
            const pad1 = 'Stavka obračuna troškova stečajnog postupka. '.repeat(60);
            const finalLine1 = '2. Završna dioba | 1.200.000,00';
            const fullChunk1 = `${pad1.slice(0, 1856 - finalLine1.length - 1)}\n${finalLine1}`;
            expect(fullChunk1.length).toBe(1856);
            expect(fullChunk1.indexOf('2. Završna dioba')).toBeGreaterThan(1600);

            const pad2 = 'Popis razlučnih i stečajnih vjerovnika u diobi. '.repeat(80);
            const tail2 = 'Distentus d.o.o. 150.000,00 EUR; Coast d.o.o. 250.000,00 EUR';
            const fullChunk2 = `${pad2.slice(0, 2937 - tail2.length - 1)}\n${tail2}`;
            expect(fullChunk2.length).toBe(2937);
            expect(fullChunk2.indexOf('Distentus')).toBeGreaterThan(1600);

            const store = createSqliteStore({ dbPath: ':memory:' });
            const run = await store.createAnalysisRun({ queryType: 'case_number', queryValue: 'St-2/2013' });
            const runId = run.analysisId || run.id;
            store.persistRunReasoningBundle({
                runId,
                chunks: [
                    { chunkId: 'c-1856', docId: 'd-zr', fileName: 'Završni račun.pdf', text: fullChunk1 },
                    { chunkId: 'c-2937', docId: 'd-zr', fileName: 'Završni račun.pdf', text: fullChunk2 },
                ],
                facts: [],
                parties: [],
            });

            try {
                const report = {
                    findings: [
                        {
                            id: 'f-1',
                            text: '2. Završna dioba iznosi 1.200.000,00 EUR.',
                            citations: [{ chunkId: 'c-1856', fileName: 'Završni račun.pdf' }],
                        },
                        {
                            id: 'f-2',
                            text: 'Distentus d.o.o. 150.000,00 EUR i Coast d.o.o. 250.000,00 EUR.',
                            citations: [{ chunkId: 'c-2937', fileName: 'Završni račun.pdf' }],
                        },
                    ],
                };
                const verified = await verifyReport(report, { factLedger: [], flows: [], analyses: [] }, {
                    sqliteStore: store,
                    runId,
                    creditLatch: { isTripped: () => true },
                });
                expect(verified.findings[0].verificationStatus).toBe('verified_deterministic');
                expect(verified.findings[1].verificationStatus).toBe('verified_deterministic');
            } finally {
                store.close();
            }
        });

        test('reportService -> verifyReport preserves factLedger and records Povrv-57/2026-2 contradiction in narrativeWarnings', async () => {
            const mockRouter = {
                invokeTask: jest.fn(async (taskType) => {
                    if (taskType === 'InvestigateCase' || taskType === 'SynthesizeCase') {
                        return {
                            content: JSON.stringify({
                                schemaVersion: 1,
                                narrative: 'Sažetak postupka Povrv-57/2026-2.',
                                findings: [{
                                    id: 'f-povrv',
                                    text: 'Presuda TS Split Povrv-57/2026-2 je pravomoćno potvrđena od VTS RH.',
                                    confidence: 'high',
                                    citations: [{ sourceId: 'doc-1', fileName: 'Presuda.pdf', text: 'TS Split Povrv-57/2026-2' }],
                                }],
                                openQuestions: [],
                                nextSteps: [],
                            }),
                        };
                    }
                    if (taskType === 'VerifyReport') {
                        return {
                            content: JSON.stringify({
                                verdicts: [{
                                    index: 1,
                                    status: 'contradicted',
                                    reason: 'VTS RH je ukinuo odluku TS Split u predmetu Povrv-57/2026-2.',
                                    confidence: 'high',
                                }],
                            }),
                        };
                    }
                    throw new Error(`Unexpected taskType: ${taskType}`);
                }),
            };

            const pkg = {
                primaryCaseNumber: 'St-2/2013',
                clusterId: 'St-2/2013',
                analyses: [{
                    id: 'doc-1',
                    docId: 'doc-1',
                    fileName: 'Presuda.pdf',
                    amounts: [{
                        description: 'Glavnica Povrv-57/2026-2',
                        amount: 5000,
                        currency: 'EUR',
                        valueEur: 5000,
                        grounded: true,
                    }],
                }],
                factLedger: [{
                    id: 'fact-1',
                    kind: 'amount',
                    description: 'Glavnica Povrv-57/2026-2',
                    value: 5000,
                    valueEur: 5000,
                    currency: 'EUR',
                    grounded: true,
                }],
                flows: [],
                entries: [],
                coverage: { analyzed: 1, total: 1, failed: 0 },
            };

            const report = await generateClusterReport(pkg, {
                taskRouter: mockRouter,
                useCloyster: false,
            });
            expect(report.conflicts.some((c) => c.kind === 'verification')).toBe(true);
            expect(report.meta.verification.narrativeWarnings.some((w) => w.type === 'contradicted_finding')).toBe(true);
            expect(report.meta.verification.narrativeWarnings.some((w) => w.message.includes('Povrv-57/2026-2'))).toBe(true);
        });

        test('finding-14 (VTS-a Povrv-57/2026-2) is NOT auto-verified deterministically when factLedger has grounded 2026-02-27 Prijedlog.pdf row, reaching VerifyReport and getting caught as contradicted', async () => {
            const store = createSqliteStore({ dbPath: ':memory:' });
            const run = await store.createAnalysisRun({ queryType: 'case_number', queryValue: 'St-2/2013' });
            const runId = run.analysisId || run.id;
            store.persistRunReasoningBundle({
                runId,
                chunks: [
                    {
                        chunkId: 'c-rocniste',
                        docId: 'doc-rjesenje',
                        fileName: 'Rješenje - odbijen prigovor na diobeni popis.pdf',
                        text: 'Završno ročište koje nije održano 27. siječnja 2026., zakazano je za 13. svibnja 2026. Rješenjem Visokog trgovačkog suda Pž-188/2026-3 potvrđeno je rješenje.',
                    },
                    {
                        chunkId: 'c-prijedlog',
                        docId: 'doc-prijedlog',
                        fileName: 'Prijedlog.pdf',
                        text: 'Povrv-57/2026-2 od 27. veljače 2026. kojim je naloženo stečajnom dužniku plaćanje 187,50 EUR. Prilog: Rješenje TS u Splitu br. Povrv-57/2026-2.',
                    },
                ],
                facts: [],
                parties: [],
            });

            const mockRouter = {
                invokeTask: jest.fn(async (taskType) => {
                    if (taskType === 'VerifyReport') {
                        return {
                            content: JSON.stringify({
                                verdicts: [{
                                    index: 1,
                                    status: 'contradicted',
                                    reason: 'Ročište 27.01. na 13.05.2026. je navedeno, ali Povrv-57/2026-2 je TS Split, ne VTS.',
                                    confidence: 'high',
                                }],
                            }),
                        };
                    }
                    throw new Error(`Unexpected taskType: ${taskType}`);
                }),
            };

            const report = {
                findings: [{
                    id: 'finding-14',
                    text: 'Završno ročište odgođeno s 27.01.2026. na 13.05.2026., uz rješenje VTS-a Povrv-57/2026-2 od 27.02.2026.',
                    citations: [
                        { chunkId: 'c-rocniste', docId: 'doc-rjesenje', fileName: 'Rješenje - odbijen prigovor na diobeni popis.pdf' },
                        { chunkId: 'c-prijedlog', docId: 'doc-prijedlog', fileName: 'Prijedlog.pdf' },
                    ],
                }],
                openQuestions: [],
                conflicts: [],
                meta: {},
            };

            const evidence = {
                factLedger: [{
                    id: 'fact-povrv-proc',
                    kind: 'procedural_outcome',
                    docId: 'doc-prijedlog',
                    date: '2026-02-27',
                    filingReference: 'Povrv-57/2026-2',
                    description: 'Povrv-57/2026-2 od 27.02.2026. TS u Splitu nalaže plaćanje troškova postupka 187,50 EUR.',
                    quote: 'Povrv-57/2026-2 od 27. veljače 2026. ... Rješenje TS u Splitu br. Povrv-57/2026-2',
                    grounded: true,
                    parties: { recipientName: 'Odvjetnik Ante Kukoč' },
                }],
                flows: { entries: [] },
                analyses: [],
            };

            try {
                const verified = await verifyReport(report, evidence, {
                    sqliteStore: store,
                    runId,
                    taskRouter: mockRouter,
                });
                expect(mockRouter.invokeTask).toHaveBeenCalledWith('VerifyReport', expect.anything(), expect.anything());
                expect(verified.findings[0].verificationStatus).toBe('unverified');
                expect(verified.findings[0].verificationNote).toContain('TS Split');
                expect(verified.meta.verification.deterministicVerifiedCount).toBe(0);
                expect(verified.meta.verification.narrativeWarnings.some((w) => w.type === 'contradicted_finding')).toBe(true);
            } finally {
                store.close();
            }
        });
    });
});
