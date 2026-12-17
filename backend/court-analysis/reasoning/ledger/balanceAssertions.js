// backend/court-analysis/reasoning/ledger/balanceAssertions.js
//
// Beancount-inspired `balance` assertions + `pad` snapshot baselines for the
// Croatian bankruptcy docket (Wave 3 accounting engine, Items 17/21).
//
// Every table `UKUPNO` / `total` row (`amountRole === 'total' | 'subtotal'`
// or `rowKind === 'total' | 'subtotal'`) and every official court summary
// table (Tablica prijavljenih/ispitanih tražbina, Diobeni popis, Završni
// račun) compiles into a date-stamped `balance` assertion:
//   { id, date, docId, accountScope, expectedAmount, currency, expectedEur, sourceQuote }
//
// Each assertion is checked deterministically against the realized sum of
// non-total line-item postings in the same scope. `1 EUR = 7.53450 HRK` is
// used STRICTLY as a reporting-time price rule (convertToEur) — raw native
// postings in EUR / HRK / CHF are never mutated.
//
// Authoritative snapshot transitions (e.g. `Tablica` 2019 → `Diobeni popis`
// 2025) are bridged with explicit `pad` baselines against
// `Unobserved:Pre-<year>-Docket` / `Unobserved:Inter-Snapshot-Gap` equity
// accounts, so incomplete e-Oglasna history is bridged transparently instead
// of inventing fake conflicts.
//
// This module NEVER throws and NEVER halts a run: every failure degrades to a
// structured `unverifiable` diagnostic.

const { convertToEur, HRK_PER_EUR } = require('./currencyConversion');
const { parseDate } = require('../synthesis/timelineBuilder');

const TOTAL_ROLES = new Set(['total', 'subtotal']);
const TOTAL_ROW_KINDS = new Set(['total', 'subtotal']);

// ledgerDomain (Worker A coordination field) → beancount-style account scope.
const LEDGER_DOMAIN_ACCOUNT = {
    claims_bankruptcy: 'Claims:Bankruptcy',
    claims_contested: 'Claims:Contested',
    claims_secured_mortgage: 'Claims:Secured:MortgageCap',
    estate_distributions: 'Estate:Distributions',
    estate_assets: 'Estate:Assets',
    estate_receivables: 'Estate:Receivables',
    estate_costs: 'Estate:Costs',
    historical_gl: 'Historical:GL',
};

// tableKind (extraction) → account scope fallback when ledgerDomain absent.
const TABLE_KIND_ACCOUNT = {
    creditor_schedule: 'Claims:Bankruptcy',
    distribution_list: 'Estate:Distributions',
    estate_costs: 'Estate:Costs',
    asset_sales: 'Estate:Assets',
    valuation: 'Estate:Assets',
    balance_sheet_gl: 'Historical:GL',
    pnl_rdg: 'Historical:GL',
    bank_statement: 'Estate:Cash',
};

const DESCRIPTION_SCOPE_RES = [
    [/diob\w*\s*popis|raspodjel\w|dioba\b|za\s+isplat|namiren\w*\s+iznos|udio\s+diobe/i, 'Estate:Distributions'],
    [/zavr[sš]n\w*\s+ra[cč]un|zavr[sš]n\w*\s+diob/i, 'Estate:Distributions'],
    [/tro[sš]kov\w*|troskovnik|ste[cč]ajn\w*\s+tro/i, 'Estate:Costs'],
    [/tra[zž]bin\w*|vjerov\w*|potra[zž]ivanj\w*\s+(?:prema|od)/i, 'Claims:Bankruptcy'],
    [/prodaja\s+imovin\w*|kupoprodaj\w*|nekretnin\w*\s+prodaj/i, 'Estate:Assets'],
];

const FILENAME_SCOPE_RES = [
    [/tablic[ae].*?(?:prijavlj|ispitan)|ispitan\w*\s+tra[zž]bin/i, 'Claims:Bankruptcy'],
    [/diobeni\s+popis|dioba|razdioba/i, 'Estate:Distributions'],
    [/zavr[sš]n\w*\s+ra[cč]un|zavr[sš]n\w*\s+diob/i, 'Estate:Distributions'],
];

// Official court summary documents whose stated totals become assertions even
// when the row itself lacks an explicit total role.
const COURT_SUMMARY_DOC_RE = /tablica|diobeni\s+popis|završni\s+račun|zavrsni\s+racun/i;
const TOTAL_KEYWORD_RE = /\b(?:ukupno|ukupna|svega|total)\b/i;

function round2(value) {
    return Number.isFinite(value) ? Number((Math.round(value * 100) / 100).toFixed(2)) : null;
}

function entryEur(entry) {
    if (Number.isFinite(entry?.valueEur)) return entry.valueEur;
    if (Number.isFinite(entry?.amountEur)) return entry.amountEur;
    const raw = Number.isFinite(entry?.value) ? entry.value : entry?.amount;
    if (Number.isFinite(raw)) return convertToEur(raw, entry?.currency || entry?.sourceCurrency);
    return null;
}

function entryNativeValue(entry) {
    if (Number.isFinite(entry?.value)) return entry.value;
    if (Number.isFinite(entry?.amount)) return entry.amount;
    return null;
}

function isTotalRow(entry) {
    if (!entry || typeof entry !== 'object') return false;
    if (TOTAL_ROLES.has(entry.amountRole)) return true;
    if (TOTAL_ROW_KINDS.has(entry.rowKind)) return true;
    return false;
}

/**
 * Deterministic account-scope classification for one entry. Priority:
 * ledgerDomain (Worker A field) → tableKind → description keywords →
 * file-name keywords → 'Unclassified:Totals'.
 */
function accountScopeOf(entry) {
    if (!entry || typeof entry !== 'object') return 'Unclassified:Totals';
    if (typeof entry.ledgerDomain === 'string' && LEDGER_DOMAIN_ACCOUNT[entry.ledgerDomain]) {
        return LEDGER_DOMAIN_ACCOUNT[entry.ledgerDomain];
    }
    if (typeof entry.tableKind === 'string' && TABLE_KIND_ACCOUNT[entry.tableKind]) {
        return TABLE_KIND_ACCOUNT[entry.tableKind];
    }
    // File-name signals outrank description keywords: a line item inside a
    // "Diobeni popis.pdf" is a distribution even when its prose mentions a
    // "vjerovnik".
    const fileName = String(entry.fileName || '');
    for (const [re, scope] of FILENAME_SCOPE_RES) {
        if (re.test(fileName)) return scope;
    }
    const description = String(entry.description || '');
    for (const [re, scope] of DESCRIPTION_SCOPE_RES) {
        if (re.test(description)) return scope;
    }
    return 'Unclassified:Totals';
}

/**
 * Compiles balance assertions from total rows + official court summaries.
 * @param {Array<object>} entries - Unified flow entries or ledger rows.
 * @returns {Array<object>} assertions (never throws).
 */
function buildBalanceAssertions(entries) {
    const list = Array.isArray(entries) ? entries : [];
    const assertions = [];
    let n = 0;
    for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const native = entryNativeValue(entry);
        const currency = entry.currency || entry.sourceCurrency || null;
        const eur = entryEur(entry);
        if (!Number.isFinite(native) && !Number.isFinite(eur)) continue;
        const docIsCourtSummary = COURT_SUMMARY_DOC_RE.test(String(entry.fileName || ''))
            || COURT_SUMMARY_DOC_RE.test(String(entry.entryTitle || ''));
        // Explicit total roles always assert; inside official court summaries
        // (Tablica / Diobeni popis / Završni račun) a keyword-marked total row
        // asserts even without an explicit role. Plain line items never do.
        const keywordTotal = TOTAL_KEYWORD_RE.test(String(entry.description || ''));
        if (!isTotalRow(entry) && !(docIsCourtSummary && keywordTotal)) continue;
        if (entry.direction === 'rejected') continue;
        n += 1;
        assertions.push({
            id: `bal-${n}`,
            date: entry.date || null,
            docId: entry.docId || entry.sourceId || null,
            accountScope: accountScopeOf(entry),
            expectedAmount: Number.isFinite(native) ? native : eur,
            currency: currency || (Number.isFinite(eur) ? 'EUR' : null),
            expectedEur: Number.isFinite(eur) ? round2(eur) : null,
            sourceQuote: typeof entry.quote === 'string' ? entry.quote : null,
            sourceDescription: entry.description || null,
            fileName: entry.fileName || null,
        });
    }
    return assertions;
}

/**
 * Evaluates each assertion against the realized sum of non-total line-item
 * postings in the same account scope. When the assertion carries a docId and
 * same-document parts exist, the total is checked against its own document's
 * parts only (a `UKUPNO` row summarizes its own table); otherwise against
 * every non-total posting in the same scope. EUR conversion is a
 * reporting-time price rule only.
 * @returns {Array<object>} assertion results with status/ delta diagnostics.
 */
function evaluateBalanceAssertions(assertions, entries) {
    const list = Array.isArray(assertions) ? assertions : [];
    const allEntries = Array.isArray(entries) ? entries : [];
    const parts = allEntries.filter((entry) => entry && typeof entry === 'object' && !isTotalRow(entry) && entry.direction !== 'rejected');
    return list.map((assertion) => {
        try {
            const scopeParts = parts.filter((part) => accountScopeOf(part) === assertion.accountScope);
            const sameDocParts = assertion.docId
                ? scopeParts.filter((part) => (part.docId || part.sourceId || null) === assertion.docId)
                : [];
            const pool = sameDocParts.length > 0 ? sameDocParts : scopeParts;
            if (pool.length === 0 || assertion.expectedEur === null || !Number.isFinite(assertion.expectedEur)) {
                return {
                    ...assertion,
                    status: 'unverifiable',
                    realizedEur: null,
                    deltaEur: null,
                    deltaPct: null,
                    reason: pool.length === 0
                        ? 'No non-total line-item postings found in scope to realize against.'
                        : 'Expected amount has no determinable EUR value.',
                };
            }
            let realizedEur = 0;
            let realizedNative = 0;
            let nativeCurrency = assertion.currency;
            let nativeComparable = true;
            for (const part of pool) {
                const partEur = entryEur(part);
                if (Number.isFinite(partEur)) realizedEur += partEur;
                const partNative = entryNativeValue(part);
                if (Number.isFinite(partNative)) {
                    if (part.currency && assertion.currency && part.currency !== assertion.currency) nativeComparable = false;
                    realizedNative += partNative;
                    if (!nativeCurrency && part.currency) nativeCurrency = part.currency;
                }
            }
            realizedEur = round2(realizedEur);
            const deltaEur = round2(realizedEur - assertion.expectedEur);
            const deltaPct = assertion.expectedEur !== 0
                ? Number(((deltaEur / Math.abs(assertion.expectedEur)) * 100).toFixed(4))
                : null;
            const status = Math.abs(deltaEur) <= 0.01 ? 'balanced' : 'delta_detected';
            return {
                ...assertion,
                status,
                realizedEur,
                realizedNative: nativeComparable ? round2(realizedNative) : null,
                realizedCurrency: nativeComparable ? nativeCurrency : null,
                deltaEur,
                deltaPct,
                postingCount: pool.length,
            };
        } catch (err) {
            // Never throw, never halt a run — degrade to a structured diagnostic.
            return {
                ...assertion,
                status: 'unverifiable',
                realizedEur: null,
                deltaEur: null,
                deltaPct: null,
                reason: `Evaluation error: ${err?.message || String(err)}`,
            };
        }
    });
}

/**
 * Models authoritative snapshot transitions as beancount `pad` baselines.
 * The first assertion opens the docket with an `Unobserved:Pre-<year>-Docket`
 * pad; every transition between DIFFERENT account scopes (e.g.
 * Claims:Bankruptcy `Tablica` 2019 → Estate:Distributions `Diobeni popis`
 * 2025) gets an `Unobserved:Inter-Snapshot-Gap` pad carrying the bridged
 * delta. Incomplete e-Oglasna history is thereby bridged transparently
 * instead of inventing fake conflicts.
 * @param {Array<object>} assertions - Evaluated assertions (with expectedEur/date).
 * @returns {Array<object>} pad baselines, chronological.
 */
function computePadBaselines(assertions) {
    const list = Array.isArray(assertions) ? assertions.filter((a) => a && a.expectedEur !== null && Number.isFinite(a.expectedEur)) : [];
    const decorated = list.map((assertion, index) => ({
        assertion,
        index,
        ts: parseDate(assertion.date),
    }));
    decorated.sort((a, b) => {
        if (a.ts !== null && b.ts !== null && a.ts !== b.ts) return a.ts - b.ts;
        if (a.ts === null && b.ts !== null) return 1;
        if (a.ts !== null && b.ts === null) return -1;
        return a.index - b.index;
    });
    const pads = [];
    let n = 0;
    let previous = null;
    for (const { assertion } of decorated) {
        if (!previous) {
            const year = assertion.date ? String(assertion.date).slice(0, 4) : null;
            const yearMatch = year && /^\d{4}$/.test(year) ? year : null;
            n += 1;
            pads.push({
                id: `pad-${n}`,
                date: assertion.date || null,
                account: `Unobserved:Pre-${yearMatch || '2018'}-Docket`,
                kind: 'pre-docket',
                amountEur: assertion.expectedEur,
                againstAssertionId: assertion.id,
                accountScope: assertion.accountScope,
            });
        } else if (previous.accountScope !== assertion.accountScope) {
            n += 1;
            pads.push({
                id: `pad-${n}`,
                date: assertion.date || null,
                account: 'Unobserved:Inter-Snapshot-Gap',
                kind: 'inter-snapshot-gap',
                fromAccountScope: previous.accountScope,
                toAccountScope: assertion.accountScope,
                fromAssertionId: previous.id,
                againstAssertionId: assertion.id,
                amountEur: round2(assertion.expectedEur - (previous.expectedEur ?? 0)),
            });
        }
        previous = assertion;
    }
    return pads;
}

module.exports = {
    HRK_PER_EUR,
    TOTAL_ROLES,
    LEDGER_DOMAIN_ACCOUNT,
    TABLE_KIND_ACCOUNT,
    accountScopeOf,
    isTotalRow,
    buildBalanceAssertions,
    evaluateBalanceAssertions,
    computePadBaselines,
};
