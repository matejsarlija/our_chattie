'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSqliteStore } = require('../services/sqliteStore');
const { createCreditExhaustedLatch } = require('../llm/creditLatch');
const { createTaskRouter } = require('../llm/taskRouter');
const { createRunBus, formatRunEvent } = require('../http/runBus');
const {
    investigateCaseWithCloyster,
    buildCompactCaseBrief,
    HARD_MAX_TURNS,
} = require('../court-analysis/reasoning/synthesis/cloysterInvestigator');
const { createCloysterToolExecutor } = require('../court-analysis/reasoning/synthesis/cloysterTools');

function setupTempDb() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloyster-test-'));
    const sqliteStore = createSqliteStore({ dataDir: tmpDir });
    return { tmpDir, sqliteStore };
}

function seedRunWithCatalog(sqliteStore, runId) {
    sqliteStore.insertRunChunks({
        runId,
        chunks: [
            {
                chunkId: 'chunk-real-1',
                docId: 'doc-dioba-v2',
                fileName: 'Diobeni popis v2.pdf',
                caseNumber: '4 St-2/2013-747',
                sourceEntryIndex: 1,
                pageNumbers: [1, 2],
                startIndex: 0,
                endIndex: 120,
                text: 'Vjerovnik INA d.d. (OIB 27759560625) utvrđena tražbina 1.200.000,00 EUR, namirenje 1,20%.',
            },
        ],
    });
    sqliteStore.insertRunFacts({
        runId,
        facts: [
            {
                id: 'fact-1',
                kind: 'amount',
                description: 'Utvrđena tražbina INA d.d.',
                value: 1200000,
                valueEur: 1200000,
                currency: 'EUR',
                date: '2025-02-19',
                grounded: true,
                docId: 'doc-dioba-v2',
                sourceChunkId: 'chunk-real-1',
                sourceEntryIndex: 1,
                sourceStartIndex: 0,
                sourceEndIndex: 88,
                sourcePages: [1],
            },
        ],
    });
    sqliteStore.persistSupersessionGraph({
        runId,
        documents: [
            {
                docId: 'doc-dioba-v1',
                sourceEntryIndex: 0,
                filingReference: '4 St-2/2013-500',
                trackKey: 'track:dioba:4 St-2/2013:zavrsna:I_visi_red',
                snapshot: { fileName: 'Diobeni popis v1.pdf', rowCount: 201 },
            },
            {
                docId: 'doc-dioba-v2',
                sourceEntryIndex: 1,
                filingReference: '4 St-2/2013-747',
                trackKey: 'track:dioba:4 St-2/2013:zavrsna:I_visi_red',
                snapshot: { fileName: 'Diobeni popis v2.pdf', rowCount: 201 },
            },
        ],
        edges: [
            {
                id: 'edge-1',
                fromDocId: 'doc-dioba-v2',
                toDocId: 'doc-dioba-v1',
                type: 'amends',
                details: { rateBefore: '1,23%', rateAfter: '1,20%' },
            },
        ],
        revisionDiffs: [
            {
                id: 'diff-1',
                docId: 'doc-dioba-v2',
                baseDocId: 'doc-dioba-v1',
                trackKey: 'track:dioba:4 St-2/2013:zavrsna:I_visi_red',
                summary: 'Ispravak stope namirenja 1,23% -> 1,20%',
                delta: { rateBefore: 1.23, rateAfter: 1.20 },
            },
        ],
        currentState: [
            {
                trackKey: 'track:dioba:4 St-2/2013:zavrsna:I_visi_red',
                docId: 'doc-dioba-v2',
                filingReference: '4 St-2/2013-747',
                status: 'active',
                activeRowCount: 201,
            },
        ],
    });
}

describe('Cloyster Investigator [R382-017]', () => {
    test('executes bounded SQLite/FTS5 tool loop, disables tools on final turn, emits <300B SSE deltas, and cites real chunk_id', async () => {
        const { tmpDir, sqliteStore } = setupTempDb();
        try {
            const run = await sqliteStore.createAnalysisRun({
                queryType: 'oib',
                queryValue: '66124057408',
                scanDepth: 'full',
            });
            seedRunWithCatalog(sqliteStore, run.id);

            const runBus = createRunBus({ analysisStore: sqliteStore });
            const sseFrames = [];
            const emittedEvents = [];
            runBus.subscribe(run.id, (msg) => {
                if (msg?.frame) sseFrames.push(msg.frame);
            });

            const routerCalls = [];
            const mockRouter = {
                invokeTask: jest.fn(async (_taskType, _messages, opts) => {
                    routerCalls.push({ toolChoice: opts.toolChoice, hasTools: Array.isArray(opts.tools) && opts.tools.length > 0 });
                    if (routerCalls.length === 1) {
                        return {
                            content: '',
                            tool_calls: [
                                { id: 'tc-1', type: 'function', function: { name: 'fts_search', arguments: '{"query":"INA"}' } },
                                { id: 'tc-2', type: 'function', function: { name: 'query_diffs', arguments: '{}' } },
                                { id: 'tc-3', type: 'function', function: { name: 'query_facts', arguments: '{"kind":"amount"}' } },
                                { id: 'tc-4', type: 'function', function: { name: 'read_chunk', arguments: '{"chunkId":"chunk-real-1"}' } },
                                { id: 'tc-5', type: 'function', function: { name: 'query_creditor', arguments: '{"query":"INA"}' } },
                            ],
                            usage_metadata: { input_tokens: 1200, output_tokens: 80, total_tokens: 1280 },
                        };
                    }
                    return {
                        content: JSON.stringify({
                            narrative: 'Predmet 4 St-2/2013-747: ispravak diobenog popisa s 1,23% na 1,20%.',
                            findings: [
                                {
                                    text: 'Tražbina INA d.d. iznosi 1.200.000,00 EUR uz stopu namirenja 1,20%.',
                                    confidence: 'high',
                                    citations: [{ chunkId: 'chunk-real-1', text: 'utvrđena tražbina 1.200.000,00 EUR' }],
                                },
                            ],
                            openQuestions: [],
                        }),
                        usage_metadata: { input_tokens: 1800, output_tokens: 140, total_tokens: 1940 },
                    };
                }),
            };

            const brief = buildCompactCaseBrief(
                { clusterId: '4 St-2/2013', primaryCaseNumber: '4 St-2/2013-747', coverage: { analyzed: 10, total: 10 } },
                { sqliteStore, runId: run.id },
            );
            expect(brief).toContain('ACTIVE FRONTIER');
            expect(brief).toContain('1,23% -> 1,20%');

            const report = await investigateCaseWithCloyster(
                {
                    clusterId: '4 St-2/2013',
                    primaryCaseNumber: '4 St-2/2013-747',
                    coverage: { analyzed: 10, total: 10, failed: 0, partial: 0 },
                    entries: [],
                },
                {
                    sqliteStore,
                    runId: run.id,
                    taskRouter: mockRouter,
                    onStage: (evt) => {
                        emittedEvents.push(evt);
                        runBus.publish({
                            runId: run.id,
                            eventType: evt.step,
                            message: evt.message,
                            metadata: evt.metadata,
                        });
                    },
                },
            );

            // Wait a tick for async runBus.publish
            await new Promise((r) => setTimeout(r, 30));

            expect(report.generationMode).toBe('llm');
            expect(report.nextSteps).toEqual([]);
            expect(report.findings).toHaveLength(1);
            expect(report.findings[0].citations[0]).toMatchObject({
                chunkId: 'chunk-real-1',
                source: 'Diobeni popis v2.pdf',
                docId: 'doc-dioba-v2',
                fileName: 'Diobeni popis v2.pdf',
                sourcePages: [1, 2],
            });
            expect(routerCalls[0].toolChoice).toBe('auto');
            expect(routerCalls[0].hasTools).toBe(true);

            expect(emittedEvents.length).toBeGreaterThanOrEqual(1);
            for (const evt of emittedEvents) {
                expect(Buffer.byteLength(JSON.stringify(evt))).toBeLessThan(300);
            }
            expect(sseFrames.length).toBeGreaterThanOrEqual(1);
            for (const frame of sseFrames) {
                expect(Buffer.byteLength(frame)).toBeLessThan(2048);
            }
        } finally {
            sqliteStore.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('enforces HARD_MAX_TURNS (12), disables tools on final turn, and caps inspect_page_vision at 4 pages with post-cleanup fallback', async () => {
        const { tmpDir, sqliteStore } = setupTempDb();
        try {
            const run = await sqliteStore.createAnalysisRun({
                queryType: 'oib',
                queryValue: '66124057408',
                scanDepth: 'balanced',
            });
            seedRunWithCatalog(sqliteStore, run.id);

            const dummyPdf = path.join(tmpDir, 'dioba.pdf');
            fs.writeFileSync(dummyPdf, '%PDF-1.4\n');
            const visionHandler = jest.fn(async ({ page }) => ({ summary: `Page ${page} visual check` }));

            const calls = [];
            const mockRouter = {
                invokeTask: jest.fn(async (_taskType, messages, opts) => {
                    calls.push({ turn: calls.length + 1, toolChoice: opts.toolChoice, hasTools: Boolean(opts.tools) });
                    if (calls.length <= 5) {
                        return {
                            content: '',
                            tool_calls: [
                                {
                                    id: `vis-${calls.length}`,
                                    type: 'function',
                                    function: {
                                        name: 'inspect_page_vision',
                                        arguments: JSON.stringify({ docId: 'doc-dioba-v2', page: calls.length }),
                                    },
                                },
                                {
                                    id: `missing-${calls.length}`,
                                    type: 'function',
                                    function: {
                                        name: 'inspect_page_vision',
                                        arguments: JSON.stringify({ docId: 'doc-cleaned-up', page: 1 }),
                                    },
                                },
                            ],
                            usage_metadata: { input_tokens: 500, output_tokens: 40, total_tokens: 540 },
                        };
                    }
                    if (opts.toolChoice === 'none') {
                        // Inspect that 5th vision page was capped and missing PDF returned fallback
                        const toolMsgs = messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content));
                        const capped = toolMsgs.find((m) => String(m.reason || '').includes('Vision page cap'));
                        const cleanedUp = toolMsgs.find((m) => String(m.reason || '').includes('post-cleanup'));
                        expect(capped).toBeTruthy();
                        expect(cleanedUp).toMatchObject({ available: false });
                        return {
                            content: JSON.stringify({ narrative: 'Konačni nalaz.', findings: [], openQuestions: [] }),
                            usage_metadata: { input_tokens: 600, output_tokens: 30, total_tokens: 630 },
                        };
                    }
                    return {
                        content: '',
                        tool_calls: [{ id: `q-${calls.length}`, type: 'function', function: { name: 'query_diffs', arguments: '{}' } }],
                        usage_metadata: { input_tokens: 500, output_tokens: 20, total_tokens: 520 },
                    };
                }),
            };

            const report = await investigateCaseWithCloyster(
                {
                    clusterId: '4 St-2/2013',
                    sourceDocuments: [{ docId: 'doc-dioba-v2', filePath: dummyPdf }],
                    coverage: { analyzed: 1, total: 1 },
                },
                {
                    sqliteStore,
                    runId: run.id,
                    taskRouter: mockRouter,
                    maxTurns: 99, // Must clamp to HARD_MAX_TURNS (12)
                    visionHandler,
                },
            );

            expect(calls).toHaveLength(HARD_MAX_TURNS);
            expect(calls[HARD_MAX_TURNS - 1].toolChoice).toBe('none');
            expect(calls[HARD_MAX_TURNS - 1].hasTools).toBe(false);
            expect(visionHandler).toHaveBeenCalledTimes(4);
            expect(report.meta.cloyster.maxTurns).toBe(HARD_MAX_TURNS);
            expect(report.meta.cloyster.visionPagesUsed).toBe(4);
        } finally {
            sqliteStore.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('degrades gracefully on mid-loop HTTP 402, preserving Turns 1..k-1 traces and returning partial fallback report', async () => {
        const { tmpDir, sqliteStore } = setupTempDb();
        try {
            const run = await sqliteStore.createAnalysisRun({
                queryType: 'oib',
                queryValue: '66124057408',
                scanDepth: 'balanced',
            });
            seedRunWithCatalog(sqliteStore, run.id);
            const creditLatch = createCreditExhaustedLatch({ runId: run.id, sqliteStore });

            let turn = 0;
            const router = createTaskRouter({
                creditLatch,
                sqliteStore,
                runId: run.id,
                clientFactory: () => ({
                    invoke: async () => {
                        turn += 1;
                        if (turn === 1) {
                            sqliteStore.insertLlmTrace({
                                id: 'trace-turn-1',
                                runId: run.id,
                                taskType: 'InvestigateCase',
                                promptHash: 'ph-1',
                                requestedModel: 'google/gemini-2.5-flash',
                                rawResponse: '{"tool_calls":[]}',
                            });
                            return {
                                content: '',
                                tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'query_diffs', arguments: '{}' } }],
                                usage_metadata: { input_tokens: 400, output_tokens: 30, total_tokens: 430 },
                            };
                        }
                        const err = new Error('OpenRouter request failed (402): Insufficient credits');
                        err.status = 402;
                        throw err;
                    },
                }),
            });

            const report = await investigateCaseWithCloyster(
                {
                    clusterId: '4 St-2/2013',
                    primaryCaseNumber: '4 St-2/2013-747',
                    coverage: { analyzed: 2, total: 2 },
                },
                {
                    sqliteStore,
                    runId: run.id,
                    creditLatch,
                    taskRouter: router,
                },
            );

            expect(creditLatch.isTripped()).toBe(true);
            expect(report.generationMode).toBe('deterministic_fallback');
            expect(report.status).toBe('partial');
            expect(report.partial_reason).toBe('provider-credits-exhausted');
            expect(report.meta.cloyster).toMatchObject({
                turnsCompleted: 1,
                degradedMidLoop: true,
                currentStateTracks: 1,
                revisionDiffsCount: 1,
            });
            const { traces } = sqliteStore.listRunTraces({ runId: run.id });
            expect(traces.length).toBeGreaterThanOrEqual(1);
        } finally {
            sqliteStore.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('nudges once when model stops with <2 tool calls, and preserves nextSteps and human-readable citation.source', async () => {
        const { tmpDir, sqliteStore } = setupTempDb();
        try {
            const run = await sqliteStore.createAnalysisRun({
                queryType: 'oib',
                queryValue: '66124057408',
                scanDepth: 'balanced',
            });
            seedRunWithCatalog(sqliteStore, run.id);

            let turn = 0;
            const mockRouter = {
                invokeTask: jest.fn(async (_taskType, messages) => {
                    turn += 1;
                    if (turn === 1) {
                        return {
                            content: '',
                            tool_calls: [
                                { id: 'tc-1', type: 'function', function: { name: 'read_chunk', arguments: '{"chunkId":"chunk-real-1"}' } },
                            ],
                            usage_metadata: { input_tokens: 400, output_tokens: 30, total_tokens: 430 },
                        };
                    }
                    if (turn === 2) {
                        // Model prematurely attempts to emit JSON after only 1 tool call
                        return {
                            content: JSON.stringify({
                                narrative: 'Preuranjeni sažetak.',
                                findings: [],
                                openQuestions: [],
                                nextSteps: ['Korak 1'],
                            }),
                            usage_metadata: { input_tokens: 500, output_tokens: 40, total_tokens: 540 },
                        };
                    }
                    if (turn === 3) {
                        // Should have received the depth nudge in messages
                        const lastUser = messages[messages.length - 1];
                        expect(lastUser.role).toBe('user');
                        expect(lastUser.content).toMatch(/najmanje 2 različita poziva alata/i);
                        return {
                            content: '',
                            tool_calls: [
                                { id: 'tc-2', type: 'function', function: { name: 'query_diffs', arguments: '{}' } },
                            ],
                            usage_metadata: { input_tokens: 600, output_tokens: 30, total_tokens: 630 },
                        };
                    }
                    return {
                        content: JSON.stringify({
                            narrative: 'Potpuni izvještaj nakon višestruke provjere.',
                            findings: [
                                {
                                    text: 'Utvrđena tražbina INA d.d.',
                                    confidence: 'high',
                                    citations: [{ chunkId: 'chunk-real-1', text: 'utvrđena tražbina 1.200.000,00 EUR' }],
                                },
                            ],
                            openQuestions: ['Je li pravomoćna odluka VTS-a?'],
                            nextSteps: [
                                'Provjeriti pravomoćnost rješenja o diobi.',
                                'Zatražiti uvid u popis unovčenih nekretnina.',
                                'Pratiti status žalbe na VTS-u.',
                            ],
                        }),
                        usage_metadata: { input_tokens: 700, output_tokens: 100, total_tokens: 800 },
                    };
                }),
            };

            const report = await investigateCaseWithCloyster(
                { clusterId: '4 St-2/2013', primaryCaseNumber: '4 St-2/2013-747', coverage: { analyzed: 1, total: 1 } },
                { sqliteStore, runId: run.id, taskRouter: mockRouter },
            );

            expect(mockRouter.invokeTask).toHaveBeenCalledTimes(4);
            expect(report.narrative).toContain('Potpuni izvještaj');
            expect(report.nextSteps).toHaveLength(3);
            expect(report.findings[0].citations[0].source).toBe('Diobeni popis v2.pdf');
            expect(report.findings[0].citations[0].source).not.toBe('chunk-real-1');
            expect(report.meta.cloyster.distinctToolsUsed).toEqual(['read_chunk', 'query_diffs']);
        } finally {
            sqliteStore.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('rejects placeholder chunkId ("none") and hydrates a real clickable chunk via FTS5 searchRunChunks', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloyster-cit-hydrate-'));
        const sqliteStore = createSqliteStore({ dbPath: path.join(tmpDir, 'hydrate.db') });
        try {
            const run = await sqliteStore.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });
            sqliteStore.insertRunChunks({
                runId: run.id,
                chunks: [{
                    id: 'chunk-borik-sale',
                    docId: 'doc-borik-1',
                    fileName: 'Izvješće o unovčenju Borik.pdf',
                    caseNumber: 'St-2/2013',
                    pageNumbers: [4],
                    startIndex: 0,
                    endIndex: 110,
                    text: 'Unovčenje nekretnine Robna kuća Borik u Zadru ostvarilo je 7.650.840,77 EUR uz založno pravo B2 Kapitala.',
                }],
            });
            const insertedChunkId = sqliteStore.searchRunChunks({ runId: run.id, docId: 'doc-borik-1', query: '' }).chunks[0].chunkId;
            const mockRouter = {
                invokeTask: jest.fn(async () => ({
                    content: JSON.stringify({
                        narrative: '### 1. Status i tijek stečajnog postupka\nSažetak.',
                        findings: [{
                            text: 'Robna kuća Borik u Zadru unovčena je za 7.650.840,77 EUR.',
                            confidence: 'high',
                            citations: [{ chunkId: 'none', text: 'Robna kuća Borik u Zadru 7.650.840,77 EUR' }],
                        }],
                        openQuestions: [],
                        nextSteps: ['Provjeriti završni diobeni popis.'],
                    }),
                    usage_metadata: { input_tokens: 400, output_tokens: 80, total_tokens: 480 },
                })),
            };

            const report = await investigateCaseWithCloyster(
                { clusterId: 'St-2/2013', primaryCaseNumber: 'St-2/2013', coverage: { analyzed: 1, total: 1 } },
                { sqliteStore, runId: run.id, taskRouter: mockRouter, maxTurns: 1 },
            );

            expect(report.findings[0].citations[0]).toMatchObject({
                chunkId: insertedChunkId,
                docId: 'doc-borik-1',
                fileName: 'Izvješće o unovčenju Borik.pdf',
                source: 'Izvješće o unovčenju Borik.pdf',
            });
            expect(report.findings[0].citations[0].chunkId).not.toBe('none');
        } finally {
            sqliteStore.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    // #20 — conflicts[] and openQuestions[] gain chunkId/docId provenance via
    // FTS5 searchRunChunks; placeholder "none" ids are stripped, not trusted.
    test('hydrates chunkId/docId onto report.conflicts[] and openQuestions[] via FTS5, rejecting placeholders', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloyster-risk-prov-'));
        const sqliteStore = createSqliteStore({ dbPath: path.join(tmpDir, 'risk.db') });
        try {
            const run = await sqliteStore.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });
            sqliteStore.insertRunChunks({
                runId: run.id,
                chunks: [{
                    chunkId: 'chunk-borik-sale',
                    docId: 'doc-borik-1',
                    fileName: 'Izvješće o unovčenju Borik.pdf',
                    caseNumber: 'St-2/2013',
                    pageNumbers: [4],
                    startIndex: 0,
                    endIndex: 110,
                    text: 'Unovčenje nekretnine Robna kuća Borik u Zadru ostvarilo je 7.650.840,77 EUR uz založno pravo B2 Kapitala.',
                }],
            });
            const mockRouter = {
                invokeTask: jest.fn(async () => ({
                    content: JSON.stringify({
                        narrative: '### 1. Status i tijek stečajnog postupka\nSažetak.',
                        findings: [],
                        openQuestions: ['Koliko je ostvareno unovčenjem nekretnine Borik u Zadru?'],
                        nextSteps: [],
                    }),
                    usage_metadata: { input_tokens: 400, output_tokens: 80, total_tokens: 480 },
                })),
            };

            const report = await investigateCaseWithCloyster(
                {
                    clusterId: 'St-2/2013',
                    primaryCaseNumber: 'St-2/2013',
                    coverage: { analyzed: 1, total: 1 },
                    reconciliation: {
                        conflicts: [
                            {
                                finding: 'Unovčenje nekretnine Borik: 7.650.840,77 EUR vs 6.100.000,00 EUR.',
                                reason: 'Različiti iznosi u dva dokumenta.',
                                sources: ['link-1'],
                                source: 'reconciliation',
                                kind: 'arithmetic',
                            },
                            {
                                finding: 'Potpuno nepoznat tekst bez ijednog ključa.',
                                sources: [],
                                source: 'reconciliation',
                                kind: 'verification',
                                chunkId: 'none',
                            },
                        ],
                        openQuestions: [],
                    },
                },
                { sqliteStore, runId: run.id, taskRouter: mockRouter, maxTurns: 1 },
            );

            expect(report.conflicts).toHaveLength(2);
            expect(report.conflicts[0]).toMatchObject({
                chunkId: 'chunk-borik-sale',
                docId: 'doc-borik-1',
                fileName: 'Izvješće o unovčenju Borik.pdf',
                sourcePages: [4],
            });
            // placeholder "none" is stripped; no FTS hit for the unrelated text
            expect(report.conflicts[1].chunkId).toBeUndefined();
            expect(report.conflicts[1].docId).toBeUndefined();
            // LLM open-question string hydrated into a provenance-carrying object
            expect(report.openQuestions[0]).toMatchObject({
                text: 'Koliko je ostvareno unovčenjem nekretnine Borik u Zadru?',
                chunkId: 'chunk-borik-sale',
                docId: 'doc-borik-1',
            });
        } finally {
            sqliteStore.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    // #20 — hydrateRiskProvenance is idempotent and a no-op without a store/runId.
    test('hydrateRiskProvenance keeps existing pointers and degrades safely without sqliteStore', () => {
        const { hydrateRiskProvenance } = require('../court-analysis/reasoning/synthesis/cloysterInvestigator');
        const report = {
            conflicts: [{ finding: 'f', chunkId: 'chunk-x', docId: 'doc-x' }],
            openQuestions: ['Pitanje bez spremljenog pokazivača.'],
        };
        const out = hydrateRiskProvenance(report, { sqliteStore: null, runId: null });
        expect(out).toBe(report);
        const withStore = hydrateRiskProvenance(report, {
            sqliteStore: { searchRunChunks: () => ({ chunks: [] }) },
            runId: 'run-1',
        });
        expect(withStore.conflicts[0]).toMatchObject({ chunkId: 'chunk-x', docId: 'doc-x' });
        // no FTS hit -> string question stays a string (calm absent state)
        expect(withStore.openQuestions[0]).toBe('Pitanje bez spremljenog pokazivača.');
    });

    test('fts_search auto-falls back AND -> OR on >= 3 tokens with 0 hits and caps per-docId diversity', async () => {
        const calls = [];
        const mockStore = {
            searchRunChunks: ({ operator }) => {
                calls.push(operator);
                if (operator === 'AND') return { chunks: [], total: 0 };
                return {
                    chunks: [
                        { chunkId: 'c1', docId: 'doc-a', rank: -1 },
                        { chunkId: 'c2', docId: 'doc-a', rank: -2 },
                        { chunkId: 'c3', docId: 'doc-a', rank: -3 },
                        { chunkId: 'c4', docId: 'doc-a', rank: -4 },
                        { chunkId: 'c5', docId: 'doc-b', rank: -5 },
                    ],
                    total: 5,
                };
            },
        };
        const { executeTool } = createCloysterToolExecutor({ sqliteStore: mockStore, runId: 'run-1' });
        const raw = await executeTool('fts_search', { query: 'stečajni upravitelj dioba', limit: 4 });
        const parsed = JSON.parse(raw);
        expect(calls).toEqual(['AND', 'OR']);
        expect(parsed.requestedOperator).toBe('AND');
        expect(parsed.fallbackOperator).toBe('OR');
        expect(parsed.chunks.map((c) => c.chunkId)).toEqual(['c1', 'c2', 'c3', 'c5']);
        expect(parsed.returnedCount).toBe(4);
        expect(parsed.truncated).toBe(true);
    });

    test('query_facts packs valid JSON within budget and passes sortBy', async () => {
        const received = [];
        const mockStore = {
            listRunFacts: (opts) => {
                received.push(opts.sortBy);
                return {
                    facts: Array.from({ length: 10 }, (_, i) => ({
                        id: `f-${i}`,
                        kind: 'amount',
                        description: `Stavka ${i} ${'x'.repeat(200)}`,
                        value: 1000 - i,
                        valueEur: 1000 - i,
                        currency: 'EUR',
                        grounded: true,
                    })),
                    total: 10,
                };
            },
        };
        const { executeTool } = createCloysterToolExecutor({ sqliteStore: mockStore, runId: 'run-1', maxResultChars: 1200 });
        const raw = await executeTool('query_facts', { sortBy: 'amount_desc', limit: 10 });
        const parsed = JSON.parse(raw);
        expect(received).toEqual(['amount_desc']);
        expect(raw.length).toBeLessThanOrEqual(1200);
        expect(parsed.returnedCount).toBeLessThan(10);
        expect(parsed.total).toBe(10);
        expect(parsed.truncated).toBe(true);
    });

    test('query_creditor compacts aliases, trims quote, and prioritizes non-party facts', async () => {
        const mockStore = {
            listRunParties: () => ({
                parties: [{
                    partyId: 'p-1',
                    canonicalName: 'TEST d.o.o.',
                    oib: '12345678901',
                    roles: ['vjerovnik'],
                    aliases: Array.from({ length: 20 }, (_, i) => `Alias ${i}`),
                    activeClaimTotalEur: 500,
                    factCount: 3,
                }],
            }),
            listRunFacts: () => ({
                facts: [
                    { id: 'f-party', kind: 'party', description: 'Party sighting', raw: { quote: 'q'.repeat(250) } },
                    { id: 'f-amt', kind: 'amount', description: 'Claim', value: 500, currency: 'EUR', raw: { quote: 'a'.repeat(250) } },
                ],
                total: 2,
            }),
        };
        const { executeTool } = createCloysterToolExecutor({ sqliteStore: mockStore, runId: 'run-1' });
        const parsed = JSON.parse(await executeTool('query_creditor', { query: 'TEST' }));
        expect(parsed.parties[0].aliases).toHaveLength(5);
        expect(parsed.parties[0].aliasCount).toBe(20);
        expect(parsed.facts[0].id).toBe('f-amt');
        expect(parsed.facts[0].quote.length).toBeLessThanOrEqual(180);
    });

    test('query_diffs compacts revisionDiffs and read_chunk deduplicates pageNumbers', async () => {
        const mockStore = {
            getSupersessionGraph: () => ({
                revisionDiffs: [{
                    diff_json: JSON.stringify({
                        id: 'd1',
                        docId: 'doc-2',
                        baseDocId: 'doc-1',
                        fileName: 'new.pdf',
                        baseFileName: 'old.pdf',
                        trackKey: 'track:dioba:1',
                        relation: 'supersedes',
                        summary: 'Updated',
                        changes: [{
                            key: 'k1',
                            change: 'modified',
                            before: { valueEur: 100, currency: 'EUR', extraHugeField: 'x'.repeat(500) },
                            after: { valueEur: 200, currency: 'EUR', sourceChunkId: 'c-1', extraHugeField: 'y'.repeat(500) },
                        }],
                    }),
                }],
                edges: [],
                documents: [],
            }),
            getRunChunk: () => ({
                chunkId: 'c-1',
                page_numbers_json: JSON.stringify([37, 36, 36, 37, 36]),
            }),
            db: {
                prepare: () => ({
                    all: () => [{
                        chunk_id: 'c-1',
                        doc_id: 'doc-1',
                        file_name: 'a.pdf',
                        case_number: 'St-1/2020',
                        source_entry_index: 0,
                        page_numbers_json: JSON.stringify([37, 36, 36, 37]),
                        start_index: 0,
                        end_index: 10,
                        text: 'hello',
                    }],
                }),
            },
        };
        const { executeTool: execDiffs } = createCloysterToolExecutor({
            sqliteStore: {
                getSupersessionGraph: mockStore.getSupersessionGraph,
            },
            runId: 'run-1',
        });
        const diffsParsed = JSON.parse(await execDiffs('query_diffs', {}));
        expect(diffsParsed.revisionDiffs[0].changes[0]).toEqual({
            key: 'k1',
            change: 'modified',
            description: null,
            beforeAmount: 100,
            afterAmount: 200,
            currency: 'EUR',
            chunkId: 'c-1',
        });

        const { executeTool: execChunk } = createCloysterToolExecutor({ sqliteStore: mockStore, runId: 'run-1' });
        const chunkParsed = JSON.parse(await execChunk('read_chunk', { docId: 'doc-1' }));
        expect(chunkParsed.chunks[0].pageNumbers).toEqual([36, 37]);
    });

    test('buildCompactCaseBrief formats OPEN APPEALS with fileName, filingReference, date, and 12-char docId', () => {
        const brief = buildCompactCaseBrief({
            primaryCaseNumber: 'St-2/2013',
            sourceDocuments: [
                { docId: 'a9557e18c514ffffffff', fileName: 'Žalba.pdf', filingReference: 'St-2/2013-1214', entryDate: '2026-06-08' },
                { docId: 'bb1bbca22b10eeeeeeee', fileName: 'Rješenje.pdf', filingReference: 'St-2/2013-1182', entryDate: '2025-12-17' },
            ],
            supersessionGraph: {
                edges: [{ fromDocId: 'a9557e18c514ffffffff', toDocId: 'bb1bbca22b10eeeeeeee', type: 'appeals' }],
            },
        });
        expect(brief).toContain('Žalba.pdf (St-2/2013-1214, 2026-06-08, doc=a9557e18c514) -> Rješenje.pdf (St-2/2013-1182, 2025-12-17, doc=bb1bbca22b10)');
    });

    test('query_creditor prioritizes SQLite non-party facts ahead of earlier party sightings even when party count > limit', async () => {
        const { tmpDir, sqliteStore } = setupTempDb();
        try {
            const run = await sqliteStore.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408', scanDepth: 'balanced' });
            const manyPartyFacts = Array.from({ length: 12 }, (_, i) => ({
                id: `party-fact-${i}`,
                kind: 'party',
                description: `Sighting ${i}`,
                canonicalPartyId: 'oib:66124057408',
                grounded: true,
            }));
            sqliteStore.persistRunReasoningBundle({
                runId: run.id,
                parties: [{
                    canonicalPartyId: 'oib:66124057408',
                    name: 'Kerum d.o.o. u stečaju',
                    oib: '66124057408',
                    roles: ['duznik'],
                    aliases: ['Kerum d.o.o.'],
                    activeClaimTotalEur: 0,
                    factCount: 13,
                }],
                facts: [
                    ...manyPartyFacts,
                    {
                        id: 'amt-fact-1',
                        kind: 'amount',
                        description: 'Utvrđena tražbina II. reda',
                        value: 500000,
                        valueEur: 500000,
                        currency: 'EUR',
                        canonicalPartyId: 'oib:66124057408',
                        grounded: true,
                    },
                ],
                chunks: [{
                    chunkId: 'chunk-dup-pages',
                    docId: 'doc-zavrsni',
                    fileName: 'Završni račun.pdf',
                    pageNumbers: [37, 36, 36, 37, 36],
                    text: 'Unovčenje dugotrajne imovine',
                }],
            });

            const { executeTool } = createCloysterToolExecutor({ sqliteStore, runId: run.id });
            const credParsed = JSON.parse(await executeTool('query_creditor', { oib: '66124057408', limit: 5 }));
            expect(credParsed.facts[0]).toMatchObject({ id: 'amt-fact-1', kind: 'amount', valueEur: 500000 });
            expect(credParsed.total).toBe(13);

            const ftsParsed = JSON.parse(await executeTool('fts_search', { query: 'unovčenje', limit: 5 }));
            expect(ftsParsed.chunks[0].pageNumbers).toEqual([36, 37]);
            const readParsed = JSON.parse(await executeTool('read_chunk', { chunkId: 'chunk-dup-pages' }));
            expect(readParsed.chunk.pageNumbers).toEqual([36, 37]);
        } finally {
            sqliteStore.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('dump-cloyster-trace renderTraceMarkdown unpacks user_prompt messages and raw_response', () => {
        const { renderTraceMarkdown } = require('../scripts/dump-cloyster-trace');
        const md = renderTraceMarkdown(
            { id: 'run-trace-1', status: 'done', query_type: 'oib', query_value: '66124057408', created_at: '2026-12-10T15:00:00Z' },
            [
                {
                    id: 'tr-1',
                    task_type: 'InvestigateCase',
                    segment_id: 'cloyster-turn-1',
                    actual_model: 'meta/muse-ember-1.1:free',
                    actual_provider: 'Google',
                    finish_reason: 'stop',
                    input_tokens: 1200,
                    output_tokens: 300,
                    reasoning_tokens: 50,
                    cost_usd: 0,
                    latency_ms: 2100,
                    created_at: '2026-12-10T16:48:00Z',
                    user_prompt: JSON.stringify([
                        { role: 'system', content: 'You are Cloyster.' },
                        { role: 'user', content: 'CASE BRIEF: ST-2/2013' },
                        {
                            role: 'assistant',
                            content: 'Checking fts.',
                            tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'fts_search', arguments: '{"query":"diobeni"}' } }],
                        },
                        { role: 'tool', tool_call_id: 'tc-1', content: '{"chunks":[],"total":0}' },
                    ]),
                    raw_response: JSON.stringify({
                        narrative: '### 1. Status\nSve provjereno.',
                        findings: [{ text: 'Nalaz 1', confidence: 'high', citations: [{ chunkId: 'c1' }] }],
                        openQuestions: ['Pitanje 1'],
                        nextSteps: ['Korak 1'],
                    }),
                },
                {
                    id: 'tr-2',
                    task_type: 'VerifyReport',
                    actual_model: 'meta/muse-ember-1.1:free',
                    actual_provider: 'Meta',
                    input_tokens: 500,
                    output_tokens: 100,
                    reasoning_tokens: 80,
                    cost_usd: 0,
                    created_at: '2026-12-10T16:49:00Z',
                    user_prompt: JSON.stringify([{ role: 'user', content: 'FINDINGS TO VERIFY:\n1. Nalaz 1' }]),
                    raw_response: JSON.stringify({ verdicts: [{ index: 1, status: 'supported', reason: 'OK' }] }),
                },
            ],
        );
        expect(md).toContain('You are Cloyster.');
        expect(md).toContain('CASE BRIEF: ST-2/2013');
        expect(md).toContain('Checking fts.');
        expect(md).toContain('Tool Call: `fts_search`');
        expect(md).toContain('Sve provjereno.');
        expect(md).toContain('VerifyReport #1 (`tr-2`)');
        expect(md).toContain('"status": "supported"');
    });
});
