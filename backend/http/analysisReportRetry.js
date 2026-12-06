const { friendlyAnalysisErrorMessage } = require('./friendlyAnalysisError');
const { createCreditExhaustedLatch } = require('../llm/creditLatch');

function parseStoredResultJson(run) {
  const raw = run?.result_json ?? run?.resultJson ?? null;
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object') return raw;
  return null;
}

function createAnalysisReportRetryHandler({ store, regenerate, composeNarrative }) {
  const compose = typeof composeNarrative === 'function' ? composeNarrative : () => '';

  return async (req, res) => {
    let run;
    try {
      run = await store.getAnalysisRun({ id: req.params.id });
    } catch (error) {
      return res.status(404).json({ error: 'Analysis run not found.' });
    }

    if (String(run?.status || '').toLowerCase() === 'running') {
      return res.status(409).json({ error: 'Analiza je još u tijeku. Ponovni pokušaj dostupan je po završetku.' });
    }

    const stored = parseStoredResultJson(run);
    const evidencePackage = stored?.clusterEvidencePackage || null;
    if (!evidencePackage) {
      return res.status(409).json({ error: 'Nema sačuvanih dokaza za ponovnu izradu izvještaja.' });
    }
    const canRetryReport = !stored.report
      || stored.report.generationMode === 'deterministic_fallback'
      || stored.report?.meta?.scope?.analysisStatus === 'discovery_only'
      || String(run?.status || '').toLowerCase() === 'error';
    if (!canRetryReport) {
      return res.status(409).json({ error: 'Stručni izvještaj već postoji.' });
    }

    const hasCoverageMetadata = evidencePackage?.coverage != null && typeof evidencePackage.coverage === 'object';
    const hasAnalyzedCoverage = Number(evidencePackage?.coverage?.analyzed) > 0;
    let factCount = 0;
    if (typeof store.listRunFacts === 'function') {
      try {
        factCount = store.listRunFacts({ runId: run.id, limit: 1 })?.total || 0;
      } catch {
        factCount = 0;
      }
    }
    const isErrorWithoutFacts = String(run?.status || '').toLowerCase() === 'error'
      && !hasAnalyzedCoverage
      && factCount === 0;
    const isZeroAnalyzedWithCoverage = hasCoverageMetadata && !hasAnalyzedCoverage && factCount === 0;
    if (isErrorWithoutFacts || isZeroAnalyzedWithCoverage) {
      return res.status(409).json({
        error: 'Analiza dokumenata nije dovršena za ovaj zapis; pokrenite novu analizu predmeta.',
      });
    }

    let hydratedPackage = evidencePackage;
    if (!Array.isArray(evidencePackage.factLedger) && typeof store.listRunFacts === 'function') {
      try {
        const listed = store.listRunFacts({ runId: run.id, limit: 5000, offset: 0 });
        if (Array.isArray(listed?.facts) && listed.facts.length > 0) {
          hydratedPackage = { ...evidencePackage, factLedger: listed.facts };
        }
      } catch {
        // Non-fatal: continue with stored evidencePackage
      }
    }

    try {
      const creditLatch = createCreditExhaustedLatch({ runId: run.id, sqliteStore: store });
      const report = await regenerate(hydratedPackage, { runId: run.id, analysisStore: store, creditLatch });
      const narrative = compose(report);
      const updated = await store.updateAnalysisRunReport({
        analysisId: run.id,
        resultText: narrative,
        resultJson: { report, comparativeAnalysis: narrative, reportError: null },
      });
      await store.appendAnalysisEvent({
        analysisId: run.id,
        eventType: 'report-retry',
        message: 'Stručni izvještaj je naknadno izrađen.',
        metadata: {},
      }).catch(() => {});
      return res.json({ run: updated });
    } catch (error) {
      const message = friendlyAnalysisErrorMessage(error, { stage: 'reasoning', hasPartial: true });
      await store.updateAnalysisRunReport({
        analysisId: run.id,
        resultJson: { reportError: error?.message || String(error) },
      }).catch(() => {});
      await store.appendAnalysisEvent({
        analysisId: run.id,
        eventType: 'report-retry',
        message,
        metadata: { failed: true },
      }).catch(() => {});
      return res.status(500).json({ error: message });
    }
  };
}

module.exports = {
  createAnalysisReportRetryHandler,
  parseStoredResultJson,
};
