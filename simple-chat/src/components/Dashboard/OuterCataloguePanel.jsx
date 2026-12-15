import Card from '../ui/Card';
import Badge from '../ui/Badge';
import Input from '../ui/Input';
import Button from '../ui/Button';
import { useRunCatalog } from '../../hooks/useRunCatalog';
import { useRunRevisions } from '../../hooks/useRunRevisions';

const DOC_LANE_LABELS = {
  creditor_schedule: 'Tablica / dioba',
  court_ruling: 'Sudska odluka',
  admin_notice: 'Poziv / dopis',
  noise_attachment: 'Prilog (šum)',
  contract_or_substantive_filing: 'Podnesak / ugovor',
};

const EDGE_TYPE_LABELS = {
  supersedes: 'Zamjenjuje',
  amends: 'Ispravlja',
  appeals: 'Žalba',
  overturns: 'Ukida / preinačuje',
  upholds: 'Potvrđuje',
};

const APPELLATE_EDGE_TYPES = new Set(['appeals', 'overturns', 'upholds']);

function formatRevisionDeltaBadge(diffObj) {
  const delta = diffObj?.delta || diffObj?.changes || null;
  if (delta && delta.rateBefore !== undefined && delta.rateAfter !== undefined) {
    const before = String(delta.rateBefore).replace('.', ',');
    const after = String(delta.rateAfter).replace('.', ',');
    return `${before}% → ${after}%`;
  }
  if (typeof diffObj?.summary === 'string' && diffObj.summary.trim()) {
    return diffObj.summary.trim();
  }
  if (Array.isArray(diffObj?.changes) && diffObj.changes.length > 0) {
    return `${diffObj.changes.length} promjena u stavkama`;
  }
  return 'Revizijska izmjena';
}

function formatTrackKeyPart(part) {
  if (!part) return null;
  if (part === 'ispitane_trazbine') return 'Ispitane tražbine';
  if (part === 'zavrsna') return 'Završna dioba / račun';
  if (part === 'naknadna') return 'Naknadna dioba';
  const partialMatch = part.match(/^djelomicna_(\d+)$/);
  if (partialMatch) return `${partialMatch[1]}. djelomična dioba`;
  if (part === 'I_visi_red') return 'I. viši red';
  if (part === 'II_visi_red') return 'II. viši red';
  if (part === 'multi_red') return 'I. i II. viši red';
  if (part === 'nizi_red') return 'Niži red';
  if (part.startsWith('posebno_ispitno_rociste:')) {
    return `Posebno ispitno ročište ${part.slice('posebno_ispitno_rociste:'.length)}`;
  }
  if (part.startsWith('ispitno_rociste:')) {
    return `Ispitno ročište ${part.slice('ispitno_rociste:'.length)}`;
  }
  if (part.startsWith('odluka:')) {
    return `Odluka ${part.slice('odluka:'.length)}`;
  }
  if (part.startsWith('razlucno_namirenje:')) {
    const rest = part.slice('razlucno_namirenje:'.length).replace(/_/g, ' ').trim();
    return rest ? `Razlučno namirenje (${rest})` : 'Razlučno namirenje';
  }
  return null;
}

function formatTrackKeyLabel(trackKey) {
  if (!trackKey || typeof trackKey !== 'string') return '';
  const trimmed = trackKey.trim();
  if (!trimmed) return '';

  if (trimmed.includes('|')) {
    const [distribution, rank, hearing, subject, ...rest] = trimmed.split('|');
    const parts = [];
    if (distribution && distribution !== 'snapshot') {
      parts.push(formatTrackKeyPart(distribution) || distribution);
    }
    if (rank && rank !== 'unclassified') {
      parts.push(formatTrackKeyPart(rank) || rank);
    }
    if (hearing && hearing !== 'none') {
      parts.push(formatTrackKeyPart(hearing) || hearing);
    }
    if (subject && subject !== 'all') {
      parts.push(formatTrackKeyPart(subject) || subject);
    }
    for (const extra of rest) {
      if (extra && extra !== 'none' && extra !== 'all' && extra !== 'unclassified') {
        parts.push(formatTrackKeyPart(extra) || extra);
      }
    }
    if (parts.length > 0) return parts.join(' · ');
    if (distribution === 'snapshot') return 'Opći trag';
    return trimmed;
  }

  if (trimmed.startsWith('track:')) {
    const segments = trimmed.split(':').slice(1).filter(Boolean);
    const mapped = [];
    for (const seg of segments) {
      if (seg === 'dioba') {
        mapped.push('Dioba');
      } else if (seg === 'zavrsna') {
        mapped.push('Završna dioba');
      } else {
        const formatted = formatTrackKeyPart(seg);
        mapped.push(formatted || seg);
      }
    }
    if (mapped.length > 0) return mapped.join(' · ');
  }

  return trimmed;
}

export default function OuterCataloguePanel({ runId, onOpenEvidence }) {
  const catalog = useRunCatalog(runId, { limit: 25, enabled: Boolean(runId) });
  const revisions = useRunRevisions(runId, { limit: 20, enabled: Boolean(runId) });

  const hasActiveCatalogFilters = Boolean(
    catalog.filters.search
    || catalog.filters.docLane
    || catalog.filters.isActiveHead !== undefined,
  );
  const showCatalogControls = catalog.total > 0 || hasActiveCatalogFilters;

  const appellateEdges = (Array.isArray(revisions.edges) ? revisions.edges : [])
    .filter((edge) => APPELLATE_EDGE_TYPES.has(edge?.edgeType));
  const revisionDocMeta = new Map();
  const addDocMeta = (docId, meta) => {
    if (!docId) return;
    const prev = revisionDocMeta.get(docId) || {};
    revisionDocMeta.set(docId, {
      fileName: prev.fileName || meta?.fileName || null,
      filingReference: prev.filingReference || meta?.filingReference || null,
    });
  };
  for (const item of Array.isArray(revisions.revisionDiffs) ? revisions.revisionDiffs : []) {
    if (!item) continue;
    addDocMeta(item.docId, {
      fileName: item.diff?.fileName || null,
      filingReference: item.diff?.filingReference || null,
    });
    addDocMeta(item.baseDocId, {
      fileName: item.diff?.baseFileName || null,
      filingReference: item.diff?.baseFilingReference || null,
    });
  }
  for (const doc of Array.isArray(catalog.documents) ? catalog.documents : []) {
    if (!doc) continue;
    addDocMeta(doc.docId, {
      fileName: doc.fileName || doc.snapshot?.fileName || null,
      filingReference: doc.filingReference || null,
    });
  }

  return (
    <div className="space-y-4">
      <Card className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="eyebrow">Revizije spisa</p>
            <h2 className="sec-title mt-0.5">Lanci revizija i izmjene</h2>
            <p className="mt-0.5 text-sm text-ink-muted">
              Bi-temporalni slijed podnesaka, ispravaka i žalbi ({revisions.total} izmjena)
            </p>
          </div>
          {revisions.trackKey ? (
            <Button variant="secondary" size="sm" onClick={() => revisions.setTrackKey('')}>
              Svi tragovi
            </Button>
          ) : null}
        </div>

        {revisions.loading ? (
          <p className="mt-3 text-sm text-ink-muted" data-testid="revisions-loading">
            Učitavam lance revizija…
          </p>
        ) : revisions.error ? (
          <p className="mt-3 text-sm text-danger" role="alert" data-testid="revisions-error">
            {revisions.error}
          </p>
        ) : revisions.revisionDiffs.length === 0 && appellateEdges.length === 0 ? (
          <p className="mt-3 text-sm text-ink-muted" data-testid="revisions-empty">
            Nema zabilježenih revizijskih razlika u ovom predmetu.
          </p>
        ) : (
          <div className="mt-4 space-y-3" data-testid="revisions-list">
            {revisions.revisionDiffs.map((item) => {
              const deltaText = formatRevisionDeltaBadge(item.diff);
              const matchingEdge = revisions.edges.find(
                (e) => e.fromDocId === item.docId && e.toDocId === item.baseDocId,
              );
              const edgeLabel = matchingEdge ? (EDGE_TYPE_LABELS[matchingEdge.edgeType] || matchingEdge.edgeType) : 'Izmjena';
              const baseFileName = item.diff?.baseFileName || null;
              const baseFilingRef = item.diff?.baseFilingReference || null;
              const newFileName = item.diff?.fileName || null;
              const newFilingRef = item.diff?.filingReference || null;
              const baseLabel = baseFileName
                || baseFilingRef
                || String(item.baseDocId || '').slice(0, 12);
              const newLabel = newFileName
                || newFilingRef
                || String(item.docId || '').slice(0, 12);
              const baseIsHash = !baseFileName && !baseFilingRef;
              const newIsHash = !newFileName && !newFilingRef;
              const showBaseRefInline = Boolean(baseFileName && baseFilingRef && baseFileName !== baseFilingRef);
              const showNewRefInline = Boolean(newFileName && newFilingRef && newFileName !== newFilingRef);
              const trackLabel = formatTrackKeyLabel(item.trackKey);
              return (
                <article
                  key={item.id}
                  className="rounded-lg border border-line bg-surface p-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <Badge>{edgeLabel}</Badge>
                      <span className="pill pill-warn whitespace-normal text-left">
                        <span aria-hidden="true">Δ</span>
                        <span>{deltaText}</span>
                      </span>
                    </div>
                    <span className="min-w-0 max-w-full truncate text-xs text-ink-muted" title={item.trackKey}>
                      {trackLabel}
                    </span>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted">
                    <span className="min-w-0 break-words">
                      Osnova:{' '}
                      {baseIsHash
                        ? <code className="font-mono text-ink">{baseLabel}</code>
                        : <span className="font-medium text-ink">{baseLabel}</span>}
                      {showBaseRefInline ? (
                        <> (<span className="font-mono">{baseFilingRef}</span>)</>
                      ) : null}
                      {' → Nova: '}
                      {newIsHash
                        ? <code className="font-mono text-ink">{newLabel}</code>
                        : <span className="font-medium text-ink">{newLabel}</span>}
                      {showNewRefInline ? (
                        <> (<span className="font-mono">{newFilingRef}</span>)</>
                      ) : null}
                    </span>
                    {onOpenEvidence ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        className="shrink-0"
                        onClick={() => onOpenEvidence({
                          docId: item.docId,
                          fileName: item.diff?.fileName || undefined,
                          quote: item.diff?.changes?.[0]?.after?.quote || undefined,
                          sourceId: item.docId,
                          text: deltaText,
                        })}
                      >
                        Otvori dokaz
                      </Button>
                    ) : null}
                  </div>
                </article>
              );
            })}
            {appellateEdges.map((edge) => {
              const edgeLabel = EDGE_TYPE_LABELS[edge.edgeType] || edge.edgeType;
              const reference = edge.details?.reference || null;
              const fromMeta = revisionDocMeta.get(edge.fromDocId) || {};
              const toMeta = revisionDocMeta.get(edge.toDocId) || {};
              const fromLabel = fromMeta.fileName
                || fromMeta.filingReference
                || String(edge.fromDocId || '').slice(0, 12);
              const toLabel = toMeta.fileName
                || toMeta.filingReference
                || String(edge.toDocId || '').slice(0, 12);
              const fromRef = fromMeta.fileName && fromMeta.filingReference
                && fromMeta.filingReference !== fromMeta.fileName
                ? fromMeta.filingReference
                : null;
              const toRef = toMeta.fileName && toMeta.filingReference
                && toMeta.filingReference !== toMeta.fileName
                ? toMeta.filingReference
                : null;
              return (
                <article
                  key={`appellate-${edge.id || `${edge.fromDocId}-${edge.toDocId}-${edge.edgeType}`}`}
                  className="rounded-lg border border-line bg-surface p-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <Badge>{edgeLabel}</Badge>
                      {reference ? (
                        <span className="font-mono text-xs text-ink-muted" title={reference}>
                          {reference}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted">
                    <span className="min-w-0 break-words">
                      <span className="font-medium text-ink">{fromLabel}</span>
                      {fromRef ? (
                        <> (<span className="font-mono">{fromRef}</span>)</>
                      ) : null}
                      {' → '}
                      <span className="font-medium text-ink">{toLabel}</span>
                      {toRef ? (
                        <> (<span className="font-mono">{toRef}</span>)</>
                      ) : null}
                    </span>
                    {onOpenEvidence ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        className="shrink-0"
                        onClick={() => onOpenEvidence({
                          docId: edge.fromDocId,
                          sourceId: edge.fromDocId,
                          text: reference ? `${edgeLabel} (${reference})` : edgeLabel,
                        })}
                      >
                        Otvori dokaz
                      </Button>
                    ) : null}
                  </div>
                </article>
              );
            })}
            {revisions.total > revisions.limit ? (
              <nav aria-label="Navigacija stranica revizija" className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-xs text-ink-muted">
                <span className="tabular-nums">Ukupno {revisions.total} izmjena</span>
                <div className="flex gap-2">
                  <Button variant="secondary" size="sm" onClick={revisions.prevPage} disabled={!revisions.hasPrev}>
                    Prethodna
                  </Button>
                  <Button variant="secondary" size="sm" onClick={revisions.nextPage} disabled={!revisions.hasNext}>
                    Sljedeća
                  </Button>
                </div>
              </nav>
            ) : null}
          </div>
        )}
      </Card>

      <Card className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="eyebrow">Indeks spisa</p>
            <h2 className="sec-title mt-0.5">Katalog dokumenata ({catalog.total})</h2>
            <p className="mt-0.5 text-sm text-ink-muted">
              Kompletan indeks obrađenih i klasificiranih sudskih dokumenata
            </p>
          </div>
          {showCatalogControls ? (
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <div className="min-w-0 flex-1 sm:w-64 sm:flex-initial">
                <Input
                  type="search"
                  aria-label="Pretraži katalog dokumenata"
                  placeholder="Pretraži naziv ili broj spisa…"
                  value={catalog.filters.search}
                  onChange={(e) => catalog.setFilter('search', e.target.value)}
                />
              </div>
              {catalog.filters.search ? (
                <Button variant="ghost" size="sm" onClick={() => catalog.setFilter('search', '')}>
                  Očisti
                </Button>
              ) : null}
              <Button
                variant={catalog.filters.isActiveHead === true ? 'primary' : 'secondary'}
                size="sm"
                aria-pressed={catalog.filters.isActiveHead === true}
                onClick={() => catalog.setFilter('isActiveHead', catalog.filters.isActiveHead === true ? undefined : true)}
              >
                Samo aktivne verzije
              </Button>
            </div>
          ) : null}
        </div>

        {catalog.loading ? (
          <p className="mt-3 text-sm text-ink-muted" data-testid="catalog-loading">
            Učitavam katalog dokumenata…
          </p>
        ) : catalog.error ? (
          <p className="mt-3 text-sm text-danger" role="alert" data-testid="catalog-error">
            {catalog.error}
          </p>
        ) : catalog.documents.length === 0 ? (
          <p className="mt-3 text-sm text-ink-muted" data-testid="catalog-empty">
            {hasActiveCatalogFilters
              ? 'Nema dokumenata u katalogu za odabrane filtere.'
              : 'Katalog dokumenata nije generiran za ovu analizu (starija obrada ili nema klasificiranih spisa).'}
          </p>
        ) : (
          <div className="mt-4 space-y-2" data-testid="catalog-list">
            {catalog.documents.map((doc) => {
              const entryTitle = doc.entryTitle || doc.snapshot?.entryTitle || null;
              const filingReference = doc.filingReference || null;
              const fileName = doc.fileName || null;

              return (
                <div
                  key={doc.docId}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-surface px-3.5 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-ink">
                        {fileName || filingReference || doc.docId}
                      </span>
                      {filingReference && fileName ? (
                        <span className="font-mono text-xs text-ink-muted">
                          {filingReference}
                        </span>
                      ) : null}
                      {doc.docLane ? (
                        <Badge tone="neutral">{DOC_LANE_LABELS[doc.docLane] || doc.docLane}</Badge>
                      ) : null}
                      {doc.isActiveHead ? (
                        <Badge tone="success">
                          <span className="text-success" aria-hidden="true">✓</span>
                          Aktivna verzija
                        </Badge>
                      ) : (
                        <Badge tone="neutral">Povijesna verzija</Badge>
                      )}
                    </div>
                    {entryTitle && entryTitle !== fileName ? (
                      <p className="mt-1 break-words text-xs text-ink">
                        {entryTitle}
                      </p>
                    ) : null}
                    <p className="mt-1 break-words text-xs text-ink-muted">
                      {!fileName || !filingReference ? `${filingReference || '-'} · ` : ''}
                      {doc.date || 'Nedatirano'} · <span title={doc.trackKey}>{formatTrackKeyLabel(doc.trackKey)}</span>
                    </p>
                  </div>
                  {onOpenEvidence ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => onOpenEvidence({
                        chunkId: doc.firstChunkId || undefined,
                        docId: doc.docId,
                        fileName: fileName || undefined,
                        caseNumber: filingReference || undefined,
                        sourceId: doc.docId,
                        text: filingReference || fileName || doc.docId,
                      })}
                    >
                      Izvor
                    </Button>
                  ) : null}
                </div>
              );
            })}
            {catalog.total > catalog.limit ? (
              <nav aria-label="Navigacija stranica kataloga" className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-xs text-ink-muted">
                <span className="tabular-nums">
                  Prikaz {catalog.offset + 1}–{catalog.offset + catalog.documents.length} od {catalog.total}
                </span>
                <div className="flex gap-2">
                  <Button variant="secondary" size="sm" onClick={catalog.prevPage} disabled={!catalog.hasPrev}>
                    Prethodna
                  </Button>
                  <Button variant="secondary" size="sm" onClick={catalog.nextPage} disabled={!catalog.hasNext}>
                    Sljedeća
                  </Button>
                </div>
              </nav>
            ) : null}
          </div>
        )}
      </Card>
    </div>
  );
}
