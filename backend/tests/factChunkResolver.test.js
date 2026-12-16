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

    describe('Wave 2 — ellipsis, NFKD, token-window, extended anchors', () => {
        test('ellipsis-split quote ("..." and "…") resolves the ordered fragment span', () => {
            const source = 'Prefix. Kerum d.o.o., OIB: 66124057408 prijavio je tražbinu od 10.000,00 EUR dana 12.05.2018. kraj.';
            const chunks = [{ id: 'c1', text: source, metadata: { startIndex: 0, endIndex: source.length } }];
            const facts = {
                amounts: [{ quote: 'Kerum d.o.o., OIB: 66124057408 ... tražbinu od 10.000,00 EUR', grounded: true }],
                propertyFlow: [{ quote: 'OIB: 66124057408 … 10.000,00 EUR dana', grounded: true }],
            };
            resolveFactRetrievalChunkIds(facts, chunks, source);
            for (const field of ['amounts', 'propertyFlow']) {
                const fact = facts[field][0];
                expect(fact.sourceChunkId).toBe('c1');
                expect(fact.sourceStartIndex).toBeLessThan(fact.sourceEndIndex);
                expect(source.slice(fact.sourceStartIndex, fact.sourceEndIndex)).toContain('66124057408');
            }
        });

        test('NFKD symmetric normalization matches superscript m² and typographic dash/quote in source', () => {
            const source = 'Zemljište od 450 m² na adresi Ulica – „Velika“ 12.';
            const chunks = [{ id: 'c1', text: source, metadata: { startIndex: 0, endIndex: source.length } }];
            const facts = { propertyFlow: [{ quote: 'Zemljište od 450 m2 na adresi Ulica - "Velika" 12', grounded: true }] };
            resolveFactRetrievalChunkIds(facts, chunks, source);
            expect(facts.propertyFlow[0].sourceChunkId).toBe('c1');
            expect(source.slice(facts.propertyFlow[0].sourceStartIndex, facts.propertyFlow[0].sourceEndIndex)).toContain('m²');
        });

        test('token-window fallback resolves a quote that passed the 80% token-overlap grounding check', () => {
            const source = 'Uvodni dio dokumenta bez spomena. Zatim dolazi: Kerum d.o.o. prijavio tražbinu od 10.000,00 EUR dana 12.05.2018. u stečajnom postupku. Kraj.';
            const chunks = [{ id: 'c1', text: source, metadata: { startIndex: 0, endIndex: source.length } }];
            // one token paraphrased → 6/7 tokens overlap ≥ 0.8 → grounded by isQuoteGrounded
            const facts = { amounts: [{ quote: 'Kerum d.o.o. uplatio tražbinu od 10.000,00 EUR dana 12.05.2018.', grounded: true }] };
            resolveFactRetrievalChunkIds(facts, chunks, source);
            expect(facts.amounts[0].sourceChunkId).toBe('c1');
            const span = source.slice(facts.amounts[0].sourceStartIndex, facts.amounts[0].sourceEndIndex);
            expect(span).toContain('Kerum d.o.o.');
            expect(span).toContain('10.000,00');
        });

        test('propertyFlow / proceduralEvents anchors resolve (transferorOib, affectedParties, filingReference)', () => {
            const source = 'Tekst bez spomena. Ugovor: COAST d.o.o., OIB 17660229327 ustupa Cesionaru. Predmet St-2/2013-722.';
            const chunks = [{ id: 'c1', text: source, metadata: { startIndex: 0, endIndex: source.length } }];
            const facts = {
                propertyFlow: [{ quote: 'nepostojeći citat zzz', transferor: 'COAST d.o.o.', transferorOib: '17660229327', grounded: true }],
                proceduralEvents: [{ quote: 'drugi nepostojeći citat yyy', filingReference: 'St-2/2013-722', affectedParties: [{ name: 'COAST d.o.o.', oib: '17660229327' }], grounded: true }],
            };
            resolveFactRetrievalChunkIds(facts, chunks, source);
            expect(facts.propertyFlow[0].sourceChunkId).toBe('c1');
            expect(source.slice(facts.propertyFlow[0].sourceStartIndex, facts.propertyFlow[0].sourceEndIndex)).toContain('17660229327');
            expect(facts.proceduralEvents[0].sourceChunkId).toBe('c1');
            expect(source.slice(facts.proceduralEvents[0].sourceStartIndex, facts.proceduralEvents[0].sourceEndIndex)).toMatch(/St-2\/2013-722|17660229327|COAST/);
        });

        test('contract invariant: grounded === true && chunks present ⇒ sourceChunkId !== null and 0 <= start < end <= chunk length', () => {
            const source = `${'x'.repeat(1500)}Kerum d.o.o., OIB: 66124057408, tražbina 10.000,00 EUR ... uplaćeno 5.000,00${'y'.repeat(1500)}`;
            const chunks = [
                { id: 'c-a', text: source.slice(0, 1000), metadata: { startIndex: 0, endIndex: 1000 } },
                { id: 'c-b', text: source.slice(900, 2000), metadata: { startIndex: 900, endIndex: 2000 } },
                { id: 'c-c', text: source.slice(1900), metadata: { startIndex: 1900, endIndex: source.length } },
            ];
            const { isQuoteGrounded } = require('../court-analysis/reasoning/ledger/grounding');
            const quotes = [
                'Kerum d.o.o., OIB: 66124057408, tražbina 10.000,00 EUR',
                'Kerum d.o.o., OIB: 66124057408 ... uplaćeno 5.000,00',
                'tražbina 10.000,00 EUR ... uplaćeno 5.000,00',
            ];
            const facts = { amounts: quotes.map((quote) => ({ quote, grounded: isQuoteGrounded(quote, source) })) };
            for (const fact of facts.amounts) expect(fact.grounded).toBe(true); // all pass the grounding check
            resolveFactRetrievalChunkIds(facts, chunks, source);
            for (const fact of facts.amounts) {
                expect(fact.sourceChunkId).not.toBeNull();
                const chunk = chunks.find((c) => c.id === fact.sourceChunkId);
                expect(fact.sourceStartIndex).toBeGreaterThanOrEqual(0);
                expect(fact.sourceEndIndex).toBeLessThanOrEqual(chunk.text.length);
                expect(fact.sourceStartIndex).toBeLessThan(fact.sourceEndIndex);
            }
        });
    });
});
