'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createSqliteStore } = require('../services/sqliteStore');
const { createCloysterToolExecutor } = require('../court-analysis/reasoning/synthesis/cloysterTools');

describe('Wave 1 (Phase 3): SQLite Schema v7, Atomic Persistence & Cloyster Tools', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-wave1-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('migrates an existing v6 database to v7 idempotently with doc_id, run_fact_parties, unique chunks, and FTS5 run_id', () => {
    const dbPath = path.join(tmpDir, 'legacy-v6.db');
    const rawDb = new Database(dbPath);
    rawDb.exec(`
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        oib TEXT,
        query_type TEXT,
        query_value TEXT,
        scan_depth TEXT NOT NULL DEFAULT 'balanced',
        status TEXT NOT NULL,
        partial_reason TEXT,
        preflight_json TEXT,
        result_format TEXT DEFAULT 'markdown',
        summary_json TEXT,
        scorecard_json TEXT,
        token_usage_json TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE TABLE run_artifacts (run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, result_text TEXT, result_json TEXT);
      CREATE TABLE run_events (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, seq INTEGER NOT NULL, event_type TEXT NOT NULL, message TEXT, metadata_json TEXT, created_at TEXT NOT NULL, UNIQUE(run_id, seq));
      CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE ocr_transcripts (content_hash TEXT NOT NULL, engine TEXT NOT NULL, task_type TEXT NOT NULL, provider_slug TEXT, prompt_version INTEGER NOT NULL, model_id TEXT NOT NULL, page_count INTEGER NOT NULL, text TEXT NOT NULL, page_map_json TEXT, truncated INTEGER NOT NULL DEFAULT 0, cost_usd REAL, created_at TEXT NOT NULL, PRIMARY KEY (content_hash, engine, prompt_version, model_id));
      CREATE TABLE segment_checkpoints (checkpoint_key TEXT PRIMARY KEY, content_hash TEXT, segment_id TEXT, model_id TEXT NOT NULL, prompt_hash TEXT NOT NULL, schema_version INTEGER NOT NULL, doc_lane TEXT NOT NULL DEFAULT 'contract_or_substantive_filing', router_version TEXT NOT NULL DEFAULT 'doc-router-v2', parsed_json TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER, cost_usd REAL, latency_ms INTEGER, created_at TEXT NOT NULL);
      CREATE TABLE llm_traces (id TEXT PRIMARY KEY, run_id TEXT, task_type TEXT NOT NULL, doc_hash TEXT, segment_id TEXT, prompt_hash TEXT NOT NULL, user_prompt TEXT, request_params_json TEXT, requested_model TEXT NOT NULL, actual_model TEXT, actual_provider TEXT, finish_reason TEXT, raw_response TEXT, validation_errors_json TEXT, grounding_stats_json TEXT, ttft_ms INTEGER, latency_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, cached_tokens INTEGER, reasoning_tokens INTEGER, cost_usd REAL, error_message TEXT, created_at TEXT NOT NULL);
      CREATE TABLE prompt_registry (prompt_hash TEXT PRIMARY KEY, prompt_name TEXT NOT NULL, schema_version INTEGER NOT NULL, system_prompt TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE bench_candidates (id TEXT PRIMARY KEY, run_id TEXT, content_hash TEXT NOT NULL, doc_name TEXT, frozen_transcript TEXT NOT NULL, known_parties_json TEXT, prod_ai_result_json TEXT, trigger_reasons_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL);
      CREATE TABLE run_facts (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        description TEXT,
        value REAL,
        value_eur REAL,
        value_hrk REAL,
        currency TEXT,
        date TEXT,
        direction TEXT,
        amount_role TEXT,
        event_type TEXT,
        value_role TEXT,
        legal_effect TEXT,
        isplatni_red TEXT,
        supersedes TEXT,
        claim_registry_number TEXT,
        filing_reference TEXT,
        canonical_party_id TEXT,
        payer_oib TEXT,
        recipient_oib TEXT,
        grounded INTEGER NOT NULL DEFAULT 0,
        doc_hash TEXT,
        source_entry_index INTEGER,
        source_chunk_id TEXT,
        source_start_index INTEGER,
        source_end_index INTEGER,
        source_pages_json TEXT,
        raw_json TEXT NOT NULL
      );
      CREATE TABLE run_chunks (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        chunk_id TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        doc_id TEXT NOT NULL,
        file_name TEXT,
        case_number TEXT,
        source_entry_index INTEGER,
        source_link_id TEXT,
        start_index INTEGER,
        end_index INTEGER,
        page_numbers_json TEXT,
        text TEXT NOT NULL,
        normalized_text TEXT NOT NULL
      );
      CREATE INDEX idx_run_chunks_id ON run_chunks(run_id, chunk_id);
      CREATE VIRTUAL TABLE run_chunks_fts USING fts5(normalized_text, content='run_chunks', content_rowid='rowid', tokenize='unicode61');
      CREATE TRIGGER run_chunks_ai AFTER INSERT ON run_chunks BEGIN
        INSERT INTO run_chunks_fts(rowid, normalized_text) VALUES (new.rowid, new.normalized_text);
      END;
      CREATE TRIGGER run_chunks_ad AFTER DELETE ON run_chunks BEGIN
        INSERT INTO run_chunks_fts(run_chunks_fts, rowid, normalized_text) VALUES ('delete', old.rowid, old.normalized_text);
      END;
      CREATE TRIGGER run_chunks_au AFTER UPDATE ON run_chunks BEGIN
        INSERT INTO run_chunks_fts(run_chunks_fts, rowid, normalized_text) VALUES ('delete', old.rowid, old.normalized_text);
        INSERT INTO run_chunks_fts(rowid, normalized_text) VALUES (new.rowid, new.normalized_text);
      END;
      CREATE TABLE registry_cache (oib_or_key TEXT PRIMARY KEY, payload_json TEXT NOT NULL, fetched_at TEXT NOT NULL, expires_at TEXT NOT NULL);
      CREATE TABLE model_pricing_cache (model_id TEXT PRIMARY KEY, context_length INTEGER, max_completion_tokens INTEGER, input_usd_per_m REAL, output_usd_per_m REAL, capabilities_json TEXT, fetched_at TEXT NOT NULL);
      CREATE TABLE change_snapshots (query_id TEXT PRIMARY KEY, query_value TEXT, snapshot_id TEXT NOT NULL, payload_json TEXT NOT NULL, captured_at TEXT NOT NULL);
      CREATE TABLE change_diffs (id INTEGER PRIMARY KEY AUTOINCREMENT, query_id TEXT NOT NULL, query_value TEXT, snapshot_id TEXT NOT NULL, diff_json TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE run_documents (run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, doc_id TEXT NOT NULL, source_entry_index INTEGER, filing_reference TEXT, track_key TEXT NOT NULL, snapshot_json TEXT NOT NULL, page_overlaps_json TEXT, created_at TEXT NOT NULL, PRIMARY KEY (run_id, doc_id));
      CREATE TABLE document_edges (id TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, from_doc_id TEXT NOT NULL, to_doc_id TEXT NOT NULL, edge_type TEXT NOT NULL, details_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (run_id, id));
      CREATE TABLE revision_diffs (id TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, doc_id TEXT NOT NULL, base_doc_id TEXT NOT NULL, track_key TEXT NOT NULL, diff_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (run_id, id));
      CREATE TABLE current_state (run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, track_key TEXT NOT NULL, doc_id TEXT NOT NULL, state_json TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (run_id, track_key));
      CREATE TABLE canonical_parties (run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, party_id TEXT NOT NULL, canonical_name TEXT NOT NULL, oib TEXT, roles_json TEXT NOT NULL DEFAULT '[]', aliases_json TEXT NOT NULL DEFAULT '[]', active_claim_total_eur REAL DEFAULT 0, fact_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, PRIMARY KEY (run_id, party_id));
    `);
    rawDb.prepare("INSERT INTO runs (id, status, created_at, updated_at) VALUES ('r1', 'done', '2026-01-01', '2026-01-01')").run();
    rawDb.prepare(`INSERT INTO run_facts (id, run_id, kind, description, canonical_party_id, doc_hash, raw_json)
      VALUES ('f1', 'r1', 'amount', 'Legacy fact', 'p-canon', 'hash-1', ?)`)
      .run(JSON.stringify({
        doc: { docId: 'doc-legacy-1' },
        parties: { payerCanonicalPartyId: 'p-payer', recipientCanonicalPartyId: 'p-recip' },
      }));
    rawDb.prepare("INSERT INTO run_chunks (chunk_id, run_id, doc_id, text, normalized_text) VALUES ('c1', 'r1', 'doc-1', 'Stečajna masa', 'stecajna masa')").run();
    rawDb.prepare("INSERT INTO run_chunks (chunk_id, run_id, doc_id, text, normalized_text) VALUES ('c1', 'r1', 'doc-1', 'Stečajna masa dup', 'stecajna masa dup')").run();
    rawDb.pragma('user_version = 6');
    rawDb.close();

    const store = createSqliteStore({ dbPath });
    try {
      expect(store.db.pragma('user_version', { simple: true })).toBe(7);

      const factRow = store.db.prepare("SELECT doc_id FROM run_facts WHERE id = 'f1'").get();
      expect(factRow.doc_id).toBe('doc-legacy-1');

      const fpRows = store.db.prepare("SELECT party_id, role FROM run_fact_parties WHERE run_id = 'r1' ORDER BY role").all();
      expect(fpRows).toEqual([
        { party_id: 'p-canon', role: 'canonical' },
        { party_id: 'p-payer', role: 'payer' },
        { party_id: 'p-recip', role: 'recipient' },
      ]);

      const chunkRows = store.db.prepare("SELECT chunk_id FROM run_chunks WHERE run_id = 'r1'").all();
      expect(chunkRows).toHaveLength(1);
      expect(() => store.db.prepare("INSERT INTO run_chunks (chunk_id, run_id, doc_id, text, normalized_text) VALUES ('c1', 'r1', 'doc-1', 'x', 'x')").run()).toThrow();

      const ftsRes = store.searchRunChunks({ runId: 'r1', query: 'stecajna' });
      expect(ftsRes.total).toBe(1);
      expect(ftsRes.chunks[0].chunkId).toBe('c1');
    } finally {
      store.close();
    }

    // Re-opening is idempotent
    const reopened = createSqliteStore({ dbPath });
    try {
      expect(reopened.db.pragma('user_version', { simple: true })).toBe(7);
    } finally {
      reopened.close();
    }
  });

  test('persistRunReasoningBundle rolls back atomically on mid-bundle error, is idempotent on double-call, and cascades on run delete', async () => {
    const store = createSqliteStore({ dbPath: ':memory:' });
    try {
      const run = await store.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });

      // Seed initial data
      store.persistRunReasoningBundle({
        runId: run.id,
        supersession: {
          documents: [{ docId: 'doc-1', trackKey: 't1', snapshot: { docLane: 'court_ruling' } }],
          edges: [],
          revisionDiffs: [],
          currentState: [{ trackKey: 't1', docId: 'doc-1' }],
        },
        chunks: [{ chunkId: 'ch-1', docId: 'doc-1', text: 'Initial chunk text' }],
        facts: [{
          id: `${run.id}:f-init`,
          kind: 'amount',
          description: 'Initial fact',
          canonicalPartyId: 'p-1',
          docId: 'doc-1',
        }],
        parties: [{ canonicalPartyId: 'p-1', canonicalName: 'Initial Party', factCount: 1 }],
      });

      // Trigger mid-bundle failure (invalid edge_type violates CHECK constraint after DELETEs + chunk inserts)
      expect(() => store.persistRunReasoningBundle({
        runId: run.id,
        supersession: {
          documents: [{ docId: 'doc-2', trackKey: 't2', snapshot: {} }],
          edges: [{ id: 'bad-edge', fromDocId: 'doc-2', toDocId: 'doc-1', type: 'INVALID_TYPE' }],
        },
        chunks: [{ chunkId: 'ch-2', docId: 'doc-2', text: 'Should roll back' }],
        facts: [{ id: `${run.id}:f-new`, kind: 'amount', description: 'Should roll back' }],
        parties: [{ canonicalPartyId: 'p-2', canonicalName: 'Should roll back' }],
      })).toThrow();

      // Original data must still be intact after rollback
      expect(store.listRunFacts({ runId: run.id }).total).toBe(1);
      expect(store.listRunFacts({ runId: run.id }).facts[0].id).toBe(`${run.id}:f-init`);
      expect(store.searchRunChunks({ runId: run.id, query: 'Initial' }).total).toBe(1);
      expect(store.listRunParties({ runId: run.id }).parties[0].canonicalName).toBe('Initial Party');

      // Double-call idempotency: zero duplicate chunks/FTS rows/facts
      const bundle = {
        runId: run.id,
        supersession: {
          documents: [{ docId: 'doc-1', trackKey: 't1', snapshot: { docLane: 'court_ruling' } }],
          edges: [],
          revisionDiffs: [],
          currentState: [{ trackKey: 't1', docId: 'doc-1' }],
        },
        chunks: [{ chunkId: 'ch-1', docId: 'doc-1', text: 'Idempotent chunk text' }],
        facts: [{
          id: `${run.id}:f-1`,
          kind: 'amount',
          description: 'Idempotent fact',
          canonicalPartyId: 'p-1',
          parties: { payerCanonicalPartyId: 'p-payer', transferorCanonicalPartyId: 'p-trans' },
          docId: 'doc-1',
          quote: 'Idempotent quote',
        }],
        parties: [{ canonicalPartyId: 'p-1', canonicalName: 'Party One', factCount: 1 }],
      };
      store.persistRunReasoningBundle(bundle);
      store.persistRunReasoningBundle(bundle);

      expect(store.listRunFacts({ runId: run.id }).total).toBe(1);
      expect(store.searchRunChunks({ runId: run.id, query: 'Idempotent' }).total).toBe(1);
      expect(store.db.prepare('SELECT COUNT(*) AS c FROM run_chunks_fts').get().c).toBe(1);
      expect(store.db.prepare('SELECT COUNT(*) AS c FROM run_fact_parties WHERE run_id = ?').get(run.id).c).toBe(3);

      // ON DELETE CASCADE cleans up run_fact_parties
      store.db.prepare('DELETE FROM runs WHERE id = ?').run(run.id);
      expect(store.db.prepare('SELECT COUNT(*) AS c FROM run_fact_parties WHERE run_id = ?').get(run.id).c).toBe(0);
    } finally {
      store.close();
    }
  });

  test('listRunFacts supports multi-role partyId, activeOnly via doc_id (including null doc_id), and trimmed raw_json', async () => {
    const store = createSqliteStore({ dbPath: ':memory:' });
    try {
      const run = await store.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });
      store.persistRunReasoningBundle({
        runId: run.id,
        supersession: {
          documents: [
            { docId: 'doc-old', trackKey: 't1', snapshot: { docLane: 'creditor_schedule' } },
            { docId: 'doc-new', trackKey: 't1', snapshot: { docLane: 'creditor_schedule' } },
          ],
          edges: [{ id: 'e1', fromDocId: 'doc-new', toDocId: 'doc-old', type: 'supersedes' }],
          revisionDiffs: [],
          currentState: [{ trackKey: 't1', docId: 'doc-new' }],
        },
        facts: [
          {
            id: 'f-payer',
            kind: 'amount',
            description: 'Isplata',
            valueEur: 500,
            canonicalPartyId: 'p-recip',
            parties: { payerCanonicalPartyId: 'p-payer', recipientCanonicalPartyId: 'p-recip' },
            doc: { docId: 'doc-new', fileName: 'New.pdf', caseNumber: 'St-2/2013', extraBloat: 'should-strip' },
            quote: 'Isplaćeno 500 EUR',
          },
          {
            id: 'f-transferor',
            kind: 'property',
            description: 'Prijenos',
            canonicalPartyId: 'p-transferee',
            parties: { transferorCanonicalPartyId: 'p-transferor', transfereeCanonicalPartyId: 'p-transferee' },
            docId: 'doc-old',
          },
          {
            id: 'f-nodoc',
            kind: 'procedural_outcome',
            description: 'Bez docId',
            canonicalPartyId: 'p-other',
          },
        ],
        parties: [
          { canonicalPartyId: 'p-payer', canonicalName: 'Payer d.o.o.', factCount: 1 },
          { canonicalPartyId: 'p-transferor', canonicalName: 'Transferor d.o.o.', factCount: 1 },
        ],
      });

      expect(store.listRunFacts({ runId: run.id, partyId: 'p-payer' }).facts.map((f) => f.id)).toEqual(['f-payer']);
      expect(store.listRunFacts({ runId: run.id, partyId: 'p-transferor' }).facts.map((f) => f.id)).toEqual(['f-transferor']);

      // activeOnly excludes doc-old, keeps doc-new and null doc_id
      const active = store.listRunFacts({ runId: run.id, activeOnly: true });
      expect(active.facts.map((f) => f.id).sort()).toEqual(['f-nodoc', 'f-payer']);

      // raw_json is trimmed of relational columns and doc bloat, while hydrated shape is preserved
      const rawRow = store.db.prepare("SELECT raw_json FROM run_facts WHERE id = 'f-payer'").get();
      const parsedRaw = JSON.parse(rawRow.raw_json);
      expect(parsedRaw.description).toBeUndefined();
      expect(parsedRaw.valueEur).toBeUndefined();
      expect(parsedRaw.doc.extraBloat).toBeUndefined();
      expect(parsedRaw.doc).toEqual({ docId: 'doc-new', fileName: 'New.pdf', caseNumber: 'St-2/2013' });
      expect(parsedRaw.quote).toBe('Isplaćeno 500 EUR');
    } finally {
      store.close();
    }
  });

  test('listRunParties enforces exact role matching and Croatian diacritic-insensitive search', async () => {
    const store = createSqliteStore({ dbPath: ':memory:' });
    try {
      const run = await store.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });
      store.persistCanonicalParties({
        runId: run.id,
        parties: [
          { canonicalPartyId: 'p1', canonicalName: 'Županija Splitsko-dalmatinska', roles: ['vjerovnik'], aliases: ['ŽSD'] },
          { canonicalPartyId: 'p2', canonicalName: 'Čistoća Đakovo d.o.o.', roles: ['razlučni vjerovnik'], aliases: [] },
        ],
      });

      const exactRole = store.listRunParties({ runId: run.id, role: 'vjerovnik' });
      expect(exactRole.parties.map((p) => p.partyId)).toEqual(['p1']);

      expect(store.listRunParties({ runId: run.id, search: 'županija' }).parties.map((p) => p.partyId)).toEqual(['p1']);
      expect(store.listRunParties({ runId: run.id, search: 'ŽUPANIJA' }).parties.map((p) => p.partyId)).toEqual(['p1']);
      expect(store.listRunParties({ runId: run.id, search: 'čistoća' }).parties.map((p) => p.partyId)).toEqual(['p2']);
      expect(store.listRunParties({ runId: run.id, search: 'đakovo' }).parties.map((p) => p.partyId)).toEqual(['p2']);
      expect(store.listRunParties({ runId: run.id, search: 'ĐAKOVO' }).parties.map((p) => p.partyId)).toEqual(['p2']);
    } finally {
      store.close();
    }
  });

  test('Cloyster tools: query_creditor uses canonical_parties + activeOnly, read_chunk handles page > 20, query_diffs filters edges by trackKey', async () => {
    const store = createSqliteStore({ dbPath: ':memory:' });
    try {
      const run = await store.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });
      const chunks = Array.from({ length: 28 }, (_, i) => ({
        chunkId: `ch-${i + 1}`,
        docId: 'doc-big',
        fileName: 'Veliki.pdf',
        pageNumbers: [i + 1],
        text: `Stranica ${i + 1} teksta`,
      }));
      store.persistRunReasoningBundle({
        runId: run.id,
        supersession: {
          documents: [
            { docId: 'doc-t1-old', trackKey: 'track-1', snapshot: {} },
            { docId: 'doc-t1-new', trackKey: 'track-1', snapshot: {} },
            { docId: 'doc-t2-old', trackKey: 'track-2', snapshot: {} },
            { docId: 'doc-t2-new', trackKey: 'track-2', snapshot: {} },
          ],
          edges: [
            { id: 'edge-t1', fromDocId: 'doc-t1-new', toDocId: 'doc-t1-old', type: 'supersedes' },
            { id: 'edge-t2', fromDocId: 'doc-t2-new', toDocId: 'doc-t2-old', type: 'supersedes' },
          ],
          revisionDiffs: [
            { id: 'diff-t1', docId: 'doc-t1-new', baseDocId: 'doc-t1-old', trackKey: 'track-1', summary: 't1' },
            { id: 'diff-t2', docId: 'doc-t2-new', baseDocId: 'doc-t2-old', trackKey: 'track-2', summary: 't2' },
          ],
          currentState: [
            { trackKey: 'track-1', docId: 'doc-t1-new' },
            { trackKey: 'track-2', docId: 'doc-t2-new' },
          ],
        },
        chunks,
        facts: [
          {
            id: 'f-alias-active',
            kind: 'amount',
            description: 'Aktivna tražbina bez OIB-a u tekstu',
            valueEur: 9000,
            canonicalPartyId: 'p-alias',
            docId: 'doc-t1-new',
          },
          {
            id: 'f-alias-superseded',
            kind: 'amount',
            description: 'Stara tražbina',
            valueEur: 5000,
            canonicalPartyId: 'p-alias',
            docId: 'doc-t1-old',
          },
        ],
        parties: [
          { canonicalPartyId: 'p-alias', canonicalName: 'Alias Banka d.d.', oib: '11122233344', aliases: ['AB d.d.'], factCount: 2 },
        ],
      });

      const executor = createCloysterToolExecutor({ sqliteStore: store, runId: run.id, evidencePackage: {} });

      // query_creditor finds party via canonical_parties + alias and returns only activeOnly facts
      const credOut = JSON.parse(await executor.executeTool('query_creditor', { query: 'AB d.d.' }));
      expect(credOut.parties).toHaveLength(1);
      expect(credOut.parties[0].partyId).toBe('p-alias');
      expect(credOut.facts.map((f) => f.id)).toEqual(['f-alias-active']);

      // read_chunk finds page 25 on a 28-chunk document
      const chunkOut = JSON.parse(await executor.executeTool('read_chunk', { docId: 'doc-big', page: 25 }));
      expect(chunkOut.found).toBe(true);
      expect(chunkOut.chunks).toHaveLength(1);
      expect(chunkOut.chunks[0].chunkId).toBe('ch-25');

      // query_diffs filters BOTH revisionDiffs and edges to trackKey
      const diffOut = JSON.parse(await executor.executeTool('query_diffs', { trackKey: 'track-1' }));
      expect(diffOut.revisionDiffs.map((d) => d.id)).toEqual(['diff-t1']);
      expect(diffOut.edges.map((e) => e.id)).toEqual(['edge-t1']);
    } finally {
      store.close();
    }
  });

  test('listRunFacts({ q }) searches compacted relational columns & diacritics, query_creditor({ partyId }) finds party > 100, and bundle returns factParties count', async () => {
    const store = createSqliteStore({ dbPath: ':memory:' });
    try {
      const run = await store.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });
      const parties = Array.from({ length: 105 }, (_, i) => ({
        canonicalPartyId: `p-${i + 1}`,
        canonicalName: `Vjerovnik ${i + 1}`,
        activeClaimTotalEur: 10000 - i,
        factCount: 1,
      }));
      const bundleSummary = store.persistRunReasoningBundle({
        runId: run.id,
        supersession: { documents: [{ docId: 'doc-1', trackKey: 't1', snapshot: {} }] },
        facts: [
          {
            id: 'f-search',
            kind: 'amount',
            description: 'Tražbina za čistoću i održavanje',
            valueEur: 2500,
            payerOib: '98765432109',
            filingReference: 'St-2/2013-999',
            claimRegistryNumber: 'II-42',
            isplatniRed: 'II. viši isplatni red',
            canonicalPartyId: 'p-105',
            parties: { payerCanonicalPartyId: 'p-1', recipientCanonicalPartyId: 'p-105' },
            docId: 'doc-1',
          },
        ],
        parties,
      });

      expect(bundleSummary.factParties).toBe(3);

      // q matches compacted relational columns and Croatian diacritics
      expect(store.listRunFacts({ runId: run.id, q: '98765432109' }).total).toBe(1);
      expect(store.listRunFacts({ runId: run.id, q: 'St-2/2013-999' }).total).toBe(1);
      expect(store.listRunFacts({ runId: run.id, q: 'II-42' }).total).toBe(1);
      expect(store.listRunFacts({ runId: run.id, q: 'CISTOCU' }).total).toBe(1);

      // query_creditor({ partyId }) finds party #105 ranked outside top 100
      const executor = createCloysterToolExecutor({ sqliteStore: store, runId: run.id, evidencePackage: {} });
      const credOut = JSON.parse(await executor.executeTool('query_creditor', { partyId: 'p-105' }));
      expect(credOut.parties.map((p) => p.partyId)).toEqual(['p-105']);
      expect(credOut.facts.map((f) => f.id)).toEqual(['f-search']);
    } finally {
      store.close();
    }
  });
});
