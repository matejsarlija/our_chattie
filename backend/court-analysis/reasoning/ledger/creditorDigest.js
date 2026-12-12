'use strict';

const { normalizePaymentRank } = require('./paymentRank');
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
    const raw = row.raw && typeof row.raw === 'object' ? row.raw : {};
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
        currency: row.currency ?? null,
        direction: row.direction ?? null,
        amountRole: row.amountRole ?? null,
        eventType: row.eventType ?? null,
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
    const byCreditor = new Map();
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

    for (const entry of flows) {
        if (!entry || EXCLUDED_DIGEST_AMOUNT_ROLES.has(entry.amountRole) || entry.direction === 'rejected') continue;
        if (entry.kind && entry.kind !== 'amount') continue;
        const docId = entry.docId || entry.sourceId || null;
        if (!isEntryActive(entry)) continue;

        const partyId = entry.recipientCanonicalPartyId
            || (entry.canonicalPartyId && entry.payerCanonicalPartyId !== entry.canonicalPartyId ? entry.canonicalPartyId : null);
        const canonicalParty = partyId ? canonicalById.get(partyId) : null;
        let canonicalName = canonicalParty ? (canonicalParty.canonicalName || canonicalParty.name || null) : null;
        if (canonicalName && isRoleOnlyLabel(canonicalName) && Array.isArray(canonicalParty?.aliases) && canonicalParty.aliases.length > 0) {
            canonicalName = pickBestDisplayName(canonicalParty.aliases, canonicalName) || canonicalName;
        }
        const rawPartyName = entry.recipientName || entry.transferee || null;
        const creditorKey = partyId || rawPartyName || null;
        if (!creditorKey) continue;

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
                continue;
            }
        }
        if (entry.description && (
            ACCOUNTING_TOTAL_LABEL_RE.test(entry.description)
            || NON_PARTY_ACCOUNT_LABEL_RE?.test(entry.description)
        )) {
            continue;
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
            continue;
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
                continue;
            }
        }

        const val = Number.isFinite(entry.valueEur)
            ? entry.valueEur
            : ((!entry.currency || entry.currency === 'EUR') && Number.isFinite(entry.value) ? entry.value : null);
        if (!Number.isFinite(val) || val <= 0) continue;

        const isPaid = entry.amountRole === 'paid' || entry.eventType === 'namirenje';
        const isClaim = !isPaid && (entry.amountRole === 'line_item' || entry.amountRole === 'principal');
        if (!isPaid && !isClaim) continue;

        const rankInfo = normalizePaymentRank(entry.isplatniRed);
        const rankLabel = rankInfo.label || (rankInfo.collective ? 'Niži isplatni redovi' : 'Neklasificirano');
        const displayName = canonicalName || rawPartyName || creditorKey;

        if (!byCreditor.has(creditorKey)) {
            byCreditor.set(creditorKey, {
                creditor: displayName,
                canonicalPartyId: partyId,
                oib: entryOib || null,
                isplatniRed: rankLabel,
                claimByDoc: new Map(),
                paidByDoc: new Map(),
                claimByRankDoc: new Map(),
                paidByRankDoc: new Map(),
                seenClaimCentKeys: new Set(),
                seenPaidCentKeys: new Set(),
                sourceChunkId: entry.sourceChunkId || null,
                claimCount: 0,
                sightingDocs: new Set(),
            });
        }
        const c = byCreditor.get(creditorKey);
        if (!c.sourceChunkId && entry.sourceChunkId) c.sourceChunkId = entry.sourceChunkId;
        if (canonicalName && c.creditor !== canonicalName) {
            c.creditor = canonicalName;
        } else if (rawPartyName && (!c.creditor || c.creditor === c.canonicalPartyId || String(c.creditor).startsWith('oib:'))) {
            c.creditor = rawPartyName;
        }
        if (entryOib && !c.oib) c.oib = entryOib;
        if (rankLabel !== 'Neklasificirano' && c.isplatniRed === 'Neklasificirano') {
            c.isplatniRed = rankLabel;
        }
        const docKey = docId || '__nodoc__';
        const regKey = entry.claimRegistryNumber ? String(entry.claimRegistryNumber).trim() : '';
        const centKey = `${docKey}|${Math.round(val * 100)}|${regKey}`;
        const isSchedule = Boolean(docId && docLaneByDocId.get(docId) === 'creditor_schedule');
        const trackKey = (docId && trackKeyByDocId.get(docId)) || `doc:${docKey}`;
        const addBucketAmount = (map, dKey, amount) => {
            if (!map.has(dKey)) map.set(dKey, { sum: 0, isSchedule, trackKey });
            map.get(dKey).sum += amount;
        };
        if (isClaim) {
            if (!docId || !c.seenClaimCentKeys.has(centKey)) {
                c.seenClaimCentKeys.add(centKey);
                addBucketAmount(c.claimByDoc, docKey, val);
                if (!c.claimByRankDoc.has(rankLabel)) c.claimByRankDoc.set(rankLabel, new Map());
                addBucketAmount(c.claimByRankDoc.get(rankLabel), docKey, val);
            }
            c.claimCount += 1;
        } else if (isPaid) {
            if (!docId || !c.seenPaidCentKeys.has(centKey)) {
                c.seenPaidCentKeys.add(centKey);
                addBucketAmount(c.paidByDoc, docKey, val);
                if (!c.paidByRankDoc.has(rankLabel)) c.paidByRankDoc.set(rankLabel, new Map());
                addBucketAmount(c.paidByRankDoc.get(rankLabel), docKey, val);
            }
        }
        if (docId) c.sightingDocs.add(docId);
    }

    const rollupTrackBucket = (tk) => (
        /^(?:djelomicna_|zavrsna\||naknadna\|)/.test(String(tk || ''))
            ? tk
            : '__non_snapshot__'
    );
    const sumMapByTrack = (byDocMap, { preferSchedule = false, sumAcrossSnapshotTracks = false } = {}) => {
        if (!byDocMap || byDocMap.size === 0) return 0;
        const entries = [...byDocMap.values()];
        const scheduleEntries = preferSchedule ? entries.filter((item) => item.isSchedule) : [];
        const pool = scheduleEntries.length > 0 ? scheduleEntries : entries;
        if (!sumAcrossSnapshotTracks) {
            return Number(Math.max(...pool.map((item) => item.sum)).toFixed(2));
        }
        const maxByTrack = new Map();
        for (const item of pool) {
            const tk = rollupTrackBucket(item.trackKey);
            const prev = maxByTrack.get(tk) || 0;
            if (item.sum > prev) maxByTrack.set(tk, item.sum);
        }
        return Number([...maxByTrack.values()].reduce((acc, v) => acc + v, 0).toFixed(2));
    };

    const byRank = new Map();
    const creditors = [];
    for (const c of byCreditor.values()) {
        const rankKeys = new Set([...c.claimByRankDoc.keys(), ...c.paidByRankDoc.keys()]);
        if (rankKeys.size === 0) rankKeys.add(c.isplatniRed);
        const classifiedClaimRanks = [...c.claimByRankDoc.keys()].filter((k) => k !== 'Neklasificirano');
        const claimRankPool = classifiedClaimRanks.length > 0 ? classifiedClaimRanks : [...c.claimByRankDoc.keys()];
        const totalEur = Number(
            claimRankPool
                .reduce((acc, rKey) => acc + sumMapByTrack(c.claimByRankDoc.get(rKey), { preferSchedule: true, sumAcrossSnapshotTracks: false }), 0)
                .toFixed(2),
        );
        const paidEur = sumMapByTrack(c.paidByDoc, { preferSchedule: false, sumAcrossSnapshotTracks: true });
        creditors.push({
            creditor: c.creditor,
            canonicalPartyId: c.canonicalPartyId,
            oib: c.oib,
            isplatniRed: c.isplatniRed,
            totalEur,
            paidEur,
            claimCount: c.claimCount,
            sightingDocs: c.sightingDocs.size,
            ...(c.sourceChunkId ? { sourceChunkId: c.sourceChunkId } : {}),
        });

        for (const rKey of rankKeys) {
            const rTotal = sumMapByTrack(c.claimByRankDoc.get(rKey), { preferSchedule: true, sumAcrossSnapshotTracks: false });
            const rPaid = sumMapByTrack(c.paidByRankDoc.get(rKey), { preferSchedule: false, sumAcrossSnapshotTracks: true });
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

    return {
        byIsplatniRed: [...byRank.values()].sort((a, b) => b.totalEur - a.totalEur),
        topCreditors,
        cessionChains,
    };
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
};
