'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSqliteStore } = require('../../services/sqliteStore');

describe('Resilience: SQLite Crash Recovery, Cascade Delete & FTS5 Integrity', () => {
    test('reuses 77 segment_checkpoints after crash and cascades delete cleanly without FTS5 corruption', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-cascade-'));
        const store = createSqliteStore({ dbPath: path.join(tmpDir, 'crash.db') });
        try {
            for (let i = 0; i < 77; i += 1) {
                store.putSegmentCheckpoint({
                    checkpointKey: `hash1:seg-${i}:v5:z-ai/glm-5.3-flash`,
                    contentHash: 'hash1',
                    segmentId: `seg-${i}`,
                    modelId: 'z-ai/glm-5.3-flash',
                    promptHash: 'v5',
                    schemaVersion: 5,
                    parsed: { summary: `Segment ${i}`, amounts: [] },
                });
            }
            const hit = store.getSegmentCheckpoint('hash1:seg-42:v5:z-ai/glm-5.3-flash');
            expect(hit?.parsed?.summary).toBe('Segment 42');

            const run = await store.createAnalysisRun({
                id: 'run-crash-1',
                queryType: 'oib',
                queryValue: '66124057408',
                scanDepth: 'balanced',
            });
            store.insertRunChunks({
                runId: run.id,
                chunks: [{
                    id: 'chunk-1',
                    docId: 'doc-1',
                    fileName: 'Diobeni popis.pdf',
                    text: 'Tražbina vjerovnika KERUM d.o.o. u stečaju',
                    startIndex: 0,
                    endIndex: 42,
                }],
            });
            store.insertRunFacts({
                runId: run.id,
                facts: [{
                    id: `${run.id}:fact-1`,
                    kind: 'amount',
                    description: 'Prijava tražbine',
                    value: 1000,
                    currency: 'EUR',
                }],
            });

            expect(store.searchRunChunks({ runId: run.id, query: 'Tražbina' }).chunks).toHaveLength(1);
            store.db.prepare('DELETE FROM runs WHERE id = ?').run(run.id);

            expect(store.db.prepare('SELECT COUNT(*) AS c FROM run_facts WHERE run_id = ?').get(run.id).c).toBe(0);
            expect(store.db.prepare('SELECT COUNT(*) AS c FROM run_chunks WHERE run_id = ?').get(run.id).c).toBe(0);
            expect(store.db.prepare('SELECT COUNT(*) AS c FROM run_chunks_fts').get().c).toBe(0);
            expect(() => store.searchRunChunks({ runId: run.id, query: 'Tražbina' })).toThrow('Analysis run not found.');

            const pruned = store.pruneOldLlmTraces({ retentionDays: 30 });
            expect(pruned).toBe(0);
        } finally {
            store.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
    test('cascades supersession graph records when a run is deleted', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-supersession-'));
        const store = createSqliteStore({ dbPath: path.join(tmpDir, 'graph.db') });
        try {
            const run = await store.createAnalysisRun({ id: 'run-graph-1', queryType: 'oib', queryValue: '66124057408' });
            store.persistSupersessionGraph({
                runId: run.id,
                documents: [{ docId: 'doc-1', trackKey: 'snapshot|unclassified|none|all', snapshot: {} }],
                edges: [{ id: 'edge-1', fromDocId: 'doc-1', toDocId: 'doc-2', type: 'supersedes', details: {} }],
                revisionDiffs: [{ id: 'diff-1', docId: 'doc-1', baseDocId: 'doc-2', trackKey: 'snapshot|unclassified|none|all', changes: [] }],
                currentState: [{ trackKey: 'snapshot|unclassified|none|all', docId: 'doc-1', snapshot: {} }],
            });
            store.persistCanonicalParties({
                runId: run.id,
                parties: [{ canonicalPartyId: 'p-1', canonicalName: 'Kerum d.o.o.' }],
            });
            expect(store.db.pragma('user_version', { simple: true })).toBe(7);
            store.db.prepare('DELETE FROM runs WHERE id = ?').run(run.id);
            for (const table of ['run_documents', 'document_edges', 'revision_diffs', 'current_state', 'canonical_parties']) {
                expect(store.db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE run_id = ?`).get(run.id).count).toBe(0);
            }
        } finally {
            store.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('isolates persistSupersessionGraph edges and diffs across runs with identical ids and supports docLane/docId queries', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-multi-graph-'));
        const store = createSqliteStore({ dbPath: path.join(tmpDir, 'multi-graph.db') });
        try {
            const runA = await store.createAnalysisRun({ id: 'run-a', queryType: 'oib', queryValue: '66124057408' });
            const runB = await store.createAnalysisRun({ id: 'run-b', queryType: 'oib', queryValue: '66124057408' });
            const payload = (docId, trackKey) => ({
                documents: [{
                    docId,
                    trackKey,
                    filingReference: '4 St-2/2013-900',
                    snapshot: { docLane: 'court_ruling', fileName: `${docId}.pdf`, date: '2025-01-10' },
                }],
                edges: [{ id: 'edge-1', fromDocId: docId, toDocId: `${docId}-prev`, type: 'supersedes', details: {} }],
                revisionDiffs: [{ id: 'diff-1', docId, baseDocId: `${docId}-prev`, trackKey, changes: [] }],
                currentState: [{ trackKey, docId, snapshot: {} }],
            });
            store.persistSupersessionGraph({ runId: runA.id, ...payload('doc-a', 'track-a') });
            store.persistSupersessionGraph({ runId: runB.id, ...payload('doc-b', 'track-b') });

            expect(store.getSupersessionGraph({ runId: runA.id }).edges[0].from_doc_id).toBe('doc-a');
            expect(store.getSupersessionGraph({ runId: runB.id }).edges[0].from_doc_id).toBe('doc-b');
            expect(store.getSupersessionGraph({ runId: runA.id }).revisionDiffs[0].doc_id).toBe('doc-a');
            expect(store.getSupersessionGraph({ runId: runB.id }).revisionDiffs[0].doc_id).toBe('doc-b');

            store.insertRunChunks({
                runId: runA.id,
                chunks: [{ id: 'chunk-a-1', docId: 'doc-a', fileName: 'doc-a.pdf', startIndex: 0, endIndex: 18, text: 'Rješenje u spisu A.' }],
            });
            const chunkRes = store.searchRunChunks({ runId: runA.id, docId: 'doc-a', query: '' });
            expect(chunkRes.total).toBe(1);
            const insertedChunkId = chunkRes.chunks[0].chunkId;
            expect(insertedChunkId).toBeTruthy();

            const catalog = store.listRunCatalogDocuments({ runId: runA.id, docLane: 'court_ruling', isActiveHead: true });
            expect(catalog.total).toBe(1);
            expect(catalog.documents[0]).toMatchObject({
                docId: 'doc-a',
                docLane: 'court_ruling',
                fileName: 'doc-a.pdf',
                firstChunkId: insertedChunkId,
                isActiveHead: true,
            });

            // Duplicate docId, self-edge, and duplicate trackKey in persistSupersessionGraph must not abort transaction
            const dupSummary = store.persistSupersessionGraph({
                runId: runA.id,
                documents: [
                    { docId: 'doc-dup', trackKey: 'track-dup', filingReference: '4 St-2/2013-1', snapshot: { docLane: 'court_ruling', fileName: 'Dup.pdf' } },
                    { docId: 'doc-dup', trackKey: 'track-dup', filingReference: null, snapshot: { docLane: 'court_ruling' } },
                ],
                edges: [
                    { id: 'self-edge', fromDocId: 'doc-dup', toDocId: 'doc-dup', type: 'supersedes', details: {} },
                    { id: 'edge-dup', fromDocId: 'doc-dup', toDocId: 'doc-prev', type: 'supersedes', details: {} },
                    { id: 'edge-dup', fromDocId: 'doc-dup', toDocId: 'doc-prev', type: 'supersedes', details: {} },
                ],
                revisionDiffs: [
                    { id: 'diff-dup', docId: 'doc-dup', baseDocId: 'doc-prev', trackKey: 'track-dup', changes: [] },
                    { id: 'diff-dup', docId: 'doc-dup', baseDocId: 'doc-prev', trackKey: 'track-dup', changes: [] },
                ],
                currentState: [
                    { trackKey: 'track-dup', docId: 'doc-dup', snapshot: {} },
                    { trackKey: 'track-dup', docId: 'doc-dup', snapshot: {} },
                ],
            });
            expect(dupSummary).toMatchObject({ documents: 1, edges: 2, currentState: 1 });
            expect(store.getSupersessionGraph({ runId: runA.id }).documents).toHaveLength(1);
            expect(store.getSupersessionGraph({ runId: runA.id }).edges).toHaveLength(1);
        } finally {
            store.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
