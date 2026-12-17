const { buildFactLedger, dedupeLedgerRows, docIdentity } = require('../../court-analysis/reasoning/ledger/factLedger');

function distributionAnalysis(id, fileName, rows, { contentHash = `hash-${id}` } = {}) {
    return {
        id,
        fileName,
        caseNumber: 'ST-2/2013',
        sourceEntryIndex: 0,
        sourceDocumentLinkId: `${id}::doc-1`,
        contentHash,
        amounts: rows,
        propertyFlow: []
    };
}

const REGISTER_ROWS = [
    {
        description: 'Tražbina vjerovnika A d.o.o., redni broj 106',
        amount: 84500,
        currency: 'EUR',
        amountRole: 'line_item',
        claimRegistryNumber: '106',
        isplatniRed: 'drugi viši isplatni red',
        quote: 'Redni broj 106 | Tražbina vjerovnika A d.o.o. | 84.500,00 EUR'
    },
    {
        description: 'Tražbina vjerovnika B d.o.o., redni broj 107',
        amount: 12000,
        currency: 'EUR',
        amountRole: 'line_item',
        claimRegistryNumber: '107',
        quote: 'Redni broj 107 | Tražbina vjerovnika B d.o.o. | 12.000,00 EUR'
    },
    {
        description: 'Ukupno prijavljene tražbine',
        amount: 96500,
        currency: 'EUR',
        amountRole: 'total',
        quote: 'Ukupno prijavljene tražbine | 96.500,00 EUR'
    }
];

describe('buildFactLedger (TL-1)', () => {
    test('distribution-table analysis becomes one row per extracted item with roles and quotes', () => {
        const rows = buildFactLedger([distributionAnalysis('a-1', 'popis.pdf', REGISTER_ROWS)]);

        expect(rows).toHaveLength(3);
        expect(rows.map((r) => r.kind)).toEqual(['amount', 'amount', 'amount']);
        expect(rows[0]).toEqual(expect.objectContaining({
            description: 'Tražbina vjerovnika A d.o.o., redni broj 106',
            value: 84500,
            currency: 'EUR',
            amountRole: 'line_item',
            claimRegistryNumber: '106',
            isplatniRed: 'drugi viši isplatni red',
            quote: expect.stringContaining('Redni broj 106'),
            page: null
        }));
        expect(rows[2].amountRole).toBe('total');
        // Document identity travels on every row.
        for (const row of rows) {
            expect(row.doc).toEqual(expect.objectContaining({
                analysisId: 'a-1',
                fileName: 'popis.pdf',
                contentHash: 'hash-a-1'
            }));
            expect(row.filings).toEqual([expect.objectContaining({ analysisId: 'a-1' })]);
        }
    });

    test('procedural event fields survive on rows that carry them', () => {
        const rows = buildFactLedger([{
            ...distributionAnalysis('a-2', 'ustup.pdf', []),
            propertyFlow: [{
                description: 'Ustup tražbine',
                assetType: 'tražbina',
                eventType: 'ustup',
                legalEffect: 'modifies',
                references: ['St-2/2013-1196-1'],
                relationshipBasis: 'explicit_text',
                transferor: 'A',
                transferee: 'B',
                quote: 'ustupam tražbinu'
            }]
        }]);

        expect(rows).toHaveLength(1);
        expect(rows[0]).toEqual(expect.objectContaining({
            kind: 'property',
            eventType: 'ustup',
            legalEffect: 'modifies',
            references: ['St-2/2013-1196-1'],
            relationshipBasis: 'explicit_text'
        }));
    });

    test('non-object items are skipped, never crash the ledger', () => {
        expect(buildFactLedger(null)).toEqual([]);
        expect(buildFactLedger([{ id: 'x', amounts: ['nope', null, 42], propertyFlow: null }])).toEqual([]);
    });

    test('docIdentity degrades safely on legacy analyses', () => {
        expect(docIdentity(null)).toEqual(expect.objectContaining({ contentHash: null }));
        expect(docIdentity({ id: 'a' }).sourceEntryIndex).toBeNull();
    });
    test('exact amount/property echoes share a cross-category fact id without being dropped', () => {
        const rows = buildFactLedger([{
            id: 'analysis-1',
            fileName: 'Rjesenje.pdf',
            sourceDocumentLinkId: 'link-1',
            amounts: [{
                description: 'Djelomično namirenje tražbine',
                amount: 25,
                currency: 'EUR',
                date: '2024-01-01',
                direction: 'netted',
                quote: 'Namiruje se 25 EUR po prijenosu tražbine.',
            }],
            propertyFlow: [{
                description: 'Namirenje prenesene tražbine',
                value: 25,
                currency: 'EUR',
                date: '2024-01-01',
                assetType: 'tražbina',
                eventType: 'namirenje',
                quote: 'Namiruje se 25 EUR po prijenosu tražbine.',
            }],
        }]);

        expect(rows).toHaveLength(2);
        expect(rows[0].crossCategoryFactId).toBeTruthy();
        expect(rows[0].crossCategoryFactId).toBe(rows[1].crossCategoryFactId);
    });
});

describe('dedupeLedgerRows (TL-1)', () => {
    test('byte-identical re-attachments collapse with merged filing provenance', () => {
        const rowA = buildFactLedger([distributionAnalysis('a-1', 'rjesenje.pdf', [REGISTER_ROWS[0]], { contentHash: 'same-bytes' })])[0];
        const rowB = buildFactLedger([{
            ...distributionAnalysis('a-9', 'rjesenje-kopija.pdf', [REGISTER_ROWS[0]], { contentHash: 'same-bytes' }),
            sourceEntryIndex: 7
        }])[0];
        const merged = dedupeLedgerRows([rowA, rowB]);

        expect(merged).toHaveLength(1);
        expect(merged[0].filings).toHaveLength(2);
        expect(merged[0].filings).toEqual(expect.arrayContaining([
            expect.objectContaining({ analysisId: 'a-1' }),
            expect.objectContaining({ analysisId: 'a-9', sourceEntryIndex: 7 })
        ]));
        expect(merged[0].description).toContain('redni broj 106');
    });

    test('rows without a content hash never merge, even when otherwise identical', () => {
        const rowA = buildFactLedger([{ ...distributionAnalysis('a-1', 'x.pdf', [REGISTER_ROWS[0]]), contentHash: null }])[0];
        const rowB = buildFactLedger([{ ...distributionAnalysis('a-2', 'y.pdf', [REGISTER_ROWS[0]]), contentHash: null }])[0];
        expect(dedupeLedgerRows([rowA, rowB])).toHaveLength(2);
    });

    test('same bytes but different fact content stay separate', () => {
        const rowA = buildFactLedger([distributionAnalysis('a-1', 'x.pdf', [REGISTER_ROWS[0]], { contentHash: 'same-bytes' })])[0];
        const rowB = buildFactLedger([distributionAnalysis('a-2', 'y.pdf', [REGISTER_ROWS[1]], { contentHash: 'same-bytes' })])[0];
        expect(dedupeLedgerRows([rowA, rowB])).toHaveLength(2);
    });

    test('supports 4 canonical kinds with deterministic row.id, full provenance, and canonicalPartyId', () => {
        const rows = buildFactLedger([{
            id: 'a-4kind',
            docId: 'doc-hash-4kind',
            fileName: 'rjesenje.pdf',
            caseNumber: 'ST-2/2013',
            sourceEntryIndex: 4,
            sourceDocumentLinkId: 'link-4',
            contentHash: 'hash-4kind',
            amounts: [{
                description: 'Tražbina',
                amount: 1000,
                amountHrk: 7534.5,
                currency: 'EUR',
                recipientName: 'B2 KAPITAL d.o.o.',
                recipientOib: '57509775367',
                quote: '1.000,00 EUR',
                sourcePages: [2],
                sourceChunkId: 'rjesenje.pdf:prose-1',
                sourceStartIndex: 100,
                sourceEndIndex: 112,
                grounded: true,
            }],
            propertyFlow: [{
                description: 'Ustup',
                value: 1000,
                valueHrk: 7534.5,
                currency: 'EUR',
                transferor: 'Prvi d.o.o.',
                transferorOib: '11111111111',
                transferee: 'B2 KAPITAL d.o.o.',
                transfereeOib: '57509775367',
                quote: 'ustup',
                sourcePages: [3],
            }],
            documentParties: [{
                name: 'B2 Kapital',
                role: 'vjerovnik',
                quote: 'B2 Kapital',
                sourcePages: [1],
            }],
            proceduralEvents: [{
                eventType: 'appellate-decision',
                outcome: 'upheld',
                instance: 'VTS RH',
                quote: 'Potvrđuje se rješenje.',
                sourcePages: [4],
            }],
        }]);

        expect(rows.map((r) => r.kind)).toEqual(['amount', 'property', 'party', 'procedural_outcome']);
        for (const row of rows) {
            expect(row.id).toMatch(/^fact-[a-f0-9]{20}$/);
            expect(row.docId).toBe('doc-hash-4kind');
            expect(row.sourcePages.length).toBeGreaterThan(0);
        }
        expect(rows[0]).toMatchObject({
            amountHrk: 7534.5,
            sourceChunkId: 'rjesenje.pdf:prose-1',
            sourceStartIndex: 100,
            sourceEndIndex: 112,
            canonicalPartyId: 'oib:57509775367',
        });
        expect(rows[1]).toMatchObject({
            valueHrk: 7534.5,
            transferorOib: '11111111111',
            transfereeOib: '57509775367',
            canonicalPartyId: 'oib:57509775367',
        });
        expect(rows[2].canonicalPartyId).toBe('oib:57509775367');
        expect(rows[3]).toMatchObject({
            eventType: 'appellate-decision',
            outcome: 'upheld',
            instance: 'VTS RH',
        });
    });

    test('sanitizes pre-2023 HRK-as-EUR amounts unless quote or dual column explicitly states EUR', () => {
        const rows = buildFactLedger([{
            id: 'pre-2023',
            docId: 'pre-2023',
            fileName: 'bilanca-2019.pdf',
            decisionDate: '2019-12-31',
            amounts: [
                {
                    description: 'Tražbina u kunama označena kao EUR',
                    amount: 75345,
                    currency: 'EUR',
                    quote: 'Prijavljena tražbina iznosi 75.345,00 kn',
                },
                {
                    description: 'Tablični iznos bez oznake valute prije 2023',
                    amount: 7534.5,
                    currency: 'EUR',
                    quote: '| 12 | HEP d.d. | 7.534,50 |',
                },
                {
                    description: 'Izričito ugovoreni EUR iznos prije 2023',
                    amount: 1200,
                    currency: 'EUR',
                    quote: 'Polog iznosi 1.200,00 EUR na računu suda',
                },
                {
                    description: 'Dvojni EUR stupac prije 2023',
                    amount: 7534.5,
                    amountEur: 1000,
                    amountHrk: 7534.5,
                    currency: 'EUR',
                    quote: '7.534,50',
                },
            ],
        }]);

        expect(rows[0]).toMatchObject({
            currency: 'HRK',
            sourceCurrency: 'HRK',
            sourceAmount: 75345,
            valueEur: 10000,
        });
        expect(rows[1]).toMatchObject({
            currency: 'HRK',
            sourceCurrency: 'HRK',
            sourceAmount: 7534.5,
            valueEur: 1000,
        });
        expect(rows[2]).toMatchObject({
            currency: 'EUR',
            valueEur: 1200,
        });
        expect(rows[3]).toMatchObject({
            currency: 'EUR',
            valueEur: 1000,
        });
    });

    test('coerces address/city/long garbage in isplatniRed to null while keeping valid payment ranks', () => {
        const rows = buildFactLedger([{
            id: 'rank-sanitize',
            docId: 'rank-sanitize',
            fileName: 'popis.pdf',
            amounts: [
                { description: 'Stavka 1', amount: 100, currency: 'EUR', isplatniRed: 'Zagreb' },
                { description: 'Stavka 2', amount: 100, currency: 'EUR', isplatniRed: 'Ilica 12, 10000' },
                { description: 'Stavka 3', amount: 100, currency: 'EUR', isplatniRed: 'Trg bana Jelačića 10' },
                { description: 'Stavka 4', amount: 100, currency: 'EUR', isplatniRed: 'Neki jako dugi tekst koji sigurno nije isplatni red' },
                { description: 'Stavka 5', amount: 100, currency: 'EUR', isplatniRed: 'drugi viši isplatni red' },
                { description: 'Stavka 6', amount: 100, currency: 'EUR', isplatniRed: 'nižih isplatnih redova' },
            ],
        }]);

        expect(rows.slice(0, 4).map((r) => r.isplatniRed)).toEqual([null, null, null, null]);
        expect(rows[4].isplatniRed).toBe('drugi viši isplatni red');
        expect(rows[5].isplatniRed).toBe('nižih isplatnih redova');
    });

    test('coerces aggregate class summaries and historical revenue rows without OIB to amountRole total', () => {
        const rows = buildFactLedger([{
            id: 'agg-summary',
            docId: 'agg-summary',
            fileName: 'izvjestaj.pdf',
            amounts: [
                { description: 'Ukupni prihod Dužnika u 2008. godini', amount: 1443630140, currency: 'HRK', amountRole: 'line_item' },
                { description: 'Utvrđene tražbine stečajnih vjerovnika drugog višeg isplatnog reda', amount: 1118710804.01, currency: 'HRK', amountRole: 'line_item' },
                { description: 'Vjerovnici II. višeg isplatnog reda – priznato', amount: 1010058539.75, currency: 'HRK', amountRole: 'line_item' },
                { description: 'Tražbina ADRIA RESORTS', recipientName: 'ADRIA RESORTS d.o.o.', recipientOib: '16582230172', amount: 65756831.86, currency: 'EUR', amountRole: 'line_item' },
            ],
        }]);

        expect(rows[0].amountRole).toBe('total');
        expect(rows[1].amountRole).toBe('total');
        expect(rows[2].amountRole).toBe('total');
        expect(rows[3].amountRole).toBe('line_item');
    });
});

describe('Wave C: doc_lane propagation and procedural_outcome party linkage (#16)', () => {
    const { buildFactLedger } = require('../../court-analysis/reasoning/ledger/factLedger');

    test('procedural_outcome facts link document parties as affected_party', () => {
        const rows = buildFactLedger([{
            id: 'ruling-1', docId: 'ruling-1', fileName: 'Rješenje.pdf', docLane: 'court_ruling',
            documentParties: [{ name: 'KERUM d.o.o. u stečaju', oib: '66124057408', role: 'dužnik', quote: 'KERUM d.o.o. u stečaju, OIB 66124057408' }],
            proceduralEvents: [{ eventType: 'decision', outcome: 'granted', description: 'Usvaja se prigovor.', filingReference: 'St-2/2013-1214' }],
        }]);
        const proc = rows.find((r) => r.kind === 'procedural_outcome');
        expect(proc.docLane).toBe('court_ruling');
        expect(proc.canonicalPartyId).toBe('oib:66124057408');
        expect(proc.parties.affectedParties).toEqual([
            expect.objectContaining({ canonicalPartyId: 'oib:66124057408', role: 'affected_party' }),
        ]);
    });

    test('explicit affectedParties roles (appellant/objector) are preserved', () => {
        const rows = buildFactLedger([{
            id: 'ruling-2', docId: 'ruling-2', docLane: 'court_ruling',
            proceduralEvents: [{
                eventType: 'appeal', outcome: 'pending', description: 'Žalba.',
                affectedParties: [{ name: 'ADRIS GRUPA d.d.', oib: '82023167977', role: 'appellant' }],
            }],
        }]);
        const proc = rows.find((r) => r.kind === 'procedural_outcome');
        expect(proc.canonicalPartyId).toBe('oib:82023167977');
        expect(proc.parties.affectedParties[0].role).toBe('appellant');
    });

    test('amount/property/party rows all carry docLane', () => {
        const rows = buildFactLedger([{
            id: 'doc-9', docId: 'doc-9', docLane: 'creditor_schedule',
            amounts: [{ description: 'Tražbina', amount: 5, currency: 'EUR' }],
            propertyFlow: [{ description: 'Ustup', transferor: 'A', transferee: 'B', value: 5, currency: 'EUR', quote: 'ustup' }],
            documentParties: [{ name: 'X d.o.o.', oib: '66124057408', quote: 'X d.o.o., OIB 66124057408' }],
        }]);
        expect(rows.map((r) => r.docLane)).toEqual(['creditor_schedule', 'creditor_schedule', 'creditor_schedule']);
    });

    test('applyPre2023HrkSanitizer skips HRK coercion when EUR is in description or docDate >= 2023-01-01', () => {
        const rows = buildFactLedger([{
            id: 'doc-10',
            docId: 'doc-10',
            entryDate: '2024-03-01',
            amounts: [
                {
                    description: 'Ustupanje tražbine od 1.087,18 eura',
                    amount: 1087.18,
                    currency: 'EUR',
                    date: '2021-05-10',
                    quote: 'Ustupanje tražbine prema ugovoru',
                },
            ],
        }]);
        const amt = rows.find((r) => r.kind === 'amount');
        expect(amt.currency).toBe('EUR');
        expect(amt.valueEur).toBe(1087.18);
    });
});

describe('Wave 3 (Item 16): chart-of-accounts annotation on every fact row', () => {
    test('amount rows carry accountPath/ledgerDomain/isCreditorDomain/isQuarantined without mutating native postings', () => {
        const rows = buildFactLedger([{
            id: 'coa-1',
            docId: 'coa-1',
            fileName: 'popis.pdf',
            docLane: 'creditor_schedule',
            amounts: [
                {
                    description: 'Prijavljena tražbina vjerovnika',
                    amount: 84500,
                    currency: 'EUR',
                    amountRole: 'line_item',
                    tableKind: 'creditor_schedule',
                    isplatniRed: 'I. viši isplatni red',
                    recipientName: 'B2 KAPITAL d.o.o.',
                    recipientOib: '57509775367',
                    quote: 'Redni broj 106 | 84.500,00 EUR',
                },
                {
                    description: 'Bruto bilanca konto 1200',
                    amount: 75345,
                    currency: 'HRK',
                    tableKind: 'balance_sheet_gl',
                    quote: '1200 Potraživanja od kupaca 75.345,00 kn',
                },
                {
                    description: 'Osporeda tražbina',
                    amount: 500,
                    currency: 'EUR',
                    tableKind: 'creditor_schedule',
                    quote: 'Tražbina je osporena',
                    recipientName: 'INA d.d.',
                    recipientOib: '66124057408',
                },
            ],
        }]);

        expect(rows).toHaveLength(3);
        const [claim, gl, contested] = rows;
        expect(claim).toMatchObject({
            accountPath: 'Claims:Bankruptcy:Rank1:oib-57509775367',
            ledgerDomain: 'claims_bankruptcy',
            isCreditorDomain: true,
            isQuarantined: false,
        });
        // raw native posting is never mutated — only annotated
        expect(claim.value).toBe(84500);
        expect(claim.currency).toBe('EUR');

        expect(gl).toMatchObject({
            ledgerDomain: 'historical_gl',
            isQuarantined: true,
            isCreditorDomain: false,
        });
        expect(gl.accountPath).toBe('Historical:GL:BalanceSheet:1200');
        expect(gl.value).toBe(75345);
        expect(gl.currency).toBe('HRK');

        expect(contested).toMatchObject({
            ledgerDomain: 'claims_contested',
            accountPath: 'Claims:Contested:oib-66124057408',
            isCreditorDomain: true,
            isQuarantined: false,
        });
    });

    test('property/party/procedural rows are annotated too and dedupe preserves the annotation', () => {
        const analyses = [{
            id: 'coa-2',
            docId: 'coa-2',
            fileName: 'rješenje.pdf',
            docLane: 'court_ruling',
            contentHash: 'coa-2-hash',
            propertyFlow: [{
                description: 'Razlučno pravo na nekretnini',
                identifier: 'zk.ul. 55',
                value: 1000,
                currency: 'EUR',
                quote: 'razlučno pravo zk.ul. 55',
                transferee: 'Zagrebačka banka d.d.',
                transfereeOib: '92963223473',
            }],
            documentParties: [{ name: 'KERUM d.o.o. u stečaju', oib: '66124057408', role: 'dužnik' }],
            proceduralEvents: [{ eventType: 'decision', outcome: 'granted', description: 'Usvaja se prigovor.' }],
        }];
        const rows = buildFactLedger(analyses);
        const prop = rows.find((r) => r.kind === 'property');
        expect(prop.ledgerDomain).toBe('claims_secured_mortgage');
        expect(prop.accountPath).toBe('Claims:Secured:MortgageCap:55:oib-92963223473');
        expect(prop.isCreditorDomain).toBe(true);

        const party = rows.find((r) => r.kind === 'party');
        expect(party.accountPath).toBeTruthy();
        expect(party.ledgerDomain).toBeTruthy();

        const proc = rows.find((r) => r.kind === 'procedural_outcome');
        expect(proc.ledgerDomain).toBe('unclassified');
        expect(proc.isCreditorDomain).toBe(false);
        expect(proc.isQuarantined).toBe(false);

        const deduped = dedupeLedgerRows(rows);
        for (const row of deduped) {
            expect(typeof row.accountPath).toBe('string');
            expect(typeof row.ledgerDomain).toBe('string');
            expect(typeof row.isCreditorDomain).toBe('boolean');
            expect(typeof row.isQuarantined).toBe('boolean');
        }
    });
});
