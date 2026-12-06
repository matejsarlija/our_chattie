'use strict';

const path = require('node:path');
const Database = require('better-sqlite3');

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
        };
    } finally {
        db.close();
    }
}

try {
    const args = parseArgs(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(inspectRun(args), null, 2)}\n`);
} catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
}
