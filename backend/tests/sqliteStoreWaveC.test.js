'use strict';

// Wave C (#16): PRAGMA user_version 7 -> 8 migration adding run_facts.doc_lane,
// backfill from raw_json / run_documents, affected-party linkage backfill, and
// doc_lane filtering on listRunFacts.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSqliteStore } = require('../services/sqliteStore');

describe('Wave C: SQLite schema v8 (run_facts.doc_lane)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-wavec-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('fresh store is created at user_version 8 with doc_lane column and index', () => {
    const store = createSqliteStore({ dbPath: ':memory:' });
    try {
      expect(store.db.pragma('user_version', { simple: true })).toBe(8);
      const cols = store.db.pragma('table_info(run_facts)').map((c) => c.name);
      expect(cols).toContain('doc_lane');
      const indexes = store.db.pragma('index_list(run_facts)').map((i) => i.name);
      expect(indexes).toContain('idx_run_facts_doc_lane');
    } finally {
      store.close();
    }
  });

  test('migrates a v7 database idempotently: adds doc_lane, backfills from run_documents and raw_json, links affected parties', async () => {
    const dbPath = path.join(tmpDir, 'legacy-v7.db');
    const store = createSqliteStore({ dbPath });
    const run = await store.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });
    // Seed a v8-shaped fact + catalog, then roll the schema back to v7 shape.
    store.persistRunReasoningBundle({
      runId: run.id,
      supersession: {
        documents: [
          { docId: 'doc-ruling', trackKey: 'odluka:st-2/2013-1214', snapshot: { docLane: 'court_ruling', fileName: 'Rješenje.pdf' } },
          { docId: 'doc-sched', trackKey: 'snapshot|unclassified|none|all', snapshot: { docLane: 'creditor_schedule' } },
        ],
      },
      facts: [
        {
          id: 'f-catalog-lane', kind: 'procedural_outcome', description: 'Rješenje doneseno', docId: 'doc-ruling',
          canonicalPartyId: 'oib:66124057408',
          parties: { affectedParties: [{ canonicalPartyId: 'oib:66124057408', role: 'affected_party' }] },
        },
        { id: 'f-raw-lane', kind: 'amount', description: 'Tražbina', value: 10, valueEur: 10, currency: 'EUR', docId: 'doc-sched', docLane: 'creditor_schedule' },
      ],
    });
    // Simulate a legacy v7 database: drop the v8 column + index, reset user_version.
    store.db.exec('DROP INDEX IF EXISTS idx_run_facts_doc_lane');
    store.db.exec('ALTER TABLE run_facts DROP COLUMN doc_lane');
    store.db.pragma('user_version = 7');
    store.close();

    const reopened = createSqliteStore({ dbPath });
    try {
      expect(reopened.db.pragma('user_version', { simple: true })).toBe(8);
      const cols = reopened.db.pragma('table_info(run_facts)').map((c) => c.name);
      expect(cols).toContain('doc_lane');

      // f-catalog-lane backfilled from run_documents.snapshot_json (no docLane in raw_json)
      const catalogLane = reopened.db.prepare("SELECT doc_lane FROM run_facts WHERE id = 'f-catalog-lane'").get();
      expect(catalogLane.doc_lane).toBe('court_ruling');
      // f-raw-lane backfilled from raw_json docLane
      const rawLane = reopened.db.prepare("SELECT doc_lane FROM run_facts WHERE id = 'f-raw-lane'").get();
      expect(rawLane.doc_lane).toBe('creditor_schedule');

      // affected party link backfilled into run_fact_parties
      const links = reopened.db.prepare(
        "SELECT party_id, role FROM run_fact_parties WHERE run_id = ? AND fact_id = 'f-catalog-lane'",
      ).all(run.id);
      expect(links).toEqual(expect.arrayContaining([
        { party_id: 'oib:66124057408', role: 'canonical' },
        { party_id: 'oib:66124057408', role: 'affected_party' },
      ]));

      // idempotent: reopening again keeps user_version 8 and does not duplicate links
      reopened.close();
      const again = createSqliteStore({ dbPath });
      try {
        expect(again.db.pragma('user_version', { simple: true })).toBe(8);
        const count = again.db.prepare(
          "SELECT COUNT(*) AS c FROM run_fact_parties WHERE run_id = ? AND fact_id = 'f-catalog-lane'",
        ).get(run.id).c;
        expect(count).toBe(links.length);
      } finally {
        again.close();
      }
    } finally {
      // reopened already closed inside; guard double-close
    }
  });

  test('listRunFacts filters by doc_lane (single and comma list) and returns docLane on rows', async () => {
    const store = createSqliteStore({ dbPath: ':memory:' });
    try {
      const run = await store.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });
      store.insertRunFacts({
        runId: run.id,
        facts: [
          { id: 'f1', kind: 'procedural_outcome', description: 'Rješenje', docId: 'doc-a', docLane: 'court_ruling' },
          { id: 'f2', kind: 'amount', description: 'Tražbina', value: 1, valueEur: 1, currency: 'EUR', docId: 'doc-b', docLane: 'creditor_schedule' },
          { id: 'f3', kind: 'amount', description: 'Ugovor', value: 2, valueEur: 2, currency: 'EUR', docId: 'doc-c', docLane: 'contract_or_substantive_filing' },
          { id: 'f4', kind: 'amount', description: 'Bez lanea', value: 3, valueEur: 3, currency: 'EUR', docId: 'doc-d' },
        ],
      });
      const ruling = store.listRunFacts({ runId: run.id, docLane: 'court_ruling' });
      expect(ruling.total).toBe(1);
      expect(ruling.facts[0].id).toBe('f1');
      expect(ruling.facts[0].docLane).toBe('court_ruling');

      const multi = store.listRunFacts({ runId: run.id, docLane: 'creditor_schedule,contract_or_substantive_filing' });
      expect(multi.total).toBe(2);
      expect(multi.facts.map((f) => f.id).sort()).toEqual(['f2', 'f3']);

      const all = store.listRunFacts({ runId: run.id });
      expect(all.total).toBe(4);
      expect(all.facts.find((f) => f.id === 'f4').docLane).toBeNull();
    } finally {
      store.close();
    }
  });

  test('procedural_outcome fact with affectedParties persists run_fact_parties rows on insert', async () => {
    const store = createSqliteStore({ dbPath: ':memory:' });
    try {
      const run = await store.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });
      store.insertRunFacts({
        runId: run.id,
        facts: [{
          id: 'f-proc',
          kind: 'procedural_outcome',
          description: 'Usvaja se prigovor dužnika.',
          docId: 'doc-ruling',
          docLane: 'court_ruling',
          canonicalPartyId: 'oib:66124057408',
          parties: {
            affectedParties: [
              { name: 'KERUM d.o.o. u stečaju', oib: '66124057408', role: 'affected_party', canonicalPartyId: 'oib:66124057408' },
              { name: 'ADRIS GRUPA d.d.', oib: '82023167977', role: 'objector', canonicalPartyId: 'oib:82023167977' },
            ],
          },
        }],
      });
      const links = store.db.prepare(
        "SELECT party_id, role FROM run_fact_parties WHERE run_id = ? AND fact_id = 'f-proc' ORDER BY role",
      ).all(run.id);
      expect(links).toEqual([
        { party_id: 'oib:66124057408', role: 'affected_party' },
        { party_id: 'oib:66124057408', role: 'canonical' },
        { party_id: 'oib:82023167977', role: 'objector' },
      ]);
      // party-filtered /facts now sees the ruling
      const byParty = store.listRunFacts({ runId: run.id, partyId: 'oib:82023167977' });
      expect(byParty.total).toBe(1);
      expect(byParty.facts[0].id).toBe('f-proc');
      const byLane = store.listRunFacts({ runId: run.id, docLane: 'court_ruling', partyId: 'oib:66124057408' });
      expect(byLane.total).toBe(1);
    } finally {
      store.close();
    }
  });
});
