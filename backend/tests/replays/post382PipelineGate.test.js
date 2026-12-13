'use strict';

/**
 * Post-382 End-to-End Pipeline Invariant Gate
 *
 * Exercises every Wave A–D hardening fix together offline across Phase 1 ->
 * Phase 2 -> SQLite v8 -> Phase 3/4 -> `inspect-run.js` diagnostics, and verifies
 * that `inspectRun` catches deliberately injected pre-hardening anomalies.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSqliteStore } = require('../../services/sqliteStore');
const { persistReasoningArtifacts } = require('../../court-analysis/pipeline');
const { summarizeExtraction, buildBatchDiagnostics } = require('../../court-analysis/extraction/documentAnalyzer');
const { formatTableRow } = require('../../court-analysis/extraction/pdfTableParser');
const { splitCroatianRuling, remapPageRangesForSplit } = require('../../court-analysis/extraction/rulingSplitter');
const { classifyDocLane, DOC_LANES } = require('../../court-analysis/extraction/docRouter');
const { buildAdaptiveSegments } = require('../../llm/tokenBudgetPolicy');
const { validateExtraction } = require('../../court-analysis/reasoning/schema/extractionSchema');
const { buildRetrievalChunks } = require('../../court-analysis/reasoning/retrieval/chunker');
const { resolveFactRetrievalChunkIds } = require('../../court-analysis/reasoning/retrieval/factChunkResolver');
const { applyGroundingToAnalysis } = require('../../court-analysis/reasoning/ledger/grounding');
const { buildClusterEvidencePackage, attachAnalysesToEvidencePackage } = require('../../court-analysis/reasoning/ledger/evidencePackage');
const { hydrateRiskProvenance } = require('../../court-analysis/reasoning/synthesis/cloysterInvestigator');
const { checkDigestClaimSupport } = require('../../court-analysis/reasoning/synthesis/verifier');
const { buildCourtAnalysisPayload } = require('../../http/courtAnalysisPayload');
const { inspectRun } = require('../../scripts/inspect-run');

describe('Post-382 end-to-end invariant gate & inspect-run diagnostics', () => {
    let tmpDir;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'post382-gate-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('summarizeExtraction & buildBatchDiagnostics group extraction observations cleanly', () => {
        const line = summarizeExtraction(
            { method: 'ocr', pages: 60, text: 'abc', truncated: true, error: null, fallbackError: null },
            {
                docId: '3e869add15c20000111122223333444455556666777788889999aaaabbbbcccc',
                docLane: DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING,
                docClass: 'scanned_full',
                ocrEngine: 'mistral-ocr',
                skippedPageRanges: [{ from: 41, to: 95 }],
                tableRows: 12,
                simHashOverlaps: 2,
            },
        );
        expect(line).toContain('method=ocr pages=60 chars=3 truncated=true');
        expect(line).toContain('docId=3e869add15c2');
        expect(line).toContain('lane=contract_or_substantive_filing');
        expect(line).toContain('class=scanned_full');
        expect(line).toContain('ocrEngine=mistral-ocr');
        expect(line).toContain('skippedPages=55');
        expect(line).toContain('tableRows=12');
        expect(line).toContain('simHashOverlaps=2');

        const diag = buildBatchDiagnostics([
            {
                docId: 'doc-trunc',
                docLane: DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING,
                docClass: 'scanned_full',
                truncated: true,
                skippedPageRanges: [{ from: 41, to: 95 }],
                retrievalChunks: [{ id: 'c1', metadata: { pageNumbers: [1] } }],
                aiResult: { amounts: [{ grounded: false }, { grounded: false }, { grounded: true }] },
            },
            {
                docId: 'doc-ruling-empty',
                docLane: DOC_LANES.COURT_RULING,
                docClass: 'digital_text',
                retrievalChunks: [{ id: 'c2', metadata: { pageNumbers: [] } }],
                pageOverlaps: [{ docId: 'doc-trunc', pageNumber: 1 }],
                analysisChunks: { total: 2, completed: 1, failed: 1 },
                aiResult: { _extractionGaps: [{ code: 'total-parts-mismatch' }] },
            },
            {
                docId: 'doc-zero-chunks',
                docLane: DOC_LANES.ADMIN_NOTICE,
                docClass: 'digital_text',
                adminFastPath: true,
                fromCache: true,
                retrievalChunks: [],
            },
        ]);

        expect(diag.totalDocs).toBe(3);
        expect(diag.adminFastPathDocs).toBe(1);
        expect(diag.intraRunDuplicates).toBe(1);
        expect(diag.anomalyGroups.ocr_truncated).toEqual({
            count: 1,
            sampleDocIds: ['doc-trunc'],
            totalSkippedPages: 55,
        });
        expect(diag.anomalyGroups.empty_page_numbers.count).toBe(1);
        expect(diag.anomalyGroups.zero_chunks.count).toBe(1);
        expect(diag.anomalyGroups.low_grounding.count).toBe(1);
        expect(diag.anomalyGroups.simhash_overlaps.count).toBe(1);
        expect(diag.anomalyGroups.chunk_failures.count).toBe(1);
        expect(diag.anomalyGroups.closure_mismatch.count).toBe(1);
    });

    test('clean Wave A–D pipeline produces 0 high-severity SQLite anomalies and passes inspectRun', async () => {
        const dbPath = path.join(tmpDir, 'gate-clean.db');
        const store = createSqliteStore({ dbPath });
        try {
            const run = await store.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });

            // 1. Phase 1 deterministic helpers on Kerum-like shapes
            const scheduleRowText = formatTableRow({
                rbr: '2',
                rowKind: 'line_item',
                creditor: 'Lager Bašić d.o.o.',
                oib: '49617677906',
                cells: [
                    { header: 'R.br.', value: '2.' },
                    { header: 'Vjerovnik', value: 'Lager Bašić d.o.o.' },
                    { header: 'OIB', value: '49617677906' },
                    { header: 'Utvrđeno (EUR)', value: '1.589,93' },
                ],
            });
            expect(scheduleRowText).toContain('1.589,93');

            const rulingRaw = [
                'Trgovački sud u Splitu\nPoslovni broj: St-2/2013-1214\n## RJEŠENJE\nI. Utvrđuje se tražbina Lager Bašić d.o.o., OIB 49617677906, u iznosu od 1.589,93 EUR.',
                'OBRAZLOŽENJE\nStečajna upraviteljica je ispitala tražbinu.',
            ].join('\n');
            const rulingPage1Len = rulingRaw.indexOf('OBRAZLOŽENJE') - 1;
            const rulingPageRangesRaw = [
                { pageNumber: 1, startIndex: 0, endIndex: rulingPage1Len },
                { pageNumber: 2, startIndex: rulingPage1Len + 1, endIndex: rulingRaw.length },
            ];
            const split = splitCroatianRuling(rulingRaw);
            const rulingPages = remapPageRangesForSplit(rulingRaw, rulingPageRangesRaw, split.text);
            const rulingSegs = buildAdaptiveSegments(split.text, {
                docId: 'doc-ruling-1214',
                pageRanges: rulingPages,
                pageCount: 2,
            });
            expect(rulingSegs.segments[0].sectionHint).toContain('IZREKA');
            expect(rulingSegs.segments[0].pageNumbers).toEqual([1, 2]);

            const rulingChunks = buildRetrievalChunks(split.text, { docId: 'doc-ruling-1214' }).map((c) => ({
                ...c,
                metadata: { ...c.metadata, pageNumbers: [1, 2] },
            }));
            const rulingExtracted = validateExtraction({
                caseNumber: 'St-2/2013-1214',
                decisionDate: '2026-05-19',
                summary: 'Utvrđena tražbina Lager Bašić d.o.o.',
                documentParties: [
                    { name: 'Lager Bašić d.o.o.', oib: '49617677906', role: 'vjerovnik', quote: 'Lager Bašić d.o.o., OIB 49617677906' },
                ],
                amounts: [{
                    description: 'Utvrđena tražbina',
                    amount: 1589.93,
                    currency: 'EUR',
                    amountRole: 'line_item',
                    recipientName: 'Lager Bašić d.o.o.',
                    recipientOib: '49617677906',
                    isplatniRed: 'II. viši isplatni red',
                    quote: 'iznosu od 1.589,93 EUR',
                }],
                proceduralEvents: [{
                    eventType: 'decision',
                    outcome: 'granted',
                    actScope: 'self_dispositive',
                    filingReference: 'St-2/2013-1214',
                    description: 'Utvrđena tražbina vjerovnika',
                    affectedParties: [{ name: 'Lager Bašić d.o.o.', oib: '49617677906', role: 'affected_party' }],
                    quote: 'Utvrđuje se tražbina Lager Bašić d.o.o., OIB 49617677906, u iznosu od 1.589,93 EUR.',
                }],
            }).value;
            resolveFactRetrievalChunkIds(rulingExtracted, rulingChunks, split.text);
            applyGroundingToAnalysis(rulingExtracted, split.text);

            // Cession contract with header-OIB corroboration + short operative quote
            const cessionText = 'COAST d.o.o., OIB 17660229327 (Cedent) i ŠPICA GRAĐENJE d.o.o., OIB 99722954184 (Cesionar). Cedent ustupa Cesionaru tražbinu od 27.682.562,91 EUR. Cesionar ima utvrđenu nepodmirenu tražbinu II. višeg isplatnog reda u iznosu od 27.682.562,91 EUR.';
            const cessionChunks = buildRetrievalChunks(cessionText, { docId: 'doc-cession-1153' }).map((c) => ({
                ...c,
                metadata: { ...c.metadata, pageNumbers: [1] },
            }));
            const cessionExtracted = validateExtraction({
                caseNumber: 'St-2/2013-1153',
                decisionDate: '2025-07-17',
                summary: 'Ugovor o ustupu tražbine Coast na Špica građenje.',
                documentParties: [
                    { name: 'COAST d.o.o.', oib: '17660229327', role: 'ustupitelj', quote: 'COAST d.o.o., OIB 17660229327' },
                    { name: 'ŠPICA GRAĐENJE d.o.o.', oib: '99722954184', role: 'cesionar', quote: 'ŠPICA GRAĐENJE d.o.o., OIB 99722954184' },
                ],
                amounts: [{
                    description: 'Utvrđena tražbina II. višeg isplatnog reda',
                    amount: 27682562.91,
                    currency: 'EUR',
                    amountRole: 'line_item',
                    recipientName: 'Cesionar (primatelj tražbina)',
                    recipientOib: '82023167977',
                    quote: 'ima utvrđenu nepodmirenu tražbinu II. višeg isplatnog reda u iznosu od 27.682.562,91 EUR',
                }],
                propertyFlow: [{
                    description: 'Ustup tražbine Coast -> Špica',
                    assetType: 'tražbina',
                    eventType: 'ustup',
                    transferor: 'COAST d.o.o.',
                    transferorOib: '17660229327',
                    transferee: 'ŠPICA GRAĐENJE d.o.o.',
                    transfereeOib: '99722954184',
                    value: 27682562.91,
                    currency: 'EUR',
                    quote: 'Cedent ustupa Cesionaru tražbinu od 27.682.562,91 EUR.',
                }],
            }).value;
            expect(cessionExtracted.amounts[0].recipientOib).toBeNull();
            expect(cessionExtracted.propertyFlow[0].transferorOib).toBe('17660229327');
            expect(cessionExtracted.propertyFlow[0].transfereeOib).toBe('99722954184');
            resolveFactRetrievalChunkIds(cessionExtracted, cessionChunks, cessionText);
            applyGroundingToAnalysis(cessionExtracted, cessionText);

            // Party submission reporting an appellate ruling must stay non-dispositive
            const podnesakText = 'Podnesak stečajne upraviteljice od 28. rujna 2026. godine kojim izvješćuje Trgovački sud u Splitu da je VTSRH Pž-2869/2026 ukinulo rješenje St-2/2013-1214.';
            expect(classifyDocLane({ fileName: 'Podnesak.pdf', page1Text: podnesakText })).toBe(DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING);
            const podnesakChunks = buildRetrievalChunks(podnesakText, { docId: 'doc-podnesak-1' }).map((c) => ({
                ...c,
                metadata: { ...c.metadata, pageNumbers: [1] },
            }));
            const podnesakExtracted = validateExtraction({
                caseNumber: 'St-2/2013-1220',
                summary: 'Očitovanje na rješenje VTSRH.',
                citedFilingReferences: [{ reference: 'St-2/2013-1214', actScope: 'reported_event', relation: 'reports' }],
                proceduralEvents: [{
                    eventType: 'appellate-decision',
                    outcome: 'overturned',
                    actScope: 'reported_event',
                    targetFilingReference: 'St-2/2013-1214',
                    description: 'Izvješće o odluci VTSRH',
                    affectedParties: [{ name: 'Lager Bašić d.o.o.', oib: '49617677906', role: 'affected_party' }],
                    quote: 'Pž-2869/2026 ukinulo rješenje St-2/2013-1214.',
                }],
            }).value;
            resolveFactRetrievalChunkIds(podnesakExtracted, podnesakChunks, podnesakText);
            applyGroundingToAnalysis(podnesakExtracted, podnesakText);

            // 2. Phase 2: Ontology & SQLite v8 persistence
            const basePkg = buildClusterEvidencePackage({
                query: '66124057408',
                discoverySummary: { reasoningClusterId: 'St-2/2013', recommendedPrimaryClusterId: 'St-2/2013' },
                clusterSummary: {
                    clusterId: 'St-2/2013',
                    primaryCaseNumber: 'St-2/2013',
                    participantNames: ['KERUM d.o.o. u stečaju'],
                    participantOibs: ['66124057408'],
                },
                cluster: {
                    clusterId: 'St-2/2013',
                    caseNumber: 'St-2/2013',
                    entries: [
                        { index: 0, date: '2026-09-28', title: 'Podnesak', documentLinks: [{ id: 'link-0', entryIndex: 0, text: 'Podnesak.pdf', url: 'https://e-oglasna.test/0' }] },
                        { index: 1, date: '2026-05-19', title: 'Rješenje', documentLinks: [{ id: 'link-1', entryIndex: 1, text: 'Rješenje.pdf', url: 'https://e-oglasna.test/1' }] },
                        { index: 2, date: '2025-07-17', title: 'Podnesak (USTUP TRAŽBINE)', documentLinks: [{ id: 'link-2', entryIndex: 2, text: 'Ugovor.pdf', url: 'https://e-oglasna.test/2' }] },
                    ],
                },
            });
            const enriched = attachAnalysesToEvidencePackage(basePkg, [{
                caseResult: { caseNumber: 'St-2/2013', participants: [{ name: 'KERUM d.o.o. u stečaju', oib: '66124057408', role: 'dužnik' }] },
                groupMetadata: { clusterId: 'St-2/2013', selectedForReasoning: true },
                analysis: {
                    coverage: { analyzed: 3, total: 3, failed: 0, partial: 0, coverageRatio: 1, complete: true, partialFiles: [], failedFiles: [] },
                    sourceDocuments: [
                        { docId: 'doc-ruling-1214', fileName: 'Rješenje.pdf', docLane: DOC_LANES.COURT_RULING, docClass: 'digital_text', pageCount: 2, sourceEntryIndex: 1, entryDate: '2026-05-19' },
                        { docId: 'doc-cession-1153', fileName: 'Ugovor.pdf', docLane: DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING, docClass: 'scanned_full', pageCount: 1, sourceEntryIndex: 2, entryDate: '2025-07-17' },
                        { docId: 'doc-podnesak-1', fileName: 'Podnesak.pdf', docLane: DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING, docClass: 'digital_text', pageCount: 1, sourceEntryIndex: 0, entryDate: '2026-09-28' },
                    ],
                    individualAnalyses: [
                        { docId: 'doc-ruling-1214', text: 'Rješenje.pdf', docLane: DOC_LANES.COURT_RULING, sourceEntryIndex: 1, entryDate: '2026-05-19', retrievalChunks: rulingChunks, aiResult: rulingExtracted },
                        { docId: 'doc-cession-1153', text: 'Ugovor.pdf', docLane: DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING, sourceEntryIndex: 2, entryDate: '2025-07-17', retrievalChunks: cessionChunks, aiResult: cessionExtracted },
                        { docId: 'doc-podnesak-1', text: 'Podnesak.pdf', docLane: DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING, sourceEntryIndex: 0, entryDate: '2026-09-28', retrievalChunks: podnesakChunks, aiResult: podnesakExtracted },
                    ],
                },
            }], 'St-2/2013');

            persistReasoningArtifacts({ runId: run.id, analysisStore: store, enrichedEvidencePackage: enriched });

            // 3. Phase 3/4: Verifier digest check + FTS5 risk provenance hydration + slim artifact
            const digestSupport = checkDigestClaimSupport({
                text: 'Lager Bašić d.o.o. ima ukupnu tražbinu od 1.589,93 EUR.',
            }, enriched);
            expect(digestSupport).toBeNull();

            const rawReport = {
                narrative: 'Sažetak postupka.',
                findings: [{ text: 'Tražbina Lager Bašić d.o.o. iznosi 1.589,93 EUR.', citations: [{ chunkId: rulingChunks[0].id }] }],
                conflicts: [{ kind: 'test', finding: 'Provjera ustupa Coast Špica 27.682.562,91 EUR' }],
                openQuestions: ['Koji je status tražbine Lager Bašić d.o.o.?'],
            };
            const hydratedReport = hydrateRiskProvenance(rawReport, { sqliteStore: store, runId: run.id });
            const slim = buildCourtAnalysisPayload({
                processedCases: [{
                    caseResult: { caseNumber: 'St-2/2013' },
                    groupMetadata: { clusterId: 'St-2/2013', selectedForReasoning: true },
                    analysis: { coverage: enriched.coverage },
                }],
                clusterEvidencePackage: enriched,
                report: hydratedReport,
            });
            await store.completeAnalysisRun({ analysisId: run.id, resultText: 'Sažetak postupka.', resultJson: slim });

            // 4. Read-only inspection verifies 0 high-severity anomalies across all layers
            const inspected = inspectRun({ runId: run.id, latest: false, dbPath });
            expect(inspected.resultJsonBytes).toBeLessThan(250000);
            expect(inspected.factChunkJoin.joinPercent).toBe(100);
            expect(inspected.diagnostics.chunkIntegrity).toMatchObject({
                emptyPageNumbersChunks: 0,
                courtRulingEmptyPageChunks: 0,
                docsWithZeroChunks: 0,
                orphanCrossDocFacts: 0,
                nullChunkIdFacts: 0,
            });
            expect(inspected.diagnostics.laneBreakdown.nullDocLaneFacts).toBe(0);
            expect(inspected.diagnostics.graphHealth.contradictoryEdgePairs).toBe(0);
            expect(inspected.diagnostics.graphHealth.proceduralOutcomeWithoutParties).toBe(0);
            expect(inspected.diagnostics.partyHealth.suspectedNonPartyLabels.count).toBe(0);
            expect(inspected.diagnostics.riskProvenance.conflictsWithChunkId).toBe(1);
            expect(inspected.diagnostics.riskProvenance.openQuestionsWithChunkId).toBe(1);
            expect(inspected.diagnostics.anomalySummary.filter((a) => a.severity === 'high' || a.severity === 'medium')).toEqual([]);
        } finally {
            store.close();
        }
    });

    test('inspectRun detects and groups injected pre-hardening anomalies accurately', async () => {
        const dbPath = path.join(tmpDir, 'gate-broken.db');
        const store = createSqliteStore({ dbPath });
        try {
            const run = await store.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });
            store.persistRunReasoningBundle({
                runId: run.id,
                supersession: {
                    documents: [
                        { docId: 'doc-ruling', trackKey: 'snapshot|unclassified|none|all', snapshot: { docLane: 'court_ruling' } },
                        { docId: 'doc-dup', trackKey: 'snapshot|unclassified|none|all', snapshot: { docLane: 'contract_or_substantive_filing' } },
                    ],
                    edges: [
                        { id: 'e1', fromDocId: 'doc-dup', toDocId: 'doc-ruling', type: 'amends', details: {} },
                        { id: 'e2', fromDocId: 'doc-dup', toDocId: 'doc-ruling', type: 'appeals', details: {} },
                    ],
                },
                chunks: [
                    { chunkId: 'chunk-ruling-1', docId: 'doc-ruling', pageNumbers: [], text: 'Rješenje tekst.' },
                ],
                facts: [
                    { id: 'f-orphan', kind: 'party', description: 'Stranka', docId: 'doc-dup', docLane: 'contract_or_substantive_filing', sourceChunkId: 'chunk-ruling-1', grounded: false },
                    { id: 'f-proc', kind: 'procedural_outcome', description: 'Odbija se', docId: 'doc-ruling', docLane: 'court_ruling', sourceChunkId: null, grounded: true },
                ],
                parties: [
                    { canonicalPartyId: 'name:rezerviranja', canonicalName: 'REZERVIRANJA', oib: null, factCount: 1 },
                ],
            });
            await store.completeAnalysisRun({
                analysisId: run.id,
                resultText: 'Broken',
                resultJson: {
                    report: {
                        findings: [],
                        conflicts: [{ kind: 'arithmetic', finding: 'No chunkId conflict' }],
                        openQuestions: ['Bare open question'],
                    },
                },
            });

            const inspected = inspectRun({ runId: run.id, latest: false, dbPath });
            const byCode = Object.fromEntries(inspected.diagnostics.anomalySummary.map((a) => [a.code, a]));
            expect(byCode.court_ruling_empty_page_chunks).toMatchObject({ severity: 'high', count: 1 });
            expect(byCode.orphan_cross_doc_facts).toMatchObject({ severity: 'high', count: 1 });
            expect(byCode.contradictory_edge_pairs).toMatchObject({ severity: 'high', count: 1 });
            expect(byCode.suspected_non_party_labels).toMatchObject({ severity: 'high', count: 1, samples: ['REZERVIRANJA'] });
            expect(byCode.docs_with_zero_chunks).toMatchObject({ severity: 'medium', count: 1 });
            expect(byCode.procedural_outcome_without_parties).toMatchObject({ severity: 'medium', count: 1 });
            expect(byCode.conflicts_missing_provenance).toMatchObject({ severity: 'medium', count: 1 });
            expect(byCode.open_questions_missing_provenance).toMatchObject({ severity: 'medium', count: 1 });
        } finally {
            store.close();
        }
    });
});
