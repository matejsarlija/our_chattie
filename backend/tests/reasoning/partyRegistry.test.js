'use strict';

const { buildCanonicalParties, normalizePartyName, extractValidOib } = require('../../court-analysis/reasoning/ledger/partyRegistry');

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
        expect(b2.roles).toEqual(expect.arrayContaining(['vjerovnik', 'tuženik']));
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
});
