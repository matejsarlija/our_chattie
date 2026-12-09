import Card from '../ui/Card';
import Badge from '../ui/Badge';
import Input from '../ui/Input';
import Button from '../ui/Button';
import { formatEur } from '../ui/format';
import { useRunParties } from '../../hooks/useRunParties';

const ROLE_LABELS = {
  duznik: 'Dužnik',
  dužnik: 'Dužnik',
  vjerovnik: 'Vjerovnik',
  razlucni_vjerovnik: 'Razlučni vjerovnik',
  stecajni_upravitelj: 'Stečajni upravitelj',
  bivsi_stecajni_upravitelj: 'Bivši stečajni upravitelj',
  platitelj: 'Platitelj',
  primatelj: 'Primatelj',
  ustupitelj: 'Ustupitelj',
  cesionar: 'Cesionar',
  prenositelj: 'Prenositelj',
  stjecatelj: 'Stjecatelj',
  kupac: 'Kupac',
  prodavatelj: 'Prodavatelj',
  tuzitelj: 'Tužitelj',
  tuzenik: 'Tuženik',
  sud: 'Sud',
  ostalo: 'Ostalo',
};

function formatRoleLabel(role) {
  const raw = String(role || '').trim();
  const key = raw.toLowerCase();
  if (ROLE_LABELS[key]) return ROLE_LABELS[key];
  return raw.replace(/_/g, ' ');
}

function formatPartyEur(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '—';
  return formatEur(num);
}

export default function PartiesDirectoryPanel({ runId }) {
  const {
    parties,
    total,
    loading,
    error,
    filters,
    setFilter,
    offset,
    limit,
    hasNext,
    hasPrev,
    nextPage,
    prevPage,
  } = useRunParties(runId, { limit: 30, enabled: Boolean(runId) });

  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="eyebrow">Imenik stranaka</p>
          <h2 className="sec-title mt-0.5">Puni imenik stranaka i vjerovnika ({total})</h2>
          <p className="mt-0.5 text-sm text-ink-muted">
            Kanonizirani sudionici i povezani iznosi iz baze predmeta
          </p>
        </div>
        {total > 0 || filters.search ? (
          <div className="flex w-full items-center gap-2 sm:w-auto">
            <div className="min-w-0 flex-1 sm:w-64 sm:flex-initial">
              <Input
                type="search"
                aria-label="Pretraži imenik stranaka"
                placeholder="Ime stranke ili OIB…"
                value={filters.search}
                onChange={(e) => setFilter('search', e.target.value)}
              />
            </div>
            {filters.search ? (
              <Button variant="ghost" size="sm" onClick={() => setFilter('search', '')}>
                Očisti
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {loading ? (
        <p className="mt-3 text-sm text-ink-muted" data-testid="parties-directory-loading">
          Učitavam imenik stranaka…
        </p>
      ) : error ? (
        <p className="mt-3 text-sm text-danger" role="alert" data-testid="parties-directory-error">
          {error}
        </p>
      ) : parties.length === 0 ? (
        <p className="mt-3 text-sm text-ink-muted" data-testid="parties-directory-empty">
          Nema evidentiranih stranaka za odabrani upit.
        </p>
      ) : (
        <div className="mt-4 space-y-2" data-testid="parties-directory-list">
          {parties.map((party) => (
            <div
              key={party.partyId}
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-surface px-3.5 py-2.5"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-ink">{party.canonicalName}</span>
                  {party.oib ? <Badge tone="neutral">OIB {party.oib}</Badge> : null}
                  {(Array.isArray(party.roles) ? party.roles : []).slice(0, 3).map((role) => (
                    <Badge key={`${party.partyId}:${role}`} tone="info">{formatRoleLabel(role)}</Badge>
                  ))}
                </div>
                {Array.isArray(party.aliases) && party.aliases.length > 0 ? (
                  <p className="mt-1 truncate text-xs text-ink-muted">
                    Varijante: {party.aliases.slice(0, 4).join(', ')}
                  </p>
                ) : null}
              </div>
              <div className="shrink-0 text-right text-xs">
                <p className="num font-medium text-ink">{formatPartyEur(party.activeClaimTotalEur)}</p>
                <p className="tabular-nums text-ink-muted">{party.factCount ?? 0} činjenica</p>
              </div>
            </div>
          ))}

          {total > limit ? (
            <nav aria-label="Navigacija stranica imenika" className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-xs text-ink-muted">
              <span className="tabular-nums">Prikaz {offset + 1}–{offset + parties.length} od {total}</span>
              <div className="flex gap-2">
                <Button variant="secondary" size="sm" onClick={prevPage} disabled={!hasPrev}>
                  Prethodna
                </Button>
                <Button variant="secondary" size="sm" onClick={nextPage} disabled={!hasNext}>
                  Sljedeća
                </Button>
              </div>
            </nav>
          ) : null}
        </div>
      )}
    </Card>
  );
}
