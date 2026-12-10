const { normalizeReasoningEvidence } = require('./synthesizer');
const { normalizeText } = require('../retrieval/indexer');
const { normalizePaymentRank } = require('../ledger/paymentRank');
const { ACCOUNTING_TOTAL_LABEL_RE, NON_PARTY_ACCOUNT_LABEL_RE, isAccountingTotalLabel } = require('../ledger/partyRegistry');

const DIGEST_NON_PARTY_FALLBACK_RE = /^(?:potra[zž]ivanj|dugoro|kratkoro|grupa\s+\d+|prihodi|rashodi|gubici|odgo[dđ]eni|dug\.|dev\.|rezerv)/i;
const EXCLUDED_DIGEST_AMOUNT_ROLES = new Set(['total', 'subtotal', 'cost', 'fee']);

// --- RLM Symbolic Case Environment synthesis budget (64,000 chars) ----------
// 25% protected floor for ledger-driven FTS5 BM25 ground-truth excerpts (never evicted)
// 35% thread rollups + pre-computed conflicts + outcomes/parties
// 25% chronological unthreaded claims (spreadItems)
// 15% milestone timeline
const FULL_CLAIM_LIMIT = 12;
const DIGEST_SUMMARY_CHARS = 280;
const SYNTHESIS_INPUT_CHAR_BUDGET = 64000;
const PROTECTED_BM25_BUDGET = Math.floor(SYNTHESIS_INPUT_CHAR_BUDGET * 0.25); // 16,000 chars
const CLAIM_WRAPPER_OVERHEAD_CHARS = 48; // "- [C123] [2025-01-01] ... (Confidence: medium)\n"

function isChunkMatch(match) {
    return match?.metadata?.sourceType === 'chunk';
}

function isSelectedClusterMatch(match, clusterId) {
    const matchCaseNumber = match?.metadata?.caseNumber;
    return !clusterId || !matchCaseNumber || matchCaseNumber === clusterId;
}

function iterResults(retrieval) {
    return Array.isArray(retrieval?.results) ? retrieval.results : [];
}

/**
 * Builds the set of "cited" identifiers from surviving GROUND-TRUTH CHUNK
 * matches anchored on docId / sourceEntryIndex / sourceId (avoiding bare
 * fileName collisions like Podnesak.pdf).
 */
function buildCitedIdentifiers(retrieval) {
    const docIds = new Set();
    const entryKeys = new Set();
    const sourceIds = new Set();
    const legacyFileNames = new Set();
    for (const result of iterResults(retrieval)) {
        for (const match of result.matches || []) {
            if (!isChunkMatch(match)) continue;
            const docId = match?.docId || match?.metadata?.docId;
            if (docId) docIds.add(String(docId).trim().toLowerCase());
            const entryIndex = match?.sourceEntryIndex ?? match?.metadata?.sourceEntryIndex;
            const fileName = match?.metadata?.fileName || match?.fileName;
            if (Number.isInteger(entryIndex)) {
                entryKeys.add(`${entryIndex}::${normalizeText(fileName || '')}`);
            } else if (!docId && fileName) {
                legacyFileNames.add(normalizeText(fileName));
            }
            if (match?.sourceId) sourceIds.add(match.sourceId);
        }
    }
    return { docIds, entryKeys, sourceIds, legacyFileNames };
}

function buildRetrievedEvidenceClaims(retrieval, clusterEvidencePackage) {
    const clusterId = clusterEvidencePackage?.clusterId;

    return (retrieval?.results || []).flatMap((result, resultIndex) => (
        (result.matches || [])
            .filter((match) => isSelectedClusterMatch(match, clusterId))
            .map((match, matchIndex) => ({
                id: `retrieved-${result.query?.id || resultIndex + 1}-${matchIndex + 1}`,
                text: `Relevantni izvor (${result.query?.purpose || result.query?.id || 'retrieval'}): ${match.text}`,
                confidence: 'medium',
                evidence: [{
                    sourceId: match.sourceId || `retrieved-${resultIndex + 1}-${matchIndex + 1}`,
                    ...(match.docId || match.metadata?.docId ? { docId: match.docId || match.metadata?.docId } : {}),
                    ...(Number.isInteger(match.sourceEntryIndex ?? match.metadata?.sourceEntryIndex)
                        ? { sourceEntryIndex: match.sourceEntryIndex ?? match.metadata?.sourceEntryIndex }
                        : {}),
                    ...(Array.isArray(match.metadata?.sourcePages) ? { sourcePages: match.metadata.sourcePages } : {}),
                    text: match.text,
                    retrievalScore: match.score,
                    retrievalReasons: match.reasons || [],
                    lexicalRank: match.lexicalRank ?? null,
                    metadata: match.metadata || null
                }]
            }))
    ));
}

function claimPrimarySource(claim) {
    return claim.evidence?.[0] || null;
}

function isClaimCited(claim, cited) {
    const source = claimPrimarySource(claim);
    if (!source) return false;
    const docId = source.docId || source.metadata?.docId;
    if (docId && cited.docIds.has(String(docId).trim().toLowerCase())) return true;
    const entryIndex = source.sourceEntryIndex ?? source.metadata?.sourceEntryIndex;
    const fileName = source.metadata?.fileName;
    if (Number.isInteger(entryIndex) && cited.entryKeys.has(`${entryIndex}::${normalizeText(fileName || '')}`)) {
        return true;
    }
    if (source.sourceId && cited.sourceIds.has(source.sourceId)) return true;
    if (!docId && !Number.isInteger(entryIndex) && fileName && cited.legacyFileNames.has(normalizeText(fileName))) {
        return true;
    }

    const sourceText = normalizeText(source.text || '');
    if (!sourceText) return false;
    for (const result of iterResults(cited.retrievalRef)) {
        for (const match of result.matches || []) {
            if (!isChunkMatch(match)) continue;
            const matchText = normalizeText(match.text || '');
            if (!matchText) continue;
            if (matchText.includes(sourceText.slice(0, 120)) || sourceText.includes(matchText.slice(0, 120))) {
                return true;
            }
        }
    }
    return false;
}

function truncateDigest(text, chars = DIGEST_SUMMARY_CHARS) {
    const flat = String(text || '');
    return flat.length <= chars ? flat : `${flat.slice(0, chars).trimEnd()}…`;
}

function buildCreditorDigest(pkg) {
    const flows = Array.isArray(pkg?.flows?.entries) ? pkg.flows.entries : [];
    const canonicalParties = Array.isArray(pkg?.canonicalParties) ? pkg.canonicalParties : [];
    const canonicalById = new Map();
    for (const party of canonicalParties) {
        if (party?.canonicalPartyId) {
            canonicalById.set(party.canonicalPartyId, party);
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
        const canonicalName = canonicalParty ? (canonicalParty.canonicalName || canonicalParty.name || null) : null;
        const rawPartyName = entry.recipientName || entry.transferee || null;
        const creditorKey = partyId || rawPartyName || null;
        if (!creditorKey) continue;

        if (!partyId && (
            isAccountingTotalLabel?.(rawPartyName)
            || ACCOUNTING_TOTAL_LABEL_RE.test(rawPartyName || '')
            || NON_PARTY_ACCOUNT_LABEL_RE?.test(rawPartyName || '')
            || DIGEST_NON_PARTY_FALLBACK_RE.test(rawPartyName || '')
        )) {
            continue;
        }
        if (!canonicalName && rawPartyName && (
            ACCOUNTING_TOTAL_LABEL_RE.test(rawPartyName)
            || NON_PARTY_ACCOUNT_LABEL_RE?.test(rawPartyName)
        )) {
            continue;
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

function buildProceduralOutcomesDigest(pkg) {
    const analyses = Array.isArray(pkg?.analyses) ? pkg.analyses : [];
    const outcomeCounts = {};
    const milestoneEvents = [];
    for (const analysis of analyses) {
        if (analysis?.decisionOutcome) {
            outcomeCounts[analysis.decisionOutcome] = (outcomeCounts[analysis.decisionOutcome] || 0) + 1;
        }
        for (const ev of Array.isArray(analysis?.proceduralEvents) ? analysis.proceduralEvents : []) {
            if (!ev || typeof ev !== 'object') continue;
            milestoneEvents.push({
                date: ev.date || analysis.decisionDate || analysis.entryDate || null,
                eventType: ev.eventType || 'decision',
                instance: ev.instance || null,
                outcome: ev.outcome || null,
                filingReference: ev.filingReference || analysis.caseNumber || null,
                description: ev.description || null,
                docId: analysis.docId || analysis.id || null,
                fileName: analysis.fileName || null,
            });
        }
    }
    return {
        outcomeCounts,
        milestoneEvents: milestoneEvents.slice(0, 30),
    };
}

function buildSupplementalClaims(pkg, proceduralOutcomes) {
    const extra = [];
    const analyses = Array.isArray(pkg?.analyses) ? pkg.analyses : [];

    analyses.forEach((analysis, idx) => {
        if (analysis?.decisionOutcome) {
            extra.push({
                id: `outcome-${idx + 1}`,
                text: `Ishod odluke (${analysis.fileName || analysis.caseNumber || 'dokument'}): ${analysis.decisionOutcome}${analysis.decisionDate ? ` (${analysis.decisionDate})` : ''}.`,
                confidence: 'high',
                evidence: [{
                    sourceId: analysis.docId || analysis.id || `outcome-${idx + 1}`,
                    docId: analysis.docId || null,
                    text: analysis.summary || analysis.decisionOutcome,
                    metadata: {
                        sourceType: 'outcome',
                        fileName: analysis.fileName || null,
                        date: analysis.decisionDate || analysis.entryDate || null,
                        sourceEntryIndex: analysis.sourceEntryIndex ?? null,
                    },
                }],
            });
        }
    });

    proceduralOutcomes.milestoneEvents.forEach((ev, idx) => {
        extra.push({
            id: `procedural-${idx + 1}`,
            text: `Postupovni događaj [${ev.eventType}${ev.outcome ? ` / ${ev.outcome}` : ''}]${ev.instance ? ` (${ev.instance})` : ''}: ${ev.description || ev.filingReference || 'odluka'}.`,
            confidence: 'high',
            evidence: [{
                sourceId: ev.docId || `procedural-${idx + 1}`,
                docId: ev.docId || null,
                text: ev.description || ev.filingReference || '',
                metadata: {
                    sourceType: 'procedural',
                    fileName: ev.fileName || null,
                    date: ev.date || null,
                },
            }],
        });
    });

    const parties = Array.isArray(pkg?.canonicalParties) ? pkg.canonicalParties : [];
    parties.slice(0, 20).forEach((party, idx) => {
        extra.push({
            id: `party-${idx + 1}`,
            text: `Stranka ${party.name}${party.oib ? ` (OIB: ${party.oib})` : ''}${party.roles?.length ? ` — uloge: ${party.roles.join(', ')}` : ''} [${party.documentCount || 1} dok.].`,
            confidence: 'high',
            evidence: [{
                sourceId: party.canonicalPartyId || `party-${idx + 1}`,
                text: party.name,
                metadata: { sourceType: 'party' },
            }],
        });
    });

    return extra;
}

function claimRenderedLength(claim) {
    return String(claim?.text || '').length + CLAIM_WRAPPER_OVERHEAD_CHARS;
}

function spreadClaimsSlice(items, limit) {
    if (items.length <= limit) return items;
    if (limit <= 1) return [items[0]];
    return Array.from({ length: limit }, (_, index) => (
        items[Math.round(index * (items.length - 1) / (limit - 1))]
    ));
}

/**
 * Applies budget tiers with a 25% protected FTS5 BM25 floor and wrapper-aware
 * 64,000-char accounting.
 */
function applyBudgetTiers(claims, retrieval) {
    const cited = buildCitedIdentifiers(retrieval);
    cited.retrievalRef = retrieval;
    const decorated = claims.map((claim) => {
        const id = String(claim.id || '');
        const groundedMeta = claimPrimarySource(claim)?.metadata?.grounded;
        if ((id.startsWith('money-flow') || id.startsWith('property-flow')) && groundedMeta === false) {
            return { claim, tier: 'digest' };
        }
        if (id.startsWith('retrieved-')) return { claim, tier: 'protected-bm25' };
        if (id.startsWith('money-flow') || id.startsWith('property-flow') || id.startsWith('property-value-change') || id.startsWith('value-change-')) {
            return { claim, tier: 'full' };
        }
        if (id.startsWith('procedural-') || id.startsWith('outcome-') || id.startsWith('party-')) {
            return { claim, tier: 'full' };
        }
        if (id.startsWith('analysis-') || claimPrimarySource(claim)?.metadata?.sourceType === 'analysis') {
            return { claim, tier: isClaimCited(claim, cited) ? 'full-cited' : 'digest' };
        }
        return { claim, tier: 'full' };
    });

    const citedIndexes = decorated
        .map((entry, index) => entry.tier === 'full-cited' ? index : -1)
        .filter((index) => index >= 0);
    if (citedIndexes.length > FULL_CLAIM_LIMIT) {
        const keepIndexes = new Set();
        for (let slot = 0; slot < FULL_CLAIM_LIMIT; slot += 1) {
            const candidatePosition = FULL_CLAIM_LIMIT === 1
                ? 0
                : Math.round(slot * (citedIndexes.length - 1) / (FULL_CLAIM_LIMIT - 1));
            keepIndexes.add(citedIndexes[candidatePosition]);
        }
        for (const index of citedIndexes) {
            if (!keepIndexes.has(index)) decorated[index].tier = 'digest';
        }
    }

    let sized = decorated.map(({ claim, tier }) => (
        tier === 'digest'
            ? { ...claim, text: truncateDigest(claim.text), digest: true }
            : claim
    ));

    let total = 0;
    let bm25Total = 0;
    for (const claim of sized) {
        const len = claimRenderedLength(claim);
        total += len;
        if (String(claim.id || '').startsWith('retrieved-')) bm25Total += len;
    }

    if (total > SYNTHESIS_INPUT_CHAR_BUDGET) {
        total = 0;
        bm25Total = 0;
        sized = sized.map((claim) => {
            const next = claim.digest ? { ...claim, text: truncateDigest(claim.text, 120), digest: true } : claim;
            const len = claimRenderedLength(next);
            total += len;
            if (String(next.id || '').startsWith('retrieved-')) bm25Total += len;
            return next;
        });
    }

    // Evict non-BM25 claims first in O(N) backward passes so the 25% BM25 floor is never evicted by flow rows.
    if (total > SYNTHESIS_INPUT_CHAR_BUDGET) {
        const evicted = new Set();
        for (let i = sized.length - 1; i >= 0 && total > SYNTHESIS_INPUT_CHAR_BUDGET; i -= 1) {
            if (String(sized[i].id || '').startsWith('retrieved-')) continue;
            evicted.add(i);
            total -= claimRenderedLength(sized[i]);
        }
        for (let i = sized.length - 1; i >= 0 && total > SYNTHESIS_INPUT_CHAR_BUDGET && bm25Total > PROTECTED_BM25_BUDGET; i -= 1) {
            if (evicted.has(i) || !String(sized[i].id || '').startsWith('retrieved-')) continue;
            const len = claimRenderedLength(sized[i]);
            evicted.add(i);
            total -= len;
            bm25Total -= len;
        }
        if (evicted.size > 0) {
            sized = sized.filter((_, index) => !evicted.has(index));
        }
    }

    return sized;
}

function buildSynthesisInput(clusterEvidencePackage, retrieval) {
    const normalizedEvidence = normalizeReasoningEvidence(clusterEvidencePackage);
    const creditorDigest = buildCreditorDigest(clusterEvidencePackage);
    const proceduralOutcomes = buildProceduralOutcomesDigest(clusterEvidencePackage);

    // Drop mechanical document-* inventory items before merging
    const baseClaims = (normalizedEvidence?.claims || []).filter((c) => !String(c?.id || '').startsWith('document-'));
    const supplementalClaims = buildSupplementalClaims(clusterEvidencePackage, proceduralOutcomes);
    const retrievedClaims = buildRetrievedEvidenceClaims(retrieval, clusterEvidencePackage);

    const mergedClaims = applyBudgetTiers(
        [...baseClaims, ...supplementalClaims, ...retrievedClaims],
        retrieval
    );

    const timelineBudget = Math.floor(SYNTHESIS_INPUT_CHAR_BUDGET * 0.15);
    const rawTimeline = normalizedEvidence?.timeline || [];
    const boundedTimeline = rawTimeline.length > 40 ? spreadClaimsSlice(rawTimeline, 40) : rawTimeline;
    let timelineChars = 0;
    const finalTimeline = [];
    for (const item of boundedTimeline) {
        const len = String(item?.description || '').length + 24;
        if (timelineChars + len > timelineBudget && finalTimeline.length > 0) break;
        timelineChars += len;
        finalTimeline.push(item);
    }

    return {
        ...(normalizedEvidence || {}),
        timeline: finalTimeline,
        claims: mergedClaims,
        creditorDigest,
        proceduralOutcomes,
        meta: {
            ...(normalizedEvidence?.meta || {}),
            creditorDigest,
            proceduralOutcomes,
            retrieval
        }
    };
}

function appendContextClaims(flatClaims, contextClaims) {
    return [
        ...(Array.isArray(flatClaims) ? flatClaims : []),
        ...(Array.isArray(contextClaims) ? contextClaims : []),
    ];
}

module.exports = {
    buildSynthesisInput,
    buildRetrievedEvidenceClaims,
    buildCreditorDigest,
    buildProceduralOutcomesDigest,
    appendContextClaims,
    SYNTHESIS_INPUT_CHAR_BUDGET,
    PROTECTED_BM25_BUDGET,
};
