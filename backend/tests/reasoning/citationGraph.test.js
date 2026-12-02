const {
    buildCitationGraph,
    findCitationLinkedPairs,
} = require('../../court-analysis/reasoning/ledger/citationGraph');

function makeAnalysis(id, fileName, refs, cited) {
    return {
        id,
        fileName,
        amounts: (refs || []).map((filingReference) => ({
            description: 'Tražbina', amount: 100, currency: 'EUR', filingReference,
        })),
        propertyFlow: [],
        citedFilingReferences: cited || [],
    };
}

describe('reasoning citationGraph (L-02)', () => {
    test('empty input yields an empty graph without throwing', () => {
        expect(buildCitationGraph([])).toEqual({ nodes: [], edges: [] });
        expect(buildCitationGraph(null)).toEqual({ nodes: [], edges: [] });
        expect(findCitationLinkedPairs([], [])).toEqual(new Set());
    });

    test('resolves cited refs to owning documents, leaves unknown refs dangling', () => {
        const graph = buildCitationGraph([
            makeAnalysis('a-1', 'prijava.pdf', ['St-2/2013-1196-1'], []),
            makeAnalysis('a-2', 'zalba.pdf', ['St-2/2013-1214'], ['St-2/2013-1196-1', 'St-2/2013-9999']),
        ]);
        expect(graph.nodes).toHaveLength(2);
        expect(graph.nodes[0]).toEqual(expect.objectContaining({
            id: 'a-1', filingReferences: ['St-2/2013-1196-1'],
        }));
        expect(graph.edges).toEqual(expect.arrayContaining([
            { from: 'a-2', to: 'a-1', via: 'St-2/2013-1196-1', resolved: true },
            { from: 'a-2', to: 'St-2/2013-9999', via: 'St-2/2013-9999', resolved: false },
        ]));
    });

    test('procedural-only and metadata-only documents own filing references', () => {
        const graph = buildCitationGraph([
            {
                id: 'decision',
                fileName: 'decision.pdf',
                amounts: [],
                propertyFlow: [],
                proceduralEvents: [{ filingReference: 'Pž-188/2026-3' }],
                citedFilingReferences: [],
            },
            {
                id: 'appeal',
                fileName: 'appeal.pdf',
                amounts: [],
                propertyFlow: [],
                proceduralEvents: [{ filingReference: 'St-2/2013-1217', referencedFilingReferences: ['Pž-188/2026-3'] }],
                citedFilingReferences: [],
            },
        ], [
            { index: 3, title: 'Unanalyzed ruling', proceduralEvents: [{ filingReference: 'Gž-1234/2024-2' }] },
        ]);
        expect(graph.nodes.find((node) => node.id === 'decision').filingReferences).toContain('Pž-188/2026-3');
        expect(graph.nodes.find((node) => node.id === 'entry-3').filingReferences).toContain('Gž-1234/2024-2');
        expect(graph.edges).toEqual(expect.arrayContaining([
            expect.objectContaining({ from: 'appeal', to: 'decision', via: 'Pž-188/2026-3', resolved: true }),
        ]));
    });

    test('findCitationLinkedPairs joins entries whose docs cite each other', () => {
        const analyses = [
            makeAnalysis('a-1', 'prijava.pdf', ['St-2/2013-1196-1'], []),
            makeAnalysis('a-2', 'zalba.pdf', ['St-2/2013-1214'], ['St-2/2013-1196-1']),
        ];
        const entries = [
            { id: 'prop-1', filingReference: 'St-2/2013-1196-1', sourceId: 'a-1' },
            { id: 'prop-2', filingReference: 'St-2/2013-1214', sourceId: 'a-2' },
            { id: 'prop-3', filingReference: null, sourceId: 'a-2' },
        ];
        expect(findCitationLinkedPairs(entries, analyses)).toEqual(new Set(['prop-1::prop-2']));
    });

    test('no citation, no pair — never fuzzy', () => {
        const analyses = [makeAnalysis('a-1', 'x.pdf', ['St-2/2013-1'], [])];
        const entries = [
            { id: 'prop-1', filingReference: 'St-2/2013-1', sourceId: 'a-1' },
            { id: 'prop-2', filingReference: 'St-2/2013-2', sourceId: 'a-1' },
        ];
        expect(findCitationLinkedPairs(entries, analyses).size).toBe(0);
    });

    test('guards self-edges, normalizes refOwners, and preserves multi-attachment sourceEntryNodes', () => {
        const graph = buildCitationGraph([
            {
                id: 'doc-a',
                fileName: 'a.pdf',
                sourceEntryIndex: 5,
                amounts: [{ filingReference: 'St-2/2013-500' }],
                citedFilingReferences: ['St - 2/2013 - 500', 'St-2/2013-600'],
            },
            {
                id: 'doc-b',
                fileName: 'b.pdf',
                sourceEntryIndex: 5,
                amounts: [{ filingReference: 'St-2/2013-600' }],
                citedFilingReferences: [],
            },
        ], [
            { index: 5, proceduralEvents: [{ filingReference: 'St-2/2013-500', referencedFilingReferences: ['St-2/2013-600'] }] },
        ]);

        expect(graph.edges.some((e) => e.from === e.to)).toBe(false);
        expect(graph.edges).toEqual(expect.arrayContaining([
            expect.objectContaining({ from: 'doc-a', to: 'doc-b', via: 'St-2/2013-600', resolved: true }),
        ]));
    });
    test('does not create owner or citation edges from bare root dockets', () => {
        const graph = buildCitationGraph([
            { id: 'root-doc', amounts: [{ filingReference: 'St-2/2013' }], citedFilingReferences: [] },
            { id: 'citing-doc', amounts: [], citedFilingReferences: ['St-2/2013'] },
        ]);
        expect(graph.edges).toEqual([]);
    });
});
