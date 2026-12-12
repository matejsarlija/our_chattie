'use strict';

const { computePageSimHash, simHashSimilarity, compareSimHashOrder, findPageOverlap } = require('../court-analysis/extraction/pageSimHash');

describe('page SimHash', () => {
    test('is stable under normalization and applies the strict 95% threshold', () => {
        const source = 'Završni račun vjerovnika za stečajni postupak iznos tražbine i raspodjela sredstava.';
        const hash = computePageSimHash(source);
        const near = (BigInt(`0x${hash}`) ^ 1n).toString(16).padStart(16, '0');
        expect(hash).toMatch(/^[a-f0-9]{16}$/);
        expect(simHashSimilarity(hash, computePageSimHash(source.toUpperCase()))).toBe(1);
        expect(findPageOverlap(hash, [{ docId: 'earlier', pageNumber: 4, hash: near }])).toEqual({ docId: 'earlier', pageNumber: 4, similarity: 63 / 64 });
        expect(simHashSimilarity(hash, near)).toBeGreaterThan(0.95);
    });

    test('does not classify empty pages as duplicates', () => {
        expect(computePageSimHash('  ')).toBeNull();
        expect(findPageOverlap(null, [{ hash: '0000000000000000' }])).toBeNull();
    });

    test('enforces strict causal precedence by entryDate, sourceEntryIndex, and docId', () => {
        const text = 'Tablica ispitanih tražbina vjerovnika drugog višeg isplatnog reda u stečajnom postupku.';
        const hash = computePageSimHash(text);
        const candidates = [
            { docId: 'later-doc', pageNumber: 1, hash, entryDate: '2025-10-14', sourceEntryIndex: 1, docLane: 'creditor_schedule' },
            { docId: 'earlier-doc', pageNumber: 2, hash, entryDate: '2020-01-10', sourceEntryIndex: 10, docLane: 'creditor_schedule' },
        ];

        // Earlier filing never matches a later filing or itself, even if later filing entered index first
        expect(findPageOverlap(hash, candidates, undefined, {
            current: { docId: 'earlier-doc', pageNumber: 2, entryDate: '2020-01-10', sourceEntryIndex: 10 },
        })).toBeNull();

        // Later filing matches the earlier canonical filing
        expect(findPageOverlap(hash, candidates, undefined, {
            current: { docId: 'later-doc', pageNumber: 1, entryDate: '2025-10-14', sourceEntryIndex: 1 },
        })).toEqual({
            docId: 'earlier-doc',
            pageNumber: 2,
            similarity: 1,
            docLane: 'creditor_schedule',
        });

        expect(compareSimHashOrder(candidates[1], candidates[0])).toBeLessThan(0);
    });
});
