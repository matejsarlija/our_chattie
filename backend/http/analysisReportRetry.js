const { friendlyAnalysisErrorMessage } = require('./friendlyAnalysisError');
const { createCreditExhaustedLatch } = require('../llm/creditLatch');
const { createUsageTracker, buildEnrichedTokenUsage } = require('../llm/usage');
const { hasCreditorDigestData, hydrateCreditorDigestFromStore } = require('../court-analysis/reasoning/ledger/creditorDigest');
const { mapCreditorDigest } = require('./courtAnalysisPayload');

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
    if (!hasCreditorDigestData(hydratedPackage.creditorDigest) && hasCreditorDigestData(stored?.creditorDigest)) {
      hydratedPackage = { ...hydratedPackage, creditorDigest: stored.creditorDigest };
    } else if (!hasCreditorDigestData(hydratedPackage.creditorDigest) && hasCreditorDigestData(stored?.report?.meta?.creditorDigest)) {
      hydratedPackage = { ...hydratedPackage, creditorDigest: stored.report.meta.creditorDigest };
    }
    if (!Array.isArray(evidencePackage.factLedger) && typeof store.listRunFacts === 'function') {
      try {
        const listed = store.listRunFacts({ runId: run.id, limit: 5000, offset: 0 });
        if (Array.isArray(listed?.facts) && listed.facts.length > 0) {
          hydratedPackage = { ...hydratedPackage, factLedger: listed.facts };
        }
      } catch {
        // Non-fatal: continue with stored evidencePackage
      }
    }
    if (!hasCreditorDigestData(hydratedPackage.creditorDigest)) {
      try {
        const rebuiltDigest = hydrateCreditorDigestFromStore({
          store,
          runId: run.id,
          evidencePackage: hydratedPackage,
        });
        if (hasCreditorDigestData(rebuiltDigest)) {
          hydratedPackage = { ...hydratedPackage, creditorDigest: rebuiltDigest };
        }
      } catch {
        // Non-fatal: continue without rebuilt creditorDigest
      }
    }

    try {
      const creditLatch = createCreditExhaustedLatch({ runId: run.id, sqliteStore: store });
      const usageTracker = createUsageTracker();
      const report = await regenerate(hydratedPackage, {
        runId: run.id,
        analysisStore: store,
        creditLatch,
        tracker: usageTracker,
      });
      const narrative = compose(report);
      const nextCreditorDigest = hasCreditorDigestData(report?.meta?.creditorDigest)
        ? mapCreditorDigest(report.meta.creditorDigest)
        : (hasCreditorDigestData(stored?.creditorDigest)
            ? stored.creditorDigest
            : (hasCreditorDigestData(hydratedPackage.creditorDigest)
                ? mapCreditorDigest(hydratedPackage.creditorDigest)
                : (stored?.creditorDigest || report?.meta?.creditorDigest || null)));
      const prevScorecard = run?.scorecard && typeof run.scorecard === 'object' ? run.scorecard : {};
      const nextScorecard = {
        ...prevScorecard,
        verificationStatus: report?.meta?.verification?.status
          || report?.verification?.status
          || prevScorecard.verificationStatus
          || 'complete',
        stageTimings: {
          ...(prevScorecard.stageTimings || {}),
          ...(report?.meta?.stageTimings || {}),
          ...(report?.meta?.verification?.durationMs != null
            ? { verifyMs: report.meta.verification.durationMs }
            : {}),
        },
      };
      const enrichedUsage = buildEnrichedTokenUsage({
        usageTracker,
        sqliteStore: store,
        runId: run.id,
      });
      const prevUsage = run?.token_usage && typeof run.token_usage === 'object' ? run.token_usage : {};
      const stageTotals = Object.values(enrichedUsage.byStage || {}).reduce(
        (acc, stage) => ({
          inputTokens: acc.inputTokens + (Number(stage?.inputTokens) || 0),
          outputTokens: acc.outputTokens + (Number(stage?.outputTokens) || 0),
          calls: acc.calls + (Number(stage?.calls) || 0),
        }),
        { inputTokens: 0, outputTokens: 0, calls: 0 },
      );
      const hasStageTraces = stageTotals.calls > 0;
      const nextInputTokens = hasStageTraces
        ? Math.max(enrichedUsage.inputTokens, stageTotals.inputTokens, Number(prevUsage.inputTokens) || 0)
        : (enrichedUsage.inputTokens || Number(prevUsage.inputTokens) || 0);
      const nextOutputTokens = hasStageTraces
        ? Math.max(enrichedUsage.outputTokens, stageTotals.outputTokens, Number(prevUsage.outputTokens) || 0)
        : (enrichedUsage.outputTokens || Number(prevUsage.outputTokens) || 0);
      const nextTokenUsage = {
        ...enrichedUsage,
        inputTokens: nextInputTokens,
        outputTokens: nextOutputTokens,
        totalTokens: nextInputTokens + nextOutputTokens,
        calls: hasStageTraces
          ? Math.max(enrichedUsage.calls, stageTotals.calls, Number(prevUsage.calls) || 0)
          : (enrichedUsage.calls || Number(prevUsage.calls) || 0),
        cacheHitDocs: prevUsage.cacheHitDocs ?? enrichedUsage.cacheHitDocs ?? 0,
        adminFastPathDocs: prevUsage.adminFastPathDocs ?? enrichedUsage.adminFastPathDocs ?? 0,
        modelsUsed: enrichedUsage.modelsUsed?.length
          ? enrichedUsage.modelsUsed
          : (Array.isArray(prevUsage.modelsUsed) ? prevUsage.modelsUsed : []),
      };
      const updated = await store.updateAnalysisRunReport({
        analysisId: run.id,
        resultText: narrative,
        resultJson: {
          report,
          comparativeAnalysis: narrative,
          reportError: null,
          ...(nextCreditorDigest !== null ? { creditorDigest: nextCreditorDigest } : {}),
        },
        scorecard: nextScorecard,
        tokenUsage: nextTokenUsage,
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
