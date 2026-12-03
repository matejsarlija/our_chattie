'use strict';

const path = require('node:path');
const GOLD = require('../../bench/kerum-wave1-gold.json');
const { classifyDocLane, DOC_LANES } = require('../../court-analysis/extraction/docRouter');
const { buildSupersessionGraph } = require('../../court-analysis/reasoning/ledger/supersessionGraph');
const { collectFlows } = require('../../court-analysis/reasoning/ledger/flow');
const { reconcileFlows } = require('../../court-analysis/reasoning/ledger/reconciliation');

function projectHundredEntrySpend() {
    const sampleDocs = [
        ...Array.from({ length: 18 }, (_, i) => ({
            entryTitle: `Dostavnica ${i + 1}`, fileName: `dostavnica_${i + 1}.pdf`, pageCount: 1, docClass: 'scanned_full', page1Text: '',
        })),
        ...Array.from({ length: 12 }, (_, i) => ({
            entryTitle: `Poziv na ročište ${i + 1}`, fileName: `poziv_${i + 1}.pdf`, pageCount: 1, docClass: 'digital_text', page1Text: 'Poziv na ročište',
        })),
        ...Array.from({ length: 10 }, (_, i) => ({
            entryTitle: `Diobeni popis ${i + 1}`, fileName: `diobeni_${i + 1}.pdf`, pageCount: 12, docClass: 'digital_text', page1Text: 'Diobeni popis',
        })),
        ...Array.from({ length: 35 }, (_, i) => ({
            entryTitle: `Rješenje ${i + 1}`, fileName: `rjesenje_${i + 1}.pdf`, pageCount: 3, docClass: 'digital_text', page1Text: 'RJEŠENJE',
        })),
        ...Array.from({ length: 25 }, (_, i) => ({
            entryTitle: `Podnesak i ugovor ${i + 1}`, fileName: `podnesak_${i + 1}.pdf`, pageCount: 4, docClass: 'digital_text', page1Text: 'Ugovor o ustupu tražbine',
        })),
    ];
    const llmDocs = sampleDocs.filter((doc) => {
        const lane = classifyDocLane(doc);
        if (lane === DOC_LANES.NOISE_ATTACHMENT || lane === DOC_LANES.ADMIN_NOTICE) return false;
        if (lane === DOC_LANES.CREDITOR_SCHEDULE && doc.docClass === 'digital_text') return false;
        return true;
    });
    const rates = { inputUsdPerMillion: 0.30, outputUsdPerMillion: 1.20 };
    const tokens = {
        extraction: { input: llmDocs.length * 2500, output: llmDocs.length * 400 },
        synthesis: { input: 20000, output: 5000 },
    };
    const cost = ({ input, output }) => (input * rates.inputUsdPerMillion + output * rates.outputUsdPerMillion) / 1_000_000;
    const extractionUsd = cost(tokens.extraction);
    const synthesisUsd = cost(tokens.synthesis);
    return {
        rates,
        tokens,
        llmDocCount: llmDocs.length,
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
        expect(projection.llmDocCount).toBe(60);
        expect(projection.extractionUsd).toBeCloseTo(0.0738, 10);
        expect(projection.synthesisUsd).toBeCloseTo(0.012, 10);
        expect(projection.llmUsd).toBeLessThan(0.25);
        expect(projection.coldOcrUsd).toBeCloseTo(0.2, 10);
        expect(projection.coldOcrUsd).not.toBe(projection.llmUsd);
    });
});
