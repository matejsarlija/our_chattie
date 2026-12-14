'use strict';

const crypto = require('node:crypto');
const { createTaskRouter } = require('../../../llm/taskRouter');
const { createCreditExhaustedLatch, isCreditExhaustedError } = require('../../../llm/creditLatch');
const { extractJsonBlock } = require('../../../llm/jsonExtract');
const logger = require('../../../services/logger');
const { SCHEMA_VERSION, validateReport } = require('../schema/schema');
const { buildTimeline } = require('./timelineBuilder');
const { buildFallbackReport } = require('./fallbackReportBuilder');
const { applyCoverageConfidenceGuard } = require('../ledger/coverageGuard');
const {
    CLOYSTER_TOOL_DEFINITIONS,
    MAX_TOOL_RESULT_CHARS,
    MAX_VISION_PAGES,
    createCloysterToolExecutor,
} = require('./cloysterTools');

const DEFAULT_MAX_TURNS = 10;
const HARD_MAX_TURNS = 12;
const MAX_TOOL_CALLS_PER_TURN = 4;
const MAX_INPUT_TOKENS = 180_000;
const CASE_BRIEF_MAX_CHARS = 25_000;
const MAX_FINDING_CITATIONS = 6;
const MAX_CITATION_TEXT_CHARS = 400;
const MAX_REPORT_NARRATIVE_CHARS = 6000;
const MAX_REPORT_FINDINGS = 16;
const MAX_REPORT_FINDING_CHARS = 1200;

function boundedText(value, maxChars) {
    const text = typeof value === 'string' ? value : String(value || '');
    return text.length <= maxChars ? text : `${text.slice(0, maxChars).trimEnd()}…`;
}

function safeJsonParse(raw, fallback = null) {
    if (typeof raw !== 'string') return fallback;
    try {
        return JSON.parse(raw);
    } catch {
        return fallback;
    }
}

function loadSupersessionContext(evidencePackage, { sqliteStore, runId }) {
    if (sqliteStore?.getSupersessionGraph && runId) {
        try {
            const graph = sqliteStore.getSupersessionGraph({ runId });
            const currentState = (graph.currentState || []).map((row) => safeJsonParse(row.state_json, row)).filter(Boolean);
            const revisionDiffs = (graph.revisionDiffs || []).map((row) => safeJsonParse(row.diff_json, row)).filter(Boolean);
            const edges = (graph.edges || []).map((row) => ({
                id: row.id,
                fromDocId: row.from_doc_id,
                toDocId: row.to_doc_id,
                type: row.edge_type,
                details: safeJsonParse(row.details_json, {}),
            }));
            return { currentState, revisionDiffs, edges };
        } catch {
            // Fall through to package supersession
        }
    }
    const sup = evidencePackage?.supersessionGraph || evidencePackage?.supersession || {};
    return {
        currentState: Array.isArray(sup.currentState) ? sup.currentState : [],
        revisionDiffs: Array.isArray(sup.revisionDiffs) ? sup.revisionDiffs : [],
        edges: Array.isArray(sup.edges) ? sup.edges : [],
    };
}

function buildCompactCaseBrief(evidencePackage, { sqliteStore = null, runId = null } = {}) {
    const pkg = evidencePackage && typeof evidencePackage === 'object' ? evidencePackage : {};
    const { currentState, revisionDiffs, edges } = loadSupersessionContext(pkg, { sqliteStore, runId });

    const resolvedTargets = new Set(
        edges.filter((e) => e.type === 'upholds' || e.type === 'overturns').map((e) => e.toDocId),
    );
    const openAppeals = edges
        .filter((e) => e.type === 'appeals' && !resolvedTargets.has(e.toDocId))
        .slice(0, 20);

    const briefSections = [];
    const caseNumber = pkg.primaryCaseNumber || pkg.clusterId || 'Nepoznat predmet';
    const parties = (pkg.identity?.participantNames || []).slice(0, 40);
    const participantOibs = Array.isArray(pkg.identity?.participantOibs) ? pkg.identity.participantOibs : [];
    const cov = pkg.coverage || {};
    const queryIsDebtorOib = pkg.query?.type === 'oib' && pkg.query?.value;
    const debtorNote = queryIsDebtorOib
        ? `Napomena: Traženi OIB ${pkg.query.value} je subjekt/dužnik stečajnog postupka — analiziraj cjelokupan stečajni predmet (status, sve vjerovnike, diobe, ustupe, nekretnine i žalbe).`
        : null;

    briefSections.push([
        `CASE BRIEF: ${caseNumber}`,
        `Query: ${pkg.query?.type || '-'} = ${pkg.query?.value || '-'}`,
        `Subject / Participant OIBs: ${participantOibs.join(', ') || 'Nepoznato'}`,
        ...(debtorNote ? [debtorNote] : []),
        `Coverage: analyzed=${cov.analyzed ?? 0}/${cov.total ?? 0}, failed=${cov.failed ?? 0}, partial=${cov.partial ?? 0}, skippedNoise=${cov.skippedNoise ?? 0}`,
        `Parties (${parties.length}): ${parties.join(', ') || 'Nepoznato'}`,
    ].join('\n'));

    if (currentState.length > 0) {
        const stateLines = currentState.slice(0, 25).map((s) => (
            `- [${s.trackKey}] doc=${s.docId} ref=${s.filingReference || '-'} status=${s.status || 'active'} rows=${s.activeRowCount ?? s.amountRowCount ?? s.rowCount ?? '-'}`
        ));
        briefSections.push(`ACTIVE FRONTIER (current_state, ${currentState.length} tracks):\n${stateLines.join('\n')}`);
    }

    if (revisionDiffs.length > 0) {
        const diffLines = revisionDiffs.slice(0, 20).map((d) => (
            `- [${d.trackKey}] ${d.baseFileName || d.baseDocId?.slice(0, 12) || '-'} -> ${d.fileName || d.docId?.slice(0, 12) || '-'}: ${d.summary || JSON.stringify(d.delta || d.changes || {}).slice(0, 180)}`
        ));
        briefSections.push(`REVISION DIFFS (${revisionDiffs.length}):\n${diffLines.join('\n')}`);
    }

    if (openAppeals.length > 0) {
        const docMetaById = new Map();
        const addMeta = (docId, meta) => {
            if (!docId) return;
            const prev = docMetaById.get(docId) || {};
            docMetaById.set(docId, {
                fileName: prev.fileName || meta.fileName || null,
                filingReference: prev.filingReference || meta.filingReference || null,
                date: prev.date || meta.date || null,
            });
        };
        if (sqliteStore?.listRunCatalogDocuments && runId) {
            try {
                const catalog = sqliteStore.listRunCatalogDocuments({ runId, limit: 5000 });
                for (const d of catalog?.documents || []) {
                    addMeta(d.docId, {
                        fileName: d.fileName,
                        filingReference: d.filingReference,
                        date: d.entryDate || d.decisionDate,
                    });
                }
            } catch {
                // Best-effort metadata lookup; fall back to pkg.sourceDocuments/analyses
            }
        }
        for (const d of Array.isArray(pkg.sourceDocuments) ? pkg.sourceDocuments : []) {
            addMeta(d.docId, {
                fileName: d.fileName,
                filingReference: d.filingReference || d.caseNumber,
                date: d.entryDate || d.decisionDate,
            });
        }
        for (const a of Array.isArray(pkg.analyses) ? pkg.analyses : []) {
            addMeta(a.docId, {
                fileName: a.fileName,
                filingReference: a.filingReference || a.caseNumber,
                date: a.entryDate || a.decisionDate,
            });
        }
        const formatAppealDoc = (docId) => {
            const meta = docMetaById.get(docId) || {};
            const name = meta.fileName || 'Dokument';
            const details = [
                meta.filingReference || null,
                meta.date || null,
                `doc=${String(docId || '').slice(0, 12)}`,
            ].filter(Boolean);
            return `${name} (${details.join(', ')})`;
        };
        const appealLines = openAppeals.map((a) => `- appeal ${formatAppealDoc(a.fromDocId)} -> ${formatAppealDoc(a.toDocId)}`);
        briefSections.push(`OPEN APPEALS (${openAppeals.length}):\n${appealLines.join('\n')}`);
    }

    const byRank = pkg.creditorDigest?.byIsplatniRed || [];
    if (byRank.length > 0) {
        const rankLines = byRank.slice(0, 10).map((r) => (
            `| ${String(r.isplatniRed || '-').replace(/\|/g, '/')} | ${r.count ?? 0} | ${r.totalEur ?? 0} | ${r.paidEur ?? 0} |`
        ));
        briefSections.push([
            `CLAIMS BY ISPLATNI RED (${byRank.length}):`,
            '| Isplatni red | Vjerovnika | Utvrđeno EUR | Namireno EUR |',
            '|---|---|---|---|',
            ...rankLines,
        ].join('\n'));
    }

    const topCreditors = pkg.creditorDigest?.topCreditors || [];
    if (topCreditors.length > 0) {
        const credLines = topCreditors.slice(0, 25).map((c) => (
            `| ${String(c.creditor || '').replace(/\|/g, '/')} | ${c.oib || '-'} | ${c.isplatniRed || '-'} | ${c.totalEur ?? 0} | ${c.paidEur ?? 0} | ${c.claimCount ?? 0} | ${c.sourceChunkId || '-'} |`
        ));
        briefSections.push([
            `TOP CREDITORS (${topCreditors.length}):`,
            '| Vjerovnik | OIB | Red | Utvrđeno EUR | Namireno EUR | Stavki | sourceChunkId |',
            '|---|---|---|---|---|---|---|',
            ...credLines,
        ].join('\n'));
    }

    const cessionChains = pkg.creditorDigest?.cessionChains || pkg.reconciliation?.valueChanges || [];
    if (cessionChains.length > 0) {
        const chainLines = cessionChains.slice(0, 20).map((vc) => {
            const cId = vc.sourceChunkId || vc.stages?.[0]?.sourceChunkId || null;
            return `- ${vc.description || 'Ustup tražbine'} [${vc.linkage || '-'}]: ${vc.originalValue ?? '?'} -> ${vc.latestValue ?? '?'} ${vc.currency || ''}${vc.discountPct != null ? ` (diskont ${vc.discountPct}%)` : ''}${cId ? ` [chunk:${cId}]` : ''}`;
        });
        briefSections.push(`CESSION / CLAIM TRANSFER CHAINS (${cessionChains.length}):\n${chainLines.join('\n')}`);
    }

    const flowRealEstate = (Array.isArray(pkg.flows?.entries) ? pkg.flows.entries : [])
        .filter((e) => e && e.assetType === 'nekretnina');
    const ledgerRealEstate = flowRealEstate.length > 0
        ? flowRealEstate
        : (Array.isArray(pkg.factLedger) ? pkg.factLedger : [])
            .filter((r) => r && r.kind === 'property' && r.assetType === 'nekretnina');
    if (ledgerRealEstate.length > 0) {
        const reLines = ledgerRealEstate.slice(0, 15).map((item) => {
            const transferor = item.transferor || item.parties?.transferor || null;
            const transferee = item.transferee || item.parties?.transferee || null;
            const transfer = transferor || transferee ? ` | ${transferor || '?'} -> ${transferee || '?'}` : '';
            const val = Number.isFinite(item.valueEur) ? `${item.valueEur} EUR` : (Number.isFinite(item.value) ? `${item.value} ${item.currency || ''}` : '');
            const idPart = item.identifier ? ` [${item.identifier}]` : '';
            const chunkTag = item.sourceChunkId ? ` [chunk:${item.sourceChunkId}]` : '';
            return `- ${item.date || 'Nedatirano'}${idPart}: ${String(item.description || '').slice(0, 140)}${val ? ` (${val.trim()})` : ''}${transfer} [${item.fileName || item.doc?.fileName || item.docId || '-'}]${chunkTag}`;
        });
        briefSections.push(`KEY REAL ESTATE & ASSET EVENTS (${ledgerRealEstate.length}):\n${reLines.join('\n')}`);
    }

    const conflicts = pkg.reconciliation?.conflicts || [];
    if (conflicts.length > 0) {
        const confLines = conflicts.slice(0, 15).map((c) => `- [${c.kind || 'arithmetic'}] ${c.finding || c.reason || ''}`);
        briefSections.push(`RECONCILIATION CONFLICTS (${conflicts.length}):\n${confLines.join('\n')}`);
    }

    const milestones = pkg.proceduralOutcomes?.milestoneEvents || [];
    const outcomeCounts = pkg.proceduralOutcomes?.outcomeCounts || {};
    const outcomeEntries = Object.entries(outcomeCounts);
    if (milestones.length > 0 || outcomeEntries.length > 0) {
        const msLines = milestones.slice(0, 15).map((m) => `- ${m.date || 'Nedatirano'} [${m.eventType || '-'}${m.outcome ? `/${m.outcome}` : ''}] ${String(m.description || '').slice(0, 140)}${m.sourceChunkId ? ` [chunk:${m.sourceChunkId}]` : ''}`);
        const countSummary = outcomeEntries.length > 0
            ? [`Ishodi odluka: ${outcomeEntries.map(([k, v]) => `${k}=${v}`).join(', ')}`]
            : [];
        briefSections.push(`PHASE SUMMARY / MILESTONES:\n${[...countSummary, ...msLines].join('\n')}`);
    }

    const combined = briefSections.join('\n\n');
    return combined.length <= CASE_BRIEF_MAX_CHARS
        ? combined
        : `${combined.slice(0, CASE_BRIEF_MAX_CHARS - 15)}\n…[truncated]`;
}

function buildCloysterSystemPrompt() {
    return [
        'You are Cloyster, a bounded legal investigator for Croatian court and bankruptcy records.',
        'You start from a compact Case Brief (Active Frontier current_state, revision_diffs, claims by isplatni red, top creditors, cessions, real-estate events, open appeals, phase summary).',
        'MANDATORY MULTI-ANGLE INVESTIGATION DEPTH: before writing the final JSON report, execute at least 2 distinct tool calls (across query_facts, query_creditor, query_diffs, fts_search, read_chunk) covering all key angles of the case:',
        '  (a) latest "diobeni popis" & distribution rounds ("djelomična / završna dioba", payment ranks)',
        '  (b) top creditors & claim assignments / cessions ("ustupi tražbina / cesije")',
        '  (c) real-estate liquidation ("unovčenje nekretnina": valuations, auctions/sales, achieved prices, buyers)',
        '  (d) 2025–2026 appellate rulings ("žalbe i odluke Visokog trgovačkog suda — VTS")',
        'Do NOT stop after a single read_chunk or single tool call. Investigate systematically across 5 areas using the provided SQLite/FTS5 tools (query_facts, query_creditor, query_diffs, fts_search, read_chunk, inspect_page_vision):',
        '1. Procedural status and timeline of the bankruptcy case',
        '2. Established claims ("utvrđene tražbine") and executed distributions ("diobe")',
        '3. Key creditors and claim assignments / cessions ("ustupi tražbina")',
        '4. Liquidation of real estate and bankruptcy estate assets ("unovčenje nekretnina i stečajne mase")',
        '5. Appeals, revisions, and open legal issues ("žalbe, revizije i otvorena pitanja")',
        'Budget discipline: at most 4 tool calls per turn. Cite exact run_chunks.chunk_id values returned by fts_search, read_chunk, or query_facts.',
        'Never invent chunk_id, docId, or numbers. Write the final report in CROATIAN.',
        'Return strictly a JSON object with keys:',
        `- "narrative": structured Croatian Markdown report (max ${MAX_REPORT_NARRATIVE_CHARS} chars) with these exact 5 headings:`,
        '  "### 1. Status i tijek stečajnog postupka"',
        '  "### 2. Utvrđene tražbine i provedene diobe"',
        '  "### 3. Ključni vjerovnici i ustupi tražbina"',
        '  "### 4. Unovčenje nekretnina i stečajne mase"',
        '  "### 5. Žalbe, revizije i otvorena pitanja"',
        `- "findings": 10 to ${MAX_REPORT_FINDINGS} concrete findings of { "text": string, "confidence": "high"|"medium"|"low", "citations": [{ "chunkId": string, "docId"?: string, "sourcePages"?: number[], "fileName"?: string, "text": string }] } with real chunkId citations`,
        '- "openQuestions": array of concise Croatian strings',
        '- "nextSteps": 3 to 5 concrete, actionable Croatian legal next steps (non-empty array of strings; never return [])',
    ].join('\n');
}

const PLACEHOLDER_CHUNK_RE = /^(?:none|null|n\/a|unknown|-|undefined)$/i;
const CITATION_STOPWORDS = new Set([
    'postoji', 'utvrđeno', 'utvrdena', 'utvrdjenih', 'stečajnog', 'stecajnog', 'stečajne', 'stecajne',
    'postupka', 'postupku', 'vjerovnik', 'vjerovnika', 'društvo', 'drustvo', 'društvu', 'drustvu',
    'iznosu', 'iznos', 'prema', 'odnosu', 'dijelu', 'rješenje', 'rjesenje', 'sud', 'suda', 'odluka',
]);

function extractCitationSearchQuery(rawText, findingText) {
    const combined = `${rawText || ''} ${findingText || ''}`;
    const tokens = combined
        .replace(/[^\p{L}\p{N}\s.-]/gu, ' ')
        .split(/\s+/)
        .map((t) => t.replace(/^[.-]+|[.-]+$/g, ''))
        .filter((t) => t.length >= 4 && !/^\d+$/.test(t) && !CITATION_STOPWORDS.has(t.toLowerCase()));
    const dedup = [];
    for (const token of tokens) {
        if (!dedup.some((seen) => seen.toLowerCase() === token.toLowerCase())) {
            dedup.push(token);
        }
        if (dedup.length >= 4) break;
    }
    return dedup.join(' ');
}

function resolveCloysterCitations(rawCitations, { sqliteStore, runId, findingText = '' } = {}) {
    if (!Array.isArray(rawCitations)) return [];
    const resolved = [];
    const seen = new Set();

    for (const raw of rawCitations) {
        if (resolved.length >= MAX_FINDING_CITATIONS) break;
        if (!raw || typeof raw !== 'object') continue;
        const rawChunkStr = typeof raw.chunkId === 'string' ? raw.chunkId.trim() : '';
        let chunkId = rawChunkStr && !PLACEHOLDER_CHUNK_RE.test(rawChunkStr) ? rawChunkStr : null;
        let chunk = chunkId && sqliteStore?.getRunChunk && runId
            ? sqliteStore.getRunChunk({ runId, chunkId })
            : null;
        if (!chunk && sqliteStore?.searchRunChunks && runId) {
            const fallbackQuery = extractCitationSearchQuery(raw.text, findingText);
            if (fallbackQuery) {
                try {
                    const hit = sqliteStore.searchRunChunks({ runId, query: fallbackQuery, operator: 'OR', limit: 1 })?.chunks?.[0];
                    if (hit && hit.chunkId) {
                        chunk = hit;
                        chunkId = hit.chunkId;
                    }
                } catch {
                    // Non-fatal fallback FTS5 lookup
                }
            }
        }
        const citation = {};
        const docId = chunk?.docId || (typeof raw.docId === 'string' && !PLACEHOLDER_CHUNK_RE.test(raw.docId.trim()) ? raw.docId : null);
        if (docId) citation.docId = docId;
        const fileName = chunk?.fileName || (typeof raw.fileName === 'string' && raw.fileName.trim() ? raw.fileName.trim() : null);
        if (fileName) citation.fileName = fileName;
        const filingReference = chunk?.filingReference || (typeof raw.filingReference === 'string' && raw.filingReference.trim() ? raw.filingReference.trim() : null);
        if (chunkId) {
            citation.chunkId = chunkId;
            citation.source = fileName || filingReference || null;
        } else if (typeof raw.source === 'string' && raw.source.trim() && !PLACEHOLDER_CHUNK_RE.test(raw.source.trim())) {
            citation.source = raw.source.trim();
        }
        const pages = chunk?.pageNumbers || (Array.isArray(raw.sourcePages) ? raw.sourcePages : null);
        if (Array.isArray(pages) && pages.length > 0) citation.sourcePages = pages;
        if (Number.isInteger(chunk?.sourceEntryIndex)) citation.sourceEntryIndex = chunk.sourceEntryIndex;
        const text = boundedText(raw.text || chunk?.text || '', MAX_CITATION_TEXT_CHARS);
        if (text) citation.text = text;

        const key = `${citation.chunkId || citation.source || ''}|${citation.docId || ''}|${citation.text || ''}`;
        if (seen.has(key)) continue;
        if (citation.chunkId || citation.source || citation.text) {
            seen.add(key);
            resolved.push(citation);
        }
    }
    return resolved;
}

function validChunkId(value) {
    return typeof value === 'string' && value.trim() && !PLACEHOLDER_CHUNK_RE.test(value.trim())
        ? value.trim()
        : null;
}

// #20 — FTS5 provenance pointer for a free-text risk item (conflict finding /
// open question). Returns null when nothing grounds the text; placeholder
// chunk ids ("none") are never accepted.
function findChunkPointerByText(text, { sqliteStore, runId }) {
    if (!sqliteStore?.searchRunChunks || !runId) return null;
    const query = extractCitationSearchQuery(text || '', '');
    if (!query) return null;
    try {
        const hit = sqliteStore.searchRunChunks({ runId, query, operator: 'OR', limit: 1 })?.chunks?.[0];
        const chunkId = validChunkId(hit?.chunkId);
        if (chunkId) {
            return {
                chunkId,
                ...(hit.docId ? { docId: hit.docId } : {}),
                ...(hit.fileName ? { fileName: hit.fileName } : {}),
                ...(Array.isArray(hit.pageNumbers) && hit.pageNumbers.length > 0
                    ? { sourcePages: hit.pageNumbers.slice(0, 8) }
                    : {}),
            };
        }
    } catch {
        // Non-fatal FTS5 lookup
    }
    return null;
}

function stripPlaceholderChunkIds(item) {
    const cleaned = { ...item };
    for (const key of ['chunkId', 'sourceChunkId']) {
        if (typeof cleaned[key] === 'string' && PLACEHOLDER_CHUNK_RE.test(cleaned[key].trim())) {
            delete cleaned[key];
        }
    }
    return cleaned;
}

function hydrateConflictProvenance(conflict, ctx) {
    if (!conflict || typeof conflict !== 'object') return conflict;
    const cleaned = stripPlaceholderChunkIds(conflict);
    const existing = validChunkId(cleaned.chunkId) || validChunkId(cleaned.sourceChunkId);
    if (existing) {
        if (!cleaned.docId) {
            const fromSources = (Array.isArray(cleaned.sources) ? cleaned.sources : [])
                .find((s) => s && typeof s === 'object' && s.docId);
            if (fromSources?.docId) return { ...cleaned, chunkId: existing, docId: fromSources.docId };
        }
        return { ...cleaned, chunkId: existing };
    }
    for (const source of Array.isArray(cleaned.sources) ? cleaned.sources : []) {
        if (!source || typeof source !== 'object') continue;
        const chunkId = validChunkId(source.sourceChunkId) || validChunkId(source.chunkId);
        if (chunkId) {
            return {
                ...cleaned,
                chunkId,
                ...(!cleaned.docId && source.docId ? { docId: source.docId } : {}),
                ...(!cleaned.fileName && source.fileName ? { fileName: boundedText(source.fileName, 140) } : {}),
            };
        }
    }
    const pointer = findChunkPointerByText(
        `${cleaned.finding || ''} ${cleaned.reason || ''} ${cleaned.description || ''}`,
        ctx,
    );
    return pointer ? { ...cleaned, ...pointer } : cleaned;
}

function hydrateOpenQuestionProvenance(question, ctx) {
    const text = typeof question === 'string'
        ? question
        : (question && typeof question === 'object' && typeof question.text === 'string' ? question.text : '');
    if (!text) return question;
    if (question && typeof question === 'object') {
        const cleaned = stripPlaceholderChunkIds(question);
        const existing = validChunkId(cleaned.chunkId) || validChunkId(cleaned.sourceChunkId);
        if (existing) return { ...cleaned, chunkId: existing };
        const pointer = findChunkPointerByText(text, ctx);
        return pointer ? { ...cleaned, ...pointer } : cleaned;
    }
    const pointer = findChunkPointerByText(text, ctx);
    if (!pointer) return question;
    return { text: question, ...pointer };
}

// #20 — attach chunkId/docId provenance to report.conflicts[] and
// report.openQuestions[] (reconciliation entries carry no chunk pointers, and
// LLM open questions are bare strings). Idempotent: existing pointers win.
function hydrateRiskProvenance(report, { sqliteStore = null, runId = null } = {}) {
    if (!report || typeof report !== 'object') return report;
    if (!sqliteStore?.searchRunChunks || !runId) return report;
    const ctx = { sqliteStore, runId };
    const conflicts = Array.isArray(report.conflicts)
        ? report.conflicts.map((c) => hydrateConflictProvenance(c, ctx))
        : report.conflicts;
    const openQuestions = Array.isArray(report.openQuestions)
        ? report.openQuestions.map((q) => hydrateOpenQuestionProvenance(q, ctx))
        : report.openQuestions;
    return { ...report, conflicts, openQuestions };
}

function buildDegradedCreditReport(evidencePackage, { reasonDetail, turnsCompleted, sqliteStore, runId }) {
    const sup = loadSupersessionContext(evidencePackage, { sqliteStore, runId });
    const fallback = buildFallbackReport(evidencePackage, {
        fallbackReason: 'provider-credits-exhausted',
        reasonDetail,
    });
    return {
        ...fallback,
        status: 'partial',
        partial_reason: 'provider-credits-exhausted',
        meta: {
            ...fallback.meta,
            cloyster: {
                turnsCompleted,
                degradedMidLoop: true,
                currentStateTracks: sup.currentState.length,
                revisionDiffsCount: sup.revisionDiffs.length,
            },
        },
    };
}

async function investigateCaseWithCloyster(evidencePackage, options = {}) {
    const pkg = evidencePackage && typeof evidencePackage === 'object' ? evidencePackage : {};
    const sqliteStore = options.sqliteStore || options.analysisStore || null;
    const runId = options.runId || null;
    const maxTurns = Math.min(Math.max(1, Number(options.maxTurns) || DEFAULT_MAX_TURNS), HARD_MAX_TURNS);
    const creditLatch = options.creditLatch || createCreditExhaustedLatch({ runId, sqliteStore });
    const router = options.taskRouter || createTaskRouter({
        creditLatch,
        sqliteStore,
        runId,
    });

    const systemPrompt = buildCloysterSystemPrompt();
    const promptHash = crypto.createHash('sha256').update(`cloyster_v1:${systemPrompt}`).digest('hex').slice(0, 16);
    if (sqliteStore?.upsertPromptRegistry) {
        try {
            sqliteStore.upsertPromptRegistry({
                promptHash,
                promptName: 'cloyster_v1',
                schemaVersion: 1,
                systemPrompt,
            });
        } catch {
            // Non-fatal telemetry
        }
    }

    const caseBrief = buildCompactCaseBrief(pkg, { sqliteStore, runId });
    const toolExecutor = createCloysterToolExecutor({
        sqliteStore,
        runId,
        evidencePackage: pkg,
        visionHandler: options.visionHandler,
        maxVisionPages: options.maxVisionPages ?? MAX_VISION_PAGES,
        maxResultChars: options.maxResultChars ?? MAX_TOOL_RESULT_CHARS,
    });

    const messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: caseBrief },
    ];

    let cumulativeInputTokens = 0;
    let turnsCompleted = 0;
    let totalToolCallsExecuted = 0;
    const distinctToolsUsed = new Set();
    let hasNudgedForDepth = false;
    let finalParsed = null;

    for (let turn = 1; turn <= maxTurns; turn += 1) {
        try {
            creditLatch?.assertNotTripped?.();
        } catch (err) {
            return buildDegradedCreditReport(pkg, {
                reasonDetail: err.message,
                turnsCompleted,
                sqliteStore,
                runId,
            });
        }

        options.onStage?.({
            step: 'reasoning',
            message: `Istražujem predmet (${turn}/${maxTurns})...`,
            metadata: {
                kind: 'stage-counter',
                stage: 'reasoning',
                done: turn,
                total: maxTurns,
                unit: 'turns',
            },
        });

        const isFinalTurn = turn === maxTurns || cumulativeInputTokens >= MAX_INPUT_TOKENS;
        if (isFinalTurn && turn > 1) {
            messages.push({
                role: 'user',
                content: 'Ovo je završni korak. Bez daljnjih alata vrati isključivo konačni JSON izvještaj (narrative, findings, openQuestions, nextSteps s 3–5 konkretnih koraka) s realnim chunkId citatima.',
            });
        }

        let response;
        try {
            response = await router.invokeTask('InvestigateCase', messages, {
                promptHash,
                segmentId: `cloyster-turn-${turn}`,
                tools: isFinalTurn ? undefined : CLOYSTER_TOOL_DEFINITIONS,
                toolChoice: isFinalTurn ? 'none' : 'auto',
                responseFormat: isFinalTurn ? { type: 'json_object' } : undefined,
                tracker: options.tracker,
                onUsage: options.onUsage,
                signal: options.signal,
            });
        } catch (err) {
            if (isCreditExhaustedError(err) || creditLatch?.isTripped?.()) {
                creditLatch?.guard?.(err);
                return buildDegradedCreditReport(pkg, {
                    reasonDetail: err?.message || 'OpenRouter credits exhausted',
                    turnsCompleted,
                    sqliteStore,
                    runId,
                });
            }
            throw err;
        }

        turnsCompleted = turn;
        cumulativeInputTokens += Number(response?.usage_metadata?.input_tokens) || 0;

        const toolCalls = Array.isArray(response?.tool_calls) ? response.tool_calls : [];
        if (!isFinalTurn && toolCalls.length > 0) {
            messages.push({
                role: 'assistant',
                content: response.content || '',
                tool_calls: toolCalls,
            });

            for (let i = 0; i < toolCalls.length; i += 1) {
                const tc = toolCalls[i];
                const tcId = tc.id || `call_${turn}_${i}`;
                if (i >= MAX_TOOL_CALLS_PER_TURN) {
                    messages.push({
                        role: 'tool',
                        tool_call_id: tcId,
                        content: JSON.stringify({ error: `Tool call limit per turn (${MAX_TOOL_CALLS_PER_TURN}) exceeded; skipped.` }),
                    });
                    continue;
                }
                const toolName = tc.function?.name;
                if (toolName) distinctToolsUsed.add(toolName);
                totalToolCallsExecuted += 1;
                let parsedArgs = {};
                let argError = null;
                if (typeof tc.function?.arguments === 'string' && tc.function.arguments.trim()) {
                    try {
                        parsedArgs = JSON.parse(tc.function.arguments);
                    } catch (parseErr) {
                        argError = parseErr.message;
                    }
                }
                const toolResult = argError
                    ? JSON.stringify({ error: `Invalid JSON arguments: ${argError}` })
                    : await toolExecutor.executeTool(toolName, parsedArgs);
                messages.push({
                    role: 'tool',
                    tool_call_id: tcId,
                    content: toolResult,
                });
            }
            continue;
        }

        const parsed = extractJsonBlock(response?.content || '');
        const needsDepthNudge = !hasNudgedForDepth
            && !isFinalTurn
            && CLOYSTER_TOOL_DEFINITIONS.length > 0
            && (totalToolCallsExecuted < 2 || distinctToolsUsed.size < 2);
        if (needsDepthNudge && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            hasNudgedForDepth = true;
            messages.push({ role: 'assistant', content: response?.content || '' });
            messages.push({
                role: 'user',
                content: 'Prije zaključenja izvještaja obvezno izvrši najmanje 2 različita poziva alata (query_facts, query_creditor, query_diffs, fts_search, read_chunk) kako bi provjerio: (1) najnoviji diobeni popis i runde dioba, (2) najveće vjerovnike i cesije, (3) unovčenje nekretnina (procjene, prodaje, cijene, kupce), i (4) žalbene odluke VTS-a iz 2025.–2026.',
            });
            continue;
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            finalParsed = parsed;
            break;
        }
        if (isFinalTurn) {
            logger.agent.warn('[Cloyster] Final turn did not return valid JSON; falling back to deterministic report.');
            return buildFallbackReport(pkg, {
                fallbackReason: 'synthesis-failed',
                reasonDetail: 'Cloyster final turn returned invalid JSON.',
            });
        }
        messages.push({ role: 'assistant', content: response?.content || '' });
        messages.push({ role: 'user', content: 'Vrati strogo valjani JSON objekt s ključevima narrative, findings, openQuestions, nextSteps.' });
    }

    if (!finalParsed) {
        return buildFallbackReport(pkg, {
            fallbackReason: 'synthesis-failed',
            reasonDetail: 'Cloyster exhausted turn budget without producing a JSON report.',
        });
    }

    const rawFindings = Array.isArray(finalParsed.findings)
        ? finalParsed.findings.filter((f) => f && typeof f === 'object').slice(0, MAX_REPORT_FINDINGS)
        : [];
    const findings = applyCoverageConfidenceGuard(
        rawFindings.map((finding, index) => ({
            id: finding.id || `finding-${index + 1}`,
            text: boundedText(finding.text || finding.claim || 'Nalaz bez naslova', MAX_REPORT_FINDING_CHARS),
            confidence: ['high', 'medium', 'low'].includes(finding.confidence) ? finding.confidence : 'medium',
            citations: resolveCloysterCitations(finding.citations, {
                sqliteStore,
                runId,
                findingText: finding.text || finding.claim || '',
            }),
        })),
        { meta: { coverage: pkg.coverage || null } },
    );

    const openQuestions = (Array.isArray(finalParsed.openQuestions) ? finalParsed.openQuestions : [])
        .filter((q) => typeof q === 'string' && q.trim())
        .slice(0, 12)
        .map((q) => boundedText(q.trim(), 400));

    const nextSteps = (Array.isArray(finalParsed.nextSteps) ? finalParsed.nextSteps : [])
        .filter((s) => typeof s === 'string' && s.trim())
        .slice(0, 6)
        .map((s) => boundedText(s.trim(), 400));

    const timeline = buildTimeline((pkg.entries || []).slice(0, 60).map((entry, index) => ({
        date: entry.date || null,
        description: `${entry.title || 'Objava'} (${entry.caseNumber || pkg.clusterId || ''})`.trim(),
        evidence: [{
            sourceId: entry.detailLink || `${pkg.clusterId || 'case'}:entry-${index + 1}`,
            text: entry.title || entry.detailLink || 'Objava bez naslova',
        }],
    }))).map((event) => ({
        date: event.date ?? null,
        description: event.description || 'Objava',
        citations: (event.evidence || []).map((e) => ({ source: e.sourceId, text: e.text })),
    }));

    const finalReport = {
        schemaVersion: SCHEMA_VERSION,
        generationMode: 'llm',
        narrative: boundedText(finalParsed.narrative || '', MAX_REPORT_NARRATIVE_CHARS),
        openQuestions,
        nextSteps,
        conflicts: [...(pkg.reconciliation?.conflicts || [])],
        claims: [],
        findings,
        timeline,
        meta: {
            clusterId: pkg.clusterId || null,
            caseNumber: pkg.primaryCaseNumber || pkg.clusterId || null,
            coverage: pkg.coverage || null,
            reconciliation: pkg.reconciliation || null,
            creditorDigest: pkg.creditorDigest || null,
            proceduralOutcomes: pkg.proceduralOutcomes || null,
            cloyster: {
                turnsCompleted,
                maxTurns,
                toolCallsExecuted: totalToolCallsExecuted,
                distinctToolsUsed: [...distinctToolsUsed],
                cumulativeInputTokens,
                visionPagesUsed: toolExecutor.getVisionPagesUsed(),
                caseBriefChars: caseBrief.length,
            },
            generatedAt: new Date().toISOString(),
        },
    };

    // #20 — hydrate chunkId/docId onto conflicts[] and openQuestions[] so the
    // risk list can render clickable provenance instead of "source unavailable".
    const hydratedReport = hydrateRiskProvenance(finalReport, { sqliteStore, runId });

    const validation = validateReport(hydratedReport);
    if (!validation.valid) {
        throw new Error(validation.error);
    }

    return hydratedReport;
}

module.exports = {
    DEFAULT_MAX_TURNS,
    HARD_MAX_TURNS,
    MAX_TOOL_CALLS_PER_TURN,
    MAX_INPUT_TOKENS,
    CASE_BRIEF_MAX_CHARS,
    buildCompactCaseBrief,
    investigateCaseWithCloyster,
    hydrateRiskProvenance,
};
