'use strict';

// Offline forensic replay: Wave 2 grounding + factChunkResolver recovery
// counts over a real run (default 50628f96-db4a-4f7f-8fdd-1480cf28624a).
//
// Opens analysis.db strictly read-only and NEVER writes. Reports:
//  - party facts falsely ungrounded before -> after re-running the Wave 2
//    isDocumentPartyGrounded (line-break separation, ellipsis segments,
//    OIB+name proximity)
//  - grounded facts with NULL source_chunk_id before -> after re-running the
//    Wave 2 resolveFactRetrievalChunkIds (ellipsis splitting, symmetric NFKD,
//    token-window span localization, propertyFlow/proceduralEvents anchors)
//  - the contract invariant grounded===true && chunks>0 => sourceChunkId!==null

const path = require('node:path');
const Database = require('better-sqlite3');
const { reconstructAnalyses, DEFAULT_RUN_ID } = require('./replay-ledger');
const { isDocumentPartyGrounded, isQuoteGrounded } = require('../court-analysis/reasoning/ledger/grounding');
const { resolveFactRetrievalChunkIds } = require('../court-analysis/reasoning/retrieval/factChunkResolver');

function docFullText(chunks) {
    if (!chunks.length) return '';
    const end = Math.max(...chunks.map((c) => c.endIndex || 0));
    const buf = new Array(end).fill(' ');
    let filled = 0;
    for (const chunk of chunks) {
        const start = Number.isFinite(chunk.startIndex) ? chunk.startIndex : 0;
        const text = String(chunk.text || '');
        for (let i = 0; i < text.length && start + i < end; i += 1) {
            buf[start + i] = text[i];
            filled += 1;
        }
    }
    return buf.join('');
}

function replayGrounding({ runId = DEFAULT_RUN_ID, dbPath = path.join(__dirname, '..', 'data', 'analysis', 'analysis.db'), maxDocs = null } = {}) {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
        db.pragma('query_only = ON');
        const { analyses, chunksByDoc, factRows } = reconstructAnalyses(db, runId);
        const sampledDocIds = maxDocs === null
            ? null
            : new Set(analyses.slice(0, maxDocs).map((a) => a.docId));

        // ---- party grounding recovery (the "1,626" class) ----
        const scopedFacts = sampledDocIds ? factRows.filter((row) => sampledDocIds.has(row.doc_id)) : factRows;
        const partyFacts = scopedFacts.filter((row) => row.kind === 'party');
        let beforeUngroundedParty = 0;
        let afterUngroundedParty = 0;
        let recoveredParty = 0;
        for (const row of partyFacts) {
            const raw = JSON.parse(row.raw_json || '{}');
            const docChunks = chunksByDoc.get(row.doc_id) || [];
            const fullText = docFullText(docChunks);
            const entry = { name: raw?.parties?.name ?? null, oib: raw?.parties?.oib ?? null, quote: raw?.quote ?? null };
            const wasGrounded = row.grounded === 1;
            if (!wasGrounded) beforeUngroundedParty += 1;
            const nowGrounded = isDocumentPartyGrounded(entry, fullText);
            if (nowGrounded) {
                if (!wasGrounded) recoveredParty += 1;
            } else if (!wasGrounded) {
                afterUngroundedParty += 1;
            }
        }

        // ---- grounded NULL-chunk recovery (the "1,909" class) ----
        const groundedFacts = scopedFacts.filter((row) => row.grounded === 1);
        const beforeNullChunk = groundedFacts.filter((row) => !row.source_chunk_id).length;

        let afterNullChunk = 0;
        let invariantViolations = 0;
        let resolvedTotal = 0;
        for (const doc of (sampledDocIds ? analyses.filter((a) => sampledDocIds.has(a.docId)) : analyses)) {
            const docChunks = chunksByDoc.get(doc.docId) || [];
            if (!docChunks.length) continue;
            const fullText = docFullText(docChunks);
            const retrievalChunks = docChunks.map((chunk) => ({
                id: chunk.chunkId,
                text: chunk.text,
                metadata: { startIndex: chunk.startIndex, endIndex: chunk.endIndex },
            }));
            const aiResult = {
                documentParties: doc.documentParties,
                amounts: doc.amounts,
                propertyFlow: doc.propertyFlow,
                proceduralEvents: doc.proceduralEvents,
            };
            // re-ground quotes against the reconstructed full text first so
            // the invariant check runs on the Wave 2 grounded set
            for (const key of ['documentParties', 'amounts', 'propertyFlow', 'proceduralEvents']) {
                for (const entry of aiResult[key]) {
                    if (!entry) continue;
                    entry.grounded = key === 'documentParties'
                        ? isDocumentPartyGrounded(entry, fullText)
                        : isQuoteGrounded(entry.quote, fullText);
                }
            }
            resolveFactRetrievalChunkIds(aiResult, retrievalChunks, fullText);
            for (const key of ['documentParties', 'amounts', 'propertyFlow', 'proceduralEvents']) {
                for (const entry of aiResult[key]) {
                    if (!entry || entry.grounded !== true) continue;
                    resolvedTotal += 1;
                    if (!entry.sourceChunkId) {
                        afterNullChunk += 1;
                    } else if (!(entry.sourceStartIndex < entry.sourceEndIndex)) {
                        invariantViolations += 1;
                    }
                }
            }
        }

        return {
            runId,
            sampledDocs: sampledDocIds ? sampledDocIds.size : analyses.length,
            partyFacts: {
                total: partyFacts.length,
                ungroundedBefore: beforeUngroundedParty,
                ungroundedAfter: afterUngroundedParty,
                recovered: recoveredParty,
            },
            groundedNullChunkFacts: {
                before: beforeNullChunk,
                after: afterNullChunk,
                recovered: beforeNullChunk - afterNullChunk,
            },
            contractInvariant: {
                groundedFactsRechecked: resolvedTotal,
                violations: invariantViolations,
                holds: invariantViolations === 0,
            },
        };
    } finally {
        db.close();
    }
}

if (require.main === module) {
    const runId = process.argv[2] || DEFAULT_RUN_ID;
    const maxDocsArg = process.argv.find((arg) => arg.startsWith('--max-docs='));
    const maxDocs = maxDocsArg ? Number.parseInt(maxDocsArg.split('=')[1], 10) : null;
    try {
        process.stdout.write(`${JSON.stringify(replayGrounding({ runId, maxDocs: Number.isFinite(maxDocs) ? maxDocs : null }), null, 2)}\n`);
    } catch (err) {
        process.stderr.write(`${err?.stack || err?.message || String(err)}\n`);
        process.exitCode = 1;
    }
}

module.exports = { replayGrounding };
