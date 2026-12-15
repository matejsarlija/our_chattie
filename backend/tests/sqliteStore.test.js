const fs = require('fs');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');
const { createSqliteStore } = require('../services/sqliteStore');

function makeDataDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'analysis-sqlite-'));
}
function removeDatabaseFiles(dataDir) {
    for (const name of ['analysis.db', 'analysis.db-shm', 'analysis.db-wal']) {
        fs.rmSync(path.join(dataDir, name), { force: true });
    }
}

describe('sqliteStore', () => {
    let dataDir;
    let store;

    beforeEach(() => {
        dataDir = makeDataDir();
        store = createSqliteStore({ dataDir });
    });

    afterEach(() => {
        store?.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    test('applies required connection pragmas and creates the complete schema', () => {
        expect(store.db.pragma('journal_mode', { simple: true })).toBe('wal');
        expect(store.db.pragma('synchronous', { simple: true })).toBe(1);
        expect(store.db.pragma('foreign_keys', { simple: true })).toBe(1);
        expect(store.db.pragma('busy_timeout', { simple: true })).toBe(5000);
        expect(store.db.pragma('temp_store', { simple: true })).toBe(2);
        expect(store.db.pragma('cache_size', { simple: true })).toBe(-64000);

        const tables = new Set(store.db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all().map((row) => row.name));
        for (const table of [
            'runs', 'run_artifacts', 'run_events', 'settings', 'ocr_transcripts', 'segment_checkpoints',
            'llm_traces', 'prompt_registry', 'bench_candidates', 'run_facts', 'run_chunks',
            'run_chunks_fts', 'registry_cache', 'model_pricing_cache', 'change_snapshots', 'change_diffs'
        ]) {
            expect(tables.has(table)).toBe(true);
        }
        for (const trigger of ['run_chunks_ai', 'run_chunks_ad', 'run_chunks_au']) {
            expect(store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger)).toBeTruthy();
        }
    });

    test('imports legacy active settings and normalizes standard to balanced', () => {
        store.close();
        removeDatabaseFiles(dataDir);
        fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
            defaultScanDepth: 'standard',
            uiPreferences: { compact: true },
            reasoningPlanner: 'off'
        }));
        store = createSqliteStore({ dataDir });

        expect(store.getSettings()).toEqual({ defaultScanDepth: 'balanced', uiPreferences: { compact: true } });
        expect(store.db.prepare('SELECT COUNT(*) AS count FROM settings').get().count).toBe(2);
    });

    test('migrates existing runs, events and artifacts without discarding results', async () => {
        store.close();
        removeDatabaseFiles(dataDir);
        fs.writeFileSync(path.join(dataDir, 'runs.json'), JSON.stringify([{
            id: 'legacy-run', oib: '66124057408', query_type: 'oib', query_value: '66124057408',
            status: 'done', created_at: '2025-01-01T00:00:00.000Z', updated_at: '2025-01-01T00:00:01.000Z',
            result_text: 'Legacy report', result_json: { comparativeAnalysis: 'Legacy report' }, token_usage: { totalTokens: 10 }
        }]));
        fs.writeFileSync(path.join(dataDir, 'events.json'), JSON.stringify({
            'legacy-run': [{ id: 'legacy-event', event_type: 'complete', message: 'done', metadata: { progress: 100 }, created_at: '2025-01-01T00:00:01.000Z' }]
        }));
        store = createSqliteStore({ dataDir });

        expect(await store.getAnalysisRun({ id: 'legacy-run' })).toMatchObject({
            status: 'done', result_text: 'Legacy report', result_json: { comparativeAnalysis: 'Legacy report' }
        });
        expect(await store.getAnalysisEvents({ analysisId: 'legacy-run' })).toMatchObject([
            { id: 'legacy-event', seq: 1, event_type: 'complete', metadata: { progress: 100 } }
        ]);
    });

    test('deleting a run cascades through its artifacts, events, facts and chunks; FTS remains valid', async () => {
        const run = await store.createAnalysisRun({ oib: '66124057408', queryType: 'oib', queryValue: '66124057408' });
        await store.appendAnalysisEvent({ analysisId: run.id, eventType: 'starting', message: 'start', metadata: {} });
        await store.completeAnalysisRun({ analysisId: run.id, resultText: 'report', resultJson: { comparativeAnalysis: 'report' } });
        store.insertRunFacts({ runId: run.id, facts: [{ id: 'fact-1', kind: 'amount', description: 'claim', grounded: true }] });
        store.insertRunChunks({ runId: run.id, chunks: [{ chunkId: 'chunk-1', docId: 'doc-1', fileName: 'Podnesak.pdf', text: 'redni broj 98', normalizedText: 'redni broj 98' }] });

        expect(store.db.prepare("SELECT rowid FROM run_chunks_fts WHERE run_chunks_fts MATCH 'podnesak'").all()).toHaveLength(0);
        expect(store.db.prepare("SELECT rowid FROM run_chunks_fts WHERE run_chunks_fts MATCH '98'").all()).toHaveLength(1);
        store.db.prepare('DELETE FROM runs WHERE id = ?').run(run.id);

        for (const table of ['run_artifacts', 'run_events', 'run_facts', 'run_chunks']) {
            expect(store.db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${table === 'run_artifacts' ? 'run_id' : 'run_id'} = ?`).get(run.id).count).toBe(0);
        }
        expect(store.db.prepare("SELECT rowid FROM run_chunks_fts WHERE run_chunks_fts MATCH '98'").all()).toHaveLength(0);
        expect(() => store.db.prepare("INSERT INTO run_chunks_fts(run_chunks_fts) VALUES('integrity-check')").run()).not.toThrow();
    });

    // #23 — CI-safe upper bound: under full parallel Jest load the wall clock
    // flakes (observed 113 ms), so assert a generous < 1000 ms bound while the
    // deterministic row-count/atomicity assertions below stay exact.
    test('commits 1,000 events and 500 facts in one transaction under 1000 ms', async () => {
        const run = await store.createAnalysisRun({ queryType: 'case_number', queryValue: 'ST-2/2013' });
        const events = Array.from({ length: 1000 }, (_, index) => ({
            id: `event-${index}`, eventType: 'progress', message: `event-${index}`, metadata: { progress: index % 100 }
        }));
        const facts = Array.from({ length: 500 }, (_, index) => ({
            id: `fact-${index}`, kind: 'amount', description: `claim-${index}`, valueEur: index,
            grounded: true, rawJson: { index }
        }));
        const started = performance.now();
        const result = await store.appendAnalysisEventsAndFacts({ analysisId: run.id, events, facts });
        const elapsedMs = performance.now() - started;

        expect(result).toEqual({ events: expect.any(Array), factsWritten: 500 });
        expect(result.events).toHaveLength(1000);
        expect(await store.getAnalysisEvents({ analysisId: run.id })).toHaveLength(1000);
        expect(store.db.prepare('SELECT COUNT(*) AS count FROM run_facts WHERE run_id = ?').get(run.id).count).toBe(500);
        expect(elapsedMs).toBeLessThan(1000);
    });

    test('persists and retrieves page OCR cache entries in SQLite', () => {
        store.putOcrPage('document-hash', 3, 'cached page text');
        expect(store.getOcrPage('document-hash', 3)).toBe('cached page text');
        expect(store.getOcrPage('document-hash', 4)).toBeNull();
    });

    test('getOcrPage without modelId prefers mistral-ocr over raster models regardless of write order (#11)', () => {
        // Written in this order: gemma first (older), mistral last (newer) would win
        // under created_at DESC; engine preference must pick mistral-ocr anyway.
        store.putOcrPage('hash-pref', 7, 'gemma page text', { engine: 'page-cache', promptVersion: 2, modelId: 'google/gemma-4-31b-it' });
        store.putOcrPage('hash-pref', 7, 'mistral page text', { engine: 'page-cache', promptVersion: 2, modelId: 'mistral-ocr' });
        expect(store.getOcrPage('hash-pref', 7, { engine: 'page-cache', promptVersion: 2 })).toBe('mistral page text');
        // Exact-hint lookup still works
        expect(store.getOcrPage('hash-pref', 7, { engine: 'page-cache', promptVersion: 2, modelId: 'google/gemma-4-31b-it' })).toBe('gemma page text');
    });

    test('getOcrTranscript without engine picks deterministic engine preference over created_at (#11)', () => {
        // Insert oldest-first: mistral first, then gemma, then gemini (newest).
        // Old ORDER BY created_at DESC returned gemini; preference must return mistral-ocr.
        store.putOcrTranscript({ contentHash: 'hash-t1', engine: 'mistral-ocr', promptVersion: 2, modelId: 'or-mistral-ocr', pageCount: 3, text: 'mistral transcript', pageMap: { 1: 'm' }, truncated: false });
        store.putOcrTranscript({ contentHash: 'hash-t1', engine: 'gemma-raster', promptVersion: 2, modelId: 'google/gemma-4-31b-it', pageCount: 3, text: 'gemma transcript', pageMap: { 1: 'g' }, truncated: false });
        store.putOcrTranscript({ contentHash: 'hash-t1', engine: 'gemini-raster', promptVersion: 2, modelId: 'google/gemini-3.1-flash-lite', pageCount: 3, text: 'gemini transcript', pageMap: { 1: 'x' }, truncated: false });
        const picked = store.getOcrTranscript({ contentHash: 'hash-t1' });
        expect(picked.engine).toBe('mistral-ocr');
        expect(picked.text).toBe('mistral transcript');

        // Composite engine labels rank by their leading engine
        store.putOcrTranscript({ contentHash: 'hash-t2', engine: 'gemma-raster+gemini-raster', promptVersion: 2, modelId: 'google/gemma-4-31b-it', pageCount: 2, text: 'composite', pageMap: null, truncated: false });
        store.putOcrTranscript({ contentHash: 'hash-t2', engine: 'cache', promptVersion: 2, modelId: 'page-cache', pageCount: 2, text: 'cache-only', pageMap: null, truncated: false });
        expect(store.getOcrTranscript({ contentHash: 'hash-t2' }).engine).toBe('gemma-raster+gemini-raster');

        // 'cache'-engine rows never shadow a real engine
        store.putOcrTranscript({ contentHash: 'hash-t3', engine: 'cache', promptVersion: 2, modelId: 'page-cache', pageCount: 1, text: 'cache-only', pageMap: null, truncated: false });
        store.putOcrTranscript({ contentHash: 'hash-t3', engine: 'gemini-raster', promptVersion: 2, modelId: 'google/gemini-3.1-flash-lite', pageCount: 1, text: 'real gemini', pageMap: null, truncated: false });
        expect(store.getOcrTranscript({ contentHash: 'hash-t3' }).engine).toBe('gemini-raster');

        // Exact engine+model lookup still wins when requested
        expect(store.getOcrTranscript({ contentHash: 'hash-t1', engine: 'gemma-raster', modelId: 'google/gemma-4-31b-it' }).text).toBe('gemma transcript');
        // Per-page rows are never returned as whole-document transcripts
        store.putOcrPage('hash-t4', 1, 'page only', { engine: 'page-cache', promptVersion: 2, modelId: 'mistral-ocr' });
        expect(store.getOcrTranscript({ contentHash: 'hash-t4' })).toBeNull();
    });
    test('marks stale runs and active shutdown runs interrupted', async () => {
        const running = await store.createAnalysisRun({ queryValue: 'running-case', status: 'running' });
        const queued = await store.createAnalysisRun({ queryValue: 'queued-case', status: 'queued' });
        const done = await store.createAnalysisRun({ queryValue: 'done-case', status: 'done' });

        expect(store.markStaleRunsInterrupted()).toBe(2);
        expect((await store.getAnalysisRun({ id: running.id })).status).toBe('interrupted');
        expect((await store.getAnalysisRun({ id: queued.id })).status).toBe('interrupted');
        expect((await store.getAnalysisRun({ id: done.id })).status).toBe('done');
        expect(store.markRunsInterrupted([done.id])).toBe(1);
        expect((await store.getAnalysisRun({ id: done.id })).status).toBe('interrupted');
    });

    test('replays persisted run events strictly after the requested sequence', async () => {
        const run = await store.createAnalysisRun({ status: 'queued' });
        await store.appendAnalysisEvents({
            analysisId: run.id,
            events: [1, 2, 3].map((seq) => ({ eventType: 'stage.progress', message: `event-${seq}` })),
        });

        const replay = await store.getAnalysisEventsAfterSeq({ analysisId: run.id, afterSeq: 1 });
        expect(replay.map((event) => event.seq)).toEqual([2, 3]);
    });

    test('migrates multi-line legacy change-detection diffs.jsonl rows across LF and CRLF', () => {
        store.close();
        removeDatabaseFiles(dataDir);
        const legacyChangeDir = path.join(dataDir, 'change-detection');
        fs.mkdirSync(path.join(legacyChangeDir, 'snapshots'), { recursive: true });
        fs.mkdirSync(path.join(legacyChangeDir, 'history', 'q1'), { recursive: true });
        fs.writeFileSync(path.join(legacyChangeDir, 'snapshots', 'q1.json'), JSON.stringify({
            id: 'q1',
            query: { type: 'oib', value: '66124057408' },
            snapshotId: 'snap-3',
            capturedAt: '2026-01-03T00:00:00.000Z',
        }));
        fs.writeFileSync(
            path.join(legacyChangeDir, 'history', 'q1', 'diffs.jsonl'),
            [
                JSON.stringify({ toSnapshotId: 'snap-1', computedAt: '2026-01-01T00:00:00.000Z', addedCount: 1 }),
                JSON.stringify({ toSnapshotId: 'snap-2', computedAt: '2026-01-02T00:00:00.000Z', addedCount: 2 }),
                JSON.stringify({ toSnapshotId: 'snap-3', computedAt: '2026-01-03T00:00:00.000Z', addedCount: 3 }),
            ].join('\r\n') + '\n',
        );

        store = createSqliteStore({ dataDir, legacyChangeDetectionDir: legacyChangeDir });
        const history = store.getHistory('q1');
        expect(history.diffs).toHaveLength(3);
        expect(history.diffs.map((d) => d.addedCount)).toEqual([1, 2, 3]);
    });

    test('supports :memory: dbPath without creating a literal file on disk', () => {
        const cwdMemoryFile = path.resolve(':memory:');
        const existedBefore = fs.existsSync(cwdMemoryFile);
        const memStore = createSqliteStore({ dbPath: ':memory:', dataDir });
        try {
            expect(memStore.dbPath).toBe(':memory:');
            if (!existedBefore) {
                expect(fs.existsSync(cwdMemoryFile)).toBe(false);
            }
        } finally {
            memStore.close();
        }
    });

    test('includes entryTitle in listRunCatalogDocuments', async () => {
        const run = await store.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });
        store.persistSupersessionGraph({
            runId: run.id,
            documents: [
                {
                    docId: 'doc-entry-1',
                    sourceEntryIndex: 0,
                    filingReference: 'St-2/2013-100',
                    trackKey: 'track-1',
                    docLane: 'court_ruling',
                    fileName: 'Rjesenje.pdf',
                    entryTitle: 'Rješenje o zaključenju stečajnog postupka',
                    date: '2026-02-10',
                },
            ],
        });

        const catalog = store.listRunCatalogDocuments({ runId: run.id });
        expect(catalog.total).toBe(1);
        expect(catalog.documents[0]).toMatchObject({
            docId: 'doc-entry-1',
            fileName: 'Rjesenje.pdf',
            entryTitle: 'Rješenje o zaključenju stečajnog postupka',
            filingReference: 'St-2/2013-100',
            trackKey: 'track-1',
            docLane: 'court_ruling',
            date: '2026-02-10',
        });
        expect(catalog.documents[0]).not.toHaveProperty('snapshot');
    });

    test('normalizes Croatian diacritics (č, ć, š, ž, đ) consistently in insertRunChunks and searchRunChunks', async () => {
        const run = await store.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });
        store.insertRunChunks({
            runId: run.id,
            chunks: [
                {
                    chunkId: 'chunk-hr-1',
                    docId: 'doc-hr-1',
                    fileName: 'Rješenje.pdf',
                    text: 'Rješenje o stečaju društva Đuro i sinovi, zaključak i žalba u međuvremenu.',
                },
            ],
        });

        for (const query of ['stecaju', 'rjesenje', 'duro', 'zalba', 'meduvremenu', 'Rješenje', 'stečaju', 'Đuro']) {
            const res = store.searchRunChunks({ runId: run.id, query });
            expect(res.total).toBe(1);
            expect(res.chunks[0].chunkId).toBe('chunk-hr-1');
            expect(res.chunks[0].normalizedText).toContain('rjesenje o stecaju drustva duro');
        }
    });
});
