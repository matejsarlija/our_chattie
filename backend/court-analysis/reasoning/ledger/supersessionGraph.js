'use strict';

const crypto = require('node:crypto');
const { normalizeText } = require('../../utils/normalizeText');
const { normalizeFilingReference, isSubnumberedFilingReference } = require('../../utils/proceduralMetadata');

const EDGE_TYPES = new Set(['supersedes', 'amends', 'appeals', 'overturns', 'upholds']);
const DEFAULT_TRACK_KEY = 'snapshot|unclassified|none|all';
const DISPOSITIVE_TOPIC_PATTERNS = [
    ['prigovor', /\bprigovor\w*\b/],
    ['rociste', /\b(?:rocist\w*|poziv\s+na\s+rocist\w*|odredivanj\w*\s+rocist\w*|zakazivanj\w*\s+rocist\w*)\b/],
    ['dioba', /\b(?:diob\w*|namirenj\w*)\b/],
    ['zavrsni_racun', /\bzavrsn\w*\s+racun\w*\b/],
    ['otvaranje', /\botvaranj\w*\s+stecaj\w*\b/],
    ['zakljucenje', /\b(?:zakljucenj\w*|obustav\w*)\s+stecaj\w*\b/],
    ['trazbine', /\b(?:utvrden\w*|osporen\w*|prijavljen\w*)\s+trazbin\w*\b/],
    ['prodaja', /\b(?:prodaj\w*|dosud\w*|drazb\w*)\b/],
    ['troskovi', /\b(?:trosak|troskov\w*|nagrad\w*)\b/],
    ['zalba', /\bzalb\w*\b/],
];

function extractDispositiveTopics(doc = {}) {
    const primaryText = normalizeText([doc.fileName, doc.entryTitle, doc.analysis?.decisionOutcome].filter(Boolean).join(' '));
    const fallbackText = primaryText || normalizeText(doc.analysis?.summary || '');
    const topics = new Set();
    for (const [topic, pattern] of DISPOSITIVE_TOPIC_PATTERNS) {
        if (pattern.test(fallbackText)) topics.add(topic);
    }
    return topics;
}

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

function parseIsoDateMs(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    const iso = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) {
        const ms = Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
        return Number.isNaN(ms) ? null : ms;
    }
    const hr = trimmed.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})\.?$/);
    if (hr) {
        const ms = Date.UTC(Number(hr[3]), Number(hr[2]) - 1, Number(hr[1]));
        return Number.isNaN(ms) ? null : ms;
    }
    return null;
}

const stripRegisterPrefix = (ref) => String(ref || '').replace(/^\d+\.?\s+/, '').trim();

const SNAPSHOT_TRACK_PREFIXES = ['djelomicna_', 'zavrsna|', 'naknadna|', 'ispitane_trazbine|'];
function isSnapshotTrack(trackKey) {
    return typeof trackKey === 'string' && SNAPSHOT_TRACK_PREFIXES.some((prefix) => trackKey.startsWith(prefix));
}

function parseCroatianOrdinalNumber(word) {
    const map = {
        prva: 1, prvi: 1,
        druga: 2, drugi: 2,
        treca: 3, treci: 3,
        cetvrta: 4, cetvrti: 4,
        peta: 5, peti: 5,
        sesta: 6, sesti: 6,
    };
    return map[word] || null;
}

function deriveTrackKey(analysis = {}, preNormalizedText = null) {
    const headerNormalized = normalizeText([
        analysis.fileName,
        analysis.entryTitle,
        analysis.docKind,
        analysis.decisionOutcome,
        ...(analysis.proceduralEvents || []).map((e) => e?.description),
        ...(analysis.metadataProceduralEvents || []).map((e) => e?.description),
    ].filter(Boolean).join(' '));
    const normalized = typeof preNormalizedText === 'string'
        ? preNormalizedText
        : normalizeText(sourceTextFor(analysis));
    const metaText = headerNormalized || normalized;

    let distribution = 'snapshot';
    const numDiobaMatch = metaText.match(/\b(\d+)\.?\s*djelomicn(?:a|i)\s+diob\w*|\bdjelomicn(?:a|i)\s+(?:dioba\s*)?(\d+)\b/);
    const wordDiobaMatch = metaText.match(/\b(prva|prvi|druga|drugi|treca|treci|cetvrta|cetvrti|peta|peti|sesta|sesti)\s+djelomicn(?:a|i)\s+diob\w*/);
    if (numDiobaMatch) {
        distribution = `djelomicna_${numDiobaMatch[1] || numDiobaMatch[2]}`;
    } else if (wordDiobaMatch) {
        const n = parseCroatianOrdinalNumber(wordDiobaMatch[1]);
        distribution = n ? `djelomicna_${n}` : 'djelomicna_1';
    } else if (/\bzavrsn(?:i|a)\s+(?:racun\w*|diob\w*)/.test(metaText)) {
        distribution = 'zavrsna';
    } else if (/\bnaknadn(?:a|i)\s+(?:diob\w*|namirenj\w*)/.test(metaText)) {
        distribution = 'naknadna';
    } else if (/\b(?:ispitn\w*\s+rocist\w*|tablic\w*\s+ispitan\w*\s+trazbin\w*|popis\s+ispitan\w*\s+trazbin\w*|ispitan\w*\s+trazbin\w*)/.test(metaText)) {
        distribution = 'ispitane_trazbine';
    }

    const hasRank1 = /\b(?:i\.?|prvi|prvog)\s+vis\w+\s+(?:isplatn\w+\s+)?red/.test(normalized)
        || /\b(?:i\.?|prvi)\s+i\s+(?:ii\.?|drugi)\s+vis\w+/.test(normalized);
    const hasRank2 = /\b(?:ii\.?|drugi|drugog)\s+vis\w+\s+(?:isplatn\w+\s+)?red/.test(normalized);
    const rank = (hasRank1 && hasRank2)
        ? 'multi_red'
        : hasRank2
            ? 'II_visi_red'
            : hasRank1
                ? 'I_visi_red'
                : /\bniz\w+\s+(?:isplatn\w+\s+)?red/.test(normalized)
                    ? 'nizi_red'
                    : 'unclassified';

    const posebniMatch = normalized.match(/posebno\s+ispitno\s+rocist.{0,50}?(\d{1,2}[.\-/]\d{1,2}[.\-/]\d{4}|\d{4}-\d{2}-\d{2})/);
    const opceMatch = distribution === 'ispitane_trazbine'
        ? normalized.match(/ispitno\s+rocist.{0,50}?(\d{1,2}[.\-/]\d{1,2}[.\-/]\d{4}|\d{4}-\d{2}-\d{2})/)
        : null;
    const hearing = posebniMatch
        ? `posebno_ispitno_rociste:${posebniMatch[1].replace(/[.\/]/g, '-')}`
        : opceMatch
            ? `ispitno_rociste:${opceMatch[1].replace(/[.\/]/g, '-')}`
            : 'none';

    let parcel = null;
    if (/razlucn/.test(normalized)) {
        const zkMatch = normalized.match(/(?:zk\.?\s*ul\.?|zemljisn(?:a|e)\s+knjig\w*\s+ulozak)\s*(\d+[\w/-]*)/u);
        if (zkMatch) {
            const lookback = normalized.slice(Math.max(0, zkMatch.index - 90), zkMatch.index);
            const koMatches = [...lookback.matchAll(/k\.?\s*o\.?\s*([\p{L}\d -]+)/gu)];
            const koMatch = koMatches[koMatches.length - 1] || null;
            parcel = `razlucno_namirenje:${(koMatch?.[1] || 'nepoznato').trim().replace(/\s+/g, '_')}_${zkMatch[1]}`;
        }
    }

    const filing = [...(analysis.proceduralEvents || []), ...(analysis.metadataProceduralEvents || [])]
        .map((event) => normalizedRef(event?.filingReference)).find(Boolean);
    const decision = distribution === 'snapshot' && !parcel && /rjesen|presud|odluk|zakljuc/.test(headerNormalized) && filing
        ? `odluka:${filing}`
        : null;
    const subject = parcel || decision || 'all';
    return [distribution, rank, hearing, subject].join('|');
}

function rowIdentity(row = {}) {
    const registry = String(row.claimRegistryNumber || '').trim();
    if (registry) return `claim:${registry.toLocaleLowerCase('en-US')}`;
    const ref = normalizedRef(row.filingReference);
    const party = normalizeText(row.recipientName || row.payerName || row.transferee || row.transferor || '').replace(/[^a-z0-9]+/g, ' ').trim();
    const desc = normalizeText(row.description || row.quote || '').replace(/[^a-z0-9]+/g, ' ').trim();
    const amt = row.amount ?? row.value ?? '';
    if (ref) return `filing:${ref.toLocaleLowerCase('en-US')}|${party}|${desc}|${amt}`;
    return `description:${party}|${desc}`;
}

const PROVENANCE_NOISE_KEYS = new Set([
    'sourceChunkId', 'sourcePages', 'quote', 'sourceStartIndex', 'sourceEndIndex',
    'sourceEntryIndex', 'sourceDocumentLinkId', 'filings', 'doc', 'docId',
]);

function stripProvenanceForDiff(row = {}) {
    const clean = {};
    for (const [k, v] of Object.entries(row)) {
        if (!PROVENANCE_NOISE_KEYS.has(k)) clean[k] = v;
    }
    return clean;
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
        else if (JSON.stringify(stripProvenanceForDiff(row)) !== JSON.stringify(stripProvenanceForDiff(next.get(key)))) {
            changes.push({ key, change: 'updated', before: row, after: next.get(key) });
        }
    }
    for (const [key, row] of next) if (!previous.has(key)) changes.push({ key, change: 'added', before: null, after: row });
    return changes;
}

function buildDiffSummary(changes = []) {
    let added = 0;
    let updated = 0;
    let removed = 0;
    let deltaNote = '';
    for (const c of changes) {
        if (c.change === 'added') added += 1;
        else if (c.change === 'removed') removed += 1;
        else if (c.change === 'updated') {
            updated += 1;
            if (!deltaNote) {
                const beforeVal = c.before?.amount ?? c.before?.value ?? null;
                const afterVal = c.after?.amount ?? c.after?.value ?? null;
                const unit = c.after?.currency || c.before?.currency || '';
                if (beforeVal !== null && afterVal !== null && beforeVal !== afterVal) {
                    deltaNote = unit === '%'
                        ? `; ${beforeVal}% -> ${afterVal}%`
                        : `; ${beforeVal}${unit ? ` ${unit}` : ''} -> ${afterVal}${unit ? ` ${unit}` : ''}`;
                }
            }
        }
    }
    return `${changes.length} izmjena (${added} dodano, ${updated} ažurirano, ${removed} uklonjeno)${deltaNote}`;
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

function shouldPreferRefOwner(candidate, existing) {
    if (!existing) return true;
    const candIsRuling = candidate.docLane === 'court_ruling';
    const existIsRuling = existing.docLane === 'court_ruling';
    if (candIsRuling !== existIsRuling) return candIsRuling;
    const candMs = parseIsoDateMs(candidate.date);
    const existMs = parseIsoDateMs(existing.date);
    if (candMs !== null && existMs !== null && candMs !== existMs) {
        return candMs < existMs;
    }
    return false;
}

function compareDocsChronologically(a, b) {
    const aMs = parseIsoDateMs(a?.date);
    const bMs = parseIsoDateMs(b?.date);
    if (aMs !== null && bMs !== null && aMs !== bMs) return aMs - bMs;
    if (aMs !== null && bMs === null) return -1;
    if (aMs === null && bMs !== null) return 1;
    const aIdx = Number.isInteger(a?.sourceEntryIndex) ? a.sourceEntryIndex : Number.MAX_SAFE_INTEGER;
    const bIdx = Number.isInteger(b?.sourceEntryIndex) ? b.sourceEntryIndex : Number.MAX_SAFE_INTEGER;
    if (aIdx !== bIdx) return aIdx - bIdx;
    return String(a?.docId || '').localeCompare(String(b?.docId || ''));
}

function buildSupersessionGraph(analyses = []) {
    const list = (Array.isArray(analyses) ? analyses : []).filter((item) => item && typeof item === 'object');
    const documents = list.map((analysis, index) => {
        const docId = String(analysis.docId || analysis.id || analysis.fileName || `document-${index + 1}`);
        const normSource = normalizeText(sourceTextFor(analysis));
        const metaEvents = Array.isArray(analysis.metadataProceduralEvents) ? analysis.metadataProceduralEvents : [];
        const procEvents = Array.isArray(analysis.proceduralEvents) ? analysis.proceduralEvents : [];
        const events = [...procEvents, ...metaEvents];
        const metaOwnRefs = metaEvents
            .filter((event) => !event?.targetFilingReference)
            .map((event) => normalizedRef(event?.filingReference))
            .filter(Boolean);
        const procOwnRefs = procEvents
            .filter((event) => !event?.targetFilingReference)
            .map((event) => normalizedRef(event?.filingReference))
            .filter(Boolean);
        const ownRefs = [...new Set([...metaOwnRefs, ...procOwnRefs].filter(Boolean))];
        const allFilingRefs = events.map((event) => normalizedRef(event?.filingReference)).filter(Boolean);
        const snapshot = snapshotOf(analysis);
        const docLane = analysis.docLane || analysis.extraction?.docLane || null;
        return {
            docId,
            fileName: analysis.fileName || null,
            date: analysis.decisionDate || analysis.entryDate || null,
            hasDecisionDate: Boolean(analysis.decisionDate),
            docLane,
            entryTitle: analysis.entryTitle || null,
            sourceEntryIndex: Number.isInteger(analysis.sourceEntryIndex) ? analysis.sourceEntryIndex : null,
            filingReference: ownRefs[0] || allFilingRefs[0] || null,
            trackKey: deriveTrackKey(analysis, normSource),
            snapshot,
            amountRowCount: snapshot.amounts.length,
            propertyRowCount: snapshot.propertyFlow.length,
            pageOverlaps: analysis.pageOverlaps || [],
            analysis,
            events,
            ownRefs,
            text: normSource,
        };
    }).sort(compareDocsChronologically);

    const docById = new Map(documents.map((document) => [document.docId, document]));
    const byReference = new Map();
    const byUnprefixedReference = new Map();
    for (const document of documents) {
        for (const ref of document.ownRefs) {
            const existing = byReference.get(ref);
            if (shouldPreferRefOwner(document, existing)) {
                byReference.set(ref, document);
            }
            const unprefixed = stripRegisterPrefix(ref);
            if (unprefixed && unprefixed !== ref) {
                const existingUnpref = byUnprefixedReference.get(unprefixed);
                if (shouldPreferRefOwner(document, existingUnpref)) {
                    byUnprefixedReference.set(unprefixed, document);
                }
            }
        }
    }
    const resolveTargetByRef = (ref) => {
        if (!ref) return null;
        return byReference.get(ref) || byUnprefixedReference.get(stripRegisterPrefix(ref)) || null;
    };

    const edges = [];
    const seenEdges = new Set();
    const addEdge = (from, to, type, details = {}) => {
        if (!from || !to || from.docId === to.docId || !EDGE_TYPES.has(type)) return;
        if (type === 'supersedes' || type === 'overturns') {
            const fromMs = parseIsoDateMs(from.date);
            const toMs = parseIsoDateMs(to.date);
            const allowDecisionVsEntry = from.hasDecisionDate && !to.hasDecisionDate;
            if (fromMs !== null && toMs !== null && !allowDecisionVsEntry && (toMs - fromMs) > 7 * 86400000) {
                return;
            }
        }
        const edgeKey = `${from.docId}|${to.docId}|${type}`;
        if (seenEdges.has(edgeKey)) return;
        seenEdges.add(edgeKey);
        edges.push({
            id: crypto.createHash('sha256').update(edgeKey).digest('hex'),
            fromDocId: from.docId, toDocId: to.docId, type, details,
        });
    };
    const SUPERSESSION_EVENT_RE = /supersed|replac|novi|dopun/i;
    const SUPERSESSION_TEXT_RE = /\b(?:zamjenjuje|stavlja\s+izvan\s+snage|novi\s+diobeni|dopunjeni\s+diobeni|diobeni\s+popis\s+novi|nov[ia]\s+(?:popis|racun))\b/;
    const CORRECTION_HEADER_RE = /\bispravak\b/i;
    const EXPLICIT_AMENDMENT_TITLE_RE = /\b(?:ispravak|ispravk[aeu]|ispravlja|dopun[aeu]?)\b/i;
    const EXPLICIT_AMENDMENT_SUMMARY_RE = /^\s*(?:rje[sš]enje\s+o\s+ispravku|ispravak\b|dopunsko\s+rje[sš]enje|dopuna\b)/i;

    const addGuardedEdge = (from, to, type, details = {}) => {
        if (!from || !to || from.docId === to.docId || !EDGE_TYPES.has(type)) return;
        if (type === 'amends' && from.docLane === 'court_ruling' && to.docLane === 'court_ruling') {
            const fromHeader = normalizeText([from.fileName, from.entryTitle].filter(Boolean).join(' '));
            const fromSummary = from.analysis?.summary || '';
            const hasExplicitAmendmentSignal = String(details.eventType || '').toLowerCase() === 'correction'
                || EXPLICIT_AMENDMENT_TITLE_RE.test(fromHeader)
                || EXPLICIT_AMENDMENT_SUMMARY_RE.test(fromSummary);
            const citesTargetOfAmendment = Boolean(details.isExplicitTarget);
            const fromTopics = extractDispositiveTopics(from);
            const toTopics = extractDispositiveTopics(to);
            const hasSharedTopic = [...fromTopics].some((topic) => toTopics.has(topic));
            if (fromTopics.size > 0 && toTopics.size > 0 && !hasSharedTopic) {
                if (!(hasExplicitAmendmentSignal && citesTargetOfAmendment)) {
                    return;
                }
            } else if (!citesTargetOfAmendment && !hasExplicitAmendmentSignal) {
                return;
            }
        }
        addEdge(from, to, type, details);
    };

    for (const document of documents) {
        const titleHeaderText = [document.fileName, document.entryTitle].filter(Boolean).join(' ');
        const isCorrectionHeader = CORRECTION_HEADER_RE.test(titleHeaderText)
            || EXPLICIT_AMENDMENT_SUMMARY_RE.test(document.analysis.summary || '');

        for (const event of document.events) {
            const eventType = String(event?.eventType || '').toLowerCase();
            const outcome = String(event?.outcome || event?.statedOutcome || '').toLowerCase();
            if (/appeal/.test(eventType)) {
                const refs = [event?.targetFilingReference, ...(event?.referencedFilingReferences || []), ...(event?.citedFilingReferences || [])]
                    .map(normalizedRef).filter(Boolean);
                for (const ref of refs) addEdge(document, resolveTargetByRef(ref), 'appeals', { reference: ref, eventType: event?.eventType || null, outcome: outcome || null });
                continue;
            }
            if (/appellate-decision/.test(eventType) && (/overturn|modif|preinac|remand|vrac|ukid/.test(outcome) || /upheld|uphold|potvrd/.test(outcome))) {
                const type = /overturn|modif|preinac|remand|vrac|ukid/.test(outcome) ? 'overturns' : 'upholds';
                const refs = [event?.targetFilingReference, ...(event?.referencedFilingReferences || []), ...(event?.citedFilingReferences || [])]
                    .map(normalizedRef).filter(Boolean);
                for (const ref of refs) addEdge(document, resolveTargetByRef(ref), type, { reference: ref, eventType: event?.eventType || null, outcome: outcome || null });
                continue;
            }
            if (eventType === 'correction' || isCorrectionHeader) {
                const explicitTargetRef = normalizedRef(event?.targetFilingReference);
                const refs = [event?.targetFilingReference, ...(event?.referencedFilingReferences || []), ...(event?.citedFilingReferences || [])]
                    .map(normalizedRef).filter(Boolean);
                for (const ref of refs) {
                    addGuardedEdge(document, resolveTargetByRef(ref), 'amends', {
                        reference: ref,
                        eventType: event?.eventType || null,
                        outcome: outcome || null,
                        isExplicitTarget: Boolean(explicitTargetRef && ref === explicitTargetRef),
                    });
                }
                continue;
            }
            const targetRef = normalizedRef(event?.targetFilingReference);
            if (!targetRef) continue;
            const targetDoc = resolveTargetByRef(targetRef);
            const sameSpecificTrack = Boolean(targetDoc && document.trackKey === targetDoc.trackKey && document.trackKey !== DEFAULT_TRACK_KEY);
            if (SUPERSESSION_EVENT_RE.test(eventType) || SUPERSESSION_TEXT_RE.test(document.text) || sameSpecificTrack) {
                addEdge(document, targetDoc, 'supersedes', { reference: targetRef, eventType: event?.eventType || null, outcome: outcome || null });
            }
        }
        const explicit = [document.analysis.supersedes, ...(document.analysis.amounts || []).map((row) => row?.supersedes), ...(document.analysis.propertyFlow || []).map((row) => row?.supersedes)]
            .flat().map(normalizedRef).filter(Boolean);
        for (const ref of explicit) addEdge(document, resolveTargetByRef(ref), 'supersedes', { reference: ref, explicit: true });
    }

    // Chronological supersedes on snapshot tracks (dioba, ispitane_trazbine, zavrsna, naknadna)
    const docsBySnapshotTrack = new Map();
    for (const document of documents) {
        if (!isSnapshotTrack(document.trackKey)) continue;
        if (!docsBySnapshotTrack.has(document.trackKey)) docsBySnapshotTrack.set(document.trackKey, []);
        docsBySnapshotTrack.get(document.trackKey).push(document);
    }
    const hasNonSupersedesEdgeBetween = (a, b) => edges.some(
        (e) => ((e.fromDocId === a.docId && e.toDocId === b.docId) || (e.fromDocId === b.docId && e.toDocId === a.docId))
            && e.type !== 'supersedes',
    );
    for (const [trackKey, trackDocs] of docsBySnapshotTrack) {
        if (trackDocs.length < 2) continue;
        for (let i = 1; i < trackDocs.length; i += 1) {
            const prev = trackDocs[i - 1];
            const curr = trackDocs[i];
            const currHeader = [curr.fileName, curr.entryTitle].filter(Boolean).join(' ');
            const isCurrCorrection = CORRECTION_HEADER_RE.test(currHeader) || EXPLICIT_AMENDMENT_SUMMARY_RE.test(curr.analysis?.summary || '');
            if (isCurrCorrection || hasNonSupersedesEdgeBetween(curr, prev)) continue;
            const prevMs = parseIsoDateMs(prev.date);
            const currMs = parseIsoDateMs(curr.date);
            const strictlyNewer = (prevMs !== null && currMs !== null && currMs > prevMs)
                || (prevMs === currMs && Number.isInteger(curr.sourceEntryIndex) && Number.isInteger(prev.sourceEntryIndex) && curr.sourceEntryIndex < prev.sourceEntryIndex);
            const hasOverlapSignal = Array.isArray(curr.pageOverlaps) && curr.pageOverlaps.some((ov) => ov?.otherDocId === prev.docId);
            if (strictlyNewer || hasOverlapSignal) {
                addEdge(curr, prev, 'supersedes', { chronological: true, trackKey, overlapSignal: hasOverlapSignal });
            }
        }
    }

    // Sort edges chronologically by source document for deterministic multi-amendment overlays
    const docOrder = new Map(documents.map((d, idx) => [d.docId, idx]));
    edges.sort((a, b) => (docOrder.get(a.fromDocId) ?? 0) - (docOrder.get(b.fromDocId) ?? 0));

    const currentByTrack = new Map();
    const revisionDiffs = [];
    const inactive = new Set();
    const effectiveSnapshots = new Map();
    for (const edge of edges) {
        const source = docById.get(edge.fromDocId);
        const target = docById.get(edge.toDocId);
        if (!source || !target) continue;
        if (edge.type === 'supersedes' || edge.type === 'overturns') inactive.add(target.docId);
        if (edge.type === 'supersedes' || edge.type === 'amends') {
            const before = effectiveSnapshots.get(target.docId) || target.snapshot;
            const after = edge.type === 'amends' ? overlaySnapshot(before, source.snapshot) : source.snapshot;
            if (edge.type === 'amends') effectiveSnapshots.set(target.docId, after);
            const changes = diffSnapshots(before, after);
            revisionDiffs.push({
                id: crypto.createHash('sha256').update(`${source.docId}|${target.docId}|${edge.type}|${JSON.stringify(changes)}`).digest('hex'),
                docId: source.docId,
                baseDocId: target.docId,
                fileName: source.fileName || null,
                baseFileName: target.fileName || null,
                filingReference: source.filingReference || null,
                baseFilingReference: target.filingReference || null,
                trackKey: target.trackKey,
                relation: edge.type,
                summary: buildDiffSummary(changes),
                changes,
            });
            if (edge.type === 'amends') inactive.add(source.docId);
        }
    }

    for (const document of documents) {
        if (inactive.has(document.docId)) continue;
        const state = currentByTrack.get(document.trackKey);
        if (!state) {
            currentByTrack.set(document.trackKey, {
                trackKey: document.trackKey,
                docId: document.docId,
                filingReference: document.filingReference || null,
                fileName: document.fileName || null,
                date: document.date || null,
                activeDocIds: [document.docId],
                snapshot: effectiveSnapshots.get(document.docId) || document.snapshot,
            });
        } else {
            state.docId = document.docId;
            state.filingReference = document.filingReference || state.filingReference || null;
            state.fileName = document.fileName || state.fileName || null;
            state.date = document.date || state.date || null;
            state.activeDocIds.push(document.docId);
            if (document.trackKey !== DEFAULT_TRACK_KEY || documents.length <= 2) {
                state.snapshot = overlaySnapshot(state.snapshot, effectiveSnapshots.get(document.docId) || document.snapshot);
            }
        }
    }
    for (const [docId, snapshot] of effectiveSnapshots) {
        if (inactive.has(docId)) continue;
        const target = docById.get(docId);
        if (!target) continue;
        const state = currentByTrack.get(target.trackKey);
        if (state) {
            state.snapshot = snapshot;
            if (!state.activeDocIds.includes(docId)) {
                state.activeDocIds.push(docId);
            }
        }
    }
    const currentState = [...currentByTrack.values()];
    const activeFrontierDocIds = [...new Set(currentState.flatMap((state) => state.activeDocIds))];
    return {
        documents: documents.map(({ analysis, events, ownRefs, text, hasDecisionDate, ...document }) => document),
        edges,
        revisionDiffs,
        currentState,
        activeFrontierDocIds,
        effectiveSnapshots: Object.fromEntries(effectiveSnapshots),
    };
}

module.exports = { EDGE_TYPES: [...EDGE_TYPES], deriveTrackKey, diffSnapshots, overlaySnapshot, buildSupersessionGraph };
