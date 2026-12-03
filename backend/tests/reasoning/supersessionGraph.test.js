'use strict';

const { buildSupersessionGraph, deriveTrackKey } = require('../../court-analysis/reasoning/ledger/supersessionGraph');

describe('supersessionGraph', () => {
    test('derives the four-part track key for distribution, rank, hearing, and parcel', () => {
        expect(deriveTrackKey({
            fileName: 'Djelomična dioba 1, I. viši red, posebno ispitno ročište 12.02.2020.',
            propertyFlow: [{ description: 'Razlučno namirenje', identifier: 'k.o. Split, zk.ul. 123' }],
        })).toBe('djelomicna_1|I_visi_red|posebno_ispitno_rociste:12-02-2020|razlucno_namirenje:split_123');
    });

    test('amends overlays a patch onto the base snapshot and emits a revision diff', () => {
        const graph = buildSupersessionGraph([
            {
                id: 'base', docId: 'base', fileName: 'Završni račun',
                proceduralEvents: [{ filingReference: 'St-2/2013-10' }],
                amounts: [{ claimRegistryNumber: '22', description: 'Tražbina vjerovnika', amount: 1.23, currency: 'EUR' }],
            },
            {
                id: 'correction', docId: 'correction', fileName: 'Ispravak Završnog računa',
                proceduralEvents: [{ filingReference: 'St-2/2013-11', targetFilingReference: 'St-2/2013-10' }],
                amounts: [{ claimRegistryNumber: '22', description: 'Tražbina vjerovnika', amount: 1.2, currency: 'EUR' }],
            },
        ]);
        expect(graph.edges).toEqual([expect.objectContaining({ type: 'amends', fromDocId: 'correction', toDocId: 'base' })]);
        expect(graph.revisionDiffs[0].changes).toEqual([expect.objectContaining({ change: 'updated', before: expect.objectContaining({ amount: 1.23 }), after: expect.objectContaining({ amount: 1.2 }) })]);
        expect(graph.currentState[0].snapshot.amounts[0].amount).toBe(1.2);
        expect(graph.activeFrontierDocIds).toEqual(['base']);
    });

    test('supersedes replaces the earlier snapshot in the active frontier', () => {
        const graph = buildSupersessionGraph([
            { id: 'old', docId: 'old', fileName: 'Diobeni popis', proceduralEvents: [{ filingReference: 'St-2/2013-10' }], amounts: [{ description: 'Tražbina', amount: 1, currency: 'EUR' }] },
            { id: 'new', docId: 'new', fileName: 'Diobeni popis novi', proceduralEvents: [{ filingReference: 'St-2/2013-11', targetFilingReference: 'St-2/2013-10' }], amounts: [{ description: 'Tražbina', amount: 2, currency: 'EUR' }] },
        ]);
        expect(graph.edges[0].type).toBe('supersedes');
        expect(graph.activeFrontierDocIds).toEqual(['new']);
        expect(graph.currentState[0].snapshot.amounts[0].amount).toBe(2);
    });

    test('separates Croatian ordinal distribution rounds and ignores passive citations', () => {
        expect(deriveTrackKey({ fileName: '1. djelomična dioba I. viši isplatni red' }))
            .toBe('djelomicna_1|I_visi_red|none|all');
        expect(deriveTrackKey({ fileName: '1. djelomična dioba I. viši red', summary: 'I. viši red' }))
            .toBe('djelomicna_1|I_visi_red|none|all');
        expect(deriveTrackKey({ fileName: '2. djelomična dioba, I. viši red' }))
            .toBe('djelomicna_2|I_visi_red|none|all');
        expect(deriveTrackKey({ fileName: 'Završna dioba II. viši red' }))
            .toBe('zavrsna|II_visi_red|none|all');

        const graph = buildSupersessionGraph([
            {
                id: 'ruling',
                docId: 'ruling',
                fileName: 'Rješenje o tražbinama',
                proceduralEvents: [{ filingReference: 'St-2/2013-50' }],
                amounts: [{ claimRegistryNumber: '1', description: 'Priznata tražbina', amount: 500, currency: 'EUR' }],
            },
            {
                id: 'podnesak',
                docId: 'podnesak',
                fileName: 'Podnesak vjerovnika',
                proceduralEvents: [{ filingReference: 'St-2/2013-51', citedFilingReferences: ['St-2/2013-50'] }],
                amounts: [],
            },
        ]);
        expect(graph.edges).toEqual([]);
        expect(graph.activeFrontierDocIds).toEqual(expect.arrayContaining(['ruling', 'podnesak']));
    });
});
