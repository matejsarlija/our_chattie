const { buildCourtAnalysisPayload } = require('../http/courtAnalysisPayload');

describe('buildCourtAnalysisPayload', () => {
    test('preserves cluster-scoped discovery metadata while returning lean processed case data', () => {
        const finalResult = {
            processedCases: [
                {
                    caseResult: {
                        title: 'Predmet A',
                        caseNumber: 'ST-100/2023',
                        court: 'Trgovački sud u Splitu',
                        date: '15.03.2025',
                        detailLink: 'https://e-oglasna.pravosudje.hr/objave/128734',
                        participants: [{ name: 'KERUM d.o.o.', oib: '11111111111' }]
                    },
                    files: [
                        { url: 'https://example.test/doc-1.pdf', text: 'doc-1.pdf', filePath: '/tmp/doc-1.pdf' }
                    ],
                    analysis: {
                        individualAnalyses: [
                            {
                                text: 'doc-1.pdf',
                                aiResult: 'Nalaz',
                                error: null,
                                rawChunkCount: 4
                            }
                        ]
                    },
                    groupMetadata: {
                        clusterId: 'ST-100/2023',
                        entryCount: 3,
                        selectedForReasoning: true
                    }
                }
            ],
            comparativeAnalysis: '<p>Sažetak</p>',
            discoverySummary: {
                reasoningScope: 'single-cluster',
                reasoningClusterId: 'ST-100/2023',
                recommendedPrimaryClusterId: 'ST-100/2023',
                secondaryClusterIds: ['ST-200/2021'],
                clusters: [
                    { clusterId: 'ST-100/2023', selectedForReasoning: true },
                    { clusterId: 'ST-200/2021', selectedForReasoning: false }
                ]
            },
            primaryCluster: {
                clusterId: 'ST-100/2023',
                selectedForReasoning: true
            },
            secondaryClusters: [
                {
                    clusterId: 'ST-200/2021',
                    selectedForReasoning: false
                }
            ],
            clusterEvidencePackage: {
                packageType: 'ClusterEvidencePackage',
                clusterId: 'ST-100/2023',
                selectedClusterIds: ['ST-100/2023'],
                documentLinks: [
                    {
                        url: 'https://example.test/doc-1.pdf',
                        sourceProvenance: { acquisitionMode: 'search-window' }
                    }
                ]
            },
            report: {
                clusterId: 'ST-100/2023',
                primaryCaseNumber: 'ST-100/2023',
                findings: [
                    {
                        text: 'Nalaz',
                        confidence: 'medium',
                        citations: [{ sourceId: 'doc-1.pdf' }]
                    }
                ],
                timeline: [
                    {
                        date: '15.03.2025',
                        description: 'Objava (ST-100/2023)',
                        citations: [{ source: 'ST-100/2023:entry-1', text: 'Predmet A' }]
                    }
                ],
                meta: {
                    discoverySummaryRef: 'ST-100/2023'
                }
            }
        };

        const payload = buildCourtAnalysisPayload(finalResult);

        expect(payload.comparativeAnalysis).toBe('Sažetak');
        expect(payload.discoverySummary).toEqual(finalResult.discoverySummary);
        expect(payload.primaryCluster).toEqual(finalResult.primaryCluster);
        expect(payload.secondaryClusters).toEqual(finalResult.secondaryClusters);
        expect(payload.clusterEvidencePackage).toEqual(finalResult.clusterEvidencePackage);
        expect(payload.report).toEqual(finalResult.report);
        expect(payload.report.timeline).toEqual(finalResult.report.timeline);
        expect(payload.report.timeline[0]).toMatchObject({
            date: '15.03.2025',
            description: 'Objava (ST-100/2023)'
        });
        expect(payload.report.timeline[0].citations).toEqual([
            { source: 'ST-100/2023:entry-1', text: 'Predmet A' }
        ]);
        expect(payload.processedCases).toEqual([
            {
                caseResult: {
                    title: 'Predmet A',
                    caseNumber: 'ST-100/2023',
                    court: 'Trgovački sud u Splitu',
                    date: '15.03.2025',
                    detailLink: 'https://e-oglasna.pravosudje.hr/objave/128734',
                    entryDisplayId: '128734',
                    participants: [{ name: 'KERUM d.o.o.', oib: '11111111111' }]
                },
                files: [
                    { url: 'https://example.test/doc-1.pdf', text: 'doc-1.pdf' }
                ],
                analysis: {
                    individualAnalyses: [
                        {
                            fileName: 'doc-1.pdf',
                            error: null
                        }
                    ],
                    coverage: null
                },
                    groupMetadata: {
                        clusterId: 'ST-100/2023',
                        entryCount: 3,
                        selectedForReasoning: true
                }
            }
        ]);
    });

    test('handles missing optional fields without throwing', () => {
        const payload = buildCourtAnalysisPayload({
            processedCases: [],
            comparativeAnalysis: '',
            discoverySummary: null
        });

        expect(payload).toEqual({
            processedCases: [],
            comparativeAnalysis: '',
            discoverySummary: null,
            primaryCluster: null,
            secondaryClusters: [],
            clusterEvidencePackage: null,
            report: null,
            reportError: null,
            usage: null
        });
    });

    test('keeps reasoning payload cluster-scoped and excludes local file internals', () => {
        const payload = buildCourtAnalysisPayload({
            processedCases: [
                {
                    caseResult: {
                        caseNumber: 'ST-700/2024',
                        detailLink: 'https://e-oglasna.pravosudje.hr/objave/777'
                    },
                    files: [
                        {
                            url: 'https://example.test/st700.zip',
                            text: 'ST-700.zip',
                            filePath: '/tmp/private/ST-700.zip'
                        }
                    ],
                    analysis: {
                        individualAnalyses: [
                            {
                                text: 'ST-700.pdf',
                                aiResult: 'Nalaz',
                                error: null,
                                rawChunkCount: 15
                            }
                        ]
                    },
                    groupMetadata: {
                        clusterId: 'ST-700/2024',
                        selectedForReasoning: true,
                        expansionPlan: {
                            targetClusterId: 'ST-700/2024',
                            executable: true
                        }
                    }
                }
            ],
            comparativeAnalysis: 'Sažetak',
            discoverySummary: {
                reasoningScope: 'single-cluster',
                reasoningClusterId: 'ST-700/2024',
                secondaryClusterIds: ['ST-123/2026']
            },
            primaryCluster: { clusterId: 'ST-700/2024' },
            secondaryClusters: [{ clusterId: 'ST-123/2026' }],
            clusterEvidencePackage: {
                packageType: 'ClusterEvidencePackage',
                clusterId: 'ST-700/2024',
                selectedClusterIds: ['ST-700/2024'],
                discovery: {
                    secondaryClusterIds: ['ST-123/2026']
                },
                documentLinks: [
                    {
                        url: 'https://example.test/st700.zip',
                        sourceProvenance: {
                            acquisitionMode: 'search-window',
                            sourceCaseNumber: 'ST-700/2024'
                        }
                    }
                ]
            },
            report: { clusterId: 'ST-700/2024', findings: [] }
        });

        expect(payload.discoverySummary.reasoningScope).toBe('single-cluster');
        expect(payload.clusterEvidencePackage.selectedClusterIds).toEqual(['ST-700/2024']);
        expect(payload.clusterEvidencePackage.discovery.secondaryClusterIds).toEqual(['ST-123/2026']);
        expect(payload.clusterEvidencePackage.documentLinks[0].sourceProvenance).toEqual({
            acquisitionMode: 'search-window',
            sourceCaseNumber: 'ST-700/2024'
        });
        expect(payload.report.clusterId).toBe('ST-700/2024');
        expect(payload.processedCases).toHaveLength(1);
        expect(payload.processedCases[0].groupMetadata.expansionPlan).toEqual({
            targetClusterId: 'ST-700/2024',
            executable: true
        });
        expect(payload.processedCases[0].files).toEqual([
            { url: 'https://example.test/st700.zip', text: 'ST-700.zip' }
        ]);
        expect(payload.processedCases[0].files[0]).not.toHaveProperty('filePath');
        expect(payload.processedCases[0].analysis.individualAnalyses[0]).not.toHaveProperty('rawChunkCount');
    });
    test('omits duplicated raw analysis results so the initial detail artifact remains small', () => {
        const payload = buildCourtAnalysisPayload({
            processedCases: [{
                analysis: {
                    individualAnalyses: [{ text: 'large.pdf', aiResult: { raw: 'x'.repeat(600_000) } }],
                    coverage: { analyzed: 1, failed: 0 }
                }
            }],
            clusterEvidencePackage: { facts: [{ id: 'fact-1' }], chunks: [{ id: 'chunk-1', text: 'x'.repeat(600_000) }] },
            report: { summary: 'kept' },
            comparativeAnalysis: 'kept'
        });

        expect(payload.processedCases[0].analysis.individualAnalyses[0]).toEqual({ fileName: 'large.pdf', error: undefined });
        expect(payload.processedCases[0].analysis.coverage).toEqual({ analyzed: 1, failed: 0 });
        expect(payload.clusterEvidencePackage).toEqual({ facts: [{ id: 'fact-1' }], chunkCount: 1 });
        expect(payload.report).toEqual({ summary: 'kept' });
        expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThan(500 * 1024);
    });

    test('synthetic 100-entry clusterEvidencePackage strips factLedger and raw analysis arrays to stay strictly < 500 KB', () => {
        const analyses = Array.from({ length: 100 }, (_, i) => ({
            id: `doc-${i}`,
            docId: `hash-${i}`,
            fileName: `Podnesak-${i}.pdf`,
            caseNumber: 'ST-2/2013',
            decisionDate: '2025-01-10',
            decisionOutcome: 'granted',
            entryDate: '2025-01-10',
            sourceEntryIndex: i,
            sourceDocumentLinkId: `link-${i}`,
            extraction: { pages: 3, method: 'pdf-text' },
            summary: `Sažetak dokumenta ${i}.`,
            amounts: Array.from({ length: 10 }, (__, j) => ({ description: `Stavka ${j}`, amount: 1000 + j, currency: 'EUR', quote: 'x'.repeat(200) })),
            propertyFlow: Array.from({ length: 5 }, (__, j) => ({ description: `Nekretnina ${j}`, value: 50000, currency: 'EUR', quote: 'y'.repeat(200) })),
            documentParties: [{ name: 'KERUM d.o.o.', oib: '66124057408', role: 'DUŽNIK', quote: 'KERUM d.o.o.' }],
            proceduralEvents: [{ eventType: 'decision', outcome: 'granted', quote: 'Odlučeno' }],
            parties: [{ name: 'KERUM d.o.o.', oib: '66124057408' }],
        }));
        const factLedger = Array.from({ length: 1200 }, (_, i) => ({
            id: `fact-${i}`,
            kind: 'amount',
            description: `Fact ${i}`,
            quote: 'z'.repeat(300),
        }));
        const payload = buildCourtAnalysisPayload({
            processedCases: [],
            clusterEvidencePackage: {
                packageType: 'ClusterEvidencePackage',
                clusterId: 'ST-2/2013',
                canonicalParties: [{ canonicalPartyId: 'oib:66124057408', name: 'KERUM d.o.o.', oib: '66124057408' }],
                analyses,
                factLedger,
                chunks: [{ id: 'c1', text: 'chunk' }],
            },
        });

        expect(payload.clusterEvidencePackage.factLedger).toBeUndefined();
        expect(payload.clusterEvidencePackage.factLedgerCount).toBe(1200);
        expect(payload.clusterEvidencePackage.chunkCount).toBe(1);
        expect(payload.clusterEvidencePackage.canonicalParties).toHaveLength(1);
        expect(payload.clusterEvidencePackage.analyses[0]).toMatchObject({
            docId: 'hash-0',
            decisionOutcome: 'granted',
        });
        expect(payload.clusterEvidencePackage.analyses[0].amounts).toBeUndefined();
        expect(payload.clusterEvidencePackage.analyses[0].propertyFlow).toBeUndefined();
        expect(payload.clusterEvidencePackage.analyses[0].documentParties).toBeUndefined();
        expect(payload.clusterEvidencePackage.analyses[0].proceduralEvents).toBeUndefined();
        expect(payload.clusterEvidencePackage.analyses[0].parties).toBeUndefined();
        expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThan(500 * 1024);
    });

    test('100-entry / 4,600-flow / 382-conflict / large report.meta package serializes strictly < 500 KB', () => {
        const entries = Array.from({ length: 100 }, (_, i) => ({
            index: i,
            caseNumber: 'ST-2/2013',
            title: `Objava ${i}`,
            date: '2025-01-10',
            detailLink: `https://e-oglasna.pravosudje.hr/objave/${i}`,
            participants: Array.from({ length: 5 }, (__, p) => ({ name: `Party ${p}`, oib: '12345678901' })),
            proceduralEvents: Array.from({ length: 3 }, () => ({ description: 'P'.repeat(400) })),
        }));
        const flowEntries = Array.from({ length: 4600 }, (_, i) => ({
            id: `flow-${i}`,
            kind: 'amount',
            description: `Tražbina vjerovnika ${i}`,
            value: 1000 + i,
            valueEur: 1000 + i,
            currency: 'EUR',
            quote: 'Q'.repeat(300),
            quoteVariants: ['Q'.repeat(300)],
            filings: [{ analysisId: `doc-${i % 100}` }],
            grounded: true,
        }));
        const conflicts = Array.from({ length: 382 }, (_, i) => ({
            finding: `Odstupanje ${i}: ${'C'.repeat(200)}`,
            reason: `Razlog ${i}: ${'R'.repeat(200)}`,
            sources: ['doc-1', 'doc-2'],
            kind: 'arithmetic',
        }));
        const proceduralFlow = {
            events: Array.from({ length: 800 }, (_, i) => ({ id: `ev-${i}`, description: 'E'.repeat(500) })),
            chains: Array.from({ length: 200 }, (_, i) => ({ id: `ch-${i}`, events: ['E'.repeat(500)] })),
        };
        const flows = { count: 4600, entries: flowEntries, currencyTotals: { EUR: 1000000 }, hasFlows: true };
        const reconciliation = { conflicts, openQuestions: [], validationWarnings: [], valueChanges: [] };

        const payload = buildCourtAnalysisPayload({
            processedCases: [],
            clusterEvidencePackage: {
                packageType: 'ClusterEvidencePackage',
                clusterId: 'ST-2/2013',
                entries,
                flows,
                reconciliation,
                proceduralFlow,
                canonicalParties: Array.from({ length: 250 }, (_, i) => ({
                    canonicalPartyId: `oib:${10000000000 + i}`,
                    name: `Stranka ${i}`,
                })),
            },
            report: {
                schemaVersion: '1.0.0',
                generationMode: 'llm',
                narrative: 'Sažetak.',
                claims: [],
                findings: [{ text: 'Nalaz 1', confidence: 'high', citations: [] }],
                meta: {
                    clusterId: 'ST-2/2013',
                    flows,
                    proceduralFlow,
                    reconciliation,
                    documentLinks: Array.from({ length: 150 }, (_, i) => ({ id: `dl-${i}`, url: `https://example.test/${i}` })),
                },
            },
        });

        const bytes = Buffer.byteLength(JSON.stringify(payload));
        expect(bytes).toBeLessThan(500 * 1024);
        expect(payload.report.meta.flows).toBeUndefined();
        expect(payload.report.meta.proceduralFlow).toBeUndefined();
        expect(payload.report.meta.reconciliation).toBeUndefined();
        expect(payload.clusterEvidencePackage.proceduralFlow).toBeUndefined();
        expect(payload.clusterEvidencePackage.flows.count).toBe(4600);
        expect(payload.clusterEvidencePackage.flows.truncated).toBe(true);
        expect(payload.clusterEvidencePackage.reconciliation.totalConflicts).toBe(382);
    });
    test('caps catalog payload arrays, keeps full counts, and exposes top-level digest data', () => {
        const coverage = {
            analyzed: 100,
            failed: 63,
            partial: 40,
            total: 163,
            partialFiles: Array.from({ length: 40 }, (_, i) => ({ fileName: `partial-${i}.pdf`, degraded: true })),
            failedFiles: Array.from({ length: 63 }, (_, i) => ({ fileName: `failed-${i}.pdf`, code: 'failed' })),
            gaps: Array.from({ length: 40 }, (_, i) => `Gap ${i}`),
        };
        const creditorDigest = {
            topCreditors: Array.from({ length: 30 }, (_, i) => ({ creditor: `Party ${i}`, totalEur: i, claimCount: 1 })),
        };
        const payload = buildCourtAnalysisPayload({
            processedCases: [{
                analysis: {
                    individualAnalyses: Array.from({ length: 163 }, (_, i) => ({
                        text: `doc-${i}.pdf`,
                        aiResult: { raw: 'x'.repeat(5000) },
                    })),
                    coverage,
                },
            }],
            clusterEvidencePackage: {
                coverage,
                sourceDocuments: Array.from({ length: 163 }, (_, i) => ({ docId: `doc-${i}`, fileName: `doc-${i}.pdf` })),
                entries: Array.from({ length: 382 }, (_, i) => ({ index: i, title: `Entry ${i}`, participants: [{ name: 'repeated'.repeat(100) }] })),
                documentLinks: Array.from({ length: 163 }, (_, i) => ({ id: `link-${i}`, url: `https://example.test/${i}`, text: `link-${i}` })),
                canonicalParties: Array.from({ length: 65 }, (_, i) => ({ canonicalPartyId: `party-${i}`, name: `Party ${i}` })),
                factLedger: Array.from({ length: 9272 }, (_, i) => ({ id: `fact-${i}` })),
            },
            report: { meta: { creditorDigest } },
        });

        expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThan(500 * 1024);
        expect(payload.processedCases[0]).not.toHaveProperty('analysis');
        expect(payload.clusterEvidencePackage.entryCount).toBe(382);
        expect(payload.clusterEvidencePackage.entries).toHaveLength(60);
        expect(payload.clusterEvidencePackage.documentLinksCount).toBe(163);
        expect(payload.clusterEvidencePackage.documentLinks).toHaveLength(60);
        expect(payload.clusterEvidencePackage.sourceDocumentsCount).toBe(163);
        expect(payload.clusterEvidencePackage.sourceDocuments).toHaveLength(60);
        expect(payload.clusterEvidencePackage.coverage).toMatchObject({
            analyzed: 100,
            failed: 63,
            partial: 40,
            total: 163,
            partialFilesTotal: 40,
            failedFilesTotal: 63,
            gapsTotal: 40,
        });
        expect(payload.clusterEvidencePackage.coverage.partialFiles).toHaveLength(25);
        expect(payload.clusterEvidencePackage.coverage.failedFiles).toHaveLength(25);
        expect(payload.canonicalParties).toHaveLength(60);
        expect(payload.creditorDigest.topCreditors).toHaveLength(25);
        expect(payload.clusterEvidencePackage.factLedgerCount).toBe(9272);
    });

    test('slims 772-doc supersessionGraph, 1350 canonicalParties, conflict sources, and processedCases.files strictly < 300 KB', () => {
        const docs = Array.from({ length: 772 }, (_, i) => `doc-${i}`);
        const payload = buildCourtAnalysisPayload({
            processedCases: [{
                caseResult: { title: 'Kerum d.o.o.', caseNumber: 'ST-2/2013' },
                files: docs.map((d) => ({ url: `https://example.test/files/${d}`, text: `${d}.pdf`, filePath: `/tmp/${d}.pdf` })),
            }],
            clusterEvidencePackage: {
                clusterId: 'ST-2/2013',
                supersessionGraph: {
                    activeFrontierDocIds: docs.slice(0, 500),
                    edges: docs.slice(0, 150).map((d, i) => ({ id: `e-${i}`, fromDocId: d, toDocId: `prev-${d}`, type: 'supersedes' })),
                    revisionDiffs: docs.slice(0, 80).map((d, i) => ({ id: `diff-${i}`, docId: d, baseDocId: `prev-${d}`, summary: 'S'.repeat(600), changeCount: 3 })),
                    currentState: docs.slice(0, 300).map((d, i) => ({ trackKey: `track-${i}`, docId: d, activeDocIds: [d], amountRowCount: 5, propertyRowCount: 1 })),
                },
                canonicalParties: Array.from({ length: 1350 }, (_, i) => ({
                    canonicalPartyId: `oib:${10000000000 + i}`,
                    canonicalName: `Vjerovnik ${i} d.o.o.`,
                    oib: String(10000000000 + i),
                    roles: ['vjerovnik', 'razlucni_vjerovnik', 'stecajni_vjerovnik', 'primatelj', 'extra1', 'extra2', 'extra3'],
                    aliases: Array.from({ length: 10 }, (__, a) => `Alias ${i}-${a} ${'A'.repeat(40)}`),
                    activeClaimTotalEur: 1000 + i,
                    factCount: 5,
                })),
                reconciliation: {
                    conflicts: Array.from({ length: 40 }, (_, i) => ({
                        finding: `Razlika ${i}`,
                        reason: 'Detalji '.repeat(20),
                        sources: Array.from({ length: 12 }, (__, s) => ({
                            id: `src-${s}`,
                            docId: `doc-${s}`,
                            fileName: `Doc_${s}.pdf`,
                            quote: 'Q'.repeat(400),
                            raw: { huge: 'X'.repeat(500) },
                        })),
                    })),
                },
            },
        });

        const bytes = Buffer.byteLength(JSON.stringify(payload));
        expect(bytes).toBeLessThan(300 * 1024);
        expect(payload.processedCases[0].files).toHaveLength(60);
        expect(payload.processedCases[0].filesCount).toBe(772);
        expect(payload.canonicalParties).toHaveLength(60);
        expect(payload.canonicalParties[0].aliases).toHaveLength(4);
        expect(payload.clusterEvidencePackage.supersessionGraph.activeFrontierCount).toBe(500);
        expect(payload.clusterEvidencePackage.supersessionGraph.activeFrontierDocIds).toHaveLength(60);
        expect(payload.clusterEvidencePackage.reconciliation.conflicts[0].sources[0].raw).toBeUndefined();
    });
});
