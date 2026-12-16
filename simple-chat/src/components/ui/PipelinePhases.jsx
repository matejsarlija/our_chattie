/**
 * Pipeline status as four phases, not eleven equal dots.
 *
 * WHY. `useAnalysisEvents` returns all 11 canonical stages and the old
 * `RunProgressStepper` rendered every one of them in a 1/2/4-column grid with a
 * 10px dot. The audit measured those dots at 1.48:1 (pending) and 2.54:1
 * (done) — both below the 3:1 non-text threshold — so the only thing carrying
 * "this stage finished" was a nearly invisible dot.
 *
 * Collapsing to four phases answers the question the page is actually asked
 * ("where is my case") in one glance, and puts the one stage that carries loss
 * (Dokumenti, 57/63) where it is visible rather than buried among ten ✓.
 *
 * The eleven raw stages stay available inside a disclosure for auditing, and the
 * phase glyph is a glyph — never colour alone, since the §3.4 status palette
 * has a 1.07:1 luminance ratio between success and warning.
 *
 * Counts come from real sources, not from the phase itself:
 *   Prikupljanje → scope.corpus.capturedEntries   (objects discovered)
 *   Dokumenti   → coverage.analyzed / total / failed
 *   Dokazi      → report.meta.retrieval.metrics.matchCount
 */

import { resolveRunStatus } from './StatusBadge';
const PHASES = [
  { key: 'discovery', label: 'Prikupljanje', stages: ['queued', 'starting', 'discovering'] },
  { key: 'documents', label: 'Dokumenti', stages: ['grouping', 'downloading', 'extracting'] },
  { key: 'evidence', label: 'Dokazi', stages: ['chunking', 'retrieving'] },
  { key: 'conclusion', label: 'Zaključak', stages: ['reasoning', 'verifying', 'complete'] },
];

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

function PhaseIcon({ phaseKey }) {
  const common = {
    viewBox: '0 0 20 20',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.65,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    className: 'h-4 w-4',
    'aria-hidden': 'true',
  };
  if (phaseKey === 'discovery') {
    return (
      <svg {...common}>
        <circle cx="9" cy="9" r="5" />
        <path d="m16 16-3.4-3.4" />
      </svg>
    );
  }
  if (phaseKey === 'documents') {
    return (
      <svg {...common}>
        <path d="M6 3.5h5.5L15 7v9.5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-12a1 1 0 0 1 1-1Z" />
        <path d="M11.5 3.5V7H15" />
        <path d="M8 10.5h4M8 13.5h4" />
      </svg>
    );
  }
  if (phaseKey === 'evidence') {
    return (
      <svg {...common}>
        <path d="M4.5 6.5 10 3.5l5.5 3L10 9.5 4.5 6.5Z" />
        <path d="M4.5 10.2 10 13.2l5.5-3" />
        <path d="M4.5 13.8 10 16.8l5.5-3" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <circle cx="10" cy="10" r="6.5" />
      <path d="m7.2 10.2 1.9 1.9 3.7-3.9" />
    </svg>
  );
}

/**
 * @param {object}   props
 * @param {Array}    props.stages      from useAnalysisEvents: [{key,label,completed,active}]
 * @param {boolean}  props.isErrored
 * @param {object?}  props.coverage    analysis coverage object
 * @param {object?}  props.scope       scope contract (corpus.capturedEntries)
 * @param {object?}  props.retrieval   report.meta.retrieval
 */
export default function PipelinePhases({ stages, isErrored = false, runStatus, coverage, scope, retrieval }) {
  const list = Array.isArray(stages) ? stages : [];
  const byKey = new Map(list.map((stage) => [stage?.key, stage]));

  const captured = isNum(scope?.corpus?.capturedEntries) ? scope.corpus.capturedEntries : null;
  const analyzed = isNum(coverage?.analyzed) ? coverage.analyzed : null;
  const total = isNum(coverage?.total) ? coverage.total : null;
  const failed = isNum(coverage?.failed) ? coverage.failed : null;
  const skippedNoise = isNum(coverage?.skippedNoise) && coverage.skippedNoise > 0 ? coverage.skippedNoise : null;
  const matches = isNum(retrieval?.metrics?.matchCount) ? retrieval.metrics.matchCount : null;

  const terminalStatus = String(runStatus || '').toLowerCase();
  const statusInfo = runStatus ? resolveRunStatus(terminalStatus) : null;
  const isTerminalFailure = isErrored || ['error', 'failed', 'cancelled', 'canceled', 'interrupted', 'aborted'].includes(terminalStatus);
  const isTerminalSuccess = ['done', 'completed', 'complete', 'success', 'partial'].includes(terminalStatus);
  const isRunTerminal = isTerminalSuccess || isTerminalFailure;

  /** A phase is done when every one of its stages is completed (or the run finished cleanly). */
  const phaseState = (phase) => {
    const members = phase.stages.map((key) => byKey.get(key)).filter(Boolean);
    if (!members.length) return 'pending';
    if (isRunTerminal) {
      if (['done', 'completed', 'complete', 'success'].includes(terminalStatus)) return 'done';
      if (members.every((member) => member.completed || member.active)) return 'done';
      return 'pending';
    }
    if (members.some((member) => member.active)) return 'active';
    if (phase.key === 'conclusion') return 'pending';
    if (members.every((member) => member.completed)) return 'done';
    return 'pending';
  };

  /** The one figure worth showing for this phase, or null. */
  const phaseDetail = (key) => {
    if (key === 'discovery' && captured !== null) return `${captured.toLocaleString('hr-HR')} objava pronađeno`;
    if (key === 'documents') {
      if (analyzed === null && total === null) return null;
      const parts = [`${analyzed ?? '—'} / ${total ?? '—'}`];
      if (skippedNoise) parts.push(`${skippedNoise} preskočeno`);
      if (failed) parts.push(`${failed} neuspjelo`);
      return parts.join(' · ');
    }
    if (key === 'evidence' && matches !== null) {
      return `${matches.toLocaleString('hr-HR')} podudaranja`;
    }
    return null;
  };

  const stageNames = (phase) =>
    phase.stages.map((key) => byKey.get(key)?.label).filter(Boolean).join(' · ');

  const heading = statusInfo
    ? statusInfo.label
    : isTerminalFailure
      ? 'Prekinuto'
      : isTerminalSuccess || !list.some((stage) => stage?.active)
        ? 'Završeno'
        : 'U tijeku';
  const statusToneClass = {
    success: 'text-success',
    info: 'text-info',
    warning: 'text-warning',
    danger: 'text-danger',
    neutral: 'text-ink-muted',
    unknown: 'text-ink-muted',
  }[statusInfo?.tone] || 'text-ink';
  return (
    <section className="card p-4" aria-labelledby="pipeline-heading">
      <div className="flex items-center justify-between gap-2 border-b border-line pb-2.5">
        <p className="eyebrow">Faze obrade</p>
        <h3 id="pipeline-heading" className="text-sm font-semibold">
          {statusInfo ? (
            <span className={`inline-flex items-center gap-1.5 ${statusToneClass}`}>
              <span className={!isRunTerminal && statusInfo.animate ? 'glyph-spin' : undefined} aria-hidden="true">
                {statusInfo.glyph}
              </span>
              {heading}
            </span>
          ) : heading}
        </h3>
      </div>

      <ol className="mt-3 space-y-3">
        {PHASES.map((phase, idx) => {
          const state = phaseState(phase);
          const detail = phaseDetail(phase.key);
          const names = stageNames(phase);
          // "Dokumenti" is the phase that can carry real loss; mark it.
          const lossy = phase.key === 'documents' && failed !== null && failed > 0;
          const isLast = idx === PHASES.length - 1;

          return (
            <li key={phase.key} className="relative flex items-start gap-3">
              {!isLast ? (
                <span
                  aria-hidden="true"
                  className="absolute left-3.5 top-7 bottom-[-0.75rem] w-px bg-line"
                />
              ) : null}
              <span
                aria-hidden="true"
                className={`relative z-10 flex h-7 w-7 shrink-0 items-center justify-center rounded-md border ${
                  lossy && state !== 'active'
                    ? 'border-line bg-warning-surface text-warning'
                    : state === 'active'
                      ? 'border-line bg-info-surface text-info'
                      : state === 'done'
                        ? 'border-line bg-success-surface text-success'
                        : 'border-line bg-surface-muted text-ink-muted'
                }`}
              >
                <PhaseIcon phaseKey={phase.key} />
              </span>
              <div className="min-w-0 flex-1 pt-0.5">
                <div className="flex items-baseline justify-between gap-2">
                  <span className={`inline-flex items-center gap-1.5 text-sm font-medium ${state === 'pending' ? 'text-ink-muted' : 'text-ink'}`}>
                    <span>{phase.label}</span>
                    {state === 'done' ? (
                      <span aria-hidden="true" className={`text-xs ${lossy ? 'text-warning' : 'text-success'}`}>✓</span>
                    ) : state === 'active' ? (
                      <span className="text-xs font-normal text-info">· u tijeku</span>
                    ) : null}
                  </span>
                  {detail ? (
                    <span className={`shrink-0 font-mono text-xs tabular-nums ${lossy ? 'text-warning' : 'text-ink-muted'}`}>
                      {detail}
                    </span>
                  ) : null}
                </div>
                {names ? <div className="mt-0.5 text-xs text-ink-muted">{names}</div> : null}
              </div>
            </li>
          );
        })}
      </ol>

      {list.length > 0 ? (
        <details className="group mt-3.5 border-t border-line pt-2.5">
          <summary className="flex cursor-pointer list-none items-center justify-between text-xs font-medium text-ink-muted hover:text-ink">
            <span>Svih {list.length} faza</span>
            <span aria-hidden="true" className="transition-transform group-open:rotate-90">▸</span>
          </summary>
          <ol className="mt-2 space-y-1 font-mono text-xs text-ink-muted">
            {list.map((stage, index) => (
              <li key={stage?.key || index} className="flex items-center justify-between gap-2">
                <span>
                  {String(index + 1).padStart(2, '0')} {stage?.key} · {stage?.label}
                </span>
                <span aria-hidden="true">
                  {(stage?.key === 'complete' ? isTerminalSuccess : (stage?.completed || (isTerminalSuccess && stage?.active)))
                    ? '✓'
                    : stage?.active && !isRunTerminal
                      ? '◐'
                      : '·'}
                </span>
              </li>
            ))}
          </ol>
        </details>
      ) : null}
    </section>
  );
}

export { PHASES };