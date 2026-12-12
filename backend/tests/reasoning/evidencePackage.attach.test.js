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
            expect(store.getSupersessionGraph({ runId: run.id }).documents).toHaveLength(0);
            expect(pkg.supersessionPayload.documents).toHaveLength(2);
            store.persistSupersessionGraph({ runId: run.id, ...pkg.supersessionPayload });
            const persisted = store.getSupersessionGraph({ runId: run.id });
            expect(persisted.documents).toHaveLength(2);
            expect(persisted.edges).toHaveLength(1);
            expect(persisted.edges[0].edge_type).toBe('amends');
            expect(persisted.revisionDiffs).toHaveLength(1);
            expect(pkg.supersessionGraph.activeFrontierDocIds).toEqual(['schedule-base']);
            expect(pkg.supersessionGraph.revisionDiffs[0].changeCount).toBe(1);
            expect(JSON.parse(persisted.currentState[0].state_json).amountRowCount).toBe(1);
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

    test('assembles 700-doc / 14000-fact Stage-3 reconciliation under 3000ms, converts HRK->EUR, and deduplicates creditor totals', () => {
        const individualAnalyses = [];
        for (let i = 0; i < 700; i += 1) {
            const amounts = [];
            for (let j = 0; j < 20; j += 1) {
                if (i < 5 && j === 0) {
                    // Repeated HRK 753.45 -> 100 EUR claim for the same creditor across 5 snapshots
                    amounts.push({
                        description: 'Tražbina vjerovnika Alfa d.o.o.',
                        payerName: 'Kerum d.o.o.',
                        payerOib: '66124057408',
                        recipientName: 'Alfa d.o.o.',
                        recipientOib: '12345678903',
                        amount: 753.45,
                        currency: 'HRK',
                        amountRole: 'line_item',
                        isplatniRed: 'I. viši isplatni red',
                    });
                } else if (i === 0 && j === 1) {
                    amounts.push({
                        description: 'UKUPNO I. VIŠI ISPLATNI RED',
                        recipientName: 'UKUPNO I. VIŠI ISPLATNI RED',
                        amount: 999999,
                        currency: 'EUR',
                        amountRole: 'line_item',
                    });
                } else {
                    amounts.push({
                        description: `Stavka ${j} za vjerovnika ${(i * 20 + j) % 80}`,
                        payerName: 'Kerum d.o.o.',
                        payerOib: '66124057408',
                        recipientName: `Vjerovnik ${(i * 20 + j) % 80} d.o.o.`,
                        amount: 100 + j,
                        currency: 'EUR',
                        amountRole: 'line_item',
                    });
                }
            }
            individualAnalyses.push({
                docId: `doc-scale-${i}`,
                filePath: `/tmp/doc-${i}.pdf`,
                text: `Popis_${i}.pdf`,
                sourceEntryIndex: i,
                aiResult: {
                    caseNumber: '4 St-2/2013',
                    decisionDate: '2024-01-15',
                    summary: `Sažetak ${i}`,
                    documentParties: [
                        { name: 'Kerum d.o.o.', oib: '66124057408', role: 'dužnik' },
                        { name: 'Alfa d.o.o.', oib: '12345678903', role: 'vjerovnik' },
                    ],
                    amounts,
                    propertyFlow: [],
                    proceduralEvents: [],
                },
            });
        }

        const startedAt = Date.now();
        const pkg = attachAnalysesToEvidencePackage({
            ...basePackage(),
            primaryCaseNumber: '4 St-2/2013',
            identity: { consistency: 'consistent', notes: [], participantNames: ['Kerum d.o.o.'], participantOibs: ['66124057408'] },
        }, [{ analysis: { individualAnalyses } }], null);
        const elapsedMs = Date.now() - startedAt;

        expect(elapsedMs).toBeLessThan(15000);
        expect(pkg.factLedger.length).toBeGreaterThanOrEqual(14000);

        const debtor = pkg.canonicalParties.find((p) => p.oib === '66124057408');
        expect(debtor).toBeDefined();
        expect(debtor.activeClaimTotalEur).toBe(0);

        const ukupnoParty = pkg.canonicalParties.find((p) => /ukupno/i.test(p.canonicalName));
        expect(ukupnoParty).toBeUndefined();

        const alfa = pkg.canonicalParties.find((p) => p.oib === '12345678903');
        expect(alfa).toBeDefined();
        expect(alfa.activeClaimTotalEur).toBeCloseTo(100, 1);
    });

    test('propagates docLane and entryTitle onto analyses and excludes superseded docs, non-claim roles, and null-resolved parties from activeClaimTotalEur', async () => {
        const store = createSqliteStore({ dbPath: ':memory:' });
        try {
            const run = await store.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });
            const pkg = attachAnalysesToEvidencePackage({
                ...basePackage(),
                entries: [
                    { index: 0, caseNumber: 'St-1/2024', title: 'Prvi diobeni popis', date: '2024-01-10', documentLinks: [] },
                    { index: 1, caseNumber: 'St-1/2024', title: 'Novi diobeni popis', date: '2024-03-15', documentLinks: [] },
                ],
            }, [{
                analysis: {
                    individualAnalyses: [
                        {
                            docId: 'old-schedule',
                            text: 'Diobeni popis.pdf',
                            sourceEntryIndex: 0,
                            docLane: 'creditor_schedule',
                            aiResult: {
                                caseNumber: 'St-1/2024',
                                proceduralEvents: [{ filingReference: 'St-1/2024-10' }],
                                amounts: [
                                    {
                                        description: 'Stara tražbina Alfa',
                                        recipientName: 'Alfa d.o.o.',
                                        recipientOib: '12345678903',
                                        amount: 90000,
                                        currency: 'EUR',
                                        amountRole: 'line_item',
                                    },
                                ],
                            },
                        },
                        {
                            docId: 'new-schedule',
                            text: 'Novi diobeni popis.pdf',
                            sourceEntryIndex: 1,
                            extraction: { docLane: 'creditor_schedule' },
                            aiResult: {
                                caseNumber: 'St-1/2024',
                                proceduralEvents: [{ eventType: 'superseded', filingReference: 'St-1/2024-20', targetFilingReference: 'St-1/2024-10' }],
                                amounts: [
                                    {
                                        description: 'Aktivna tražbina Alfa',
                                        recipientName: 'Alfa d.o.o.',
                                        recipientOib: '12345678903',
                                        amount: 1000,
                                        currency: 'EUR',
                                        amountRole: 'line_item',
                                    },
                                    {
                                        description: 'Ukupno za Alfa',
                                        recipientName: 'Alfa d.o.o.',
                                        recipientOib: '12345678903',
                                        amount: 50000,
                                        currency: 'EUR',
                                        amountRole: 'total',
                                    },
                                    {
                                        description: 'Međuzbroj za Alfa',
                                        recipientName: 'Alfa d.o.o.',
                                        recipientOib: '12345678903',
                                        amount: 20000,
                                        currency: 'EUR',
                                        amountRole: 'subtotal',
                                    },
                                    {
                                        description: 'Trošak za Alfa',
                                        recipientName: 'Alfa d.o.o.',
                                        recipientOib: '12345678903',
                                        amount: 300,
                                        currency: 'EUR',
                                        amountRole: 'cost',
                                    },
                                    {
                                        description: 'Pristojba za Alfa',
                                        recipientName: 'Alfa d.o.o.',
                                        recipientOib: '12345678903',
                                        amount: 50,
                                        currency: 'EUR',
                                        amountRole: 'fee',
                                    },
                                    {
                                        description: 'Nepoznati kupac',
                                        recipientName: 'kupac',
                                        amount: 88888,
                                        currency: 'EUR',
                                        amountRole: 'line_item',
                                    },
                                ],
                            },
                        },
                    ],
                },
            }], null, { runId: run.id, analysisStore: store });

            expect(pkg.analyses[0]).toMatchObject({ docLane: 'creditor_schedule', entryTitle: 'Prvi diobeni popis' });
            expect(pkg.analyses[1]).toMatchObject({ docLane: 'creditor_schedule', entryTitle: 'Novi diobeni popis' });
            expect(store.getSupersessionGraph({ runId: run.id }).documents).toHaveLength(0);
            store.persistSupersessionGraph({ runId: run.id, ...pkg.supersessionPayload });
            const persisted = store.getSupersessionGraph({ runId: run.id });
            const persistedNewDoc = persisted.documents.find((d) => d.doc_id === 'new-schedule');
            const persistedOldDoc = persisted.documents.find((d) => d.doc_id === 'old-schedule');
            expect(JSON.parse(persistedOldDoc.snapshot_json).docLane).toBe('creditor_schedule');
            expect(JSON.parse(persistedOldDoc.snapshot_json).entryTitle).toBe('Prvi diobeni popis');
            expect(JSON.parse(persistedNewDoc.snapshot_json).docLane).toBe('creditor_schedule');
            expect(JSON.parse(persistedNewDoc.snapshot_json).entryTitle).toBe('Novi diobeni popis');

            const alfa = pkg.canonicalParties.find((p) => p.oib === '12345678903');
            expect(alfa).toBeDefined();
            expect(alfa.activeClaimTotalEur).toBe(1000);
            expect(pkg.canonicalParties.find((p) => p.normalizedName === 'kupac')).toBeUndefined();
        } finally {
            store.close();
        }
    });

    test('deduplicates identical dual HRK+EUR or repeated cent amounts within the same doc for activeClaimTotalEur', () => {
        const pkg = attachAnalysesToEvidencePackage(basePackage(), [{
            analysis: {
                individualAnalyses: [{
                    docId: 'dual-doc-1',
                    text: 'Diobeni popis.pdf',
                    sourceEntryIndex: 0,
                    docLane: 'creditor_schedule',
                    aiResult: {
                        caseNumber: 'St-1/2024',
                        amounts: [
                            { description: 'Tražbina HRK', recipientName: 'ADRIA RESORTS d.o.o.', recipientOib: '16582230172', amount: 495444849.67, currency: 'HRK', amountRole: 'line_item' },
                            { description: 'Tražbina EUR', recipientName: 'ADRIA RESORTS d.o.o.', recipientOib: '16582230172', amount: 65756831.86, currency: 'EUR', amountRole: 'line_item' },
                        ],
                    },
                }],
            },
        }], null);

        const adria = pkg.canonicalParties.find((p) => p.oib === '16582230172');
        expect(adria.activeClaimTotalEur).toBe(65756831.86);
    });

    test('amount-assisted consolidation merges 1-fact OIB-less OCR duplicate into OIB party and updates factLedger IDs', () => {
        const pkg = attachAnalysesToEvidencePackage(basePackage(), [{
            analysis: {
                individualAnalyses: [
                    {
                        docId: 'doc-a1',
                        text: 'Popis 1.pdf',
                        sourceEntryIndex: 0,
                        docLane: 'creditor_schedule',
                        aiResult: {
                            caseNumber: 'St-1/2024',
                            amounts: [
                                { description: 'Tražbina 1', recipientName: 'ADRIA RESORTS d.o.o.', recipientOib: '16582230172', amount: 12345.67, currency: 'EUR', amountRole: 'line_item' },
                            ],
                        },
                    },
                    {
                        docId: 'doc-a2',
                        text: 'Popis 2.pdf',
                        sourceEntryIndex: 1,
                        docLane: 'creditor_schedule',
                        aiResult: {
                            caseNumber: 'St-1/2024',
                            amounts: [
                                { description: 'Tražbina 2', recipientName: 'AXRIA R3SORTS d.o.o.', recipientOib: null, amount: 12345.67, currency: 'EUR', amountRole: 'line_item' },
                            ],
                        },
                    },
                ],
            },
        }], null);

        expect(pkg.canonicalParties).toHaveLength(1);
        expect(pkg.canonicalParties[0].canonicalPartyId).toBe('oib:16582230172');
        expect(pkg.canonicalParties[0].aliases).toEqual(expect.arrayContaining(['ADRIA RESORTS d.o.o.', 'AXRIA R3SORTS d.o.o.']));
        expect(pkg.factLedger.every((f) => f.canonicalPartyId === 'oib:16582230172')).toBe(true);
        expect(pkg.factLedger.every((f) => f.parties?.recipientCanonicalPartyId === 'oib:16582230172')).toBe(true);
    });
});

describe('Wave C #13: entryDate preservation and overlay provenance in the attached package', () => {
    test('analysis keeps authoritative entryDate next to LLM decisionDate and the graph documents expose both', () => {
        const pkg = attachAnalysesToEvidencePackage({
            packageType: 'ClusterEvidencePackage',
            schemaVersion: 1,
            reasoningScope: 'single-cluster',
            selectedClusterIds: ['St-2/2013'],
            clusterId: 'St-2/2013',
            entries: [{ index: 0, caseNumber: 'St-2/2013', date: '2025-10-14', documentLinks: [{ id: 'l1', url: 'u1', text: 'Završni račun.pdf', entryIndex: 0 }] }],
            documentLinks: [{ id: 'l1', url: 'u1', text: 'Završni račun.pdf', entryIndex: 0, caseNumber: 'St-2/2013' }],
        }, [{
            analysis: {
                individualAnalyses: [{
                    docId: 'doc-zr', text: 'Završni račun.pdf', filePath: '/tmp/zr.pdf', url: 'u1',
                    sourceDocumentLinkId: 'l1', sourceEntryIndex: 0, docLane: 'creditor_schedule',
                    aiResult: {
                        caseNumber: 'St-2/2013', decisionDate: '2022-01-27', summary: 'Završni račun.',
                        amounts: [], propertyFlow: [], proceduralEvents: [],
                    },
                }],
            },
        }], null);
        expect(pkg.analyses[0].entryDate).toBe('2025-10-14');
        expect(pkg.analyses[0].decisionDate).toBe('2022-01-27');
        const doc = pkg.supersessionPayload.documents.find((d) => d.docId === 'doc-zr');
        expect(doc.entryDate).toBe('2025-10-14');
        expect(doc.decisionDate).toBe('2022-01-27');
    });

    test('amends overlay rows in the ledger carry patchedFromDocId provenance (#13)', () => {
        const pkg = attachAnalysesToEvidencePackage(basePackage(), [{
            analysis: {
                individualAnalyses: [
                    {
                        docId: 'base-doc', text: 'Diobeni popis.pdf',
                        aiResult: {
                            caseNumber: 'St-1/2024',
                            proceduralEvents: [{ filingReference: 'St-1/2024-10' }],
                            amounts: [{ claimRegistryNumber: '5', description: 'Tražbina', amount: 100, currency: 'EUR', sourceChunkId: 'chunk-base' }],
                        },
                    },
                    {
                        docId: 'patch-doc', text: 'Ispravak.pdf',
                        aiResult: {
                            caseNumber: 'St-1/2024',
                            proceduralEvents: [{ filingReference: 'St-1/2024-11', targetFilingReference: 'St-1/2024-10' }],
                            amounts: [{ claimRegistryNumber: '5', description: 'Tražbina', amount: 120, currency: 'EUR', sourceChunkId: 'chunk-patch' }],
                        },
                    },
                ],
            },
        }], null);
        const amendsEdge = pkg.supersessionPayload.edges.find((e) => e.type === 'amends');
        expect(amendsEdge).toBeTruthy();
        expect(amendsEdge.fromDocId).toBe('patch-doc');
        expect(amendsEdge.toDocId).toBe('base-doc');
        const baseFact = pkg.factLedger.find((f) => f.kind === 'amount' && f.claimRegistryNumber === '5');
        expect(baseFact.value).toBe(120);
        expect(baseFact.patchedFromDocId).toBe('patch-doc');
        expect(baseFact.sourceDocId).toBe('patch-doc');
        expect(baseFact.sourceChunkId).toBe('chunk-patch');
    });
});
