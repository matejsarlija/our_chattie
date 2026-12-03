'use strict';

const crypto = require('node:crypto');
const { normalizeText } = require('../../utils/normalizeText');
const { normalizeFilingReference, isSubnumberedFilingReference } = require('../../utils/proceduralMetadata');

const EDGE_TYPES = new Set(['supersedes', 'amends', 'appeals', 'overturns', 'upholds']);
const normalizedRef = (value) => {
    const normalized = normalizeFilingReference(String(value || '').trim());
    return normalized && isSubnumberedFilingReference(normalized) ? normalized : null;
};
const sourceTextFor = (analysis) => [
    analysis?.fileName,
    analysis?.summary,
    analysis?.decisionOutcome,
    ...(analysis?.proceduralEvents || []).flatMap((event) => [event?.description, event?.filingReference, event?.targetFilingReference]),
    ...(analysis?.metadataProceduralEvents || []).flatMap((event) => [event?.description, event?.filingReference, event?.targetFilingReference]),
    ...(analysis?.amounts || []).flatMap((item) => [item?.description, item?.quote, item?.filingReference, item?.isplatniRed]),
    ...(analysis?.propertyFlow || []).flatMap((item) => [item?.description, item?.quote, item?.identifier, item?.filingReference]),
].filter(Boolean).join('\n');

function deriveTrackKey(analysis = {}) {
    const normalized = normalizeText(sourceTextFor(analysis));
    const distribution = /(?:\b(?:1\.?|prva|prvi)\s+djelomicn(?:a|i)\s+diob\w*|\bdjelomicn(?:a|i)\s+(?:dioba\s*)?1\b)/.test(normalized) ? 'djelomicna_1'
        : /(?:\b(?:2\.?|druga|drugi)\s+djelomicn(?:a|i)\s+diob\w*|\bdjelomicn(?:a|i)\s+(?:dioba\s*)?2\b)/.test(normalized) ? 'djelomicna_2'
            : /\bzavrsn(?:i|a)\s+(?:racun\w*|diob\w*)/.test(normalized) ? 'zavrsna'
                : /\bnaknadn(?:a|i)\s+(?:diob\w*|namirenj\w*)/.test(normalized) ? 'naknadna' : 'snapshot';
    const rank = /\b(?:ii\.?|drugi)\s+vis\w+\s+(?:isplatn\w+\s+)?red/.test(normalized) ? 'II_visi_red'
        : /\b(?:i\.?|prvi)\s+vis\w+\s+(?:isplatn\w+\s+)?red/.test(normalized) ? 'I_visi_red'
            : /\bniz\w+\s+(?:isplatn\w+\s+)?red/.test(normalized) ? 'nizi_red' : 'unclassified';
    const hearingMatch = normalized.match(/posebno\s+ispitno\s+rocist.{0,50}?(\d{1,2}[.\-/]\d{1,2}[.\-/]\d{4}|\d{4}-\d{2}-\d{2})/);
    const hearing = hearingMatch ? `posebno_ispitno_rociste:${hearingMatch[1].replace(/[.\/]/g, '-')}` : 'none';
    const parcelMatch = normalized.match(/(?:k\.?\s*o\.?\s*([\p{L}\d -]+))?.{0,80}?(?:zk\.?\s*ul\.?|zemljisn(?:a|e)\s+knjig.{0,15}ulozak)\s*(\d+[\w/-]*)/u);
    const parcel = /razlucn/.test(normalized) && parcelMatch
        ? `razlucno_namirenje:${(parcelMatch[1] || 'nepoznato').trim().replace(/\s+/g, '_')}_${parcelMatch[2]}`
        : null;
    const filing = [...(analysis.proceduralEvents || []), ...(analysis.metadataProceduralEvents || [])]
        .map((event) => normalizedRef(event?.filingReference)).find(Boolean);
    const decision = /rjesen|presud|odluk|zakljuc/.test(normalized) && filing ? `odluka:${filing}` : null;
    const subject = parcel || decision || 'all';
    return [distribution, rank, hearing, subject].join('|');
}

function rowIdentity(row = {}) {
    const registry = String(row.claimRegistryNumber || '').trim();
    if (registry) return `claim:${registry.toLocaleLowerCase('en-US')}`;
    const ref = normalizedRef(row.filingReference);
    if (ref) return `filing:${ref.toLocaleLowerCase('en-US')}`;
    return `description:${normalizeText(row.description || row.quote || '').replace(/[^a-z0-9]+/g, ' ').trim()}`;
}

function snapshotOf(analysis) {
    return {
        amounts: (Array.isArray(analysis.amounts) ? analysis.amounts : []).map((row) => ({ ...row })),
        propertyFlow: (Array.isArray(analysis.propertyFlow) ? analysis.propertyFlow : []).map((row) => ({ ...row })),
    };
}

function snapshotRows(snapshot) {
    return [...(snapshot?.amounts || []).map((row) => ({ kind: 'amount', row })), ...(snapshot?.propertyFlow || []).map((row) => ({ kind: 'property', row }))];
}

function diffSnapshots(before = {}, after = {}) {
    const previous = new Map(snapshotRows(before).map(({ kind, row }) => [`${kind}:${rowIdentity(row)}`, row]));
    const next = new Map(snapshotRows(after).map(({ kind, row }) => [`${kind}:${rowIdentity(row)}`, row]));
    const changes = [];
    for (const [key, row] of previous) {
        if (!next.has(key)) changes.push({ key, change: 'removed', before: row, after: null });
        else if (JSON.stringify(row) !== JSON.stringify(next.get(key))) changes.push({ key, change: 'updated', before: row, after: next.get(key) });
    }
    for (const [key, row] of next) if (!previous.has(key)) changes.push({ key, change: 'added', before: null, after: row });
    return changes;
}

function overlaySnapshot(base = {}, patch = {}) {
    const result = { amounts: [...(base.amounts || [])], propertyFlow: [...(base.propertyFlow || [])] };
    for (const kind of ['amounts', 'propertyFlow']) {
        const byIdentity = new Map(result[kind].map((row, index) => [rowIdentity(row), index]));
        for (const row of patch[kind] || []) {
            const key = rowIdentity(row);
            if (byIdentity.has(key)) result[kind][byIdentity.get(key)] = { ...result[kind][byIdentity.get(key)], ...row };
            else { byIdentity.set(key, result[kind].length); result[kind].push({ ...row }); }
        }
    }
    return result;
}

function buildSupersessionGraph(analyses = []) {
    const list = (Array.isArray(analyses) ? analyses : []).filter((item) => item && typeof item === 'object');
    const documents = list.map((analysis, index) => {
        const docId = String(analysis.docId || analysis.id || analysis.fileName || `document-${index + 1}`);
        const events = [...(analysis.proceduralEvents || []), ...(analysis.metadataProceduralEvents || [])];
        const filingReferences = events.map((event) => normalizedRef(event?.filingReference)).filter(Boolean);
        return {
            docId,
            sourceEntryIndex: Number.isInteger(analysis.sourceEntryIndex) ? analysis.sourceEntryIndex : null,
            filingReference: filingReferences[0] || null,
            trackKey: deriveTrackKey(analysis),
            snapshot: snapshotOf(analysis),
            pageOverlaps: analysis.pageOverlaps || [],
            analysis,
            events,
            text: normalizeText(sourceTextFor(analysis)),
        };
    });
    const byReference = new Map();
    for (const document of documents) {
        for (const event of document.events) {
            const ref = normalizedRef(event?.filingReference);
            if (ref && !byReference.has(ref)) byReference.set(ref, document);
        }
    }

    const edges = [];
    const addEdge = (from, to, type, details = {}) => {
        if (!from || !to || from.docId === to.docId || !EDGE_TYPES.has(type)) return;
        if (edges.some((edge) => edge.fromDocId === from.docId && edge.toDocId === to.docId && edge.type === type)) return;
        edges.push({
            id: crypto.createHash('sha256').update(`${from.docId}|${to.docId}|${type}`).digest('hex'),
            fromDocId: from.docId, toDocId: to.docId, type, details,
        });
    };
    const SUPERSESSION_EVENT_RE = /supersed|replac|novi|dopun/i;
    const SUPERSESSION_TEXT_RE = /\b(?:zamjenjuje|stavlja\s+izvan\s+snage|novi\s+diobeni|dopunjeni\s+diobeni|diobeni\s+popis\s+novi|nov[ia]\s+(?:popis|racun))\b/;
    const DEFAULT_TRACK_KEY = 'snapshot|unclassified|none|all';
    for (const document of documents) {
        for (const event of document.events) {
            const eventType = String(event?.eventType || '').toLowerCase();
            const outcome = String(event?.outcome || event?.statedOutcome || '').toLowerCase();
            if (/appeal/.test(eventType)) {
                const refs = [event?.targetFilingReference, ...(event?.referencedFilingReferences || []), ...(event?.citedFilingReferences || [])]
                    .map(normalizedRef).filter(Boolean);
                for (const ref of refs) addEdge(document, byReference.get(ref), 'appeals', { reference: ref, eventType: event?.eventType || null, outcome: outcome || null });
                continue;
            }
            if (/appellate-decision/.test(eventType) && (/overturn/.test(outcome) || /upheld/.test(outcome))) {
                const type = /overturn/.test(outcome) ? 'overturns' : 'upholds';
                const refs = [event?.targetFilingReference, ...(event?.referencedFilingReferences || []), ...(event?.citedFilingReferences || [])]
                    .map(normalizedRef).filter(Boolean);
                for (const ref of refs) addEdge(document, byReference.get(ref), type, { reference: ref, eventType: event?.eventType || null, outcome: outcome || null });
                continue;
            }
            if (/ispravak/.test(document.text)) {
                const refs = [event?.targetFilingReference, ...(event?.referencedFilingReferences || []), ...(event?.citedFilingReferences || [])]
                    .map(normalizedRef).filter(Boolean);
                for (const ref of refs) addEdge(document, byReference.get(ref), 'amends', { reference: ref, eventType: event?.eventType || null, outcome: outcome || null });
                continue;
            }
            const targetRef = normalizedRef(event?.targetFilingReference);
            if (!targetRef) continue;
            const targetDoc = byReference.get(targetRef);
            const sameSpecificTrack = Boolean(targetDoc && document.trackKey === targetDoc.trackKey && document.trackKey !== DEFAULT_TRACK_KEY);
            if (SUPERSESSION_EVENT_RE.test(eventType) || SUPERSESSION_TEXT_RE.test(document.text) || sameSpecificTrack) {
                addEdge(document, targetDoc, 'supersedes', { reference: targetRef, eventType: event?.eventType || null, outcome: outcome || null });
            }
        }
        const explicit = [document.analysis.supersedes, ...(document.analysis.amounts || []).map((row) => row?.supersedes), ...(document.analysis.propertyFlow || []).map((row) => row?.supersedes)]
            .flat().map(normalizedRef).filter(Boolean);
        for (const ref of explicit) addEdge(document, byReference.get(ref), 'supersedes', { reference: ref, explicit: true });
    }

    const currentByTrack = new Map();
    const revisionDiffs = [];
    const inactive = new Set();
    const effectiveSnapshots = new Map();
    for (const edge of edges) {
        const source = documents.find((document) => document.docId === edge.fromDocId);
        const target = documents.find((document) => document.docId === edge.toDocId);
        if (edge.type === 'supersedes') inactive.add(target.docId);
        if (edge.type === 'supersedes' || edge.type === 'amends') {
            const before = effectiveSnapshots.get(target.docId) || target.snapshot;
            const after = edge.type === 'amends' ? overlaySnapshot(before, source.snapshot) : source.snapshot;
            if (edge.type === 'amends') effectiveSnapshots.set(target.docId, after);
            const changes = diffSnapshots(before, after);
            revisionDiffs.push({
                id: crypto.createHash('sha256').update(`${source.docId}|${target.docId}|${edge.type}|${JSON.stringify(changes)}`).digest('hex'),
                docId: source.docId,
                baseDocId: target.docId,
                trackKey: target.trackKey,
                relation: edge.type,
                changes,
            });
            if (edge.type === 'amends') inactive.add(source.docId);
        }
    }

    for (const document of documents) {
        if (inactive.has(document.docId)) continue;
        const state = currentByTrack.get(document.trackKey);
        if (!state) currentByTrack.set(document.trackKey, { trackKey: document.trackKey, docId: document.docId, activeDocIds: [document.docId], snapshot: effectiveSnapshots.get(document.docId) || document.snapshot });
        else {
            state.docId = document.docId;
            state.activeDocIds.push(document.docId);
            state.snapshot = overlaySnapshot(state.snapshot, effectiveSnapshots.get(document.docId) || document.snapshot);
        }
    }
    for (const [docId, snapshot] of effectiveSnapshots) {
        const target = documents.find((document) => document.docId === docId);
        if (!target) continue;
        const state = currentByTrack.get(target.trackKey);
        if (state) {
            state.docId = docId;
            state.snapshot = snapshot;
            state.activeDocIds = [docId];
        }
    }
    const currentState = [...currentByTrack.values()];
    const activeFrontierDocIds = [...new Set(currentState.flatMap((state) => state.activeDocIds))];
    return {
        documents: documents.map(({ analysis, events, text, ...document }) => document),
        edges,
        revisionDiffs,
        currentState,
        activeFrontierDocIds,
        effectiveSnapshots: Object.fromEntries(effectiveSnapshots),
    };
}

module.exports = { EDGE_TYPES: [...EDGE_TYPES], deriveTrackKey, diffSnapshots, overlaySnapshot, buildSupersessionGraph };
