'use strict';

const {
    buildCanonicalParties,
    canonicalizePartyRole,
    normalizePartyName,
    extractValidOib,
} = require('../../court-analysis/reasoning/ledger/partyRegistry');

describe('partyRegistry', () => {
    test('extractValidOib extracts ISO 7064 valid 11-digit OIBs and rejects invalid values', () => {
        expect(extractValidOib('12345678903')).toBe('12345678903');
        expect(extractValidOib('OIB: 66124057408')).toBe('66124057408');
        expect(extractValidOib('12345678901')).toBeNull();
        expect(extractValidOib('57509175367')).toBeNull();
        expect(extractValidOib('92965223473')).toBeNull();
        expect(extractValidOib('12345')).toBeNull();
        expect(extractValidOib(null)).toBeNull();
    });

    test('normalizePartyName strips corporate suffixes and Croatian diacritics', () => {
        expect(normalizePartyName('B2 KAPITAL d.o.o.')).toBe('b2 kapital');
        expect(normalizePartyName('KERUM d.o.o. u stečaju')).toBe('kerum');
        expect(normalizePartyName('Čićak & Sinovi j.d.o.o.')).toBe('cicak sinovi');
    });

    test('resolves name-only variants onto oib:<11-digit> when OIB appears elsewhere in the cluster', () => {
        const registry = buildCanonicalParties([
            {
                id: 'doc-1',
                docId: 'doc-hash-1',
                documentParties: [
                    { name: 'B2 KAPITAL d.o.o.', oib: '57509775367', role: 'vjerovnik' },
                ],
                amounts: [
                    { payerName: 'KERUM d.o.o. u stečaju', recipientName: 'B2 Kapital', amount: 1000, currency: 'EUR' },
                ],
            },
            {
                id: 'doc-2',
                docId: 'doc-hash-2',
                documentParties: [
                    { name: 'B2 Kapital d.o.o.', oib: null, role: 'tuženik' },
                ],
            },
        ], [
            {
                caseInfo: {
                    participants: [{ name: 'KERUM d.o.o.', oib: '66124057408', role: 'DUŽNIK' }],
                },
            },
        ]);

        expect(registry.resolve('B2 Kapital d.o.o.')).toBe('oib:57509775367');
        expect(registry.resolve('KERUM d.o.o.')).toBe('oib:66124057408');
        expect(registry.resolve('Nepoznati Vjerovnik d.o.o.')).toBe('name:nepoznati vjerovnik');

        const b2 = registry.parties.find((p) => p.canonicalPartyId === 'oib:57509775367');
        expect(b2).toBeDefined();
        expect(b2.roles).toEqual(expect.arrayContaining(['vjerovnik', 'tuzenik']));
        expect(b2.documentCount).toBe(2);
    });

    test('fuzzy-merges an OIB-less short name only to its unique OIB-backed expansion', () => {
        const registry = buildCanonicalParties([{
            id: 'ina',
            docId: 'ina-doc',
            documentParties: [
                { name: 'INA - Industrija nafte d.d.', oib: '66124057408', role: 'vjerovnik' },
                { name: 'INA dd', oib: null, role: 'vjerovnik' },
            ],
        }]);
        expect(registry.resolve('INA dd')).toBe('oib:66124057408');
        expect(registry.parties).toHaveLength(1);
        expect(registry.parties[0].aliases).toEqual(expect.arrayContaining(['INA dd', 'INA - Industrija nafte d.d.']));
    });

    test('does not fuzzy-merge a short alias when it could refer to distinct OIBs', () => {
        const registry = buildCanonicalParties([{
            documentParties: [
                { name: 'INA - Industrija nafte d.d.', oib: '66124057408' },
                { name: 'INA Logistika d.d.', oib: '89406825003' },
                { name: 'INA d.d.', oib: null },
            ],
        }]);
        expect(registry.resolve('INA d.d.')).toBe('name:ina');
        expect(registry.parties.filter((party) => party.oib)).toHaveLength(2);
    });

    test('excludes accounting totals and balance-sheet pseudo-party labels from canonical parties', () => {
        const registry = buildCanonicalParties([{
            documentParties: [
                { name: 'Sintetika 252 (ukupno)', oib: null, role: 'vjerovnik' },
                { name: 'Tabela XIV - ukupno dani zajmovi i depoziti', oib: null, role: 'vjerovnik' },
                { name: 'Potraživanje od kupaca', oib: null, role: 'vjerovnik' },
                { name: 'Grad.obj."Pliva"', oib: null, role: 'duznik' },
                { name: 'Dug.kredit-Pjaca Rosa d.o.o.', oib: null, role: 'vjerovnik' },
                { name: 'ADRIA RESORTS d.o.o.', oib: '16582230172', role: 'vjerovnik' },
            ],
        }]);

        expect(registry.parties.map((p) => p.name)).toEqual(['ADRIA RESORTS d.o.o.']);
        expect(registry.resolve('Sintetika 252 (ukupno)')).toBeNull();
        expect(registry.resolve('Potraživanje od kupaca')).toBeNull();
        expect(registry.resolve('Dug.kredit-Pjaca Rosa d.o.o.')).toBeNull();
    });

    test('merges OCR-typo invalid OIB sightings into the valid OIB party by normalized name', () => {
        const registry = buildCanonicalParties([{
            id: 'doc-1',
            docId: 'doc-1',
            documentParties: [
                { name: 'B2 KAPITAL d.o.o.', oib: '57509775367', role: 'vjerovnik' },
                { name: 'B2 KAPITAL d.o.o.', oib: '57509175367', role: 'cesionar' },
                { name: 'Zagrebačka banka d.d.', oib: '92963223473', role: 'vjerovnik' },
                { name: 'ZAGREBAČKA BANKA ZAGREB d.d. Zagreb (ovrhovoditelj)', oib: '92965223473', role: 'ovrhovoditelj' },
                { name: 'ZABA dd', oib: null, role: 'vjerovnik' },
            ],
        }]);

        expect(registry.parties).toHaveLength(2);
        expect(registry.resolve('B2 KAPITAL d.o.o.', '57509175367')).toBe('oib:57509775367');
        expect(registry.resolve('ZAGREBAČKA BANKA ZAGREB d.d. Zagreb (ovrhovoditelj)', '92965223473')).toBe('oib:92963223473');
        expect(registry.resolve('ZABA dd')).toBe('oib:92963223473');
    });

    test('strips trailing date suffixes and parenthetical role tags and resolves bank acronyms when unambiguous', () => {
        expect(normalizePartyName('HETA / 30.11.2017.')).toBe('heta');
        expect(normalizePartyName('ZAGREBAČKA BANKA ZAGREB d.d. Zagreb (ovrhovoditelj)')).toBe('zagrebacka banka zagreb zagreb');
        expect(normalizePartyName('HETA ASSET RESOLUTION d.o.o. (prethodni vjerovnik) (u stečaju)')).toBe('heta asset resolution');

        const registry = buildCanonicalParties([{
            id: 'doc-1',
            docId: 'doc-1',
            documentParties: [
                { name: 'HETA ASSET RESOLUTION HRVATSKA d.o.o.', oib: '66124057408', role: 'vjerovnik' },
                { name: 'HETA / 30.11.2017.', oib: null, role: 'vjerovnik' },
                { name: 'Hrvatska poštanska banka d.d.', oib: '12345678903', role: 'vjerovnik' },
                { name: 'HPB d.d.', oib: null, role: 'vjerovnik' },
            ],
        }]);

        expect(registry.resolve('HETA / 30.11.2017.')).toBe('oib:66124057408');
        expect(registry.resolve('HPB d.d.')).toBe('oib:12345678903');
    });

    test('rejects ac7ee22f balance-sheet labels, OCR-swapped Ć/Č labels, and generic role-word pseudo-parties without valid OIB', () => {
        const leakage = [
            'DUGOROĆNE OBVEZE',
            'KRATKOROĆNE OBVEZE',
            'Dugoročna rezervranja suki Zakonu',
            'Dug.obv.fin.leas.Hypo Alpe Adria',
            'Dev.dug.kr.ZABA',
            'Grupa 94 - 9410 PRENESENI GUBITAK',
            'Prihodi od kamata',
            'Rashodi poslovanja',
            'Gubici iz ranijih godina',
            'Odgođeni prihodi budućeg razdoblja',
            'kupac',
            'Cesionar (novi)',
            'Cesionari prema popisu',
            'vjerovnik',
            'dužnik',
            'stečajni dužnik',
            'stečajni upravitelj',
            'stečajni vjerovnik (prethodni)',
            'razlučni vjerovnik',
            'ovrhovoditelj',
            'ovršenik',
            'predlagatelj',
            'protustranka',
            'tužitelj',
            'tuženik',
            'sud',
        ];
        const registry = buildCanonicalParties([{
            documentParties: [
                ...leakage.map((name) => ({ name, oib: null, role: 'vjerovnik' })),
                { name: 'ADRIA RESORTS d.o.o.', oib: '16582230172', role: 'vjerovnik' },
            ],
        }]);

        expect(registry.parties.map((p) => p.name)).toEqual(['ADRIA RESORTS d.o.o.']);
        for (const label of leakage) {
            expect(registry.resolve(label)).toBeNull();
        }
    });

    test('canonicalizePartyRole maps Croatian variants into bounded buckets and drops garbage roles', () => {
        expect(canonicalizePartyRole('stečajni vjerovnik II. višeg isplatnog reda')).toBe('vjerovnik');
        expect(canonicalizePartyRole('razlučni / založni vjerovnik')).toBe('razlucni_vjerovnik');
        expect(canonicalizePartyRole('bivši stečajni upravitelj')).toBe('stecajni_upravitelj');
        expect(canonicalizePartyRole('prenositelj')).toBe('ustupitelj');
        expect(canonicalizePartyRole('stjecatelj')).toBe('cesionar');
        expect(canonicalizePartyRole('ovrhovoditelj')).toBe('tuzitelj');
        expect(canonicalizePartyRole('tuženik')).toBe('tuzenik');
        expect(canonicalizePartyRole('Trgovački sud u Splitu')).toBe('sud');
        expect(canonicalizePartyRole('KERUM d.o.o.')).toBeNull();
        expect(canonicalizePartyRole('Stečajna masa iza Town d.o.o.')).toBeNull();
        expect(canonicalizePartyRole('OIB 66124057408')).toBeNull();
        expect(canonicalizePartyRole('Ovo je jako dugačka rečenica koja opisuje cijeli postupak bez ikakve uloge')).toBeNull();
    });

    test('handles Kerum corpus regressions: OCR suffixes, lawsuit captions, role wrappers, public institutions, and accounting labels', () => {
        expect(normalizePartyName('Javna ustanova NP Krka')).toBe('javna ustanova np krka');
        expect(normalizePartyName('Kerum d.o.o. i dr.')).toBe('kerum');
        expect(normalizePartyName('Đuro Đaković d.d.')).toBe('djuro djakovic');
        expect(normalizePartyName('Djuro Djakovic d.d.')).toBe('djuro djakovic');

        const registry = buildCanonicalParties([{
            id: 'doc-kerum-1',
            docId: 'doc-kerum-1',
            documentParties: [
                { name: 'Diokom Novi doo', oib: '14723663506', role: 'vjerovnik' },
                { name: 'DENOMI NOVI d.o.o. u strefaju', oib: null, role: 'vjerovnik' },
                { name: 'Stečajna masa iza Town d.o.o. u stečaju', oib: '20097668804', role: 'tuzitelj' },
                { name: 'Stečajna masa iza Town d.o.o u stečaju protiv Kerum d.o.o. u stečaju', oib: null, role: 'tužitelj' },
                { name: 'Tužitelj (stečajna masa iza Town d.o.o. u stečaju)', oib: null, role: 'tužitelj' },
                { name: 'amum.amort.grad.obj.Diokom Maloprodaja', oib: null, role: 'vjerovnik' },
                { name: '1. Potraživanja od kupaca', oib: null, role: 'vjerovnik' },
                { name: 'Javna ustanova NP Krka', oib: null, role: 'vjerovnik' },
            ],
        }]);

        expect(registry.resolve('DENOMI NOVI d.o.o. u strefaju')).toBe('oib:14723663506');
        expect(registry.resolve('Stečajna masa iza Town d.o.o u stečaju protiv Kerum d.o.o. u stečaju')).toBe('oib:20097668804');
        expect(registry.resolve('Tužitelj (stečajna masa iza Town d.o.o. u stečaju)')).toBe('oib:20097668804');
        expect(registry.resolve('amum.amort.grad.obj.Diokom Maloprodaja')).toBeNull();
        expect(registry.resolve('1. Potraživanja od kupaca')).toBeNull();
        expect(registry.resolve('Javna ustanova NP Krka')).toBe('name:javna ustanova np krka');

        const town = registry.parties.find((p) => p.canonicalPartyId === 'oib:20097668804');
        expect(town.name).toBe('Stečajna masa iza Town d.o.o. u stečaju');
    });

    test('does not merge generic single tokens into unrelated multi-token OIB parties', () => {
        const registry = buildCanonicalParties([{
            documentParties: [
                { name: 'Zagrebačka banka d.d.', oib: '92963223473', role: 'vjerovnik' },
                { name: 'Banka', oib: null, role: 'vjerovnik' },
                { name: 'Grad Split', oib: '12345678903', role: 'vjerovnik' },
                { name: 'Split', oib: null, role: 'vjerovnik' },
            ],
        }]);

        expect(registry.resolve('Banka')).toBe('name:banka');
        expect(registry.resolve('Split')).toBe('name:split');
        expect(registry.parties).toHaveLength(4);
    });

    test('replaces bare OIB display name when a real cleanName sighting arrives', () => {
        const registry = buildCanonicalParties([{
            documentParties: [
                { name: null, oib: '12345678903', role: 'vjerovnik' },
                { name: 'INA d.d.', oib: '12345678903', role: 'vjerovnik' },
            ],
        }]);

        expect(registry.parties).toHaveLength(1);
        expect(registry.parties[0].name).toBe('INA d.d.');
    });

    test('Pass-3 OIB-less clustering merges acronyms, token-swapped names, and keeps resolve() consistent', () => {
        const registry = buildCanonicalParties([
            {
                id: 'd1',
                docId: 'd1',
                documentParties: [
                    { name: 'Hrvatska poštanska banka d.d.', oib: null, role: 'vjerovnik' },
                    { name: 'Ivan Horvat', oib: null, role: 'duznik' },
                ],
            },
            {
                id: 'd2',
                docId: 'd2',
                documentParties: [
                    { name: 'HPB d.d.', oib: null, role: 'razlucni_vjerovnik' },
                    { name: 'Horvat Ivan', oib: null, role: 'duznik' },
                ],
            },
        ]);

        expect(registry.parties).toHaveLength(2);
        const hpbId = registry.resolve('Hrvatska poštanska banka d.d.');
        expect(registry.resolve('HPB d.d.')).toBe(hpbId);
        const horvatId = registry.resolve('Ivan Horvat');
        expect(registry.resolve('Horvat Ivan')).toBe(horvatId);
    });

    test('prevents multi-party captions from poisoning Pass-1 OIB lookup and selects clean display names', () => {
        const registry = buildCanonicalParties([{
            id: 'd1',
            docId: 'd1',
            documentParties: [
                { name: 'Diokom Novi d.o.o u stečaju protiv Kerum d.o.o. u stečaju', oib: '66124057408', role: 'vjerovnik' },
                { name: 'Prodavatelj (stečajni dužnik KERUM d.o.o. u stečaju)', oib: '66124057408', role: 'duznik' },
                { name: 'KERUM d.o.o. u stečaju', oib: '66124057408', role: 'duznik' },
                { name: 'Diokom Novi doo', oib: '14723663506', role: 'vjerovnik' },
                { name: 'DENOMI NOVI d.o.o. u strefaju', oib: null, role: 'primatelj' },
                { name: 'TOWN d.o.o. u stačaju', oib: '29453005461', role: 'vjerovnik' },
                { name: 'Town d.o.o. u stečaju', oib: '29453005461', role: 'vjerovnik' },
            ],
        }]);

        expect(registry.resolve('DENOMI NOVI d.o.o. u strefaju')).toBe('oib:14723663506');
        const kerum = registry.parties.find((p) => p.canonicalPartyId === 'oib:66124057408');
        expect(kerum.name).toBe('KERUM d.o.o. u stečaju');
        const town = registry.parties.find((p) => p.canonicalPartyId === 'oib:29453005461');
        expect(town.name).toBe('Town d.o.o. u stečaju');
    });

    test('rejects slash-joined role headers as display names and strips single-alias caption tails', () => {
        const registry = buildCanonicalParties([{
            id: 'd1',
            docId: 'd1',
            documentParties: [
                { name: 'Primatelj tražbina / Cesionar', oib: '82023167977', role: 'cesionar' },
                { name: 'ADRIS GRUPA d.d.', oib: '82023167977', role: 'vjerovnik' },
                { name: 'Primatelj tražbina / Cesionar', oib: null, role: 'cesionar' },
                { name: 'Rovinjska močvara j.d.o.o protiv Kerum d.o.o. u stečaju', oib: null, role: 'primatelj' },
                { name: 'Hypo Group kao osporavatelj za Kerum d.o.o. u stečaju', oib: null, role: 'primatelj' },
            ],
        }]);

        const adris = registry.parties.find((p) => p.canonicalPartyId === 'oib:82023167977');
        expect(adris.name).toBe('ADRIS GRUPA d.d.');
        expect(registry.resolve('Primatelj tražbina / Cesionar')).toBeNull();
        expect(registry.parties.find((p) => p.canonicalPartyId === 'name:rovinjska mocvara').name).toBe('Rovinjska močvara j.d.o.o');
        expect(registry.parties.find((p) => p.canonicalPartyId === 'name:hypo group kao osporavatelj za kerum').name).toBe('Hypo Group');
    });

    test('filters post-382 accounting/asset labels from canonical_parties and creditorDigest while keeping OIB creditors (#14)', () => {
        const { buildCreditorDigest } = require('../../court-analysis/reasoning/ledger/creditorDigest');
        const leakedLabels = [
            'HETA / 30.11.2017.',
            'Zemljište Jelsa-Malenica',
            'Dugor.kr.HPB 9920112975',
            'REZERVIRANJA',
            'OBVEZA ZA PDV PO KONAČNOM OBRAČUNU',
            '2. Materijalni troškovi',
            'Potraživanja po kupaca za prodanu robu (konto 1200)',
            'Završna dioba',
            'Unovčenje imovine',
        ];
        const registry = buildCanonicalParties([{
            id: 'd-leak',
            docId: 'd-leak',
            documentParties: [
                ...leakedLabels.map((name) => ({ name, oib: null, role: 'vjerovnik' })),
                { name: 'PBZ d.d.', oib: '02535697732', role: 'vjerovnik' },
            ],
        }]);

        expect(registry.parties.map((p) => p.name)).toEqual(['PBZ d.d.']);
        for (const label of leakedLabels) {
            expect(registry.resolve(label)).toBeNull();
        }

        const digest = buildCreditorDigest({
            flows: {
                entries: [
                    ...leakedLabels.map((label, idx) => ({
                        docId: 'd-leak',
                        sourceId: `s-${idx}`,
                        recipientCanonicalPartyId: `name:${label.toLowerCase()}`,
                        recipientName: label,
                        assetType: 'novac',
                        direction: 'dug',
                        amountRole: 'line_item',
                        valueEur: 1000000,
                    })),
                    {
                        docId: 'd-leak',
                        sourceId: 's-real',
                        recipientCanonicalPartyId: 'oib:02535697732',
                        recipientName: 'PBZ d.d.',
                        recipientOib: '02535697732',
                        assetType: 'novac',
                        direction: 'dug',
                        amountRole: 'line_item',
                        valueEur: 500000,
                    },
                ],
            },
            canonicalParties: [
                ...leakedLabels.map((label) => ({
                    canonicalPartyId: `name:${label.toLowerCase()}`,
                    canonicalName: label,
                    oib: null,
                })),
                {
                    canonicalPartyId: 'oib:02535697732',
                    canonicalName: 'PBZ d.d.',
                    oib: '02535697732',
                },
            ],
        });

        expect(digest.topCreditors).toHaveLength(1);
        expect(digest.topCreditors[0].creditor).toBe('PBZ d.d.');
    });

    test('prevents cross-entity OIB alias hijacking for Coast/Adris and Grad Zagreb/Papirnica Tempera (#10, #14)', () => {
        const { buildCreditorDigest } = require('../../court-analysis/reasoning/ledger/creditorDigest');
        const { buildFactLedger } = require('../../court-analysis/reasoning/ledger/factLedger');

        const analyses = [
            {
                id: 'doc-cession',
                docId: 'doc-cession',
                documentParties: [
                    { name: 'COAST d.o.o.', oib: '17660229327', role: 'ustupitelj', grounded: true },
                    { name: 'ŠPICA GRAĐENJE d.o.o.', oib: '99722954184', role: 'cesionar', grounded: true },
                    { name: 'ADRIS GRUPA d.d.', oib: '82023167977', role: 'vjerovnik', grounded: true },
                    { name: 'Cesionar (primatelj tražbina)', oib: '82023167977', role: 'cesionar', grounded: false },
                ],
                amounts: [
                    {
                        description: 'Utvrđena tražbina II. višeg isplatnog reda',
                        amount: 27682562.91,
                        currency: 'EUR',
                        amountRole: 'line_item',
                        recipientName: 'Cesionar (primatelj tražbina)',
                        recipientOib: '82023167977',
                        grounded: true,
                    },
                    {
                        description: 'Tražbina Adris Grupe',
                        amount: 100000,
                        currency: 'EUR',
                        amountRole: 'line_item',
                        recipientName: 'ADRIS GRUPA d.d.',
                        recipientOib: '82023167977',
                        grounded: true,
                    },
                ],
            },
            {
                id: 'doc-adjacent',
                docId: 'doc-adjacent',
                documentParties: [
                    { name: 'ADRIS GRUPA d.d.', oib: '82023167977', role: 'vjerovnik', grounded: true },
                    { name: 'COAST d.o.o.', oib: '82023167977', role: 'vjerovnik', grounded: false },
                    { name: 'Stečajna masa iza PAPIRNICA TEMPERA d.o.o. u stečaju', oib: '61817894937', role: 'vjerovnik', grounded: false },
                ],
            },
        ];
        const entries = [
            { caseInfo: { participants: [{ name: 'Grad Zagreb', oib: '61817894937', role: 'vjerovnik' }] } },
        ];

        const registry = buildCanonicalParties(analyses, entries);
        const adris = registry.parties.find((p) => p.canonicalPartyId === 'oib:82023167977');
        expect(adris.name).toBe('ADRIS GRUPA d.d.');
        expect(adris.aliases).not.toContain('Cesionar (primatelj tražbina)');
        expect(adris.aliases).not.toContain('COAST d.o.o.');

        const zagreb = registry.parties.find((p) => p.canonicalPartyId === 'oib:61817894937');
        expect(zagreb.name).toBe('Grad Zagreb');
        expect(zagreb.aliases).not.toContain('Stečajna masa iza PAPIRNICA TEMPERA d.o.o. u stečaju');

        const ledger = buildFactLedger(analyses, { partyRegistry: registry });
        const digest = buildCreditorDigest({ factLedger: ledger, canonicalParties: registry.parties });
        const adrisDigest = digest.topCreditors.find((c) => c.canonicalPartyId === 'oib:82023167977');
        expect(adrisDigest.totalEur).toBe(100000);
    });
});

describe('Wave 3 (Item 20): domain gating, junk-name anchors, Pass-3 merge guards', () => {
    const {
        buildCanonicalParties,
        normalizePartyName,
        isNonCreditorPartyLabel,
    } = require('../../court-analysis/reasoning/ledger/partyRegistry');

    test('rejects GL/accounting noise, real-estate descriptions, collective classes, and debtor receivables as creditor rows', () => {
        const junk = [
            'Bruto bilanca 2019',
            'Sintetika',
            'Analitika',
            'Analitički konto 120',
            'Konto 1200',
            'Glavna knjiga',
            'Nekretnina u Zagrebu',
            'Katastarska čestica 123',
            'zk.ul.br. 456',
            'I. višeg isplatnog reda',
            'II. viši isplatni red',
            'Stečajni vjerovnici',
            'Svi vjerovnici',
            'Potraživanje prema Neva Kerum d.o.o.',
            'Potraživanja dužnika od kupaca',
        ];
        const registry = buildCanonicalParties([{
            id: 'd-junk',
            docId: 'd-junk',
            documentParties: [
                ...junk.map((name) => ({ name, oib: null, role: 'vjerovnik' })),
                { name: 'PBZ d.d.', oib: '02535697732', role: 'vjerovnik' },
            ],
        }]);
        expect(registry.parties.map((p) => p.name)).toEqual(['PBZ d.d.']);
        for (const label of junk) {
            expect(registry.resolve(label)).toBeNull();
        }
    });

    test('isNonCreditorPartyLabel gates quarantined GL and non-creditor domains', () => {
        expect(isNonCreditorPartyLabel('Bruto bilanca 2019')).toBe(true);
        expect(isNonCreditorPartyLabel('Sintetika 252')).toBe(true);
        expect(isNonCreditorPartyLabel('Konto 1200')).toBe(true);
        expect(isNonCreditorPartyLabel('Potraživanja od kupaca')).toBe(true);
        expect(isNonCreditorPartyLabel('PBZ d.d.')).toBe(false);
        expect(isNonCreditorPartyLabel('KERUM d.o.o. u stečaju')).toBe(false);
    });

    test('strips (protiv ...) fragments and parenthetical date pollution instead of creating duplicate parties', () => {
        expect(normalizePartyName('HETA (protiv Kerum d.o.o.)')).toBe('heta');
        expect(normalizePartyName('HETA (12.03.2019.)')).toBe('heta');
        expect(normalizePartyName('HETA / 30.11.2017.')).toBe('heta');

        const registry = buildCanonicalParties([
            { id: 'd1', docId: 'd1', documentParties: [{ name: 'HETA ASSET RESOLUTION d.o.o.', oib: '66124057408', role: 'vjerovnik' }] },
            { id: 'd2', docId: 'd2', documentParties: [{ name: 'HETA (12.03.2019.)', oib: null, role: 'vjerovnik' }] },
            { id: 'd3', docId: 'd3', documentParties: [{ name: 'HETA (protiv Kerum d.o.o.)', oib: null, role: 'vjerovnik' }] },
        ]);
        expect(registry.parties).toHaveLength(1);
        expect(registry.parties[0].canonicalPartyId).toBe('oib:66124057408');
        expect(registry.resolve('HETA (12.03.2019.)')).toBe('oib:66124057408');
        expect(registry.resolve('HETA (protiv Kerum d.o.o.)')).toBe('oib:66124057408');
    });

    test('Pass 3 never merges across ne- prefixes, Roman numerals, or Arabic digits', () => {
        const registry = buildCanonicalParties([
            { id: 'd1', docId: 'd1', documentParties: [{ name: 'Nematerijalna imovina', oib: null }] },
            { id: 'd2', docId: 'd2', documentParties: [{ name: 'Materijalna imovina', oib: null }] },
            { id: 'd3', docId: 'd3', documentParties: [{ name: 'Grupa I', oib: null }] },
            { id: 'd4', docId: 'd4', documentParties: [{ name: 'Grupa II', oib: null }] },
            { id: 'd5', docId: 'd5', documentParties: [{ name: 'Dionica 100', oib: null }] },
            { id: 'd6', docId: 'd6', documentParties: [{ name: 'Dionica 200', oib: null }] },
            { id: 'd7', docId: 'd7', documentParties: [{ name: 'Hrvatska poštanska banka d.d.', oib: null }] },
            { id: 'd8', docId: 'd8', documentParties: [{ name: 'HPB d.d.', oib: null }] },
        ]);
        const ids = registry.parties.map((p) => p.canonicalPartyId);
        expect(new Set(ids).size).toBe(ids.length);
        expect(registry.resolve('Nematerijalna imovina')).not.toBe(registry.resolve('Materijalna imovina'));
        expect(registry.resolve('Grupa I')).not.toBe(registry.resolve('Grupa II'));
        expect(registry.resolve('Dionica 100')).not.toBe(registry.resolve('Dionica 200'));
        // positive control: legitimate fuzzy merge still works
        expect(registry.resolve('HPB d.d.')).toBe(registry.resolve('Hrvatska poštanska banka d.d.'));
    });
});
