'use strict';

require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { computeDocId } = require('../utils/docId');
const { classifyDocLane, DOC_LANES, ROUTER_VERSION } = require('./docRouter');
const logger = require('../../services/logger');
const { buildRetrievalChunks, computeChunkId } = require('../reasoning/retrieval/chunker');
const { resolveFactRetrievalChunkIds } = require('../reasoning/retrieval/factChunkResolver');
const { applyGroundingToAnalysis } = require('../reasoning/ledger/grounding');
const {
    validateExtraction,
    parseFieldRepairResponse,
    hasUsableExtraction,
    hasReceivableAssignmentCue,
    REPAIRABLE_FIELDS,
    EXTRACTION_SCHEMA_VERSION,
} = require('../reasoning/schema/extractionSchema');
const {
    PROMPT_HASH_V5,
    EXTRACTION_SIGNATURE_V5,
    buildAnalysisMessages,
    buildFieldRepairPrompt,
    buildFullRepairPrompt,
} = require('./prompts');
const {
    EXTRACTION_ERROR_CODES,
    extractTextFromFile,
    isPdfJsMocked,
    pageRangesFromMarkedText,
    pageNumbersForRange,
} = require('./pdfText');
const { preflightClusterDocuments } = require('./pdfPreflight');
const { parsePdfTableBlocks } = require('./pdfTableParser');
const { parseMarkdownTableBlocks, hasMarkdownPipeTables } = require('./markdownTableParser');
const { splitCroatianRuling, remapPageRangesForSplit } = require('./rulingSplitter');
const { computePageSimHash, compareSimHashOrder, findPageOverlap } = require('./pageSimHash');
const { canUseAdminFastPath, extractAdminNoticeFastPath } = require('./adminFastPath');
const { transcribeDocumentViaStageT, transcribeImageViaStageT, extractTextViaOCR } = require('./ocrRouter');
const { mergeAnalysisChunkResults } = require('./chunkMerge');
const { deriveEntryDisplayId } = require('../utils/entryDisplayId');
const { createOpenRouterRoleClient, outputCapWarning, resolveRoleConfig } = require('../../llm/openrouterConfig');
const openrouterClientModule = require('../../llm/openrouterClient');
const { createOpenRouterClient } = openrouterClientModule;
const { createTaskRouter } = require('../../llm/taskRouter');
const { createCreditExhaustedLatch, isCreditExhaustedError } = require('../../llm/creditLatch');
const {
    buildAdaptiveSegments,
    resolveTokenBudget,
    analyzeCompletionTelemetry,
    bisectSegmentOnNewline,
    hasUnclosedJsonStructure,
} = require('../../llm/tokenBudgetPolicy');
const usageModule = require('../../llm/usage');
const { trackUsageInvoke } = usageModule;

function cloneCanonicalForDuplicateDoc(canonical, targetDocId) {
    if (!canonical || !targetDocId || canonical.docId === targetDocId) {
        return {
            aiResult: canonical?.aiResult,
            retrievalChunks: canonical?.retrievalChunks,
        };
    }
    const chunkIdMap = new Map();
    const retrievalChunks = Array.isArray(canonical.retrievalChunks)
        ? canonical.retrievalChunks.map((chunk, index) => {
            const nextId = computeChunkId(targetDocId, index);
            if (chunk?.id) chunkIdMap.set(chunk.id, nextId);
            return {
                ...chunk,
                id: nextId,
                metadata: {
                    ...(chunk.metadata || {}),
                    docId: targetDocId,
                },
            };
        })
        : canonical.retrievalChunks;

    let aiResult = canonical.aiResult;
    if (aiResult && typeof aiResult === 'object' && chunkIdMap.size > 0) {
        const cloned = { ...aiResult };
        for (const [key, value] of Object.entries(aiResult)) {
            if (!Array.isArray(value)) continue;
            cloned[key] = value.map((item) => {
                if (!item || typeof item !== 'object') return item;
                const mappedSourceChunkId = item.sourceChunkId && chunkIdMap.has(item.sourceChunkId)
                    ? chunkIdMap.get(item.sourceChunkId)
                    : item.sourceChunkId;
                const mappedChunkId = item.chunkId && chunkIdMap.has(item.chunkId)
                    ? chunkIdMap.get(item.chunkId)
                    : item.chunkId;
                if (mappedSourceChunkId === item.sourceChunkId && mappedChunkId === item.chunkId) return item;
                return {
                    ...item,
                    ...(item.sourceChunkId !== undefined ? { sourceChunkId: mappedSourceChunkId } : {}),
                    ...(item.chunkId !== undefined ? { chunkId: mappedChunkId } : {}),
                };
            });
        }
        aiResult = cloned;
    }
    return { aiResult, retrievalChunks };
}

function buildSimHashOrderMeta(file, docId, pageNumber = 0) {
    return {
        entryDate: file?.entryDate || file?.date || null,
        sourceEntryIndex: Number.isFinite(file?.sourceEntryIndex) ? file.sourceEntryIndex : Number.MAX_SAFE_INTEGER,
        docId,
        pageNumber,
    };
}

function registerPageSimHashEntry(index, entry) {
    if (!Array.isArray(index) || !entry) return;
    if (index.some((existing) => existing.docId === entry.docId && existing.pageNumber === entry.pageNumber)) {
        return;
    }
    index.push(entry);
    index.sort(compareSimHashOrder);
}
const { withGeminiRetry, withGeminiTimeout } = require('../../llm/retry');
const { extractJsonBlock, modelContentToText } = require('../../llm/jsonExtract');
const { classifyFileFailure, classifyFileFailureDetailed } = require('../../http/friendlyAnalysisError');
const { buildStageCounterEvent } = require('../../http/analysisStage');

const ANALYSIS_FILE_CONCURRENCY = (() => {
    const raw = Number(process.env.ANALYSIS_FILE_CONCURRENCY);
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 8;
})();
const ANALYSIS_FILE_DELAY_MS = (() => {
    const raw = Number(process.env.ANALYSIS_FILE_DELAY_MS);
    return Number.isFinite(raw) && raw >= 0 ? raw : 0;
})();
const ANALYSIS_HEARTBEAT_MS = (() => {
    const raw = Number(process.env.ANALYSIS_HEARTBEAT_MS);
    return Number.isFinite(raw) && raw >= 1000 ? raw : 45000;
})();
const MAX_BENCH_CANDIDATES_PER_RUN = 5;

function throwIfSignalAborted(signal) {
    if (signal?.aborted) {
        throw signal.reason || Object.assign(new Error('Analysis aborted.'), { name: 'AbortError' });
    }
}

function isUsingMockLlm() {
    return Boolean(
        !openrouterClientModule.OPENROUTER_URL
        || typeof usageModule.createUsageTracker !== 'function'
        || createOpenRouterClient?._isMockFunction
        || trackUsageInvoke?._isMockFunction,
    );
}

function computeStableDocId(file, contentHash = null) {
    return computeDocId(contentHash, file);
}

function buildCheckpointKey({ contentHash, segmentId, modelId, docLane = DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING, routerVersion = ROUTER_VERSION }) {
    return crypto.createHash('sha256')
        .update([contentHash, segmentId, modelId, PROMPT_HASH_V5, EXTRACTION_SCHEMA_VERSION, docLane, routerVersion].join('|'))
        .digest('hex');
}

function summarizeExtractionMetadata(extraction, text) {
    if (!extraction) return null;
    return {
        method: extraction.method || null,
        pages: Number.isFinite(extraction.pages) ? extraction.pages : 0,
        chars: String(text || '').length,
        truncated: extraction.truncated === true,
        error: extraction.error || null,
        fallbackError: extraction.fallbackError || null,
        ...(extraction.ocrEngine ? { ocrEngine: extraction.ocrEngine } : {}),
        ...(Array.isArray(extraction.skippedPageRanges) && extraction.skippedPageRanges.length > 0
            ? { skippedPageRanges: extraction.skippedPageRanges }
            : {}),
    };
}

function countSkippedPages(skippedPageRanges = []) {
    if (!Array.isArray(skippedPageRanges)) return 0;
    return skippedPageRanges.reduce((sum, r) => {
        const from = Number(r?.from);
        const to = Number(r?.to);
        return Number.isFinite(from) && Number.isFinite(to) && to >= from ? sum + (to - from + 1) : sum;
    }, 0);
}

function summarizeExtraction(extraction, meta = {}) {
    const parts = [
        `method=${extraction?.method || 'none'}`,
        `pages=${extraction?.pages ?? 0}`,
        `chars=${(extraction?.text || '').length}`,
        `truncated=${Boolean(extraction?.truncated)}`,
        `error=${extraction?.error || 'null'}`,
        `fallbackError=${extraction?.fallbackError || 'null'}`,
    ];
    if (meta.docId) parts.push(`docId=${String(meta.docId).slice(0, 12)}`);
    if (meta.docLane) parts.push(`lane=${meta.docLane}`);
    if (meta.docClass) parts.push(`class=${meta.docClass}`);
    if (meta.ocrEngine) parts.push(`ocrEngine=${meta.ocrEngine}`);
    const skippedCount = countSkippedPages(meta.skippedPageRanges || extraction?.skippedPageRanges);
    if (skippedCount > 0) parts.push(`skippedPages=${skippedCount}`);
    if (Number.isFinite(meta.tableRows) && meta.tableRows > 0) parts.push(`tableRows=${meta.tableRows}`);
    if (Number.isFinite(meta.simHashOverlaps) && meta.simHashOverlaps > 0) parts.push(`simHashOverlaps=${meta.simHashOverlaps}`);
    return parts.join(' ');
}

function buildBatchDiagnostics(analyses = []) {
    const items = Array.isArray(analyses) ? analyses.filter(Boolean) : [];
    const laneCounts = {};
    const classCounts = {};
    let adminFastPathDocs = 0;
    let intraRunDuplicates = 0;
    let totalSkippedPages = 0;

    const groups = {
        ocr_truncated: [],
        empty_page_numbers: [],
        zero_chunks: [],
        low_grounding: [],
        simhash_overlaps: [],
        chunk_failures: [],
        closure_mismatch: [],
    };
    const pushSample = (key, docId) => {
        if (!groups[key]) return;
        groups[key].push(docId || 'unknown');
    };

    for (const item of items) {
        const lane = item.docLane || 'unknown';
        const docClass = item.docClass || 'unknown';
        laneCounts[lane] = (laneCounts[lane] || 0) + 1;
        classCounts[docClass] = (classCounts[docClass] || 0) + 1;
        if (item.adminFastPath) adminFastPathDocs += 1;
        if (item.fromCache) intraRunDuplicates += 1;

        const docId = item.docId || null;
        if (item.truncated === true || item.extraction?.truncated === true) {
            pushSample('ocr_truncated', docId);
            totalSkippedPages += countSkippedPages(item.skippedPageRanges || item.extraction?.skippedPageRanges);
        }
        const chunks = Array.isArray(item.retrievalChunks) ? item.retrievalChunks : [];
        if (!item.skippedNoise && !item.error) {
            if (chunks.length === 0) {
                pushSample('zero_chunks', docId);
            } else if (chunks.some((c) => !Array.isArray(c?.metadata?.pageNumbers) || c.metadata.pageNumbers.length === 0)) {
                pushSample('empty_page_numbers', docId);
            }
        }
        if (Array.isArray(item.pageOverlaps) && item.pageOverlaps.length > 0) {
            pushSample('simhash_overlaps', docId);
        }
        if ((item.analysisChunks?.failed || 0) > 0) {
            pushSample('chunk_failures', docId);
        }
        const ai = item.aiResult;
        if (ai && typeof ai === 'object') {
            if (Array.isArray(ai._extractionGaps) && ai._extractionGaps.some((g) => g?.code === 'total-parts-mismatch')) {
                pushSample('closure_mismatch', docId);
            }
            const claims = ['documentParties', 'amounts', 'propertyFlow', 'proceduralEvents']
                .flatMap((field) => (Array.isArray(ai[field]) ? ai[field] : []));
            if (claims.length >= 3) {
                const groundedCount = claims.filter((c) => c?.grounded === true).length;
                if (groundedCount / claims.length < 0.7) {
                    pushSample('low_grounding', docId);
                }
            }
        }
    }

    const anomalyGroups = {};
    for (const [key, docIds] of Object.entries(groups)) {
        anomalyGroups[key] = {
            count: docIds.length,
            sampleDocIds: docIds.slice(0, 5),
            ...(key === 'ocr_truncated' ? { totalSkippedPages } : {}),
        };
    }

    return {
        totalDocs: items.length,
        adminFastPathDocs,
        intraRunDuplicates,
        laneCounts,
        classCounts,
        anomalyGroups,
    };
}

function describeExtractionFailure(extraction) {
    switch (extraction?.error) {
        case EXTRACTION_ERROR_CODES.FILE_NOT_FOUND:
            return 'file not found.';
        case EXTRACTION_ERROR_CODES.UNSUPPORTED_TYPE:
            return 'unsupported file type.';
        case EXTRACTION_ERROR_CODES.HTML_AS_PDF:
            return 'html-as-pdf masquerading document.';
        case EXTRACTION_ERROR_CODES.PDF_ENCRYPTED:
            return 'pdf-encrypted document cannot be opened.';
        case EXTRACTION_ERROR_CODES.PDF_CORRUPT:
            return 'pdf-corrupt structure cannot be parsed.';
        case EXTRACTION_ERROR_CODES.PDF_PARSE_FAILED:
            return 'the PDF could not be parsed (it may be corrupt or unreadable).';
        case EXTRACTION_ERROR_CODES.DOCX_PARSE_FAILED:
            return 'the DOCX could not be parsed.';
        case EXTRACTION_ERROR_CODES.DOC_PARSE_FAILED:
            return 'the DOC could not be parsed.';
        case EXTRACTION_ERROR_CODES.TXT_READ_FAILED:
            return 'the text file could not be read.';
        case EXTRACTION_ERROR_CODES.OCR_TIMEOUT:
            return 'OCR timed out while reading the scanned document.';
        case EXTRACTION_ERROR_CODES.OCR_PARTIAL:
            return 'OCR extracted only part of the scanned document before being interrupted.';
        case EXTRACTION_ERROR_CODES.OCR_FAILED:
            return 'OCR failed while reading the scanned document.';
        case EXTRACTION_ERROR_CODES.PDF_TOO_LARGE:
            return 'the PDF exceeds the maximum file size for OCR.';
        case EXTRACTION_ERROR_CODES.PDF_PAGE_LIMIT_EXCEEDED:
            return 'the PDF exceeds the maximum page count for OCR.';
        default:
            return 'no readable text was found in the document.';
    }
}

function buildExtractionErrorMessage(extraction) {
    const fallbackFailure = extraction?.fallbackError
        ? ` OCR fallback also failed: ${describeExtractionFailure({ error: extraction.fallbackError })}`
        : '';
    return `Could not extract text from file: ${describeExtractionFailure(extraction)}${fallbackFailure}`;
}

function buildKnownPartiesText(caseInfo) {
    if (!Array.isArray(caseInfo?.participants) || caseInfo.participants.length === 0) {
        return 'Participant information was not available from the source page.';
    }
    return caseInfo.participants.map((p) => {
        let info = `- ${p.name} (${p.role || 'sudionik'})`;
        if (p.oib) info += ` [OIB: ${p.oib}]`;
        if (p.companyData) {
            const cd = p.companyData;
            info += `\n  - Official Name: ${cd.officialName}`;
            info += `\n  - Status: ${cd.status === 1 ? 'Active' : cd.status === 5 ? 'Deleted' : cd.status}`;
            if (cd.founders) info += `\n  - Founders: ${cd.founders}`;
            if (cd.directors) info += `\n  - Directors: ${cd.directors}`;
        }
        return info;
    }).join('\n');
}

function appendSegment1Parties(baseKnownParties, segment1Result) {
    const found = segment1Result?.value?.documentParties;
    if (!Array.isArray(found) || found.length === 0) return baseKnownParties;
    const extra = found.map((p) => `- ${p.name || 'Nepoznata stranka'} (OIB: ${p.oib}${p.role ? `, ${p.role}` : ''})`).join('\n');
    return `${baseKnownParties}\n\nDocument Segment-1 Parties:\n${extra}`;
}

function checkTotalVsPartsClosure(aiResult) {
    const amounts = Array.isArray(aiResult?.amounts) ? aiResult.amounts : [];
    const byCurrency = new Map();
    for (const item of amounts) {
        const cur = item?.currency || 'EUR';
        if (!byCurrency.has(cur)) byCurrency.set(cur, { totals: [], parts: [] });
        const bucket = byCurrency.get(cur);
        const val = Number.isFinite(item?.amount) ? item.amount : item?.amountEur;
        if (!Number.isFinite(val)) continue;
        if (item.amountRole === 'total') bucket.totals.push(val);
        else if (item.amountRole === 'line_item') bucket.parts.push(val);
    }

    const gaps = [];
    for (const [cur, bucket] of byCurrency.entries()) {
        if (bucket.totals.length === 0 || bucket.parts.length < 2) continue;
        const maxTotal = Math.max(...bucket.totals);
        const sumParts = bucket.parts.reduce((acc, v) => acc + v, 0);
        if (maxTotal > 0 && Math.abs(sumParts - maxTotal) / maxTotal > 0.05) {
            gaps.push({
                field: 'amounts',
                code: 'total-parts-mismatch',
                detail: `Zbroj stavki (${sumParts.toFixed(2)} ${cur}) odstupa >5% od ukupnog iznosa (${maxTotal.toFixed(2)} ${cur}).`,
            });
        }
    }
    return gaps;
}

function isTransientAnalysisFailure(error) {
    if (!error) return false;
    if (isCreditExhaustedError(error)) return false;
    const message = String(error?.message || error).toLowerCase();
    return /abort|timed out|timeout|429|rate limit|overloaded|too many requests|resource has been exhausted|err_stream_idle_timeout/i.test(message);
}

function repairGapFields(validated) {
    const fields = new Set();
    for (const g of validated.gaps || []) {
        const top = String(g.field || '').split('.')[0];
        if (REPAIRABLE_FIELDS.includes(top)) fields.add(top);
    }
    return [...fields];
}

function buildSourceDocumentRecord(item, { failedClassified = null } = {}) {
    const fileName = item?.text || item?.filePath || 'nepoznata datoteka';
    const docClass = item?.docClass || item?.preflight?.docClass || null;
    const reasonCode = item?.reasonCode || failedClassified?.code || item?.extraction?.error || null;
    const reason = item?.reason || failedClassified?.reason || null;
    return {
        docId: item?.docId || null,
        fileName,
        contentHash: item?.contentHash || null,
        sourceEntryIndex: item?.sourceEntryIndex ?? item?.entryIndex ?? null,
        sourceDocumentLinkId: item?.sourceDocumentLinkId ?? item?.documentLinkId ?? null,
        entryDisplayId: item?.entryDisplayId || deriveEntryDisplayId(item?.detailLink),
        entryDate: item?.entryDate || null,
        entryTitle: item?.entryTitle || null,
        pageCount: item?.pageCount ?? item?.extraction?.pages ?? null,
        docClass,
        docLane: item?.docLane || null,
        ocrEngine: item?.ocrEngine || item?.extraction?.ocrEngine || null,
        fromCache: Boolean(item?.fromCache),
        adminFastPath: Boolean(item?.adminFastPath),
        skippedPageRanges: Array.isArray(item?.skippedPageRanges)
            ? item.skippedPageRanges
            : (Array.isArray(item?.extraction?.skippedPageRanges) ? item.extraction.skippedPageRanges : []),
        reasonCode,
        reason,
    };
}

function buildAnalysisCoverage(individualAnalyses) {
    const items = Array.isArray(individualAnalyses) ? individualAnalyses : [];
    const total = items.length;
    const analyzed = items.filter((item) => Boolean(item?.aiResult));
    const skippedNoiseItems = items.filter((item) => item?.reasonCode === 'skipped-noise' || item?.skippedNoise === true);
    const skippedNoise = new Set(skippedNoiseItems);
    const failed = items.filter((item) => !item?.aiResult && !skippedNoise.has(item));
    const partial = analyzed.filter((item) => item?.truncated || item?.degraded);
    const completed = analyzed.length + skippedNoiseItems.length;
    const coverageRatio = total > 0 ? Number((completed / total).toFixed(2)) : 0;

    let groundedClaims = 0;
    let totalClaims = 0;
    for (const item of analyzed) {
        for (const key of ['amounts', 'propertyFlow']) {
            const entries = item?.aiResult?.[key];
            if (!Array.isArray(entries)) continue;
            for (const entry of entries) {
                totalClaims += 1;
                if (entry?.grounded === true) groundedClaims += 1;
            }
        }
    }

    return {
        analyzed: analyzed.length,
        skippedNoise: skippedNoiseItems.length,
        skippedNoiseFiles: skippedNoiseItems.map((item) => buildSourceDocumentRecord(item)),
        failed: failed.length,
        partial: partial.length,
        total,
        coverageRatio,
        complete: total > 0 && completed === total && partial.length === 0,
        groundedClaims,
        totalClaims,
        partialFiles: partial.map((item) => ({
            ...buildSourceDocumentRecord(item),
            extraction: item?.extraction || null,
            truncated: item?.truncated === true,
            degraded: item?.degraded === true,
            analysisChunks: item?.analysisChunks || null,
        })),
        gaps: partial.map((item) => {
            const name = item?.text || item?.filePath || 'nepoznata datoteka';
            if (item?.degraded) return `Djelomična analiza odlomaka: ${name}`;
            return `Djelomično izdvajanje teksta: ${name}`;
        }),
        failedFiles: failed.map((item) => {
            const classified = classifyFileFailureDetailed(item?.errorObj || item?.error);
            const reasonCode = item?.reasonCode || classified.code;
            const record = buildSourceDocumentRecord(item, { failedClassified: classified });
            return {
                ...record,
                code: reasonCode,
                reasonCode,
                reason: classified.reason,
                causalChain: classified.causalChain,
            };
        }),
    };
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mapWithConcurrency(items, concurrency, worker, options = {}) {
    const { delayMs = 0 } = options;
    const safeWorker = async (item) => {
        try {
            return await worker(item);
        } catch (err) {
            return { error: err.message || String(err), errorObj: err };
        }
    };
    const results = new Array(items.length);
    let nextIndex = 0;
    const boundedLoop = async () => {
        while (nextIndex < items.length) {
            const index = nextIndex;
            nextIndex += 1;
            if (delayMs > 0 && index > 0) await sleep(delayMs);
            results[index] = await safeWorker(items[index]);
        }
    };
    const poolSize = Math.max(1, Math.min(concurrency || 1, items.length));
    await Promise.all(Array.from({ length: poolSize }, () => boundedLoop()));
    return results;
}

// Page-1-bounded text used for lane classification so T0 preflight and the
// post-OCR analyzer pass identical inputs (never let text beyond page 1 flip
// a lane that T0 already decided).
function pageOneTextOf(text, pageRanges) {
    const source = String(text || '');
    if (Array.isArray(pageRanges) && pageRanges.length > 0) {
        const range = pageRanges.find((item) => item?.pageNumber === 1) || pageRanges[0];
        if (range && Number.isFinite(range.startIndex) && Number.isFinite(range.endIndex) && range.endIndex > range.startIndex) {
            return source.slice(range.startIndex, range.endIndex);
        }
    }
    return source.slice(0, 4000);
}

function maskTextRangesPreservingOffsets(text, ranges = []) {
    const source = String(text || '');
    const sorted = [...ranges].filter((range) => (
        Number.isFinite(range?.startIndex) && Number.isFinite(range?.endIndex) && range.endIndex > range.startIndex
    )).sort((a, b) => a.startIndex - b.startIndex);
    const parts = [];
    let cursor = 0;
    for (const range of sorted) {
        const start = Math.max(cursor, Math.min(source.length, range.startIndex));
        const end = Math.max(start, Math.min(source.length, range.endIndex));
        if (start > cursor) parts.push(source.slice(cursor, start));
        if (end > start) parts.push(source.slice(start, end).replace(/[^\n]/g, ' '));
        cursor = end;
    }
    if (cursor < source.length) parts.push(source.slice(cursor));
    return parts.join('');
}
function getExtractionTaskType(segment, tableHeaderContext = '') {
    return segment?.densityClass === 'table_dense' || Boolean(tableHeaderContext)
        ? 'ExtractTableChunk'
        : 'ExtractProseChunk';
}
async function analyzeClusterDocuments(input = {}) {
    const {
        files = [],
        caseInfo = {},
        progressCallback,
        usageTracker,
        onUsage,
        runId = null,
        sqliteStore = null,
        workerPool = null,
        taskRouter: providedRouter = null,
        creditLatch: providedLatch = null,
        signal = null,
    } = input;

    const total = Array.isArray(files) ? files.length : 0;
    const mockMode = isUsingMockLlm();
    if (sqliteStore?.upsertPromptRegistry) {
        try {
            sqliteStore.upsertPromptRegistry({
                promptHash: EXTRACTION_SIGNATURE_V5.promptHash,
                promptName: EXTRACTION_SIGNATURE_V5.promptName,
                schemaVersion: EXTRACTION_SIGNATURE_V5.version,
                systemPrompt: EXTRACTION_SIGNATURE_V5.systemPrompt,
            });
        } catch (err) {
            logger.warn(`[DocumentAnalyzer] Failed to upsert prompt registry: ${err.message}`);
        }
    }
    const analysisModelId = resolveRoleConfig('analysis').model || 'z-ai/glm-5.3-flash';
    const creditLatch = providedLatch || createCreditExhaustedLatch({ runId, sqliteStore });
    const taskRouter = providedRouter || (mockMode ? null : createTaskRouter({
        creditLatch,
        sqliteStore,
        runId,
    }));

    const analysisClient = mockMode ? createOpenRouterRoleClient('analysis') : null;
    const repairClient = mockMode ? createOpenRouterRoleClient('repair') : null;

    const batchCounters = { done: 0, failed: 0 };
    const completedByHash = new Map();
    const completedByDocId = new Map();
    const inFlightByHash = new Map();
    const pageSimHashIndex = [];
    const timingCounters = {
        preflightMs: 0,
        ocrMs: 0,
        stageAMs: 0,
        segmentCacheHits: 0,
        segmentCacheMisses: 0,
        ocrCacheHits: 0,
        ocrCacheMisses: 0,
    };
    let preflightManifest = null;
    let benchCandidatesInserted = 0;
    const activeFiles = new Map();

    const invokeModel = async ({ taskType, messages, budget, fileName, docHash, segmentId }) => {
        throwIfSignalAborted(signal);
        if (taskRouter && !mockMode) {
            return taskRouter.invokeTask(taskType, messages, {
                maxTokens: budget?.maxTokens,
                reasoning: budget?.reasoning,
                docHash,
                segmentId,
                promptHash: PROMPT_HASH_V5,
                tracker: usageTracker,
                onUsage,
                signal,
                retryOptions: {
                    onRetry: ({ attempt, delayMs }) => {
                        progressCallback?.({
                            step: 'analyze_retry',
                            message: `Retry ${attempt} for ${fileName}. Waiting ${Math.round(delayMs / 1000)}s...`,
                        });
                    },
                },
            });
        }
        const client = taskType === 'FieldRepair' || taskType === 'FullRepair' ? repairClient : analysisClient;
        return withGeminiRetry(
            () => withGeminiTimeout((reqSignal) => trackUsageInvoke(client, messages, {
                signal: reqSignal || signal,
                tracker: usageTracker,
                onUsage,
            })),
            {
                signal,
                onRetry: ({ attempt, delayMs }) => {
                    progressCallback?.({
                        step: 'analyze_retry',
                        message: `Retry ${attempt} for ${fileName}. Waiting ${Math.round(delayMs / 1000)}s...`,
                    });
                },
            },
        );
    };

    const invokeRepair = async (promptText, { file, docHash, segmentId, taskType = 'FieldRepair', maxTokens = 4096 }) => {
        const fileName = file?.text || path.basename(file?.filePath || 'document');
        progressCallback?.({
            step: 'analyze_repair',
            message: `Popravljam ekstrakciju za ${fileName}...`,
        });
        const response = await invokeModel({
            taskType,
            messages: [{ role: 'user', content: promptText }],
            budget: { maxTokens },
            fileName: `repair of ${fileName}`,
            docHash,
            segmentId,
        });
        return modelContentToText(response?.content);
    };

    const validateAndRepairSegment = async (response, segment, file, docHash, budget = null) => {
        let repaired = false;
        let validated = validateExtraction(extractJsonBlock(response?.content));
        const initialGaps = Array.isArray(validated.gaps) ? [...validated.gaps] : [];
        const rootUnparseable = !validated.value;
        const finishReason = response?.response_metadata?.finish_reason ?? null;
        const validEmptyStop = !rootUnparseable && finishReason === 'stop' && !hasUsableExtraction(validated.value);

        if (!validEmptyStop && (rootUnparseable || !hasUsableExtraction(validated.value))) {
            repaired = true;
            logger.agent.warn(outputCapWarning('analysis', {
                fileName: file?.text || path.basename(file?.filePath || ''),
                segmentId: segment?.id,
                runId,
                maxTokens: budget?.maxTokens ?? null,
                finishReason,
            }));
            try {
                const repairContent = await invokeRepair(
                    buildFullRepairPrompt({ sourceText: segment.text }),
                    { file, docHash, segmentId: `${segment.id}:full-repair`, taskType: 'FullRepair', maxTokens: 8192 },
                );
                const salvaged = validateExtraction(extractJsonBlock(repairContent));
                if (salvaged.value) validated = salvaged;
            } catch (repairErr) {
                if (isCreditExhaustedError(repairErr)) throw repairErr;
                logger.agent.warn(`[Analyzer] Full repair failed for ${file.text}: ${repairErr.message}`);
            }
            if (!validated.value || !hasUsableExtraction(validated.value)) {
                if (!rootUnparseable) {
                    throw new Error(`Extraction schema mismatch in ${file.text || file.filePath}; no usable content salvaged.`);
                }
                throw new Error(`AI returned non-JSON response: "${String(response?.content || '').slice(0, 100)}..."`);
            }
        } else if (!validated.valid) {
            repaired = true;
            for (const field of repairGapFields(validated)) {
                try {
                    const repairContent = await invokeRepair(
                        buildFieldRepairPrompt({ field, sourceText: segment.text }),
                        { file, docHash, segmentId: `${segment.id}:repair:${field}` },
                    );
                    const repair = parseFieldRepairResponse(repairContent, field);
                    if (repair.ok) {
                        const fallbackVal = field === 'decisionOutcome' ? null : [];
                        validated = validateExtraction({
                            ...validated.value,
                            [field]: repair.absent ? fallbackVal : repair.value,
                        });
                    } else {
                        logger.agent.warn(`[Analyzer] Field repair rejected for ${file.text} field ${field}: ${repair.reason}`);
                    }
                } catch (repairErr) {
                    if (isCreditExhaustedError(repairErr)) throw repairErr;
                    logger.agent.warn(`[Analyzer] Field repair failed for ${file.text} field ${field}: ${repairErr.message}`);
                }
            }
            if (!hasUsableExtraction(validated.value)) {
                const remaining = repairGapFields(validated);
                throw new Error(
                    `Extraction schema mismatch for field(s) ${(remaining.length > 0 ? remaining : ['document']).join(', ')} in ${file.text || file.filePath}; no usable content salvaged.`,
                );
            }
        }

        let assignmentCueGap = null;
        if (hasReceivableAssignmentCue(segment.text) && Array.isArray(validated.value?.propertyFlow) && validated.value.propertyFlow.length === 0) {
            repaired = true;
            try {
                const repairContent = await invokeRepair(
                    buildFieldRepairPrompt({ field: 'propertyFlow', sourceText: segment.text }),
                    { file, docHash, segmentId: `${segment.id}:repair:propertyFlow` },
                );
                const repair = parseFieldRepairResponse(repairContent, 'propertyFlow');
                if (repair.ok && !repair.absent && repair.value.length > 0) {
                    validated = validateExtraction({
                        ...validated.value,
                        propertyFlow: repair.value,
                    });
                } else {
                    assignmentCueGap = {
                        field: 'propertyFlow',
                        code: 'source-cue-empty',
                        detail: repair.ok
                            ? 'source states a receivable assignment but targeted property-flow repair returned no entry'
                            : `source states a receivable assignment but targeted property-flow repair was unusable: ${repair.reason}`,
                    };
                }
            } catch (repairErr) {
                if (isCreditExhaustedError(repairErr)) throw repairErr;
                assignmentCueGap = {
                    field: 'propertyFlow',
                    code: 'source-cue-empty',
                    detail: `source states a receivable assignment but targeted property-flow repair failed: ${repairErr.message}`,
                };
            }
        }

        if (response?.traceId && sqliteStore?.updateLlmTraceValidation) {
            try {
                let groundingStats = null;
                if (validated.value) {
                    applyGroundingToAnalysis(validated.value, segment.text);
                    const byKind = {};
                    let total = 0;
                    let grounded = 0;
                    for (const key of ['documentParties', 'amounts', 'propertyFlow', 'proceduralEvents']) {
                        const entries = Array.isArray(validated.value[key]) ? validated.value[key] : [];
                        const kindGrounded = entries.filter((e) => e?.grounded === true).length;
                        total += entries.length;
                        grounded += kindGrounded;
                        if (entries.length > 0) {
                            byKind[key] = { total: entries.length, grounded: kindGrounded };
                        }
                    }
                    groundingStats = { total, grounded, ungrounded: total - grounded, byKind };
                }
                const effectiveGaps = initialGaps.length > 0
                    ? initialGaps
                    : (Array.isArray(validated.gaps) ? validated.gaps : []);
                const validationErrors = effectiveGaps.length > 0
                    ? effectiveGaps
                    : (rootUnparseable ? [{ field: 'root', code: 'unparseable', detail: 'Initial segment output was not valid JSON' }] : null);
                if (validationErrors || groundingStats) {
                    sqliteStore.updateLlmTraceValidation(response.traceId, {
                        validationErrors,
                        groundingStats,
                    });
                }
            } catch {
                // Non-fatal trace telemetry update
            }
        }

        return {
            value: validated.value,
            gaps: validated.gaps,
            assignmentCueGap,
            repaired,
        };
    };

    const analyzeOneSegmentWithBisect = async ({ segment, segIndex, totalSegs, knownParties, file, docHash, docLane, tableHeaderContext = '' }) => {
        const checkpointKey = (sqliteStore?.getSegmentCheckpoint && docHash)
            ? buildCheckpointKey({ contentHash: docHash, segmentId: segment.id, modelId: analysisModelId, docLane, routerVersion: ROUTER_VERSION })
            : null;
        const cachedSegment = checkpointKey ? sqliteStore.getSegmentCheckpoint(checkpointKey) : null;
        if (cachedSegment?.parsed) {
            timingCounters.segmentCacheHits += 1;
            return {
                results: [{ segment, ...cachedSegment.parsed, fromCheckpoint: true }],
                fromCheckpoint: true,
                bisected: false,
                repaired: Boolean(cachedSegment.parsed.repaired),
            };
        }
        timingCounters.segmentCacheMisses += 1;

        creditLatch.assertNotTripped();
        const taskType = getExtractionTaskType(segment, tableHeaderContext);
        const isTableDense = taskType === 'ExtractTableChunk';
        const budget = resolveTokenBudget({
            taskType,
            modelId: analysisModelId,
            segmentLength: segment.text.length,
            isTableDense,
        });
        const messages = buildAnalysisMessages(knownParties, segment.text, {
            segmentIndex: segIndex,
            totalSegments: totalSegs,
            tableHeaderContext,
            docLane,
            fileName: file.text || path.basename(file.filePath || ''),
            tableBlockType: segment.tableBlockType || '',
            columnContext: tableHeaderContext,
            sectionHint: segment.sectionHint || '',
        });
        const startedAt = Date.now();
        const response = await invokeModel({
            taskType,
            messages,
            budget,
            fileName: file.text,
            docHash,
            segmentId: segment.id,
        });

        const telemetry = analyzeCompletionTelemetry(response, { budget });
        const parsedRoot = extractJsonBlock(response?.content);
        const looksTruncatedMidJson = !parsedRoot && hasUnclosedJsonStructure(response?.content);
        if ((telemetry.isTruncated || !parsedRoot) && (telemetry.hitLengthCap || looksTruncatedMidJson)) {
            const bisectedChildren = bisectSegmentOnNewline(segment);
            if (bisectedChildren) {
                const subResults = [];
                let anyRepaired = false;
                for (const child of bisectedChildren) {
                    const childOut = await analyzeOneSegmentWithBisect({
                        docLane,
                        segment: child,
                        segIndex,
                        totalSegs,
                        knownParties,
                        file,
                        docHash,
                        tableHeaderContext,
                    });
                    subResults.push(...childOut.results);
                    if (childOut.repaired) anyRepaired = true;
                }
                return { results: subResults, fromCheckpoint: false, bisected: true, repaired: anyRepaired };
            }
        }

        const segResult = await validateAndRepairSegment(response, segment, file, docHash, budget);
        const isUsableCheckpoint = hasUsableExtraction(segResult.value) && !segResult.assignmentCueGap;
        if (checkpointKey && sqliteStore?.putSegmentCheckpoint && isUsableCheckpoint) {
            try {
                sqliteStore.putSegmentCheckpoint({
                    checkpointKey,
                    contentHash: docHash,
                    segmentId: segment.id,
                    modelId: analysisModelId,
                    promptHash: PROMPT_HASH_V5,
                    docLane,
                    routerVersion: ROUTER_VERSION,
                    schemaVersion: EXTRACTION_SCHEMA_VERSION,
                    parsed: {
                        ...segResult,
                        gapCount: Array.isArray(segResult.gaps) ? segResult.gaps.length : 0,
                        repaired: Boolean(segResult.repaired),
                    },
                    inputTokens: response?.usage_metadata?.input_tokens ?? null,
                    outputTokens: response?.usage_metadata?.output_tokens ?? null,
                    reasoningTokens: response?.response_metadata?.usageDetails?.reasoning_tokens ?? null,
                    costUsd: response?.response_metadata?.usageDetails?.cost_usd ?? null,
                    latencyMs: Date.now() - startedAt,
                });
            } catch {
                // Non-fatal checkpoint save error.
            }
        }
        return { results: [{ segment, ...segResult }], fromCheckpoint: false, bisected: false, repaired: segResult.repaired };
    };

    // Run Stage T0 preflight upfront for real multi-PDF batches when pdfjs is not mocked
    const hasPdfFiles = files.some((f) => String(f?.filePath || '').toLowerCase().endsWith('.pdf'));
    const preflightByFile = new Map();
    if (hasPdfFiles && !isPdfJsMocked() && files.some((f) => f?.filePath && fs.existsSync(f.filePath) && String(f.filePath).toLowerCase().endsWith('.pdf'))) {
        const preflightStartedAt = Date.now();
        try {
            const pdfCandidates = files.filter((f) => f?.filePath && fs.existsSync(f.filePath) && String(f.filePath).toLowerCase().endsWith('.pdf'));
            const { manifest, documents } = await preflightClusterDocuments({
                files: pdfCandidates,
                sqliteStore,
                workerPool,
                runId,
                progressCallback,
                signal,
            });
            preflightManifest = manifest || null;
            for (const docManifest of documents || []) {
                preflightByFile.set(docManifest.filePath, docManifest);
            }
        } catch (preflightErr) {
            if (signal?.aborted) throw preflightErr;
            logger.agent.warn(`[Stage T0] Preflight failed; falling back to per-file extraction: ${preflightErr.message}`);
        } finally {
            timingCounters.preflightMs += Date.now() - preflightStartedAt;
        }
    }

    // Deterministically pre-seed pageSimHashIndex with digital_text pages in canonical filing order
    // before concurrent workers start, so earlier filings never depend on worker completion races.
    const preseedQueue = files
        .map((file) => {
            const preflightDoc = preflightByFile.get(file.filePath);
            if (!preflightDoc || preflightDoc.isDuplicate || preflightDoc.docClass !== 'digital_text') return null;
            const docId = computeStableDocId(file, preflightDoc.contentHash || null);
            const docLane = preflightDoc.docLane || classifyDocLane({
                entryTitle: file?.entryTitle || '',
                fileName: file?.text || file?.fileName || path.basename(file?.filePath || ''),
                page1Text: pageOneTextOf(preflightDoc?.text || '', preflightDoc?.pageRanges),
                pageCount: preflightDoc?.pageCount ?? file?.pageCount ?? null,
            });
            if (docLane === DOC_LANES.NOISE_ATTACHMENT) return null;
            return {
                file,
                preflightDoc,
                docId,
                docLane,
                meta: buildSimHashOrderMeta(file, docId, 0),
            };
        })
        .filter(Boolean)
        .sort((a, b) => compareSimHashOrder(a.meta, b.meta));
    for (const item of preseedQueue) {
        const preText = item.preflightDoc.text || '';
        const preRanges = Array.isArray(item.preflightDoc.pageRanges) && item.preflightDoc.pageRanges.length > 0
            ? item.preflightDoc.pageRanges
            : pageRangesFromMarkedText(preText);
        for (const range of preRanges) {
            const pageText = preText.slice(range.startIndex, range.endIndex);
            const hash = computePageSimHash(pageText);
            if (!hash) continue;
            const current = buildSimHashOrderMeta(item.file, item.docId, range.pageNumber);
            const overlap = findPageOverlap(hash, pageSimHashIndex, undefined, { current });
            if (!overlap) {
                registerPageSimHashEntry(pageSimHashIndex, {
                    hash,
                    docId: item.docId,
                    docLane: item.docLane,
                    entryDate: current.entryDate,
                    sourceEntryIndex: current.sourceEntryIndex,
                    pageNumber: range.pageNumber,
                    text: pageText,
                });
            }
        }
    }

    const emitFileEvent = (file, status, extra = {}) => {
        const classified = status === 'failed'
            ? classifyFileFailure(extra.errorObj || extra.error)
            : null;
        progressCallback?.({
            step: 'analyzing',
            kind: 'file',
            message: status === 'ok'
                ? `Analiziran dokument ${batchCounters.done + batchCounters.failed}/${total}: ${file.text || path.basename(file.filePath || '')}`
                : status === 'skipped'
                    ? `Preskočen šumni prilog ${batchCounters.done + batchCounters.failed}/${total}: ${file.text || path.basename(file.filePath || '')}`
                    : `Neuspješna analiza ${batchCounters.done + batchCounters.failed}/${total}: ${file.text || path.basename(file.filePath || '')}`,
            metadata: {
                kind: 'file',
                fileName: file.text || path.basename(file.filePath || ''),
                caseNumber: file?.caseNumber || null,
                entryTitle: file?.entryTitle || null,
                docId: extra.docId || null,
                status,
                done: batchCounters.done,
                failed: batchCounters.failed,
                total,
                ...(classified ? { reasonCode: classified.code, reason: classified.reason } : {}),
                ...extra,
            },
        });
        progressCallback?.(buildStageCounterEvent({
            stage: 'reasoning',
            done: batchCounters.done + batchCounters.failed,
            failed: batchCounters.failed,
            total,
            unit: 'dokument',
        }));
        progressCallback?.(buildStageCounterEvent({
            stage: 'extracting',
            done: batchCounters.done + batchCounters.failed,
            failed: batchCounters.failed,
            total,
            unit: 'dokument',
        }));
    };

    const emitHeartbeat = () => {
        const activeList = [...activeFiles.values()];
        const latestActive = activeList[activeList.length - 1] || null;
        const currentFileDisplay = activeList.length > 1 && latestActive?.fileName
            ? `${latestActive.fileName} (+${activeList.length - 1})`
            : (latestActive?.fileName || null);
        progressCallback?.({
            step: 'analyzing',
            kind: 'heartbeat',
            metadata: {
                kind: 'heartbeat',
                done: batchCounters.done,
                failed: batchCounters.failed,
                total,
                currentFile: currentFileDisplay,
                caseNumber: latestActive?.caseNumber || null,
                entryTitle: latestActive?.entryTitle || null,
                inFlightCount: activeFiles.size,
            },
        });
    };

    let ocrDocsDone = 0;
    const ocrDocsTotal = preflightManifest
        ? ((preflightManifest.scannedDocs || 0) + (preflightManifest.hybridDocs || 0)) || null
        : null;

    if (total > 0) {
        progressCallback?.(buildStageCounterEvent({
            stage: 'extracting',
            done: 0,
            failed: 0,
            total,
            unit: 'dokument',
        }));
    }

    const heartbeatTimer = total > 0 ? setInterval(emitHeartbeat, ANALYSIS_HEARTBEAT_MS) : null;

    const analyzeFile = async (file, { retried = false } = {}) => {
        throwIfSignalAborted(signal);
        const startedAt = Date.now();
        const fileDisplayName = file.text || path.basename(file.filePath || '');
        const preflightDoc = preflightByFile.get(file.filePath) || null;
        let contentHash = preflightDoc?.contentHash || null;
        let docId = computeStableDocId(file, contentHash);
        activeFiles.set(docId, {
            fileName: fileDisplayName,
            caseNumber: file?.caseNumber || null,
            entryTitle: file?.entryTitle || null,
            startedAt,
        });
        let retrievalChunks = null;
        let tableParse = null;
        let extraction = null;
        let text = '';
        let sourceText = '';
        let sourcePageRanges = [];
        let analysisChunks = null;
        let docClass = preflightDoc?.docClass || null;
        let docLane = preflightDoc?.docLane || classifyDocLane({
            entryTitle: file?.entryTitle || '',
            fileName: file?.text || file?.fileName || path.basename(file?.filePath || ''),
            page1Text: pageOneTextOf(preflightDoc?.text || '', preflightDoc?.pageRanges),
            pageCount: preflightDoc?.pageCount ?? file?.pageCount ?? null,
        });
        let ocrEngine = null;
        let fromCache = false;
        let adminFastPath = false;
        let skippedPageRanges = [];
        let pageCount = preflightDoc?.pageCount || file?.pageCount || null;
        let reasonCode = null;
        let ownedInFlightHash = null;
        let ownedInFlightPromise = null;
        let resolveInFlight = null;

        const registerInFlightHash = (hash) => {
            if (!hash || ownedInFlightHash || inFlightByHash.has(hash) || completedByHash.has(hash)) return;
            ownedInFlightHash = hash;
            ownedInFlightPromise = new Promise((resolve) => {
                resolveInFlight = resolve;
            });
            inFlightByHash.set(hash, ownedInFlightPromise);
        };

        try {
            if (docLane === DOC_LANES.NOISE_ATTACHMENT) {
                batchCounters.done += 1;
                reasonCode = 'skipped-noise';
                emitFileEvent(file, 'skipped', {
                    docId,
                    docLane,
                    pageCount,
                    reasonCode,
                    skippedNoise: true,
                    durationMs: Date.now() - startedAt,
                });
                return {
                    ...file,
                    docId,
                    contentHash,
                    docClass,
                    docLane,
                    pageCount,
                    reasonCode,
                    skippedNoise: true,
                    aiResult: null,
                    extraction: summarizeExtractionMetadata(extraction, text),
                };
            }
            // Check intra-run duplicate PDF identified by Stage T0
            if (preflightDoc?.isDuplicate && preflightDoc?.dedupedOfDocId) {
                let canonical = completedByDocId.get(preflightDoc.dedupedOfDocId)
                    || (contentHash ? completedByHash.get(contentHash) : null);
                if (!canonical && contentHash && inFlightByHash.has(contentHash)) {
                    try {
                        canonical = await inFlightByHash.get(contentHash);
                    } catch {
                        canonical = completedByDocId.get(preflightDoc.dedupedOfDocId)
                            || completedByHash.get(contentHash)
                            || null;
                    }
                }
                if (canonical) {
                    const cloned = cloneCanonicalForDuplicateDoc(canonical, docId);
                    batchCounters.done += 1;
                    fromCache = true;
                    emitFileEvent(file, 'ok', { docId, durationMs: Date.now() - startedAt, retried, fromCache: true });
                    return {
                        ...file,
                        docId,
                        contentHash,
                        docClass: canonical.docClass,
                        docLane: canonical.docLane || docLane,
                        ocrEngine: canonical.ocrEngine,
                        pageCount: canonical.pageCount,
                        fromCache: true,
                        adminFastPath: canonical.adminFastPath,
                        skippedPageRanges: canonical.skippedPageRanges || [],
                        aiResult: cloned.aiResult,
                        extraction: canonical.extraction,
                        truncated: canonical.truncated,
                        degraded: canonical.degraded,
                        analysisChunks: canonical.analysisChunks,
                        ...(cloned.retrievalChunks ? { retrievalChunks: cloned.retrievalChunks } : {}),
                    };
                }
            }
            if (!preflightDoc?.isDuplicate && contentHash) {
                registerInFlightHash(contentHash);
            }

            if (preflightDoc) {
                if (preflightDoc.docClass === 'empty_or_corrupt') {
                    reasonCode = preflightDoc.errorCode || EXTRACTION_ERROR_CODES.PDF_CORRUPT;
                    extraction = { error: reasonCode, pages: preflightDoc.pageCount || 0, method: null, text: '' };
                    throw Object.assign(new Error(buildExtractionErrorMessage(extraction)), { reasonCode });
                }
                if (preflightDoc.docClass === 'digital_text') {
                    text = preflightDoc.text || '';
                    extraction = {
                        text,
                        method: 'pdf-text',
                        pages: preflightDoc.pageCount,
                        pageRanges: preflightDoc.pageRanges || [],
                        pageSpans: preflightDoc.pageSpans || [],
                        truncated: false,
                        error: null,
                    };
                } else {
                    creditLatch.assertNotTripped();
                    const ocrStartedAt = Date.now();
                    const ocrRes = await transcribeDocumentViaStageT({
                        filePath: file.filePath,
                        preflightDoc,
                        progressCallback,
                        sqliteStore,
                        runId,
                        workerPool,
                        tracker: usageTracker,
                        onUsage,
                        signal,
                        creditLatch,
                        knownPageTexts: pageSimHashIndex,
                        docsDone: ocrDocsDone,
                        docsTotal: ocrDocsTotal,
                    });
                    ocrDocsDone += 1;
                    progressCallback?.(buildStageCounterEvent({
                        stage: 'ocr',
                        done: ocrDocsDone,
                        total: ocrDocsTotal && ocrDocsTotal >= ocrDocsDone ? ocrDocsTotal : ocrDocsDone,
                        unit: 'dokument',
                    }));
                    timingCounters.ocrMs += Date.now() - ocrStartedAt;
                    if (ocrRes.fromCache) timingCounters.ocrCacheHits += 1;
                    else timingCounters.ocrCacheMisses += 1;
                    text = ocrRes.text || '';
                    extraction = ocrRes;
                    ocrEngine = ocrRes.ocrEngine || null;
                    fromCache = Boolean(ocrRes.fromCache);
                    skippedPageRanges = Array.isArray(ocrRes.skippedPageRanges) ? ocrRes.skippedPageRanges : [];
                    if (!text.trim()) {
                        reasonCode = ocrRes.error || EXTRACTION_ERROR_CODES.OCR_FAILED;
                        throw Object.assign(new Error(buildExtractionErrorMessage(ocrRes)), { reasonCode });
                    }
                }
            } else {
                const isImageAttachment = /\.(jpe?g|png)$/i.test(String(file.filePath || ''));
                extraction = await extractTextFromFile(file.filePath);
                text = extraction.text;
                if (isImageAttachment && !extraction.error) {
                    progressCallback?.({
                        step: 'ocr',
                        message: `Pokrećem OCR za sliku ${path.basename(file.filePath)}.`,
                        metadata: {
                            stage: 'ocr',
                            done: ocrDocsDone,
                            total: ocrDocsTotal || Math.max(1, ocrDocsDone + 1),
                            unit: 'dokument',
                        },
                    });
                    const ocrStartedAt = Date.now();
                    const ocrResult = await transcribeImageViaStageT({
                        filePath: file.filePath,
                        progressCallback,
                        sqliteStore,
                        runId,
                        tracker: usageTracker,
                        onUsage,
                        signal,
                        taskRouter,
                        creditLatch,
                    });
                    timingCounters.ocrMs += Date.now() - ocrStartedAt;
                    if (ocrResult.fromCache) timingCounters.ocrCacheHits += 1;
                    else timingCounters.ocrCacheMisses += 1;
                    ocrDocsDone += 1;
                    progressCallback?.({
                        step: 'ocr',
                        message: `OCR završen za ${path.basename(file.filePath)}.`,
                        metadata: {
                            stage: 'ocr',
                            done: ocrDocsDone,
                            total: ocrDocsTotal && ocrDocsTotal >= ocrDocsDone ? ocrDocsTotal : ocrDocsDone,
                            unit: 'dokument',
                        },
                    });
                    if (ocrResult.text && ocrResult.text.trim().length > 0) {
                        text = ocrResult.text;
                        extraction = ocrResult;
                        docClass = 'scanned_image';
                        ocrEngine = ocrResult.ocrEngine || null;
                        fromCache = Boolean(ocrResult.fromCache);
                        pageCount = 1;
                    } else {
                        docClass = 'scanned_image';
                        pageCount = 1;
                        extraction = {
                            ...extraction,
                            ...ocrResult,
                            error: ocrResult.error || EXTRACTION_ERROR_CODES.OCR_FAILED,
                        };
                    }
                } else if ((!text || text.trim().length === 0) && String(file.filePath || '').toLowerCase().endsWith('.pdf')) {
                    logger.agent.log(extraction.error
                        ? `[Analyzer] Text extraction failed for ${path.basename(file.filePath)} (error=${extraction.error}); trying OCR fallback`
                        : `[Analyzer] No embedded text layer in ${path.basename(file.filePath)} (likely scanned); trying OCR fallback`);
                    progressCallback?.({
                        step: 'ocr',
                        message: `Pokrećem OCR za ${path.basename(file.filePath)}.`,
                        metadata: {
                            stage: 'ocr',
                            done: ocrDocsDone,
                            total: ocrDocsTotal || Math.max(1, ocrDocsDone + 1),
                            unit: 'dokument',
                        },
                    });
                    const ocrStartedAt = Date.now();
                    const ocrResult = await extractTextViaOCR(
                        file.filePath,
                        progressCallback,
                        { tracker: usageTracker, onUsage, sqliteStore, runId, signal, creditLatch },
                    );
                    timingCounters.ocrMs += Date.now() - ocrStartedAt;
                    if (ocrResult.fromCache) timingCounters.ocrCacheHits += 1;
                    else timingCounters.ocrCacheMisses += 1;
                    ocrDocsDone += 1;
                    progressCallback?.({
                        step: 'ocr',
                        message: `OCR završen za ${path.basename(file.filePath)}.`,
                        metadata: {
                            stage: 'ocr',
                            done: ocrDocsDone,
                            total: ocrDocsTotal && ocrDocsTotal >= ocrDocsDone ? ocrDocsTotal : ocrDocsDone,
                            unit: 'dokument',
                        },
                    });
                    if (ocrResult.text && ocrResult.text.trim().length > 0) {
                        text = ocrResult.text;
                        extraction = ocrResult;
                        docClass = docClass || 'scanned_full';
                        ocrEngine = ocrResult.ocrEngine || null;
                    } else {
                        const primaryError = extraction.error;
                        extraction = {
                            ...extraction,
                            ...ocrResult,
                            error: primaryError || ocrResult.error || EXTRACTION_ERROR_CODES.OCR_FAILED,
                            ...(primaryError && ocrResult.error ? { fallbackError: ocrResult.error } : {}),
                        };
                    }
                } else if (!docClass && extraction?.method === 'pdf-text') {
                    docClass = 'digital_text';
                }
                if (!text || text.trim().length === 0) {
                    reasonCode = extraction?.error || EXTRACTION_ERROR_CODES.EMPTY_DOCUMENT;
                    throw Object.assign(new Error(buildExtractionErrorMessage(extraction)), { reasonCode });
                }
            }

            sourceText = text;
            sourcePageRanges = Array.isArray(extraction?.pageRanges) && extraction.pageRanges.length > 0
                ? extraction.pageRanges
                : pageRangesFromMarkedText(sourceText);
            pageCount = pageCount || extraction?.pages || null;
            // Post-extraction lane re-check uses the same page-1-bounded text + pageCount
            // as Stage T0 preflight, so a document's lane never flips just because
            // text.slice(0, 4000) spilled onto page 2+.
            docLane = preflightDoc?.docLane || classifyDocLane({
                entryTitle: file?.entryTitle || '',
                fileName: file?.text || file?.fileName || path.basename(file?.filePath || ''),
                page1Text: pageOneTextOf(sourceText, sourcePageRanges),
                pageCount: pageCount ?? null,
            });
            const pageOverlaps = [];
            const duplicatePageRanges = [];
            const pageHashes = [];
            for (const range of sourcePageRanges) {
                const pageText = sourceText.slice(range.startIndex, range.endIndex);
                const hash = computePageSimHash(pageText);
                if (!hash) continue;
                pageHashes.push({ pageNumber: range.pageNumber, hash });
                const current = buildSimHashOrderMeta(file, docId, range.pageNumber);
                const overlap = findPageOverlap(hash, pageSimHashIndex, undefined, { current });
                if (overlap) {
                    pageOverlaps.push({ ...overlap, pageNumber: range.pageNumber, matchedPageNumber: overlap.pageNumber });
                    if (docLane === DOC_LANES.CREDITOR_SCHEDULE && overlap.docLane === DOC_LANES.CREDITOR_SCHEDULE) {
                        duplicatePageRanges.push(range);
                    }
                } else {
                    registerPageSimHashEntry(pageSimHashIndex, {
                        hash,
                        docId,
                        docLane,
                        entryDate: current.entryDate,
                        sourceEntryIndex: current.sourceEntryIndex,
                        pageNumber: range.pageNumber,
                        text: pageText,
                    });
                }
            }
            if (docLane === DOC_LANES.COURT_RULING) {
                const splitText = splitCroatianRuling(text).text;
                const remappedPageRanges = remapPageRangesForSplit(sourceText, sourcePageRanges, splitText);
                text = splitText;
                sourceText = splitText;
                sourcePageRanges = remappedPageRanges;
                extraction = { ...extraction, text, pageRanges: remappedPageRanges };
            }
            if (docLane === DOC_LANES.CREDITOR_SCHEDULE
                && Array.isArray(extraction?.pageSpans)
                && extraction.pageSpans.length > 0) {
                tableParse = parsePdfTableBlocks({
                    text,
                    pageRanges: extraction.pageRanges || [],
                    pageSpans: extraction.pageSpans,
                });
            if (tableParse) {
                text = tableParse.normalizedText;
                extraction = { ...extraction, text, pageRanges: tableParse.pageRanges };
            }
            }
            // Stage T OCR output renders scanned tables as Markdown pipe tables.
            // For scanned_full / hybrid_mixed docs that the digital (x,y) parser
            // could not run on (no pageSpans), parse pipe tables deterministically
            // at $0 so composite scanned PDFs (kerum.pdf, Završni račun.pdf) route
            // each table with its tableKind instead of sending raw pipes to the LLM.
            if (!tableParse
                && (docClass === 'scanned_full' || docClass === 'hybrid_mixed')
                && hasMarkdownPipeTables(text)) {
                const mdParse = parseMarkdownTableBlocks({
                    text,
                    pageRanges: sourcePageRanges,
                });
                if (mdParse.tableRows.length > 0 || mdParse.fallbackBlocks.length > 0) {
                    tableParse = mdParse;
                    text = tableParse.normalizedText;
                    extraction = { ...extraction, text, pageRanges: tableParse.pageRanges };
                    logger.agent.log(`[Extractor] ${path.basename(file.filePath)}: markdown pipe tables parsed deterministically (${mdParse.tableRows.length} rows, ${mdParse.fallbackBlocks.length} fallback blocks)`);
                }
            }
            logger.agent.log(`[Extractor] ${path.basename(file.filePath)}: ${summarizeExtraction(extraction, {
                docId,
                docLane,
                docClass,
                ocrEngine,
                skippedPageRanges,
                tableRows: tableParse?.tableRows?.length || 0,
                simHashOverlaps: pageOverlaps.length,
            })}`);

            if (!contentHash) {
                try {
                    contentHash = crypto.createHash('sha256').update(fs.readFileSync(file.filePath)).digest('hex');
                    docId = computeStableDocId(file, contentHash);
                } catch (hashErr) {
                    logger.agent.warn(`[Analyzer] Could not hash source bytes for ${file.text}: ${hashErr.message}`);
                }
            }

            // Dedupe identical non-PDF or unpreflighted files intra-run as well
            if (contentHash) {
                let canonical = completedByHash.get(contentHash);
                if (!canonical && inFlightByHash.has(contentHash) && inFlightByHash.get(contentHash) !== ownedInFlightPromise) {
                    try {
                        canonical = await inFlightByHash.get(contentHash);
                    } catch {
                        canonical = completedByHash.get(contentHash) || null;
                    }
                }
                if (canonical) {
                    const cloned = cloneCanonicalForDuplicateDoc(canonical, docId);
                    batchCounters.done += 1;
                    emitFileEvent(file, 'ok', { docId, durationMs: Date.now() - startedAt, retried, fromCache: true });
                    return {
                        ...file,
                        docId,
                        contentHash,
                        docClass,
                        docLane: docLane || canonical.docLane,
                        ocrEngine: canonical.ocrEngine,
                        pageCount,
                        fromCache: true,
                        adminFastPath: canonical.adminFastPath,
                        skippedPageRanges: canonical.skippedPageRanges || [],
                        aiResult: cloned.aiResult,
                        extraction: summarizeExtractionMetadata(extraction, text),
                        truncated: canonical.truncated,
                        degraded: canonical.degraded,
                        analysisChunks: canonical.analysisChunks,
                        ...(cloned.retrievalChunks ? { retrievalChunks: cloned.retrievalChunks } : {}),
                    };
                }
                registerInFlightHash(contentHash);
            }

            const retrievalPageRanges = tableParse?.pageRanges || sourcePageRanges;
            retrievalChunks = buildRetrievalChunks(text, {
                docId,
                tableSections: tableParse?.retrievalSections || [],
            }).map((chunk) => ({
                ...chunk,
                metadata: {
                    ...chunk.metadata,
                    pageNumbers: pageNumbersForRange(retrievalPageRanges, chunk.metadata.startIndex, chunk.metadata.endIndex),
                },
            }));

            // Stage T0.5 admin notice fast-path ($0 deterministic extraction)
            const fastPathEligible = canUseAdminFastPath({
                text,
                docRole: file.role || file.entryRole || file.entryType || null,
                docClass: docClass || 'digital_text',
                file,
            });
            if (fastPathEligible) {
                const fastAiResult = extractAdminNoticeFastPath({ text, file, caseInfo });
                fastAiResult.parties = caseInfo.participants || [];
                resolveFactRetrievalChunkIds(fastAiResult, retrievalChunks, text);
                applyGroundingToAnalysis(fastAiResult, text);
                adminFastPath = true;
                analysisChunks = { total: 1, completed: 1, failed: 0 };
                batchCounters.done += 1;
                emitFileEvent(file, 'ok', { docId, durationMs: Date.now() - startedAt, retried, adminFastPath: true });
                const record = {
                    ...file,
                    docId,
                    contentHash,
                    docClass,
                    docLane,
                    ocrEngine,
                    pageCount,
                    fromCache,
                    adminFastPath: true,
                    skippedPageRanges,
                    pageOverlaps,
                    aiResult: fastAiResult,
                    extraction: summarizeExtractionMetadata(extraction, text),
                    truncated: extraction?.truncated === true,
                    degraded: extraction?.truncated === true,
                    analysisChunks,
                    ...(retrievalChunks ? { retrievalChunks } : {}),
                };
                if (contentHash) completedByHash.set(contentHash, record);
                completedByDocId.set(docId, record);
                resolveInFlight?.(record);
                return record;
            }

            const baseKnownParties = buildKnownPartiesText(caseInfo);
            const effectiveDuplicatePageRanges = (
                docLane === DOC_LANES.CREDITOR_SCHEDULE
                && sourcePageRanges.length > 1
                && duplicatePageRanges.length < sourcePageRanges.length
            ) ? duplicatePageRanges : [];
            // analysisRanges (tableParse.structuredRanges + duplicate page ranges) are offsets
            // into sourceText — the exact text parsePdfTableBlocks received. Mask that
            // coordinate space (not the rewritten tableParse.normalizedText) so parsed table
            // blocks are neither re-sent to the Stage A LLM nor offset-corrupted.
            const analysisRanges = [...(tableParse?.structuredRanges || []), ...effectiveDuplicatePageRanges];
            const analysisText = analysisRanges.length > 0
                ? maskTextRangesPreservingOffsets(sourceText, analysisRanges)
                : text;
            const analysisInput = buildAdaptiveSegments(analysisText, {
                docId,
                pageRanges: sourcePageRanges,
                pageCount: pageCount || 1,
                isTableDense: preflightDoc?.tableDense ?? null,
            });
            const analysisSegments = analysisInput.segments
                .filter((segment) => segment.text.trim())
                .map((segment) => {
                    const contexts = (tableParse?.fallbackBlocks || [])
                        .filter((block) => segment.pageNumbers.some((pageNumber) => block.pages.includes(pageNumber)))
                        .map((block) => block.headerContext)
                        .filter(Boolean);
                    return { ...segment, tableHeaderContext: [...new Set(contexts)].join('\n') };
                });
            const chunkResults = [];
            const chunkFailures = [];
            let anyBisected = false;
            let anyRepaired = false;
            let segmentsFromCheckpoint = 0;
            analysisChunks = { total: analysisSegments.length, completed: 0, failed: 0 };

            if (analysisInput.usedChunking && analysisSegments.length > 1) {
                progressCallback?.({
                    step: 'chunking',
                    message: `Čitam svih ${analysisSegments.length} odlomaka dokumenta ${file.text}.`,
                });
            }

            // Evaluate Segment 1 first to enrich knownParties with Page-1 party roster for segments 2..N
            let effectiveKnownParties = baseKnownParties;
            for (const [segmentIndex, segment] of analysisSegments.entries()) {
                throwIfSignalAborted(signal);
                const pageLabel = segment.pageNumbers.length > 0
                    ? `, stranice ${segment.pageNumbers[0]}-${segment.pageNumbers.at(-1)}`
                    : '';
                progressCallback?.({
                    step: 'analyzing',
                    kind: 'chunk',
                    message: `Analiziram odlomak ${segmentIndex + 1}/${analysisSegments.length}${pageLabel} dokumenta ${file.text}.`,
                });
                try {
                    const segOut = await analyzeOneSegmentWithBisect({
                        segment,
                        segIndex: segmentIndex,
                        totalSegs: analysisInput.segments.length,
                        knownParties: effectiveKnownParties,
                        file,
                        docHash: contentHash,
                        docLane,
                        tableHeaderContext: segment.tableHeaderContext,
                    });
                    chunkResults.push(...segOut.results);
                    analysisChunks.completed += 1;
                    if (segOut.fromCheckpoint) segmentsFromCheckpoint += 1;
                    if (segOut.bisected) anyBisected = true;
                    if (segOut.repaired) anyRepaired = true;
                    if (segmentIndex === 0 && analysisSegments.length > 1 && segOut.results[0]) {
                        effectiveKnownParties = appendSegment1Parties(baseKnownParties, segOut.results[0]);
                    }
                } catch (segmentError) {
                    if (isCreditExhaustedError(segmentError)) {
                        creditLatch.guard(segmentError);
                        chunkFailures.push({ segment, error: segmentError });
                        break;
                    }
                    chunkFailures.push({ segment, error: segmentError });
                    logger.agent.warn(`[Analyzer] Chunk ${segment.id} failed for ${file.text}: ${segmentError.message}`);
                }
            }

            analysisChunks.failed = chunkFailures.length;
            analysisChunks.failedChunkIds = chunkFailures.map(({ segment }) => segment.id);
            const isEmptyNoChunks = analysisSegments.length === 0
                && chunkFailures.length === 0
                && !tableParse?.tableRows?.length;
            if (isEmptyNoChunks) {
                fromCache = effectiveDuplicatePageRanges.length > 0;
            } else if (chunkResults.length === 0 && !tableParse?.tableRows?.length) {
                const failureDetails = chunkFailures
                    .map(({ segment, error }) => `Chunk ${segment.id}: ${error?.message || String(error)}`)
                    .join('; ');
                const primaryErr = chunkFailures[0]?.error;
                if (isCreditExhaustedError(primaryErr)) {
                    reasonCode = EXTRACTION_ERROR_CODES.PROVIDER_CREDITS_EXHAUSTED;
                }
                throw Object.assign(
                    new Error(`All ${analysisSegments.length} analysis chunks failed for ${file.text}. ${failureDetails}`, { cause: primaryErr }),
                    reasonCode ? { reasonCode } : {},
                );
            }

            if (analysisSegments.length > 0 && segmentsFromCheckpoint === analysisSegments.length) {
                fromCache = true;
            }

            const merged = isEmptyNoChunks
                ? {
                    caseNumber: null,
                    decisionDate: null,
                    summary: null,
                    decisionOutcome: null,
                    documentParties: [],
                    amounts: [],
                    propertyFlow: [],
                    proceduralEvents: [],
                    citedFilingReferences: [],
                    gaps: [],
                    assignmentCueGaps: [],
                }
                : mergeAnalysisChunkResults(chunkResults, analysisText);
            const deterministic = tableParse ? validateExtraction({
                tableRows: tableParse.tableRows,
                propertyFlow: tableParse.propertyFlow || [],
                proceduralEvents: tableParse.proceduralEvents || [],
            }) : { value: { documentParties: [], amounts: [], propertyFlow: [], proceduralEvents: [] }, gaps: [] };
            const { gaps, assignmentCueGaps, ...mergedValues } = merged;
            const chunkFailureGaps = chunkFailures.map(({ segment, error }) => ({
                field: 'document',
                code: 'analysis_chunk_failed',
                detail: `Chunk ${segment.id} failed: ${error.message}`,
            }));
            const deterministicGaps = deterministic.gaps || [];

            const aiResult = {
                ...mergedValues,
                documentParties: [...(mergedValues.documentParties || []), ...(deterministic.value.documentParties || [])],
                amounts: [...(mergedValues.amounts || []), ...(deterministic.value.amounts || [])],
                propertyFlow: [...(mergedValues.propertyFlow || []), ...(deterministic.value.propertyFlow || [])],
                proceduralEvents: [...(mergedValues.proceduralEvents || []), ...(deterministic.value.proceduralEvents || [])],
                parties: caseInfo.participants || [],
            };
            resolveFactRetrievalChunkIds(aiResult, retrievalChunks, text, tableParse ? [] : analysisSegments);
            try {
                applyGroundingToAnalysis(aiResult, text);
            } catch (groundingErr) {
                logger.warn('documentAnalyzer.grounding', 'Grounding check failed', {
                    runId,
                    filePath: file.filePath,
                    error: groundingErr?.message || String(groundingErr),
                });
            }

            const closureGaps = checkTotalVsPartsClosure(aiResult);
            const allGaps = [...gaps, ...assignmentCueGaps, ...chunkFailureGaps, ...closureGaps, ...deterministicGaps];
            if (allGaps.length > 0) {
                aiResult._extractionGaps = allGaps;
            }

            // Harvest bounded anomalies into bench_candidates ($0 telemetry for future bench eval)
            if (sqliteStore?.insertBenchCandidate && benchCandidatesInserted < MAX_BENCH_CANDIDATES_PER_RUN) {
                const triggerReasons = [];
                if (anyBisected) triggerReasons.push('bisected');
                if (anyRepaired) triggerReasons.push('repaired');
                if (closureGaps.length > 0) triggerReasons.push('total-parts-mismatch');
                if (chunkFailures.length > 0) triggerReasons.push('partial-chunk-failure');
                const ungrounded = [...(aiResult.amounts || []), ...(aiResult.propertyFlow || [])]
                    .filter((entry) => entry && entry.grounded === false).length;
                if (ungrounded > 0) triggerReasons.push(`ungrounded:${ungrounded}`);

                if (triggerReasons.length > 0) {
                    try {
                        sqliteStore.insertBenchCandidate({
                            runId,
                            contentHash,
                            docName: file.text || path.basename(file.filePath || 'document'),
                            frozenTranscript: text,
                            knownParties: caseInfo.participants || [],
                            prodAiResult: aiResult,
                            triggerReasons,
                        });
                        benchCandidatesInserted += 1;
                    } catch {
                        // Never abort extraction for bench_candidates logging.
                    }
                }
            }

            logger.agent.log(`Analyzed file ${file.filePath}, AI result:`, aiResult);
            batchCounters.done += 1;
            emitFileEvent(file, 'ok', { docId, durationMs: Date.now() - startedAt, retried, fromCache });

            // OCR page-cap truncation is a degraded (partial) result even when every
            // analysis chunk succeeded: middle pages were never read.
            const degraded = chunkFailures.length > 0 || closureGaps.length > 0 || extraction?.truncated === true;
            const baseReasonCode = extraction?.truncated
                ? (extraction.reasonCode || EXTRACTION_ERROR_CODES.OCR_PAGE_CAP)
                : null;
            const finalReasonCode = degraded && baseReasonCode === null
                ? (chunkFailures.length > 0 ? 'chunk-failures' : 'closure-mismatch')
                : baseReasonCode;
            const record = {
                ...file,
                docId,
                contentHash,
                docClass,
                docLane,
                ocrEngine,
                pageCount,
                fromCache,
                adminFastPath,
                skippedPageRanges,
                pageOverlaps,
                _pageHashes: pageHashes,
                reasonCode: finalReasonCode,
                aiResult,
                extraction: summarizeExtractionMetadata(extraction, text),
                truncated: extraction?.truncated === true,
                degraded,
                analysisChunks,
                ...(retrievalChunks ? { retrievalChunks } : {}),
            };
            if (contentHash) completedByHash.set(contentHash, record);
            completedByDocId.set(docId, record);
            resolveInFlight?.(record);
            return record;
        } catch (err) {
            if (signal?.aborted) throwIfSignalAborted(signal);
            const finalCode = reasonCode || err?.reasonCode || (isCreditExhaustedError(err) ? EXTRACTION_ERROR_CODES.PROVIDER_CREDITS_EXHAUSTED : null);
            if (isCreditExhaustedError(err)) creditLatch.guard(err);
            logger.agent.error(`Error analyzing file ${file.filePath}:`, err.message);
            batchCounters.failed += 1;
            emitFileEvent(file, 'failed', {
                docId,
                durationMs: Date.now() - startedAt,
                retried,
                error: err.message,
                errorObj: err,
                ...(finalCode ? { reasonCode: finalCode } : {}),
            });
            return {
                ...file,
                docId,
                docClass,
                docLane,
                ocrEngine,
                pageCount,
                fromCache,
                adminFastPath,
                skippedPageRanges,
                reasonCode: finalCode,
                aiResult: null,
                error: err.message,
                errorObj: err,
                ...(contentHash ? { contentHash } : {}),
                extraction: summarizeExtractionMetadata(extraction, text),
                truncated: extraction?.truncated === true,
                ...(analysisChunks ? { analysisChunks } : {}),
                ...(retrievalChunks ? { retrievalChunks } : {}),
            };
        } finally {
            activeFiles.delete(docId);
            if (ownedInFlightHash) {
                if (inFlightByHash.get(ownedInFlightHash) === ownedInFlightPromise) {
                    inFlightByHash.delete(ownedInFlightHash);
                }
                resolveInFlight?.(null);
            }
        }
    };

    try {
        const firstPassResults = await mapWithConcurrency(
            files,
            ANALYSIS_FILE_CONCURRENCY,
            analyzeFile,
            { delayMs: ANALYSIS_FILE_DELAY_MS },
        );

        const retryableIndexes = creditLatch.isTripped()
            ? []
            : firstPassResults
                .map((result, index) => ({ result, index }))
                .filter(({ result }) => !result.aiResult && isTransientAnalysisFailure(result.errorObj || result.error))
                .map(({ index }) => index);

        const individualAnalyses = [...firstPassResults];
        if (retryableIndexes.length > 0) {
            logger.agent.log(`[Analyzer] ${retryableIndexes.length} file(s) failed with transient errors; retrying sequentially...`);
            const retryFiles = retryableIndexes.map((index) => files[index]);
            const retryResults = await mapWithConcurrency(
                retryFiles,
                1,
                (file) => analyzeFile(file, { retried: true }),
                { delayMs: ANALYSIS_FILE_DELAY_MS },
            );
            retryResults.forEach((result, position) => {
                individualAnalyses[retryableIndexes[position]] = result;
            });
        }

        // Reconcile final pageOverlaps in canonical filing order so even concurrent scanned/non-PDF
        // files produce 100% deterministic SimHash overlap attribution regardless of worker finish order.
        const finalSimHashIndex = [];
        const sortedForSimHash = [...individualAnalyses]
            .filter((item) => item && !item.skippedNoise && Array.isArray(item._pageHashes) && item._pageHashes.length > 0)
            .sort((a, b) => compareSimHashOrder(
                buildSimHashOrderMeta(a, a.docId, 0),
                buildSimHashOrderMeta(b, b.docId, 0),
            ));
        for (const item of sortedForSimHash) {
            const deterministicOverlaps = [];
            for (const { pageNumber, hash } of item._pageHashes) {
                const current = buildSimHashOrderMeta(item, item.docId, pageNumber);
                const overlap = findPageOverlap(hash, finalSimHashIndex, undefined, { current });
                if (overlap) {
                    deterministicOverlaps.push({ ...overlap, pageNumber, matchedPageNumber: overlap.pageNumber });
                } else {
                    finalSimHashIndex.push({
                        hash,
                        docId: item.docId,
                        docLane: item.docLane,
                        entryDate: current.entryDate,
                        sourceEntryIndex: current.sourceEntryIndex,
                        pageNumber,
                    });
                }
            }
            item.pageOverlaps = deterministicOverlaps;
        }

        const sanitizedAnalyses = individualAnalyses.map(({ errorObj, _pageHashes, ...rest }) => rest);
        const diagnostics = buildBatchDiagnostics(sanitizedAnalyses);
        logger.info('analyzer.diagnostics', 'Batch extraction diagnostics summary', diagnostics);
        return {
            individualAnalyses: sanitizedAnalyses,
            sourceDocuments: sanitizedAnalyses.map((item) => buildSourceDocumentRecord(item)),
            coverage: buildAnalysisCoverage(individualAnalyses),
            partialReason: creditLatch.isTripped() ? 'provider-credits-exhausted' : null,
            preflightManifest,
            stageTimings: { ...timingCounters },
            diagnostics,
        };
    } finally {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
    }
}

module.exports = {
    analyzeClusterDocuments,
    computeStableDocId,
    checkTotalVsPartsClosure,
    buildCheckpointKey,
    summarizeExtractionMetadata,
    buildSourceDocumentRecord,
    buildAnalysisCoverage,
    isTransientAnalysisFailure,
    getExtractionTaskType,
    cloneCanonicalForDuplicateDoc,
    summarizeExtraction,
    buildBatchDiagnostics,
};
