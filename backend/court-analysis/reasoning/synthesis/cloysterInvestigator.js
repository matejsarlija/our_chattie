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
const MAX_REPORT_NARRATIVE_CHARS = 2500;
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
    const sup = evidencePackage?.supersession || {};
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
    const cov = pkg.coverage || {};

    briefSections.push([
        `CASE BRIEF: ${caseNumber}`,
        `Query: ${pkg.query?.type || '-'} = ${pkg.query?.value || '-'}`,
        `Coverage: analyzed=${cov.analyzed ?? 0}/${cov.total ?? 0}, failed=${cov.failed ?? 0}, partial=${cov.partial ?? 0}, skippedNoise=${cov.skippedNoise ?? 0}`,
        `Parties (${parties.length}): ${parties.join(', ') || 'Nepoznato'}`,
    ].join('\n'));

    if (currentState.length > 0) {
        const stateLines = currentState.slice(0, 25).map((s) => (
            `- [${s.trackKey}] doc=${s.docId} ref=${s.filingReference || '-'} status=${s.status || 'active'} rows=${s.activeRowCount ?? s.rowCount ?? '-'}`
        ));
        briefSections.push(`ACTIVE FRONTIER (current_state, ${currentState.length} tracks):\n${stateLines.join('\n')}`);
    }

    if (revisionDiffs.length > 0) {
        const diffLines = revisionDiffs.slice(0, 20).map((d) => (
            `- [${d.trackKey}] ${d.baseDocId?.slice(0, 12)} -> ${d.docId?.slice(0, 12)}: ${d.summary || JSON.stringify(d.delta || d.changes || {}).slice(0, 180)}`
        ));
        briefSections.push(`REVISION DIFFS (${revisionDiffs.length}):\n${diffLines.join('\n')}`);
    }

    if (openAppeals.length > 0) {
        const appealLines = openAppeals.map((a) => `- appeal ${a.fromDocId} -> ${a.toDocId}`);
        briefSections.push(`OPEN APPEALS (${openAppeals.length}):\n${appealLines.join('\n')}`);
    }

    const topCreditors = pkg.creditorDigest?.topCreditors || [];
    if (topCreditors.length > 0) {
        const credLines = topCreditors.slice(0, 25).map((c) => (
            `| ${String(c.creditor || '').replace(/\|/g, '/')} | ${c.isplatniRed || '-'} | ${c.totalEur} | ${c.claimCount} |`
        ));
        briefSections.push([
            `TOP CREDITORS (${topCreditors.length}):`,
            '| Vjerovnik | Red | EUR | Stavki |',
            '|---|---|---|---|',
            ...credLines,
        ].join('\n'));
    }

    const conflicts = pkg.reconciliation?.conflicts || [];
    if (conflicts.length > 0) {
        const confLines = conflicts.slice(0, 15).map((c) => `- [${c.kind || 'arithmetic'}] ${c.finding || c.reason || ''}`);
        briefSections.push(`RECONCILIATION CONFLICTS (${conflicts.length}):\n${confLines.join('\n')}`);
    }

    const milestones = pkg.proceduralOutcomes?.milestoneEvents || [];
    if (milestones.length > 0) {
        const msLines = milestones.slice(0, 15).map((m) => `- ${m.date || 'Nedatirano'} [${m.eventType || '-'}] ${String(m.description || '').slice(0, 140)}`);
        briefSections.push(`PHASE SUMMARY / MILESTONES:\n${msLines.join('\n')}`);
    }

    const combined = briefSections.join('\n\n');
    return combined.length <= CASE_BRIEF_MAX_CHARS
        ? combined
        : `${combined.slice(0, CASE_BRIEF_MAX_CHARS - 15)}\n…[truncated]`;
}

function buildCloysterSystemPrompt() {
    return [
        'You are Cloyster, a bounded legal investigator for Croatian court and bankruptcy records.',
        'You start from a compact Case Brief (Active Frontier current_state, revision_diffs, open appeals, phase summary).',
        'Use the provided SQLite/FTS5 tools to inspect specific creditors, revision diffs, facts, and source chunks on demand.',
        'Budget discipline: at most 4 tool calls per turn. Cite exact run_chunks.chunk_id values returned by fts_search, read_chunk, or query_facts.',
        'Never invent chunk_id, docId, or numbers. Write the final report in CROATIAN.',
        'Return strictly a JSON object with keys:',
        '- "narrative": concise Croatian legal summary (max 2500 chars)',
        '- "findings": array of { "text": string, "confidence": "high"|"medium"|"low", "citations": [{ "chunkId": string, "docId"?: string, "sourcePages"?: number[], "fileName"?: string, "text": string }] }',
        '- "openQuestions": array of concise strings',
    ].join('\n');
}

function resolveCloysterCitations(rawCitations, { sqliteStore, runId }) {
    if (!Array.isArray(rawCitations)) return [];
    const resolved = [];
    const seen = new Set();

    for (const raw of rawCitations) {
        if (resolved.length >= MAX_FINDING_CITATIONS) break;
        if (!raw || typeof raw !== 'object') continue;
        const chunkId = typeof raw.chunkId === 'string' && raw.chunkId.trim() ? raw.chunkId.trim() : null;
        const chunk = chunkId && sqliteStore?.getRunChunk && runId
            ? sqliteStore.getRunChunk({ runId, chunkId })
            : null;
        const citation = {};
        if (chunkId) {
            citation.chunkId = chunkId;
            citation.source = chunkId;
        } else if (typeof raw.source === 'string' && raw.source.trim()) {
            citation.source = raw.source.trim();
        }
        const docId = chunk?.docId || (typeof raw.docId === 'string' ? raw.docId : null);
        if (docId) citation.docId = docId;
        const fileName = chunk?.fileName || (typeof raw.fileName === 'string' ? raw.fileName : null);
        if (fileName) citation.fileName = fileName;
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
                content: 'Ovo je završni korak. Bez daljnjih alata vrati isključivo konačni JSON izvještaj s realnim chunkId citatima.',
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
        messages.push({ role: 'user', content: 'Vrati strogo valjani JSON objekt s ključevima narrative, findings, openQuestions.' });
    }

    if (!finalParsed) {
        return buildFallbackReport(pkg, {
            fallbackReason: 'synthesis-failed',
            reasonDetail: 'Cloyster exhausted turn budget without producing a JSON report.',
        });
    }

    const rawFindings = Array.isArray(finalParsed.findings)
        ? finalParsed.findings.filter((f) => f && typeof f === 'object')
        : [];
    const findings = applyCoverageConfidenceGuard(
        rawFindings.map((finding, index) => ({
            id: finding.id || `finding-${index + 1}`,
            text: boundedText(finding.text || finding.claim || 'Nalaz bez naslova', MAX_REPORT_FINDING_CHARS),
            confidence: ['high', 'medium', 'low'].includes(finding.confidence) ? finding.confidence : 'medium',
            citations: resolveCloysterCitations(finding.citations, { sqliteStore, runId }),
        })),
        { meta: { coverage: pkg.coverage || null } },
    );

    const openQuestions = (Array.isArray(finalParsed.openQuestions) ? finalParsed.openQuestions : [])
        .filter((q) => typeof q === 'string' && q.trim())
        .slice(0, 12)
        .map((q) => boundedText(q.trim(), 400));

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
        nextSteps: [],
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
                cumulativeInputTokens,
                visionPagesUsed: toolExecutor.getVisionPagesUsed(),
                caseBriefChars: caseBrief.length,
            },
            generatedAt: new Date().toISOString(),
        },
    };

    const validation = validateReport(finalReport);
    if (!validation.valid) {
        throw new Error(validation.error);
    }

    return finalReport;
}

module.exports = {
    DEFAULT_MAX_TURNS,
    HARD_MAX_TURNS,
    MAX_TOOL_CALLS_PER_TURN,
    MAX_INPUT_TOKENS,
    CASE_BRIEF_MAX_CHARS,
    buildCompactCaseBrief,
    investigateCaseWithCloyster,
};
