'use strict';

const { computePageSimHash, simHashSimilarity, findPageOverlap } = require('../court-analysis/extraction/pageSimHash');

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
});
