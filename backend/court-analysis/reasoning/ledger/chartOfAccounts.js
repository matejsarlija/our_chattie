'use strict';

// court-analysis/reasoning/ledger/chartOfAccounts.js
//
// Wave 3 (Item 16) — typed, Beancount-inspired chart of accounts for the
// bankruptcy ledger. Every fact row is classified deterministically ($0, no
// LLM) into one ledger domain and one account path, e.g.:
//
//   Claims:Bankruptcy:Rank1:oib-66124057408      claims_bankruptcy
//   Claims:Contested:oib-57509775367             claims_contested
//   Claims:Secured:MortgageCap:zk-123:oib-...    claims_secured_mortgage
//   Estate:Cash:Distributions:Rank2              estate_distributions
//   Estate:Assets:RealEstate:zk-123              estate_assets
//   Estate:Receivables:oib-...                   estate_receivables
//   Estate:Costs:Admin | Estate:Costs:Litigation estate_costs
//   Historical:GL:BalanceSheet:<konto>           historical_gl (QUARANTINED)
//
// Only the four creditor-eligible domains may ever feed the creditor registry
// or creditor digest; `historical_gl` (kerum.pdf bruto bilanca / RDG) is
// quarantined and must never enter bankruptcy claims.

const { normalizePaymentRank } = require('./paymentRank');

const LEDGER_DOMAINS = Object.freeze({
    claims_bankruptcy: Object.freeze({
        accountRoot: 'Claims:Bankruptcy',
        creditorEligible: true,
        quarantined: false,
        description: 'Established/submitted bankruptcy claims (prijavljene / utvrđene / priznate tražbine, I./II. viši isplatni red).',
    }),
    claims_contested: Object.freeze({
        accountRoot: 'Claims:Contested',
        creditorEligible: true,
        quarantined: false,
        description: 'Contested claims (osporene tražbine) — tracked separately, never summed into established claims.',
    }),
    claims_secured_mortgage: Object.freeze({
        accountRoot: 'Claims:Secured:MortgageCap',
        creditorEligible: true,
        quarantined: false,
        description: 'Secured / mortgage encumbrance caps (razlučna / založna prava) — memo encumbrances, not unsecured claims.',
    }),
    estate_distributions: Object.freeze({
        accountRoot: 'Estate:Cash:Distributions',
        creditorEligible: true,
        quarantined: false,
        description: 'Distributions to creditors (diobe / diobeni popis / namirenja).',
    }),
    estate_assets: Object.freeze({
        accountRoot: 'Estate:Assets:RealEstate',
        creditorEligible: false,
        quarantined: false,
        description: 'Estate asset sales / valuations (unovčenje nekretnina) — never a creditor.',
    }),
    estate_receivables: Object.freeze({
        accountRoot: 'Estate:Receivables',
        creditorEligible: false,
        quarantined: false,
        description: 'Money owed TO the debtor (potraživanja dužnika) — never a bankruptcy creditor.',
    }),
    estate_costs: Object.freeze({
        accountRoot: 'Estate:Costs',
        creditorEligible: false,
        quarantined: false,
        description: 'Bankruptcy administration / litigation costs (troškovi postupka).',
    }),
    historical_gl: Object.freeze({
        accountRoot: 'Historical:GL',
        creditorEligible: false,
        quarantined: true,
        description: 'Historical general-ledger tables (bruto bilanca / RDG / sintetika / analitika) — QUARANTINED.',
    }),
    unclassified: Object.freeze({
        accountRoot: 'Unclassified',
        creditorEligible: false,
        quarantined: false,
        description: 'Facts that match no typed account — kept for provenance, never creditor-eligible.',
    }),
});

const CREDITOR_ELIGIBLE_DOMAINS = Object.freeze([
    'claims_bankruptcy',
    'claims_contested',
    'claims_secured_mortgage',
    'estate_distributions',
]);

function isCreditorEligibleDomain(domain) {
    return CREDITOR_ELIGIBLE_DOMAINS.includes(domain);
}

function isQuarantinedDomain(domain) {
    return Boolean(LEDGER_DOMAINS[domain]?.quarantined);
}

// ASCII-folded Croatian matching: lowercase + NFKD diacritic strip + đ→dj
// (đ does not decompose under NFKD).
function foldAscii(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/đ/g, 'dj')
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function cleanString(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
}

// Beancount-style account segment: folded, single-token.
function acctSegment(value) {
    const folded = foldAscii(value).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return folded || 'unknown';
}

const ZK_ULOZAK_RE = /(?:zk\.?\s*ul\.?|zemljisn\w*\s+knjig\w*\s+ulozak|ulozak)\s*(\d[\w/-]*)/i;
const KONTO_RE = /\bkonto\s*(\d{3,6}[a-z]?)\b/i;
const KONTO_LEADING_RE = /^(?:klasa\s+|grupa\s+)?(\d{3,5}[a-z]?)\b/;

const GL_STRONG_RE = /bruto\s+bilanc|neto\s+bilanc|\bsintetika\b|\banalitika\b|analiti[cč]ki\s+(?:konto|racun)|sinteti[cč]ki\s+(?:konto|racun)|glavna\s+knjiga|\bkonto\s*\d{3,5}\b|bilanca\s+stanja|racun\s+dobiti\s+i\s+gubitka|\brdg\b/;
const GL_PNL_RE = /\brdg\b|racun\s+dobiti|prihodi|rashodi|dobit|gubitak|\btroskovi\b/;
const GL_TABLE_KINDS = new Set(['balance_sheet_gl', 'pnl_rdg']);

const COSTS_LITIGATION_RE = /odvjetn|advokat|sudsk|parni[cč]n|\bspor\b|tuzb\w*|nagrad\w*\s+(?:odvjetnika|punomocnika)|pravn\w*\s+pomoc/;
const COSTS_RE = /tro[sš]kov\w*\s+(?:ste[cč]ajnog\s+postupka|ste[cč]ajne\s+mase|postupka)|tro[sš]kovi\s+ste[cč]aja|odvjetni[cč]ki\s+tro[sš]kovi|sudski\s+tro[sš]kovi|tro[sš]kovi\s+postupka/;

const ASSET_RE = /unov[cč]enj\w*\s+imovin\w*|prodaj\w*\s+nekretnin\w*|nekretnin\w*\s+prodan\w*|prodaja\s+imovine|drazb\w*\s+imovin\w*|prodaja\s+(?:zemljista|zemlji[sš]ta)/;
const ASSET_TABLE_KINDS = new Set(['asset_sales', 'valuation']);

const RECEIVABLE_RE = /potra[zž]ivan\w*\s+(?:od|prema|du[zž]nika)|du[zž]nikov\w*\s+potra[zž]ivan\w*|potra[zž]ivanj\w*\s+du[zž]nika|du[zž]nik\s+kao\s+vjerovnik/;

const CONTESTED_RE = /\bospor\w*(?:\s+\w+){0,3}?\s+tra[zž]bin\w*|\btra[zž]bin\w*(?:\s+\w+){0,3}?\s+osporen\w*|\bosporavanje\b/;
const SECURED_RE = /razlu[cč]n\w*|zalo[zž]n\w*|hipotekarn\w*|mortgage/;

const DISTRIBUTION_EVENT_TYPES = new Set(['dioba', 'djelomicna_dioba', 'zavrsna_dioba', 'diobeni_popis', 'distribucija', 'isplata', 'namirenje', 'djelomicno_namirenje']);
const DISTRIBUTION_RE = /\bdiob\w*\s*(?:popis|dioba|namirenje)|diobeni\s+popis|\bnamirenj\w*\b|djelomicn\w*\s+diob\w*|isplat\w*\s+(?:vjerovnik\w*|tra[zž]bin\w*)/;

const CLAIM_RE = /prijavljen\w*\s+tra[zž]bin\w*|utvr(?:dj|d|đ)en\w*\s+tra[zž]bin\w*|priznat\w*\s+tra[zž]bin\w*|tra[zž]bin\w*\s+(?:prijavljen\w*|utvr(?:dj|d|đ)en\w*|priznat\w*)|ispitan\w*\s+tra[zž]bin\w*|redni\s+broj\s+\d+\s*\|?\s*tra[zž]bin/;

function rankSegment(isplatniRed) {
    const info = normalizePaymentRank(typeof isplatniRed === 'string' ? isplatniRed : '');
    return (info && Number.isInteger(info.rank) && info.rank >= 2) ? 'Rank2' : 'Rank1';
}

function extractZkUlozak(...texts) {
    for (const text of texts) {
        const match = String(text || '').match(ZK_ULOZAK_RE);
        if (match) return match[1];
    }
    return null;
}

function extractKonto(...texts) {
    for (const text of texts) {
        const match = String(text || '').match(KONTO_RE) || String(text || '').trim().match(KONTO_LEADING_RE);
        if (match) return match[1];
    }
    return null;
}

function partySegment(fact, ...nameFields) {
    const canonical = cleanString(fact.canonicalPartyId);
    if (canonical) return acctSegment(canonical);
    for (const field of nameFields) {
        const value = cleanString(field);
        if (value) return acctSegment(value);
    }
    return 'unknown';
}

/**
 * Deterministically classify one ledger fact into the chart of accounts.
 *
 * @param {object} fact ledger row (kind, description, quote, tableKind,
 *   authorityLevel, amountRole, eventType, direction, isplatniRed, parties,
 *   canonicalPartyId, assetType, identifier, docLane, ...)
 * @param {object} [context] document-level signals ({ docLane, tableKind }).
 * @returns {{accountPath: string, ledgerDomain: string,
 *   isCreditorDomain: boolean, isQuarantined: boolean}}
 */
function classifyLedgerAccount(fact = {}, context = {}) {
    const tableKind = cleanString(fact.tableKind) || cleanString(context.tableKind) || null;
    const docLane = cleanString(fact.docLane) || cleanString(context.docLane) || null;
    const description = cleanString(fact.description) || '';
    const quote = cleanString(fact.quote) || '';
    const identifier = cleanString(fact.identifier) || '';
    const parties = fact.parties && typeof fact.parties === 'object' ? fact.parties : {};
    const payerName = cleanString(parties.payerName || fact.payerName);
    const recipientName = cleanString(parties.recipientName || fact.recipientName);
    const transferor = cleanString(parties.transferor || fact.transferor);
    const transferee = cleanString(parties.transferee || fact.transferee);
    const text = foldAscii([description, quote, identifier, payerName, recipientName].filter(Boolean).join(' '));
    const eventType = foldAscii(cleanString(fact.eventType) || '');
    const claimRegistryNumber = cleanString(fact.claimRegistryNumber);

    const finish = (ledgerDomain, accountPath) => ({
        accountPath,
        ledgerDomain,
        isCreditorDomain: isCreditorEligibleDomain(ledgerDomain),
        isQuarantined: isQuarantinedDomain(ledgerDomain),
    });

    // 1. Quarantined historical GL — checked first so kerum.pdf balance-sheet /
    //    RDG rows can never leak into bankruptcy claims regardless of other cues.
    if (GL_TABLE_KINDS.has(tableKind) || (GL_STRONG_RE.test(text) && tableKind !== 'creditor_schedule' && tableKind !== 'distribution_list')) {
        const konto = extractKonto(description, quote, identifier) || 'unknown';
        const glKind = (tableKind === 'pnl_rdg' || GL_PNL_RE.test(text)) && tableKind !== 'balance_sheet_gl' ? 'PnL' : 'BalanceSheet';
        return finish('historical_gl', `Historical:GL:${glKind}:${acctSegment(konto)}`);
    }

    // 2. Estate administration / litigation costs.
    if (tableKind === 'estate_costs' || (!tableKind && COSTS_RE.test(text))) {
        const kind = COSTS_LITIGATION_RE.test(text) ? 'Litigation' : 'Admin';
        return finish('estate_costs', `Estate:Costs:${kind}`);
    }

    // 3. Estate asset sales / valuations (unovčenje nekretnina).
    if (ASSET_TABLE_KINDS.has(tableKind) || (!tableKind && ASSET_RE.test(text))) {
        const zk = extractZkUlozak(identifier, description, quote) || 'unknown';
        return finish('estate_assets', `Estate:Assets:RealEstate:${acctSegment(zk)}`);
    }

    // 4. Debtor receivables — money owed TO the debtor (debtor is creditor).
    if (RECEIVABLE_RE.test(text) && tableKind !== 'creditor_schedule') {
        const counterparty = partySegment(fact, payerName, recipientName, transferor, transferee);
        return finish('estate_receivables', `Estate:Receivables:${counterparty}`);
    }

    // 5. Contested claims — separate account, never summed into established claims.
    if (CONTESTED_RE.test(text) || eventType === 'osporavanje') {
        const partyId = partySegment(fact, recipientName, payerName, transferee, transferor);
        return finish('claims_contested', `Claims:Contested:${partyId}`);
    }

    // 6. Secured / mortgage encumbrance caps — memo, not unsecured claims.
    if (SECURED_RE.test(text)) {
        const zk = extractZkUlozak(identifier, description, quote) || 'unknown';
        const partyId = partySegment(fact, recipientName, payerName, transferee, transferor);
        return finish('claims_secured_mortgage', `Claims:Secured:MortgageCap:${acctSegment(zk)}:${partyId}`);
    }

    // 7. Distributions (diobe / diobeni popis / namirenja). A creditor schedule
    //    row is never a distribution even if its quote mentions a diobeni popis.
    if (tableKind !== 'creditor_schedule'
        && (tableKind === 'distribution_list' || DISTRIBUTION_EVENT_TYPES.has(eventType) || (!tableKind && DISTRIBUTION_RE.test(text)))) {
        return finish('estate_distributions', `Estate:Cash:Distributions:${rankSegment(fact.isplatniRed)}`);
    }

    // 8. Established / submitted bankruptcy claims.
    if (tableKind === 'creditor_schedule' || claimRegistryNumber || CLAIM_RE.test(text)) {
        const partyId = partySegment(fact, recipientName, payerName, transferee, transferor);
        return finish('claims_bankruptcy', `Claims:Bankruptcy:${rankSegment(fact.isplatniRed)}:${partyId}`);
    }

    // 9. Fallback — provenance only.
    return finish('unclassified', `Unclassified:${acctSegment(fact.kind || 'fact')}`);
}

module.exports = {
    LEDGER_DOMAINS,
    CREDITOR_ELIGIBLE_DOMAINS,
    classifyLedgerAccount,
    isCreditorEligibleDomain,
    isQuarantinedDomain,
    foldAscii,
};
