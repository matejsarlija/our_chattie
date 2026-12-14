'use strict';

const fs = require('node:fs');

const MAX_TOOL_RESULT_CHARS = 6000;
const MAX_VISION_PAGES = 4;

const CLOYSTER_TOOL_DEFINITIONS = Object.freeze([
    {
        type: 'function',
        function: {
            name: 'query_facts',
            description: 'Query extracted facts (amounts, properties, parties, procedural outcomes) from SQLite run_facts.',
            parameters: {
                type: 'object',
                properties: {
                    kind: { type: 'string', enum: ['amount', 'property', 'party', 'procedural_outcome'] },
                    partyId: { type: 'string' },
                    grounded: { type: 'boolean' },
                    activeOnly: { type: 'boolean' },
                    docLane: { type: 'string', enum: ['noise_attachment', 'admin_notice', 'creditor_schedule', 'court_ruling', 'contract_or_substantive_filing'] },
                    q: { type: 'string' },
                    sortBy: { type: 'string', enum: ['default', 'amount_desc', 'date_desc'] },
                    limit: { type: 'integer', minimum: 1, maximum: 50 },
                    offset: { type: 'integer', minimum: 0 },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'query_creditor',
            description: 'Look up a creditor or party by name, OIB, or canonical partyId across active facts and party registry.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string' },
                    oib: { type: 'string' },
                    partyId: { type: 'string' },
                    limit: { type: 'integer', minimum: 1, maximum: 30 },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'query_diffs',
            description: 'Query supersession revision diffs and document edges (supersedes, amends, appeals, overturns, upholds).',
            parameters: {
                type: 'object',
                properties: {
                    trackKey: { type: 'string' },
                    docId: { type: 'string' },
                    limit: { type: 'integer', minimum: 1, maximum: 50 },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'fts_search',
            description: 'Full-text search (FTS5 BM25) over Croatian court document chunks in run_chunks_fts.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string' },
                    operator: { type: 'string', enum: ['AND', 'OR'] },
                    limit: { type: 'integer', minimum: 1, maximum: 20 },
                    offset: { type: 'integer', minimum: 0 },
                },
                required: ['query'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'read_chunk',
            description: 'Read full text and metadata of a specific run_chunks record by chunkId, or list chunks for a docId/page.',
            parameters: {
                type: 'object',
                properties: {
                    chunkId: { type: 'string' },
                    docId: { type: 'string' },
                    page: { type: 'integer', minimum: 1 },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'inspect_page_vision',
            description: 'Inspect a specific PDF page visually (hard-capped at 4 pages per run). Falls back to SQLite transcript if PDF is unavailable.',
            parameters: {
                type: 'object',
                properties: {
                    docId: { type: 'string' },
                    page: { type: 'integer', minimum: 1 },
                },
                required: ['docId', 'page'],
            },
        },
    },
]);

function compactFact(f) {
    if (!f || typeof f !== 'object') return f;
    const rawQuote = f.raw?.quote || f.quote || null;
    const quote = typeof rawQuote === 'string' && rawQuote.length > 180
        ? `${rawQuote.slice(0, 177)}...`
        : rawQuote;
    return {
        id: f.id ?? null,
        kind: f.kind ?? null,
        description: f.description ?? null,
        value: f.value ?? null,
        currency: f.currency ?? null,
        valueEur: f.valueEur ?? null,
        amountRole: f.amountRole ?? null,
        eventType: f.eventType ?? null,
        isplatniRed: f.isplatniRed ?? null,
        claimRegistryNumber: f.claimRegistryNumber ?? null,
        filingReference: f.filingReference ?? null,
        canonicalPartyId: f.canonicalPartyId ?? null,
        date: f.date ?? null,
        grounded: Boolean(f.grounded),
        chunkId: f.sourceChunkId ?? f.chunkId ?? null,
        docId: f.docId ?? null,
        docLane: f.docLane ?? f.raw?.docLane ?? null,
        sourcePages: Array.isArray(f.sourcePages) ? f.sourcePages : [],
        quote,
    };
}

function truncateToolOutput(payload, maxChars = MAX_TOOL_RESULT_CHARS) {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
    if (raw.length <= maxChars) return raw;
    const suffix = '…[truncated]';
    return raw.slice(0, Math.max(0, maxChars - suffix.length)) + suffix;
}

function packToolArrayResponse({
    arrayKey = 'items',
    items = [],
    total = items.length,
    extraFields = {},
    maxChars = MAX_TOOL_RESULT_CHARS,
} = {}) {
    const packed = [];
    for (const item of items) {
        const candidate = {
            ...extraFields,
            [arrayKey]: [...packed, item],
            returnedCount: packed.length + 1,
            total,
            truncated: packed.length + 1 < total,
        };
        if (JSON.stringify(candidate).length > maxChars) break;
        packed.push(item);
    }
    const finalPayload = {
        ...extraFields,
        [arrayKey]: packed,
        returnedCount: packed.length,
        total,
        truncated: packed.length < total,
    };
    const serialized = JSON.stringify(finalPayload);
    return serialized.length <= maxChars ? serialized : truncateToolOutput(finalPayload, maxChars);
}

function compactPartyMatch(p) {
    if (!p || typeof p !== 'object') return p;
    const aliases = Array.isArray(p.aliases) ? p.aliases : [];
    return {
        partyId: p.partyId ?? null,
        canonicalName: p.canonicalName ?? null,
        oib: p.oib ?? null,
        roles: Array.isArray(p.roles) ? p.roles : [],
        aliases: aliases.slice(0, 5),
        aliasCount: aliases.length,
        activeClaimTotalEur: p.activeClaimTotalEur ?? 0,
        factCount: p.factCount ?? 0,
    };
}

function compactRevisionDiff(d) {
    if (!d || typeof d !== 'object') return d;
    const rawChanges = Array.isArray(d.changes) ? d.changes : [];
    const compactedChanges = rawChanges.slice(0, 12).map((c) => ({
        key: c.key ?? null,
        change: c.change ?? null,
        description: c.description ?? c.after?.description ?? c.before?.description ?? null,
        beforeAmount: c.beforeAmount ?? c.before?.valueEur ?? c.before?.value ?? c.before?.amount ?? null,
        afterAmount: c.afterAmount ?? c.after?.valueEur ?? c.after?.value ?? c.after?.amount ?? null,
        currency: c.currency ?? c.after?.currency ?? c.before?.currency ?? null,
        chunkId: c.chunkId ?? c.after?.sourceChunkId ?? c.after?.chunkId ?? c.before?.sourceChunkId ?? c.before?.chunkId ?? null,
    }));
    return {
        id: d.id ?? null,
        docId: d.docId ?? null,
        baseDocId: d.baseDocId ?? null,
        fileName: d.fileName ?? null,
        baseFileName: d.baseFileName ?? null,
        filingReference: d.filingReference ?? null,
        baseFilingReference: d.baseFilingReference ?? null,
        trackKey: d.trackKey ?? null,
        relation: d.relation ?? null,
        summary: d.summary ?? null,
        changeCount: rawChanges.length,
        changes: compactedChanges,
    };
}

function diversifyFtsChunks(chunks, limit, maxPerDoc = 3) {
    if (!Array.isArray(chunks) || chunks.length <= limit) return chunks || [];
    const perDocCount = new Map();
    const primary = [];
    const overflow = [];
    for (const chunk of chunks) {
        const docKey = chunk.docId || chunk.doc_id || '__unknown__';
        const count = perDocCount.get(docKey) || 0;
        if (count < maxPerDoc) {
            perDocCount.set(docKey, count + 1);
            primary.push(chunk);
        } else {
            overflow.push(chunk);
        }
    }
    if (primary.length >= limit) return primary.slice(0, limit);
    return [...primary, ...overflow.slice(0, limit - primary.length)];
}

function parsePageNumbers(rawJson) {
    try {
        const parsed = JSON.parse(rawJson || '[]');
        if (!Array.isArray(parsed)) return [];
        return [...new Set(parsed.filter((n) => Number.isFinite(Number(n))).map(Number))].sort((a, b) => a - b);
    } catch {
        return [];
    }
}

function getFallbackTranscriptFromStore({ sqliteStore, runId, docId, page }) {
    if (!sqliteStore?.db || !runId) return null;
    try {
        const hasPage = Number.isInteger(page);
        const chunks = hasPage
            ? sqliteStore.db.prepare(
                'SELECT chunk_id, page_numbers_json, text FROM run_chunks WHERE run_id = ? AND doc_id = ? ORDER BY rowid',
            ).all(runId, docId)
            : sqliteStore.db.prepare(
                'SELECT chunk_id, page_numbers_json, text FROM run_chunks WHERE run_id = ? AND doc_id = ? ORDER BY rowid LIMIT 3',
            ).all(runId, docId);
        const matching = hasPage
            ? chunks.filter((c) => parsePageNumbers(c.page_numbers_json).includes(page))
            : chunks;
        // #18 — when a page was requested but no chunk carries that page in
        // page_numbers_json, the first chunks are NOT page N: report
        // pageMatched = false so callers can emit explicit metadata instead of
        // silently masquerading the document head as the requested page.
        const pageMatched = !hasPage || matching.length > 0;
        const selected = (pageMatched ? matching : chunks).slice(0, 3);
        if (selected.length === 0) return null;
        return {
            transcript: selected.map((c) => `[${c.chunk_id}] ${c.text}`).join('\n\n').slice(0, 4000),
            pageMatched,
            totalChunks: chunks.length,
            fallbackChunkIds: selected.map((c) => c.chunk_id),
        };
    } catch {
        return null;
    }
}

function buildTranscriptFallbackResult({ sqliteStore, runId, docId, page, reason }) {
    const fallback = getFallbackTranscriptFromStore({ sqliteStore, runId, docId, page });
    const result = {
        available: false,
        found: false,
        docId,
        page,
        reason,
        fallbackTranscript: fallback ? fallback.transcript : null,
    };
    if (fallback && Number.isInteger(page) && fallback.pageMatched === false) {
        result.reason = 'page_metadata_unavailable';
        result.pageMetadataAvailable = false;
        result.fallbackChunks = fallback.fallbackChunkIds;
        result.note = `No stored chunk of doc ${docId} carries page ${page} in page_numbers_json; fallbackChunks are the document's first chunks, not page ${page}.`;
    }
    return result;
}

function createCloysterToolExecutor({
    sqliteStore = null,
    runId = null,
    evidencePackage = null,
    visionHandler = null,
    maxVisionPages = MAX_VISION_PAGES,
    maxResultChars = MAX_TOOL_RESULT_CHARS,
} = {}) {
    const visionPagesSeen = new Set();

    const docPathByDocId = new Map();
    for (const doc of Array.isArray(evidencePackage?.sourceDocuments) ? evidencePackage.sourceDocuments : []) {
        if (doc?.docId && doc?.filePath) {
            docPathByDocId.set(doc.docId, doc.filePath);
        }
    }

    async function executeTool(name, rawArgs = {}) {
        const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};

        if (name === 'query_facts') {
            if (!sqliteStore?.listRunFacts || !runId) {
                return truncateToolOutput({ facts: [], total: 0, note: 'SQLite store unavailable' }, maxResultChars);
            }
            const limit = Math.min(Math.max(1, Number(args.limit) || 20), 50);
            const offset = Math.max(0, Number(args.offset) || 0);
            const res = sqliteStore.listRunFacts({
                runId,
                kind: args.kind || undefined,
                partyId: args.partyId || undefined,
                grounded: args.grounded,
                activeOnly: args.activeOnly === true,
                q: args.q || undefined,
                docLane: args.docLane || undefined,
                sortBy: args.sortBy || undefined,
                limit,
                offset,
            });
            return packToolArrayResponse({
                arrayKey: 'facts',
                items: (res.facts || []).map(compactFact),
                total: res.total ?? 0,
                maxChars: maxResultChars,
            });
        }

        if (name === 'query_creditor') {
            const limit = Math.min(Math.max(1, Number(args.limit) || 15), 30);
            const q = String(args.oib || args.query || '').trim();
            let partyMatches = [];
            if (sqliteStore?.listRunParties && runId && (q || args.partyId)) {
                const partiesRes = sqliteStore.listRunParties({
                    runId,
                    partyId: args.partyId ? String(args.partyId) : undefined,
                    search: q || undefined,
                    limit,
                    offset: 0,
                });
                partyMatches = (partiesRes.parties || []).slice(0, limit);
            }

            const NON_PARTY_FACT_KINDS = ['amount', 'property', 'procedural_outcome'];
            let facts = [];
            let totalFacts = 0;
            const fetchPrioritizedCreditorFacts = (filterParams) => {
                const seenIds = new Set();
                const picked = [];
                let countTotal = 0;
                const nonPartyRes = sqliteStore.listRunFacts({
                    runId,
                    ...filterParams,
                    kind: NON_PARTY_FACT_KINDS,
                    activeOnly: true,
                    sortBy: 'amount_desc',
                    limit,
                    offset: 0,
                });
                countTotal += nonPartyRes.total ?? (nonPartyRes.facts || []).length;
                for (const f of nonPartyRes.facts || []) {
                    if (!f || seenIds.has(f.id)) continue;
                    seenIds.add(f.id);
                    picked.push(f);
                    if (picked.length >= limit) break;
                }
                if (picked.length < limit) {
                    const remaining = limit - picked.length;
                    const partyRes = sqliteStore.listRunFacts({
                        runId,
                        ...filterParams,
                        kind: 'party',
                        activeOnly: true,
                        limit: remaining,
                        offset: 0,
                    });
                    const newRows = (partyRes.facts || []).filter((f) => f && !seenIds.has(f.id));
                    if (newRows.length > 0) {
                        countTotal += partyRes.total ?? newRows.length;
                    }
                    for (const f of newRows) {
                        seenIds.add(f.id);
                        picked.push(f);
                        if (picked.length >= limit) break;
                    }
                } else {
                    const partyCountRes = sqliteStore.listRunFacts({
                        runId,
                        ...filterParams,
                        kind: 'party',
                        activeOnly: true,
                        limit: 1,
                        offset: 0,
                    });
                    const onlyNewParty = (partyCountRes.facts || []).some((f) => f && !seenIds.has(f.id));
                    if (onlyNewParty && Number.isFinite(partyCountRes.total)) {
                        countTotal += partyCountRes.total;
                    }
                }
                return { facts: picked, total: countTotal };
            };

            if (sqliteStore?.listRunFacts && runId) {
                if (args.partyId) {
                    const res = fetchPrioritizedCreditorFacts({ partyId: args.partyId });
                    facts = res.facts;
                    totalFacts = res.total;
                } else if (partyMatches.length > 0) {
                    const seenIds = new Set();
                    for (const party of partyMatches.slice(0, 5)) {
                        const res = fetchPrioritizedCreditorFacts({ partyId: party.partyId });
                        totalFacts += res.total;
                        for (const f of res.facts) {
                            if (seenIds.has(f.id)) continue;
                            seenIds.add(f.id);
                            facts.push(f);
                            if (facts.length >= limit) break;
                        }
                        if (facts.length >= limit) break;
                    }
                } else {
                    const res = fetchPrioritizedCreditorFacts({ q: q || undefined });
                    facts = res.facts;
                    totalFacts = res.total;
                }
            }

            const digestMatches = (evidencePackage?.creditorDigest?.topCreditors || []).filter((c) => {
                if (args.partyId && c.canonicalPartyId === args.partyId) return true;
                if (args.oib && c.oib === args.oib) return true;
                if (q) return String(c.creditor || '').toLowerCase().includes(q.toLowerCase());
                return false;
            });
            const nonPartyFacts = facts.filter((f) => f?.kind !== 'party');
            const partyFacts = facts.filter((f) => f?.kind === 'party');
            const prioritizedFacts = [...nonPartyFacts, ...partyFacts].slice(0, limit);
            return packToolArrayResponse({
                arrayKey: 'facts',
                items: prioritizedFacts.map(compactFact),
                total: totalFacts,
                extraFields: {
                    parties: partyMatches.map(compactPartyMatch),
                    digestMatches,
                    totalFacts,
                },
                maxChars: maxResultChars,
            });
        }

        if (name === 'query_diffs') {
            const limit = Math.min(Math.max(1, Number(args.limit) || 25), 50);
            if (sqliteStore?.db && runId) {
                const diffRows = args.trackKey
                    ? sqliteStore.db.prepare('SELECT * FROM revision_diffs WHERE run_id = ? AND track_key = ? ORDER BY id').all(runId, String(args.trackKey))
                    : sqliteStore.db.prepare('SELECT * FROM revision_diffs WHERE run_id = ? ORDER BY id').all(runId);
                const edgeRows = args.trackKey
                    ? sqliteStore.db.prepare(`
                        SELECT de.* FROM document_edges de
                        WHERE de.run_id = ?
                          AND EXISTS (
                            SELECT 1 FROM run_documents rd
                            WHERE rd.run_id = de.run_id
                              AND rd.track_key = ?
                              AND (rd.doc_id = de.from_doc_id OR rd.doc_id = de.to_doc_id)
                          )
                        ORDER BY de.id
                    `).all(runId, String(args.trackKey))
                    : sqliteStore.db.prepare('SELECT * FROM document_edges WHERE run_id = ? ORDER BY id').all(runId);

                let diffs = diffRows.map((row) => {
                    try {
                        return JSON.parse(row.diff_json);
                    } catch {
                        return row;
                    }
                });
                let edges = edgeRows.map((row) => ({
                    id: row.id,
                    fromDocId: row.from_doc_id,
                    toDocId: row.to_doc_id,
                    type: row.edge_type,
                    details: (() => {
                        try {
                            return JSON.parse(row.details_json || '{}');
                        } catch {
                            return {};
                        }
                    })(),
                }));
                if (args.docId) {
                    diffs = diffs.filter((d) => d.docId === args.docId || d.baseDocId === args.docId);
                    edges = edges.filter((e) => e.fromDocId === args.docId || e.toDocId === args.docId);
                }
                const compactedDiffs = diffs.slice(0, limit).map(compactRevisionDiff);
                const packedEdges = [];
                for (const edge of edges.slice(0, limit)) {
                    const probe = JSON.stringify({
                        revisionDiffs: compactedDiffs.slice(0, 1),
                        edges: [...packedEdges, edge],
                        totalDiffs: diffs.length,
                        totalEdges: edges.length,
                    });
                    if (probe.length > maxResultChars && packedEdges.length > 0) break;
                    packedEdges.push(edge);
                }
                return packToolArrayResponse({
                    arrayKey: 'revisionDiffs',
                    items: compactedDiffs,
                    total: diffs.length,
                    extraFields: {
                        edges: packedEdges,
                        totalDiffs: diffs.length,
                        totalEdges: edges.length,
                    },
                    maxChars: maxResultChars,
                });
            }
            if (sqliteStore?.getSupersessionGraph && runId) {
                const graph = sqliteStore.getSupersessionGraph({ runId });
                let diffs = (graph.revisionDiffs || []).map((row) => {
                    try {
                        return JSON.parse(row.diff_json);
                    } catch {
                        return row;
                    }
                });
                let edges = (graph.edges || []).map((row) => ({
                    id: row.id,
                    fromDocId: row.from_doc_id,
                    toDocId: row.to_doc_id,
                    type: row.edge_type,
                    details: (() => {
                        try {
                            return JSON.parse(row.details_json || '{}');
                        } catch {
                            return {};
                        }
                    })(),
                }));
                if (args.trackKey) {
                    const trackDocIds = new Set(
                        (graph.documents || [])
                            .filter((d) => d.track_key === args.trackKey)
                            .map((d) => d.doc_id),
                    );
                    diffs = diffs.filter((d) => d.trackKey === args.trackKey);
                    edges = edges.filter((e) => trackDocIds.has(e.fromDocId) || trackDocIds.has(e.toDocId));
                }
                if (args.docId) {
                    diffs = diffs.filter((d) => d.docId === args.docId || d.baseDocId === args.docId);
                    edges = edges.filter((e) => e.fromDocId === args.docId || e.toDocId === args.docId);
                }
                const compactedDiffs = diffs.slice(0, limit).map(compactRevisionDiff);
                const packedEdges = [];
                for (const edge of edges.slice(0, limit)) {
                    const probe = JSON.stringify({
                        revisionDiffs: compactedDiffs.slice(0, 1),
                        edges: [...packedEdges, edge],
                        totalDiffs: diffs.length,
                        totalEdges: edges.length,
                    });
                    if (probe.length > maxResultChars && packedEdges.length > 0) break;
                    packedEdges.push(edge);
                }
                return packToolArrayResponse({
                    arrayKey: 'revisionDiffs',
                    items: compactedDiffs,
                    total: diffs.length,
                    extraFields: {
                        edges: packedEdges,
                        totalDiffs: diffs.length,
                        totalEdges: edges.length,
                    },
                    maxChars: maxResultChars,
                });
            }
            return truncateToolOutput({ revisionDiffs: [], edges: [], totalDiffs: 0, totalEdges: 0 }, maxResultChars);
        }

        if (name === 'fts_search') {
            if (!sqliteStore?.searchRunChunks || !runId) {
                return truncateToolOutput({ chunks: [], total: 0 }, maxResultChars);
            }
            const limit = Math.min(Math.max(1, Number(args.limit) || 10), 20);
            const offset = Math.max(0, Number(args.offset) || 0);
            const query = String(args.query || '');
            const requestedOperator = args.operator === 'OR' ? 'OR' : 'AND';
            const fetchLimit = Math.min(limit * 3, 60);
            let res = sqliteStore.searchRunChunks({
                runId,
                query,
                operator: requestedOperator,
                limit: fetchLimit,
                offset,
                includeText: false,
            });
            const extraFields = {};
            const tokens = query.trim().split(/\s+/).filter(Boolean);
            if (!args.operator && tokens.length >= 3 && (res.chunks || []).length === 0) {
                res = sqliteStore.searchRunChunks({
                    runId,
                    query,
                    operator: 'OR',
                    limit: fetchLimit,
                    offset,
                    includeText: false,
                });
                extraFields.requestedOperator = 'AND';
                extraFields.fallbackOperator = 'OR';
            }
            const diversified = diversifyFtsChunks(res.chunks || [], limit, 3);
            return packToolArrayResponse({
                arrayKey: 'chunks',
                items: diversified,
                total: res.total ?? diversified.length,
                extraFields,
                maxChars: maxResultChars,
            });
        }

        if (name === 'read_chunk') {
            if (!sqliteStore || !runId) {
                return truncateToolOutput({ found: false, error: 'SQLite store unavailable' }, maxResultChars);
            }
            if (args.chunkId) {
                const chunk = sqliteStore.getRunChunk?.({ runId, chunkId: String(args.chunkId) });
                return truncateToolOutput(chunk ? { found: true, chunk } : { found: false }, maxResultChars);
            }
            if (args.docId && sqliteStore.db) {
                const hasPage = Number.isInteger(args.page);
                const rows = hasPage
                    ? sqliteStore.db.prepare(
                        `SELECT chunk_id, doc_id, file_name, case_number, source_entry_index,
                                page_numbers_json, start_index, end_index, text
                         FROM run_chunks WHERE run_id = ? AND doc_id = ? ORDER BY rowid`,
                    ).all(runId, String(args.docId))
                    : sqliteStore.db.prepare(
                        `SELECT chunk_id, doc_id, file_name, case_number, source_entry_index,
                                page_numbers_json, start_index, end_index, text
                         FROM run_chunks WHERE run_id = ? AND doc_id = ? ORDER BY rowid LIMIT 5`,
                    ).all(runId, String(args.docId));
                const filtered = hasPage
                    ? rows.filter((r) => parsePageNumbers(r.page_numbers_json).includes(args.page))
                    : rows;
                const payload = {
                    found: filtered.length > 0,
                    chunks: filtered.slice(0, 5).map((r) => ({
                        chunkId: r.chunk_id,
                        docId: r.doc_id,
                        fileName: r.file_name,
                        pageNumbers: parsePageNumbers(r.page_numbers_json),
                        text: r.text,
                    })),
                };
                // #18 — explicit metadata when the requested page is absent from
                // page_numbers_json instead of silently returning the doc head.
                if (hasPage && filtered.length === 0) {
                    payload.reason = 'page_metadata_unavailable';
                    payload.pageMetadataAvailable = false;
                    payload.fallbackChunks = rows.slice(0, 3).map((r) => ({
                        chunkId: r.chunk_id,
                        pageNumbers: parsePageNumbers(r.page_numbers_json),
                        note: `fallback chunk, not page ${args.page}`,
                    }));
                }
                return truncateToolOutput(payload, maxResultChars);
            }
            return truncateToolOutput({ found: false, error: 'chunkId or docId is required' }, maxResultChars);
        }

        if (name === 'inspect_page_vision') {
            const docId = String(args.docId || '').trim();
            const page = Math.max(1, Number(args.page) || 1);
            const pageKey = `${docId}:${page}`;
            if (!visionPagesSeen.has(pageKey) && visionPagesSeen.size >= maxVisionPages) {
                return truncateToolOutput(
                    buildTranscriptFallbackResult({
                        sqliteStore, runId, docId, page,
                        reason: `Vision page cap (${maxVisionPages} pages/run) reached.`,
                    }),
                    maxResultChars,
                );
            }
            const filePath = docPathByDocId.get(docId) || null;
            const fileExists = Boolean(filePath && fs.existsSync(filePath));
            if (!fileExists) {
                return truncateToolOutput(
                    buildTranscriptFallbackResult({
                        sqliteStore, runId, docId, page,
                        reason: 'PDF file is not available on disk (post-cleanup retry).',
                    }),
                    maxResultChars,
                );
            }
            visionPagesSeen.add(pageKey);
            if (typeof visionHandler === 'function') {
                const result = await visionHandler({ docId, page, filePath });
                return truncateToolOutput({ available: true, docId, page, ...result }, maxResultChars);
            }
            return truncateToolOutput(
                buildTranscriptFallbackResult({
                    sqliteStore, runId, docId, page,
                    reason: 'Vision inspection handler not configured.',
                }),
                maxResultChars,
            );
        }

        return truncateToolOutput({ error: `Unknown tool: ${name}` }, maxResultChars);
    }

    return {
        executeTool,
        getVisionPagesUsed: () => visionPagesSeen.size,
    };
}

module.exports = {
    MAX_TOOL_RESULT_CHARS,
    MAX_VISION_PAGES,
    CLOYSTER_TOOL_DEFINITIONS,
    truncateToolOutput,
    getFallbackTranscriptFromStore,
    buildTranscriptFallbackResult,
    createCloysterToolExecutor,
};
