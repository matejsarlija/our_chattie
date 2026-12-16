import { useEffect, useMemo, useState } from 'react';
import Button from '../ui/Button';

const formatClock = (iso) => {
  if (!iso) return '';
  return new Intl.DateTimeFormat('hr-HR', { timeStyle: 'medium' }).format(new Date(iso));
};

const formatDuration = (durationMs) => {
  if (!Number.isFinite(durationMs) || durationMs == null) return null;
  if (durationMs < 1000) return `${durationMs} ms`;
  return `${(durationMs / 1000).toFixed(1).replace('.', ',')} s`;
};

const COLLAPSED_LINE_COUNT = 8;
const STALL_WARNING_MS = 90_000;

function formatFileContext({ caseNumber, entryTitle, fileName }) {
  const parts = [];
  if (caseNumber) parts.push(caseNumber);
  if (entryTitle && entryTitle !== fileName) parts.push(entryTitle);
  return parts.join(' · ');
}

function ActivityLine({ item, isLatest = false, isRunning = false }) {
  const time = formatClock(item.createdAt);
  const duration = formatDuration(item.durationMs);

  if (item.kind === 'heartbeat') {
    const counts = [item.done, item.total].every((v) => v != null) ? `${item.done}/${item.total}` : null;
    const activeNow = isRunning && isLatest;
    const currentLabel = [item.caseNumber, item.entryTitle && item.entryTitle !== item.currentFile ? item.entryTitle : null, item.currentFile]
      .filter(Boolean)
      .join(' · ');
    return (
      <div className="flex items-start gap-2 text-xs text-ink-muted">
        <span
          aria-hidden
          className={`select-none ${activeNow ? 'glyph-spin text-info' : 'text-ink-muted'}`}
        >
          {activeNow ? '◐' : '·'}
        </span>
        <span className="font-mono">
          [{time}] još aktivan{counts ? ` — ${counts} analizirano` : ''}
          {currentLabel ? (
            <>
              {' '}
              (trenutno: <span className="font-medium text-ink">{currentLabel}</span>)
            </>
          ) : null}
        </span>
      </div>
    );
  }

  const ok = item.status === 'ok';
  const primaryName = item.fileName || item.message;
  const contextLabel = formatFileContext({
    caseNumber: item.caseNumber,
    entryTitle: item.entryTitle,
    fileName: primaryName,
  });
  return (
    <div className="flex items-start gap-2 text-xs">
      <span aria-hidden className={`select-none font-mono ${ok ? 'text-success' : 'text-danger'}`}>{ok ? '✓' : '✗'}</span>
      <span className="min-w-0 font-mono text-ink-muted">
        [{time}]{' '}
        {item.retried && <span title="ponovljeni pokušaj" className="text-warning">↻ </span>}
        {contextLabel ? <span>{contextLabel} · </span> : null}
        <span className="text-ink">{primaryName}</span>
        {duration && <span> · {duration}</span>}
        {!ok && (item.reason || item.error) && (
          <span className="text-danger"> — {item.reason || item.error}</span>
        )}
      </span>
    </div>
  );
}

export default function AnalysisActivityLog({ activity = [], isRunning = false, headerCounter = null, counterKnown = false }) {
  const [expanded, setExpanded] = useState(false);
  const [, setTick] = useState(0);

  const lastActivityAt = activity.length > 0 ? activity[activity.length - 1]?.createdAt : null;

  useEffect(() => {
    if (!isRunning) return undefined;
    const timer = setInterval(() => setTick((value) => value + 1), 5000);
    return () => clearInterval(timer);
  }, [isRunning]);

  const liveness = useMemo(() => {
    if (!isRunning || !lastActivityAt) return null;
    const ageMs = Date.now() - new Date(lastActivityAt).getTime();
    if (!Number.isFinite(ageMs)) return null;
    const ageSeconds = Math.max(0, Math.round(ageMs / 1000));
    return {
      ageSeconds,
      stalled: ageMs > STALL_WARNING_MS,
    };
  }, [isRunning, lastActivityAt, activity.length]);

  if (!activity.length) return null;

  const latestCounts = [...activity].reverse().find((item) => item.total != null) || {};
  const latestWithCurrentFileIdx = (() => {
    for (let i = activity.length - 1; i >= 0; i -= 1) {
      if (activity[i]?.currentFile) return i;
    }
    return -1;
  })();
  const latestWithCurrentFile = latestWithCurrentFileIdx >= 0 ? activity[latestWithCurrentFileIdx] : null;
  const latestActivity = activity[activity.length - 1];
  const wasCurrentFileFinishedAfterHeartbeat = Boolean(
    latestWithCurrentFile
    && activity.slice(latestWithCurrentFileIdx + 1).some(
      (item) => item.kind === 'file' && item.fileName && latestWithCurrentFile.currentFile.startsWith(item.fileName),
    ),
  );
  const activeFileLabel = isRunning && latestWithCurrentFile && !wasCurrentFileFinishedAfterHeartbeat
    ? [
        latestWithCurrentFile.caseNumber,
        latestWithCurrentFile.entryTitle && latestWithCurrentFile.entryTitle !== latestWithCurrentFile.currentFile
          ? latestWithCurrentFile.entryTitle
          : null,
        latestWithCurrentFile.currentFile,
      ].filter(Boolean).join(' · ')
    : null;
  const visible = expanded ? activity : activity.slice(-COLLAPSED_LINE_COUNT);

  const showCounterHeader = headerCounter !== null && headerCounter !== undefined;
  const counterDone = showCounterHeader && Number.isFinite(Number(headerCounter.done)) ? Number(headerCounter.done) : 0;
  const counterTotal = showCounterHeader ? headerCounter.total : null;
  const counterKnownValue = showCounterHeader && counterKnown && Number.isFinite(counterTotal);
  const counterPercent = counterKnownValue
    ? Math.min(100, Math.max(0, (counterDone / Math.max(1, counterTotal)) * 100))
    : 0;
  const counterLine = showCounterHeader
    ? counterKnownValue
      ? `Obrađeno ${counterDone} od ${counterTotal} ${headerCounter.unit}${headerCounter.failed > 0 ? `, ${headerCounter.failed} neuspjelo` : ''}`
      : 'Prikupljam popis…'
    : null;

  return (
    <section className="card mb-5 p-4" data-testid="analysis-activity-log">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-sm font-semibold text-ink">Aktivnost obrade dokumenata</h3>
        <div className="flex items-center gap-2">
          {latestCounts.total != null && (
            <span className="rounded-full border border-line bg-surface-muted px-2.5 py-1 font-mono text-xs text-ink-muted">
              {latestCounts.done ?? 0}/{latestCounts.total}
            </span>
          )}
          {isRunning && liveness && (
            <span
              className={`rounded-full border px-2.5 py-1 text-xs ${
                liveness.stalled
                  ? 'border-line bg-warning-surface text-warning'
                  : 'border-line bg-success-surface text-success'
              }`}
            >
              {liveness.stalled
                ? `Nema aktivnosti ${liveness.ageSeconds} s — obrada je možda zapela`
                : `Aktivno · prije ${liveness.ageSeconds} s`}
            </span>
          )}
          {activity.length > COLLAPSED_LINE_COUNT && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? 'Prikaži zadnje retke' : `Prikaži cijeli zapis (${activity.length})`}
            </Button>
          )}
        </div>
      </div>
      {showCounterHeader && (
        <div className="mb-3">
          <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-sm font-medium text-ink">{counterLine}</p>
            {activeFileLabel ? (
              <p className="flex min-w-0 items-center gap-1.5 text-xs text-ink-muted" data-testid="active-file-indicator">
                <span className="glyph-spin text-info" aria-hidden="true">◐</span>
                <span className="shrink-0">Trenutno:</span>
                <span className="truncate font-mono font-medium text-ink">{activeFileLabel}</span>
              </p>
            ) : null}
          </div>
          <div
            className="h-2 overflow-hidden rounded-full bg-surface-muted"
            role="progressbar"
            aria-label="Napredak obrade"
            {...(counterKnownValue
              ? { 'aria-valuenow': counterDone, 'aria-valuemin': 0, 'aria-valuemax': counterTotal }
              : {})}
          >
            <div
              className={`h-full rounded-full bg-accent ${counterKnownValue ? 'transition-[width] duration-300 ease-out' : 'activity-indeterminate-bar'}`}
              style={counterKnownValue ? { width: `${counterPercent}%` } : undefined}
            />
          </div>
        </div>
      )}
      <div className="space-y-1">
        {visible.map((item) => (
          <ActivityLine
            key={item.id}
            item={item}
            isLatest={item.id === latestActivity?.id}
            isRunning={isRunning}
          />
        ))}
      </div>
    </section>
  );
}
