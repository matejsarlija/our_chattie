'use strict';

// backend/court-analysis/reasoning/ledger/creditorDigest.js
//
// SINGLE SOURCE OF TRUTH for creditor realization (Wave 3 accounting engine,
// Items 17/19/21). The duplicated aggregation that used to live inline in
// evidencePackage.js is unified here: `buildCreditorDigest` (flow/fact-ledger
// rollups) and `computeActiveClaimTotalsByParty` (per-party active claim
// totals consumed by evidencePackage) share one bucketing + realization core.
//
// Accounting rules enforced here:
//  * Established creditor balances come STRICTLY from `*` postings
//    (`authorityLevel !== 'recital'`). `!` (`authorityLevel === 'recital'`)
//    amounts are surfaced separately as `recitalMentions` / `recitalOnlyCount`
//    and never inflate operative balances.
//  * Domain isolation: `Historical:GL` (ledgerDomain 'historical_gl' or
//    tableKind 'balance_sheet_gl' | 'pnl_rdg' or isQuarantined), and
//    `Estate:Receivables` / `Estate:Assets` rows are excluded from established
//    bankruptcy creditor totals; `Claims:Contested` and
//    `Claims:Secured:MortgageCap` are tracked separately (contestedTotalEur /
//    securedTotalEur) instead of polluting Rank I/II totals.
//  * Authoritative-source priority replaces Math.max(): an active
//    creditor_schedule beats an [IZREKA] court ruling, which beats a party
//    filing; within the same tier the latest-dated document wins, and only
//    same-tier same-date duplicates collapse to a single max (never a sum).
//  * Double-entry lot-tracked cession adjustments (claimLots.js): a ceded
//    claim is never counted under BOTH cedent and cesionar.

const { normalizePaymentRank } = require('./paymentRank');
const { parseDate } = require('../synthesis/timelineBuilder');
const { normalizeText } = require('../retrieval/indexer');
const {
    ACCOUNTING_TOTAL_LABEL_RE,
    NON_PARTY_ACCOUNT_LABEL_RE,
    SLASH_DATE_TAG_RE,
    isAccountingTotalLabel,
    isNonPartyAccountLabel,
    isRoleOnlyLabel,
    pickBestDisplayName,
} = require('./partyRegistry');

const DIGEST_NON_PARTY_FALLBACK_RE = /^(?:potra[zž]ivanj|dugor\.?\s*kr\.?|dugoro|kratkoro|grupa\s+\d+|prihodi|rashodi|gubici|odgo[dđ]eni|dug\.|dev\.|rezerv|obvez[ae]\s+(?:prema|za|po)|zemlji[sš]t[ea]\b|materijaln\w*\s+tro[sš]kov|zavr[sš]n[ae]\s+diob|unov[cč]enj[ae]\s+imovin)/i;
const EXCLUDED_DIGEST_AMOUNT_ROLES = new Set(['total', 'subtotal', 'cost', 'fee']);

// --- Ledger-domain classification (Worker A fields, graceful fallback) ----
const DOMAIN_EXCLUDED_FROM_ESTABLISHED = new Set([
    'historical_gl',
    'quarantined',
    'estate_receivables',
    'estate_assets',
    'non_creditor',
]);
const DOMAIN_CONTESTED = 'claims_contested';
const DOMAIN_SECURED = 'claims_secured_mortgage';

function classifyLedgerDomain(entry) {
    if (typeof entry?.ledgerDomain === 'string' && entry.ledgerDomain) return entry.ledgerDomain;
    if (entry?.isQuarantined === true) return 'quarantined';
    const tk = typeof entry?.tableKind === 'string' ? entry.tableKind : null;
    if (tk === 'balance_sheet_gl' || tk === 'pnl_rdg') return 'historical_gl';
    if (tk === 'creditor_schedule') return 'claims_bankruptcy';
    if (tk === 'distribution_list') return 'estate_distributions';
    if (tk === 'estate_costs') return 'estate_costs';
    if (tk === 'asset_sales' || tk === 'valuation') return 'estate_assets';
    if (tk === 'bank_statement') return 'estate_cash';
    if (entry?.isCreditorDomain === false) return 'non_creditor';
    return null;
}

// Authoritative-source priority tiers (higher wins):
//   3 = active creditor_schedule, 2 = [IZREKA] court ruling, 1 = party filing.
function sourceTierOf(entry, docLaneByDocId) {
    const docId = entry?.docId || entry?.sourceId || null;
    const lane = (docId && docLaneByDocId.get(docId)) || entry?.docLane || null;
    if (lane === 'creditor_schedule') return 3;
    if (lane === 'court_ruling') return 2;
    return 1;
}

function hasCreditorDigestData(digest) {
    return Boolean(
        digest
        && typeof digest === 'object'
        && ((Array.isArray(digest.byIsplatniRed) && digest.byIsplatniRed.length > 0)
            || (Array.isArray(digest.topCreditors) && digest.topCreditors.length > 0)),
    );
}

function ledgerRowToDigestEntry(row) {
    if (!row || typeof row !== 'object') return null;
    // Store-hydrated facts nest the extraction payload as raw.raw; accept both.
    let raw = row.raw && typeof row.raw === 'object' ? row.raw : {};
    if (raw.raw && typeof raw.raw === 'object') raw = raw.raw;
    const parties = (row.parties && typeof row.parties === 'object' && !Array.isArray(row.parties))
        ? row.parties
        : (raw.parties && typeof raw.parties === 'object' ? raw.parties : {});
    const docId = row.docId
        || row.doc?.docId
        || row.doc?.analysisId
        || raw.doc?.docId
        || raw.doc?.analysisId
        || row.sourceId
        || null;
    const filings = Array.isArray(row.filings)
        ? row.filings
        : (Array.isArray(raw.filings) ? raw.filings : undefined);

    return {
        id: row.id ?? null,
        kind: row.kind ?? null,
        description: row.description ?? null,
        value: row.value ?? null,
        valueEur: row.valueEur ?? null,
        date: row.date ?? null,
        currency: row.currency ?? null,
        direction: row.direction ?? null,
        amountRole: row.amountRole ?? null,
        eventType: row.eventType ?? null,
        authorityLevel: row.authorityLevel ?? raw.authorityLevel ?? null,
        tableKind: row.tableKind ?? raw.tableKind ?? null,
        ledgerDomain: row.ledgerDomain ?? raw.ledgerDomain ?? null,
        isQuarantined: row.isQuarantined ?? raw.isQuarantined ?? null,
        isCreditorDomain: row.isCreditorDomain ?? raw.isCreditorDomain ?? null,
        accountPath: row.accountPath ?? raw.accountPath ?? null,
        rowKind: row.rowKind ?? raw.rowKind ?? null,
        isplatniRed: row.isplatniRed ?? null,
        claimRegistryNumber: row.claimRegistryNumber ?? null,
        canonicalPartyId: row.canonicalPartyId ?? null,
        payerName: row.payerName ?? parties.payerName ?? null,
        payerOib: row.payerOib ?? parties.payerOib ?? null,
        payerCanonicalPartyId: row.payerCanonicalPartyId ?? parties.payerCanonicalPartyId ?? null,
        recipientName: row.recipientName ?? parties.recipientName ?? null,
        recipientOib: row.recipientOib ?? parties.recipientOib ?? null,
        recipientCanonicalPartyId: row.recipientCanonicalPartyId ?? parties.recipientCanonicalPartyId ?? null,
        transferor: row.transferor ?? parties.transferor ?? null,
        transferorOib: row.transferorOib ?? parties.transferorOib ?? null,
        transferee: row.transferee ?? parties.transferee ?? null,
        transfereeOib: row.transfereeOib ?? parties.transfereeOib ?? null,
        docId,
        sourceId: docId,
        sourceChunkId: row.sourceChunkId ?? null,
        ...(filings ? { filings } : {}),
    };
}

// Shared bucketing for one creditor's claim postings: per rank → per doc.
function makeCreditorBucket() {
    return {
        claimByRankDoc: new Map(), // rankLabel → Map(docKey → {sum, tier, dateTs, trackKey, isSchedule, seenCents:Set})
        paidByDoc: new Map(), // docKey → {sum, isSchedule, trackKey}
        paidByRankDoc: new Map(), // rankLabel → Map(docKey → {sum, trackKey})
        seenClaimCentKeys: new Set(),
        seenPaidCentKeys: new Set(),
        claimCount: 0,
        sightingDocs: new Set(),
    };
}

function rankLabelOf(entry) {
    const rankInfo = normalizePaymentRank(entry.isplatniRed);
    return rankInfo.label || (rankInfo.collective ? 'Niži isplatni redovi' : 'Neklasificirano');
}

/**
 * Authoritative-source priority realization for one (creditor, rank) pool of
 * per-document buckets. Replaces the old blanket Math.max(): pick the highest
 * source tier present (creditor_schedule > court_ruling > party filing), then
 * the latest document date within that tier, then collapse same-tier
 * same-date duplicates to a single max — never a sum across tiers or dates.
 */
function realizeClaimPool(byDocMap) {
    if (!byDocMap || byDocMap.size === 0) return 0;
    const buckets = [...byDocMap.values()];
    const maxTier = Math.max(...buckets.map((b) => b.tier || 1));
    const tierPool = buckets.filter((b) => (b.tier || 1) === maxTier);
    const dated = tierPool.filter((b) => b.dateTs !== null && Number.isFinite(b.dateTs));
    const datePool = dated.length > 0 ? dated : tierPool;
    const maxTs = datePool.reduce((acc, b) => Math.max(acc, Number.isFinite(b.dateTs) ? b.dateTs : -Infinity), -Infinity);
    const finalPool = datePool.filter((b) => (Number.isFinite(b.dateTs) ? b.dateTs : -Infinity) === maxTs);
    return Number(Math.max(...finalPool.map((b) => b.sum)).toFixed(2));
}

const rollupTrackBucket = (tk) => (
    /^(?:djelomicna_|zavrsna\||naknadna\|)/.test(String(tk || ''))
        ? tk
        : '__non_snapshot__'
);

// Paid/distribution realization keeps the snapshot-track semantics: max
// within each snapshot track (a re-stated tranche replaces its predecessor),
// summed across distinct distribution snapshots.
function realizePaidByDoc(byDocMap) {
    if (!byDocMap || byDocMap.size === 0) return 0;
    const maxByTrack = new Map();
    for (const item of byDocMap.values()) {
        const tk = rollupTrackBucket(item.trackKey);
        const prev = maxByTrack.get(tk) || 0;
        if (item.sum > prev) maxByTrack.set(tk, item.sum);
    }
    return Number([...maxByTrack.values()].reduce((acc, v) => acc + v, 0).toFixed(2));
}

// --- Cession (ustup) double-entry adjustments from the lot ledger ----------
function normalizePartyMatchKey(value) {
    if (!value) return null;
    const str = String(value);
    if (str.startsWith('oib:')) return str;
    if (str.startsWith('name:')) return str.slice(5);
    return normalizeText(str);
}

function computeCessionAdjustments(lots) {
    // cededOut: cedent party key → EUR ceded away (must leave the cedent's
    // established balance); cesionar side is covered by its own postings, so
    // the claim is never counted under BOTH cedent and cesionar.
    const cededOut = new Map();
    for (const lot of Array.isArray(lots) ? lots : []) {
        for (const transfer of Array.isArray(lot?.transfers) ? lot.transfers : []) {
            if (transfer?.direction !== 'out') continue;
            const key = normalizePartyMatchKey(transfer.cedentPartyId);
            if (!key || !Number.isFinite(transfer.amountEur)) continue;
            cededOut.set(key, (cededOut.get(key) || 0) + transfer.amountEur);
        }
    }
    return { cededOut };
}

function cededOutForCreditor(cededOut, partyId, creditorName, oib = null) {
    let total = 0;
    const keys = [];
    if (partyId) keys.push(String(partyId));
    if (oib) keys.push(`oib:${String(oib).replace(/\D/g, '')}`);
    if (creditorName) keys.push(normalizeText(creditorName));
    for (const key of keys) {
        const direct = cededOut.get(key);
        if (Number.isFinite(direct)) total += direct;
    }
    return total;
}

// Shared per-entry filtering used by both buildCreditorDigest and
// computeActiveClaimTotalsByParty. Returns 'skip' | 'recital' | 'contested' |
// 'secured' | 'ok' plus the resolved creditor key.
function classifyDigestEntry(entry, context) {
    const {
        docLaneByDocId,
        isEntryActive,
        canonicalById,
        queryDebtorOib,
    } = context;
    if (!entry || EXCLUDED_DIGEST_AMOUNT_ROLES.has(entry.amountRole) || entry.direction === 'rejected') return { verdict: 'skip' };
    if (entry.kind && entry.kind !== 'amount') return { verdict: 'skip' };
    if (!isEntryActive(entry)) return { verdict: 'skip' };

    const domain = classifyLedgerDomain(entry);
    if (domain && DOMAIN_EXCLUDED_FROM_ESTABLISHED.has(domain)) return { verdict: 'skip', domain };

    const partyId = entry.recipientCanonicalPartyId
        || (entry.canonicalPartyId && entry.payerCanonicalPartyId !== entry.canonicalPartyId ? entry.canonicalPartyId : null);
    const canonicalParty = partyId ? canonicalById.get(partyId) : null;
    let canonicalName = canonicalParty ? (canonicalParty.canonicalName || canonicalParty.name || null) : null;
    if (canonicalName && isRoleOnlyLabel(canonicalName) && Array.isArray(canonicalParty?.aliases) && canonicalParty.aliases.length > 0) {
        canonicalName = pickBestDisplayName(canonicalParty.aliases, canonicalName) || canonicalName;
    }
    const rawPartyName = entry.recipientName || entry.transferee || null;
    const creditorKey = partyId || rawPartyName || null;
    if (!creditorKey) return { verdict: 'skip', domain };

    const hasVerifiedOib = Boolean(canonicalParty?.oib || (partyId && String(partyId).startsWith('oib:')));
    if (!hasVerifiedOib) {
        const labelsToCheck = [canonicalName, rawPartyName].filter(Boolean);
        if (labelsToCheck.some((label) => (
            isAccountingTotalLabel?.(label)
            || isNonPartyAccountLabel?.(label)
            || SLASH_DATE_TAG_RE?.test(label)
            || ACCOUNTING_TOTAL_LABEL_RE.test(label)
            || NON_PARTY_ACCOUNT_LABEL_RE?.test(label)
            || DIGEST_NON_PARTY_FALLBACK_RE.test(label)
        ))) {
            return { verdict: 'skip', domain };
        }
    }
    if (entry.description && (
        ACCOUNTING_TOTAL_LABEL_RE.test(entry.description)
        || NON_PARTY_ACCOUNT_LABEL_RE?.test(entry.description)
    )) {
        return { verdict: 'skip', domain };
    }

    const entryOib = entry.recipientOib
        || entry.transfereeOib
        || canonicalParty?.oib
        || (partyId && String(partyId).startsWith('oib:') ? String(partyId).slice(4) : null);
    if (queryDebtorOib && (
        entryOib === queryDebtorOib
        || entry.canonicalPartyId === `oib:${queryDebtorOib}`
        || entry.recipientCanonicalPartyId === `oib:${queryDebtorOib}`
    )) {
        return { verdict: 'skip', domain };
    }

    // Exclude debtor-side receivables / asset lines where a third party is payer (not the debtor).
    if (entry.direction === 'potraživanje') {
        const payerIsThirdParty = queryDebtorOib && (
            (entry.payerOib && entry.payerOib !== queryDebtorOib)
            || (entry.payerCanonicalPartyId && entry.payerCanonicalPartyId !== `oib:${queryDebtorOib}`)
        );
        const looksLikeAssetLine = Boolean(
            NON_PARTY_ACCOUNT_LABEL_RE?.test(rawPartyName || '')
            || NON_PARTY_ACCOUNT_LABEL_RE?.test(entry.description || '')
            || DIGEST_NON_PARTY_FALLBACK_RE.test(rawPartyName || '')
            || DIGEST_NON_PARTY_FALLBACK_RE.test(entry.description || '')
        );
        if ((payerIsThirdParty && (!partyId || looksLikeAssetLine)) || (!canonicalName && looksLikeAssetLine)) {
            return { verdict: 'skip', domain };
        }
    }

    const val = Number.isFinite(entry.valueEur)
        ? entry.valueEur
        : ((!entry.currency || entry.currency === 'EUR') && Number.isFinite(entry.value) ? entry.value : null);
    if (!Number.isFinite(val) || val <= 0) return { verdict: 'skip', domain };

    const isPaid = entry.amountRole === 'paid' || entry.eventType === 'namirenje';
    const isClaim = !isPaid && (entry.amountRole === 'line_item' || entry.amountRole === 'principal');
    if (!isPaid && !isClaim) return { verdict: 'skip', domain };

    // Authority separation: recital ([OBRAZLOŽENJE]) mentions never enter
    // established operative balances.
    if (entry.authorityLevel === 'recital') {
        return { verdict: 'recital', domain, partyId, canonicalName, rawPartyName, creditorKey, entryOib, val, isPaid };
    }
    if (domain === DOMAIN_CONTESTED) {
        return { verdict: 'contested', domain, partyId, canonicalName, rawPartyName, creditorKey, entryOib, val, isPaid };
    }
    if (domain === DOMAIN_SECURED) {
        return { verdict: 'secured', domain, partyId, canonicalName, rawPartyName, creditorKey, entryOib, val, isPaid };
    }
    return { verdict: 'ok', domain, partyId, canonicalName, rawPartyName, creditorKey, entryOib, val, isPaid, isClaim };
}

function addClaimPosting(bucket, entry, docLaneByDocId, trackKeyByDocId) {
    const docId = entry.docId || entry.sourceId || null;
    const docKey = docId || '__nodoc__';
    const rankLabel = rankLabelOf(entry);
    const val = Number.isFinite(entry.valueEur)
        ? entry.valueEur
        : ((!entry.currency || entry.currency === 'EUR') && Number.isFinite(entry.value) ? entry.value : null);
    const regKey = entry.claimRegistryNumber ? String(entry.claimRegistryNumber).trim() : '';
    // Cent-level dedupe key is scoped to the document bucket: identical
    // (amount, registry) rows inside one document count once; across documents
    // they remain separate sightings resolved by source priority (never a
    // 4x multiplication, never a silent Nx sum).
    const centKey = `${Math.round(val * 100)}|${regKey}`;
    if (!bucket.claimByRankDoc.has(rankLabel)) bucket.claimByRankDoc.set(rankLabel, new Map());
    const byDoc = bucket.claimByRankDoc.get(rankLabel);
    if (!byDoc.has(docKey)) {
        const lane = (docId && docLaneByDocId.get(docId)) || entry.docLane || null;
        byDoc.set(docKey, {
            sum: 0,
            tier: sourceTierOf(entry, docLaneByDocId),
            dateTs: parseDate(entry.date),
            trackKey: (docId && trackKeyByDocId.get(docId)) || `doc:${docKey}`,
            isSchedule: lane === 'creditor_schedule',
            seenCents: new Set(),
        });
    }
    const slot = byDoc.get(docKey);
    if (!docId || !slot.seenCents.has(centKey)) {
        slot.seenCents.add(centKey);
        slot.sum += val;
    }
    bucket.claimCount += 1;
    if (docId) bucket.sightingDocs.add(docId);
}

function addPaidPosting(bucket, entry, docLaneByDocId, trackKeyByDocId) {
    const docId = entry.docId || entry.sourceId || null;
    const docKey = docId || '__nodoc__';
    const val = Number.isFinite(entry.valueEur)
        ? entry.valueEur
        : ((!entry.currency || entry.currency === 'EUR') && Number.isFinite(entry.value) ? entry.value : null);
    const regKey = entry.claimRegistryNumber ? String(entry.claimRegistryNumber).trim() : '';
    const centKey = `${docKey}|${Math.round(val * 100)}|${regKey}`;
    const lane = (docId && docLaneByDocId.get(docId)) || entry.docLane || null;
    const trackKey = (docId && trackKeyByDocId.get(docId)) || `doc:${docKey}`;
    if (!bucket.paidByDoc.has(docKey)) {
        bucket.paidByDoc.set(docKey, {
            sum: 0,
            isSchedule: lane === 'creditor_schedule',
            trackKey,
        });
    }
    const rankLabel = rankLabelOf(entry);
    if (!bucket.paidByRankDoc.has(rankLabel)) bucket.paidByRankDoc.set(rankLabel, new Map());
    const rankByDoc = bucket.paidByRankDoc.get(rankLabel);
    if (!rankByDoc.has(docKey)) {
        rankByDoc.set(docKey, { sum: 0, trackKey });
    }
    if (!docId || !bucket.seenPaidCentKeys.has(centKey)) {
        bucket.seenPaidCentKeys.add(centKey);
        bucket.paidByDoc.get(docKey).sum += val;
        rankByDoc.get(docKey).sum += val;
    }
    if (docId) bucket.sightingDocs.add(docId);
}

function buildCreditorDigest(pkg) {
    const rawFlows = Array.isArray(pkg?.flows?.entries) ? pkg.flows.entries : [];
    const hasUsableFlows = rawFlows.length > 0
        && pkg?.flows?.truncated !== true
        && rawFlows.some((e) => e && e.amountRole != null);
    const ledgerFallback = Array.isArray(pkg?.factLedger) && pkg.factLedger.length > 0
        ? pkg.factLedger.map(ledgerRowToDigestEntry).filter(Boolean)
        : null;
    const flows = hasUsableFlows ? rawFlows : (ledgerFallback || rawFlows);

    const canonicalParties = Array.isArray(pkg?.canonicalParties) ? pkg.canonicalParties : [];
    const canonicalById = new Map();
    for (const party of canonicalParties) {
        const pId = party?.canonicalPartyId || party?.partyId || null;
        if (pId) {
            canonicalById.set(pId, party);
        }
    }
    const activeFrontier = Array.isArray(pkg?.supersessionGraph?.activeFrontierDocIds)
        ? new Set(pkg.supersessionGraph.activeFrontierDocIds)
        : null;
    const trackKeyByDocId = new Map();
    for (const d of Array.isArray(pkg?.supersessionGraph?.documents) ? pkg.supersessionGraph.documents : []) {
        if (d?.docId) trackKeyByDocId.set(d.docId, d.trackKey || null);
    }
    const docLaneByDocId = new Map();
    for (const d of Array.isArray(pkg?.sourceDocuments) ? pkg.sourceDocuments : []) {
        if (d?.docId) docLaneByDocId.set(d.docId, d.docLane || null);
    }
    for (const a of Array.isArray(pkg?.analyses) ? pkg.analyses : []) {
        const aId = a?.docId || a?.id;
        if (aId && !docLaneByDocId.has(aId)) docLaneByDocId.set(aId, a.docLane || null);
    }
    const duznikParty = canonicalParties.find((p) => Array.isArray(p?.roles) && p.roles.includes('duznik') && p.oib);
    const queryDebtorOib = pkg?.query?.type === 'oib' && pkg?.query?.value
        ? String(pkg.query.value).trim()
        : (duznikParty?.oib || pkg?.identity?.participantOibs?.[0] || null);
    const isEntryActive = (entry) => {
        if (!activeFrontier || activeFrontier.size === 0) return true;
        const docId = entry.docId || entry.sourceId || null;
        if (docId && activeFrontier.has(docId)) return true;
        if (Array.isArray(entry.filings)) {
            return entry.filings.some((f) => {
                const fId = f?.docId || f?.sourceId || f?.analysisId || null;
                return fId && activeFrontier.has(fId);
            });
        }
        return !docId;
    };
    const context = { docLaneByDocId, isEntryActive, canonicalById, queryDebtorOib };

    const byCreditor = new Map();
    const recitalMentions = [];
    const contestedByCreditor = new Map();
    const securedByCreditor = new Map();
    const domainExclusionCounts = {};
    const cessionChains = Array.isArray(pkg?.reconciliation?.valueChanges)
        ? pkg.reconciliation.valueChanges.slice(0, 20).map((vc) => ({
            description: vc.description || null,
            linkage: vc.linkage || null,
            originalValue: vc.originalValue ?? null,
            latestValue: vc.latestValue ?? null,
            currency: vc.currency || null,
            discountPct: vc.discountPct ?? null,
        }))
        : [];

    const bumpDomain = (domain) => {
        if (domain) domainExclusionCounts[domain] = (domainExclusionCounts[domain] || 0) + 1;
    };

    for (const entry of flows) {
        const classified = classifyDigestEntry(entry, context);
        if (classified.verdict === 'skip') {
            bumpDomain(classified.domain);
            continue;
        }
        if (classified.verdict === 'recital') {
            // [OBRAZLOŽENJE] recital mention — surfaced, never added to totals.
            recitalMentions.push({
                creditor: classified.canonicalName || classified.rawPartyName || classified.creditorKey,
                canonicalPartyId: classified.partyId,
                oib: classified.entryOib || null,
                valueEur: Number(classified.val.toFixed(2)),
                isplatniRed: rankLabelOf(entry),
                docId: entry.docId || entry.sourceId || null,
                description: entry.description || null,
            });
            continue;
        }
        if (classified.verdict === 'contested' || classified.verdict === 'secured') {
            const bucketMap = classified.verdict === 'contested' ? contestedByCreditor : securedByCreditor;
            if (!bucketMap.has(classified.creditorKey)) {
                bucketMap.set(classified.creditorKey, {
                    creditor: classified.canonicalName || classified.rawPartyName || classified.creditorKey,
                    canonicalPartyId: classified.partyId,
                    oib: classified.entryOib || null,
                    isplatniRed: rankLabelOf(entry),
                    totalEur: 0,
                });
            }
            const c = bucketMap.get(classified.creditorKey);
            if (!classified.isPaid) c.totalEur = Number((c.totalEur + classified.val).toFixed(2));
            continue;
        }

        if (!byCreditor.has(classified.creditorKey)) {
            byCreditor.set(classified.creditorKey, {
                creditor: classified.canonicalName || classified.rawPartyName || classified.creditorKey,
                canonicalPartyId: classified.partyId,
                oib: classified.entryOib || null,
                isplatniRed: rankLabelOf(entry),
                sourceChunkId: entry.sourceChunkId || null,
                ...makeCreditorBucket(),
            });
        }
        const c = byCreditor.get(classified.creditorKey);
        if (!c.sourceChunkId && entry.sourceChunkId) c.sourceChunkId = entry.sourceChunkId;
        if (classified.canonicalName && c.creditor !== classified.canonicalName) {
            c.creditor = classified.canonicalName;
        } else if (classified.rawPartyName && (!c.creditor || c.creditor === c.canonicalPartyId || String(c.creditor).startsWith('oib:'))) {
            c.creditor = classified.rawPartyName;
        }
        if (classified.entryOib && !c.oib) c.oib = classified.entryOib;
        const rankLabel = rankLabelOf(entry);
        if (rankLabel !== 'Neklasificirano' && c.isplatniRed === 'Neklasificirano') {
            c.isplatniRed = rankLabel;
        }
        if (classified.isClaim) {
            addClaimPosting(c, entry, docLaneByDocId, trackKeyByDocId);
        } else {
            addPaidPosting(c, entry, docLaneByDocId, trackKeyByDocId);
        }
    }

    // Double-entry lot-tracked cession adjustments: subtract ceded-out amounts
    // from the cedent so a ceded claim is never counted under both parties.
    const { cededOut } = computeCessionAdjustments(pkg?.reconciliation?.claimLots);

    const byRank = new Map();
    const creditors = [];
    for (const c of byCreditor.values()) {
        const classifiedClaimRanks = [...c.claimByRankDoc.keys()].filter((k) => k !== 'Neklasificirano');
        // Neklasificirano rows only roll up when no classified rank exists —
        // otherwise they would double-count claims already realized under a
        // classified rank.
        const claimRankPool = classifiedClaimRanks.length > 0 ? classifiedClaimRanks : [...c.claimByRankDoc.keys()];
        let totalEur = Number(
            claimRankPool
                .reduce((acc, rKey) => acc + realizeClaimPool(c.claimByRankDoc.get(rKey)), 0)
                .toFixed(2),
        );
        const cededOutEur = cededOutForCreditor(cededOut, c.canonicalPartyId, c.creditor, c.oib);
        if (cededOutEur > 0) {
            totalEur = Number(Math.max(0, totalEur - cededOutEur).toFixed(2));
        }
        const paidEur = realizePaidByDoc(c.paidByDoc);
        creditors.push({
            creditor: c.creditor,
            canonicalPartyId: c.canonicalPartyId,
            oib: c.oib,
            isplatniRed: c.isplatniRed,
            totalEur,
            paidEur,
            ...(cededOutEur > 0 ? { cededOutEur: Number(cededOutEur.toFixed(2)) } : {}),
            claimCount: c.claimCount,
            sightingDocs: c.sightingDocs.size,
            ...(c.sourceChunkId ? { sourceChunkId: c.sourceChunkId } : {}),
        });

        const rankKeys = new Set([...c.claimByRankDoc.keys(), ...c.paidByRankDoc.keys()]);
        if (rankKeys.size === 0) rankKeys.add(c.isplatniRed);
        for (const rKey of rankKeys) {
            const rTotal = c.claimByRankDoc.has(rKey) ? realizeClaimPool(c.claimByRankDoc.get(rKey)) : 0;
            const rPaid = c.paidByRankDoc.has(rKey) ? realizePaidByDoc(c.paidByRankDoc.get(rKey)) : 0;
            if (!byRank.has(rKey)) {
                byRank.set(rKey, { isplatniRed: rKey, count: 0, totalEur: 0, paidEur: 0 });
            }
            const rankBucket = byRank.get(rKey);
            rankBucket.count += 1;
            rankBucket.totalEur = Number((rankBucket.totalEur + rTotal).toFixed(2));
            rankBucket.paidEur = Number((rankBucket.paidEur + rPaid).toFixed(2));
        }
    }

    const topCreditors = creditors
        .sort((a, b) => b.totalEur - a.totalEur || b.paidEur - a.paidEur)
        .slice(0, 25);

    const recitalOnlyCount = recitalMentions.filter((mention) => {
        const key = mention.canonicalPartyId || mention.creditor;
        return key ? !byCreditor.has(key) : true;
    }).length;

    const contestedCreditors = [...contestedByCreditor.values()]
        .sort((a, b) => b.totalEur - a.totalEur)
        .slice(0, 25);
    const securedCreditors = [...securedByCreditor.values()]
        .sort((a, b) => b.totalEur - a.totalEur)
        .slice(0, 25);
    const contestedTotalEur = Number(contestedCreditors.reduce((acc, c) => acc + c.totalEur, 0).toFixed(2));
    const securedTotalEur = Number(securedCreditors.reduce((acc, c) => acc + c.totalEur, 0).toFixed(2));

    const balanceAssertions = Array.isArray(pkg?.reconciliation?.balanceAssertions)
        ? pkg.reconciliation.balanceAssertions
        : [];
    const balanceAssertionSummary = {
        total: balanceAssertions.length,
        balanced: balanceAssertions.filter((a) => a?.status === 'balanced').length,
        deltaDetected: balanceAssertions.filter((a) => a?.status === 'delta_detected').length,
        unverifiable: balanceAssertions.filter((a) => a?.status === 'unverifiable').length,
    };

    return {
        byIsplatniRed: [...byRank.values()].sort((a, b) => b.totalEur - a.totalEur),
        topCreditors,
        cessionChains,
        recitalMentions: recitalMentions.slice(0, 25),
        recitalOnlyCount,
        contestedTotalEur,
        contestedCreditors,
        securedTotalEur,
        securedMortgageCapCreditors: securedCreditors,
        balanceAssertionSummary,
        padBaselineCount: Array.isArray(pkg?.reconciliation?.padBaselines) ? pkg.reconciliation.padBaselines.length : 0,
        unlinkedCessionCount: Array.isArray(pkg?.reconciliation?.unlinkedCessions) ? pkg.reconciliation.unlinkedCessions.length : 0,
        domainExclusionCounts,
    };
}

/**
 * Per-party active claim totals — the ONE realization core shared with
 * evidencePackage.js (replaces its inline duplicate aggregation).
 *
 * @param {object} args
 * @param {Array<object>} args.rows - factLedger rows (or digest entries).
 * @param {(name: string|null, oib: string|null) => string|null} [args.resolveRecipient]
 * @param {Array<string>} [args.activeFrontierDocIds]
 * @param {Map<string,string|null>} [args.docLaneByDocId]
 * @param {string|null} [args.queryDebtorOib] - debtor party gets 0.
 * @returns {Map<string, number>} canonicalPartyId → activeClaimTotalEur
 */
function computeActiveClaimTotalsByParty({
    rows,
    resolveRecipient = null,
    activeFrontierDocIds = null,
    docLaneByDocId = null,
    queryDebtorOib = null,
} = {}) {
    const laneMap = docLaneByDocId instanceof Map ? docLaneByDocId : new Map();
    const activeFrontierSet = Array.isArray(activeFrontierDocIds) && activeFrontierDocIds.length > 0
        ? new Set(activeFrontierDocIds)
        : null;
    const isRowInActiveFrontier = (row) => {
        if (!activeFrontierSet) return true;
        const docId = row.docId || row.sourceId || null;
        if (docId && activeFrontierSet.has(docId)) return true;
        if (Array.isArray(row.filings)) {
            return row.filings.some((f) => {
                const fId = f?.docId || f?.sourceId || f?.analysisId || null;
                return fId && activeFrontierSet.has(fId);
            });
        }
        return !docId;
    };
    const EXCLUDED_CLAIM_ROLES = new Set(['total', 'subtotal', 'cost', 'fee', 'paid']);

    const perParty = new Map(); // partyId → { claimByRankDoc }
    for (const rawRow of Array.isArray(rows) ? rows : []) {
        // Always normalize: factLedger rows carry party fields under
        // `parties`/`raw` (mapped to the top level), flow entries pass through.
        const row = ledgerRowToDigestEntry(rawRow);
        if (!row) continue;
        if (row.kind && row.kind !== 'amount') continue;
        if (!isRowInActiveFrontier(row)) continue;
        if (row.amountRole && EXCLUDED_CLAIM_ROLES.has(row.amountRole)) continue;
        if (!row.amountRole || (row.amountRole !== 'line_item' && row.amountRole !== 'principal')) continue;
        if (row.direction === 'rejected') continue;
        if (classifyLedgerDomain(row) && DOMAIN_EXCLUDED_FROM_ESTABLISHED.has(classifyLedgerDomain(row))) continue;
        if (row.authorityLevel === 'recital') continue;
        if (!Number.isFinite(row.valueEur) || row.valueEur <= 0) continue;

        const hasRecipient = Boolean(row.recipientName || row.recipientOib);
        const resolvedRecipientId = hasRecipient && resolveRecipient
            ? resolveRecipient(row.recipientName, row.recipientOib)
            : null;
        if (hasRecipient && resolveRecipient && resolvedRecipientId === null) continue;
        const creditorPartyId = resolvedRecipientId
            || row.recipientCanonicalPartyId
            || (row.canonicalPartyId && row.payerCanonicalPartyId !== row.canonicalPartyId ? row.canonicalPartyId : null);
        if (!creditorPartyId) continue;

        if (!perParty.has(creditorPartyId)) {
            perParty.set(creditorPartyId, makeCreditorBucket());
        }
        addClaimPosting(perParty.get(creditorPartyId), row, laneMap, new Map());
    }

    const totals = new Map();
    for (const [partyId, bucket] of perParty) {
        if (queryDebtorOib && (partyId === `oib:${queryDebtorOib}`)) {
            totals.set(partyId, 0);
            continue;
        }
        const classifiedKeys = [...bucket.claimByRankDoc.keys()].filter((k) => k !== 'Neklasificirano');
        const keysToSum = classifiedKeys.length > 0 ? classifiedKeys : [...bucket.claimByRankDoc.keys()];
        const totalSum = keysToSum.reduce((acc, rKey) => acc + realizeClaimPool(bucket.claimByRankDoc.get(rKey)), 0);
        totals.set(partyId, Number(totalSum.toFixed(2)));
    }
    return totals;
}

function hydrateCreditorDigestFromStore({ store, runId, evidencePackage = null } = {}) {
    if (!store || !runId) return null;
    const basePkg = evidencePackage && typeof evidencePackage === 'object' ? evidencePackage : {};

    const factsRes = typeof store.listRunFacts === 'function'
        ? store.listRunFacts({ runId, kind: 'amount', activeOnly: true, limit: 50000, offset: 0 })
        : null;
    const facts = Array.isArray(factsRes?.facts) ? factsRes.facts : [];

    const partiesRes = typeof store.listRunParties === 'function'
        ? store.listRunParties({ runId, limit: 5000, offset: 0 })
        : null;
    const canonicalParties = Array.isArray(partiesRes?.parties) && partiesRes.parties.length > 0
        ? partiesRes.parties.map((p) => ({
            ...p,
            canonicalPartyId: p.canonicalPartyId || p.partyId,
        }))
        : (Array.isArray(basePkg.canonicalParties) ? basePkg.canonicalParties : []);

    const docsRes = typeof store.listRunCatalogDocuments === 'function'
        ? store.listRunCatalogDocuments({ runId, limit: 5000, offset: 0 })
        : null;
    const catalogDocs = Array.isArray(docsRes?.documents) ? docsRes.documents : [];
    const sourceDocuments = catalogDocs.length > 0
        ? catalogDocs
        : (Array.isArray(basePkg.sourceDocuments) ? basePkg.sourceDocuments : []);
    const supersessionGraph = catalogDocs.length > 0
        ? {
            ...(basePkg.supersessionGraph || {}),
            activeFrontierDocIds: catalogDocs.filter((d) => d.isActiveHead).map((d) => d.docId),
            documents: catalogDocs,
        }
        : basePkg.supersessionGraph;

    if (facts.length === 0) {
        if (Array.isArray(basePkg.factLedger) && basePkg.factLedger.length > 0) {
            const digest = buildCreditorDigest({
                ...basePkg,
                canonicalParties,
                sourceDocuments,
                supersessionGraph,
            });
            return hasCreditorDigestData(digest) ? digest : null;
        }
        return null;
    }

    const digest = buildCreditorDigest({
        ...basePkg,
        canonicalParties,
        sourceDocuments,
        supersessionGraph,
        factLedger: facts,
        flows: { entries: [], truncated: true },
    });
    return hasCreditorDigestData(digest) ? digest : null;
}

module.exports = {
    buildCreditorDigest,
    hasCreditorDigestData,
    hydrateCreditorDigestFromStore,
    computeActiveClaimTotalsByParty,
    ledgerRowToDigestEntry,
    classifyLedgerDomain,
    sourceTierOf,
    realizeClaimPool,
    computeCessionAdjustments,
};
