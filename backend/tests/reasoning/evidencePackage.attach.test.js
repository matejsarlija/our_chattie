const {
    buildClusterEvidencePackage,
    attachAnalysesToEvidencePackage,
    validateClusterEvidencePackage,
} = require('../../court-analysis/reasoning/ledger/evidencePackage');
const { createSqliteStore } = require('../../services/sqliteStore');

const basePackage = () => ({
    packageType: 'ClusterEvidencePackage',
    schemaVersion: 1,
    reasoningScope: 'single-cluster',
    selectedClusterIds: ['St-1/2024'],
    clusterId: 'St-1/2024',
    primaryCaseNumber: 'St-1/2024',
    identity: { consistency: 'consistent', notes: [], participantNames: [], participantOibs: [] },
    discovery: { reasoningClusterId: 'St-1/2024', secondaryClusterIds: [] },
    selection: {},
    expansion: {},
    acquisition: {},
    entries: [],
    documentLinks: []
});

const chunkOf = (text, index) => ({
    id: `chunk-${index}`,
    text,
    metadata: { startIndex: index * 1000, endIndex: index * 1000 + text.length }
});

    test('persists supersession graph and uses its active frontier during reconciliation', async () => {
        const store = createSqliteStore({ dbPath: ':memory:' });
        try {
            const run = await store.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });
            const pkg = attachAnalysesToEvidencePackage(basePackage(), [{
                analysis: {
                    individualAnalyses: [
                        {
                            docId: 'schedule-base', text: 'Diobeni popis',
                            aiResult: {
                                caseNumber: 'St-2/2013',
                                proceduralEvents: [{ filingReference: 'St-2/2013-10' }],
                                amounts: [{ claimRegistryNumber: '198', description: 'Diobeni udio', amount: 1.23, currency: '%' }],
                            },
                        },
                        {
                            docId: 'schedule-correction', text: 'Ispravak Diobenog popisa',
                            aiResult: {
                                caseNumber: 'St-2/2013',
                                proceduralEvents: [{ filingReference: 'St-2/2013-11', targetFilingReference: 'St-2/2013-10' }],
                                amounts: [{ claimRegistryNumber: '198', description: 'Diobeni udio', amount: 1.2, currency: '%' }],
                            },
                        },
                    ],
                },
            }], null, { runId: run.id, analysisStore: store });
            const persisted = store.getSupersessionGraph({ runId: run.id });
            expect(persisted.documents).toHaveLength(2);
            expect(persisted.edges).toHaveLength(1);
            expect(persisted.edges[0].edge_type).toBe('amends');
            expect(persisted.revisionDiffs).toHaveLength(1);
            expect(pkg.supersessionGraph.activeFrontierDocIds).toEqual(['schedule-base']);
            expect(pkg.supersessionGraph.revisionDiffs[0].changeCount).toBe(1);
            expect(JSON.parse(persisted.currentState[0].state_json).snapshot.amounts[0].amount).toBe(1.2);
            expect(pkg.reconciliation.conflicts).toEqual([]);
        } finally {
            store.close();
        }
    });
describe('attachAnalysesToEvidencePackage — ground-truth chunk branch (Phase 0.1)', () => {
    test('collects chunks from successful analyses', () => {
        const pkg = attachAnalysesToEvidencePackage(basePackage(), [{
            analysis: {
                individualAnalyses: [
                    {
                        filePath: '/tmp/a.pdf',
                        text: 'uspjela-analiza.pdf',
                        aiResult: { caseNumber: 'St-1/2024', summary: 'Sažetak.', amounts: [] },
                        retrievalChunks: [chunkOf('Puni tekst prvog dokumenta o stečajnom postupku.', 0)]
                    }
                ]
            }
        }], null);

        expect(pkg.chunks).toHaveLength(1);
        expect(pkg.chunks[0].metadata).toEqual(expect.objectContaining({
            fileName: 'uspjela-analiza.pdf',
            caseNumber: 'St-1/2024'
        }));
    });

    test('keeps chunks from analysis-failures-with-extracted-text (Gap-2 branch)', () => {
        const pkg = attachAnalysesToEvidencePackage(basePackage(), [{
            analysis: {
                individualAnalyses: [
                    {
                        filePath: '/tmp/b.pdf',
                        text: 'kvota-neuspjela.pdf',
                        aiResult: null,
                        error: 'Dnevni limit AI analize je iscrpljen.',
                        retrievalChunks: [
                            chunkOf('Tekst dokumenta koji je OCR uspješno izvukao prije nego što je analiza pala.', 0),
                            chunkOf('Drugi odlomak s pravnim sadržajem o tražbinama vjerovnika i rokovima prijave.', 1)
                        ]
                    }
                ]
            }
        }], null);

        // The whole point: no aiResult, but the paid-for OCR text still grounds.
        expect(pkg.analyses).toHaveLength(0);
        expect(pkg.chunks).toHaveLength(2);
        expect(pkg.chunks[0].metadata.fileName).toBe('kvota-neuspjela.pdf');
        expect(pkg.coverage.failed).toBe(1);
    });

    test('marks successfully analyzed but truncated documents as partial coverage', () => {
        const pkg = attachAnalysesToEvidencePackage(basePackage(), [{
            analysis: {
                individualAnalyses: [{
                    filePath: '/tmp/partial.pdf',
                    text: 'partial.pdf',
                    extraction: {
                        method: 'ocr',
                        pages: 20,
                        chars: 8000,
                        truncated: true,
                        error: null,
                    },
                    truncated: true,
                    aiResult: {
                        caseNumber: 'St-1/2024',
                        summary: 'Djelomičan sažetak.',
                        documentParties: [{ name: 'ADRIA RIJEKA d.o.o.', oib: '08697489827', quote: 'OIB: 08697489827', grounded: true }],
                        amounts: [],
                        propertyFlow: [],
                    },
                }],
            },
        }], null);

        expect(pkg.analyses[0]).toEqual(expect.objectContaining({
            extraction: expect.objectContaining({ method: 'ocr', pages: 20, truncated: true }),
            truncated: true,
        }));
        expect(pkg.analyses[0].documentParties).toEqual([{
            name: 'ADRIA RIJEKA d.o.o.',
            oib: '08697489827',
            quote: 'OIB: 08697489827',
            grounded: true,
        }]);
        expect(pkg.coverage).toEqual(expect.objectContaining({
            analyzed: 1,
            failed: 0,
            partial: 1,
            complete: false,
        }));
        expect(pkg.coverage.gaps).toEqual(expect.arrayContaining([
            expect.stringContaining('partial.pdf'),
        ]));
    });

    test('items without extracted text contribute no chunks', () => {
        const pkg = attachAnalysesToEvidencePackage(basePackage(), [{
            analysis: {
                individualAnalyses: [
                    { filePath: '/tmp/c.pdf', text: 'prazan.pdf', aiResult: null, error: 'ocr-failed' }
                ]
            }
        }], null);

        expect(pkg.chunks).toEqual([]);
    });

    test('attaches deterministic reconciliation output for the synthesizer to seed', () => {
        const pkg = attachAnalysesToEvidencePackage(basePackage(), [{
            analysis: {
                individualAnalyses: [
                    {
                        filePath: '/tmp/d.pdf',
                        text: 'd.pdf',
                        aiResult: {
                            caseNumber: 'St-1/2024',
                            summary: 'Sažetak s iznosima.',
                            amounts: [
                                { description: 'Ukupno prijavljene tražbine', amount: 90000, currency: 'EUR' },
                                { description: 'Tražbina banke', amount: 84500, currency: 'EUR' }
                            ]
                        }
                    }
                ]
            }
        }], null);

        expect(pkg.reconciliation.conflicts).toHaveLength(0);
        // TR-1: the totals mismatch routes to extraction-validation warnings,
        // never to the user-facing question list the synthesizer seeds.
        expect(pkg.reconciliation.openQuestions).toHaveLength(0);
        expect(pkg.reconciliation.validationWarnings).toHaveLength(1);
        expect(pkg.reconciliation.validationWarnings[0]).toEqual(expect.objectContaining({
            check: 'total-vs-parts',
            kind: 'arithmetic',
        }));
        expect(validateClusterEvidencePackage(pkg).valid).toBe(true);
    });

    test('uses ledger rows for flows without collapsing money and property facts', () => {
        const pkg = attachAnalysesToEvidencePackage(basePackage(), [{
            analysis: {
                individualAnalyses: [{
                    filePath: '/tmp/sale.pdf',
                    text: 'sale.pdf',
                    contentHash: 'source-bytes-hash',
                    sourceEntryIndex: 4,
                    sourceDocumentLinkId: 'St-1/2024::entry-5::doc-1',
                    aiResult: {
                        caseNumber: 'St-1/2024', summary: 'Prodaja.',
                        amounts: [{ description: 'Kupoprodajna cijena', amount: 1000, currency: 'EUR' }],
                        propertyFlow: [{ description: 'Kupoprodajna cijena', assetType: 'nekretnina', value: 1000, currency: 'EUR' }]
                    }
                }]
            }
        }], null);

        expect(pkg.factLedger).toHaveLength(2);
        expect(pkg.flows.entries.filter((entry) => entry.kind === 'amount')).toHaveLength(1);
        expect(pkg.flows.entries.filter((entry) => entry.kind === 'property')).toHaveLength(1);
        expect(pkg.flows.entries[0].filings).toEqual(expect.arrayContaining([
            expect.objectContaining({ sourceDocumentLinkId: 'St-1/2024::entry-5::doc-1' })
        ]));
    });
});
    test('metadata procedural stubs cover every discovered entry without analyzed files', () => {
        const pkg = buildClusterEvidencePackage({
            cluster: {
                clusterId: 'St-2/2013',
                caseNumber: 'St-2/2013',
                entries: [
                    {
                        caseNumber: 'St-2/2013',
                        caseInfo: { title: 'Žalba od 02.06.2026.', court: 'Trgovački sud u Splitu' },
                        documentLinks: [{ text: 'Žalba.pdf P227P' }],
                    },
                    {
                        caseNumber: 'St-2/2013',
                        caseInfo: { title: 'Rješenje VTS RH broj Pž-188/2026-3 od 11.3.2026.' },
                        documentLinks: [{
                            text: 'Rješenje - odbijena žalba kao neosnovana - potvrđeno rješenje.pdf P558P',
                        }],
                    },
                ],
            },
            clusterSummary: { primaryCaseNumber: 'St-2/2013' },
            discoverySummary: {},
        });
        const attached = attachAnalysesToEvidencePackage(pkg, [], null);
        expect(attached.analyses).toHaveLength(0);
        expect(attached.entries).toHaveLength(2);
        expect(attached.coverage.proceduralMetadataEventCount).toBeGreaterThanOrEqual(2);
        expect(attached.proceduralFlow.coverage.metadataStubCount).toBe(attached.coverage.proceduralMetadataEventCount);
        expect(attached.proceduralFlow.chains.some((chain) => chain.status === 'upheld')).toBe(true);
    });

describe('attachAnalysesToEvidencePackage — TL-1 content-hash passthrough', () => {
    test('analysis records carry the document hash when the tool provides one', () => {
        const pkg = attachAnalysesToEvidencePackage(basePackage(), [{
            analysis: {
                individualAnalyses: [
                    {
                        filePath: '/tmp/a.pdf',
                        text: 'a.pdf',
                        contentHash: 'deadbeef',
                        aiResult: { caseNumber: 'St-1/2024', summary: 'Sažetak.', amounts: [] }
                    },
                    {
                        filePath: '/tmp/b.pdf',
                        text: 'b.pdf',
                        aiResult: { caseNumber: 'St-1/2024', summary: 'Bez hasha.', amounts: [] }
                    }
                ]
            }
        }], null);

        expect(pkg.analyses[0].contentHash).toBe('deadbeef');
        expect(pkg.analyses[1].contentHash).toBeUndefined();
    });
});

describe('attachAnalysesToEvidencePackage — structural entry-date fallback', () => {
    const packageWithEntry = () => ({
        ...basePackage(),
        entries: [
            {
                index: 0,
                caseNumber: 'St-1/2024',
                title: 'Podnesak bez datuma u tekstu',
                court: 'Trgovački sud u Zagrebu',
                date: '2023-05-17',
                detailLink: 'https://e-oglasna.pravosudje.hr/objave/entry-1',
                entryDisplayId: 'entry-1',
                participants: [],
                acquisition: { mode: 'search-window' },
                documentLinks: [
                    {
                        id: 'St-1/2024::entry-1::doc-1',
                        url: 'https://e-oglasna.pravosudje.hr/attachment/podnesak.pdf',
                        text: 'Podnesak.pdf',
                        entryIndex: 0,
                        entryTitle: 'Podnesak bez datuma u tekstu',
                        entryDisplayId: 'entry-1',
                        caseNumber: 'St-1/2024',
                        acquisition: { mode: 'search-window' },
                        sourceProvenance: null
                    }
                ]
            }
        ],
        documentLinks: [
            {
                id: 'St-1/2024::entry-1::doc-1',
                url: 'https://e-oglasna.pravosudje.hr/attachment/podnesak.pdf',
                text: 'Podnesak.pdf',
                entryIndex: 0,
                entryTitle: 'Podnesak bez datuma u tekstu',
                entryDisplayId: 'entry-1',
                caseNumber: 'St-1/2024',
                acquisition: { mode: 'search-window' },
                sourceProvenance: null
            }
        ]
    });

    test('falls back to the source entry date when decisionDate is null', () => {
        const pkg = attachAnalysesToEvidencePackage(packageWithEntry(), [{
            analysis: {
                individualAnalyses: [
                    {
                        filePath: '/tmp/podnesak.pdf',
                        text: 'Podnesak.pdf',
                        url: 'https://e-oglasna.pravosudje.hr/attachment/podnesak.pdf',
                        aiResult: {
                            caseNumber: 'St-1/2024',
                            decisionDate: null,
                            summary: 'Procesni podnesak bez datuma u tekstu.',
                            amounts: [],
                            propertyFlow: []
                        }
                    }
                ]
            }
        }], null);

        expect(pkg.analyses).toHaveLength(1);
        expect(pkg.analyses[0].decisionDate).toBe('2023-05-17');
    });

    test('never overwrites a real extracted decisionDate with the entry date', () => {
        const pkg = attachAnalysesToEvidencePackage(packageWithEntry(), [{
            analysis: {
                individualAnalyses: [
                    {
                        filePath: '/tmp/podnesak.pdf',
                        text: 'Podnesak.pdf',
                        url: 'https://e-oglasna.pravosudje.hr/attachment/podnesak.pdf',
                        aiResult: {
                            caseNumber: 'St-1/2024',
                            decisionDate: '2022-01-10',
                            summary: 'Podnesak s izričitim datumom.',
                            amounts: [],
                            propertyFlow: []
                        }
                    }
                ]
            }
        }], null);

        expect(pkg.analyses[0].decisionDate).toBe('2022-01-10');
    });

    test('money-flow and property-flow entries inherit the entry date when undated', () => {
        const pkg = attachAnalysesToEvidencePackage(packageWithEntry(), [{
            analysis: {
                individualAnalyses: [
                    {
                        filePath: '/tmp/podnesak.pdf',
                        text: 'Podnesak.pdf',
                        url: 'https://e-oglasna.pravosudje.hr/attachment/podnesak.pdf',
                        aiResult: {
                            caseNumber: 'St-1/2024',
                            decisionDate: null,
                            summary: 'Podnesak s iznosima bez datuma.',
                            amounts: [
                                { description: 'Sudska pristojba za podnesak', amount: 100, currency: 'EUR' }
                            ],
                            propertyFlow: [
                                {
                                    description: 'Tražbina vjerovnika prema dužniku iz podneska',
                                    assetType: 'tražbina',
                                    eventType: 'prijava',
                                    value: 5000,
                                    currency: 'EUR'
                                }
                            ]
                        }
                    }
                ]
            }
        }], null);

        expect(pkg.flows.entries.find((entry) => entry.kind === 'amount').date).toBe('2023-05-17');
        expect(pkg.flows.entries.find((entry) => entry.kind === 'property').date).toBe('2023-05-17');
    });

    test('explicit sourceEntryIndex resolves the entry without fuzzy matching', () => {
        const pkg = attachAnalysesToEvidencePackage(packageWithEntry(), [{
            analysis: {
                individualAnalyses: [
                    {
                        // No url/text overlap at all — only explicit provenance.
                        filePath: '/tmp/renamed-working-copy.pdf',
                        text: 'Preimenovana datoteka.pdf',
                        sourceEntryIndex: 0,
                        aiResult: {
                            caseNumber: 'St-1/2024',
                            decisionDate: null,
                            summary: 'Datoteka bez ikakvog podudaranja naziva.',
                            amounts: [],
                            propertyFlow: []
                        }
                    }
                ]
            }
        }], null);

        expect(pkg.analyses[0].decisionDate).toBe('2023-05-17');
        expect(pkg.analyses[0].sourceEntryIndex).toBe(0);
    });

    test('explicit sourceDocumentLinkId resolves via the package document link', () => {
        const pkg = attachAnalysesToEvidencePackage(packageWithEntry(), [{
            analysis: {
                individualAnalyses: [
                    {
                        filePath: '/tmp/renamed-working-copy.pdf',
                        text: 'Preimenovana datoteka.pdf',
                        sourceDocumentLinkId: 'St-1/2024::entry-1::doc-1',
                        aiResult: {
                            caseNumber: 'St-1/2024',
                            decisionDate: null,
                            summary: 'Datoteka s eksplicitnim id-jem veze.',
                            amounts: [],
                            propertyFlow: []
                        }
                    }
                ]
            }
        }], null);

        expect(pkg.analyses[0].decisionDate).toBe('2023-05-17');
        expect(pkg.analyses[0].sourceDocumentLinkId).toBe('St-1/2024::entry-1::doc-1');
    });
});
