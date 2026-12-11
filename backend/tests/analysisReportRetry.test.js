const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const express = require('express');
const { createSqliteStore } = require('../services/sqliteStore');
const { createAnalysisReportRetryHandler } = require('../http/analysisReportRetry');

function makeApp(store, regenerate) {
  const app = express();
  app.use(express.json());
  app.post('/api/analysis/runs/:id/report', createAnalysisReportRetryHandler({ store, regenerate }));
  return app;
}

const evidencePackage = { clusterId: 'ST-2/2013', claims: [] };

async function seedReportlessRun(store) {
  const run = await store.createAnalysisRun({ oib: '66124057408', queryType: 'oib', queryValue: '66124057408' });
  await store.completeAnalysisRun({
    analysisId: run.id,
    resultText: 'fallback',
    resultJson: { comparativeAnalysis: 'fallback', report: null, reportError: 'boom', clusterEvidencePackage: evidencePackage },
  });
  return run;
}

describe('POST /api/analysis/runs/:id/report', () => {
  let dataDir;
  let store;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'analysis-retry-'));
    store = createSqliteStore({ dataDir });
  });

  afterEach(() => {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch (err) {
      // ignore
    }
  });

  test('regenerates the report and merges it into the stored run', async () => {
    const run = await seedReportlessRun(store);
    const report = { findings: [{ claim: 'x' }], timeline: [], conflicts: [] };
    const regenerate = jest.fn().mockResolvedValue(report);
    const app = makeApp(store, regenerate);

    const res = await request(app).post(`/api/analysis/runs/${run.id}/report`);

    expect(res.status).toBe(200);
    expect(regenerate).toHaveBeenCalledWith(evidencePackage, expect.objectContaining({ runId: run.id }));
    expect(res.body.run.result_json.report).toEqual(report);
    expect(res.body.run.result_json.reportError).toBeNull();
    expect(res.body.run.status).toBe('done');

    const events = await store.getAnalysisEvents({ analysisId: run.id });
    expect(events.some((e) => e.event_type === 'report-retry')).toBe(true);
  });

  test('returns 409 while the run is still in flight', async () => {
    const running = await store.createAnalysisRun({ oib: '66124057408', queryType: 'oib', queryValue: '66124057408', status: 'running' });
    const regenerate = jest.fn();
    const app = makeApp(store, regenerate);

    const res = await request(app).post(`/api/analysis/runs/${running.id}/report`);

    expect(res.status).toBe(409);
    expect(regenerate).not.toHaveBeenCalled();
  });

  test('allows retrying a deterministic_fallback report, rehydrates factLedger, and transitions partial -> done', async () => {
    const run = await store.createAnalysisRun({ oib: '66124057408', queryType: 'oib', queryValue: '66124057408' });
    store.insertRunFacts({
      runId: run.id,
      facts: [{ id: 'fact-1', kind: 'amount', description: 'Tražbina', value: 1000, currency: 'EUR', grounded: true }],
    });
    await store.completeAnalysisRun({
      analysisId: run.id,
      partialReason: 'provider-credits-exhausted',
      resultText: 'fallback',
      resultJson: {
        comparativeAnalysis: 'fallback',
        report: { generationMode: 'deterministic_fallback', fallbackReason: 'provider-credits-exhausted', findings: [] },
        clusterEvidencePackage: { clusterId: 'ST-2/2013' },
      },
    });
    const upgradedReport = { generationMode: 'llm', findings: [{ text: 'AI nalaz' }], timeline: [], conflicts: [] };
    const regenerate = jest.fn().mockResolvedValue(upgradedReport);
    const app = makeApp(store, regenerate);

    const res = await request(app).post(`/api/analysis/runs/${run.id}/report`);

    expect(res.status).toBe(200);
    expect(regenerate).toHaveBeenCalledWith(
      expect.objectContaining({
        clusterId: 'ST-2/2013',
        factLedger: expect.arrayContaining([expect.objectContaining({ id: 'fact-1' })]),
      }),
      expect.objectContaining({ runId: run.id, analysisStore: store }),
    );
    expect(res.body.run.status).toBe('done');
    expect(res.body.run.partial_reason).toBeNull();
    expect(res.body.run.result_json.report.generationMode).toBe('llm');
  });

  test('returns 404 for unknown run', async () => {
    const app = makeApp(store, jest.fn());
    const res = await request(app).post('/api/analysis/runs/missing/report');
    expect(res.status).toBe(404);
  });

  test('returns 409 when a report already exists', async () => {
    const run = await store.createAnalysisRun({ oib: '66124057408', queryType: 'oib', queryValue: '66124057408' });
    await store.completeAnalysisRun({
      analysisId: run.id,
      resultText: 'full',
      resultJson: { comparativeAnalysis: 'full', report: { findings: [] }, clusterEvidencePackage: evidencePackage },
    });
    const regenerate = jest.fn();
    const app = makeApp(store, regenerate);

    const res = await request(app).post(`/api/analysis/runs/${run.id}/report`);

    expect(res.status).toBe(409);
    expect(regenerate).not.toHaveBeenCalled();
  });

  test('allows retrying a deterministic_fallback report, rehydrates factLedger, and transitions partial -> done', async () => {
    const run = await store.createAnalysisRun({ oib: '66124057408', queryType: 'oib', queryValue: '66124057408' });
    store.insertRunFacts({
      runId: run.id,
      facts: [{ id: 'fact-1', kind: 'amount', description: 'Tražbina', value: 1000, currency: 'EUR', grounded: true }],
    });
    await store.completeAnalysisRun({
      analysisId: run.id,
      partialReason: 'provider-credits-exhausted',
      resultText: 'fallback',
      resultJson: {
        comparativeAnalysis: 'fallback',
        report: { generationMode: 'deterministic_fallback', fallbackReason: 'provider-credits-exhausted', findings: [] },
        clusterEvidencePackage: { clusterId: 'ST-2/2013' },
      },
    });
    const upgradedReport = { generationMode: 'llm', findings: [{ text: 'AI nalaz' }], timeline: [], conflicts: [] };
    const regenerate = jest.fn().mockResolvedValue(upgradedReport);
    const app = makeApp(store, regenerate);

    const res = await request(app).post(`/api/analysis/runs/${run.id}/report`);

    expect(res.status).toBe(200);
    expect(regenerate).toHaveBeenCalledWith(
      expect.objectContaining({
        clusterId: 'ST-2/2013',
        factLedger: expect.arrayContaining([expect.objectContaining({ id: 'fact-1' })]),
      }),
      expect.objectContaining({ runId: run.id, analysisStore: store }),
    );
    expect(res.body.run.status).toBe('done');
    expect(res.body.run.partial_reason).toBeNull();
    expect(res.body.run.result_json.report.generationMode).toBe('llm');
  });

  test('returns 409 when no evidence package is stored', async () => {
    const run = await store.createAnalysisRun({ oib: '66124057408', queryType: 'oib', queryValue: '66124057408' });
    await store.completeAnalysisRun({
      analysisId: run.id,
      resultText: 'fallback',
      resultJson: { comparativeAnalysis: 'fallback', report: null },
    });
    const regenerate = jest.fn();
    const app = makeApp(store, regenerate);

    const res = await request(app).post(`/api/analysis/runs/${run.id}/report`);

    expect(res.status).toBe(409);
    expect(regenerate).not.toHaveBeenCalled();
  });

  test('allows retrying a deterministic_fallback report, rehydrates factLedger, and transitions partial -> done', async () => {
    const run = await store.createAnalysisRun({ oib: '66124057408', queryType: 'oib', queryValue: '66124057408' });
    store.insertRunFacts({
      runId: run.id,
      facts: [{ id: 'fact-1', kind: 'amount', description: 'Tražbina', value: 1000, currency: 'EUR', grounded: true }],
    });
    await store.completeAnalysisRun({
      analysisId: run.id,
      partialReason: 'provider-credits-exhausted',
      resultText: 'fallback',
      resultJson: {
        comparativeAnalysis: 'fallback',
        report: { generationMode: 'deterministic_fallback', fallbackReason: 'provider-credits-exhausted', findings: [] },
        clusterEvidencePackage: { clusterId: 'ST-2/2013' },
      },
    });
    const upgradedReport = { generationMode: 'llm', findings: [{ text: 'AI nalaz' }], timeline: [], conflicts: [] };
    const regenerate = jest.fn().mockResolvedValue(upgradedReport);
    const app = makeApp(store, regenerate);

    const res = await request(app).post(`/api/analysis/runs/${run.id}/report`);

    expect(res.status).toBe(200);
    expect(regenerate).toHaveBeenCalledWith(
      expect.objectContaining({
        clusterId: 'ST-2/2013',
        factLedger: expect.arrayContaining([expect.objectContaining({ id: 'fact-1' })]),
      }),
      expect.objectContaining({ runId: run.id, analysisStore: store }),
    );
    expect(res.body.run.status).toBe('done');
    expect(res.body.run.partial_reason).toBeNull();
    expect(res.body.run.result_json.report.generationMode).toBe('llm');
  });

  test('persists the new reportError and returns 500 when regeneration fails', async () => {
    const run = await seedReportlessRun(store);
    const regenerate = jest.fn().mockRejectedValue(new Error('Gemini request timed out after 120000ms'));
    const app = makeApp(store, regenerate);

    const res = await request(app).post(`/api/analysis/runs/${run.id}/report`);

    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/nije uspjela/i);
    const reloaded = await store.getAnalysisRun({ id: run.id });
    expect(reloaded.status).toBe('done');
    expect(reloaded.result_json.report).toBeNull();
    expect(String(reloaded.result_json.reportError)).toMatch(/timed out|čekanja/i);
  });

  test('returns 409 when run status is error with 0 analyzed coverage and 0 facts', async () => {
    const run = await store.createAnalysisRun({ oib: '66124057408', queryType: 'oib', queryValue: '66124057408' });
    await store.completeAnalysisRun({
      analysisId: run.id,
      resultText: 'failed early',
      resultJson: {
        comparativeAnalysis: 'failed early',
        report: { generationMode: 'deterministic_fallback', fallbackReason: 'upstream_failed', findings: [] },
        clusterEvidencePackage: { clusterId: 'ST-2/2013', coverage: { analyzed: 0, total: 100 } },
      },
    });
    store.db.prepare('UPDATE runs SET status = ?, error_message = ? WHERE id = ?').run('error', 'Pipeline failed before synthesis.', run.id);
    const regenerate = jest.fn();
    const app = makeApp(store, regenerate);

    const res = await request(app).post(`/api/analysis/runs/${run.id}/report`);

    expect(res.status).toBe(409);
    expect(regenerate).not.toHaveBeenCalled();
  });

  test('allows retrying an error run when extracted facts exist, clearing error_message and transitioning to done', async () => {
    const run = await store.createAnalysisRun({ oib: '66124057408', queryType: 'oib', queryValue: '66124057408' });
    store.insertRunFacts({
      runId: run.id,
      facts: [{ id: 'fact-err-1', kind: 'amount', description: 'Tražbina', value: 2500, currency: 'EUR', grounded: true }],
    });
    await store.completeAnalysisRun({
      analysisId: run.id,
      resultText: 'fallback',
      resultJson: {
        comparativeAnalysis: 'fallback',
        report: { generationMode: 'deterministic_fallback', fallbackReason: 'synthesis-timeout', findings: [] },
        clusterEvidencePackage: { clusterId: 'ST-2/2013', coverage: { analyzed: 10, total: 10 } },
      },
    });
    store.db.prepare('UPDATE runs SET status = ?, error_message = ? WHERE id = ?').run('error', 'Stage 2 timed out.', run.id);
    const upgradedReport = { generationMode: 'llm', findings: [{ text: 'AI nalaz nakon ponavljanja' }], timeline: [], conflicts: [] };
    const regenerate = jest.fn().mockResolvedValue(upgradedReport);
    const app = makeApp(store, regenerate);

    const res = await request(app).post(`/api/analysis/runs/${run.id}/report`);

    expect(res.status).toBe(200);
    expect(res.body.run.status).toBe('done');
    expect(res.body.run.error_message).toBeNull();
    expect(res.body.run.result_json.report.generationMode).toBe('llm');
  });

  test('preserves creditorDigest and updates scorecard.verificationStatus and token_usage.modelsUsed from traces', async () => {
    const run = await store.createAnalysisRun({ oib: '66124057408', queryType: 'oib', queryValue: '66124057408' });
    store.insertRunFacts({
      runId: run.id,
      facts: [{ id: 'fact-preserve-1', kind: 'amount', description: 'Tražbina', value: 1000, currency: 'EUR', grounded: true }],
    });
    const storedDigest = {
      byIsplatniRed: [{ isplatniRed: 'II. viši isplatni red', count: 1, totalEur: 1000, paidEur: 0 }],
      topCreditors: [{ creditor: 'Creditor X', totalEur: 1000, paidEur: 0 }],
    };
    await store.completeAnalysisRun({
      analysisId: run.id,
      partialReason: 'provider-credits-exhausted',
      resultText: 'fallback',
      scorecard: { verificationStatus: 'partial', stageTimings: { stage2Ms: 500 } },
      tokenUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, calls: 1, cacheHitDocs: 5, modelsUsed: ['z-ai/glm-5.3-flash'] },
      resultJson: {
        comparativeAnalysis: 'fallback',
        creditorDigest: storedDigest,
        report: { generationMode: 'deterministic_fallback', fallbackReason: 'provider-credits-exhausted', findings: [] },
        clusterEvidencePackage: { clusterId: 'ST-2/2013', coverage: { analyzed: 5, total: 5 } },
      },
    });
    store.db.prepare(`
      INSERT INTO llm_traces (id, run_id, task_type, prompt_hash, requested_model, actual_model, input_tokens, output_tokens, cost_usd, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('tr-1', run.id, 'InvestigateCase', 'h1', 'meta/muse-ember-1.1:free', 'meta/muse-ember-1.1:free', 5000, 1200, 0, '2026-12-10T16:48:00.000Z');

    const upgradedReport = {
      generationMode: 'llm',
      findings: [{ text: 'AI nalaz' }],
      timeline: [],
      conflicts: [],
      meta: {
        verification: { status: 'complete', durationMs: 1234 },
        stageTimings: { stage2Ms: 4200 },
        creditorDigest: { byIsplatniRed: [], topCreditors: [] },
      },
    };
    const regenerate = jest.fn().mockResolvedValue(upgradedReport);
    const app = makeApp(store, regenerate);

    const res = await request(app).post(`/api/analysis/runs/${run.id}/report`);

    expect(res.status).toBe(200);
    expect(res.body.run.result_json.creditorDigest).toEqual(storedDigest);
    expect(res.body.run.scorecard.verificationStatus).toBe('complete');
    expect(res.body.run.scorecard.stageTimings.stage2Ms).toBe(4200);
    expect(res.body.run.scorecard.stageTimings.verifyMs).toBe(1234);
    expect(res.body.run.token_usage.modelsUsed).toContain('meta/muse-ember-1.1:free');
    expect(res.body.run.token_usage.byStage.synthesis.inputTokens).toBe(5000);
    expect(res.body.run.token_usage.cacheHitDocs).toBe(5);
  });

  test('rebuilds creditorDigest from SQLite facts and canonical_parties on retry when stored creditorDigest is missing on slimmed artifacts', async () => {
    const run = await store.createAnalysisRun({ oib: '66124057408', queryType: 'oib', queryValue: '66124057408' });
    store.persistRunReasoningBundle({
      runId: run.id,
      documents: [
        {
          docId: 'doc-sched-1',
          trackKey: 'zavrsna|II_visi_red|none|all',
          isActiveHead: true,
          snapshot: { docLane: 'creditor_schedule', fileName: 'Dioba.pdf' },
        },
      ],
      parties: [
        {
          canonicalPartyId: 'oib:82023167977',
          name: 'Primatelj tražbina / Cesionar',
          oib: '82023167977',
          roles: ['cesionar', 'vjerovnik'],
          aliases: ['Primatelj tražbina / Cesionar', 'ADRIS GRUPA d.d., Rovinj'],
          activeClaimTotalEur: 27682562.91,
          factCount: 1,
        },
      ],
      facts: [
        {
          id: 'fact-cred-1',
          kind: 'amount',
          description: 'Utvrđena tražbina',
          value: 27682562.91,
          valueEur: 27682562.91,
          currency: 'EUR',
          amountRole: 'line_item',
          isplatniRed: 'II. viši isplatni red',
          canonicalPartyId: 'oib:82023167977',
          recipientOib: '82023167977',
          grounded: true,
          docId: 'doc-sched-1',
          sourceChunkId: 'chunk-1',
          parties: {
            recipientCanonicalPartyId: 'oib:82023167977',
            recipientOib: '82023167977',
          },
        },
      ],
    });
    await store.completeAnalysisRun({
      analysisId: run.id,
      partialReason: 'provider-credits-exhausted',
      resultText: 'fallback',
      resultJson: {
        comparativeAnalysis: 'fallback',
        report: { generationMode: 'deterministic_fallback', fallbackReason: 'provider-credits-exhausted', findings: [] },
        clusterEvidencePackage: {
          clusterId: 'ST-2/2013',
          query: { type: 'oib', value: '66124057408' },
          coverage: { analyzed: 5, total: 5 },
          flows: { count: 100, truncated: true, entries: [{ id: 'slim-1', kind: 'amount', valueEur: 123 }] },
        },
      },
    });

    const regenerate = jest.fn().mockImplementation(async (pkg) => ({
      generationMode: 'llm',
      findings: [{ text: 'AI nalaz' }],
      timeline: [],
      conflicts: [],
      meta: { creditorDigest: pkg.creditorDigest },
    }));
    const app = makeApp(store, regenerate);

    const res = await request(app).post(`/api/analysis/runs/${run.id}/report`);

    expect(res.status).toBe(200);
    expect(regenerate).toHaveBeenCalledWith(
      expect.objectContaining({
        creditorDigest: expect.objectContaining({
          topCreditors: expect.arrayContaining([
            expect.objectContaining({
              creditor: 'ADRIS GRUPA d.d., Rovinj',
              oib: '82023167977',
              totalEur: 27682562.91,
            }),
          ]),
        }),
      }),
      expect.any(Object),
    );
    expect(res.body.run.result_json.creditorDigest.topCreditors[0]).toEqual(
      expect.objectContaining({
        creditor: 'ADRIS GRUPA d.d., Rovinj',
        totalEur: 27682562.91,
      }),
    );
  });
});
