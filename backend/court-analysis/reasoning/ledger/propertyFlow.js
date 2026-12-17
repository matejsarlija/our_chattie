// backend/court-analysis/reasoning/propertyFlow.js
//
// Tražbina lifecycle primitives for the canonical flow reconciliation surface.
//
// assetType: "nekretnina" | "pokretnina" | "tražbina" | "drugo" (coarse, best-effort).
// eventType (tražbina lifecycle only): "prijava" | "ustup" | "namirenje" | "drugo".
// supersedes (tražbina only, optional): model-populated link to an earlier
// lifecycle entry for the SAME receivable. Resolved by stable per-run entry id
// first, then by normalized-description containment fallback; unresolvable
// references degrade to standalone treatment — never throw.
//
// Empty lifecycle input returns an empty result without throwing.

const { findCitationLinkedPairs } = require('./citationGraph');
const { normalizeText } = require('../retrieval/indexer');
const { parseDate } = require('../synthesis/timelineBuilder');
const { normalizeClaimRegistryNumber } = require('./claimRegistry');
const { normalizePaymentRank } = require('./paymentRank');

// Normalize + collect moved to flow.js (flow-consolidation PR2): the unified
// collector + property derived view reproduce this module's historical output
// exactly. This module keeps the tražbina-lifecycle vocabulary and algorithm
// (grouping, supersedes resolution, value-change timelines, reconciliation).

const VALID_ASSET_TYPES = ['nekretnina', 'pokretnina', 'tražbina', 'trazbina', 'drugo'];
const VALID_EVENT_TYPES = ['prijava', 'ustup', 'namirenje', 'drugo'];

function normalizeAssetType(value) {
    const raw = String(value || '').trim().toLowerCase();
    if (!raw) return 'drugo';
    const ascii = raw.normalize('NFKD').replace(/[̀-ͯ]/g, '');
    if (['nekretnina', 'pokretnina', 'trazbina', 'tražbina', 'drugo'].includes(raw) || ['nekretnina', 'pokretnina', 'trazbina', 'drugo'].includes(ascii)) {
        return raw === 'trazbina' ? 'tražbina' : raw;
    }
    return 'drugo';
}

function normalizeEventType(value) {
    const raw = String(value || '').trim().toLowerCase();
    return VALID_EVENT_TYPES.includes(raw) ? raw : null;
}


// Grouping key for asset descriptions: normalized tokens + assetType.
// Short/generic descriptions yield null and are never grouped (avoid over-merging).
function propertyGroupKey(entry) {
    const tokens = normalizeText(entry?.description || '')
        .split(/[^a-z0-9]+/)
        .filter((token) => token.length >= 3);
    if (tokens.length < 2) return null;
    return `${entry?.assetType || 'drugo'}::${tokens.sort().join('-')}`;
}

function formatValue(value, currency) {
    const num = Number.isFinite(value) ? value.toLocaleString('en-US') : String(value ?? '?');
    return currency ? `${num} ${currency}` : num;
}

function resolveSupersedesTarget(ref, entriesById, entries) {
    return resolveSupersedesTargetWithBasis(ref, entriesById, entries).target;
}

/**
 * TR-3 — same resolution tiers as `resolveSupersedesTarget`, but reporting
 * WHICH tier matched. `id | registry | filing | citation` are identifier- or
 * explicit-reference-backed links; `description` is the fuzzy containment
 * fallback. Timelines built only on non-description edges keep the
 * `supersedes` linkage; any description-fallback edge marks the timeline
 * `supersedes-inferred` (an inference candidate, never legal truth).
 */
function resolveSupersedesTargetWithBasis(ref, entriesById, entries, sourceEntry = null) {
    const none = { target: null, basis: null };
    if (!ref) return none;
    const trimmed = String(ref).trim();
    if (trimmed.length < 2 && !/^\d+$/.test(trimmed)) return none;
    // 1. Stable per-run id match (prop-N).
    if (entriesById.has(trimmed)) {
        const t = entriesById.get(trimmed);
        if (t !== sourceEntry) return { target: t, basis: 'id' };
    }
    if (entriesById.has(trimmed.toLowerCase())) {
        const t = entriesById.get(trimmed.toLowerCase());
        if (t !== sourceEntry) return { target: t, basis: 'id' };
    }
    // L-01 — ID-first: real registry/filing identifiers (J-04) beat fuzzy
    // text. An explicit supersedes citing "106" or "St-2/2013-1196-1"
    // resolves by exact identifier equality before any prose guessing.
    const list = (Array.isArray(entries) ? entries : []).filter((e) => e !== sourceEntry);
    const lowered = trimmed.toLowerCase();
    const normalizedTrimmed = normalizeClaimRegistryNumber(trimmed);
    for (const entry of list) {
        const entryReg = normalizeClaimRegistryNumber(entry?.claimRegistryNumber);
        if (entryReg
            && (entryReg === normalizedTrimmed
                || entryReg.toLowerCase() === normalizedTrimmed.toLowerCase())) {
            return { target: entry, basis: 'registry' };
        }
    }
    for (const entry of list) {
        if (typeof entry?.filingReference === 'string'
            && entry.filingReference.trim()
            && (entry.filingReference.trim() === trimmed
                || entry.filingReference.trim().toLowerCase() === lowered)) {
            return { target: entry, basis: 'filing' };
        }
    }
    // 4. Normalized-description containment fallback: the model cites the
    // original claim explicitly (case number, filing date, original creditor)
    // but cannot know our generated ids — a reference containing (or contained
    // in) another entry's description resolves to that entry.
    const normalizedRef = normalizeText(trimmed);
    if (!normalizedRef || normalizedRef.length < 4) return none;
    for (const entry of list) {
        const normalizedDesc = normalizeText(entry?.description || '');
        if (!normalizedDesc) continue;
        if (normalizedDesc.includes(normalizedRef) || normalizedRef.includes(normalizedDesc)) {
            return { target: entry, basis: 'description' };
        }
    }
    return none;
}

function sharesLifecycleIdentifiers(groupEntries) {
    const seen = { registry: new Set(), filing: new Set(), party: new Set(), date: new Set() };
    const norm = (value) => normalizeText(String(value || '')).trim();
    for (const entry of groupEntries) {
        const reg = normalizeClaimRegistryNumber(entry?.claimRegistryNumber);
        if (reg) {
            if (seen.registry.has(reg)) return true;
            seen.registry.add(reg);
        }
        const filing = typeof entry?.filingReference === 'string' ? entry.filingReference.trim() : '';
        if (filing) {
            if (seen.filing.has(filing.toLowerCase())) return true;
            seen.filing.add(filing.toLowerCase());
        }
        for (const party of [entry?.transferor, entry?.transferee]) {
            const name = norm(party);
            if (!name) continue;
            if (seen.party.has(name)) return true;
            seen.party.add(name);
        }
        const date = norm(entry?.date);
        if (date) {
            if (seen.date.has(date)) return true;
            seen.date.add(date);
        }
    }
    return false;
}

/**
 * Builds a value-change timeline finding from a fully-linked tražbina chain.
 * Extracted so registry-linked (L-01) and supersedes/citation-linked chains
 * share one math + shape implementation.
 */
function buildValueChangeTimeline(groupEntries, linkage, valueFn) {
    const effective = typeof valueFn === 'function'
        ? valueFn
        : (entry) => (Number.isFinite(entry.valueEur) ? entry.valueEur : entry.value);
    // Chronological order must use real date parsing (ISO + Croatian
    // `dd.mm.yyyy.`), not string comparison. Undated stages sort last.
    const decorated = (Array.isArray(groupEntries) ? groupEntries : []).map((entry, index) => ({
        entry,
        index,
        ts: parseDate(entry?.date),
    }));
    decorated.sort((a, b) => {
        if (a.ts !== null && b.ts !== null && a.ts !== b.ts) return a.ts - b.ts;
        if (a.ts === null && b.ts !== null) return 1;
        if (a.ts !== null && b.ts === null) return -1;
        return a.index - b.index;
    });
    const sorted = decorated.map(({ entry }) => entry);
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const balanceStages = sorted.filter((entry) =>
        entry?.valueRole === 'claim_balance' && Number.isFinite(effective(entry))
    );
    const firstBalanceCandidate = balanceStages[0] || null;
    const lastBalanceCandidate = balanceStages[balanceStages.length - 1] || null;
    const eurScale = Number.isFinite(firstBalanceCandidate?.valueEur)
        && Number.isFinite(lastBalanceCandidate?.valueEur);
    const balanceCurrencies = new Set(balanceStages.map((entry) => entry?.currency).filter(Boolean));
    const sameCurrency = firstBalanceCandidate?.currency
        && firstBalanceCandidate.currency === lastBalanceCandidate?.currency;
    const comparable = balanceStages.length >= 2 && (eurScale || sameCurrency);
    const firstBalance = comparable ? firstBalanceCandidate : null;
    const lastBalance = comparable ? lastBalanceCandidate : null;
    const originalValue = comparable
        ? (eurScale ? firstBalance.valueEur : firstBalance.value)
        : null;
    const latestValue = comparable
        ? (eurScale ? lastBalance.valueEur : lastBalance.value)
        : null;
    const delta = comparable ? latestValue - originalValue : null;
    const discountPct = comparable && originalValue !== 0
        ? Number(((delta / originalValue) * 100).toFixed(2))
        : null;
    const currency = eurScale ? 'EUR'
        : (firstBalance?.currency || lastBalance?.currency || last.currency || first.currency || '');
    const comparisonReason = comparable
        ? null
        : balanceStages.length < 2
            ? 'Potrebna su najmanje dva izričito označena salda tražbine; iznosi pojedinih događaja ne smatraju se saldima.'
            : balanceCurrencies.size > 1
                ? 'Salda tražbine u različitim valutama nije moguće usporediti bez determinističke konverzije.'
                : 'Za usporedbu salda tražbine potrebna je poznata valuta.';
    return {
        description: first.description,
        linkage,
        stages: sorted.map((entry) => ({
            id: entry.id,
            eventType: entry.eventType || null,
            valueRole: entry.valueRole || null,
            value: effective(entry) ?? null,
            currency: eurScale ? 'EUR' : (entry.currency || null),
            date: entry.date || null,
            transferor: entry.transferor || null,
            transferee: entry.transferee || null,
            sourceId: entry.sourceId || null,
            fileName: entry.fileName || null,
            crossCategoryFactId: entry.crossCategoryFactId || null,
        })),
        originalValue,
        latestValue,
        currency,
        delta,
        discountPct,
        comparisonStatus: comparable ? 'comparable' : 'not-comparable',
        comparisonReason,
        finding: comparable
            ? `Usporedivi iskazi salda tražbine "${first.description}": ${formatValue(originalValue, currency)} → ${formatValue(latestValue, currency)}.`
            : `Povezani zapisi za tražbinu "${first.description}" sadrže događaje, ali nema dva izričito označena usporediva salda; promjena salda nije izračunata.`,
        sources: sorted.map((entry) => entry.sourceId).filter(Boolean),
    };
}

/**
 * Tražbina lifecycle reconciliation (registry/citation-linked chains,
 * `resolveSupersedesTarget`, value-change timelines). Extracted so the
 * unified `reconcileFlows` (reconciliation.js) is the lifecycle owner;
 * algorithm unchanged, only re-sourced.
 *
 * @param {Array<object>} trazbinaEntries - Entries with assetType 'tražbina'.
 * @param {Array<object>} allEntries - Full entry set for stable-id scoping.
 * @param {object} [context] - Optional `{ analyses }` for the L-02 citation signal.
 * @param {(entry: object) => number|null} [valueFn] - EUR-consolidated value accessor.
 * @returns {{conflicts: Array, openQuestions: Array, valueChanges: Array<object>}}
 */
function reconcileTrazbinaLifecycle(trazbinaEntries, allEntries, context = {}, valueFn = null) {
    const conflicts = [];
    const openQuestions = [];
    const valueChanges = [];
    const trazbina = Array.isArray(trazbinaEntries) ? trazbinaEntries : [];
    if (trazbina.length === 0) return { conflicts, openQuestions, valueChanges };

    const scope = Array.isArray(allEntries) ? allEntries : trazbina;
    const entriesById = new Map(scope.map((e) => [String(e?.id), e]));

    // K-03: value comparison runs on the consolidated EUR scale when both
    // sides have one, consistent with canonical flow reconciliation.
    const effectiveValue = typeof valueFn === 'function'
        ? valueFn
        : (e) => (Number.isFinite(e.valueEur) ? e.valueEur : e.value);

    // L-01 — ID-first: entries sharing a stable `claimRegistryNumber` (J-04)
    // are the SAME registered claim by definition and form a timeline
    // directly, without any fuzzy description grouping. Only entries without
    // a shared registry number fall through to the description path below.
    const registryClusters = new Map();
    const registryConsumed = new Set();
    for (const entry of trazbina) {
        const reg = normalizeClaimRegistryNumber(entry?.claimRegistryNumber);
        if (!reg) continue;
        if (!registryClusters.has(reg)) registryClusters.set(reg, []);
        registryClusters.get(reg).push(entry);
    }
    for (const [, rawClusterEntries] of registryClusters) {
        const nonNullRanks = new Set(
            rawClusterEntries
                .map((e) => normalizePaymentRank(e?.isplatniRed)?.key || null)
                .filter(Boolean),
        );
        const subClusters = nonNullRanks.size > 1
            ? Object.values(rawClusterEntries.reduce((acc, e) => {
                const rk = normalizePaymentRank(e?.isplatniRed)?.key || 'none';
                (acc[rk] ||= []).push(e);
                return acc;
            }, {}))
            : [rawClusterEntries];
        for (const clusterEntries of subClusters) {
            if (clusterEntries.length < 2) continue;
            for (const entry of clusterEntries) registryConsumed.add(entry.id);
            valueChanges.push(buildValueChangeTimeline(clusterEntries, 'claimRegistryNumber', effectiveValue));
        }
    }

    // L-02 — citation edges are a second explicit link signal: entries whose
    // documents directly cite each other's filing references join the same
    // chain instead of being guessed from prose.
    const citationPairs = findCitationLinkedPairs(
        trazbina.filter((e) => !registryConsumed.has(e.id)),
        context?.analyses
    );
    const citationKey = (a, b) => [String(a.id), String(b.id)].sort().join('::');

    // Identity-first grouping (Wave 3 fix): the prose-token `propertyGroupKey`
    // is only a FIRST partition. Groups are then merged by identity edges —
    // shared claimRegistryNumber, shared filingReference, resolved supersedes,
    // citation pairs, and directed cedent→transferee cession chains — so an
    // `ustup` chains to its origin `prijava`/`utvrđenje` even when the model's
    // prose differs (prose pre-partitioning alone left cessionChains = 0 on run
    // 50628f96). Registry/filing links merge groups but never become chain
    // edges themselves, so competing cessions sharing an identifier still
    // surface as conflicts via the unlinked path below.
    const remaining = trazbina.filter((e) => !registryConsumed.has(e.id));
    const parent = new Map(remaining.map((e) => [e.id, e.id]));
    const findRoot = (id) => {
        let root = id;
        while (parent.get(root) !== root) root = parent.get(root);
        // path compression
        let cur = id;
        while (parent.get(cur) !== cur) {
            const next = parent.get(cur);
            parent.set(cur, root);
            cur = next;
        }
        return root;
    };
    const union = (a, b) => {
        if (a == null || b == null || a === b) return;
        parent.set(findRoot(a), findRoot(b));
    };
    const proseGroups = new Map();
    for (const entry of remaining) {
        const key = propertyGroupKey(entry) || `__solo__:${entry.id}`;
        if (!proseGroups.has(key)) proseGroups.set(key, []);
        proseGroups.get(key).push(entry);
        union(entry.id, proseGroups.get(key)[0].id);
    }
    const normParty = (value) => normalizeText(String(value || '')).trim();
    for (let i = 0; i < remaining.length; i++) {
        for (let j = i + 1; j < remaining.length; j++) {
            const a = remaining[i];
            const b = remaining[j];
            const aReg = normalizeClaimRegistryNumber(a?.claimRegistryNumber);
            const bReg = normalizeClaimRegistryNumber(b?.claimRegistryNumber);
            if (aReg && bReg && aReg === bReg) { union(a.id, b.id); continue; }
            const aFile = typeof a?.filingReference === 'string' ? a.filingReference.trim().toLowerCase() : '';
            const bFile = typeof b?.filingReference === 'string' ? b.filingReference.trim().toLowerCase() : '';
            if (aFile && bFile && aFile === bFile) { union(a.id, b.id); continue; }
            // Directed cedent→transferee cession chain: a.transferee === b.transferor (or mirrored).
            const at = normParty(a?.transferee);
            const af = normParty(a?.transferor);
            const bt = normParty(b?.transferee);
            const bf = normParty(b?.transferor);
            if ((at && at === bf) || (bt && bt === af)) { union(a.id, b.id); continue; }
            if (a?.supersedes) {
                const { target } = resolveSupersedesTargetWithBasis(a.supersedes, entriesById, scope, a);
                if (target === b) { union(a.id, b.id); continue; }
            }
            if (b?.supersedes) {
                const { target } = resolveSupersedesTargetWithBasis(b.supersedes, entriesById, scope, b);
                if (target === a) { union(a.id, b.id); continue; }
            }
            if (citationPairs.has(citationKey(a, b))) { union(a.id, b.id); continue; }
        }
    }
    const mergedGroups = new Map();
    for (const entry of remaining) {
        const root = findRoot(entry.id);
        if (!mergedGroups.has(root)) mergedGroups.set(root, []);
        mergedGroups.get(root).push(entry);
    }
    const trazbinaGroups = new Map([...mergedGroups.entries()].map(([root, entries]) => [root, entries]));

    for (const groupEntries of trazbinaGroups.values()) {
        if (groupEntries.length === 1) continue; // standalone, no comparison possible
        // Resolve chains within the group.
        const linked = new Set(); // entry ids participating in a resolved chain
        const chainEdges = []; // {from, to, basis}
        for (const entry of groupEntries) {
            if (!entry.supersedes) continue;
            const { target, basis } = resolveSupersedesTargetWithBasis(entry.supersedes, entriesById, groupEntries, entry);
            if (target && target !== entry && groupEntries.includes(target)) {
                linked.add(entry.id);
                linked.add(target.id);
                chainEdges.push({ from: target, to: entry, basis });
            }
            // Unresolvable supersedes → standalone treatment (graceful, no error).
        }
        // L-02: direct citation links join the chain on equal footing.
        for (let i = 0; i < groupEntries.length; i++) {
            for (let j = i + 1; j < groupEntries.length; j++) {
                if (!citationPairs.has(citationKey(groupEntries[i], groupEntries[j]))) continue;
                linked.add(groupEntries[i].id);
                linked.add(groupEntries[j].id);
                chainEdges.push({ from: groupEntries[i], to: groupEntries[j], basis: 'citation' });
            }
        }
        // Cedent→transferee cession chains join the timeline on equal footing:
        // a.transferee === b.transferor means b received what a held.
        for (let i = 0; i < groupEntries.length; i++) {
            for (let j = 0; j < groupEntries.length; j++) {
                if (i === j) continue;
                const a = groupEntries[i];
                const b = groupEntries[j];
                const at = normParty(a?.transferee);
                const bf = normParty(b?.transferor);
                if (at && at === bf && !chainEdges.some((e) => e.from === a && e.to === b)) {
                    linked.add(a.id);
                    linked.add(b.id);
                    chainEdges.push({ from: a, to: b, basis: 'cedent-transferee' });
                }
            }
        }

        // Extract connected components of size >= 2 so disconnected components still form timelines
        const adj = new Map();
        for (const edge of chainEdges) {
            if (!adj.has(edge.from.id)) adj.set(edge.from.id, []);
            if (!adj.has(edge.to.id)) adj.set(edge.to.id, []);
            adj.get(edge.from.id).push({ neighbor: edge.to, basis: edge.basis });
            adj.get(edge.to.id).push({ neighbor: edge.from, basis: edge.basis });
        }
        const visited = new Set();
        const entryByGroupId = new Map(groupEntries.map((e) => [e.id, e]));
        for (const startId of linked) {
            if (visited.has(startId)) continue;
            const compEntries = [];
            const compBases = [];
            const queue = [startId];
            visited.add(startId);
            while (queue.length > 0) {
                const currId = queue.shift();
                const currEntry = entryByGroupId.get(currId);
                if (currEntry) compEntries.push(currEntry);
                for (const { neighbor, basis } of adj.get(currId) || []) {
                    compBases.push(basis);
                    if (!visited.has(neighbor.id)) {
                        visited.add(neighbor.id);
                        queue.push(neighbor.id);
                    }
                }
            }
            if (compEntries.length >= 2) {
                const inferred = compBases.some((b) => b === 'description');
                valueChanges.push(buildValueChangeTimeline(
                    compEntries,
                    inferred ? 'supersedes-inferred' : 'supersedes',
                    effectiveValue,
                ));
            }
        }

        const unlinkedEntries = groupEntries.filter((e) => !linked.has(e.id));
        if (unlinkedEntries.length >= 2 || (unlinkedEntries.length === 1 && linked.size > 0 && linked.size < groupEntries.length)) {
            const remainder = unlinkedEntries.length >= 2 ? unlinkedEntries : groupEntries;
            const transferees = [...new Set(remainder.map((e) => String(e.transferee || '').trim()).filter(Boolean))];
            if (transferees.length > 1 && sharesLifecycleIdentifiers(remainder)) {
                conflicts.push({
                    finding: `Konkurentske tvrdnje o istoj tražbini: ${remainder[0].description} — stjecatelji ${transferees.join(' vs ')}.`,
                    reason: `Tražbina "${remainder[0].description}" prenesena je na različite stjecatelje bez lanca koji bi razriješio koja je tvrdnja mjerodavna.`,
                    sources: remainder.map((e) => e.sourceId).filter(Boolean),
                    source: 'reconciliation',
                    kind: 'lifecycle',
                });
            } else if (transferees.length > 1) {
                openQuestions.push({
                    text: `Moguće povezane tvrdnje o tražbini "${remainder[0].description}" — stjecatelji ${transferees.join(' vs ')} — bez zajedničkih identifikatora (broj iz registra, broj spisa, stranke, isplatni red, datum) nije moguće potvrditi radi li se o istom potraživanju.`,
                    sources: remainder.map((e) => e.sourceId).filter(Boolean),
                    source: 'reconciliation',
                    kind: 'lifecycle',
                    relationship: 'possibly-related',
                });
            } else {
                openQuestions.push({
                    text: `Tražbina "${remainder[0].description}" pojavljuje se u ${remainder.length} dokument(a) bez povezujućeg lanca — je li riječ o istom potraživanju u različitim fazama?`,
                    source: 'reconciliation',
                    kind: 'lifecycle',
                });
            }
        }
    }

    return { conflicts, openQuestions, valueChanges };
}


module.exports = {
    reconcileTrazbinaLifecycle,
    resolveSupersedesTarget,
    resolveSupersedesTargetWithBasis,
    sharesLifecycleIdentifiers,
    buildValueChangeTimeline,
    formatValue,
    propertyGroupKey,
    normalizeAssetType,
    normalizeEventType,
    VALID_ASSET_TYPES: ['nekretnina', 'pokretnina', 'tražbina', 'drugo'],
    VALID_EVENT_TYPES,
};
