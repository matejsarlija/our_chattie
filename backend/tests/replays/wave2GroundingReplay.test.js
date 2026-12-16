'use strict';

// Wave 2 offline replay gate: grounding + factChunkResolver recovery counts
// over run 50628f96 (read-only analysis.db, $0, no network).

const { replayGrounding } = require('../../scripts/replay-grounding');
const { resolveFactRetrievalChunkIds } = require('../../court-analysis/reasoning/retrieval/factChunkResolver');
const { isQuoteGrounded, isDocumentPartyGrounded } = require('../../court-analysis/reasoning/ledger/grounding');

describe('Wave 2 grounding + factChunkResolver replay over run 50628f96 ($0 offline)', () => {
    // Sampled replay keeps the unit gate fast; `node scripts/replay-grounding.js`
    // runs the FULL run and reports the exact 1,626 / 1,909 before→after counts.
    let report;
    beforeAll(() => {
        report = replayGrounding({ maxDocs: 30 });
    }, 240000);

    test('party-fact grounding recovers the falsely ungrounded class (before → after)', () => {
        expect(report.partyFacts.ungroundedBefore).toBeGreaterThan(10);
        expect(report.partyFacts.recovered).toBeGreaterThan(5);
        expect(report.partyFacts.ungroundedAfter).toBeLessThan(report.partyFacts.ungroundedBefore);
    });

    test('grounded NULL-chunk facts recover (before → after, sampled)', () => {
        expect(report.groundedNullChunkFacts.before).toBeGreaterThan(50);
        expect(report.groundedNullChunkFacts.recovered).toBeGreaterThan(50);
        expect(report.groundedNullChunkFacts.after).toBeLessThan(report.groundedNullChunkFacts.before);
    });

    test('contract invariant: grounded === true && chunks > 0 ⇒ sourceChunkId !== null, start < end', () => {
        expect(report.contractInvariant.groundedFactsRechecked).toBeGreaterThan(100);
        expect(report.contractInvariant.violations).toBe(0);
        expect(report.contractInvariant.holds).toBe(true);
    });

    test('unit-level invariant: every quote passing isQuoteGrounded resolves to a real chunk span', () => {
        const source = 'Alpha tekst. Kerum d.o.o., OIB: 66124057408, tražbina 10.000,00 EUR ... uplaćeno 5.000,00 EUR. Završetak dokumenta.';
        const chunks = [
            { id: 'c1', text: source.slice(0, 40), metadata: { startIndex: 0, endIndex: 40 } },
            { id: 'c2', text: source.slice(30), metadata: { startIndex: 30, endIndex: source.length } },
        ];
        const quotes = [
            'Kerum d.o.o., OIB: 66124057408, tražbina 10.000,00 EUR',
            'Kerum d.o.o., OIB: 66124057408 ... uplaćeno 5.000,00 EUR',
        ];
        for (const quote of quotes) expect(isQuoteGrounded(quote, source)).toBe(true);
        const facts = { amounts: quotes.map((quote) => ({ quote, grounded: true })) };
        resolveFactRetrievalChunkIds(facts, chunks, source);
        for (const fact of facts.amounts) {
            expect(fact.sourceChunkId).not.toBeNull();
            expect(fact.sourceStartIndex).toBeLessThan(fact.sourceEndIndex);
        }
        // a party fact grounded via the new ellipsis+proximity path also resolves
        const partyFacts = { documentParties: [{ name: 'Kerum d.o.o.', oib: '66124057408', quote: 'Kerum d.o.o., OIB: 66124057408 ... tražbina', grounded: isDocumentPartyGrounded({ name: 'Kerum d.o.o.', oib: '66124057408', quote: 'Kerum d.o.o., OIB: 66124057408 ... tražbina' }, source) }] };
        expect(partyFacts.documentParties[0].grounded).toBe(true);
        resolveFactRetrievalChunkIds(partyFacts, chunks, source);
        expect(partyFacts.documentParties[0].sourceChunkId).not.toBeNull();
        expect(partyFacts.documentParties[0].sourceStartIndex).toBeLessThan(partyFacts.documentParties[0].sourceEndIndex);
    });
});
