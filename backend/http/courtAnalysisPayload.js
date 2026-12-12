const { sanitizeMarkdown } = require('./sanitize');
const { deriveEntryDisplayId } = require('../court-analysis/utils/entryDisplayId');

const MAX_ARTIFACT_FLOW_ENTRIES = 25;
const MAX_ARTIFACT_CONFLICTS = 25;
const MAX_ARTIFACT_QUESTIONS = 15;
const MAX_ARTIFACT_VALUE_CHANGES = 15;
const MAX_ARTIFACT_PARTIES = 60;
const MAX_ARTIFACT_ENTRIES = 60;
const MAX_ARTIFACT_DOCUMENT_LINKS = 60;
const MAX_ARTIFACT_COVERAGE_FILES = 25;
const MAX_ARTIFACT_SOURCE_DOCUMENTS = 60;

function boundStr(value, maxChars) {
    if (typeof value !== 'string') return value ?? null;
    return value.length <= maxChars ? value : `${value.slice(0, maxChars).trimEnd()}…`;
}

function mapProcessedCase(processedCase, { omitAnalysis = false } = {}) {
    const rawFiles = Array.isArray(processedCase?.files)
        ? processedCase.files.map((file) => ({ url: file.url, text: file.text }))
        : [];
    return {
        caseResult: {
            title: processedCase?.caseResult?.title,
            caseNumber: processedCase?.caseResult?.caseNumber,
            court: processedCase?.caseResult?.court,
            date: processedCase?.caseResult?.date,
            detailLink: processedCase?.caseResult?.detailLink,
            entryDisplayId: deriveEntryDisplayId(processedCase?.caseResult?.detailLink),
            participants: processedCase?.caseResult?.participants,
        },
        files: rawFiles.length > 60 ? rawFiles.slice(0, 60) : rawFiles,
        ...(rawFiles.length > 60 ? { filesCount: rawFiles.length } : {}),
        ...(omitAnalysis ? {} : {
            analysis: {
                individualAnalyses: Array.isArray(processedCase?.analysis?.individualAnalyses)
                    ? processedCase.analysis.individualAnalyses.slice(0, 60).map((item) => ({
                        fileName: item.text,
                        error: item.error,
                        ...(item.docId !== undefined ? { docId: item.docId } : {}),
                        ...(item.docClass !== undefined ? { docClass: item.docClass } : {}),
                        ...(item.ocrEngine !== undefined ? { ocrEngine: item.ocrEngine } : {}),
                        ...(item.fromCache !== undefined ? { fromCache: Boolean(item.fromCache) } : {}),
                        ...(item.adminFastPath !== undefined ? { adminFastPath: Boolean(item.adminFastPath) } : {}),
                        ...(item.pageCount !== undefined ? { pageCount: item.pageCount } : {}),
                        ...(Array.isArray(item.skippedPageRanges) && item.skippedPageRanges.length > 0
                            ? { skippedPageRanges: item.skippedPageRanges }
                            : {}),
                        ...(item.reasonCode !== undefined ? { reasonCode: item.reasonCode } : {}),
                    }))
                    : [],
                coverage: processedCase?.analysis?.coverage || null,
            },
        }),
        groupMetadata: processedCase?.groupMetadata || null
    };
}

function slimAnalysisForArtifact(analysis, compact = false) {
    if (!analysis || typeof analysis !== 'object') return analysis;
    return {
        id: analysis.id ?? null,
        docId: analysis.docId ?? null,
        fileName: analysis.fileName ?? null,
        caseNumber: analysis.caseNumber ?? null,
        decisionDate: analysis.decisionDate ?? null,
        decisionOutcome: analysis.decisionOutcome ?? null,
        entryDate: analysis.entryDate ?? null,
        sourceEntryIndex: analysis.sourceEntryIndex ?? null,
        sourceDocumentLinkId: analysis.sourceDocumentLinkId ?? null,
        ...(compact ? {} : { extraction: analysis.extraction ?? null }),
        summary: boundStr(analysis.summary, compact ? 140 : 400),
        ...(analysis.truncated ? { truncated: true } : {}),
        ...(analysis.degraded ? { degraded: true } : {}),
    };
}

function slimFlowEntryForArtifact(entry) {
    if (!entry || typeof entry !== 'object') return entry;
    return {
        id: entry.id ?? null,
        kind: entry.kind ?? null,
        canonicalPartyId: entry.canonicalPartyId ?? null,
        assetType: entry.assetType ?? null,
        description: boundStr(entry.description, 200),
        quote: boundStr(entry.quote, 220),
        value: entry.value ?? null,
        valueEur: entry.valueEur ?? null,
        sourceAmount: entry.sourceAmount ?? null,
        sourceCurrency: entry.sourceCurrency ?? null,
        currency: entry.currency ?? null,
        amountEur: entry.amountEur ?? null,
        date: entry.date ?? null,
        direction: entry.direction ?? null,
        amountRole: entry.amountRole ?? null,
        eventType: entry.eventType ?? null,
        valueRole: entry.valueRole ?? null,
        payerName: entry.payerName ?? null,
        payerOib: entry.payerOib ?? null,
        payerCanonicalPartyId: entry.payerCanonicalPartyId ?? null,
        recipientName: entry.recipientName ?? null,
        recipientOib: entry.recipientOib ?? null,
        recipientCanonicalPartyId: entry.recipientCanonicalPartyId ?? null,
        transferor: entry.transferor ?? null,
        transferee: entry.transferee ?? null,
        isplatniRed: entry.isplatniRed ?? null,
        claimRegistryNumber: entry.claimRegistryNumber ?? null,
        docId: entry.docId ?? null,
        sourceId: entry.sourceId ?? null,
        fileName: entry.fileName ?? null,
        sourcePages: Array.isArray(entry.sourcePages) ? entry.sourcePages : [],
        sourceChunkId: entry.sourceChunkId ?? null,
        grounded: Boolean(entry.grounded),
        crossCategoryFactId: entry.crossCategoryFactId ?? null,
    };
}

function slimFlowsForArtifact(flows) {
    if (!flows || typeof flows !== 'object') return flows;
    const entries = Array.isArray(flows.entries) ? flows.entries : [];
    return {
        count: flows.count ?? entries.length,
        currencyTotals: flows.currencyTotals || {},
        hasFlows: Boolean(flows.hasFlows ?? entries.length > 0),
        ...(entries.length > MAX_ARTIFACT_FLOW_ENTRIES ? { truncated: true } : {}),
        entries: entries.slice(0, MAX_ARTIFACT_FLOW_ENTRIES).map(slimFlowEntryForArtifact),
    };
}

function slimConflictForArtifact(c) {
    if (!c || typeof c !== 'object') return c;
    return {
        finding: boundStr(c.finding, 300),
        reason: boundStr(c.reason, 300),
        sources: Array.isArray(c.sources)
            ? c.sources.slice(0, 6).map((s) => (
                typeof s === 'object' && s !== null
                    ? {
                        id: s.id ?? null,
                        docId: s.docId ?? null,
                        fileName: boundStr(s.fileName, 140),
                        sourceEntryIndex: s.sourceEntryIndex ?? null,
                        sourceChunkId: s.sourceChunkId ?? null,
                    }
                    : s
            ))
            : [],
        source: c.source ?? 'reconciliation',
        kind: c.kind ?? 'arithmetic',
        // #20 — hydrated provenance pointers must survive the artifact slim.
        ...(c.chunkId ? { chunkId: c.chunkId } : {}),
        ...(c.sourceChunkId && c.sourceChunkId !== c.chunkId ? { sourceChunkId: c.sourceChunkId } : {}),
        ...(c.docId ? { docId: c.docId } : {}),
        ...(c.fileName ? { fileName: boundStr(c.fileName, 140) } : {}),
        ...(Array.isArray(c.sourcePages) && c.sourcePages.length > 0 ? { sourcePages: c.sourcePages.slice(0, 8) } : {}),
        ...(Array.isArray(c.citations) && c.citations.length > 0
            ? {
                citations: c.citations.slice(0, 4).map((cit) => (
                    cit && typeof cit === 'object'
                        ? {
                            ...(cit.chunkId ? { chunkId: cit.chunkId } : {}),
                            ...(cit.docId ? { docId: cit.docId } : {}),
                            ...(cit.fileName ? { fileName: boundStr(cit.fileName, 140) } : {}),
                            ...(Array.isArray(cit.sourcePages) && cit.sourcePages.length > 0 ? { sourcePages: cit.sourcePages.slice(0, 8) } : {}),
                            ...(cit.text ? { text: boundStr(cit.text, 120) } : {}),
                        }
                        : cit
                )),
            }
            : {}),
    };
}

function slimPartyForArtifact(party) {
    if (!party || typeof party !== 'object') return party;
    return {
        canonicalPartyId: party.canonicalPartyId ?? party.partyId ?? null,
        ...(party.canonicalName !== undefined ? { canonicalName: boundStr(party.canonicalName, 160) } : {}),
        ...(party.name !== undefined ? { name: boundStr(party.name, 160) } : {}),
        oib: party.oib ?? null,
        roles: Array.isArray(party.roles) ? party.roles.slice(0, 6) : [],
        aliases: Array.isArray(party.aliases) ? party.aliases.slice(0, 4).map((a) => boundStr(a, 120)) : [],
        activeClaimTotalEur: party.activeClaimTotalEur ?? 0,
        factCount: party.factCount ?? 0,
    };
}

function slimSupersessionForArtifact(graph) {
    if (!graph || typeof graph !== 'object') return graph;
    const activeFrontier = Array.isArray(graph.activeFrontierDocIds) ? graph.activeFrontierDocIds : [];
    const edges = Array.isArray(graph.edges) ? graph.edges : [];
    const diffs = Array.isArray(graph.revisionDiffs) ? graph.revisionDiffs : [];
    const currentState = Array.isArray(graph.currentState) ? graph.currentState : [];
    return {
        activeFrontierCount: activeFrontier.length,
        activeFrontierDocIds: activeFrontier.slice(0, 60),
        edgeCount: edges.length,
        edges: edges.slice(0, 25),
        revisionDiffCount: diffs.length,
        revisionDiffs: diffs.slice(0, 20).map((diff) => ({
            ...diff,
            summary: boundStr(diff?.summary, 180),
        })),
        currentStateCount: currentState.length,
        currentState: currentState.slice(0, 25),
    };
}

function slimProceduralOutcomesForArtifact(outcomes) {
    if (!outcomes || typeof outcomes !== 'object') return outcomes;
    const milestoneEvents = Array.isArray(outcomes.milestoneEvents) ? outcomes.milestoneEvents : [];
    return {
        ...outcomes,
        milestoneEventsCount: milestoneEvents.length,
        milestoneEvents: milestoneEvents.slice(0, 25),
    };
}

function slimQuestionForArtifact(q) {
    if (typeof q === 'string') return boundStr(q, 300);
    if (!q || typeof q !== 'object') return q;
    return {
        ...q,
        text: boundStr(q.text, 300),
        ...(Array.isArray(q.documents) ? { documents: q.documents.slice(0, 5) } : {}),
    };
}

function slimReconciliationForArtifact(reconciliation) {
    if (!reconciliation || typeof reconciliation !== 'object') return reconciliation;
    const conflicts = Array.isArray(reconciliation.conflicts) ? reconciliation.conflicts : [];
    const openQuestions = Array.isArray(reconciliation.openQuestions) ? reconciliation.openQuestions : [];
    const validationWarnings = Array.isArray(reconciliation.validationWarnings) ? reconciliation.validationWarnings : [];
    const valueChanges = Array.isArray(reconciliation.valueChanges) ? reconciliation.valueChanges : [];
    return {
        conflicts: conflicts.slice(0, MAX_ARTIFACT_CONFLICTS).map(slimConflictForArtifact),
        openQuestions: openQuestions.slice(0, MAX_ARTIFACT_QUESTIONS).map(slimQuestionForArtifact),
        validationWarnings: validationWarnings.slice(0, 10).map(slimQuestionForArtifact),
        valueChanges: valueChanges.slice(0, MAX_ARTIFACT_VALUE_CHANGES).map((vc) => ({
            description: boundStr(vc.description, 200),
            linkage: vc.linkage ?? null,
            originalValue: vc.originalValue ?? null,
            latestValue: vc.latestValue ?? null,
            currency: vc.currency ?? null,
            delta: vc.delta ?? null,
            discountPct: vc.discountPct ?? null,
            comparisonStatus: vc.comparisonStatus ?? null,
            finding: boundStr(vc.finding, 250),
            stages: Array.isArray(vc.stages)
                ? vc.stages.slice(0, 6).map((s) => ({
                    id: s.id ?? null,
                    eventType: s.eventType ?? null,
                    value: s.value ?? null,
                    currency: s.currency ?? null,
                    date: s.date ?? null,
                    fileName: s.fileName ?? null,
                }))
                : [],
        })),
        totalConflicts: conflicts.length,
        totalOpenQuestions: openQuestions.length,
        totalValueChanges: valueChanges.length,
    };
}

function slimRetrievalForArtifact(retrieval) {
    if (!retrieval || typeof retrieval !== 'object') return retrieval;
    const results = Array.isArray(retrieval.results) ? retrieval.results : [];
    const queries = Array.isArray(retrieval.queries) ? retrieval.queries : [];
    return {
        queries: queries.slice(0, 10).map((q) => ({
            id: q?.id ?? null,
            purpose: q?.purpose ?? null,
            text: boundStr(q?.text, 120),
            queryType: q?.queryType ?? null,
        })),
        metrics: retrieval.metrics || null,
        results: results.slice(0, 10).map((r) => ({
            query: r.query ? { id: r.query.id ?? null, purpose: r.query.purpose ?? null, text: boundStr(r.query.text, 120) } : null,
            matches: (Array.isArray(r.matches) ? r.matches : []).slice(0, 3).map((m) => ({
                sourceId: m.sourceId ?? null,
                fileName: m.fileName ?? m.metadata?.fileName ?? null,
                sourceType: m.sourceType ?? m.metadata?.sourceType ?? null,
                score: m.score ?? null,
                reasons: Array.isArray(m.reasons) ? m.reasons.slice(0, 3) : [],
                snippet: boundStr(m.snippet || m.text || '', 180),
            })),
        })),
    };
}

// #19 — truncated/degraded/failed filings must survive the coverage and
// catalog slices: they are exactly the documents whose missing pages would
// otherwise be invisible in the slim artifact (e.g. 115p kerum.pdf).
function coverageFileRank(file) {
    if (file?.truncated === true) return 2;
    if (file?.degraded === true) return 1;
    return 0;
}

function prioritizeCoverageFiles(files) {
    return files
        .map((file, index) => ({ file, index }))
        .sort((a, b) => (coverageFileRank(b.file) - coverageFileRank(a.file)) || (a.index - b.index))
        .map((entry) => entry.file);
}

function slimCoverageFile(file) {
    return {
        fileName: boundStr(file?.fileName, 160),
        docId: file?.docId ?? null,
        reasonCode: file?.reasonCode ?? file?.code ?? null,
        truncated: file?.truncated === true,
        degraded: file?.degraded === true,
        ...(Number.isFinite(file?.pageCount) ? { pageCount: file.pageCount } : {}),
        ...(file?.docLane ? { docLane: file.docLane } : {}),
        ...(file?.entryTitle ? { entryTitle: boundStr(file.entryTitle, 140) } : {}),
        ...(file?.entryDate ? { entryDate: file.entryDate } : {}),
        ...(file?.entryDisplayId ? { entryDisplayId: file.entryDisplayId } : {}),
    };
}

function slimFailedFile(file) {
    return {
        fileName: boundStr(file?.fileName, 160),
        docId: file?.docId ?? null,
        code: file?.code ?? file?.reasonCode ?? null,
        ...(file?.reason ? { reason: boundStr(file.reason, 200) } : {}),
        ...(file?.docLane ? { docLane: file.docLane } : {}),
        ...(file?.entryTitle ? { entryTitle: boundStr(file.entryTitle, 140) } : {}),
        ...(file?.entryDate ? { entryDate: file.entryDate } : {}),
        ...(file?.entryDisplayId ? { entryDisplayId: file.entryDisplayId } : {}),
    };
}

function mapCoverageForArtifact(coverage) {
    if (!coverage || typeof coverage !== 'object') return coverage ?? null;
    const partialFiles = prioritizeCoverageFiles(Array.isArray(coverage.partialFiles) ? coverage.partialFiles : []);
    const failedFiles = Array.isArray(coverage.failedFiles) ? coverage.failedFiles : [];
    const gaps = Array.isArray(coverage.gaps) ? coverage.gaps : [];
    const truncatedFiles = partialFiles.filter((file) => file?.truncated === true);
    return {
        ...coverage,
        partialFilesTotal: partialFiles.length,
        failedFilesTotal: failedFiles.length,
        gapsTotal: gaps.length,
        truncatedCount: truncatedFiles.length,
        partialFiles: partialFiles.slice(0, MAX_ARTIFACT_COVERAGE_FILES).map(slimCoverageFile),
        truncatedFiles: truncatedFiles.slice(0, MAX_ARTIFACT_COVERAGE_FILES).map(slimCoverageFile),
        failedFiles: failedFiles.slice(0, MAX_ARTIFACT_COVERAGE_FILES).map(slimFailedFile),
        gaps: gaps.slice(0, MAX_ARTIFACT_COVERAGE_FILES).map((gap) => boundStr(gap, 200)),
    };
}

// #19 — when sourceDocuments exceed the cap, keep truncated/partial/failed
// documents ahead of routine entries so the catalog never silently drops them.
function prioritizeSourceDocuments(sourceDocuments, coverage) {
    const partialByDocId = new Map();
    for (const file of Array.isArray(coverage?.partialFiles) ? coverage.partialFiles : []) {
        if (file?.docId) partialByDocId.set(file.docId, file);
    }
    const failedDocIds = new Set(
        (Array.isArray(coverage?.failedFiles) ? coverage.failedFiles : [])
            .map((file) => file?.docId)
            .filter(Boolean),
    );
    const rankOf = (doc) => {
        const partial = doc?.docId ? partialByDocId.get(doc.docId) : null;
        if (partial?.truncated === true) return 3;
        if (partial) return 2;
        if (doc?.docId && failedDocIds.has(doc.docId)) return 2;
        if (doc?.reasonCode) return 1;
        return 0;
    };
    return sourceDocuments
        .map((doc, index) => ({ doc, index }))
        .sort((a, b) => (rankOf(b.doc) - rankOf(a.doc)) || (a.index - b.index))
        .map((entry) => entry.doc);
}

function mapCreditorDigest(digest) {
    if (!digest || typeof digest !== 'object') return digest ?? null;
    return {
        ...digest,
        topCreditors: Array.isArray(digest.topCreditors) ? digest.topCreditors.slice(0, 25) : [],
        byIsplatniRed: Array.isArray(digest.byIsplatniRed) ? digest.byIsplatniRed.slice(0, 10) : [],
        cessionChains: Array.isArray(digest.cessionChains) ? digest.cessionChains.slice(0, 20) : [],
    };
}

function mapClusterEvidencePackage(pkg) {
    if (!pkg || typeof pkg !== 'object') return pkg || null;
    const {
        chunks,
        factLedger,
        analyses,
        proceduralFlow,
        citationGraph,
        flows,
        reconciliation,
        entries,
        canonicalParties,
        documentLinks,
        sourceDocuments,
        coverage,
        creditorDigest,
        supersessionGraph,
        proceduralOutcomes,
        ...rest
    } = pkg;
    const mapped = { ...rest };
    if (Array.isArray(chunks) && chunks.length > 0) {
        mapped.chunkCount = chunks.length;
    }
    if (Array.isArray(factLedger)) {
        mapped.factLedgerCount = factLedger.length;
    }
    if (Array.isArray(analyses)) {
        const compact = analyses.length > 30;
        mapped.analysesCount = analyses.length;
        mapped.analyses = (analyses.length > 50 ? analyses.slice(0, 50) : analyses)
            .map((a) => slimAnalysisForArtifact(a, compact));
    }
    if (proceduralFlow && typeof proceduralFlow === 'object') {
        mapped.proceduralFlowSummary = {
            eventCount: Array.isArray(proceduralFlow.events) ? proceduralFlow.events.length : 0,
            chainCount: Array.isArray(proceduralFlow.chains) ? proceduralFlow.chains.length : 0,
        };
    }
    if (citationGraph && typeof citationGraph === 'object') {
        const nodes = Array.isArray(citationGraph.nodes) ? citationGraph.nodes : [];
        const edges = Array.isArray(citationGraph.edges) ? citationGraph.edges : [];
        mapped.citationGraph = edges.length > 50
            ? { nodeCount: nodes.length, edgeCount: edges.length }
            : citationGraph;
    }
    if (Array.isArray(entries)) {
        if (entries.length > MAX_ARTIFACT_ENTRIES) mapped.entryCount = entries.length;
        mapped.entries = entries.length > MAX_ARTIFACT_ENTRIES
            ? entries.slice(0, MAX_ARTIFACT_ENTRIES).map((e) => ({
                index: e.index ?? null,
                caseNumber: e.caseNumber ?? null,
                title: boundStr(e.title, 180),
                date: e.date ?? null,
                detailLink: e.detailLink ?? null,
                documentCount: e.documentCount ?? null,
            }))
            : entries.length > 20 ? entries.map((e) => ({
                index: e.index ?? null,
                caseNumber: e.caseNumber ?? null,
                title: boundStr(e.title, 180),
                date: e.date ?? null,
                detailLink: e.detailLink ?? null,
                documentCount: e.documentCount ?? null,
            })) : entries;
    }
    if (Array.isArray(documentLinks)) {
        if (documentLinks.length > MAX_ARTIFACT_DOCUMENT_LINKS) mapped.documentLinksCount = documentLinks.length;
        mapped.documentLinks = documentLinks.length <= 20
            ? documentLinks
            : documentLinks.slice(0, MAX_ARTIFACT_DOCUMENT_LINKS)
                .map((dl) => ({ id: dl.id ?? null, url: dl.url ?? null, text: boundStr(dl.text, 180) }));
    }
    if (Array.isArray(sourceDocuments)) {
        if (sourceDocuments.length > MAX_ARTIFACT_SOURCE_DOCUMENTS) mapped.sourceDocumentsCount = sourceDocuments.length;
        const partialByDocId = new Map();
        for (const file of Array.isArray(coverage?.partialFiles) ? coverage.partialFiles : []) {
            if (file?.docId) partialByDocId.set(file.docId, file);
        }
        mapped.sourceDocuments = prioritizeSourceDocuments(sourceDocuments, coverage)
            .slice(0, MAX_ARTIFACT_SOURCE_DOCUMENTS)
            .map((doc) => ({
                docId: doc.docId ?? null,
                fileName: boundStr(doc.fileName, 180),
                sourceEntryIndex: doc.sourceEntryIndex ?? null,
                entryDisplayId: doc.entryDisplayId ?? null,
                entryDate: doc.entryDate ?? null,
                ...(doc.entryTitle ? { entryTitle: boundStr(doc.entryTitle, 140) } : {}),
                pageCount: doc.pageCount ?? null,
                docClass: doc.docClass ?? null,
                docLane: doc.docLane ?? null,
                ...(partialByDocId.get(doc.docId)?.truncated === true ? { truncated: true } : {}),
                ...(partialByDocId.has(doc.docId) ? { degraded: true } : {}),
                reasonCode: doc.reasonCode ?? null,
            }));
    }
    if (coverage !== undefined) mapped.coverage = mapCoverageForArtifact(coverage);
    if (Array.isArray(canonicalParties)) {
        mapped.canonicalParties = canonicalParties.slice(0, MAX_ARTIFACT_PARTIES).map(slimPartyForArtifact);
    }
    if (supersessionGraph !== undefined) {
        mapped.supersessionGraph = slimSupersessionForArtifact(supersessionGraph);
    }
    if (proceduralOutcomes !== undefined) {
        mapped.proceduralOutcomes = slimProceduralOutcomesForArtifact(proceduralOutcomes);
    }
    if (flows !== undefined) {
        mapped.flows = slimFlowsForArtifact(flows);
    }
    if (reconciliation !== undefined) {
        mapped.reconciliation = slimReconciliationForArtifact(reconciliation);
    }
    return mapped;
}

function mapReportForArtifact(report) {
    if (!report || typeof report !== 'object') return report || null;
    const { verifiedFindings, conflicts, ...restReport } = report;
    const mapped = { ...restReport };
    if (Array.isArray(conflicts)) {
        mapped.conflicts = conflicts.slice(0, MAX_ARTIFACT_CONFLICTS).map(slimConflictForArtifact);
    }
    if (Array.isArray(mapped.findings)) {
        mapped.findings = mapped.findings.map((f) => ({
            ...f,
            citations: Array.isArray(f?.citations)
                ? f.citations.slice(0, 8).map((c) => {
                    if (!c || typeof c !== 'object') return c;
                    const { retrievedBy, ...restCit } = c;
                    return {
                        ...restCit,
                        ...(restCit.text ? { text: boundStr(restCit.text, 200) } : {}),
                        ...(Array.isArray(retrievedBy) && retrievedBy.length > 0
                            ? { retrievedBy: retrievedBy.slice(0, 1).map((r) => ({ queryId: r.queryId, queryText: boundStr(r.queryText, 100), score: r.score })) }
                            : {}),
                    };
                })
                : f?.citations,
        }));
    }
    if (mapped.meta && typeof mapped.meta === 'object') {
        const {
            flows,
            proceduralFlow,
            reconciliation,
            documentLinks,
            coverage,
            creditorDigest,
            proceduralOutcomes,
            retrieval,
            ...restMeta
        } = mapped.meta;
        mapped.meta = {
            ...restMeta,
            ...(retrieval ? { retrieval: slimRetrievalForArtifact(retrieval) } : {}),
            ...(flows ? { flowsCount: flows.count ?? (Array.isArray(flows.entries) ? flows.entries.length : 0) } : {}),
            ...(proceduralFlow ? { proceduralEventsCount: Array.isArray(proceduralFlow.events) ? proceduralFlow.events.length : 0 } : {}),
            ...(reconciliation ? { conflictsCount: Array.isArray(reconciliation.conflicts) ? reconciliation.conflicts.length : 0 } : {}),
        };
    }
    return mapped;
}

function buildCourtAnalysisPayload(finalResult) {
    const sanitizedComparativeAnalysis = sanitizeMarkdown(finalResult?.comparativeAnalysis || '');
    const evidencePackage = finalResult?.clusterEvidencePackage || null;
    const omitProcessedAnalysis = Array.isArray(evidencePackage?.sourceDocuments) || Boolean(evidencePackage?.coverage);
    const mapped = {
        processedCases: Array.isArray(finalResult?.processedCases)
            ? finalResult.processedCases.map((item) => mapProcessedCase(item, { omitAnalysis: omitProcessedAnalysis }))
            : [],
        comparativeAnalysis: sanitizedComparativeAnalysis,
        discoverySummary: finalResult?.discoverySummary || null,
        primaryCluster: finalResult?.primaryCluster || null,
        secondaryClusters: Array.isArray(finalResult?.secondaryClusters)
            ? finalResult.secondaryClusters
            : [],
        clusterEvidencePackage: mapClusterEvidencePackage(evidencePackage),
        report: mapReportForArtifact(finalResult?.report),
        reportError: finalResult?.reportError || null,
        usage: finalResult?.usage || null,
    };
    const canonicalParties = finalResult?.canonicalParties || evidencePackage?.canonicalParties;
    if (Array.isArray(canonicalParties)) mapped.canonicalParties = canonicalParties.slice(0, MAX_ARTIFACT_PARTIES).map(slimPartyForArtifact);
    const creditorDigest = finalResult?.creditorDigest || evidencePackage?.creditorDigest || finalResult?.report?.meta?.creditorDigest;
    if (creditorDigest) mapped.creditorDigest = mapCreditorDigest(creditorDigest);
    return mapped;
}

module.exports = {
    buildCourtAnalysisPayload,
    mapClusterEvidencePackage,
    mapCreditorDigest,
    mapReportForArtifact,
};
