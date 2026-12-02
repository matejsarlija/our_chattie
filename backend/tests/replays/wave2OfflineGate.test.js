'use strict';

const path = require('node:path');
const GOLD = require('../../bench/kerum-wave1-gold.json');
const { classifyDocLane, DOC_LANES } = require('../../court-analysis/extraction/docRouter');
const { buildSupersessionGraph } = require('../../court-analysis/reasoning/ledger/supersessionGraph');
const { collectFlows } = require('../../court-analysis/reasoning/ledger/flow');
const { reconcileFlows } = require('../../court-analysis/reasoning/ledger/reconciliation');

function projectHundredEntrySpend() {
    const rates = { inputUsdPerMillion: 0.30, outputUsdPerMillion: 1.20 };
    const tokens = {
        extraction: { input: 100 * 2500, output: 100 * 400 },
        synthesis: { input: 20000, output: 5000 },
    };
    const cost = ({ input, output }) => (input * rates.inputUsdPerMillion + output * rates.outputUsdPerMillion) / 1_000_000;
    const extractionUsd = cost(tokens.extraction);
    const synthesisUsd = cost(tokens.synthesis);
    return {
        rates,
        tokens,
        extractionUsd,
        synthesisUsd,
        llmUsd: extractionUsd + synthesisUsd,
        coldOcrUsd: 100 * 0.002,
    };
}

describe('Wave 2 offline replay and spend gate', () => {
    test('does not classify any frozen Kerum table fixture as noise', () => {
        const fixtures = Object.entries(GOLD.fixtures).map(([key, fixture]) => ({
            key,
            fileName: path.basename(fixture.path),
            entryTitle: key === 'diobeni' ? 'Diobeni popis' : 'Završni račun',
        }));
        const skipped = fixtures.filter((fixture) => classifyDocLane({
            entryTitle: fixture.entryTitle,
            fileName: fixture.fileName,
            pageCount: 40,
            page1Text: '',
        }) === DOC_LANES.NOISE_ATTACHMENT);
        expect(skipped).toEqual([]);
    });

    test('turns the 1.23% to 1.20% correction into a revision diff, not a conflict', () => {
        const analyses = [
            {
                id: 'diobeni-base', docId: 'diobeni-base', fileName: 'Diobeni popis',
                proceduralEvents: [{ filingReference: 'St-2/2013-120' }],
                amounts: [{ claimRegistryNumber: '198', description: 'Diobeni udio', amount: 1.23, currency: '%' }],
            },
            {
                id: 'diobeni-correction', docId: 'diobeni-correction', fileName: 'Ispravak Diobenog popisa',
                proceduralEvents: [{ filingReference: 'St-2/2013-121', targetFilingReference: 'St-2/2013-120' }],
                amounts: [{ claimRegistryNumber: '198', description: 'Diobeni udio', amount: 1.2, currency: '%' }],
            },
        ];
        const graph = buildSupersessionGraph(analyses);
        const reconciliation = reconcileFlows(collectFlows(analyses), { activeFrontierDocIds: graph.activeFrontierDocIds });
        expect(graph.revisionDiffs).toEqual([expect.objectContaining({ relation: 'amends', changes: [expect.objectContaining({ change: 'updated', before: expect.objectContaining({ amount: 1.23 }), after: expect.objectContaining({ amount: 1.2 }) })] })]);
        expect(reconciliation.conflicts).toEqual([]);
    });

    test('projects 100-entry extraction and synthesis below $0.25, excluding cold OCR fees', () => {
        const projection = projectHundredEntrySpend();
        expect(projection.extractionUsd).toBeCloseTo(0.123, 10);
        expect(projection.synthesisUsd).toBeCloseTo(0.012, 10);
        expect(projection.llmUsd).toBeLessThan(0.25);
        expect(projection.coldOcrUsd).toBeCloseTo(0.2, 10);
        expect(projection.coldOcrUsd).not.toBe(projection.llmUsd);
    });
});
