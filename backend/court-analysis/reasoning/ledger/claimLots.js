// backend/court-analysis/reasoning/ledger/claimLots.js
//
// Double-entry lot-tracked claim sessions & distributions (Wave 3 accounting
// engine, Items 18/19/21).
//
// Registered claims (`prijava` / `utvrđenje`) are tracked as LOTS:
//   { lotId, claimRegistryNumber, rank, originCreditorId, originCreditorName,
//     currentHolderId, currentHolderName, originalAmountEur, remainingAmountEur,
//     currency, transfers: [], distributions: [], costBasisPct }
//
// `ustup` (cession) is a ZERO-SUM double-entry transfer: `-X` on the cedent
// lot, `+X` on the cesionar lot, so total Rank I / Rank II claims are
// identical before and after the cession. Purchase consideration /
// `discountPct` is recorded when stated. `namirenje` / `prebijanje`
// (distribution / offset) reduces the lot: `remainingAmountEur -= paid`.
//
// Under STRICT booking an `ustup` that cannot match an existing lot by
// `claimRegistryNumber`, cedent party + amount, or `filingReference` is NEVER
// silently dropped or double-counted — it is emitted as an explicit
// `unlinkedCessions[]` diagnostic.
//
// Never throws; empty input returns an empty ledger.

const { convertToEur } = require('./currencyConversion');
const { normalizeClaimRegistryNumber } = require('./claimRegistry');
const { normalizePaymentRank } = require('./paymentRank');
const { normalizeText } = require('../retrieval/indexer');
const { parseDate } = require('../synthesis/timelineBuilder');

const DEFAULT_TOLERANCE = 0.01;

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

function partyKeyOf(entry, side) {
    // side: 'transferor' (cedent) | 'transferee' (cesionar) | 'recipient'
    // Ledger rows carry parties.* canonical ids; unified flow entries carry
    // only the top-level canonical fields — check both shapes.
    const parties = entry?.parties && typeof entry.parties === 'object' ? entry.parties : {};
    const id = side === 'transferor'
        ? (entry?.transferorCanonicalPartyId || parties.transferorCanonicalPartyId || null)
        : side === 'transferee'
            ? (entry?.transfereeCanonicalPartyId || parties.transfereeCanonicalPartyId || null)
            : (entry?.recipientCanonicalPartyId || parties.recipientCanonicalPartyId || entry?.canonicalPartyId || null);
    if (id) return String(id);
    const oib = side === 'transferor'
        ? (entry?.transferorOib || parties.transferorOib)
        : side === 'transferee'
            ? (entry?.transfereeOib || parties.transfereeOib)
            : (entry?.recipientOib || parties.recipientOib || entry?.transfereeOib);
    if (oib && String(oib).replace(/\D/g, '').length === 11) return `oib:${String(oib).replace(/\D/g, '')}`;
    const name = side === 'transferor'
        ? (entry?.transferor || parties.transferor)
        : side === 'transferee'
            ? (entry?.transferee || parties.transferee)
            : (entry?.recipientName || parties.recipientName || entry?.transferee);
    if (name) return `name:${normalizeText(String(name))}`;
    return null;
}

function partyNameOf(entry, side) {
    if (side === 'transferor') return entry?.transferor || null;
    if (side === 'transferee') return entry?.transferee || entry?.recipientName || null;
    return entry?.recipientName || entry?.transferee || null;
}

function rankOf(entry) {
    const info = normalizePaymentRank(entry?.isplatniRed);
    return info.rank || null;
}

function lotKeyOf(entry) {
    const reg = normalizeClaimRegistryNumber(entry?.claimRegistryNumber);
    if (reg) return `reg:${reg}`;
    const filing = typeof entry?.filingReference === 'string' ? entry.filingReference.trim() : '';
    if (filing) return `filing:${normalizeText(filing)}`;
    return null;
}

function sortChronological(entries) {
    return (Array.isArray(entries) ? entries : [])
        .map((entry, index) => ({ entry, index, ts: parseDate(entry?.date) }))
        .sort((a, b) => {
            if (a.ts !== null && b.ts !== null && a.ts !== b.ts) return a.ts - b.ts;
            if (a.ts === null && b.ts !== null) return 1;
            if (a.ts !== null && b.ts === null) return -1;
            return a.index - b.index;
        })
        .map(({ entry }) => entry);
}

/**
 * Builds the double-entry lot ledger over unified flow entries / ledger rows.
 *
 * @param {Array<object>} facts - Amount + property flow entries (novac bridge:
 *   `namirenje` / `prebijanje` payments usually arrive as amount postings).
 * @param {Array<object>} [propertyFlows] - tražbina lifecycle entries; when
 *   omitted, derived from `facts` (`assetType === 'tražbina'`).
 * @param {object} [options] - `{ booking: 'STRICT' | 'lenient', tolerance }`.
 * @returns {{lots: Array, unlinkedCessions: Array, unmatchedDistributions: Array,
 *            rankTotals: object, cessionConservation: Array}}
 */
function buildClaimLotLedger(facts, propertyFlows, options = {}) {
    const booking = options.booking === 'lenient' ? 'lenient' : 'STRICT';
    const tolerance = Number.isFinite(options.tolerance) ? options.tolerance : DEFAULT_TOLERANCE;
    const allEntries = (Array.isArray(facts) ? facts : []).filter((e) => e && typeof e === 'object');
    const trazbinaEntries = Array.isArray(propertyFlows) && propertyFlows.length > 0
        ? propertyFlows.filter((e) => e && typeof e === 'object')
        : allEntries.filter((e) => e?.assetType === 'tražbina');
    // Bridge: lifecycle events may live in EITHER vocabulary — tražbina
    // property rows AND novac amount postings carrying claim identity
    // (claimRegistryNumber / filingReference). Merge, dedupe by id.
    const seenIds = new Set();
    const lifecycleEntries = [];
    for (const entry of [...trazbinaEntries, ...allEntries]) {
        const isTrazbina = entry?.assetType === 'tražbina';
        const eventType = typeof entry?.eventType === 'string' ? entry.eventType : null;
        if (!isTrazbina && !eventType && !lotKeyOf(entry)) continue;
        const key = entry.id || `${entry.docId || entry.sourceId || ''}::${entry.description || ''}::${entry.value ?? entry.amount ?? ''}::${eventType || ''}`;
        if (seenIds.has(key)) continue;
        seenIds.add(key);
        lifecycleEntries.push(entry);
    }

    const lots = [];
    const lotsByKey = new Map(); // lotKey (reg/filing) → lot
    const lotsByHolder = new Map(); // holderPartyKey → [lots]
    const unlinkedCessions = [];
    const unmatchedDistributions = [];
    let lotSeq = 0;

    const findLot = (entry) => {
        const key = lotKeyOf(entry);
        if (key && lotsByKey.has(key)) return lotsByKey.get(key);
        // cedent/holder party + amount match
        const amount = entryEur(entry);
        const candidates = [];
        for (const side of ['transferor', 'transferee', 'recipient']) {
            const pk = partyKeyOf(entry, side);
            if (pk && lotsByHolder.has(pk)) candidates.push(...lotsByHolder.get(pk));
        }
        if (Number.isFinite(amount)) {
            const byAmount = candidates.filter((lot) => Math.abs(lot.remainingAmountEur - amount) <= Math.max(tolerance, amount * 0.001));
            if (byAmount.length === 1) return byAmount[0];
            if (byAmount.length > 1) {
                const byRank = byAmount.find((lot) => lot.rank === rankOf(entry));
                if (byRank) return byRank;
                return byAmount[0];
            }
        }
        if (candidates.length === 1) return candidates[0];
        // filingReference match
        const filing = typeof entry?.filingReference === 'string' ? normalizeText(entry.filingReference) : '';
        if (filing) {
            const byFiling = lots.find((lot) => lot.filingReference && normalizeText(lot.filingReference) === filing);
            if (byFiling) return byFiling;
        }
        return null;
    };

    const registerLot = (lot) => {
        lots.push(lot);
        const key = lotKeyOf(lot);
        if (key && !lotsByKey.has(key)) lotsByKey.set(key, lot);
        if (lot.currentHolderId) {
            if (!lotsByHolder.has(lot.currentHolderId)) lotsByHolder.set(lot.currentHolderId, []);
            lotsByHolder.get(lot.currentHolderId).push(lot);
        }
    };

    const makeLot = (entry, amountEur) => {
        lotSeq += 1;
        const holderId = partyKeyOf(entry, 'transferee') || partyKeyOf(entry, 'recipient') || partyKeyOf(entry, 'transferor');
        const holderName = partyNameOf(entry, 'transferee') || partyNameOf(entry, 'recipient') || partyNameOf(entry, 'transferor');
        const lot = {
            lotId: `lot-${lotSeq}`,
            claimRegistryNumber: entry?.claimRegistryNumber ? String(entry.claimRegistryNumber).trim() : null,
            filingReference: typeof entry?.filingReference === 'string' ? entry.filingReference.trim() : null,
            rank: rankOf(entry),
            originCreditorId: holderId,
            originCreditorName: holderName,
            currentHolderId: holderId,
            currentHolderName: holderName,
            originalAmountEur: round2(amountEur),
            remainingAmountEur: round2(amountEur),
            currency: Number.isFinite(entry?.valueEur) || Number.isFinite(entry?.amountEur) ? 'EUR' : (entry?.currency || entry?.sourceCurrency || 'EUR'),
            transfers: [],
            distributions: [],
            costBasisPct: null,
        };
        registerLot(lot);
        return lot;
    };

    // --- Phase 1: origin lots from prijava / utvrđenje / registered claims ---
    const origins = sortChronological(lifecycleEntries.filter((e) => {
        const ev = e?.eventType;
        if (ev && ev !== 'prijava' && ev !== 'ustup' && ev !== 'namirenje') return false;
        if (ev === 'ustup' || ev === 'namirenje') return false;
        // amount postings count as origins when they carry claim identity + claim role
        if (e?.assetType === 'tražbina') return true;
        if (e?.kind === 'amount' || e?.assetType === 'novac') {
            return Boolean(lotKeyOf(e)) && (e?.amountRole === 'line_item' || e?.amountRole === 'principal' || !e?.amountRole);
        }
        return Boolean(lotKeyOf(e));
    }));
    for (const entry of origins) {
        const amount = entryEur(entry);
        if (!Number.isFinite(amount) || amount <= 0) continue;
        makeLot(entry, amount);
    }

    // Snapshot per-rank totals at end of phase 1 (before any cession) so the
    // conservation check compares like with like: remaining at phase-1 end
    // vs remaining at phase-2 end over ALL lots.
    const rankTotalsBeforeCession = {};
    for (const lot of lots) {
        const rankKey = lot.rank === null ? 'unranked' : String(lot.rank);
        rankTotalsBeforeCession[rankKey] = round2((rankTotalsBeforeCession[rankKey] || 0) + lot.remainingAmountEur);
    }

    // --- Phase 2: ustup cessions (zero-sum double-entry transfers) ----------
    const cessions = sortChronological(lifecycleEntries.filter((e) => e?.eventType === 'ustup'));
    for (const entry of cessions) {
        const amount = entryEur(entry);
        const cedentId = partyKeyOf(entry, 'transferor');
        const cesionarId = partyKeyOf(entry, 'transferee');
        const cesionarName = partyNameOf(entry, 'transferee');
        const cedentName = partyNameOf(entry, 'transferor');
        if (!Number.isFinite(amount) || amount <= 0) continue;
        const lot = findLot(entry);
        if (!lot) {
            // STRICT (and lenient alike): never silently drop or double-count.
            unlinkedCessions.push({
                claimRegistryNumber: entry?.claimRegistryNumber ? String(entry.claimRegistryNumber).trim() : null,
                filingReference: typeof entry?.filingReference === 'string' ? entry.filingReference.trim() : null,
                cedentPartyId: cedentId,
                cedentName,
                cesionarPartyId: cesionarId,
                cesionarName,
                amountEur: round2(amount),
                currency: entry?.currency || entry?.sourceCurrency || 'EUR',
                date: entry?.date || null,
                docId: entry?.docId || entry?.sourceId || null,
                sourceQuote: typeof entry?.quote === 'string' ? entry.quote : null,
                booking,
                reason: 'ustup could not be matched to an existing lot by claimRegistryNumber, cedent party + amount, or filingReference',
            });
            if (booking === 'lenient') {
                // Lenient fallback: book a standalone lot so the claim stays visible.
                const fallback = makeLot(entry, amount);
                fallback.originCreditorId = cedentId || fallback.originCreditorId;
                fallback.originCreditorName = cedentName || fallback.originCreditorName;
            }
            continue;
        }
        const moved = Math.min(amount, lot.remainingAmountEur);
        if (moved <= 0) continue;
        // consideration / discount when stated (valueRole transfer_consideration or explicit fields)
        const consideration = Number.isFinite(entry?.considerationEur) ? entry.considerationEur
            : (entry?.valueRole === 'transfer_consideration' && Number.isFinite(entry?.value) ? entryEur(entry) : null);
        let discountPct = null;
        let costBasisPct = null;
        if (Number.isFinite(consideration) && lot.originalAmountEur > 0) {
            costBasisPct = Number(((consideration / lot.originalAmountEur) * 100).toFixed(2));
            discountPct = Number((100 - costBasisPct).toFixed(2));
        }
        // -X cedent lot reduction
        lot.remainingAmountEur = round2(lot.remainingAmountEur - moved);
        lot.transfers.push({
            date: entry?.date || null,
            direction: 'out',
            cedentPartyId: cedentId,
            cedentName,
            cesionarPartyId: cesionarId,
            cesionarName,
            amountEur: round2(moved),
            considerationEur: Number.isFinite(consideration) ? round2(consideration) : null,
            discountPct,
            docId: entry?.docId || entry?.sourceId || null,
            filingReference: typeof entry?.filingReference === 'string' ? entry.filingReference.trim() : null,
            sourceQuote: typeof entry?.quote === 'string' ? entry.quote : null,
        });
        // +X cesionar lot acquisition — same registered claim, new holder lot
        // (or the existing holder lot when the cesionar already holds it).
        let cesionarLot = (cesionarId && lotsByHolder.get(cesionarId) || []).find((l) => l.claimRegistryNumber && lot.claimRegistryNumber
            && normalizeClaimRegistryNumber(l.claimRegistryNumber) === normalizeClaimRegistryNumber(lot.claimRegistryNumber));
        if (!cesionarLot) {
            lotSeq += 1;
            cesionarLot = {
                lotId: `lot-${lotSeq}`,
                claimRegistryNumber: lot.claimRegistryNumber,
                filingReference: lot.filingReference,
                rank: lot.rank,
                originCreditorId: lot.originCreditorId,
                originCreditorName: lot.originCreditorName,
                currentHolderId: cesionarId,
                currentHolderName: cesionarName,
                originalAmountEur: round2(moved),
                remainingAmountEur: round2(moved),
                currency: lot.currency,
                transfers: [],
                distributions: [],
                costBasisPct,
                viaCessionFromLotId: lot.lotId,
            };
            registerLot(cesionarLot);
        } else {
            cesionarLot.originalAmountEur = round2(cesionarLot.originalAmountEur + moved);
            cesionarLot.remainingAmountEur = round2(cesionarLot.remainingAmountEur + moved);
        }
        cesionarLot.transfers.push({
            date: entry?.date || null,
            direction: 'in',
            cedentPartyId: cedentId,
            cedentName,
            cesionarPartyId: cesionarId,
            cesionarName,
            amountEur: round2(moved),
            considerationEur: Number.isFinite(consideration) ? round2(consideration) : null,
            discountPct,
            costBasisPct,
            docId: entry?.docId || entry?.sourceId || null,
            filingReference: typeof entry?.filingReference === 'string' ? entry.filingReference.trim() : null,
            sourceQuote: typeof entry?.quote === 'string' ? entry.quote : null,
        });
        if (Number.isFinite(costBasisPct)) cesionarLot.costBasisPct = costBasisPct;
        // Cedent lot now points at the residual; holder moves to the cesionar
        // only when the whole remaining claim was ceded.
        if (lot.remainingAmountEur <= 0.01) {
            lot.currentHolderId = cesionarId || lot.currentHolderId;
            lot.currentHolderName = cesionarName || lot.currentHolderName;
        }
    }

    // Zero-sum cession conservation, snapshotted BEFORE distributions run:
    // a cession moves value between lots of the same rank (-X cedent / +X
    // cesionar), so Σ remaining over ALL lots must equal the phase-1
    // snapshot per rank.
    const cessionConservation = [];
    const rankKeys = new Set(lots.map((l) => (l.rank === null ? 'unranked' : String(l.rank))));
    for (const rankKey of rankKeys) {
        const beforeAll = rankTotalsBeforeCession[rankKey] || 0;
        const afterAll = lots
            .filter((l) => (l.rank === null ? 'unranked' : String(l.rank)) === rankKey)
            .reduce((acc, l) => acc + l.remainingAmountEur, 0);
        cessionConservation.push({
            rank: rankKey === 'unranked' ? null : Number(rankKey),
            beforeEur: round2(beforeAll),
            afterEur: round2(afterAll),
            deltaEur: round2(afterAll - beforeAll),
        });
    }

    // --- Phase 3: namirenje / prebijanje distributions ----------------------
    const distributions = sortChronological(lifecycleEntries.filter((e) => {
        if (e?.eventType === 'namirenje') return true;
        if (e?.assetType === 'novac' || e?.kind === 'amount') {
            return e?.amountRole === 'paid' || e?.direction === 'netted';
        }
        return false;
    }));
    for (const entry of distributions) {
        const paid = entryEur(entry);
        if (!Number.isFinite(paid) || paid <= 0) continue;
        const lot = findLot(entry);
        if (!lot) {
            unmatchedDistributions.push({
                claimRegistryNumber: entry?.claimRegistryNumber ? String(entry.claimRegistryNumber).trim() : null,
                filingReference: typeof entry?.filingReference === 'string' ? entry.filingReference.trim() : null,
                amountEur: round2(paid),
                date: entry?.date || null,
                docId: entry?.docId || entry?.sourceId || null,
            });
            continue;
        }
        const applied = Math.min(paid, lot.remainingAmountEur);
        lot.remainingAmountEur = round2(lot.remainingAmountEur - applied);
        lot.distributions.push({
            date: entry?.date || null,
            amountEur: round2(applied),
            docId: entry?.docId || entry?.sourceId || null,
            filingReference: typeof entry?.filingReference === 'string' ? entry.filingReference.trim() : null,
            sourceQuote: typeof entry?.quote === 'string' ? entry.quote : null,
        });
    }

    const rankTotals = {};
    for (const lot of lots) {
        const rankKey = lot.rank === null ? 'unranked' : String(lot.rank);
        if (!rankTotals[rankKey]) rankTotals[rankKey] = { originalEur: 0, remainingEur: 0, lotCount: 0 };
        rankTotals[rankKey].originalEur = round2(rankTotals[rankKey].originalEur + lot.originalAmountEur);
        rankTotals[rankKey].remainingEur = round2(rankTotals[rankKey].remainingEur + lot.remainingAmountEur);
        rankTotals[rankKey].lotCount += 1;
    }

    return {
        lots,
        unlinkedCessions,
        unmatchedDistributions,
        rankTotals,
        cessionConservation,
        booking,
    };
}

module.exports = {
    buildClaimLotLedger,
};
