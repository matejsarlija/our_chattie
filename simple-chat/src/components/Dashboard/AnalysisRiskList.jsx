import { useMemo, useState } from 'react';
import { formatEur } from '../ui/format';

const getText = (item, keys) => {
  if (item == null) return '';
  if (typeof item === 'string') return item;
  for (const key of keys) {
    if (typeof item[key] === 'string' && item[key].trim()) return item[key];
  }
  return '';
};

const getConflictText = (item) => getText(item, ['description', 'text', 'summary', 'reason', 'finding']);
const getOpenQuestionText = (item) => getText(item, ['question', 'text', 'description']);


const KIND_LABELS = {
  arithmetic: 'Aritmetika',
  property: 'Imovina',
  lifecycle: 'Životni ciklus tražbine',
  verification: 'Provjera',
  model: 'Provjera',
};

const SOURCE_LABELS = {
  reconciliation: 'Determinističko usklađivanje',
  verification: 'AI provjera izvještaja',
  model: 'AI nalaz',
};


function sourceLabel(item) {
  return SOURCE_LABELS[item?.source] || 'Izvor nije zabilježen';
}

function sourceIds(item) {
  return Array.isArray(item?.sources)
    ? [...new Set(item.sources.filter((id) => typeof id === 'string' && id))]
    : [];
}

// #20 — a risk item is clickable when it carries a real chunk pointer either
// directly (chunkId/sourceChunkId) or via a hydrated citations[] entry.
// Placeholder ids ("none") never count as provenance.
function provenancePointer(item) {
  const direct = [item?.chunkId, item?.sourceChunkId]
    .find((value) => typeof value === 'string' && value.trim() && !/^(?:none|null|n\/a|unknown|-|undefined)$/i.test(value.trim()));
  if (direct) {
    return {
      chunkId: direct.trim(),
      docId: item?.docId || null,
      fileName: item?.fileName || null,
      pageNumbers: Array.isArray(item?.sourcePages) && item.sourcePages.length > 0 ? item.sourcePages : null,
    };
  }
  if (Array.isArray(item?.citations)) {
    const citation = item.citations.find((c) => c && typeof c === 'object' && (
      (typeof c.chunkId === 'string' && c.chunkId.trim() && !/^(?:none|null|n\/a|unknown|-|undefined)$/i.test(c.chunkId.trim()))
      || (typeof c.sourceChunkId === 'string' && c.sourceChunkId.trim() && !/^(?:none|null|n\/a|unknown|-|undefined)$/i.test(c.sourceChunkId.trim()))
    ));
    if (citation) {
      return {
        chunkId: (citation.chunkId || citation.sourceChunkId).trim(),
        docId: citation.docId || item?.docId || null,
        fileName: citation.fileName || item?.fileName || null,
        pageNumbers: Array.isArray(citation.sourcePages) && citation.sourcePages.length > 0
          ? citation.sourcePages
          : (Array.isArray(citation.pageNumbers) && citation.pageNumbers.length > 0 ? citation.pageNumbers : null),
      };
    }
  }
  return null;
}


function kindLabel(item) {
  if (item && typeof item === 'object' && typeof item.kind === 'string' && KIND_LABELS[item.kind]) {
    return KIND_LABELS[item.kind];
  }
  return 'Opažanje';
}


/** `amounts` pairs appear on arithmetic conflicts; show both sides verbatim. */
function AmountChips({ item }) {
  const amounts = Array.isArray(item?.amounts) ? item.amounts : [];
  if (!amounts.length) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-2 text-xs tabular-nums">
      {amounts.map((entry, index) => (
        <span key={`amount-${index}`} className="rounded border border-line bg-surface px-2 py-1">
          {typeof entry?.value === 'number' && Number.isFinite(entry.value)
            ? (entry.currency === 'EUR'
              ? formatEur(entry.value)
              : `${entry.value.toLocaleString('hr-HR')} ${entry.currency ?? ''}`.trim())
            : '—'}
        </span>
      ))}
    </div>
  );
}

function orderRiskItems(conflicts, openQuestions) {
  return [
    ...(Array.isArray(conflicts) ? conflicts : []).map((item, index) => ({ item, list: 'conflict', index, text: getConflictText(item) })),
    ...(Array.isArray(openQuestions) ? openQuestions : []).map((item, index) => ({ item, list: 'question', index, text: getOpenQuestionText(item) })),
  ];
}

export default function AnalysisRiskList({
  conflicts,
  openQuestions,
  sourceDocuments = [],
  hasStructuredReport = false,
  onOpenEvidence,
}) {
  const [visibleCount, setVisibleCount] = useState(10);
  const ranked = useMemo(() => orderRiskItems(conflicts, openQuestions), [conflicts, openQuestions]);
  const sourceDocumentsById = useMemo(
    () => new Map((Array.isArray(sourceDocuments) ? sourceDocuments : []).map((document) => [document.id, document])),
    [sourceDocuments],
  );
  const visible = ranked.slice(0, visibleCount);
  const remaining = ranked.length - visible.length;
  const nextCount = Math.min(10, remaining);
  const nextUnit = nextCount % 10 === 1 && nextCount % 100 !== 11
    ? 'stavku'
    : nextCount % 10 >= 2 && nextCount % 10 <= 4 && (nextCount % 100 < 12 || nextCount % 100 > 14)
      ? 'stavke'
      : 'stavki';

  if (ranked.length === 0) {
    if (!hasStructuredReport) return null;
    return (
      <section id="analysis-risks" className="card p-5 scroll-mt-20" aria-labelledby="risk-heading" data-testid="risk-list">
        <h2 id="risk-heading" className="sec-title">Konflikti i pitanja</h2>
        <p className="mt-1 text-sm text-ink-muted">Nema utvrđenih konflikata ni otvorenih pitanja.</p>
      </section>
    );
  }

  return (
    <section id="analysis-risks" className="card p-5 scroll-mt-20" aria-labelledby="risk-heading" data-testid="risk-list">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h2 id="risk-heading" className="sec-title">Konflikti i pitanja</h2>
          <p className="mt-1 text-xs text-ink-muted">
            Stavke su prikazane redoslijedom izvještaja.
          </p>
        </div>
        <span className="text-sm text-ink-muted">
          {ranked.length} {ranked.length === 1 ? 'stavka' : 'stavki'}
        </span>
      </div>

      <ol className="mt-3 divide-y divide-line">
        {visible.map((wrapped) => {
          const ids = sourceIds(wrapped.item);
          const documents = ids.map((id) => sourceDocumentsById.get(id)).filter(Boolean);
          const pointer = provenancePointer(wrapped.item);
          return (
            <li
              key={`risk-${wrapped.list}-${wrapped.index}`}
              className="py-3 first:pt-1 last:pb-0"
            >
              <div className="flex items-baseline justify-between gap-3 flex-wrap">
                <span className="eyebrow">{wrapped.list === 'conflict' ? 'Konflikt' : 'Otvoreno pitanje'}</span>
                <span className="text-xs text-ink-muted">{kindLabel(wrapped.item)}</span>
              </div>
              <p className="mt-1.5 text-sm leading-relaxed text-ink">{wrapped.text || '—'}</p>
              <AmountChips item={wrapped.item} />
              <div className="mt-2 text-xs text-ink-muted">
                <p><span className="font-medium text-ink">Porijeklo u izvještaju:</span> {sourceLabel(wrapped.item)}</p>
                {onOpenEvidence && pointer ? (
                  <button
                    type="button"
                    onClick={() => onOpenEvidence({
                      chunkId: pointer.chunkId,
                      docId: pointer.docId,
                      quote: wrapped.item.quote || wrapped.text,
                      fileName: documents[0]?.fileName || pointer.fileName || wrapped.item.fileName,
                      pageNumbers: pointer.pageNumbers || wrapped.item.sourcePages,
                      url: documents[0]?.url,
                    })}
                    className="mt-1 text-xs font-medium text-accent hover:underline"
                  >
                    Prikaži u kontekstu
                  </button>
                ) : null}
                {ids.length === 0 ? (
                  <p className="mt-1" role="note" data-testid="risk-missing-source">
                    {pointer
                      ? 'Poveznica na izvorni dokument nije spremljena uz ovu stavku.'
                      : 'Isječak izvora nije dostupan za ovu stavku.'}
                  </p>
                ) : documents.length > 0 ? (
                  <div className="mt-1">
                    <span className="font-medium text-ink">Izvorni dokumenti:</span>
                    <ul className="mt-1 list-inside list-disc space-y-0.5">
                      {documents.map((document) => (
                        <li key={document.id}>
                          {document.url ? (
                            <a href={document.url} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-ink">
                              {document.fileName}
                            </a>
                          ) : document.fileName}
                        </li>
                      ))}
                    </ul>
                    {documents.length < ids.length ? (
                      <p>{ids.length - documents.length} referenca izvora nije dostupna u ovom paketu.</p>
                    ) : null}
                  </div>
                ) : (
                  <p className="mt-1">Referenca izvora nije dostupna u ovom paketu dokaza.</p>
                )}
              </div>
            </li>
          );
        })}
      </ol>

      {remaining > 0 ? (
        <button
          type="button"
          onClick={() => setVisibleCount((count) => count + nextCount)}
          className="mt-3 rounded-md border border-line-control px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface-muted"
        >
          Prikaži još {nextCount} {nextUnit}
        </button>
      ) : null}

    </section>
  );
}