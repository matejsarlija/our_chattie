const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const express = require('express');
const request = require('supertest');
const { createSqliteStore } = require('../services/sqliteStore');
const { createRunBus } = require('../http/runBus');
const { createAnalysisRunsRouter } = require('../routes/analysisRuns');

const pass = (req, res, next) => next();

describe('analysis run thin read APIs', () => {
  let dataDir;
  let analysisStore;
  let run;
  let app;

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'analysis-read-api-'));
    analysisStore = createSqliteStore({ dataDir });
    run = await analysisStore.createAnalysisRun({ queryType: 'case_number', queryValue: 'St-2/2013' });
    const runBus = createRunBus({ analysisStore });
    app = express();
    app.use('/api/analysis', createAnalysisRunsRouter({
      analysisStore,
      readLimiter: pass,
      writeLimiter: pass,
      runAbortRegistry: { get: () => null },
      runBus,
    }));
  });

  afterEach(() => {
    analysisStore?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('filters facts and returns bounded pagination metadata', async () => {
    analysisStore.insertRunFacts({ runId: run.id, facts: [
      {
        id: 'fact-1', kind: 'amount', description: 'Prijavljena tražbina', canonicalPartyId: 'party-1',
        grounded: true, valueEur: 120, valueHrk: 904.14, valueRole: 'claim_balance', supersedes: 'fact-0',
        sourceStartIndex: 10, sourceEndIndex: 45, doc: { analysisId: 'doc-1', contentHash: 'hash-1' },
        docHash: 'hash-1',
      },
      { id: 'fact-2', kind: 'amount', description: 'Trošak postupka', canonicalPartyId: 'party-1', grounded: false, valueEur: 20 },
      { id: 'fact-3', kind: 'property', description: 'Prodana nekretnina', canonicalPartyId: 'party-2', grounded: true },
    ] });

    const response = await request(app).get(`/api/analysis/runs/${run.id}/facts?kind=amount&partyId=party-1&grounded=true&q=tražbina&limit=1&offset=0`);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ total: 1, limit: 1, offset: 0 });
    expect(response.body.facts).toHaveLength(1);
    expect(response.body.facts[0]).toMatchObject({
      id: 'fact-1',
      grounded: true,
      canonicalPartyId: 'party-1',
      docId: 'doc-1',
      docHash: 'hash-1',
      valueHrk: 904.14,
      valueRole: 'claim_balance',
      supersedes: 'fact-0',
      sourceStartIndex: 10,
      sourceEndIndex: 45,
    });
  });

  test('returns full chunk details and run-scoped BM25 snippets with exact identifiers', async () => {
    analysisStore.insertRunChunks({ runId: run.id, chunks: [
      {
        chunkId: 'chunk-oib', docId: 'doc-1', fileName: 'Podnesak.pdf', caseNumber: 'St-2/2013',
        sourceEntryIndex: 4, pageNumbers: [1, 2], startIndex: 0, endIndex: 110,
        text: 'OIB 66124057408; redni broj 98; tražbina vjerovnika.',
        normalizedText: 'oib 66124057408 redni broj 98 trazbina vjerovnika',
      },
      {
        chunkId: 'chunk-other', docId: 'doc-2', fileName: 'Rješenje.pdf', caseNumber: 'St-2/2013',
        sourceEntryIndex: 5, pageNumbers: [3], startIndex: 0, endIndex: 60,
        text: 'Zaključak o raspravi.', normalizedText: 'zakljucak o raspravi',
      },
    ] });

    const detail = await request(app).get(`/api/analysis/runs/${run.id}/chunks/chunk-oib`);
    expect(detail.status).toBe(200);
    expect(detail.body).toEqual({
      chunkId: 'chunk-oib', docId: 'doc-1', fileName: 'Podnesak.pdf', caseNumber: 'St-2/2013',
      sourceEntryIndex: 4, pageNumbers: [1, 2], startIndex: 0, endIndex: 110,
      text: 'OIB 66124057408; redni broj 98; tražbina vjerovnika.',
    });

    const startedAt = performance.now();
    const bm25 = analysisStore.searchRunChunks({ runId: run.id, query: 'redni broj 98' });
    const elapsedMs = performance.now() - startedAt;
    expect(bm25.total).toBe(1);
    expect(bm25.chunks[0].chunkId).toBe('chunk-oib');
    const search = await request(app).get(`/api/analysis/runs/${run.id}/chunks?q=${encodeURIComponent('redni broj 98')}`);
    expect(search.status).toBe(200);
    expect(search.body.total).toBe(1);
    expect(search.body.chunks[0]).toMatchObject({
      chunkId: 'chunk-oib', docId: 'doc-1', fileName: 'Podnesak.pdf', pageNumbers: [1, 2],
    });
    expect(search.body.chunks[0].snippet).toContain('<mark>98</mark>');
    expect(typeof search.body.chunks[0].rank).toBe('number');
    expect(elapsedMs).toBeLessThan(25);

    const oibSearch = await request(app).get(`/api/analysis/runs/${run.id}/chunks?q=66124057408`);
    expect(oibSearch.body.chunks.map((chunk) => chunk.chunkId)).toEqual(['chunk-oib']);
  });

  test('lists trace summaries without raw responses and exposes raw data only on detail', async () => {
    analysisStore.db.prepare(`INSERT INTO llm_traces (
      id, run_id, task_type, prompt_hash, user_prompt, request_params_json, requested_model,
      actual_model, actual_provider, raw_response, validation_errors_json, grounding_stats_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      'trace-1', run.id, 'extract', 'prompt-hash', 'private prompt', '{"temperature":0}',
      'model-requested', 'model-actual', 'openrouter', '{"decision":"evidence"}',
      '[]', '{"grounded":2}', '2026-01-01T00:00:00.000Z',
    );

    const list = await request(app).get(`/api/analysis/runs/${run.id}/traces?limit=1`);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    expect(list.body.traces[0]).toMatchObject({ id: 'trace-1', taskType: 'extract', requestedModel: 'model-requested' });
    expect(list.body.traces[0]).not.toHaveProperty('rawResponse');

    const detail = await request(app).get(`/api/analysis/runs/${run.id}/traces/trace-1`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      id: 'trace-1', userPrompt: 'private prompt', requestParams: { temperature: 0 },
      rawResponse: '{"decision":"evidence"}', groundingStats: { grounded: 2 },
    });
  });

  test('serves paginated /catalog/documents, /revisions, /parties, and ?activeOnly=true on /facts with cascade delete', async () => {
    analysisStore.persistSupersessionGraph({
      runId: run.id,
      documents: [
        {
          docId: 'doc-v1',
          sourceEntryIndex: 1,
          filingReference: '4 St-2/2013-500',
          trackKey: 'track:dioba:4 St-2/2013:zavrsna:I_visi_red',
          snapshot: { docLane: 'creditor_schedule', fileName: 'Diobeni v1.pdf', date: '2020-12-02' },
        },
        {
          docId: 'doc-v2',
          sourceEntryIndex: 2,
          filingReference: '4 St-2/2013-747',
          trackKey: 'track:dioba:4 St-2/2013:zavrsna:I_visi_red',
          snapshot: { docLane: 'creditor_schedule', fileName: 'Diobeni v2.pdf', date: '2025-02-19' },
        },
        {
          docId: 'doc-ruling',
          sourceEntryIndex: 3,
          filingReference: '4 St-2/2013-800',
          trackKey: 'track:odluka:4 St-2/2013-800',
          snapshot: { docLane: 'court_ruling', fileName: 'Rješenje.pdf', date: '2025-03-01' },
        },
      ],
      edges: [
        { id: 'edge-1', fromDocId: 'doc-v2', toDocId: 'doc-v1', type: 'amends', details: { rateBefore: '1,23%', rateAfter: '1,20%' } },
      ],
      revisionDiffs: [
        { id: 'diff-1', docId: 'doc-v2', baseDocId: 'doc-v1', trackKey: 'track:dioba:4 St-2/2013:zavrsna:I_visi_red', summary: '1,23% -> 1,20%' },
      ],
      currentState: [
        { trackKey: 'track:dioba:4 St-2/2013:zavrsna:I_visi_red', docId: 'doc-v2', filingReference: '4 St-2/2013-747' },
        { trackKey: 'track:odluka:4 St-2/2013-800', docId: 'doc-ruling', filingReference: '4 St-2/2013-800' },
      ],
    });
    analysisStore.persistCanonicalParties({
      runId: run.id,
      parties: [
        { canonicalPartyId: 'p-1', canonicalName: 'INA d.d.', oib: '27759560625', roles: ['vjerovnik'], aliases: ['INA dd'], activeClaimTotalEur: 1200000, factCount: 5 },
        { canonicalPartyId: 'p-2', canonicalName: 'HEP d.d.', oib: '12345678901', roles: ['razlucni_vjerovnik'], aliases: [], activeClaimTotalEur: 500000, factCount: 2 },
      ],
    });
    analysisStore.insertRunFacts({
      runId: run.id,
      facts: [
        { id: 'f-old', kind: 'amount', description: 'Stari popis', doc: { docId: 'doc-v1' }, docHash: 'doc-v1', valueEur: 100 },
        { id: 'f-new', kind: 'amount', description: 'Aktivni popis', doc: { docId: 'doc-v2' }, docHash: 'doc-v2', valueEur: 200 },
      ],
    });

    const catActive = await request(app).get(`/api/analysis/runs/${run.id}/catalog/documents?docLane=creditor_schedule&isActiveHead=true&search=747`);
    expect(catActive.status).toBe(200);
    expect(catActive.body.total).toBe(1);
    expect(catActive.body.documents[0]).toMatchObject({ docId: 'doc-v2', isActiveHead: true, fileName: 'Diobeni v2.pdf' });

    const revs = await request(app).get(`/api/analysis/runs/${run.id}/revisions?trackKey=${encodeURIComponent('track:dioba:4 St-2/2013:zavrsna:I_visi_red')}`);
    expect(revs.status).toBe(200);
    expect(revs.body.total).toBe(1);
    expect(revs.body.revisionDiffs[0].diff.summary).toBe('1,23% -> 1,20%');
    expect(revs.body.edges).toHaveLength(1);
    expect(revs.body.currentState).toHaveLength(2);

    const partiesRes = await request(app).get(`/api/analysis/runs/${run.id}/parties?search=INA`);
    expect(partiesRes.status).toBe(200);
    expect(partiesRes.body.total).toBe(1);
    expect(partiesRes.body.parties[0]).toMatchObject({ partyId: 'p-1', canonicalName: 'INA d.d.', activeClaimTotalEur: 1200000 });

    const activeFacts = await request(app).get(`/api/analysis/runs/${run.id}/facts?activeOnly=true`);
    expect(activeFacts.status).toBe(200);
    expect(activeFacts.body.total).toBe(1);
    expect(activeFacts.body.facts[0].id).toBe('f-new');

    const missingRun = await request(app).get('/api/analysis/runs/nonexistent-id/catalog/documents');
    expect(missingRun.status).toBe(404);

    // Cascade delete check
    analysisStore.db.prepare('DELETE FROM runs WHERE id = ?').run(run.id);
    expect(analysisStore.db.prepare('SELECT COUNT(*) AS c FROM canonical_parties WHERE run_id = ?').get(run.id).c).toBe(0);
    expect(analysisStore.db.prepare('SELECT COUNT(*) AS c FROM run_documents WHERE run_id = ?').get(run.id).c).toBe(0);
  });

  test('supports significantOnly & roleCounts on /parties and comma-separated kind & kindCounts on /facts', async () => {
    const run = await analysisStore.createAnalysisRun({ queryType: 'case_number', queryValue: 'St-99/2026' });
    analysisStore.persistCanonicalParties({
      runId: run.id,
      parties: [
        {
          canonicalPartyId: 'p-oib',
          canonicalName: 'OIB Vjerovnik d.o.o.',
          oib: '12345678901',
          roles: ['vjerovnik', 'Stečajni vjerovnik prvog višeg isplatnog reda u predmetu d.o.o.'],
          aliases: [],
          activeClaimTotalEur: 0,
          factCount: 1,
        },
        {
          canonicalPartyId: 'p-multi',
          canonicalName: 'Multi Fact Stranka',
          oib: null,
          roles: ['vjerovnik', 'kupac'],
          aliases: [],
          activeClaimTotalEur: 0,
          factCount: 2,
        },
        {
          canonicalPartyId: 'p-claim',
          canonicalName: 'Active Claim Stranka',
          oib: null,
          roles: ['duznik'],
          aliases: [],
          activeClaimTotalEur: 500,
          factCount: 1,
        },
        {
          canonicalPartyId: 'p-noise',
          canonicalName: 'Jedna Činjenica Bez OIB-a',
          oib: null,
          roles: ['ostalo', 'NEKI D.O.O. ZAPIS IZ TEKSTA'],
          aliases: [],
          activeClaimTotalEur: 0,
          factCount: 1,
        },
      ],
    });

    const allParties = await request(app).get(`/api/analysis/runs/${run.id}/parties`);
    expect(allParties.status).toBe(200);
    expect(allParties.body.total).toBe(4);
    expect(allParties.body.roleCounts).toEqual(expect.arrayContaining([
      { role: 'vjerovnik', count: 2 },
      { role: 'duznik', count: 1 },
      { role: 'kupac', count: 1 },
      { role: 'ostalo', count: 1 },
    ]));
    expect(allParties.body.roleCounts.some((r) => r.role.length > 35 || r.role.includes('d.o.o.'))).toBe(false);

    const sigParties = await request(app).get(`/api/analysis/runs/${run.id}/parties?significantOnly=true`);
    expect(sigParties.status).toBe(200);
    expect(sigParties.body.total).toBe(3);
    expect(sigParties.body.parties.map((p) => p.partyId)).not.toContain('p-noise');

    analysisStore.persistSupersessionGraph({
      runId: run.id,
      documents: [
        { docId: 'd-old', sourceEntryIndex: 1, filingReference: '4 St-99/2026-1', trackKey: 'track:t1', snapshot: { docLane: 'creditor_schedule', fileName: 'Old.pdf', date: '2026-01-01' } },
        { docId: 'd-new', sourceEntryIndex: 2, filingReference: '4 St-99/2026-2', trackKey: 'track:t1', snapshot: { docLane: 'creditor_schedule', fileName: 'New.pdf', date: '2026-02-01' } },
      ],
      edges: [{ id: 'e-1', fromDocId: 'd-new', toDocId: 'd-old', type: 'supersedes', reason: 'newer', confidence: 0.9 }],
      revisionDiffs: [],
      currentState: [{ trackKey: 'track:t1', docId: 'd-new', filingReference: '4 St-99/2026-2', activeDocIds: ['d-new'] }],
    });
    analysisStore.insertRunFacts({
      runId: run.id,
      facts: [
        { id: 'f-amt-old', kind: 'amount', description: 'Stari iznos', valueEur: 100, doc: { docId: 'd-old' }, docHash: 'd-old', grounded: true },
        { id: 'f-amt-new', kind: 'amount', description: 'Aktivni iznos', valueEur: 250, doc: { docId: 'd-new' }, docHash: 'd-new', grounded: true },
        { id: 'f-prop-new', kind: 'property', description: 'Aktivna nekretnina', valueEur: 50000, doc: { docId: 'd-new' }, docHash: 'd-new', grounded: true },
        { id: 'f-party-new', kind: 'party', description: 'Stranka', doc: { docId: 'd-new' }, docHash: 'd-new', grounded: true },
        { id: 'f-proc-new', kind: 'procedural_outcome', description: 'Ishod', doc: { docId: 'd-new' }, docHash: 'd-new', grounded: true },
      ],
    });

    const factsRes = await request(app).get(`/api/analysis/runs/${run.id}/facts?kind=amount,property&activeOnly=true`);
    expect(factsRes.status).toBe(200);
    expect(factsRes.body.total).toBe(2);
    expect(factsRes.body.facts.map((f) => f.id)).toEqual(['f-amt-new', 'f-prop-new']);
    expect(factsRes.body.kindCounts).toEqual({ amount: 1, property: 1 });

    const badKind = await request(app).get(`/api/analysis/runs/${run.id}/facts?kind=amount,bogus`);
    expect(badKind.status).toBe(400);
  });
});

describe('Wave C #16: /facts docLane filter', () => {
  let dataDir;
  let analysisStore;
  let run;
  let app;

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'analysis-read-api-wavec-'));
    analysisStore = createSqliteStore({ dataDir });
    run = await analysisStore.createAnalysisRun({ queryType: 'case_number', queryValue: 'St-2/2013' });
    const runBus = createRunBus({ analysisStore });
    app = express();
    app.use('/api/analysis', createAnalysisRunsRouter({
      analysisStore,
      readLimiter: pass,
      writeLimiter: pass,
      runAbortRegistry: { get: () => null },
      runBus,
    }));
  });

  afterEach(() => {
    analysisStore?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('filters /facts by docLane and rejects invalid lanes', async () => {
    analysisStore.insertRunFacts({ runId: run.id, facts: [
      { id: 'f-ruling', kind: 'procedural_outcome', description: 'Rješenje doneseno', docId: 'doc-a', docLane: 'court_ruling', canonicalPartyId: 'oib:66124057408' },
      { id: 'f-sched', kind: 'amount', description: 'Tražbina', value: 5, valueEur: 5, currency: 'EUR', docId: 'doc-b', docLane: 'creditor_schedule' },
    ] });

    const ok = await request(app).get(`/api/analysis/runs/${run.id}/facts?docLane=court_ruling`);
    expect(ok.status).toBe(200);
    expect(ok.body.total).toBe(1);
    expect(ok.body.facts[0]).toMatchObject({ id: 'f-ruling', docLane: 'court_ruling' });

    const multi = await request(app).get(`/api/analysis/runs/${run.id}/facts?docLane=court_ruling,creditor_schedule`);
    expect(multi.status).toBe(200);
    expect(multi.body.total).toBe(2);

    const bad = await request(app).get(`/api/analysis/runs/${run.id}/facts?docLane=bogus_lane`);
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('Invalid docLane filter.');
  });

  test('GET /runs/:id/traces supports comma-separated taskType filter', async () => {
    analysisStore.insertLlmTrace({
      id: 't-stage-a',
      runId: run.id,
      taskType: 'ExtractDoc',
      promptHash: 'ph-1',
      requestedModel: 'm1',
      actualModel: 'm1',
      finishReason: 'stop',
    });
    analysisStore.insertLlmTrace({
      id: 't-inv',
      runId: run.id,
      taskType: 'InvestigateCase',
      promptHash: 'ph-2',
      requestedModel: 'm2',
      actualModel: 'm2',
      finishReason: 'stop',
    });
    analysisStore.insertLlmTrace({
      id: 't-ver',
      runId: run.id,
      taskType: 'VerifyReport',
      promptHash: 'ph-3',
      requestedModel: 'm2',
      actualModel: 'm2',
      finishReason: 'stop',
    });

    const filtered = await request(app).get(`/api/analysis/runs/${run.id}/traces?taskType=InvestigateCase,VerifyReport`);
    expect(filtered.status).toBe(200);
    expect(filtered.body.total).toBe(2);
    expect(filtered.body.traces.map((t) => t.taskType).sort()).toEqual(['InvestigateCase', 'VerifyReport']);
  });
});
