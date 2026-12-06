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
});
