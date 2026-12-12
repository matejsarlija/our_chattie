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

    test('whitespace/newline + punctuation-spacing quote mismatches map back to true original offsets (#12)', () => {
        const source = `Prefix text.\nUžarska 28 , OIB:\n66124057408\nSuffix with more words to pad.`;
        const chunks = [{ id: 'c1', text: source, metadata: { startIndex: 0, endIndex: source.length } }];
        const facts = { amounts: [{ quote: 'Užarska 28, OIB: 66124057408', sourceChunkId: 'segment-1' }] };

        resolveFactRetrievalChunkIds(facts, chunks, source, [{ id: 'segment-1', startIndex: 0, endIndex: source.length }]);

        const fact = facts.amounts[0];
        expect(fact.sourceChunkId).toBe('c1');
        expect(source.slice(fact.sourceStartIndex, fact.sourceEndIndex)).toBe('Užarska 28 , OIB:\n66124057408');
    });

    test('OCR-OIB label ("01B:") and markdown pipes match (#12)', () => {
        const source = '| Kerum d.o.o. | 01B: 66124057408 | 10.000,00 |\nNastavak teksta dokumenta.';
        const chunks = [{ id: 'c1', text: source, metadata: { startIndex: 0, endIndex: source.length } }];
        const facts = {
            amounts: [
                { quote: 'Kerum d.o.o. | OIB: 66124057408', oib: '66124057408' },
                { quote: '01B: 66124057408' },
            ],
        };
        resolveFactRetrievalChunkIds(facts, chunks, source);
        for (const fact of facts.amounts) {
            expect(fact.sourceChunkId).toBe('c1');
            expect(fact.sourceStartIndex).toBeLessThan(fact.sourceEndIndex);
        }
    });

    test('OIB anchor fallback resolves the right chunk when the quote misses entirely (#12)', () => {
        const chunkA = 'Alpha tekst bez relevantnog sadržaja za ovu tražbinu. '.repeat(40);
        const chunkB = 'Beta tekst. KERUM d.o.o., OIB: 66124057408, prijavio je tražbinu. '.repeat(40);
        const source = chunkA + chunkB;
        const chunks = [
            { id: 'chunk-a', text: chunkA, metadata: { startIndex: 0, endIndex: chunkA.length } },
            { id: 'chunk-b', text: chunkB, metadata: { startIndex: chunkA.length, endIndex: source.length } },
        ];
        const facts = { amounts: [{ quote: 'quote that appears nowhere at all zzz', oib: '66124057408' }] };
        resolveFactRetrievalChunkIds(facts, chunks, source);
        expect(facts.amounts[0].sourceChunkId).toBe('chunk-b');
        expect(chunkB.slice(facts.amounts[0].sourceStartIndex, facts.amounts[0].sourceEndIndex)).toContain('66124057408');
    });

    test('party-name anchor fallback works when no OIB is available (#12)', () => {
        const source = 'Prvi dio teksta dokumenta bez imena.\nDrugi dio: Lager Bašić doo, Donji Stupnik, iznos 11.979,36 EUR.';
        const chunks = [{ id: 'c1', text: source, metadata: { startIndex: 0, endIndex: source.length } }];
        const facts = { amounts: [{ quote: 'nepostojeći citat u potpunosti', recipientName: 'Lager Bašić doo' }] };
        resolveFactRetrievalChunkIds(facts, chunks, source);
        expect(facts.amounts[0].sourceChunkId).toBe('c1');
        expect(source.slice(facts.amounts[0].sourceStartIndex, facts.amounts[0].sourceEndIndex)).toContain('Lager Bašić doo');
    });

    test('genuine miss still returns sourceChunkId null (never chunk 0) (#12)', () => {
        const source = 'Kratak dokument bez ikakvog traga. Pad '.repeat(30);
        const chunks = [{ id: 'chunk-0', text: source, metadata: { startIndex: 0, endIndex: source.length } }];
        const facts = { amounts: [{ quote: 'potpuno izmišljen citat 12345', oib: '11111111111' }] };
        resolveFactRetrievalChunkIds(facts, chunks, source);
        expect(facts.amounts[0].sourceChunkId).toBeNull();
        expect(facts.amounts[0].sourceStartIndex).toBeNull();
        expect(facts.amounts[0].sourceEndIndex).toBeNull();
    });
});
