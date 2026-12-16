'use strict';

const {
    findQuoteIndexInSegmentRange,
    resolveDecisionDateAcrossChunks,
    mergeAnalysisChunkResults,
    consolidateOperativeVsRecital,
} = require('../court-analysis/extraction/chunkMerge');

describe('chunkMerge', () => {
    test('anchors overlap quote lookup strictly within segment range so distant identical quotes are never falsely deduplicated', () => {
        const prefix = 'A'.repeat(420);
        const overlapPhrase = 'Trgovačkog suda u Splitu';
        const middle = 'X'.repeat(4400);
        const tail = `\nPonovno pojavljivanje iste fraze: ${overlapPhrase}`;
        const fullText = prefix + overlapPhrase + middle + tail;

        const seg1 = { id: 'doc:chunk-1', startIndex: 0, endIndex: 500, pageNumbers: [1] };
        const seg2 = { id: 'doc:chunk-2', startIndex: 4800, endIndex: fullText.length, pageNumbers: [10] };

        expect(findQuoteIndexInSegmentRange(fullText, seg1, overlapPhrase)).toBe(420);
        const seg2Pos = findQuoteIndexInSegmentRange(fullText, seg2, overlapPhrase);
        expect(seg2Pos).toBeGreaterThan(4800);

        const merged = mergeAnalysisChunkResults([
            {
                segment: seg1,
                value: {
                    summary: 'Prvi odlomak.',
                    decisionDate: '2026-01-15',
                    amounts: [{
                        description: 'Tražbina A',
                        amount: 100,
                        currency: 'EUR',
                        quote: 'Trgovačkog suda u Splitu',
                    }],
                },
            },
            {
                segment: { id: 'doc:chunk-mid', startIndex: 400, endIndex: 1200, pageNumbers: [2] },
                value: {
                    decisionDate: '2020-05-01',
                    amounts: [{
                        description: 'Tražbina A',
                        amount: 100,
                        currency: 'EUR',
                        quote: 'Trgovačkog suda u Splitu',
                    }],
                },
            },
            {
                segment: seg2,
                value: {
                    summary: 'Zadnji odlomak.',
                    amounts: [{
                        description: 'Tražbina A',
                        amount: 100,
                        currency: 'EUR',
                        quote: 'Trgovačkog suda u Splitu',
                    }],
                },
            },
        ], fullText);

        // seg-1 and seg-mid overlap cleanly -> deduped to 1; seg-2 is far downstream -> kept!
        expect(merged.amounts).toHaveLength(2);
        expect(merged.decisionDate).toBe('2026-01-15');
    });

    test('resolves decisionDate preferring header or closing chunk over body dates', () => {
        expect(resolveDecisionDateAcrossChunks([
            { value: { decisionDate: null } },
            { value: { decisionDate: '2018-03-01' } },
            { value: { decisionDate: '2026-05-20' } },
        ])).toBe('2026-05-20');
    });

    test('Wave 2 — facts from IZREKA segments are tagged authorityLevel=operative, OBRAZLOŽENJE=recital', () => {
        const segIzreka = { id: 'doc:izreka', startIndex: 0, endIndex: 500, pageNumbers: [1], sectionHint: 'IZREKA' };
        const segObraz = { id: 'doc:obrazlozenje', startIndex: 500, endIndex: 1000, pageNumbers: [2], sectionHint: 'OBRAZLOŽENJE' };
        const merged = mergeAnalysisChunkResults([
            { segment: segIzreka, value: { amounts: [{ description: 'Tražbina A', amount: 100, currency: 'EUR', quote: 'Tražbina A 100 EUR' }] } },
            { segment: segObraz, value: { amounts: [{ description: 'Tražbina A', amount: 100, currency: 'EUR', quote: 'Tražbina A 100 EUR' }] } },
        ], 'Tražbina A 100 EUR '.repeat(60));
        // the recital duplicate of the operative holding is consolidated away
        expect(merged.amounts).toHaveLength(1);
        expect(merged.amounts[0].authorityLevel).toBe('operative');
        expect(merged.amounts[0].sourceChunkId).toBe('doc:izreka');
    });

    test('Wave 2 — consolidateOperativeVsRecital keeps the operative fact canonical with provenance, drops the recital echo', () => {
        const facts = [
            { description: 'Tražbina Kerum', amount: 10000, currency: 'EUR', recipientName: 'Kerum d.o.o.', authorityLevel: 'recital', sourceChunkId: 'seg-obraz', sourceStartIndex: 500, sourceEndIndex: 560 },
            { description: 'Tražbina Kerum', amount: 10000, currency: 'EUR', recipientName: 'Kerum d.o.o.', authorityLevel: 'operative', sourceChunkId: 'seg-izreka', sourceStartIndex: 100, sourceEndIndex: 160 },
            { description: 'Druga stavka', amount: 555, currency: 'EUR', authorityLevel: 'recital', sourceChunkId: 'seg-obraz', sourceStartIndex: 600, sourceEndIndex: 640 },
        ];
        const out = consolidateOperativeVsRecital(facts);
        expect(out).toHaveLength(2);
        const kept = out.find((f) => f.amount === 10000);
        expect(kept.authorityLevel).toBe('operative');
        expect(kept.sourceChunkId).toBe('seg-izreka');
        expect(out.some((f) => f.amount === 555)).toBe(true);
    });

    test('Wave 2 — recital facts with different amounts or parties are NOT consolidated', () => {
        const facts = [
            { description: 'A', amount: 100, currency: 'EUR', authorityLevel: 'operative' },
            { description: 'A', amount: 200, currency: 'EUR', authorityLevel: 'recital' },
            { description: 'B', amount: 100, currency: 'EUR', recipientName: 'Drugi d.o.o.', authorityLevel: 'recital' },
            { description: 'A', amount: 100, currency: 'HRK', authorityLevel: 'recital' },
        ];
        expect(consolidateOperativeVsRecital(facts)).toHaveLength(4);
    });
});
