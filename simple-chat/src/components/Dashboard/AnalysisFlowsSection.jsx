import { useDeferredValue, useMemo, useState } from 'react';
import { formatEur } from '../ui/format';
import Callout from '../ui/Callout';
import LifecycleTimeline from '../ui/LifecycleTimeline';
import { useRunFacts } from '../../hooks/useRunFacts';

const ASSET_TYPE_LABELS = {
  nekretnina: 'nekretnina',
  pokretnina: 'pokretnina',
  tražbina: 'tražbina',
  drugo: 'ostalo',
};

const DIRECTION_LABELS = {
  potraživanje: 'potraživanje',
  obveza: 'obveza',
  awarded: 'dosuđeno',
  rejected: 'odbijeno',
  netted: 'prebijeno',
};

const EVENT_TYPE_LABELS = {
  prijava: 'Prijava',
  ustup: 'Ustup',
  namirenje: 'Namirenje',
  drugo: 'Ostalo',
};

const AMOUNT_ROLE_LABELS = {
  total: 'ukupno',
  subtotal: 'međuzbroj',
  line_item: 'stavka',
  principal: 'glavnica',
  cost: 'trošak',
  paid: 'plaćeno',
  fee: 'naknada',
};

const VALUE_ROLE_LABELS = {
  claim_balance: 'iskazani saldo tražbine',
  transfer_consideration: 'cijena ustupa',
  payment_amount: 'iznos uplate ili namirenja',
  asset_value: 'vrijednost imovine',
  unknown: 'uloga iznosa nije utvrđena',
};

const PAGE_SIZE = 10;
const isNum = (value) => typeof value === 'number' && Number.isFinite(value);

function formatSourceAmount(amount, currency) {
  if (!currency || currency === 'EUR') return null;
  const numeric = typeof amount === 'number'
    ? amount
    : Number(String(amount ?? '').replace(/\./g, '').replace(',', '.'));
  if (!Number.isFinite(numeric)) return null;
  return `${numeric.toLocaleString('hr-HR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function normalizeSearch(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('hr-HR')
    .trim();
}

function dateSortKey(value) {
  const raw = String(value || '').trim();
  const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return Number(`${iso[1]}${iso[2].padStart(2, '0')}${iso[3].padStart(2, '0')}`);
  const cro = raw.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (cro) return Number(`${cro[3]}${cro[2].padStart(2, '0')}${cro[1].padStart(2, '0')}`);
  return 0;
}

function mapFactToFlowEntry(fact) {
  if (!fact || typeof fact !== 'object') return null;
  const raw = fact.raw && typeof fact.raw === 'object' ? fact.raw : {};
  const amountEur = isNum(fact.valueEur)
    ? fact.valueEur
    : (isNum(raw.amountEur) ? raw.amountEur : (fact.currency === 'EUR' && isNum(fact.value) ? fact.value : null));
  const sourceCurrency = fact.currency || raw.sourceCurrency || raw.currency || null;
  const sourceAmount = fact.valueHrk ?? raw.sourceAmount ?? (sourceCurrency && sourceCurrency !== 'EUR' ? fact.value : null);
  return {
    ...raw,
    id: fact.id,
    kind: fact.kind,
    description: fact.description ?? raw.description ?? '',
    date: fact.date ?? raw.date ?? '',
    amountEur,
    sourceAmount,
    sourceCurrency,
    currency: fact.currency ?? raw.currency ?? null,
    valueEur: fact.valueEur ?? amountEur,
    valueHrk: fact.valueHrk ?? null,
    direction: fact.direction ?? raw.direction ?? null,
    amountRole: fact.amountRole ?? raw.amountRole ?? null,
    eventType: fact.eventType ?? raw.eventType ?? null,
    valueRole: fact.valueRole ?? raw.valueRole ?? null,
    legalEffect: fact.legalEffect ?? raw.legalEffect ?? null,
    isplatniRed: fact.isplatniRed ?? raw.isplatniRed ?? null,
    claimRegistryNumber: fact.claimRegistryNumber ?? raw.claimRegistryNumber ?? null,
    filingReference: fact.filingReference ?? raw.filingReference ?? null,
    canonicalPartyId: fact.canonicalPartyId ?? raw.canonicalPartyId ?? null,
    grounded: Boolean(fact.grounded),
    docId: fact.docId || raw.docId || null,
    fileName: raw.fileName || null,
    sourceChunkId: fact.sourceChunkId || raw.sourceChunkId || null,
    sourcePages: Array.isArray(fact.sourcePages) ? fact.sourcePages : (Array.isArray(raw.sourcePages) ? raw.sourcePages : []),
    quote: raw.quote || fact.quote || '',
    transferor: raw.transferor || null,
    transferee: raw.transferee || null,
    payerName: raw.payerName || null,
    recipientName: raw.recipientName || null,
    from: raw.from || null,
    to: raw.to || null,
    assetType: raw.assetType || null,
    identifier: raw.identifier || null,
    parties: Array.isArray(raw.parties) ? raw.parties : [],
  };
}

function buildEvidenceRows(entries) {
  const rows = [];
  const byCrossCategoryId = new Map();
  let rowIndex = 0;

  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry !== 'object') continue;
    const kind = entry.kind === 'property' ? 'property' : entry.kind === 'amount' ? 'money' : null;
    if (!kind) continue;
    const crossCategoryFactId = typeof entry.crossCategoryFactId === 'string'
      ? entry.crossCategoryFactId
      : null;
    let row = crossCategoryFactId ? byCrossCategoryId.get(crossCategoryFactId) : null;
    if (!row) {
      rowIndex += 1;
      row = {
        id: crossCategoryFactId || `${kind}:${entry.id || rowIndex}`,
        crossCategoryFactId,
        moneyEntries: [],
        propertyEntries: [],
        categories: new Set(),
      };
      rows.push(row);
      if (crossCategoryFactId) byCrossCategoryId.set(crossCategoryFactId, row);
    }
    row[kind === 'money' ? 'moneyEntries' : 'propertyEntries'].push(entry);
    row.categories.add(kind);
  }

  return rows.sort((left, right) => {
    const dateDifference = dateSortKey(rowDate(right)) - dateSortKey(rowDate(left));
    return dateDifference || String(left.id).localeCompare(String(right.id));
  });
}

function rowDate(row) {
  return row.propertyEntries.find((entry) => entry?.date)?.date
    || row.moneyEntries.find((entry) => entry?.date)?.date
    || '';
}

function rowDescription(row) {
  return row.propertyEntries.find((entry) => entry?.description)?.description
    || row.moneyEntries.find((entry) => entry?.description)?.description
    || 'Opis nije dostupan';
}

function rowFigure(row) {
  const entries = [...row.moneyEntries, ...row.propertyEntries];
  const values = entries.map((entry) => entry?.amountEur).filter(isNum);
  if (values.some((value) => Math.abs(value - values[0]) > 0.01)) {
    return { mismatch: true, value: null, currency: null, source: null };
  }
  const amount = values[0];
  if (!isNum(amount)) return { mismatch: false, value: null, currency: null, source: null };
  const sourceEntry = entries.find((entry) => entry?.sourceAmount != null && entry?.sourceCurrency);
  return {
    mismatch: false,
    value: amount,
    currency: 'EUR',
    source: formatSourceAmount(sourceEntry?.sourceAmount, sourceEntry?.sourceCurrency),
  };
}


function rowSearchText(row, sourceDocumentsById) {
  const fields = [];
  for (const entry of [...row.moneyEntries, ...row.propertyEntries]) {
    fields.push(
      entry?.description,
      entry?.quote,
      entry?.fileName,
      entry?.date,
      entry?.claimRegistryNumber,
      entry?.filingReference,
      entry?.transferor,
      entry?.transferee,
      entry?.payerName,
      entry?.recipientName,
      entry?.from,
      entry?.to,
      entry?.direction,
      entry?.assetType,
      entry?.eventType,
      entry?.canonicalPartyId,
      entry?.sourceChunkId,
      Array.isArray(entry?.sourcePages) ? entry.sourcePages.join(' ') : entry?.sourcePages,
    );
    const document = sourceDocumentsById.get(entry?.docId);
    fields.push(document?.fileName);
  }
  return normalizeSearch(fields.filter(Boolean).join(' '));
}

function rowsForSources(row, sourceDocumentsById) {
  const sources = new Map();
  for (const entry of [...row.moneyEntries, ...row.propertyEntries]) {
    const document = sourceDocumentsById.get(entry?.docId);
    const fileName = document?.fileName || entry?.fileName;
    if (!fileName) continue;
    const key = entry?.docId || fileName;
    if (!sources.has(key)) {
      sources.set(key, {
        key,
        fileName: String(fileName).split(/[\\/]/).pop(),
        url: document?.url || null,
      });
    }
  }
  return [...sources.values()];
}

function uniqueDescriptions(row) {
  return [...new Set([...row.moneyEntries, ...row.propertyEntries]
    .map((entry) => String(entry?.description || '').trim())
    .filter(Boolean))];
}

function rowGrounding(row) {
  const entries = [...row.moneyEntries, ...row.propertyEntries];
  if (entries.length === 0 || entries.some((entry) => entry?.grounded !== true)) return false;
  return true;
}

function CategoryChip({ children }) {
  return <span className="rounded border border-line px-1.5 py-0.5 text-xs text-ink-muted">{children}</span>;
}

function RecordDetails({ row, sourceDocumentsById, onOpenEvidence }) {
  const descriptions = uniqueDescriptions(row);
  const sources = rowsForSources(row, sourceDocumentsById);
  const moneyEntries = row.moneyEntries;
  const propertyEntries = row.propertyEntries;
  const facts = [...moneyEntries, ...propertyEntries];
  const quotes = [...new Set(facts.map((entry) => String(entry?.quote || '').trim()).filter(Boolean))];
  const chunkEntry = facts.find((entry) => entry?.sourceChunkId || entry?.chunkId);
  const chunkDoc = chunkEntry ? sourceDocumentsById.get(chunkEntry.docId) : null;

  return (
    <div className="mt-3 space-y-3 border-l-2 border-line pl-3 text-xs leading-relaxed text-ink-muted">
      {descriptions.length > 1 ? (
        <div>
          <div className="eyebrow">Opisi iz izvora</div>
          <ul className="mt-1 space-y-1">
            {descriptions.map((description) => <li key={description}>{description}</li>)}
          </ul>
        </div>
      ) : null}
      {quotes.length > 0 ? (
        <div>
          <div className="eyebrow">Navod iz dokumenta</div>
          {quotes.map((quote) => <blockquote key={quote} className="mt-1 italic">„{quote}”</blockquote>)}
        </div>
      ) : null}
      {onOpenEvidence && chunkEntry ? (
        <div>
          <button
            type="button"
            onClick={() => onOpenEvidence({
              chunkId: chunkEntry.sourceChunkId || chunkEntry.chunkId,
              docId: chunkEntry.docId,
              quote: chunkEntry.quote,
              fileName: chunkEntry.fileName || chunkDoc?.fileName,
              pageNumbers: chunkEntry.sourcePages,
              url: chunkDoc?.url,
            })}
            className="text-xs font-medium text-accent hover:underline"
          >
            Prikaži u kontekstu
          </button>
        </div>
      ) : null}
      {moneyEntries.length > 0 ? (
        <div>
          <div className="eyebrow">Novčana tvrdnja</div>
          <ul className="mt-1 space-y-1">
            {moneyEntries.map((entry, index) => (
              <li key={entry?.id || `money-detail-${index}`}>
                {[DIRECTION_LABELS[entry?.direction] || entry?.direction, AMOUNT_ROLE_LABELS[entry?.amountRole] || entry?.amountRole, EVENT_TYPE_LABELS[entry?.eventType] || entry?.eventType, entry?.isplatniRed ? `isplatni red ${entry.isplatniRed}` : null, entry?.claimRegistryNumber ? `redni broj ${entry.claimRegistryNumber}` : null, entry?.filingReference]
                  .filter(Boolean).join(' · ') || 'Novčana stavka'}
                {entry?.sourceCurrency && entry.sourceCurrency !== 'EUR'
                  ? ` · izvorno ${formatSourceAmount(entry.sourceAmount, entry.sourceCurrency)}`
                  : ''}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {propertyEntries.length > 0 ? (
        <div>
          <div className="eyebrow">Imovinski događaj</div>
          <ul className="mt-1 space-y-1">
            {propertyEntries.map((entry, index) => (
              <li key={entry?.id || `property-detail-${index}`}>
                {[ASSET_TYPE_LABELS[entry?.assetType] || entry?.assetType, EVENT_TYPE_LABELS[entry?.eventType] || entry?.eventType, VALUE_ROLE_LABELS[entry?.valueRole] || entry?.valueRole, entry?.transferor, entry?.transferee, entry?.identifier, entry?.claimRegistryNumber ? `redni broj ${entry.claimRegistryNumber}` : null, entry?.filingReference]
                  .filter(Boolean).join(' · ') || 'Imovinska stavka'}
                {entry?.sourceCurrency && entry.sourceCurrency !== 'EUR'
                  ? ` · izvorno ${formatSourceAmount(entry.sourceAmount, entry.sourceCurrency)}`
                  : ''}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {sources.length > 0 && rowGrounding(row) ? (
        <div>
          <div className="eyebrow">Izvorni dokumenti</div>
          <ul className="mt-1 space-y-1">
            {sources.map((source) => (
              <li key={source.key}>
                {source.url ? (
                  <a href={source.url} target="_blank" rel="noreferrer" className="font-medium text-accent underline underline-offset-2">
                    {source.fileName}
                  </a>
                ) : source.fileName}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {facts.some((entry) => entry?.duplicateCount > 1) ? (
        <p>
          Izvor sadrži ponovljene ekstrakcije; spajanje čuva multiplicitet i podrijetlo, ne tvrdi da je zapis pravno nevažan.
        </p>
      ) : null}
      {!rowGrounding(row) ? (
        <p className="font-medium text-warning">Navod nije potvrđen u izvornom tekstu ili potvrda nije dostupna.</p>
      ) : null}
    </div>
  );
}

function EvidenceRow({ row, sourceDocumentsById, onOpenEvidence }) {
  const date = rowDate(row);
  const description = rowDescription(row);
  const figure = rowFigure(row);
  const propertyTypes = [...new Set(row.propertyEntries.map((entry) => ASSET_TYPE_LABELS[entry?.assetType] || entry?.assetType).filter(Boolean))];
  const moneyDirections = [...new Set(row.moneyEntries.map((entry) => DIRECTION_LABELS[entry?.direction] || entry?.direction).filter(Boolean))];
  const eventTypes = [...new Set([...row.moneyEntries, ...row.propertyEntries]
    .map((entry) => EVENT_TYPE_LABELS[entry?.eventType] || entry?.eventType)
    .filter(Boolean))];
  const partyList = Array.isArray(row.moneyEntries[0]?.parties) && row.moneyEntries[0].parties.length > 0
    ? row.moneyEntries[0].parties
    : (Array.isArray(row.propertyEntries[0]?.parties) ? row.propertyEntries[0].parties : []);
  const parties = [...new Set([
    ...row.moneyEntries,
    ...row.propertyEntries,
  ].flatMap((entry) => [
    entry?.transferor,
    entry?.transferee,
    entry?.payerName || entry?.from,
    entry?.recipientName || entry?.to,
    ...(Array.isArray(entry?.parties) ? entry.parties.map((p) => (typeof p === 'string' ? p : p?.name || p?.canonicalName)) : []),
  ]).filter(Boolean))];
  void partyList;
  const multipleCategories = row.moneyEntries.length > 0 && row.propertyEntries.length > 0;
  const sources = rowsForSources(row, sourceDocumentsById);
  const amountLabel = isNum(figure.value)
    ? figure.currency && figure.currency !== 'EUR'
      ? `${figure.value.toLocaleString('hr-HR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${figure.currency}`
      : formatEur(figure.value)
    : 'Iznos nije naveden';

  return (
    <li className="border-b border-line last:border-b-0" data-testid="evidence-record-row">
      <details className="group py-3">
        <summary className="flex cursor-pointer list-none items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className="num shrink-0 text-xs text-ink-muted">{date || 'Datum nije naveden'}</span>
              <span className={`text-sm font-medium ${rowGrounding(row) ? 'text-ink' : 'text-ink-muted'}`}>{description}</span>
            </div>
            {parties.length > 0 ? <div className="mt-1 truncate text-xs text-ink-muted">{parties.join(' · ')}</div> : null}
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {row.categories.has('money') ? <CategoryChip>Novčane stavke</CategoryChip> : null}
              {row.categories.has('property') ? <CategoryChip>Imovina</CategoryChip> : null}
              {propertyTypes.includes('tražbina') ? <CategoryChip>tražbina</CategoryChip> : null}
              {moneyDirections.map((direction) => <CategoryChip key={`direction-${direction}`}>{direction}</CategoryChip>)}
              {eventTypes.map((eventType) => <CategoryChip key={`event-${eventType}`}>{eventType}</CategoryChip>)}
              {!rowGrounding(row) ? <span className="inline-flex items-center gap-1 rounded bg-warning-surface px-1.5 py-0.5 text-xs font-semibold text-warning"><span aria-hidden="true">⚠</span> provjerite izvor</span> : null}
            </div>
            {multipleCategories ? (
              <p className="mt-1 text-xs text-ink-muted">Isti izvorni podatak u dvije kategorije; prikazan jednom.</p>
            ) : null}
            {!rowGrounding(row) && sources.length > 0 ? (
              <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                <span className="font-medium text-warning">Provjerite izvor:</span>
                {sources.map((source) => source.url ? (
                  <a key={source.key} href={source.url} target="_blank" rel="noreferrer" className="font-medium text-accent underline underline-offset-2">
                    {source.fileName}
                  </a>
                ) : <span key={source.key} className="text-ink-muted">{source.fileName}</span>)}
              </div>
            ) : null}
          </div>
          <div className="shrink-0 text-right">
            <div className="num text-sm font-semibold text-ink">
              {figure.mismatch ? 'Provjerite iznose' : amountLabel}
            </div>
            {figure.source ? <div className="mt-0.5 text-xs text-ink-muted">izvorno {figure.source}</div> : null}
          </div>
        </summary>
        <RecordDetails row={row} sourceDocumentsById={sourceDocumentsById} onOpenEvidence={onOpenEvidence} />
      </details>
    </li>
  );
}

function matchesClaimHistory(change, search) {
  if (!search) return true;
  const stages = Array.isArray(change?.stages) ? change.stages : [];
  const text = normalizeSearch([
    change?.description,
    change?.finding,
    ...stages.flatMap((stage) => [stage?.fileName, stage?.date, stage?.transferor, stage?.transferee, stage?.valueRole]),
  ].filter(Boolean).join(' '));
  return text.includes(search);
}

export default function AnalysisFlowsSection({ runId, flows, reconciliation, sourceDocuments = [], onOpenEvidence }) {
  const [activeView, setActiveView] = useState('all');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const deferredSearch = useDeferredValue(normalizeSearch(search));
  const remoteFacts = useRunFacts(runId, {
    limit: 20,
    enabled: Boolean(runId),
    initialFilters: { kind: 'amount,property', activeOnly: true },
  });
  const localEntries = useMemo(() => (Array.isArray(flows?.entries) ? flows.entries : []), [flows?.entries]);
  const changes = useMemo(() => (Array.isArray(reconciliation?.valueChanges) ? reconciliation.valueChanges : []), [reconciliation?.valueChanges]);
  const sourceDocumentsById = useMemo(() => {
    const map = new Map();
    for (const document of Array.isArray(sourceDocuments) ? sourceDocuments : []) {
      if (!document) continue;
      if (document.docId) map.set(document.docId, document);
      if (document.id) map.set(document.id, document);
    }
    return map;
  }, [sourceDocuments]);

  const remoteEntries = useMemo(
    () => (Array.isArray(remoteFacts.facts) ? remoteFacts.facts.map(mapFactToFlowEntry).filter(Boolean) : []),
    [remoteFacts.facts],
  );
  const hasRemoteSearch = Boolean(remoteFacts.filters?.q && remoteFacts.filters.q.trim());
  const remoteKindTotal = (remoteFacts.kindCounts?.amount || 0) + (remoteFacts.kindCounts?.property || 0);
  const useRemoteMode = Boolean(
    runId && (
      remoteFacts.loading
      || remoteFacts.error
      || remoteFacts.total > 0
      || remoteKindTotal > 0
      || remoteEntries.length > 0
      || hasRemoteSearch
      || localEntries.length === 0
    ),
  );

  const localRows = useMemo(() => buildEvidenceRows(localEntries), [localEntries]);
  const remoteRows = useMemo(() => buildEvidenceRows(remoteEntries), [remoteEntries]);

  const filteredLocalRows = useMemo(() => localRows.filter((row) => {
    if (activeView === 'money' && !row.categories.has('money')) return false;
    if (activeView === 'property' && !row.categories.has('property')) return false;
    if (activeView === 'claim-history') return false;
    return rowSearchText(row, sourceDocumentsById).includes(deferredSearch);
  }), [localRows, activeView, deferredSearch, sourceDocumentsById]);

  const filteredChanges = useMemo(
    () => changes.filter((change) => matchesClaimHistory(change, deferredSearch)),
    [changes, deferredSearch],
  );

  if (!useRemoteMode && localRows.length === 0 && changes.length === 0) return null;

  const isClaimHistory = activeView === 'claim-history';
  const remoteAllCount = remoteKindTotal > 0 ? remoteKindTotal : remoteFacts.total;
  const remoteMoneyCount = remoteFacts.kindCounts?.amount || 0;
  const remotePropertyCount = remoteFacts.kindCounts?.property || 0;

  const localMoneyCount = localRows.filter((row) => row.categories.has('money')).length;
  const localPropertyCount = localRows.filter((row) => row.categories.has('property')).length;

  const views = useRemoteMode
    ? [
        { id: 'all', label: 'Sve', count: remoteAllCount },
        ...(remoteMoneyCount > 0 || activeView === 'money' ? [{ id: 'money', label: 'Novčane stavke', count: remoteMoneyCount }] : []),
        ...(remotePropertyCount > 0 || activeView === 'property' ? [{ id: 'property', label: 'Imovina', count: remotePropertyCount }] : []),
        ...(changes.length > 0 ? [{ id: 'claim-history', label: 'Povijest tražbina', count: changes.length }] : []),
      ]
    : [
        { id: 'all', label: 'Sve', count: localRows.length },
        ...(localMoneyCount > 0 ? [{ id: 'money', label: 'Novčane stavke', count: localMoneyCount }] : []),
        ...(localPropertyCount > 0 ? [{ id: 'property', label: 'Imovina', count: localPropertyCount }] : []),
        ...(changes.length > 0 ? [{ id: 'claim-history', label: 'Povijest tražbina', count: changes.length }] : []),
      ];

  const activeRows = useRemoteMode ? remoteRows : filteredLocalRows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const visibleChanges = filteredChanges;
  const localPageCount = Math.ceil(filteredLocalRows.length / PAGE_SIZE);
  const headerTotalCount = useRemoteMode ? remoteAllCount : localRows.length;
  const rowSources = new Set((useRemoteMode ? remoteRows : localRows).flatMap((row) => [...row.moneyEntries, ...row.propertyEntries]
    .map((entry) => entry?.docId).filter(Boolean)));
  const sourceDocCount = useRemoteMode
    ? (Array.isArray(sourceDocuments) && sourceDocuments.length > 0 ? sourceDocuments.length : null)
    : rowSources.size;
  const ungroundedCount = (useRemoteMode ? remoteRows : localRows).filter((row) => !rowGrounding(row)).length;

  const changeView = (nextView) => {
    setActiveView(nextView);
    setPage(0);
    if (runId && nextView !== 'claim-history') {
      const nextKind = nextView === 'money' ? 'amount' : nextView === 'property' ? 'property' : 'amount,property';
      remoteFacts.setFilter('kind', nextKind);
    }
  };
  const changeSearch = (event) => {
    const nextValue = event.target.value;
    setSearch(nextValue);
    setPage(0);
    if (runId) {
      remoteFacts.setFilter('q', nextValue);
    }
  };

  return (
    <section id="analysis-flows" data-testid="analysis-flows" className="space-y-3 scroll-mt-20">
      <div className="card p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="sec-title">Dokazi: financijske i imovinske stavke</h2>
            <p className="mt-1 text-sm text-ink-muted">
              {headerTotalCount} {useRemoteMode ? 'aktivnih zapisa' : 'jedinstvenih prikazanih zapisa'}
              {sourceDocCount !== null ? ` · ${sourceDocCount} izvornih dokumenata` : ''}
            </p>
          </div>
          {ungroundedCount > 0 ? (
            <p className="rounded bg-warning-surface px-2.5 py-1.5 text-xs font-medium text-warning">
              {ungroundedCount} zapisa zahtijeva provjeru izvora
            </p>
          ) : null}
        </div>
        <p className="mt-3 text-xs leading-relaxed text-ink-muted">
          Isti izvorni podatak može pripadati u više kategorija; u prikazu Sve prikazan je jednom. Zbroj različitih tvrdnji se ne prikazuje.
        </p>
      </div>

      <div className="card p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div role="group" aria-label="Filtriraj zapise" className="flex flex-wrap gap-2">
            {views.map((view) => (
              <button
                key={view.id}
                type="button"
                aria-pressed={activeView === view.id}
                onClick={() => changeView(view.id)}
                className={`rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${activeView === view.id ? 'border-ink bg-ink text-surface' : 'border-line-control text-ink hover:bg-surface-muted'}`}
              >
                {view.label} <span className="num opacity-80">{view.count}</span>
              </button>
            ))}
          </div>
          <label className="flex min-w-[14rem] flex-1 items-center gap-2 sm:max-w-xs">
            <span className="sr-only">Traži u opisima, zapisima i izvorima</span>
            <input
              type="search"
              value={search}
              onChange={changeSearch}
              placeholder="Traži opis, stranku ili dokument"
              className="w-full rounded-md border border-line-control bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted focus:outline-none focus:ring-2 focus:ring-accent"
            />
          </label>
        </div>

        {isClaimHistory ? (
          <div className="mt-4">
            {visibleChanges.length > 0 ? (
              <LifecycleTimeline valueChanges={visibleChanges} sourceDocuments={sourceDocuments} embedded />
            ) : (
              <p className="mt-4 rounded-md border border-dashed border-line-control p-4 text-sm text-ink-muted">Nema povijesti tražbina koja odgovara pretrazi.</p>
            )}
          </div>
        ) : useRemoteMode && remoteFacts.loading ? (
          <p className="mt-4 text-sm text-ink-muted" role="status">Učitavanje stavki…</p>
        ) : useRemoteMode && remoteFacts.error ? (
          <div className="mt-4">
            <Callout tone="danger" role="alert">{remoteFacts.error}</Callout>
          </div>
        ) : (
          <>
            {activeRows.length > 0 ? (
              <ul className="mt-3" data-testid="evidence-register-rows">
                {activeRows.map((row) => <EvidenceRow key={row.id} row={row} sourceDocumentsById={sourceDocumentsById} onOpenEvidence={onOpenEvidence} />)}
              </ul>
            ) : (
              <p className="mt-4 rounded-md border border-dashed border-line-control p-4 text-sm text-ink-muted">
                {headerTotalCount === 0 && !hasRemoteSearch && !deferredSearch
                  ? 'U ovoj analizi nema financijskih ni imovinskih zapisa.'
                  : 'Nema zapisa koji odgovaraju pretrazi.'}
              </p>
            )}
          </>
        )}

        {!isClaimHistory && useRemoteMode && (remoteFacts.hasPrev || remoteFacts.hasNext || remoteFacts.total > activeRows.length) ? (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3 text-xs text-ink-muted">
            <span>
              Prikaz {remoteFacts.offset + 1}–{Math.min(remoteFacts.offset + remoteRows.length, remoteFacts.total)} od {remoteFacts.total}
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={remoteFacts.prevPage}
                disabled={!remoteFacts.hasPrev}
                className="rounded border border-line-control px-2.5 py-1.5 text-ink disabled:opacity-50"
              >
                Prethodna
              </button>
              <button
                type="button"
                onClick={remoteFacts.nextPage}
                disabled={!remoteFacts.hasNext}
                className="rounded border border-line-control px-2.5 py-1.5 text-ink disabled:opacity-50"
              >
                Sljedeća
              </button>
            </div>
          </div>
        ) : null}

        {!isClaimHistory && !useRemoteMode && localPageCount > 1 ? (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3 text-xs text-ink-muted">
            <span>Prikaz {page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, filteredLocalRows.length)} od {filteredLocalRows.length}</span>
            <div className="flex gap-2">
              <button type="button" onClick={() => setPage((value) => Math.max(0, value - 1))} disabled={page === 0} className="rounded border border-line-control px-2.5 py-1.5 text-ink disabled:opacity-50">Prethodna</button>
              <button type="button" onClick={() => setPage((value) => Math.min(localPageCount - 1, value + 1))} disabled={page >= localPageCount - 1} className="rounded border border-line-control px-2.5 py-1.5 text-ink disabled:opacity-50">Sljedeća</button>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
