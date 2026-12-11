const { deriveEntryDisplayId } = require('../../utils/entryDisplayId');
const { collectFlows } = require('./flow');
const { buildCitationGraph } = require('./citationGraph');
const { reconcileFlows } = require('./reconciliation');
const { countGroundedClaims } = require('./grounding');
const { classifyFileFailureDetailed } = require('../../../http/friendlyAnalysisError');
const { buildFactLedger, dedupeLedgerRows } = require('./factLedger');
const { normalizePaymentRank } = require('./paymentRank');
const { buildCreditorDigest } = require('./creditorDigest');
const {
    buildCanonicalParties,
    tokenSortSimilarity,
    trigramSimilarity,
    GENERIC_SINGLE_TOKEN_STOPWORDS,
} = require('./partyRegistry');

const { parseProceduralMetadataEntry } = require('../../utils/proceduralMetadata');
const { collectProceduralEvents, reconcileProceduralEvents } = require('./proceduralFlow');
const { buildSupersessionGraph } = require('./supersessionGraph');
const logger = require('../../../services/logger');

function normalizeAcquisition(entry) {
    const acquisition = entry?.acquisition || entry?.caseInfo?.acquisition || {};

    return {
        mode: acquisition.mode || 'unknown',
        currentPage: acquisition.currentPage ?? null,
        sourceCaseNumber: acquisition.sourceCaseNumber || entry?.caseNumber || entry?.caseInfo?.caseNumber || null,
        pass: acquisition.pass ?? null,
        strategy: acquisition.strategy || null,
        reason: acquisition.reason || null
    };
}

// Structural entry-date fallback for LLM-extracted dates. The analysis agent
// asks Gemini for `decisionDate` / per-amount `date` from free text, which is
// often null on procedural filings — while the originating court entry's
// publish date (caseInfo.date/datePublished, never LLM-guessed) is already
// captured per-entry by mapEntry.
//
// Resolution order: explicit provenance first (sourceDocumentLinkId /
// sourceEntryIndex threaded through download → filesForAnalysis →
// individualAnalyses by the pipeline — no guessing), then the legacy fuzzy
// join on the pipeline's original keys (downloadedFiles/filesForAnalysis
// carry the originating document link's `url` + `text`).
function normalizeFileKey(value) {
    if (value === null || value === undefined) return null;
    const base = String(value).split(/[\\/]/).pop().trim().toLowerCase();
    return base || null;
}

function buildEntryDateLookup(pkg) {
    const urlToDate = new Map();
    const nameToDate = new Map();
    for (const entry of Array.isArray(pkg?.entries) ? pkg.entries : []) {
        const date = entry?.date || null;
        if (!date) continue;
        for (const link of Array.isArray(entry?.documentLinks) ? entry.documentLinks : []) {
            if (link?.url && !urlToDate.has(link.url)) {
                urlToDate.set(link.url, date);
            }
            const key = normalizeFileKey(link?.text);
            if (key && !nameToDate.has(key)) {
                nameToDate.set(key, date);
            }
        }
    }
    return { urlToDate, nameToDate };
}

function resolveEntryDate(item, lookup) {
    if (!item || !lookup) return null;
    if (item.url && lookup.urlToDate.has(item.url)) {
        return lookup.urlToDate.get(item.url);
    }
    // Exact filename match first (non-zip files keep link.text as item.text).
    for (const candidate of [item.text, item.fileName]) {
        const key = normalizeFileKey(candidate);
        if (key && lookup.nameToDate.has(key)) {
            return lookup.nameToDate.get(key);
        }
    }
    // Temp working copies are `<timestamp>_<sanitized-link-text><ext>`, so
    // the basename only ever suffix-matches — last-resort contains check.
    const baseKey = normalizeFileKey(item.filePath);
    if (baseKey) {
        if (lookup.nameToDate.has(baseKey)) {
            return lookup.nameToDate.get(baseKey);
        }
        for (const [name, date] of lookup.nameToDate) {
            if (baseKey.endsWith(name) || baseKey.includes(name)) {
                return date;
            }
        }
    }
    return null;
}

/**
 * Resolves explicit file→entry provenance threaded by the pipeline, without
 * any filename guessing. Returns `{ date, entryIndex, linkId }` with nulls
 * where the item carries no usable provenance.
 * @param {object} item - An individualAnalyses item.
 * @param {object} pkg - The cluster evidence package.
 * @returns {{date: string|null, entryIndex: number|null, linkId: string|null}}
 */
function resolveExplicitProvenance(item, pkg) {
    const none = { date: null, entryIndex: null, linkId: null };
    if (!item || !pkg) return none;
    const entries = Array.isArray(pkg.entries) ? pkg.entries : [];
    const links = Array.isArray(pkg.documentLinks) ? pkg.documentLinks : [];

    const linkId = item.sourceDocumentLinkId ?? item.documentLinkId ?? null;
    if (linkId) {
        const link = links.find((candidate) => candidate?.id === linkId);
        if (link) {
            const entry = Number.isInteger(link.entryIndex)
                ? (entries[link.entryIndex] ?? entries.find((e) => e?.index === link.entryIndex) ?? null)
                : null;
            return { date: entry?.date || null, entryIndex: link.entryIndex ?? null, linkId };
        }
    }

    const entryIndex = item.sourceEntryIndex ?? item.entryIndex ?? null;
    if (Number.isInteger(entryIndex) && entries[entryIndex]) {
        return { date: entries[entryIndex]?.date || null, entryIndex, linkId: linkId || null };
    }
    return none;
}

function mapDocumentLink(link, entry, entryIndex, linkIndex) {
    const acquisition = normalizeAcquisition(entry);
    const caseNumber = entry?.caseNumber || entry?.caseInfo?.caseNumber || null;

    return {
        id: `${caseNumber || 'unknown'}::entry-${entryIndex + 1}::doc-${linkIndex + 1}`,
        url: link?.url || null,
        text: link?.text || null,
        entryIndex,
        entryTitle: entry?.caseInfo?.title || null,
        entryDisplayId: deriveEntryDisplayId(entry?.caseInfo?.detailLink),
        caseNumber,
        acquisition,
        sourceProvenance: {
            acquisitionMode: acquisition.mode,
            currentPage: acquisition.currentPage,
            sourceCaseNumber: acquisition.sourceCaseNumber,
            pass: acquisition.pass,
            strategy: acquisition.strategy,
            reason: acquisition.reason,
            entryDetailLink: entry?.caseInfo?.detailLink || null
        }
    };
}

function mapEntry(entry, entryIndex) {
    const caseInfo = entry?.caseInfo || {};
    const acquisition = normalizeAcquisition(entry);
    const documentLinks = Array.isArray(entry?.documentLinks)
        ? entry.documentLinks.map((link, linkIndex) => mapDocumentLink(link, entry, entryIndex, linkIndex))
        : [];

    return {
        index: entryIndex,
        caseNumber: entry?.caseNumber || caseInfo.caseNumber || null,
        title: caseInfo.title || null,
        court: caseInfo.court || null,
        date: caseInfo.date || caseInfo.datePublished || null,
        detailLink: caseInfo.detailLink || null,
        entryDisplayId: deriveEntryDisplayId(caseInfo.detailLink),
        participants: Array.isArray(caseInfo.participants) ? caseInfo.participants : [],
        acquisition,
        documentLinks,
        proceduralEvents: parseProceduralMetadataEntry({
            title: caseInfo.title,
            court: caseInfo.court,
            caseNumber: entry?.caseNumber || caseInfo.caseNumber,
            documentNames: (Array.isArray(entry?.documentLinks) ? entry.documentLinks : []).map((link) => link?.text),
        }),
    };
}

function buildClusterEvidencePackage({ cluster, clusterSummary, discoverySummary, query }) {
    if (!cluster) {
        return null;
    }

    const clusterId = cluster.clusterId || cluster.caseNumber || clusterSummary?.clusterId || null;
    const reasoningClusterId = discoverySummary?.reasoningClusterId || discoverySummary?.recommendedPrimaryClusterId || null;

    if (reasoningClusterId && clusterId !== reasoningClusterId) {
        throw new Error(`ClusterEvidencePackage can only be built for the selected reasoning cluster (${reasoningClusterId}); received ${clusterId}.`);
    }

    const entries = (Array.isArray(cluster.entries) ? cluster.entries : []).map(mapEntry);
    const documentLinks = entries.flatMap((entry) => entry.documentLinks || []);

    return {
        packageType: 'ClusterEvidencePackage',
        schemaVersion: 1,
        reasoningScope: 'single-cluster',
        selectedClusterIds: clusterId ? [clusterId] : [],
        clusterId,
        primaryCaseNumber: clusterSummary?.primaryCaseNumber || cluster.caseNumber || null,
        query: query || discoverySummary?.query || null,
        identity: {
            consistency: clusterSummary?.identityConsistency || 'unresolved',
            notes: clusterSummary?.identityNotes || [],
            participantNames: clusterSummary?.participantNames || [],
            participantOibs: clusterSummary?.participantOibs || []
        },
        discovery: {
            reasoningClusterId,
            recommendedPrimaryClusterId: discoverySummary?.recommendedPrimaryClusterId || null,
            // Preserve the selected cluster's date range in the package.
            // The complete discovery summary is intentionally not persisted
            // here, so scope-contract consumers must not depend on its
            // `clusters[]` array being present.
            selectedCluster: clusterSummary ? {
                clusterId: clusterSummary.clusterId || clusterId,
                oldestEntryDate: clusterSummary.oldestEntryDate || null,
                newestEntryDate: clusterSummary.newestEntryDate || null,
                entryDateSpanDays: clusterSummary.entryDateSpanDays ?? null,
            } : null,
            secondaryClusterIds: discoverySummary?.secondaryClusterIds || [],
            discoveryMode: discoverySummary?.discoveryMode || null,
            acquisitionModes: discoverySummary?.acquisitionModes || [],
            acquisitionProvenance: discoverySummary?.acquisitionProvenance || [],
            totalResults: discoverySummary?.totalResults ?? null,
            totalPages: discoverySummary?.totalPages ?? null,
            pagesScanned: discoverySummary?.pagesScanned ?? null,
            rawEntryCount: discoverySummary?.rawEntryCount ?? null,
            capturedDistinctCaseCount: discoverySummary?.capturedDistinctCaseCount ?? null,
            coverageConfidence: discoverySummary?.coverageConfidence || null,
            // TS-2: the selected-cluster sampling ledger is part of the
            // report's evidence boundary, not discovery-only telemetry.
            coverageLedger: discoverySummary?.coverageLedger || null
        },
        selection: {
            selectedForReasoning: true,
            score: clusterSummary?.score ?? null,
            reason: clusterSummary?.selectionReason || null,
            diagnostics: clusterSummary?.selectionDiagnostics || null
        },
        expansion: {
            eligibility: clusterSummary?.expansionEligibility || discoverySummary?.expansionEligibility || null,
            plan: clusterSummary?.expansionPlan || discoverySummary?.expansionPlan || null,
            execution: clusterSummary?.expansion || discoverySummary?.expansion || null
        },
        acquisition: {
            modes: clusterSummary?.acquisitionModes || [],
            provenance: clusterSummary?.acquisitionProvenance || [],
            entryCountsByMode: clusterSummary?.entryCountsByAcquisitionMode || {},
            documentCountsByMode: clusterSummary?.documentCountsByAcquisitionMode || {}
        },
        entries,
        documentLinks
    };
}

/**
 * Attaches per-document AI analysis results to a cluster evidence package so the
 * reasoning engine (synthesizer + lexical retriever) can ground claims in real
 * document content instead of structural metadata (titles/links) alone.
 *
 * Only successful analyses (`aiResult` present) become first-class sources;
 * failures are surfaced via the `coverage` block for transparency.
 *
 * @param {object|null} pkg - The cluster evidence package (pre-analysis).
 * @param {Array<object>} processedCases - Fully processed cases from the pipeline.
 * @param {string|null} [clusterId] - Only attach analyses belonging to this cluster.
 * @returns {object|null} A shallow-copied package enriched with `analyses` + `coverage`.
 */
function attachAnalysesToEvidencePackage(pkg, processedCases, clusterId = null, supersessionContext = {}) {
    if (!pkg) return pkg;

    const selectedCase = (Array.isArray(processedCases) ? processedCases : []).find((processedCase) => {
        const candidateId = processedCase?.groupMetadata?.clusterId || processedCase?.caseResult?.caseNumber;
        return !clusterId || candidateId === clusterId;
    });

    const individualAnalyses = Array.isArray(selectedCase?.analysis?.individualAnalyses)
        ? selectedCase.analysis.individualAnalyses
        : [];

    const analyses = [];
    // Ground-truth chunks (Phase 0.1): collected from BOTH successful analyses
    // and analysis-failures-with-extracted-text. The chunk-only branch is the
    // point of the exercise — quota-failed files keep contributing grounding.
    const chunks = [];
    const entryDateLookup = buildEntryDateLookup(pkg);
    for (const item of individualAnalyses) {
        const itemChunks = Array.isArray(item?.retrievalChunks) ? item.retrievalChunks : [];
        if (itemChunks.length === 0) continue;
        const itemFileName = item.text || item.filePath || 'nepoznata datoteka';
        const itemProvenance = resolveExplicitProvenance(item, pkg);
        for (const chunk of itemChunks) {
            chunks.push({
                id: chunk.id,
                text: chunk.text,
                metadata: {
                    docId: chunk.metadata?.docId || chunk.id,
                    pageNumbers: Array.isArray(chunk.metadata?.pageNumbers) ? chunk.metadata.pageNumbers : [],
                    fileName: itemFileName,
                    caseNumber: pkg.clusterId || null,
                    startIndex: chunk.metadata?.startIndex ?? null,
                    endIndex: chunk.metadata?.endIndex ?? null,
                    sourceEntryIndex: itemProvenance.entryIndex,
                    sourceDocumentLinkId: itemProvenance.linkId,
                }
            });
        }
    }

    for (const item of individualAnalyses) {
        if (!item?.aiResult) continue;
        // Fallback-only: a real LLM-extracted decisionDate always wins; the
        // structural entry publish date fills the gap so chronological claim
        // sorting (synthesizer) sees a date on procedural filings too.
        // Explicit pipeline provenance wins over fuzzy url/name matching.
        const explicit = resolveExplicitProvenance(item, pkg);
        const entryDate = explicit.date || resolveEntryDate(item, entryDateLookup);
        const sourceEntryIndex = explicit.entryIndex
            ?? item?.sourceEntryIndex
            ?? item?.entryIndex
            ?? null;
        const sourceDocumentLinkId = explicit.linkId
            ?? item?.sourceDocumentLinkId
            ?? item?.documentLinkId
            ?? null;
        const sourceLink = sourceDocumentLinkId && Array.isArray(pkg.documentLinks)
            ? pkg.documentLinks.find((link) => link?.id === sourceDocumentLinkId) || null
            : null;
        const sourceEntry = Number.isInteger(sourceEntryIndex)
            ? (pkg.entries.find((entry) => entry?.index === sourceEntryIndex) || pkg.entries[sourceEntryIndex] || null)
            : null;
        analyses.push({
            id: item.docId || item.filePath || item.text || `analysis-${analyses.length + 1}`,
            docId: item.docId || null,
            fileName: item.text || item.filePath || null,
            filePath: item.filePath || null,
            docLane: item.docLane || item.extraction?.docLane || item.aiResult?.docLane || null,
            entryTitle: item.entryTitle || sourceEntry?.title || sourceLink?.entryTitle || null,
            caseNumber: item.aiResult.caseNumber || pkg.clusterId || null,
            decisionDate: item.aiResult.decisionDate || entryDate || null,
            decisionOutcome: item.aiResult.decisionOutcome ?? null,
            entryDate: entryDate || null,
            sourceEntryIndex,
            sourceDocumentLinkId,
            ...(typeof item.contentHash === 'string' && item.contentHash ? { contentHash: item.contentHash } : {}),
            extraction: item.extraction || null,
            truncated: item.truncated === true,
            degraded: item.degraded === true,
            analysisChunks: item.analysisChunks || null,
            pageOverlaps: Array.isArray(item.pageOverlaps) ? item.pageOverlaps : [],
            summary: item.aiResult.summary || null,
            parties: Array.isArray(item.aiResult.parties) ? item.aiResult.parties : [],
            documentParties: Array.isArray(item.aiResult.documentParties) ? item.aiResult.documentParties : [],
            amounts: Array.isArray(item.aiResult.amounts) ? item.aiResult.amounts : [],
            proceduralEvents: Array.isArray(item.aiResult.proceduralEvents) ? item.aiResult.proceduralEvents : [],
            metadataProceduralEvents: sourceEntry?.proceduralEvents || [],
            propertyFlow: Array.isArray(item.aiResult.propertyFlow) ? item.aiResult.propertyFlow : [],
            // J-05 — citation graph seed passthrough (Epic L builds the graph).
            citedFilingReferences: Array.isArray(item.aiResult.citedFilingReferences)
                ? item.aiResult.citedFilingReferences
                : []
        });
    }

    const supersessionGraph = buildSupersessionGraph(analyses);
    const supersessionPayload = {
        documents: supersessionGraph.documents.map((doc) => ({
            ...doc,
            snapshot: {
                ...(doc.snapshot || {}),
                fileName: doc.fileName || null,
                date: doc.date || null,
                docLane: doc.docLane || null,
                entryTitle: doc.entryTitle || null,
                amountRowCount: doc.amountRowCount ?? (doc.snapshot?.amounts?.length || 0),
                propertyRowCount: doc.propertyRowCount ?? (doc.snapshot?.propertyFlow?.length || 0),
            },
        })),
        edges: supersessionGraph.edges,
        revisionDiffs: supersessionGraph.revisionDiffs,
        currentState: supersessionGraph.currentState,
    };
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
            return {
                ...analysis,
                amounts: [],
                propertyFlow: [],
            };
        }
        return analysis;
    });
    // Supersession reduction happens before ledger construction. The returned
    // frontier drives reconciliation while amendment patches replace base rows.
    // `analyses` stays immutable (Plane A) while `ledgerAnalyses` carries
    // effective snapshots into the ledger.
    const partyRegistry = buildCanonicalParties(analyses, pkg.entries);
    const factLedger = dedupeLedgerRows(
        buildFactLedger(ledgerAnalyses, { partyRegistry }),
        { activeFrontierDocIds: supersessionGraph.activeFrontierDocIds },
    );

    const activeFrontierSet = new Set(supersessionGraph.activeFrontierDocIds || []);
    const docLaneByDocId = new Map(analyses.map((a) => [a.docId || a.id, a.docLane || null]));
    const trackKeyByDocId = new Map((supersessionGraph.documents || []).map((d) => [d.docId, d.trackKey || null]));
    const duznikParty = partyRegistry.parties.find((p) => Array.isArray(p.roles) && p.roles.includes('duznik') && p.oib);
    const queryDebtorOib = pkg.query?.type === 'oib' && pkg.query?.value
        ? String(pkg.query.value).trim()
        : (duznikParty?.oib || pkg.identity?.participantOibs?.[0] || null);
    const factCountByParty = new Map();
    const perDocClaimSumsByParty = new Map();
    const EXCLUDED_CLAIM_ROLES = new Set(['total', 'subtotal', 'cost', 'fee', 'paid']);
    const isRowInActiveFrontier = (row) => {
        if (activeFrontierSet.size === 0) return true;
        const docId = row.docId || row.doc?.docId || row.doc?.analysisId || null;
        if (docId && activeFrontierSet.has(docId)) return true;
        if (Array.isArray(row.filings)) {
            return row.filings.some((f) => {
                const fId = f?.docId || f?.sourceId || f?.analysisId || null;
                return fId && activeFrontierSet.has(fId);
            });
        }
        return !docId;
    };

    for (const row of factLedger) {
        if (!row) continue;
        const referencedParties = new Set([
            row.canonicalPartyId,
            row.parties?.payerCanonicalPartyId,
            row.parties?.recipientCanonicalPartyId,
            row.parties?.transferorCanonicalPartyId,
            row.parties?.transfereeCanonicalPartyId,
        ].filter(Boolean));
        for (const pId of referencedParties) {
            factCountByParty.set(pId, (factCountByParty.get(pId) || 0) + 1);
        }

        if (row.kind !== 'amount') continue;
        const docId = row.docId || row.doc?.docId || row.doc?.analysisId || null;
        if (!isRowInActiveFrontier(row)) continue;
        if (row.amountRole && EXCLUDED_CLAIM_ROLES.has(row.amountRole)) continue;
        if (!row.amountRole || (row.amountRole !== 'line_item' && row.amountRole !== 'principal')) continue;
        if (row.direction === 'rejected') continue;
        if (!Number.isFinite(row.valueEur) || row.valueEur <= 0) continue;

        const hasRecipient = Boolean(row.parties?.recipientName || row.parties?.recipientOib);
        const resolvedRecipientId = hasRecipient
            ? partyRegistry.resolve(row.parties?.recipientName, row.parties?.recipientOib)
            : null;
        if (hasRecipient && resolvedRecipientId === null) continue;
        const creditorPartyId = resolvedRecipientId
            || row.parties?.recipientCanonicalPartyId
            || (row.canonicalPartyId && row.parties?.payerCanonicalPartyId !== row.canonicalPartyId ? row.canonicalPartyId : null);
        if (!creditorPartyId) continue;

        if (!perDocClaimSumsByParty.has(creditorPartyId)) {
            perDocClaimSumsByParty.set(creditorPartyId, new Map());
        }
        const byRank = perDocClaimSumsByParty.get(creditorPartyId);
        const rankInfo = normalizePaymentRank(row.isplatniRed);
        const rankKey = rankInfo.label || (rankInfo.collective ? 'Niži isplatni redovi' : 'Neklasificirano');
        if (!byRank.has(rankKey)) {
            byRank.set(rankKey, new Map());
        }
        const byDoc = byRank.get(rankKey);
        const docKey = docId || '__nodoc__';
        if (!byDoc.has(docKey)) {
            byDoc.set(docKey, {
                sum: 0,
                seenCents: new Set(),
                isSchedule: docId ? docLaneByDocId.get(docId) === 'creditor_schedule' : false,
            });
        }
        const bucket = byDoc.get(docKey);
        const regKey = row.claimRegistryNumber ? String(row.claimRegistryNumber).trim() : '';
        const centsKey = `${Math.round(row.valueEur * 100)}|${regKey}`;
        if (!docId || !bucket.seenCents.has(centsKey)) {
            bucket.seenCents.add(centsKey);
            bucket.sum += row.valueEur;
        }
    }

    const maxFromRankDocs = (byDocMap) => {
        if (!byDocMap || byDocMap.size === 0) return 0;
        const entries = [...byDocMap.values()];
        const scheduleEntries = entries.filter((item) => item.isSchedule);
        const pool = scheduleEntries.length > 0 ? scheduleEntries : entries;
        return Math.max(...pool.map((item) => item.sum));
    };

    for (const party of partyRegistry.parties) {
        const pId = party.canonicalPartyId;
        party.factCount = factCountByParty.get(pId) || 0;
        const isQueryDebtor = Boolean(queryDebtorOib && (party.oib === queryDebtorOib || pId === `oib:${queryDebtorOib}`));
        if (isQueryDebtor) {
            party.activeClaimTotalEur = 0;
            continue;
        }
        const byRank = perDocClaimSumsByParty.get(pId);
        if (!byRank || byRank.size === 0) {
            party.activeClaimTotalEur = 0;
            continue;
        }
        const classifiedKeys = [...byRank.keys()].filter((k) => k !== 'Neklasificirano');
        const keysToSum = classifiedKeys.length > 0 ? classifiedKeys : [...byRank.keys()];
        const totalSum = keysToSum.reduce((acc, rKey) => acc + maxFromRankDocs(byRank.get(rKey)), 0);
        party.activeClaimTotalEur = Number(totalSum.toFixed(2));
    }

    // Amount-assisted consolidation: merge 1-fact OIB-less OCR duplicates into OIB-anchored parties
    // when active claim amounts match within +-1 EUR / +-0.01% and names have moderate similarity.
    const oibTargets = partyRegistry.parties.filter(
        (p) => p.oib
            && p.activeClaimTotalEur > 0
            && p.normalizedName
            && !(queryDebtorOib && (p.oib === queryDebtorOib || p.canonicalPartyId === `oib:${queryDebtorOib}`)),
    );
    const amountMergedIds = new Map();
    if (oibTargets.length > 0) {
        for (const src of partyRegistry.parties) {
            if (src.oib || src.factCount !== 1 || src.activeClaimTotalEur <= 0 || !src.normalizedName) continue;
            const srcTokens = new Set(src.normalizedName.split(/\s+/).filter(Boolean));
            const matchingTargets = [];
            for (const target of oibTargets) {
                const tol = Math.max(1, target.activeClaimTotalEur * 0.0001);
                if (Math.abs(src.activeClaimTotalEur - target.activeClaimTotalEur) > tol) continue;
                const simOk = tokenSortSimilarity(src.normalizedName, target.normalizedName) >= 0.55
                    || trigramSimilarity(src.normalizedName, target.normalizedName) >= 0.55;
                let sharedBrandToken = false;
                if (!simOk) {
                    const targetTokens = target.normalizedName.split(/\s+/).filter(Boolean);
                    sharedBrandToken = targetTokens.some(
                        (tok) => tok.length >= 3 && !GENERIC_SINGLE_TOKEN_STOPWORDS.has(tok) && srcTokens.has(tok),
                    );
                }
                if (simOk || sharedBrandToken) matchingTargets.push(target);
            }
            if (matchingTargets.length === 1) {
                const target = matchingTargets[0];
                amountMergedIds.set(src.canonicalPartyId, target.canonicalPartyId);
                target.roles = Array.from(new Set([...(target.roles || []), ...(src.roles || [])])).sort();
                target.aliases = Array.from(new Set([...(target.aliases || []), ...(src.aliases || [])])).sort();
                target.factCount = (target.factCount || 0) + (src.factCount || 0);
                target.documentCount = Math.max(target.documentCount || 0, src.documentCount || 0);
                partyRegistry.mergedIdMap?.set(src.canonicalPartyId, target.canonicalPartyId);
            }
        }
    }
    if (amountMergedIds.size > 0) {
        partyRegistry.parties = partyRegistry.parties.filter((p) => !amountMergedIds.has(p.canonicalPartyId));
        for (const row of factLedger) {
            if (!row) continue;
            if (row.canonicalPartyId && amountMergedIds.has(row.canonicalPartyId)) {
                row.canonicalPartyId = amountMergedIds.get(row.canonicalPartyId);
            }
            if (row.parties && typeof row.parties === 'object') {
                for (const key of [
                    'payerCanonicalPartyId',
                    'recipientCanonicalPartyId',
                    'transferorCanonicalPartyId',
                    'transfereeCanonicalPartyId',
                ]) {
                    if (row.parties[key] && amountMergedIds.has(row.parties[key])) {
                        row.parties[key] = amountMergedIds.get(row.parties[key]);
                    }
                }
            }
        }
    }
    const flowAnalyses = factLedger.map((row, index) => ({
        id: row?.doc?.docId || row?.doc?.analysisId || `ledger-${index + 1}`,
        fileName: row?.doc?.fileName || null,
        caseNumber: row?.doc?.caseNumber || null,
        sourceEntryIndex: row?.doc?.sourceEntryIndex ?? null,
        sourceDocumentLinkId: row?.doc?.sourceDocumentLinkId ?? null,
        contentHash: row?.doc?.contentHash || null,
        entryDate: row?.date || row?.doc?.entryDate || null,
        amounts: row?.kind === 'amount' ? [{
            description: row.description, amount: row.value,
            ...(row.currency === 'EUR' && Number.isFinite(row.valueEur) ? { amountEur: row.valueEur } : {}),
            ...(Number.isFinite(row.amountHrk) ? { amountHrk: row.amountHrk } : {}),
            currency: row.currency, date: row.date, direction: row.direction,
            amountRole: row.amountRole, eventType: row.eventType,
            valueRole: row.valueRole, crossCategoryFactId: row.crossCategoryFactId,
            legalEffect: row.legalEffect, references: row.references,
            relationshipBasis: row.relationshipBasis, payerName: row.parties?.payerName,
            payerOib: row.parties?.payerOib, payerCanonicalPartyId: row.parties?.payerCanonicalPartyId ?? null,
            recipientName: row.parties?.recipientName, recipientOib: row.parties?.recipientOib,
            recipientCanonicalPartyId: row.parties?.recipientCanonicalPartyId ?? null,
            canonicalPartyId: row.canonicalPartyId ?? null, isplatniRed: row.isplatniRed,
            claimRegistryNumber: row.claimRegistryNumber, filingReference: row.filingReference,
            quote: row.quote, grounded: row.grounded,
            sourcePages: row.sourcePages, sourceChunkId: row.sourceChunkId,
            filings: row.filings,
        }] : [],
        propertyFlow: row?.kind === 'property' ? [{
            description: row.description, value: row.value,
            ...(row.currency === 'EUR' && Number.isFinite(row.valueEur) ? { valueEur: row.valueEur } : {}),
            ...(Number.isFinite(row.valueHrk) ? { valueHrk: row.valueHrk } : {}),
            currency: row.currency, date: row.date, direction: row.direction, assetType: row.assetType,
            identifier: row.identifier, transferor: row.parties?.transferor,
            transferorOib: row.parties?.transferorOib ?? null,
            transferee: row.parties?.transferee,
            transfereeOib: row.parties?.transfereeOib ?? null,
            eventType: row.eventType,
            legalEffect: row.legalEffect, references: row.references,
            relationshipBasis: row.relationshipBasis, canonicalPartyId: row.canonicalPartyId ?? null, isplatniRed: row.isplatniRed,
            claimRegistryNumber: row.claimRegistryNumber, filingReference: row.filingReference,
            supersedes: row.supersedes, valueRole: row.valueRole,
            crossCategoryFactId: row.crossCategoryFactId,
            quote: row.quote, grounded: row.grounded,
            sourcePages: row.sourcePages, sourceChunkId: row.sourceChunkId,
            filings: row.filings,
        }] : [],
    }));
    const flows = collectFlows(flowAnalyses);
    // Keep a single canonical flow surface and one reconciliation result.
    const reconciliation = reconcileFlows(flows, { analyses, activeFrontierDocIds: supersessionGraph.activeFrontierDocIds });
    const timelinesByFlowId = new Map();
    for (const timeline of reconciliation.valueChanges || []) {
        for (const stage of timeline.stages || []) {
            if (!timelinesByFlowId.has(stage.id)) timelinesByFlowId.set(stage.id, []);
            timelinesByFlowId.get(stage.id).push(timeline);
        }
    }
    for (const entry of flows.entries) {
        entry.valueChanges = timelinesByFlowId.get(entry.id) || [];
    }
    // L-02 — filing citation graph attached for downstream consumers.
    const citationGraph = buildCitationGraph(analyses, pkg.entries);
    const proceduralFlow = collectProceduralEvents(analyses, pkg.entries);
    const proceduralReconciliation = reconcileProceduralEvents(proceduralFlow, { analyses, citationGraph });

    const total = individualAnalyses.length;
    const analyzed = analyses.length;
    const partialFiles = individualAnalyses
        .filter((item) => item?.aiResult && (item.truncated || item.degraded))
        .map((item) => ({
            fileName: item.text || item.filePath || 'nepoznata datoteka',
            extraction: item.extraction || null,
            truncated: item.truncated === true,
            degraded: item.degraded === true,
            analysisChunks: item.analysisChunks || null,
            ...(item.docId !== undefined ? {
                docId: item.docId,
                sourceEntryIndex: item.sourceEntryIndex ?? item.entryIndex ?? null,
                entryDisplayId: item.entryDisplayId || deriveEntryDisplayId(item.detailLink),
                entryDate: item.entryDate || null,
                entryTitle: item.entryTitle || null,
                pageCount: item.pageCount ?? item.extraction?.pages ?? null,
                docClass: item.docClass || null,
                ocrEngine: item.ocrEngine || item.extraction?.ocrEngine || null,
                fromCache: Boolean(item.fromCache),
                adminFastPath: Boolean(item.adminFastPath),
                skippedPageRanges: Array.isArray(item.skippedPageRanges) ? item.skippedPageRanges : [],
                reasonCode: item.reasonCode || item.extraction?.error || null,
            } : {}),
        }));
    const skippedNoiseItems = individualAnalyses.filter((item) => !item?.aiResult && (item?.reasonCode === 'skipped-noise' || item?.skippedNoise === true));
    const failedFiles = individualAnalyses
        .filter((item) => !item?.aiResult && item?.reasonCode !== 'skipped-noise' && item?.skippedNoise !== true)
        .map((item) => {
            const classified = classifyFileFailureDetailed(item.error);
            const reasonCode = item.reasonCode || classified.code;
            return {
                fileName: item.text || item.filePath || 'nepoznata datoteka',
                code: reasonCode,
                reason: classified.reason,
                causalChain: classified.causalChain,
                ...(item.docId !== undefined ? {
                    docId: item.docId,
                    sourceEntryIndex: item.sourceEntryIndex ?? item.entryIndex ?? null,
                    entryDisplayId: item.entryDisplayId || deriveEntryDisplayId(item.detailLink),
                    entryDate: item.entryDate || null,
                    entryTitle: item.entryTitle || null,
                    pageCount: item.pageCount ?? item.extraction?.pages ?? null,
                    docClass: item.docClass || null,
                    ocrEngine: item.ocrEngine || item.extraction?.ocrEngine || null,
                    fromCache: Boolean(item.fromCache),
                    adminFastPath: Boolean(item.adminFastPath),
                    skippedPageRanges: Array.isArray(item.skippedPageRanges) ? item.skippedPageRanges : [],
                    reasonCode,
                } : {}),
            };
        });
    const skippedNoiseFiles = skippedNoiseItems.map((item) => ({
        fileName: item.text || item.filePath || 'nepoznata datoteka',
        docId: item.docId || null,
        code: 'skipped-noise',
    }));

    const sourceDocuments = individualAnalyses.map((item) => ({
        docId: item.docId || null,
        fileName: item.text || item.filePath || 'nepoznata datoteka',
        contentHash: item.contentHash || null,
        sourceEntryIndex: item.sourceEntryIndex ?? item.entryIndex ?? null,
        entryDisplayId: item.entryDisplayId || deriveEntryDisplayId(item.detailLink),
        entryDate: item.entryDate || null,
        entryTitle: item.entryTitle || null,
        pageCount: item.pageCount ?? item.extraction?.pages ?? null,
        docClass: item.docClass || null,
        docLane: item.docLane || null,
        ocrEngine: item.ocrEngine || item.extraction?.ocrEngine || null,
        fromCache: Boolean(item.fromCache),
        adminFastPath: Boolean(item.adminFastPath),
        pageOverlaps: Array.isArray(item.pageOverlaps) ? item.pageOverlaps : [],
        skippedPageRanges: Array.isArray(item.skippedPageRanges) ? item.skippedPageRanges : [],
        reasonCode: item.reasonCode || item.extraction?.error || null,
    }));

    const coverage = {
        analyzed,
        failed: failedFiles.length,
        skippedNoise: skippedNoiseFiles.length,
        partial: partialFiles.length,
        total,
        coverageRatio: total > 0 ? Number((analyzed / total).toFixed(2)) : 0,
        complete: total > 0 && (analyzed + skippedNoiseFiles.length) === total && partialFiles.length === 0,
        partialFiles,
        gaps: partialFiles.map((item) => item.degraded
            ? `Djelomična analiza odlomaka: ${item.fileName}`
            : `Djelomično izdvajanje teksta: ${item.fileName}`),
        failedFiles,
        skippedNoiseFiles,
        ...countGroundedClaims(analyses),
        proceduralMetadataEventCount: pkg.entries.reduce((count, entry) => (
            count + (Array.isArray(entry?.proceduralEvents) ? entry.proceduralEvents.length : 0)
        ), 0),
    };

    const supersessionSummary = {
        activeFrontierDocIds: supersessionGraph.activeFrontierDocIds,
        edges: supersessionGraph.edges.map(({ id, fromDocId, toDocId, type }) => ({ id, fromDocId, toDocId, type })),
        revisionDiffs: supersessionGraph.revisionDiffs.map(({
            id, docId, baseDocId, fileName, baseFileName, filingReference, baseFilingReference, trackKey, relation, summary, changes,
        }) => ({
            id, docId, baseDocId, fileName, baseFileName, filingReference, baseFilingReference, trackKey, relation, summary, changeCount: changes.length,
        })),
        currentState: supersessionGraph.currentState.map(({ trackKey, docId, activeDocIds, snapshot }) => ({
            trackKey, docId, activeDocIds, amountRowCount: snapshot.amounts.length, propertyRowCount: snapshot.propertyFlow.length,
        })),
    };
    const creditorDigest = buildCreditorDigest({
        ...pkg,
        sourceDocuments,
        canonicalParties: partyRegistry.parties,
        analyses,
        factLedger,
        flows,
        supersessionGraph,
        reconciliation,
    });
    const enriched = {
        ...pkg,
        sourceDocuments,
        canonicalParties: partyRegistry.parties,
        creditorDigest,
        analyses,
        factLedger,
        chunks,
        coverage,
        flows,
        citationGraph,
        supersessionGraph: supersessionSummary,
        reconciliation,
        proceduralFlow: proceduralReconciliation,
    };
    Object.defineProperty(enriched, 'supersessionPayload', {
        value: supersessionPayload,
        enumerable: false,
        configurable: true,
    });
    return enriched;
}

function validateClusterEvidencePackage(pkg) {
    if (!pkg || typeof pkg !== 'object') {
        return { valid: false, error: 'ClusterEvidencePackage must be an object.' };
    }

    if (pkg.packageType !== 'ClusterEvidencePackage') {
        return { valid: false, error: 'ClusterEvidencePackage packageType must be "ClusterEvidencePackage".' };
    }

    if (pkg.reasoningScope !== 'single-cluster') {
        return { valid: false, error: 'ClusterEvidencePackage reasoningScope must be "single-cluster".' };
    }

    if (!Array.isArray(pkg.selectedClusterIds) || pkg.selectedClusterIds.length !== 1) {
        return { valid: false, error: 'ClusterEvidencePackage must contain exactly one selectedClusterIds item.' };
    }

    if (!pkg.clusterId || pkg.selectedClusterIds[0] !== pkg.clusterId) {
        return { valid: false, error: 'ClusterEvidencePackage clusterId must match its only selectedClusterIds item.' };
    }

    const reasoningClusterId = pkg.discovery?.reasoningClusterId;
    if (reasoningClusterId && reasoningClusterId !== pkg.clusterId) {
        return { valid: false, error: 'ClusterEvidencePackage clusterId must match discovery.reasoningClusterId.' };
    }

    if (Array.isArray(pkg.discovery?.secondaryClusterIds) && pkg.discovery.secondaryClusterIds.includes(pkg.clusterId)) {
        return { valid: false, error: 'ClusterEvidencePackage clusterId cannot be listed as a secondary cluster.' };
    }

    const entries = Array.isArray(pkg.entries) ? pkg.entries : [];
    const mixedEntry = entries.find((entry) => entry?.caseNumber && entry.caseNumber !== pkg.clusterId);
    if (mixedEntry) {
        return { valid: false, error: `ClusterEvidencePackage contains an entry from a different cluster: ${mixedEntry.caseNumber}.` };
    }

    const documentLinks = Array.isArray(pkg.documentLinks) ? pkg.documentLinks : [];
    const mixedDocument = documentLinks.find((link) => link?.caseNumber && link.caseNumber !== pkg.clusterId);
    if (mixedDocument) {
        return { valid: false, error: `ClusterEvidencePackage contains a document link from a different cluster: ${mixedDocument.caseNumber}.` };
    }

    return { valid: true };
}

module.exports = {
    buildClusterEvidencePackage,
    attachAnalysesToEvidencePackage,
    validateClusterEvidencePackage
};
