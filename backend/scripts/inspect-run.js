'use strict';

const path = require('node:path');
const Database = require('better-sqlite3');
const {
    isNonPartyAccountLabel,
    isAccountingTotalLabel,
    SLASH_DATE_TAG_RE,
} = require('../court-analysis/reasoning/ledger/partyRegistry');

function parseArgs(args) {
    let runId = null;
    let latest = false;
    let dbPath = path.join(__dirname, '..', 'data', 'analysis', 'analysis.db');
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === '--latest') {
            latest = true;
        } else if (arg === '--db') {
            if (!args[index + 1]) throw new Error('--db requires a path.');
            dbPath = path.resolve(args[++index]);
        } else if (arg.startsWith('-')) {
            throw new Error(`Unknown option: ${arg}`);
        } else if (runId) {
            throw new Error('Provide exactly one <runId> or --latest.');
        } else {
            runId = arg;
        }
    }
    if (Boolean(runId) === latest) throw new Error('Usage: node scripts/inspect-run.js <runId|--latest> [--db path]');
    return { runId, latest, dbPath };
}

function parseJson(value, fallback = null) {
    if (typeof value !== 'string' || value.length === 0) return fallback;
    try { return JSON.parse(value); } catch { return fallback; }
}

function tableExists(db, name) {
    return Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
    );
}

function hasColumn(db, tableName, columnName) {
    const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
    return cols.some((col) => col.name === columnName);
}

function countsMap(rows, keyField = 'key') {
    const out = {};
    for (const row of rows) {
        const key = row[keyField] || 'unknown';
        out[key] = row.count;
    }
    return out;
}

function collectDiagnostics(db, runId, { coverageData, report, evidencePackage, result }) {
    const hasRunDocs = tableExists(db, 'run_documents');
    const hasEdges = tableExists(db, 'document_edges');
    const hasFactParties = tableExists(db, 'run_fact_parties');
    const hasCanonicalParties = tableExists(db, 'canonical_parties');
    const hasDocLaneCol = hasColumn(db, 'run_facts', 'doc_lane');

    // 1. Lane breakdown
    const documentsByLane = hasRunDocs
        ? countsMap(db.prepare(`
            SELECT COALESCE(json_extract(snapshot_json, '$.docLane'), 'unknown') AS key, COUNT(*) AS count
            FROM run_documents
            WHERE run_id = ?
            GROUP BY key
        `).all(runId))
        : {};
    const factsLaneExpr = hasDocLaneCol
        ? "COALESCE(doc_lane, json_extract(raw_json, '$.docLane'), 'unknown')"
        : "COALESCE(json_extract(raw_json, '$.docLane'), 'unknown')";
    const factsByLane = countsMap(db.prepare(`
        SELECT ${factsLaneExpr} AS key, COUNT(*) AS count
        FROM run_facts
        WHERE run_id = ?
        GROUP BY key
    `).all(runId));
    const nullDocLaneFacts = factsByLane.unknown || 0;

    // 2. Chunk integrity
    const chunkStats = db.prepare(`
        SELECT COUNT(*) AS totalChunks,
               SUM(CASE WHEN page_numbers_json IS NULL OR page_numbers_json = '[]' OR page_numbers_json = '' THEN 1 ELSE 0 END) AS emptyPageNumbersChunks
        FROM run_chunks
        WHERE run_id = ?
    `).get(runId);
    const courtRulingEmptyPageChunks = hasRunDocs
        ? (db.prepare(`
            SELECT COUNT(*) AS count
            FROM run_chunks c
            JOIN run_documents d ON d.run_id = c.run_id AND d.doc_id = c.doc_id
            WHERE c.run_id = ?
              AND json_extract(d.snapshot_json, '$.docLane') = 'court_ruling'
              AND LOWER(COALESCE(json_extract(d.snapshot_json, '$.fileName'), c.file_name, '')) NOT LIKE '%.docx'
              AND (c.page_numbers_json IS NULL OR c.page_numbers_json = '[]' OR c.page_numbers_json = '')
        `).get(runId)?.count || 0)
        : 0;
    const docsWithZeroChunks = hasRunDocs
        ? (db.prepare(`
            SELECT COUNT(*) AS count
            FROM run_documents d
            WHERE d.run_id = ?
              AND NOT EXISTS (
                  SELECT 1 FROM run_chunks c
                  WHERE c.run_id = d.run_id AND c.doc_id = d.doc_id
              )
        `).get(runId)?.count || 0)
        : 0;
    const orphanCrossDocFacts = db.prepare(`
        SELECT COUNT(*) AS count
        FROM run_facts f
        JOIN run_chunks c ON c.run_id = f.run_id AND c.chunk_id = f.source_chunk_id
        WHERE f.run_id = ?
          AND f.source_chunk_id IS NOT NULL
          AND f.doc_id IS NOT NULL
          AND c.doc_id IS NOT NULL
          AND f.doc_id != c.doc_id
    `).get(runId)?.count || 0;
    const nullChunkIdFacts = db.prepare(`
        SELECT COUNT(*) AS count
        FROM run_facts
        WHERE run_id = ? AND source_chunk_id IS NULL
    `).get(runId)?.count || 0;
    const groundedNullChunkFacts = db.prepare(`
        SELECT COUNT(*) AS count
        FROM run_facts
        WHERE run_id = ? AND source_chunk_id IS NULL AND grounded = 1
    `).get(runId)?.count || 0;

    // 3. Grounding by kind
    const groundingRows = db.prepare(`
        SELECT COALESCE(kind, 'unknown') AS kind,
               COUNT(*) AS total,
               SUM(CASE WHEN grounded = 1 THEN 1 ELSE 0 END) AS grounded
        FROM run_facts
        WHERE run_id = ?
        GROUP BY kind
        ORDER BY kind
    `).all(runId);
    const groundingByKind = {};
    for (const row of groundingRows) {
        const total = row.total || 0;
        const grounded = row.grounded || 0;
        groundingByKind[row.kind] = {
            total,
            grounded,
            ungrounded: total - grounded,
            groundingPct: total === 0 ? null : Number(((grounded / total) * 100).toFixed(2)),
        };
    }

    // 4. Graph & procedural linkage health
    const edgesByType = hasEdges
        ? countsMap(db.prepare(`
            SELECT COALESCE(edge_type, 'unknown') AS key, COUNT(*) AS count
            FROM document_edges
            WHERE run_id = ?
            GROUP BY key
        `).all(runId))
        : {};
    const contradictoryEdgePairs = hasEdges
        ? (db.prepare(`
            SELECT COUNT(*) AS count FROM (
                SELECT from_doc_id, to_doc_id
                FROM document_edges
                WHERE run_id = ?
                GROUP BY from_doc_id, to_doc_id
                HAVING COUNT(*) > 1
            )
        `).get(runId)?.count || 0)
        : 0;
    const docStats = hasRunDocs
        ? db.prepare(`
            SELECT COUNT(*) AS totalDocuments,
                   SUM(CASE WHEN track_key = 'snapshot|unclassified|none|all' THEN 1 ELSE 0 END) AS defaultTrackDocs
            FROM run_documents
            WHERE run_id = ?
        `).get(runId)
        : { totalDocuments: 0, defaultTrackDocs: 0 };
    const proceduralOutcomeWithoutParties = hasFactParties
        ? (db.prepare(`
            SELECT COUNT(*) AS count
            FROM run_facts f
            WHERE f.run_id = ?
              AND f.kind = 'procedural_outcome'
              AND NOT EXISTS (
                  SELECT 1 FROM run_fact_parties p
                  WHERE p.run_id = f.run_id AND p.fact_id = f.id
              )
        `).get(runId)?.count || 0)
        : 0;

    // 5. Party health
    let partyHealth = {
        totalParties: 0,
        withOib: 0,
        withoutOib: 0,
        singleFactParties: 0,
        suspectedNonPartyLabels: { count: 0, samples: [] },
    };
    if (hasCanonicalParties) {
        const parties = db.prepare(`
            SELECT canonical_name, oib, fact_count
            FROM canonical_parties
            WHERE run_id = ?
            ORDER BY active_claim_total_eur DESC, fact_count DESC
        `).all(runId);
        let withOib = 0;
        let singleFactParties = 0;
        const suspectedSamples = [];
        let suspectedCount = 0;
        for (const p of parties) {
            if (p.oib) withOib += 1;
            if ((p.fact_count || 0) <= 1) singleFactParties += 1;
            const name = p.canonical_name || '';
            if (!p.oib && name && (
                isNonPartyAccountLabel(name)
                || isAccountingTotalLabel(name)
                || SLASH_DATE_TAG_RE.test(name)
            )) {
                suspectedCount += 1;
                if (suspectedSamples.length < 5) suspectedSamples.push(name);
            }
        }
        partyHealth = {
            totalParties: parties.length,
            withOib,
            withoutOib: parties.length - withOib,
            singleFactParties,
            suspectedNonPartyLabels: {
                count: suspectedCount,
                samples: suspectedSamples,
            },
        };
    }

    // 6. Risk provenance & truncation visibility
    const partialList = Array.isArray(coverageData?.partialFiles) ? coverageData.partialFiles : [];
    const truncatedCount = Number.isFinite(coverageData?.truncatedCount)
        ? coverageData.truncatedCount
        : partialList.filter((f) => f?.truncated === true).length;
    const conflicts = Array.isArray(report?.conflicts) && report.conflicts.length > 0
        ? report.conflicts
        : (Array.isArray(evidencePackage?.reconciliation?.conflicts) ? evidencePackage.reconciliation.conflicts : []);
    const openQuestions = Array.isArray(report?.openQuestions) ? report.openQuestions : [];
    const hasRiskChunk = (item) => Boolean(
        item && typeof item === 'object' && (
            (typeof item.chunkId === 'string' && item.chunkId.trim() && item.chunkId.trim().toLowerCase() !== 'none')
            || (typeof item.sourceChunkId === 'string' && item.sourceChunkId.trim() && item.sourceChunkId.trim().toLowerCase() !== 'none')
            || (Array.isArray(item.citations) && item.citations.some((c) => c?.chunkId))
        )
    );
    const riskProvenance = {
        truncatedCount,
        conflictsTotal: conflicts.length,
        conflictsWithChunkId: conflicts.filter(hasRiskChunk).length,
        openQuestionsTotal: openQuestions.length,
        openQuestionsWithChunkId: openQuestions.filter(hasRiskChunk).length,
    };

    // 7. Grouped anomaly summary
    const anomalies = [];
    const pushAnomaly = (code, severity, count, samples) => {
        if (count > 0) {
            anomalies.push({
                code,
                severity,
                count,
                ...(Array.isArray(samples) && samples.length > 0 ? { samples } : {}),
            });
        }
    };
    pushAnomaly('orphan_cross_doc_facts', 'high', orphanCrossDocFacts);
    pushAnomaly('contradictory_edge_pairs', 'high', contradictoryEdgePairs);
    pushAnomaly('court_ruling_empty_page_chunks', 'high', courtRulingEmptyPageChunks);
    pushAnomaly('suspected_non_party_labels', 'high', partyHealth.suspectedNonPartyLabels.count, partyHealth.suspectedNonPartyLabels.samples);
    pushAnomaly('docs_with_zero_chunks', 'medium', docsWithZeroChunks);
    pushAnomaly('empty_page_numbers_chunks', 'medium', chunkStats.emptyPageNumbersChunks || 0);
    pushAnomaly('null_chunk_id_facts', 'medium', nullChunkIdFacts);
    pushAnomaly('procedural_outcome_without_parties', 'medium', proceduralOutcomeWithoutParties);
    pushAnomaly('null_doc_lane_facts', 'medium', nullDocLaneFacts);
    pushAnomaly('conflicts_missing_provenance', 'medium', riskProvenance.conflictsTotal - riskProvenance.conflictsWithChunkId);
    pushAnomaly('open_questions_missing_provenance', 'medium', riskProvenance.openQuestionsTotal - riskProvenance.openQuestionsWithChunkId);
    pushAnomaly('ocr_truncated_docs', 'info', truncatedCount);
    pushAnomaly('default_track_docs', 'info', docStats.defaultTrackDocs || 0);

    const severityOrder = { high: 0, medium: 1, info: 2 };
    anomalies.sort((a, b) => (severityOrder[a.severity] ?? 9) - (severityOrder[b.severity] ?? 9) || (b.count - a.count));

    const creditorDigest = result?.creditorDigest || evidencePackage?.creditorDigest || report?.creditorDigest || null;
    const topCreditors = Array.isArray(creditorDigest?.topCreditors) ? creditorDigest.topCreditors : [];
    const maxSingleCreditorEur = topCreditors.length > 0
        ? Math.max(...topCreditors.map((c) => (Number.isFinite(Number(c?.totalEur)) ? Number(c.totalEur) : 0)))
        : null;
    const byIsplatniRed = Array.isArray(creditorDigest?.byIsplatniRed) ? creditorDigest.byIsplatniRed : [];
    const totalByRedEur = byIsplatniRed.reduce((sum, row) => sum + (Number.isFinite(Number(row?.totalEur)) ? Number(row.totalEur) : 0), 0);
    const neklasificiranoEur = byIsplatniRed
        .filter((row) => String(row?.isplatniRed || '').trim().toLowerCase() === 'neklasificirano')
        .reduce((sum, row) => sum + (Number.isFinite(Number(row?.totalEur)) ? Number(row.totalEur) : 0), 0);
    const neklasificiranoSharePct = totalByRedEur > 0
        ? Number(((neklasificiranoEur / totalByRedEur) * 100).toFixed(2))
        : null;
    const cessionChainsCount = Array.isArray(creditorDigest?.cessionChains) ? creditorDigest.cessionChains.length : 0;

    const repairTraceStats = tableExists(db, 'llm_traces')
        ? db.prepare(`
            SELECT COUNT(*) AS total,
                   SUM(CASE WHEN finish_reason = 'length' THEN 1 ELSE 0 END) AS lengthCapped
            FROM llm_traces
            WHERE run_id = ? AND task_type IN ('FieldRepair', 'FullRepair')
        `).get(runId)
        : { total: 0, lengthCapped: 0 };
    const repairTotal = repairTraceStats?.total || 0;
    const repairLengthCapRate = repairTotal > 0
        ? Number(((repairTraceStats.lengthCapped || 0) / repairTotal).toFixed(4))
        : null;

    return {
        laneBreakdown: {
            documentsByLane,
            factsByLane,
            nullDocLaneFacts,
        },
        chunkIntegrity: {
            totalChunks: chunkStats.totalChunks || 0,
            emptyPageNumbersChunks: chunkStats.emptyPageNumbersChunks || 0,
            courtRulingEmptyPageChunks,
            docsWithZeroChunks,
            orphanCrossDocFacts,
            nullChunkIdFacts,
            groundedNullChunkFacts,
        },
        ledgerHealth: {
            maxSingleCreditorEur,
            neklasificiranoSharePct,
            cessionChainsCount,
            repairLengthCapRate,
            groundedNullChunkFacts,
        },
        groundingByKind,
        graphHealth: {
            edgesByType,
            contradictoryEdgePairs,
            defaultTrackDocs: docStats.defaultTrackDocs || 0,
            totalDocuments: docStats.totalDocuments || 0,
            proceduralOutcomeWithoutParties,
        },
        partyHealth,
        riskProvenance,
        anomalySummary: anomalies,
    };
}

function inspectRun({ runId, latest, dbPath }) {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
        db.pragma('query_only = ON');
        const run = latest
            ? db.prepare('SELECT * FROM runs ORDER BY created_at DESC, id DESC LIMIT 1').get()
            : db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
        if (!run) throw new Error(latest ? `No runs found in ${dbPath}.` : `Run not found: ${runId}`);
        const artifact = db.prepare('SELECT result_json FROM run_artifacts WHERE run_id = ?').get(run.id);
        const resultJson = artifact?.result_json || null;
        const result = parseJson(resultJson, {});
        const evidencePackage = result.clusterEvidencePackage || {};
        const report = result.report || {};
        const coverageData = evidencePackage.coverage
            || result.processedCases?.find((item) => item?.groupMetadata?.selectedForReasoning)?.analysis?.coverage
            || result.processedCases?.[0]?.analysis?.coverage
            || result.coverage
            || null;
        const coverage = coverageData ? {
            analyzed: coverageData.analyzed ?? null,
            failed: coverageData.failed ?? null,
            partial: coverageData.partial ?? null,
            total: coverageData.total ?? null,
            coverageRatio: coverageData.coverageRatio ?? null,
            complete: coverageData.complete ?? null,
            partialFiles: Array.isArray(coverageData.partialFiles) ? coverageData.partialFiles.length : 0,
            failedFiles: Array.isArray(coverageData.failedFiles) ? coverageData.failedFiles.length : 0,
        } : null;

        const factJoin = db.prepare(`
            SELECT COUNT(*) AS sourceFacts,
                   SUM(CASE WHEN EXISTS (
                       SELECT 1 FROM run_chunks c
                       WHERE c.run_id = f.run_id AND c.chunk_id = f.source_chunk_id
                   ) THEN 1 ELSE 0 END) AS joinedFacts
            FROM run_facts f
            WHERE f.run_id = ? AND f.source_chunk_id IS NOT NULL
        `).get(run.id);
        const sourceFacts = factJoin.sourceFacts || 0;
        const joinedFacts = factJoin.joinedFacts || 0;
        const joinPercent = sourceFacts === 0 ? null : Number(((joinedFacts / sourceFacts) * 100).toFixed(2));

        const traces = db.prepare(`
            SELECT CASE WHEN task_type = 'TranscribePage' THEN 'ocr' ELSE COALESCE(task_type, 'unknown') END AS stage,
                   COALESCE(actual_model, requested_model, 'unknown') AS model,
                   COUNT(*) AS calls,
                   ROUND(COALESCE(SUM(cost_usd), 0), 6) AS costUsd
            FROM llm_traces
            WHERE run_id = ?
            GROUP BY stage, model
            ORDER BY stage, model
        `).all(run.id);
        if (!traces.some((trace) => trace.stage === 'ocr')) {
            traces.push({ stage: 'ocr', model: null, calls: 0, costUsd: 0 });
        }

        const findings = Array.isArray(report.findings) ? report.findings : [];
        const unverifiedCount = findings.filter((finding) => finding?.verificationStatus === 'unverified').length;
        const conflicts = Array.isArray(evidencePackage.reconciliation?.conflicts)
            ? evidencePackage.reconciliation.conflicts
            : (Array.isArray(report.conflicts) ? report.conflicts : []);
        const topConflicts = conflicts.slice(0, 10).map((conflict) => ({
            kind: conflict?.kind || null,
            finding: conflict?.finding || conflict?.description || null,
            reason: conflict?.reason || null,
        }));

        const diagnostics = collectDiagnostics(db, run.id, { coverageData, report, evidencePackage, result });

        return {
            run: {
                id: run.id,
                status: run.status,
                partialReason: run.partial_reason || null,
                createdAt: run.created_at,
                completedAt: run.completed_at || null,
            },
            coverage,
            resultJsonBytes: resultJson === null ? 0 : Buffer.byteLength(resultJson, 'utf8'),
            factChunkJoin: {
                joinedFacts,
                sourceFacts,
                joinPercent,
            },
            llmTraces: traces,
            unverifiedFindings: unverifiedCount,
            topConflicts,
            diagnostics,
        };
    } finally {
        db.close();
    }
}

if (require.main === module) {
    try {
        const args = parseArgs(process.argv.slice(2));
        process.stdout.write(`${JSON.stringify(inspectRun(args), null, 2)}\n`);
    } catch (error) {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
    }
}

module.exports = { parseArgs, inspectRun };
