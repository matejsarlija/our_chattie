import { useMemo } from 'react';

const STEP_ORDER = [
  'queued',
  'starting',
  'discovering',
  'grouping',
  'downloading',
  'extracting',
  'chunking',
  'retrieving',
  'reasoning',
  'verifying',
  'complete',
];

const STAGE_LABELS = {
  queued: 'Zaprimljeno',
  starting: 'Pokretanje',
  discovering: 'Pronalaženje',
  grouping: 'Grupiranje',
  downloading: 'Preuzimanje',
  preflight: 'Priprema dokumenata',
  ocr: 'OCR transkripcija',
  extracting: 'Obrada dokumenata',
  chunking: 'Segmentiranje',
  retrieving: 'Dohvat dokaza',
  reasoning: 'AI analiza',
  verifying: 'Provjera',
  complete: 'Završeno',
  error: 'Greška',
};

const EXTRA_CANONICAL_STAGES = new Set(['preflight', 'ocr']);

const LEGACY_TO_CANONICAL = {
  fetching: 'downloading',
  downloading: 'downloading',
  scraping: 'discovering',
  processing_setup: 'grouping',
  processing_case: 'grouping',
  enriching: 'grouping',
  unzipping: 'extracting',
  analyzing: 'reasoning',
  comparing: 'reasoning',
  visualizing: 'reasoning',
};

const normalizeEventType = (event) => {
  const eventType = String(event?.event_type || '').toLowerCase();
  if (STEP_ORDER.includes(eventType) || EXTRA_CANONICAL_STAGES.has(eventType) || eventType === 'error') {
    return eventType;
  }
  if (LEGACY_TO_CANONICAL[eventType]) return LEGACY_TO_CANONICAL[eventType];

  const message = String(event?.message || '').toLowerCase();
  if (message.includes('preuzim')) return 'downloading';
  if (message.includes('grup')) return 'grouping';
  if (message.includes('dokaz') || message.includes('retriev')) return 'retrieving';
  if (message.includes('provjer') || message.includes('verif')) return 'verifying';
  if (message.includes('analiz') || message.includes('uspored')) return 'reasoning';
  if (message.includes('završ')) return 'complete';
  if (message.includes('greš') || message.includes('error')) return 'error';

  return 'starting';
};

export function useAnalysisEvents(events) {
  return useMemo(() => {
    const all = events || [];
    // Transient high-frequency events (per-file progress, heartbeats) power
    // the live activity console; they must not flood the stage timeline or
    // advance the stepper.
    const activity = all
      .filter((event) => ['file', 'heartbeat'].includes(event?.metadata?.kind))
      .map((event) => ({
        id: event.id,
        kind: event.metadata.kind,
        fileName: event.metadata.fileName || null,
        caseNumber: event.metadata.caseNumber || null,
        entryTitle: event.metadata.entryTitle || null,
        status: event.metadata.status || null,
        done: event.metadata.done ?? null,
        failed: event.metadata.failed ?? null,
        total: event.metadata.total ?? null,
        currentFile: event.metadata.currentFile || null,
        error: event.metadata.error || null,
        // Backend-classified, user-friendly failure reason (Croatian). The
        // UI prefers it over the raw technical error message.
        reason: event.metadata.reason || null,
        durationMs: event.metadata.durationMs ?? null,
        retried: Boolean(event.metadata.retried),
        message: event.message || '',
        createdAt: event.created_at,
      }));

    const timelineEvents = all.filter((event) => !['file', 'heartbeat', 'stage-counter'].includes(event?.metadata?.kind));

    const counterEvents = all.filter((event) => event?.metadata?.kind === 'stage-counter');
    const newestCounter = counterEvents.length > 0 ? counterEvents[counterEvents.length - 1].metadata : null;
    let headerCounter = null;
    if (newestCounter) {
      const activeStage = newestCounter.stage;
      const isFiniteNum = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
      let maxDone = isFiniteNum(newestCounter.done) ? Number(newestCounter.done) : 0;
      let maxFailed = isFiniteNum(newestCounter.failed) ? Number(newestCounter.failed) : 0;
      let knownTotal = isFiniteNum(newestCounter.total) ? Number(newestCounter.total) : null;
      let unit = newestCounter.unit;

      for (let i = counterEvents.length - 2; i >= 0; i -= 1) {
        const meta = counterEvents[i]?.metadata;
        if (!meta || meta.stage !== activeStage) break;
        if (meta.unit && unit && meta.unit !== unit) continue;
        if (knownTotal === null && isFiniteNum(meta.total)) {
          knownTotal = Number(meta.total);
        }
        if (isFiniteNum(meta.done) && Number(meta.done) > maxDone) {
          maxDone = Number(meta.done);
        }
        if (isFiniteNum(meta.failed) && Number(meta.failed) > maxFailed) {
          maxFailed = Number(meta.failed);
        }
        if (!unit && meta.unit) unit = meta.unit;
      }

      headerCounter = {
        done: maxDone,
        failed: maxFailed,
        total: knownTotal,
        unit,
        stage: activeStage,
      };
    }

    const normalized = timelineEvents.map((event) => {
      const stage = normalizeEventType(event);
      return {
        id: event.id,
        stage,
        stageLabel: STAGE_LABELS[stage] || stage,
        message: event.message || 'Sustav je obradio događaj.',
        createdAt: event.created_at,
        progress: event.metadata?.progress,
      };
    });

    const reachedStages = new Set(normalized.map((event) => event.stage));
    const current = normalized[normalized.length - 1]?.stage || 'queued';

    const verifyingReached = reachedStages.has('verifying') || STEP_ORDER.indexOf(current) > STEP_ORDER.indexOf('verifying');
    const stages = STEP_ORDER.map((key) => {
      const currentIndex = STEP_ORDER.indexOf(current);
      const stageIndex = STEP_ORDER.indexOf(key);
      let completed = reachedStages.has(key) || stageIndex < currentIndex;
      if (key === 'complete' && (!verifyingReached || current !== 'complete')) {
        completed = false;
      }
      const active = key === current;

      return {
        key,
        label: STAGE_LABELS[key] || key,
        completed,
        active,
      };
    });

    let lanes = null;
    let lastOcrDocs = null;
    const isNum = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
    for (let i = 0; i < all.length; i += 1) {
      const candidate = all[i]?.metadata?.lanes;
      if (!candidate || typeof candidate !== 'object') continue;
      let ocrLane = candidate.ocr || null;
      if (ocrLane && typeof ocrLane === 'object') {
        const hasDocs = isNum(ocrLane.docsDone);
        const hasDocTotal = isNum(ocrLane.docsTotal);
        if (hasDocs || (ocrLane.unit !== 'stranica' && isNum(ocrLane.done))) {
          const nextDocsDone = hasDocs ? Number(ocrLane.docsDone) : Number(ocrLane.done);
          const nextDocsTotal = hasDocTotal
            ? Number(ocrLane.docsTotal)
            : (ocrLane.unit !== 'stranica' && isNum(ocrLane.total)
              ? Number(ocrLane.total)
              : (lastOcrDocs?.docsTotal ?? null));
          const monotonicDocsDone = (
            lastOcrDocs
            && nextDocsTotal !== null
            && lastOcrDocs.docsTotal === nextDocsTotal
          ) ? Math.max(lastOcrDocs.docsDone, nextDocsDone) : nextDocsDone;
          lastOcrDocs = { docsDone: monotonicDocsDone, docsTotal: nextDocsTotal };
          if (hasDocs && monotonicDocsDone !== Number(ocrLane.docsDone)) {
            ocrLane = { ...ocrLane, docsDone: monotonicDocsDone };
          }
        } else if (ocrLane.unit === 'stranica' && lastOcrDocs) {
          ocrLane = {
            ...ocrLane,
            docsDone: lastOcrDocs.docsDone,
            ...(lastOcrDocs.docsTotal !== null ? { docsTotal: lastOcrDocs.docsTotal } : {}),
          };
        }
      }
      lanes = {
        download: candidate.download || null,
        preflight: candidate.preflight || null,
        ocr: ocrLane,
        extract: candidate.extract || null,
      };
    }

    return {
      timeline: normalized,
      stages,
      activity,
      current,
      isErrored: normalized.some((event) => event.stage === 'error'),
      headerCounter,
      counterKnown: Boolean(headerCounter) && Number.isFinite(headerCounter.total),
      lanes,
    };
  }, [events]);
}
