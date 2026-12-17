const { collectFlows } = require('../../court-analysis/reasoning/ledger/flow');
const { reconcileFlows } = require('../../court-analysis/reasoning/ledger/reconciliation');
const { attachAnalysesToEvidencePackage } = require('../../court-analysis/reasoning/ledger/evidencePackage');

function makeAnalysis(id, fileName, propertyFlow, amounts = []) {
    return { id, fileName, caseNumber: 'Stč-2150/2022', amounts, propertyFlow };
}

describe('canonical flow reconciliation and property lifecycle', () => {
    test('empty flow input returns empty output without errors', () => {
        expect(reconcileFlows({ entries: [] })).toEqual({
            conflicts: [], openQuestions: [], validationWarnings: [], valueChanges: [],
            balanceAssertions: [], padBaselines: [], claimLots: [], unlinkedCessions: [],
            claimLotSummary: { booking: 'STRICT', lotCount: 0, unlinkedCessionCount: 0, unmatchedDistributionCount: 0, rankTotals: {}, cessionConservation: [] },
        });
        expect(reconcileFlows(null)).toEqual({
            conflicts: [], openQuestions: [], validationWarnings: [], valueChanges: [],
            balanceAssertions: [], padBaselines: [], claimLots: [], unlinkedCessions: [],
            claimLotSummary: { booking: 'STRICT', lotCount: 0, unlinkedCessionCount: 0, unmatchedDistributionCount: 0, rankTotals: {}, cessionConservation: [] },
        });
        expect(collectFlows([])).toEqual({ count: 0, entries: [], currencyTotals: {}, hasFlows: false });
    });

    test('non-tražbina entries: divergent value/transferee produce a property conflict', () => {
        const flow = collectFlows([
            makeAnalysis('a-1', 'doc1.pdf', [
                { description: 'Proizvodni strojevi pogona Rijeka', assetType: 'pokretnina', transferor: 'Ducanor d.o.o.', transferee: 'Kupac A d.o.o.', value: 25000, currency: 'EUR' },
            ]),
            makeAnalysis('a-2', 'doc2.pdf', [
                { description: 'Proizvodni strojevi pogona Rijeka', assetType: 'pokretnina', transferor: 'Ducanor d.o.o.', transferee: 'Kupac B d.o.o.', value: 18000, currency: 'EUR' },
            ]),
        ]);
        const result = reconcileFlows(flow);
        expect(result.conflicts).toHaveLength(1);
        expect(result.conflicts[0]).toEqual(expect.objectContaining({
            finding: expect.any(String),
            reason: expect.any(String),
            sources: expect.any(Array),
        }));
        expect(result.valueChanges).toHaveLength(0);
    });

    test('numeric claim registry number ignores a trailing sentence period', () => {
        const result = reconcileFlows({ entries: [
            {
                id: 'flow-1', assetType: 'tražbina', eventType: 'prijava', valueRole: 'claim_balance',
                description: 'Prijava i utvrđenje tražbine Zagrebačke banke d.d.',
                claimRegistryNumber: '200', date: '2019-05-03', value: 27888441.11,
                currency: 'EUR', transferee: 'Zagrebačka banka d.d.',
                quote: 'Tražbina II. višeg isplatnog reda, broj 200.',
            },
            {
                id: 'flow-2', assetType: 'tražbina', eventType: 'ustup', valueRole: 'claim_balance',
                description: 'Ustup tražbine Zagrebačke banke d.d. na DDM INVEST III AG',
                claimRegistryNumber: '200.', date: '2019-09-27', value: 27888441.11,
                currency: 'EUR', transferor: 'Zagrebačka banka d.d.',
                transferee: 'DDM INVEST III AG',
                quote: 'Tražbina II. višeg isplatnog reda broj 200 ustupljena je.',
            },
        ] });

        expect(result.valueChanges).toHaveLength(1);
        expect(result.valueChanges[0]).toEqual(expect.objectContaining({
            linkage: 'claimRegistryNumber',
            originalValue: 27888441.11,
            latestValue: 27888441.11,
        }));
    });

    // AGENTS.md: "Identifiers that look similar are not always the same identity."
    // Normalisation must stay narrow — a register prefix or any letter-bearing
    // identifier keeps its exact form.
    test('does NOT normalise a non-numeric registry number', () => {
        const result = reconcileFlows({ entries: [
            { id: 'p-1', assetType: 'tražbina', eventType: 'prijava', description: 'A',
              claimRegistryNumber: '4 St-2/2013', date: '2020-01-01', value: 100, currency: 'EUR' },
            { id: 'p-2', assetType: 'tražbina', eventType: 'ustup', description: 'B',
              claimRegistryNumber: '4 St-2/2013.', date: '2020-02-01', value: 100, currency: 'EUR',
              transferor: 'X', transferee: 'Y' },
        ] });

        // "4 St-2/2013" and "4 St-2/2013." are NOT reconciled: a letter-bearing
        // identifier is left exactly as found.
        expect(result.valueChanges).toHaveLength(0);
    });

    test('reconciles trailing period on a numeric registry number across three spellings', () => {
        const mk = (id, reg, date) => ({
            id, assetType: 'tražbina', eventType: 'ustup', description: 'Ustup tražbine',
            claimRegistryNumber: reg, date, value: 500, currency: 'EUR',
            transferor: 'A d.o.o.', transferee: 'B d.o.o.',
        });
        const result = reconcileFlows({ entries: [
            mk('a', '200', '2020-01-01'),
            mk('b', '200.', '2020-02-01'),
            mk('c', '200', '2020-03-01'),
        ] });
        expect(result.valueChanges).toHaveLength(1);
        expect(result.valueChanges[0].stages).toHaveLength(3);
    });

    // The defect's real-world consequence: one claim split into two chains
    // renders TWO from->to totals for the same registered claim.
    test('does not split one registered claim into two double-counted chains', () => {
        const result = reconcileFlows({ entries: [
            { id: 'x-1', assetType: 'tražbina', eventType: 'prijava', description: 'Prijava',
              claimRegistryNumber: '200', date: '2019-05-03', value: 27888441.11, currency: 'EUR',
              transferee: 'Zagrebačka banka d.d.' },
            { id: 'x-2', assetType: 'tražbina', eventType: 'ustup', description: 'Ustup',
              claimRegistryNumber: '200.', date: '2019-09-27', value: 27888441.11, currency: 'EUR',
              transferor: 'Zagrebačka banka d.d.', transferee: 'DDM INVEST III AG' },
            { id: 'x-3', assetType: 'tražbina', eventType: 'ustup', description: 'Ustup daljnji',
              claimRegistryNumber: '200', date: '2021-07-27', value: 15522637.98, currency: 'EUR',
              transferor: 'DDM INVEST III AG', transferee: 'Coast d.o.o.' },
        ] });

        const chain = result.valueChanges[0];
        expect(chain.originalValue).toBeNull();
        expect(chain.latestValue).toBeNull();
        expect(chain.delta).toBeNull();
        expect(chain.comparisonStatus).toBe('not-comparable');
        expect(chain.stages.map((stage) => stage.value)).toEqual([27888441.11, 27888441.11, 15522637.98]);
    });

    test('tražbina supersedes chain stays visible without inferring a balance change from assignment price', () => {
        const flow = collectFlows([
            makeAnalysis('a-1', 'prijava.pdf', [
                {
                    description: 'Tražbina vjerovnika prema dužniku Ducanor d.o.o.',
                    assetType: 'tražbina', eventType: 'prijava',
                    transferor: 'Vjerovnik A d.o.o.', value: 84500, currency: 'EUR', date: '2022-06-15',
                },
            ]),
            makeAnalysis('a-2', 'ustup.pdf', [
                {
                    description: 'Tražbina vjerovnika prema dužniku Ducanor d.o.o.',
                    assetType: 'tražbina', eventType: 'ustup',
                    transferor: 'Vjerovnik A d.o.o.', transferee: 'Kupac Tražbina d.o.o.',
                    value: 15000, currency: 'EUR', date: '2023-06-01', supersedes: 'flow-1',
                },
            ]),
        ]);
        const result = reconcileFlows(flow);
        expect(result.conflicts).toHaveLength(0);
        expect(result.valueChanges).toHaveLength(1);
        expect(result.valueChanges[0]).toEqual(expect.objectContaining({
            originalValue: null,
            latestValue: null,
            delta: null,
            comparisonStatus: 'not-comparable',
            finding: expect.stringContaining('promjena salda nije izračunata'),
            sources: expect.any(Array),
        }));
    });

    test('two competing unlinked cessions of the same receivable DO produce a conflict', () => {
        const flow = collectFlows([
            makeAnalysis('a-1', 'ustup-a.pdf', [
                {
                    description: 'Tražbina vjerovnika prema dužniku Gradnja Plus d.o.o.',
                    assetType: 'tražbina', eventType: 'ustup',
                    transferor: 'Vjerovnik A d.o.o.', transferee: 'Kupac Prvi d.o.o.',
                    value: 15000, currency: 'EUR',
                },
            ]),
            makeAnalysis('a-2', 'ustup-b.pdf', [
                {
                    description: 'Tražbina vjerovnika prema dužniku Gradnja Plus d.o.o.',
                    assetType: 'tražbina', eventType: 'ustup',
                    transferor: 'Vjerovnik A d.o.o.', transferee: 'Kupac Drugi d.o.o.',
                    value: 15000, currency: 'EUR',
                },
            ]),
        ]);
        const result = reconcileFlows(flow);
        expect(result.conflicts).toHaveLength(1);
        expect(result.conflicts[0].finding).toMatch(/Konkurentske tvrdnje o istoj tražbini/);
        expect(result.valueChanges).toHaveLength(0);
    });

    test('TR-3: identifier-less competing descriptions are possibly-related, never contradictory', () => {
        const flow = collectFlows([
            makeAnalysis('a-1', 'ustup-a.pdf', [
                {
                    description: 'Ustup tražbine',
                    assetType: 'tražbina', eventType: 'ustup',
                    transferor: 'Nepoznati prenijatelj A', transferee: 'Kupac Prvi d.o.o.',
                    value: 15000, currency: 'EUR',
                },
            ]),
            makeAnalysis('a-2', 'ustup-b.pdf', [
                {
                    description: 'Ustup tražbine',
                    assetType: 'tražbina', eventType: 'ustup',
                    transferor: 'Nepoznati prenijatelj B', transferee: 'Kupac Drugi d.o.o.',
                    value: 15000, currency: 'EUR',
                },
            ]),
        ]);
        const result = reconcileFlows(flow);
        expect(result.conflicts).toHaveLength(0);
        expect(result.valueChanges).toHaveLength(0);
        expect(result.openQuestions).toHaveLength(1);
        expect(result.openQuestions[0]).toEqual(expect.objectContaining({
            kind: 'lifecycle',
            relationship: 'possibly-related',
        }));
        expect(result.openQuestions[0].text).toMatch(/Moguće povezane tvrdnje/);
    });

    test('TR-3: shared filing reference keeps the competing-claims conflict', () => {
        const flow = collectFlows([
            makeAnalysis('a-1', 'ustup-a.pdf', [
                {
                    description: 'Ustup tražbine',
                    assetType: 'tražbina', eventType: 'ustup',
                    transferor: 'Prenijatelj A', transferee: 'Kupac Prvi d.o.o.',
                    filingReference: 'St-2/2013-1196-1',
                    value: 15000, currency: 'EUR',
                },
            ]),
            makeAnalysis('a-2', 'ustup-b.pdf', [
                {
                    description: 'Ustup tražbine',
                    assetType: 'tražbina', eventType: 'ustup',
                    transferor: 'Prenijatelj B', transferee: 'Kupac Drugi d.o.o.',
                    filingReference: 'St-2/2013-1196-1',
                    value: 15000, currency: 'EUR',
                },
            ]),
        ]);
        const result = reconcileFlows(flow);
        expect(result.conflicts).toHaveLength(1);
        expect(result.conflicts[0].finding).toMatch(/Konkurentske tvrdnje o istoj tražbini/);
    });

    test('TR-3: description-fallback-only chain links as supersedes-inferred', () => {
        const flow = collectFlows([
            makeAnalysis('a-1', 'prijava.pdf', [
                {
                    description: 'Tražbina vjerovnika prema dužniku Ducanor d.o.o.',
                    assetType: 'tražbina', eventType: 'prijava',
                    transferor: 'Vjerovnik A d.o.o.', value: 84500, currency: 'EUR', date: '2022-06-15',
                },
            ]),
            makeAnalysis('a-2', 'ustup.pdf', [
                {
                    description: 'Tražbina vjerovnika prema dužniku Ducanor d.o.o.',
                    assetType: 'tražbina', eventType: 'ustup',
                    transferor: 'Vjerovnik A d.o.o.', transferee: 'Kupac Tražbina d.o.o.',
                    value: 15000, currency: 'EUR', date: '2023-06-01',
                    supersedes: 'Tražbina vjerovnika prema dužniku Ducanor d.o.o.',
                },
            ]),
        ]);
        const result = reconcileFlows(flow);
        expect(result.conflicts).toHaveLength(0);
        expect(result.valueChanges).toHaveLength(1);
        expect(result.valueChanges[0].linkage).toBe('supersedes-inferred');
    });

    test('TR-3: supersedes resolution reports its basis tier', () => {
        const {
            resolveSupersedesTarget,
            resolveSupersedesTargetWithBasis,
            sharesLifecycleIdentifiers,
        } = require('../../court-analysis/reasoning/ledger/propertyFlow');
        const byId = new Map([['flow-1', { id: 'flow-1' }]]);
        const pool = [
            { id: 'flow-1', description: 'Prijava tražbine', claimRegistryNumber: '106' },
            { id: 'flow-2', description: 'Ustup tražbine', filingReference: 'St-2/2013-1196-1' },
        ];
        // Legacy return shape is untouched.
        expect(resolveSupersedesTarget('flow-1', byId, pool)).toEqual({ id: 'flow-1' });
        expect(resolveSupersedesTargetWithBasis('flow-1', byId, pool)).toEqual({
            target: { id: 'flow-1' }, basis: 'id',
        });
        expect(resolveSupersedesTargetWithBasis('106', byId, pool).basis).toBe('registry');
        expect(resolveSupersedesTargetWithBasis('St-2/2013-1196-1', byId, pool).basis).toBe('filing');
        expect(resolveSupersedesTargetWithBasis('Ustup tražbine', byId, pool).basis).toBe('description');
        expect(resolveSupersedesTargetWithBasis('nepostojeće', byId, pool)).toEqual({ target: null, basis: null });

        expect(sharesLifecycleIdentifiers([
            { transferor: 'A d.o.o.', transferee: 'B d.o.o.' },
            { transferor: 'C d.o.o.', transferee: 'D d.o.o.' },
        ])).toBe(false);
        expect(sharesLifecycleIdentifiers([
            { transferor: 'A d.o.o.', transferee: 'B d.o.o.' },
            { transferor: 'A d.o.o.', transferee: 'D d.o.o.' },
        ])).toBe(true);
        expect(sharesLifecycleIdentifiers([
            { description: 'x', date: '2023-01-01' },
            { description: 'y', date: '2023-01-01' },
        ])).toBe(true);
    });

    test('unresolvable supersedes reference degrades to standalone — never throws', () => {
        const flow = collectFlows([
            makeAnalysis('a-1', 'ustup.pdf', [
                {
                    description: 'Tražbina vjerovnika prema dužniku Nepoznati d.o.o.',
                    assetType: 'tražbina', eventType: 'ustup',
                    transferor: 'Vjerovnik A d.o.o.', transferee: 'Kupac X d.o.o.',
                    value: 5000, currency: 'EUR', supersedes: 'flow-999',
                },
            ]),
        ]);
        let result;
        expect(() => { result = reconcileFlows(flow); }).not.toThrow();
        expect(result.conflicts).toHaveLength(0);
        expect(result.valueChanges).toHaveLength(0);
    });

    test('stecaj-klaster eval fixture chain reconciles to a timeline, not a conflict', () => {
        const fixture = require('../fixtures/eval/stecaj-klaster.fixture.json');
        const pkg = attachAnalysesToEvidencePackage(
            fixture.basePackage,
            [{ analysis: { individualAnalyses: fixture.analyses } }],
            null
        );
        expect(pkg.flows.entries.filter((entry) => entry.kind === 'property')).toHaveLength(3);
        const result = pkg.reconciliation;
        expect(result.valueChanges).toHaveLength(1);
        expect(result.valueChanges[0]).toEqual(expect.objectContaining({
            originalValue: null,
            latestValue: null,
            comparisonStatus: 'not-comparable',
        }));
        expect(result.conflicts).toHaveLength(0);
    });

    test('amount entries remain in the unified flow without a property-only adapter', () => {
        const analyses = [
            { id: 'a-1', fileName: 'x.pdf', caseNumber: 'C', amounts: [{ description: 'Polog', amount: 1200, currency: 'EUR' }] },
        ];
        const flow = collectFlows(analyses);
        expect(flow.entries).toHaveLength(1);
        expect(flow.entries[0].kind).toBe('amount');
        expect(flow.entries.filter((entry) => entry.kind === 'property')).toHaveLength(0);
    });

    test('coverage gains a grounding dimension without changing existing shape', () => {        const fixture = require('../fixtures/eval/stecaj-klaster.fixture.json');
        const pkg = attachAnalysesToEvidencePackage(
            fixture.basePackage,
            [{ analysis: { individualAnalyses: fixture.analyses } }],
            null
        );
        expect(pkg.coverage).toEqual(expect.objectContaining({
            analyzed: 3, failed: 0, total: 3,
            groundedClaims: expect.any(Number),
            totalClaims: expect.any(Number),
        }));
        // 3 amounts + 3 propertyFlow entries across the fixture.
        expect(pkg.coverage.totalClaims).toBe(6);
    });

    test('K-02/K-03: property values consolidate to EUR and reconcile across currencies', () => {
        const flow = collectFlows([
            makeAnalysis('a-1', 'doc1.pdf', [
                { description: 'Proizvodni strojevi pogona Rijeka', assetType: 'pokretnina', transferee: 'Kupac A d.o.o.', value: 7534.5, currency: 'HRK' },
            ]),
            makeAnalysis('a-2', 'doc2.pdf', [
                { description: 'Proizvodni strojevi pogona Rijeka', assetType: 'pokretnina', transferee: 'Kupac A d.o.o.', value: 1000, currency: 'EUR' },
            ]),
        ]);
        expect(flow.entries[0].valueEur).toBe(1000);
        expect(flow.entries[0].valueEurSource).toBe('converted');
        expect(flow.entries[1].valueEur).toBe(1000);
        // Same EUR-scale value, same transferee → no conflict.
        expect(reconcileFlows(flow).conflicts).toHaveLength(0);
    });

    test('J-03/J-04: tražbina entries carry rank and registry identifiers', () => {        const flow = collectFlows([
            makeAnalysis('a-1', 'prijava.pdf', [
                {
                    description: 'Tražbina CroGo d.o.o.',
                    assetType: 'tražbina',
                    eventType: 'prijava',
                    value: 84500,
                    currency: 'EUR',
                    isplatniRed: 'drugi viši isplatni red',
                    claimRegistryNumber: '106',
                    filingReference: 'St-2/2013-1196-1',
                },
            ]),
        ]);
        expect(flow.entries[0]).toEqual(expect.objectContaining({
            isplatniRed: 'drugi viši isplatni red',
            claimRegistryNumber: '106',
            filingReference: 'St-2/2013-1196-1',
        }));
    });

    test('L-01: shared claimRegistryNumber forms a timeline without fuzzy matching', () => {
        const flow = collectFlows([
            makeAnalysis('a-1', 'prijava.pdf', [
                {
                    // Deliberately different prose: only the stable ID joins them.
                    description: 'Prijava potraživanja vjerovnika CroGo',
                    assetType: 'tražbina', eventType: 'prijava',
                    value: 177218.01, currency: 'HRK', date: '2022-06-15',
                    claimRegistryNumber: '106',
                },
            ]),
            makeAnalysis('a-2', 'rjesenje.pdf', [
                {
                    description: 'Utvrđena tražbina drugog višeg isplatnog reda',
                    assetType: 'tražbina', eventType: 'namirenje',
                    value: 23520, currency: 'EUR', date: '2023-06-01',
                    claimRegistryNumber: '106',
                },
            ]),
        ]);
        const result = reconcileFlows(flow);
        expect(result.conflicts).toHaveLength(0);
        expect(result.valueChanges).toHaveLength(1);
        expect(result.valueChanges[0]).toEqual(expect.objectContaining({
            linkage: 'claimRegistryNumber',
        }));
    });

    test('L-01: explicit supersedes resolves by registry number, not flow-N', () => {
        const flow = collectFlows([
            makeAnalysis('a-1', 'prijava.pdf', [
                {
                    description: 'Tražbina vjerovnika prema dužniku Kerum d.o.o. u stečaju',
                    assetType: 'tražbina', eventType: 'prijava',
                    value: 84500, currency: 'EUR', date: '2022-06-15',
                    claimRegistryNumber: '106',
                },
            ]),
            makeAnalysis('a-2', 'ustup.pdf', [
                {
                    description: 'Tražbina vjerovnika prema dužniku Kerum d.o.o. u stečaju',
                    assetType: 'tražbina', eventType: 'ustup',
                    value: 15000, currency: 'EUR', date: '2023-06-01',
                    supersedes: '106',
                },
            ]),
        ]);
        const result = reconcileFlows(flow);
        expect(result.conflicts).toHaveLength(0);
        expect(result.valueChanges).toHaveLength(1);
        expect(result.valueChanges[0].linkage).toBe('supersedes');
    });

    test('L-02: citation-linked entries join the chain via context analyses', () => {
        const analyses = [
            {
                id: 'a-1', fileName: 'prijava.pdf', caseNumber: 'St-2/2013',
                amounts: [],
                propertyFlow: [{
                    description: 'Tražbina vjerovnika prema dužniku Gradnja Plus d.o.o.',
                    assetType: 'tražbina', eventType: 'prijava',
                    transferor: 'Vjerovnik A d.o.o.', transferee: 'Kupac Prvi d.o.o.',
                    value: 84500, currency: 'EUR', date: '2022-06-15',
                    filingReference: 'St-2/2013-1196-1',
                }],
                citedFilingReferences: [],
            },
            {
                id: 'a-2', fileName: 'zalba.pdf', caseNumber: 'St-2/2013',
                amounts: [],
                propertyFlow: [{
                    description: 'Tražbina vjerovnika prema dužniku Gradnja Plus d.o.o.',
                    assetType: 'tražbina', eventType: 'ustup',
                    transferor: 'Vjerovnik A d.o.o.', transferee: 'Kupac Drugi d.o.o.',
                    value: 15000, currency: 'EUR', date: '2023-06-01',
                    filingReference: 'St-2/2013-1214',
                }],
                citedFilingReferences: ['St-2/2013-1196-1'],
            },
        ];
        const flow = collectFlows(analyses);
        // Without the citation signal this is a competing-claims conflict.
        expect(reconcileFlows(flow).conflicts).toHaveLength(1);
        // With it, the pair joins one timeline.
        const linked = reconcileFlows(flow, { analyses });
        expect(linked.conflicts).toHaveLength(0);
        expect(linked.valueChanges).toHaveLength(1);
    });

    test('canonical flow entries preserve the frozen shape and provenance', () => {
        const flow = collectFlows([
            {
                id: 'a-1', fileName: 'doc.pdf', caseNumber: 'Stč-2150/2022',
                entryDate: '2023-05-17',
                amounts: [{ description: 'Polog', amount: 1200, currency: 'EUR' }],
                propertyFlow: [{
                    description: 'Tražbina vjerovnika prema dužniku iz podneska',
                    assetType: 'tražbina', eventType: 'prijava',
                    value: 5000, currency: 'EUR', grounded: true,
                    sourcePages: [3], sourceChunkId: 'chunk-3',
                    isplatniRed: 'drugi viši isplatni red',
                    claimRegistryNumber: '106', filingReference: 'St-2/2013-1196-1',
                }],
            },
        ]);
        expect(flow.entries).toHaveLength(2);
        const [amount, property] = flow.entries;
        expect(amount.kind).toBe('amount');
        expect(property).toEqual(expect.objectContaining({
            id: 'flow-2',
            kind: 'property',
            canonicalPartyId: null,
            amountEur: 5000,
            sourceAmount: 5000,
            sourceCurrency: 'EUR',
            sourcePages: [3],
            sourceChunkId: 'chunk-3',
            docId: 'a-1',
            grounded: true,
            crossCategoryFactId: null,
            valueChanges: [],
        }));
    });

    test('canonical property flow entries retain lifecycle identifiers', () => {
        const flow = collectFlows([{
            id: 'a-1',
            propertyFlow: [{
                description: 'Tražbina vjerovnika prema dužniku iz podneska',
                assetType: 'tražbina', eventType: 'ustup',
                value: 248.86, currency: 'EUR', amountHrk: 1500,
                claimRegistryNumber: '106', filingReference: 'St-2/2013-1196-1',
                date: '2023-06-01', supersedes: 'previous claim',
            }],
        }]);
        expect(flow.entries[0]).toEqual(expect.objectContaining({
            kind: 'property',
            assetType: 'tražbina',
            eventType: 'ustup',
            valueRole: null,
            claimRegistryNumber: '106',
            filingReference: 'St-2/2013-1196-1',
            value: 248.86,
        }));
    });

    test('canonical flow IDs resolve supersedes links across entries', () => {        const flow = collectFlows([
            makeAnalysis('a-1', 'prijava.pdf', [
                {
                    description: 'Tražbina vjerovnika prema dužniku Ducanor d.o.o.',
                    assetType: 'tražbina', eventType: 'prijava',
                    value: 84500, currency: 'EUR', date: '2022-06-15',
                },
            ]),
            makeAnalysis('a-2', 'ustup.pdf', [
                {
                    description: 'Tražbina vjerovnika prema dužniku Ducanor d.o.o.',
                    assetType: 'tražbina', eventType: 'ustup',
                    value: 15000, currency: 'EUR', date: '2023-06-01', supersedes: 'flow-1',
                },
            ]),
        ]);
        expect(flow.entries[1].supersedes).toBe('flow-1');
        const result = reconcileFlows(flow);
        expect(result.valueChanges).toHaveLength(1);
    });

    test('value-change timeline orders mixed ISO and Croatian date formats chronologically', () => {
        const { buildValueChangeTimeline } = require('../../court-analysis/reasoning/ledger/propertyFlow');
        const timeline = buildValueChangeTimeline([
            // Lexicographically "15.06.2022." > "2023-06-01" — string sorting
            // would put the 2022 stage last and invert original/latest values.
            { id: 'flow-2', description: 'Tražbina', value: 15000, currency: 'EUR', date: '2023-06-01', valueRole: 'claim_balance', sourceId: 's-2', fileName: 'b.pdf' },
            { id: 'flow-1', description: 'Tražbina', value: 84500, currency: 'EUR', date: '15.06.2022.', valueRole: 'claim_balance', sourceId: 's-1', fileName: 'a.pdf' },
        ], 'test');
        expect(timeline.stages.map((s) => s.id)).toEqual(['flow-1', 'flow-2']);
        expect(timeline.originalValue).toBe(84500);
        expect(timeline.latestValue).toBe(15000);
    });

    test('analysis role cap leaves headroom for J-era schema on dense documents', () => {
        const { OPENROUTER_ROLE_CONFIG } = require('../../llm/openrouterConfig');
        expect(OPENROUTER_ROLE_CONFIG.analysis.maxOutputTokens).toBeGreaterThanOrEqual(16384);
        // Dense synthetic document: 30 amounts with verbatim quotes + identity
        // fields + 10 property entries + 12 procedural events with full quotes.
        // At ~4 chars/token, the analysis cap must hold this with margin.
        const dense = {
            caseNumber: 'Stč-2150/2022',
            decisionDate: '2023-02-10',
            summary: 'S'.repeat(2000),
            amounts: Array.from({ length: 30 }, (_, i) => ({
                description: `Stavka broj ${i + 1} za troškove postupka`,
                amount: 1000 + i,
                currency: 'EUR',
                direction: 'obveza',
                payerName: 'Dužnik d.o.o.',
                payerOib: '12345678901',
                recipientName: 'Vjerovnik d.o.o.',
                recipientOib: '10987654321',
                isplatniRed: 'drugi viši isplatni red',
                claimRegistryNumber: `${100 + i}`,
                filingReference: `St-2/2013-${1196 + i}-1`,
                quote: 'Q'.repeat(160),
            })),
            propertyFlow: Array.from({ length: 10 }, (_, i) => ({
                description: `Imovina broj ${i + 1}`,
                assetType: 'pokretnina',
                value: 5000 + i,
                currency: 'EUR',
                isplatniRed: 'drugi viši isplatni red',
                claimRegistryNumber: `${100 + i}`,
                filingReference: `St-2/2013-${1196 + i}-1`,
                quote: 'Q'.repeat(160),
            })),
            proceduralEvents: Array.from({ length: 12 }, (_, i) => ({
                eventType: 'appellate-decision',
                instance: 'VTS RH',
                outcome: 'unknown',
                finalityStated: 'unknown',
                date: `2026-06-${String(i + 1).padStart(2, '0')}`,
                filingReference: `St-2/2013-${1200 + i}`,
                targetFilingReference: `St-2/2013-${1100 + i}`,
                description: `Rješenje u žalbenom postupku broj ${i + 1}`,
                quote: 'Q'.repeat(240),
            })),
            citedFilingReferences: ['St-2/2013-1214', 'St-2/2013-1215'],
        };
        const chars = JSON.stringify(dense).length;
        const estimatedCapacity = OPENROUTER_ROLE_CONFIG.analysis.maxOutputTokens * 4;
        expect(chars).toBeLessThan(estimatedCapacity * 0.75);
    });
    test('claim-balance change ignores linked payment and assignment amounts', () => {
        const result = reconcileFlows({ entries: [
            { id: 'claim-1', assetType: 'tražbina', eventType: 'prijava', valueRole: 'claim_balance',
              description: 'Tražbina 200', claimRegistryNumber: '200', date: '2020-01-01',
              value: 100, currency: 'EUR' },
            { id: 'payment-1', assetType: 'tražbina', eventType: 'namirenje', valueRole: 'payment_amount',
              description: 'Djelomično namirenje tražbine 200', claimRegistryNumber: '200',
              date: '2021-01-01', value: 25, currency: 'EUR' },
            { id: 'claim-2', assetType: 'tražbina', eventType: 'prijava', valueRole: 'claim_balance',
              description: 'Preostala tražbina 200', claimRegistryNumber: '200', date: '2022-01-01',
              value: 75, currency: 'EUR' },
        ] });

        expect(result.valueChanges).toHaveLength(1);
        expect(result.valueChanges[0]).toEqual(expect.objectContaining({
            originalValue: 100,
            latestValue: 75,
            delta: -25,
            comparisonStatus: 'comparable',
        }));
        expect(result.valueChanges[0].stages.map((stage) => stage.value)).toEqual([100, 25, 75]);
    });

    test('does not compare explicitly labelled claim balances across unsupported currencies', () => {
        const result = reconcileFlows({ entries: [
            { id: 'claim-eur', assetType: 'tražbina', eventType: 'prijava', valueRole: 'claim_balance',
              description: 'Tražbina 202', claimRegistryNumber: '202', date: '2020-01-01',
              value: 100, currency: 'EUR' },
            { id: 'claim-hrk', assetType: 'tražbina', eventType: 'prijava', valueRole: 'claim_balance',
              description: 'Tražbina 202', claimRegistryNumber: '202', date: '2021-01-01',
              value: 753.45, currency: 'HRK' },
        ] });

        expect(result.valueChanges[0]).toEqual(expect.objectContaining({
            originalValue: null,
            latestValue: null,
            delta: null,
            comparisonStatus: 'not-comparable',
        }));
    });

    test('linked amounts without explicit comparable roles remain events, not balance deltas', () => {
        const result = reconcileFlows({ entries: [
            { id: 'claim-1', assetType: 'tražbina', eventType: 'prijava', description: 'Tražbina 201',
              claimRegistryNumber: '201', value: 100, currency: 'EUR' },
            { id: 'payment-1', assetType: 'tražbina', eventType: 'namirenje', description: 'Namirenje 201',
              claimRegistryNumber: '201', value: 25, currency: 'EUR' },
        ] });

        expect(result.valueChanges[0]).toEqual(expect.objectContaining({
            originalValue: null,
            latestValue: null,
            delta: null,
            comparisonStatus: 'not-comparable',
        }));
        expect(result.valueChanges[0].stages.map((stage) => stage.value)).toEqual([100, 25]);
    });
});
