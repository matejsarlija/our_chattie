'use strict';

const { resolveFactRetrievalChunkIds } = require('../court-analysis/reasoning/retrieval/factChunkResolver');

describe('resolveFactRetrievalChunkIds', () => {
    test('maps quoted facts to their overlapping retrieval chunk and translates offsets', () => {
        const source = `${'a'.repeat(1200)}Grounded quote${'b'.repeat(1200)}`;
        const chunks = [
            { id: 'chunk-first', text: source.slice(0, 1000), metadata: { startIndex: 0, endIndex: 1000 } },
            { id: 'chunk-second', text: source.slice(900, 1900), metadata: { startIndex: 900, endIndex: 1900 } },
            { id: 'chunk-third', text: source.slice(1800), metadata: { startIndex: 1800, endIndex: source.length } },
        ];
        const facts = { amounts: [{ quote: 'Grounded quote', sourceChunkId: 'segment-2' }] };

        resolveFactRetrievalChunkIds(facts, chunks, source, [{ id: 'segment-2', startIndex: 1100, endIndex: 2000 }]);

        expect(facts.amounts[0].sourceChunkId).toBe('chunk-second');
        const chunk = chunks.find(({ id }) => id === facts.amounts[0].sourceChunkId);
        expect(chunk.text.slice(facts.amounts[0].sourceStartIndex, facts.amounts[0].sourceEndIndex)).toBe('Grounded quote');
        expect(facts.amounts[0].sourceStartIndex).toBeGreaterThanOrEqual(0);
        expect(facts.amounts[0].sourceEndIndex).toBeLessThanOrEqual(chunk.text.length);
    });
});
