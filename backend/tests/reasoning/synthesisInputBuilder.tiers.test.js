const { buildSynthesisInput, buildCreditorDigest } = require('../../court-analysis/reasoning/synthesis/synthesisInputBuilder');

const mockNormalize = jest.fn();

jest.mock('../../court-analysis/reasoning/synthesis/synthesizer', () => ({
    normalizeReasoningEvidence: (...args) => mockNormalize(...args)
}));

describe('synthesisInputBuilder budget tiers (Phase 0.5)', () => {
    beforeEach(() => {
        mockNormalize.mockReset();
    });

    const pkg = { packageType: 'ClusterEvidencePackage', clusterId: 'ST-1/2024' };

    const analysisClaim = (id, text, fileName) => ({
        id,
        text,
        confidence: 'medium',
        evidence: [{ sourceId: `src-${id}`, text, metadata: { fileName } }]
    });

    test('analysis claims cited by surviving chunk matches stay full-length', () => {
        mockNormalize.mockReturnValue({
            timeline: [],
            claims: [analysisClaim('analysis-1', 'C'.repeat(600), 'cited.pdf')],
            meta: {}
        });
        const retrieval = {
            results: [{ query: { id: 'q' }, matches: [{ sourceId: 'chunk-x', text: 'S'.repeat(50), metadata: { sourceType: 'chunk', fileName: 'cited.pdf' } }] }]
        };

        const input = buildSynthesisInput(pkg, retrieval);
        const claim = input.claims.find((c) => c.id === 'analysis-1');
        expect(claim.text.length).toBeGreaterThan(300); // full length survives
        expect(claim.digest).toBeUndefined();
    });

    test('analysis-summary matches do NOT self-cite: analysis claims stay digest', () => {
        // Regression: analyses are themselves retrieval sources (indexed under
        // sourceType 'analysis' with the same fileName). A surviving analysis
        // summary must not count as a citation — only ground-truth chunks do.
        mockNormalize.mockReturnValue({
            timeline: [],
            claims: [analysisClaim('analysis-1', 'C'.repeat(600), 'self.pdf')],
            meta: {}
        });
        const retrieval = {
            results: [{ query: { id: 'q' }, matches: [{ sourceId: 'analysis-summary', text: 'C'.repeat(600), metadata: { sourceType: 'analysis', fileName: 'self.pdf' } }] }]
        };

        const input = buildSynthesisInput(pkg, retrieval);
        const claim = input.claims.find((c) => c.id === 'analysis-1');
        expect(claim.text.length).toBeLessThanOrEqual(281);
        expect(claim.digest).toBe(true);
    });

    test('uncited analysis claims degrade to digests', () => {
        const longText = 'N'.repeat(600);
        mockNormalize.mockReturnValue({
            timeline: [],
            claims: [
                analysisClaim('analysis-1', longText, 'uncited.pdf'),
                { id: 'money-flow-1', text: 'Financijski iznos 100 EUR.', confidence: 'medium', evidence: [] }
            ],
            meta: {}
        });
        const retrieval = {
            results: [{ query: { id: 'q' }, matches: [{ sourceId: 'other', text: 'nepovezani sadržaj', metadata: {} }] }]
        };

        const input = buildSynthesisInput(pkg, retrieval);
        const uncited = input.claims.find((c) => c.id === 'analysis-1');
        expect(uncited.text.length).toBeLessThanOrEqual(281);
        expect(uncited.digest).toBe(true);

        // Money-flow claims are always full — they are short and load-bearing.
        const money = input.claims.find((c) => c.id === 'money-flow-1');
        expect(money.digest).toBeUndefined();
        expect(money.text).toContain('100 EUR');
    });

    test('hard char budget protects 25% BM25 floor and drops non-BM25 claims first', () => {
        const bigClaims = Array.from({ length: 120 }, (_, i) => analysisClaim(`analysis-${i + 1}`, 'X'.repeat(1500), `doc-uncited-${i}.pdf`));
        bigClaims.push({ id: 'money-flow-1', text: 'Financijski iznos 100 EUR.', confidence: 'medium', evidence: [] });
        mockNormalize.mockReturnValue({ timeline: [], claims: bigClaims, meta: {} });

        const RETRIEVED_COUNT = 25;
        const retrieved = Array.from({ length: RETRIEVED_COUNT }, (_, i) => ({
            id: `retrieved-q-${i + 1}`,
            text: `Relevantni izvor (financial-amounts): ${'R'.repeat(600)}`,
            confidence: 'medium',
            evidence: []
        }));
        const retrieval = { results: retrieved.map((r) => ({ query: { id: 'q' }, matches: [{ sourceId: r.id, text: r.text, metadata: {} }] })) };

        const input = buildSynthesisInput(pkg, retrieval);
        const remainingRetrieved = input.claims.filter((c) => String(c.id).startsWith('retrieved-'));
        // 25% BM25 floor (~16,000 chars) is never evicted by flow/analysis rows.
        expect(remainingRetrieved.length).toBeGreaterThanOrEqual(20);

        const totalChars = input.claims.reduce((sum, c) => sum + c.text.length + 48, 0);
        expect(totalChars).toBeLessThanOrEqual(64000);
    });

    test('ungrounded money/property claims degrade to digests; grounded ones stay full', () => {
        const groundedMoney = {
            id: 'money-flow-1',
            text: 'Financijski iznos 1,200 EUR (Polog).',
            confidence: 'medium',
            evidence: [{ sourceId: 'src-money-1', text: 'Polog 1200 EUR', metadata: { sourceType: 'analysis-amount', grounded: true } }]
        };
        const ungroundedMoney = {
            id: 'money-flow-2',
            text: 'U'.repeat(600),
            confidence: 'medium',
            evidence: [{ sourceId: 'src-money-2', text: 'U'.repeat(600), metadata: { sourceType: 'analysis-amount', grounded: false } }]
        };
        const ungroundedProperty = {
            id: 'property-flow-1',
            text: 'P'.repeat(600),
            confidence: 'medium',
            evidence: [{ sourceId: 'src-prop-1', text: 'P'.repeat(600), metadata: { sourceType: 'analysis-property', grounded: false } }]
        };
        mockNormalize.mockReturnValue({ timeline: [], claims: [groundedMoney, ungroundedMoney, ungroundedProperty], meta: {} });
        const retrieval = { results: [] };

        const input = buildSynthesisInput(pkg, retrieval);
        expect(input.claims.find((c) => c.id === 'money-flow-1').digest).toBeUndefined();
        expect(input.claims.find((c) => c.id === 'money-flow-2').digest).toBe(true);
        expect(input.claims.find((c) => c.id === 'property-flow-1').digest).toBe(true);
    });
    test('creditor digest excludes total and subtotal amount entries', () => {
        const digest = buildCreditorDigest({
            flows: {
                entries: [
                    { description: 'Creditor row', recipientName: 'Creditor', value: 100, amountRole: 'line_item' },
                    { description: 'UKUPNO', recipientName: null, value: 100, amountRole: 'total' },
                    { description: 'Međuzbroj', recipientName: 'Međuzbroj', value: 50, amountRole: 'subtotal' },
                    { description: 'Trošak postupka', recipientName: 'Sud', value: 25, amountRole: 'cost' },
                    { description: 'Naknada', recipientName: 'FINA', value: 10, amountRole: 'fee' },
                ],
            },
        });

        expect(digest.byIsplatniRed).toEqual([
            { isplatniRed: 'Neklasificirano', count: 1, totalEur: 100, paidEur: 0 },
        ]);
        expect(digest.topCreditors).toHaveLength(1);
    });

    test('creditor digest resolves canonical party names over noisy role strings and excludes accounting/debtor-side asset lines', () => {
        const digest = buildCreditorDigest({
            query: { type: 'oib', value: '66124057408' },
            canonicalParties: [
                { canonicalPartyId: 'oib:49803335555', canonicalName: 'B2 KAPITAL d.o.o.', name: 'B2 KAPITAL d.o.o.', oib: '49803335555' },
            ],
            flows: {
                entries: [
                    {
                        description: 'Ustupljena tražbina',
                        recipientName: 'Cesionar (primatelj tražbina)',
                        recipientCanonicalPartyId: 'oib:49803335555',
                        valueEur: 5000000,
                        amountRole: 'line_item',
                    },
                    {
                        description: 'Potraživanje od kupaca',
                        recipientName: 'Potraživanje od kupaca',
                        recipientCanonicalPartyId: null,
                        valueEur: 285000000,
                        direction: 'potraživanje',
                        amountRole: 'line_item',
                    },
                    {
                        description: 'Dugoročne obveze bilanca',
                        recipientName: 'Dugoročne financijske obveze',
                        recipientCanonicalPartyId: null,
                        valueEur: 90000000,
                        amountRole: 'line_item',
                    },
                    {
                        description: 'Potraživanje dužnika prema trećem',
                        recipientName: 'Kupci u zemlji',
                        recipientCanonicalPartyId: null,
                        payerOib: '11111111111',
                        direction: 'potraživanje',
                        valueEur: 12000000,
                        amountRole: 'line_item',
                    },
                    {
                        description: 'Tražbina dužnika',
                        recipientName: 'Kerum d.o.o.',
                        recipientOib: '66124057408',
                        direction: 'potraživanje',
                        valueEur: 1000000,
                        amountRole: 'line_item',
                    },
                ],
            },
        });

        expect(digest.topCreditors).toHaveLength(1);
        expect(digest.topCreditors[0]).toMatchObject({
            creditor: 'B2 KAPITAL d.o.o.',
            canonicalPartyId: 'oib:49803335555',
            oib: '49803335555',
            totalEur: 5000000,
        });
    });

    test('deduplicates identical dual HRK+EUR or repeated cent amounts within the same document', () => {
        const digest = buildCreditorDigest({
            canonicalParties: [
                { canonicalPartyId: 'oib:16582230172', canonicalName: 'ADRIA RESORTS d.o.o.', oib: '16582230172' },
            ],
            flows: {
                entries: [
                    {
                        docId: 'doc-schedule-1',
                        description: 'Tražbina II. višeg isplatnog reda (HRK)',
                        recipientName: 'ADRIA RESORTS d.o.o.',
                        recipientCanonicalPartyId: 'oib:16582230172',
                        valueEur: 65756831.86,
                        currency: 'HRK',
                        amountRole: 'line_item',
                        isplatniRed: 'II. viši isplatni red',
                    },
                    {
                        docId: 'doc-schedule-1',
                        description: 'Tražbina II. višeg isplatnog reda (EUR)',
                        recipientName: 'ADRIA RESORTS d.o.o.',
                        recipientCanonicalPartyId: 'oib:16582230172',
                        valueEur: 65756831.86,
                        currency: 'EUR',
                        amountRole: 'line_item',
                        isplatniRed: 'II. viši isplatni red',
                    },
                    {
                        docId: 'doc-schedule-1',
                        description: 'Ponovljeni navod u obrazloženju',
                        recipientName: 'ADRIA RESORTS d.o.o.',
                        recipientCanonicalPartyId: 'oib:16582230172',
                        valueEur: 65756831.86,
                        currency: 'EUR',
                        amountRole: 'line_item',
                        isplatniRed: 'II. viši isplatni red',
                    },
                ],
            },
        });

        expect(digest.topCreditors[0].totalEur).toBe(65756831.86);
        expect(digest.byIsplatniRed[0].totalEur).toBe(65756831.86);
    });
});
