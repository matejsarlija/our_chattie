import Card from '../ui/Card';
import Badge from '../ui/Badge';
import Input from '../ui/Input';
import Button from '../ui/Button';
import { useRunParties } from '../../hooks/useRunParties';

function formatEur(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '-';
  return `${num.toLocaleString('hr-HR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} EUR`;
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
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="sec-title">Puni imenik stranaka i vjerovnika ({total})</h2>
          <p className="mt-0.5 text-sm text-ink-muted">
            Kanonizirani sudionici iz SQLite registra (izvan sažetka prvih 60)
          </p>
        </div>
        <Input
          aria-label="Pretraži imenik stranaka"
          placeholder="Ime stranke ili OIB…"
          value={filters.search}
          onChange={(e) => setFilter('search', e.target.value)}
          className="w-56"
        />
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
                    <Badge key={`${party.partyId}:${role}`} tone="info">{role}</Badge>
                  ))}
                </div>
                {Array.isArray(party.aliases) && party.aliases.length > 0 ? (
                  <p className="mt-1 truncate text-xs text-ink-muted">
                    Varijante: {party.aliases.slice(0, 4).join(', ')}
                  </p>
                ) : null}
              </div>
              <div className="text-right text-xs">
                <p className="font-medium text-ink">{formatEur(party.activeClaimTotalEur)}</p>
                <p className="text-ink-muted">{party.factCount ?? 0} činjenica</p>
              </div>
            </div>
          ))}

          {total > limit ? (
            <div className="flex items-center justify-between border-t border-line pt-3 text-xs text-ink-muted">
              <span>Prikaz {offset + 1}–{offset + parties.length} od {total}</span>
              <div className="flex gap-2">
                <Button variant="secondary" size="sm" onClick={prevPage} disabled={!hasPrev}>
                  Prethodna
                </Button>
                <Button variant="secondary" size="sm" onClick={nextPage} disabled={!hasNext}>
                  Sljedeća
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </Card>
  );
}
