'use strict';

const path = require('node:path');
const Database = require('better-sqlite3');
const { buildCanonicalParties } = require('../court-analysis/reasoning/ledger/partyRegistry');
const { buildFactLedger, dedupeLedgerRows } = require('../court-analysis/reasoning/ledger/factLedger');
const { buildSupersessionGraph } = require('../court-analysis/reasoning/ledger/supersessionGraph');
const { collectFlows } = require('../court-analysis/reasoning/ledger/flow');
const { reconcileFlows } = require('../court-analysis/reasoning/ledger/reconciliation');
const { buildCreditorDigest } = require('../court-analysis/reasoning/ledger/creditorDigest');
const { verifyReport } = require('../court-analysis/reasoning/synthesis/verifier');

const DEFAULT_RUN_ID = '50628f96-db4a-4f7f-8fdd-1480cf28624a';

function parseJson(value, fallback = null) {
    if (typeof value !== 'string' || !value) return fallback;
    try { return JSON.parse(value); } catch { return fallback; }
}

function summarizeCreditorDigest(digest) {
    const byIsplatniRed = Array.isArray(digest?.byIsplatniRed) ? digest.byIsplatniRed : [];
    const topCreditors = Array.isArray(digest?.topCreditors) ? digest.topCreditors.slice(0, 15) : [];
    const maxSingleCreditorEur = topCreditors.length > 0
        ? Math.max(...topCreditors.map((c) => (Number.isFinite(Number(c?.totalEur)) ? Number(c.totalEur) : 0)))
        : 0;
    const cessionChainsCount = Array.isArray(digest?.cessionChains) ? digest.cessionChains.length : 0;
    return {
        byIsplatniRed,
        topCreditors,
        maxSingleCreditorEur: Number(maxSingleCreditorEur.toFixed(2)),
        cessionChainsCount,
    };
}

function summarizeGroundingByKind(factLedger) {
    const counts = {};
    for (const row of factLedger || []) {
        const kind = row?.kind || 'unknown';
        if (!counts[kind]) counts[kind] = { total: 0, grounded: 0, ungrounded: 0, groundingPct: null };
        counts[kind].total += 1;
        if (row?.grounded) counts[kind].grounded += 1;
        else counts[kind].ungrounded += 1;
    }
    for (const entry of Object.values(counts)) {
        entry.groundingPct = entry.total === 0 ? null : Number(((entry.grounded / entry.total) * 100).toFixed(2));
    }
    return counts;
}

function reconstructAnalyses(db, runId) {
    const docRows = db.prepare(`
        SELECT doc_id, source_entry_index, filing_reference, track_key, snapshot_json, page_overlaps_json
        FROM run_documents
        WHERE run_id = ?
        ORDER BY source_entry_index ASC, doc_id ASC
    `).all(runId);

    const chunkRows = db.prepare(`
        SELECT chunk_id, doc_id, file_name, case_number, source_entry_index, source_link_id, start_index, end_index, page_numbers_json, text
        FROM run_chunks
        WHERE run_id = ?
    `).all(runId);

    const factRows = db.prepare(`
        SELECT *
        FROM run_facts
        WHERE run_id = ?
    `).all(runId);

    const chunksByDoc = new Map();
    const chunkById = new Map();
    for (const row of chunkRows) {
        const chunk = {
            chunkId: row.chunk_id,
            docId: row.doc_id,
            fileName: row.file_name,
            caseNumber: row.case_number,
            sourceEntryIndex: row.source_entry_index,
            sourceLinkId: row.source_link_id,
            startIndex: row.start_index,
            endIndex: row.end_index,
            pageNumbers: parseJson(row.page_numbers_json, []),
            text: row.text,
        };
        chunkById.set(row.chunk_id, chunk);
        if (!chunksByDoc.has(row.doc_id)) chunksByDoc.set(row.doc_id, []);
        chunksByDoc.get(row.doc_id).push(chunk);
    }

    const docMap = new Map();
    for (const row of docRows) {
        const snap = parseJson(row.snapshot_json, {}) || {};
        docMap.set(row.doc_id, {
            id: row.doc_id,
            docId: row.doc_id,
            analysisId: row.doc_id,
            fileName: snap.fileName || null,
            caseNumber: null,
            date: snap.date || null,
            entryDate: snap.date || null,
            docLane: snap.docLane || null,
            docKind: snap.docKind || null,
            entryTitle: snap.entryTitle || null,
            filingReference: row.filing_reference || null,
            sourceEntryIndex: row.source_entry_index ?? null,
            sourceDocumentLinkId: null,
            pageOverlaps: parseJson(row.page_overlaps_json, []),
            documentParties: [],
            amounts: [],
            propertyFlow: [],
            proceduralEvents: [],
            citedFilingReferences: [],
            chunks: chunksByDoc.get(row.doc_id) || [],
        });
    }

    for (const row of factRows) {
        const raw = parseJson(row.raw_json, {}) || {};
        const docId = row.doc_id || raw?.doc?.docId || raw?.doc?.analysisId;
        if (!docId) continue;
        if (!docMap.has(docId)) {
            docMap.set(docId, {
                id: docId,
                docId,
                analysisId: docId,
                fileName: raw?.doc?.fileName || null,
                caseNumber: raw?.doc?.caseNumber || null,
                date: row.date || null,
                entryDate: row.date || null,
                docLane: row.doc_lane || null,
                sourceEntryIndex: row.source_entry_index ?? null,
                sourceDocumentLinkId: raw?.filings?.[0]?.sourceDocumentLinkId || null,
                pageOverlaps: [],
                documentParties: [],
                amounts: [],
                propertyFlow: [],
                proceduralEvents: [],
                citedFilingReferences: [],
                chunks: chunksByDoc.get(docId) || [],
            });
        }
        const doc = docMap.get(docId);
        if (!doc.caseNumber && raw?.doc?.caseNumber) doc.caseNumber = raw.doc.caseNumber;
        if (!doc.sourceDocumentLinkId && raw?.filings?.[0]?.sourceDocumentLinkId) {
            doc.sourceDocumentLinkId = raw.filings[0].sourceDocumentLinkId;
        }
        if (!doc.docLane && row.doc_lane) doc.docLane = row.doc_lane;

        if (row.kind === 'amount') {
            doc.amounts.push({
                description: row.description,
                amount: raw.sourceAmount ?? row.value,
                currency: raw.sourceCurrency || row.currency,
                amountEur: row.value_eur,
                amountHrk: row.value_hrk,
                date: row.date,
                direction: row.direction,
                amountRole: row.amount_role,
                legalEffect: row.legal_effect,
                isplatniRed: row.isplatni_red,
                claimRegistryNumber: row.claim_registry_number,
                filingReference: row.filing_reference,
                payerName: raw.parties?.payerName ?? null,
                payerOib: raw.parties?.payerOib ?? null,
                recipientName: raw.parties?.recipientName ?? null,
                recipientOib: raw.parties?.recipientOib ?? null,
                transferor: raw.parties?.transferor ?? null,
                transferorOib: raw.parties?.transferorOib ?? null,
                transferee: raw.parties?.transferee ?? null,
                transfereeOib: raw.parties?.transfereeOib ?? null,
                quote: raw.quote ?? null,
                references: raw.references || [],
                relationshipBasis: raw.relationshipBasis ?? null,
                sourceChunkId: row.source_chunk_id ?? null,
                sourceStartIndex: row.source_start_index ?? null,
                sourceEndIndex: row.source_end_index ?? null,
                grounded: row.grounded === 1,
            });
        } else if (row.kind === 'party') {
            doc.documentParties.push({
                name: raw.parties?.name ?? null,
                oib: raw.parties?.oib ?? null,
                role: raw.parties?.role ?? null,
                quote: raw.quote ?? null,
                sourceChunkId: row.source_chunk_id ?? null,
                sourceStartIndex: row.source_start_index ?? null,
                sourceEndIndex: row.source_end_index ?? null,
                grounded: row.grounded === 1,
            });
        } else if (row.kind === 'property') {
            doc.propertyFlow.push({
                assetType: raw.assetType ?? 'drugo',
                identifier: raw.identifier ?? null,
                description: row.description,
                eventType: row.event_type,
                value: raw.sourceAmount ?? row.value,
                currency: raw.sourceCurrency || row.currency,
                valueRole: row.value_role,
                date: row.date,
                legalEffect: row.legal_effect,
                filingReference: row.filing_reference,
                transferor: raw.parties?.transferor ?? null,
                transferorOib: raw.transferorOib ?? raw.parties?.transferorOib ?? null,
                transferee: raw.parties?.transferee ?? null,
                transfereeOib: raw.transfereeOib ?? raw.parties?.transfereeOib ?? null,
                payerName: raw.parties?.payerName ?? null,
                payerOib: raw.parties?.payerOib ?? null,
                recipientName: raw.parties?.recipientName ?? null,
                recipientOib: raw.parties?.recipientOib ?? null,
                quote: raw.quote ?? null,
                references: raw.references || [],
                relationshipBasis: raw.relationshipBasis ?? null,
                sourceChunkId: row.source_chunk_id ?? null,
                sourceStartIndex: row.source_start_index ?? null,
                sourceEndIndex: row.source_end_index ?? null,
                grounded: row.grounded === 1,
            });
        } else if (row.kind === 'procedural_outcome') {
            doc.proceduralEvents.push({
                eventType: row.event_type,
                outcome: raw.outcome ?? null,
                instance: raw.instance ?? null,
                finalityStated: raw.finalityStated ?? null,
                targetFilingReference: raw.targetFilingReference ?? null,
                filingReference: row.filing_reference,
                date: row.date,
                description: row.description,
                quote: raw.quote ?? null,
                sourceChunkId: row.source_chunk_id ?? null,
                sourceStartIndex: row.source_start_index ?? null,
                sourceEndIndex: row.source_end_index ?? null,
                grounded: row.grounded === 1,
            });
        }
    }

    return {
        analyses: [...docMap.values()],
        chunkById,
        chunksByDoc,
        factRows,
        chunkRows,
    };
}

async function replayRun({ runId = DEFAULT_RUN_ID, dbPath = path.join(__dirname, '..', 'data', 'analysis', 'analysis.db') } = {}) {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
        db.pragma('query_only = ON');
        const run = db.prepare('SELECT id, status, partial_reason, created_at FROM runs WHERE id = ?').get(runId);
        if (!run) throw new Error(`Run not found: ${runId}`);

        const artifact = db.prepare('SELECT result_json FROM run_artifacts WHERE run_id = ?').get(runId);
        const resultJsonStr = artifact?.result_json || '';
        const resultJsonBytes = resultJsonStr ? Buffer.byteLength(resultJsonStr, 'utf8') : 0;
        const baselineResult = parseJson(resultJsonStr, {}) || {};
        const baselineReport = baselineResult.report || {};
        const baselineDigest = baselineResult.creditorDigest || baselineResult.clusterEvidencePackage?.creditorDigest || {};
        const baselineConflicts = Array.isArray(baselineResult.clusterEvidencePackage?.reconciliation?.conflicts)
            ? baselineResult.clusterEvidencePackage.reconciliation.conflicts
            : (Array.isArray(baselineReport.conflicts) ? baselineReport.conflicts : []);

        const { analyses, chunkById, chunksByDoc, factRows, chunkRows } = reconstructAnalyses(db, runId);

        const supersessionGraph = buildSupersessionGraph(analyses);
        const amendedBaseIds = new Set(supersessionGraph.edges.filter((edge) => edge.type === 'amends').map((edge) => edge.toDocId));
        const amendedPatchIds = new Set(supersessionGraph.edges.filter((edge) => edge.type === 'amends').map((edge) => edge.fromDocId));
        const ledgerAnalyses = analyses.map((analysis) => {
            const key = analysis?.docId || analysis?.id;
            if (amendedBaseIds.has(key) && supersessionGraph.effectiveSnapshots[key]) {
                const snapshot = supersessionGraph.effectiveSnapshots[key];
                return {
                    ...analysis,
                    amounts: snapshot.amounts,
                    propertyFlow: snapshot.propertyFlow,
                };
            }
            if (amendedPatchIds.has(key)) {
                return { ...analysis, amounts: [], propertyFlow: [] };
            }
            return analysis;
        });

        const partyRegistry = buildCanonicalParties(analyses, []);
        const factLedger = dedupeLedgerRows(
            buildFactLedger(ledgerAnalyses, { partyRegistry }),
            { activeFrontierDocIds: supersessionGraph.activeFrontierDocIds },
        );
        const flows = collectFlows(ledgerAnalyses);
        const reconciliation = reconcileFlows(flows, {
            analyses,
            activeFrontierDocIds: supersessionGraph.activeFrontierDocIds,
        });
        const sourceDocuments = analyses.map((a) => ({
            docId: a.docId,
            fileName: a.fileName,
            date: a.date,
            docLane: a.docLane,
            sourceEntryIndex: a.sourceEntryIndex,
        }));
        const currentDigest = buildCreditorDigest({
            sourceDocuments,
            canonicalParties: partyRegistry.parties,
            analyses,
            factLedger,
            flows,
            supersessionGraph,
            reconciliation,
        });

        const readOnlyStore = {
            getRunChunk: ({ chunkId }) => chunkById.get(chunkId) || null,
            getRunChunksByDoc: ({ docId }) => chunksByDoc.get(docId) || [],
        };
        const offlineCreditLatch = {
            isTripped: () => true,
            assertNotTripped: () => { throw new Error('Offline replay mode'); },
        };
        const verifiedReport = await verifyReport(baselineReport, {
            factLedger,
            flows,
            creditorDigest: currentDigest,
            reconciliation,
            analyses,
            chunks: chunkRows,
        }, {
            sqliteStore: readOnlyStore,
            creditLatch: offlineCreditLatch,
            runId,
        });

        const baselineGrounding = db.prepare(`
            SELECT COALESCE(kind, 'unknown') AS kind,
                   COUNT(*) AS total,
                   SUM(CASE WHEN grounded = 1 THEN 1 ELSE 0 END) AS grounded
            FROM run_facts
            WHERE run_id = ?
            GROUP BY kind
            ORDER BY kind
        `).all(runId).reduce((acc, row) => {
            const total = row.total || 0;
            const grounded = row.grounded || 0;
            acc[row.kind] = {
                total,
                grounded,
                ungrounded: total - grounded,
                groundingPct: total === 0 ? null : Number(((grounded / total) * 100).toFixed(2)),
            };
            return acc;
        }, {});

        const groundedNullChunkFacts = factRows.filter((r) => !r.source_chunk_id && r.grounded === 1).length;
        const baselineDetVerified = Array.isArray(baselineReport.findings)
            ? baselineReport.findings.filter((f) => f?.verificationStatus === 'verified_deterministic').length
            : 0;
        const currentDetVerified = Array.isArray(verifiedReport?.findings)
            ? verifiedReport.findings.filter((f) => f?.verificationStatus === 'verified_deterministic').length
            : 0;

        const currentConflicts = Array.isArray(reconciliation?.conflicts) ? reconciliation.conflicts : [];
        const formatTopConflicts = (list) => list.slice(0, 10).map((c) => ({
            kind: c?.kind || null,
            finding: c?.finding || c?.description || null,
            reason: c?.reason || null,
        }));

        const baselineDigestSummary = summarizeCreditorDigest(baselineDigest);
        const currentDigestSummary = summarizeCreditorDigest(currentDigest);

        return {
            runId,
            docsReconstructed: analyses.length,
            chunksLoaded: chunkRows.length,
            factsLoaded: factRows.length,
            resultJsonBytes,
            groundedNullChunkFacts,
            baseline: {
                ...baselineDigestSummary,
                conflictsTotal: baselineConflicts.length,
                topConflicts: formatTopConflicts(baselineConflicts),
                groundingByKind: baselineGrounding,
                deterministicVerifiedFindings: baselineDetVerified,
            },
            current: {
                ...currentDigestSummary,
                conflictsTotal: currentConflicts.length,
                topConflicts: formatTopConflicts(currentConflicts),
                groundingByKind: summarizeGroundingByKind(factLedger),
                deterministicVerifiedFindings: currentDetVerified,
            },
        };
    } finally {
        db.close();
    }
}

if (require.main === module) {
    const runId = process.argv[2] || DEFAULT_RUN_ID;
    replayRun({ runId })
        .then((scorecard) => {
            process.stdout.write(`${JSON.stringify(scorecard, null, 2)}\n`);
        })
        .catch((err) => {
            process.stderr.write(`${err?.stack || err?.message || String(err)}\n`);
            process.exitCode = 1;
        });
}

module.exports = { replayRun, reconstructAnalyses, DEFAULT_RUN_ID };
