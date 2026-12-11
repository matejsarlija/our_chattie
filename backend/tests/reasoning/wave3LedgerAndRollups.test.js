'use strict';

const { deriveTrackKey, buildSupersessionGraph } = require('../../court-analysis/reasoning/ledger/supersessionGraph');
const { buildFactLedger, dedupeLedgerRows } = require('../../court-analysis/reasoning/ledger/factLedger');
const { collectFlows } = require('../../court-analysis/reasoning/ledger/flow');
const { reconcileFlows } = require('../../court-analysis/reasoning/ledger/reconciliation');
const { reconcileTrazbinaLifecycle } = require('../../court-analysis/reasoning/ledger/propertyFlow');
const { normalizePaymentRank } = require('../../court-analysis/reasoning/ledger/paymentRank');
const { attachAnalysesToEvidencePackage } = require('../../court-analysis/reasoning/ledger/evidencePackage');
const { buildCreditorDigest, buildSynthesisInput } = require('../../court-analysis/reasoning/synthesis/synthesisInputBuilder');
const { buildFallbackReport } = require('../../court-analysis/reasoning/synthesis/fallbackReportBuilder');
const { resolveFactRetrievalChunkIds } = require('../../court-analysis/reasoning/retrieval/factChunkResolver');

describe('Wave 3 (Phase 2): Supersession Graph, FactLedger, Deduping & Rollups', () => {
    test('deriveTrackKey handles ispitane_trazbine, 3.+ djelomicna dioba, multi_red, and ignores quote-only ruling mentions', () => {
        expect(deriveTrackKey({
            fileName: 'Tablica ispitanih tražbina.pdf',
            summary: 'I. i II. viši isplatni red',
        })).toBe('ispitane_trazbine|multi_red|none|all');

        expect(deriveTrackKey({
            fileName: '3. djelomična dioba.pdf',
            summary: 'II. viši isplatni red',
        })).toBe('djelomicna_3|II_visi_red|none|all');

        expect(deriveTrackKey({
            fileName: 'Popis.pdf',
            proceduralEvents: [{ filingReference: '4 St-2/2013-100' }],
            amounts: [{ quote: 'Prema rješenju suda iznos je 100 EUR' }],
        })).toBe('snapshot|unclassified|none|all');
    });

    test('supersessionGraph infers chronological supersedes on snapshot tracks, preserves sibling activeDocIds on amends, and deactivates overturned rulings', () => {
        const graph = buildSupersessionGraph([
            {
                id: 'dioba-v1',
                docId: 'dioba-v1',
                fileName: '1. djelomična dioba.pdf',
                decisionDate: '2020-01-10',
                docLane: 'creditor_schedule',
                amounts: [{ description: 'Stavka', recipientName: 'INA d.d.', amount: 100, currency: 'EUR' }],
            },
            {
                id: 'dioba-v2',
                docId: 'dioba-v2',
                fileName: '1. djelomična dioba nova.pdf',
                decisionDate: '2021-02-15',
                docLane: 'creditor_schedule',
                amounts: [{ description: 'Stavka', recipientName: 'INA d.d.', amount: 200, currency: 'EUR' }],
            },
            {
                id: 'ruling-1',
                docId: 'ruling-1',
                fileName: 'Rješenje.pdf',
                decisionDate: '2022-03-01',
                docLane: 'court_ruling',
                proceduralEvents: [{ filingReference: '4 St-2/2013-500' }],
            },
            {
                id: 'appeal-ruling',
                docId: 'appeal-ruling',
                fileName: 'Drugostupanjsko rješenje.pdf',
                decisionDate: '2022-09-01',
                docLane: 'court_ruling',
                proceduralEvents: [{
                    eventType: 'appellate-decision',
                    outcome: 'modified (preinačeno)',
                    targetFilingReference: 'St-2/2013-500',
                    filingReference: 'Pž-100/2022',
                }],
            },
        ]);

        expect(graph.edges.some((e) => e.fromDocId === 'dioba-v2' && e.toDocId === 'dioba-v1' && e.type === 'supersedes')).toBe(true);
        expect(graph.edges.some((e) => e.fromDocId === 'appeal-ruling' && e.toDocId === 'ruling-1' && e.type === 'overturns')).toBe(true);
        expect(graph.activeFrontierDocIds).toContain('dioba-v2');
        expect(graph.activeFrontierDocIds).not.toContain('dioba-v1');
        expect(graph.activeFrontierDocIds).not.toContain('ruling-1');
    });

    test('attachAnalysesToEvidencePackage keeps Plane A patch.amounts immutable', () => {
        const patchAnalysis = {
            docId: 'patch-1',
            text: 'Ispravak.pdf',
            aiResult: {
                caseNumber: '4 St-2/2013',
                proceduralEvents: [{ eventType: 'correction', filingReference: '4 St-2/2013-11', targetFilingReference: '4 St-2/2013-10' }],
                amounts: [{ claimRegistryNumber: '10', description: 'Udio', amount: 1.2, currency: '%', amountRole: 'line_item' }],
            },
        };
        const pkg = attachAnalysesToEvidencePackage({
            packageType: 'ClusterEvidencePackage',
            reasoningScope: 'single-cluster',
            selectedClusterIds: ['4 St-2/2013'],
            clusterId: '4 St-2/2013',
            entries: [],
            documentLinks: [],
            query: { type: 'case_number', value: '4 St-2/2013' },
        }, [{
            analysis: {
                individualAnalyses: [
                    {
                        docId: 'base-1',
                        text: 'Diobeni popis.pdf',
                        aiResult: {
                            caseNumber: '4 St-2/2013',
                            proceduralEvents: [{ filingReference: '4 St-2/2013-10' }],
                            amounts: [{ claimRegistryNumber: '10', description: 'Udio', amount: 1.5, currency: '%', amountRole: 'line_item' }],
                        },
                    },
                    patchAnalysis,
                ],
            },
        }], null);

        expect(pkg.analyses[1].amounts).toHaveLength(1);
        expect(pkg.analyses[1].amounts[0].amount).toBe(1.2);
    });

    test('flow.js preserves subtotal and excludes total/subtotal/rejected/crossCategory echoes from currencyTotals', () => {
        const flows = collectFlows([
            {
                id: 'doc-1',
                amounts: [
                    { description: 'Stavka 1', amount: 100, currency: 'EUR', amountRole: 'line_item', crossCategoryFactId: 'cx-1' },
                    { description: 'Međuzbroj', amount: 100, currency: 'EUR', amountRole: 'subtotal' },
                    { description: 'Ukupno', amount: 100, currency: 'EUR', amountRole: 'total' },
                    { description: 'Osporeno', amount: 500, currency: 'EUR', amountRole: 'line_item', direction: 'osporeno' },
                ],
                propertyFlow: [
                    { description: 'Echo', value: 100, currency: 'EUR', assetType: 'tražbina', crossCategoryFactId: 'cx-1' },
                ],
            },
        ]);

        expect(flows.entries.find((e) => e.description === 'Međuzbroj').amountRole).toBe('subtotal');
        expect(flows.eurTotal).toBe(100);
        expect(flows.currencyTotals.EUR).toBe(100);
    });

    test('factLedger normalizes kn/direction, rejects Kamate as rank, prefers active-frontier on byte-identical duplicates, and collapses within-doc near-duplicates', () => {
        const rows = buildFactLedger([
            {
                id: 'doc-superseded',
                docId: 'doc-superseded',
                contentHash: 'same-hash',
                decisionDate: '2022-05-01',
                amounts: [
                    { description: 'Tražbina', recipientName: 'Vjerovnik A', recipientOib: '12345678903', amount: 753.45, currency: 'kn', direction: 'odbijeno', isplatniRed: 'Kamate', amountRole: 'line_item', quote: '753,45 kn' },
                ],
            },
            {
                id: 'doc-active',
                docId: 'doc-active',
                contentHash: 'same-hash',
                decisionDate: '2022-05-01',
                amounts: [
                    { description: 'Tražbina', recipientName: 'Vjerovnik A', recipientOib: '12345678903', amount: 753.45, currency: 'kn', direction: 'odbijeno', isplatniRed: 'Kamate', amountRole: 'line_item', quote: '753,45 kn' },
                ],
            },
            {
                id: 'doc-overlap',
                docId: 'doc-overlap',
                contentHash: 'overlap-hash',
                amounts: [
                    { description: 'Prijavljena tražbina za robu', recipientName: 'Vjerovnik B', recipientOib: '16582230172', amount: 1000, currency: 'EUR', amountRole: 'line_item', claimRegistryNumber: '1' },
                    { description: 'Prijavljena tražbina za robu', recipientName: 'Vjerovnik B', recipientOib: '16582230172', amount: 1000, currency: 'EUR', amountRole: 'line_item', claimRegistryNumber: '1' },
                    { description: 'Prijavljena tražbina za robu', recipientName: 'Vjerovnik B', recipientOib: '16582230172', amount: 1000, currency: 'EUR', amountRole: 'line_item', claimRegistryNumber: '2' },
                ],
            },
        ]);

        const deduped = dedupeLedgerRows(rows, { activeFrontierDocIds: ['doc-active', 'doc-overlap'] });
        const credA = deduped.find((r) => r.parties?.recipientOib === '12345678903');
        expect(credA.docId).toBe('doc-active');
        expect(credA.currency).toBe('HRK');
        expect(credA.direction).toBe('rejected');
        expect(credA.isplatniRed).toBeNull();
        expect(credA.valueEur).toBeCloseTo(100, 2);

        const credBRows = deduped.filter((r) => r.parties?.recipientOib === '16582230172');
        expect(credBRows).toHaveLength(2);
        expect(normalizePaymentRank('II.isplatni red').rank).toBe(2);
    });

    test('buildCreditorDigest excludes payers and non-EUR raw values, buckets by rank, and sums multi-tranche distributions', () => {
        const digest = buildCreditorDigest({
            supersessionGraph: {
                activeFrontierDocIds: ['d1', 'd2'],
                documents: [
                    { docId: 'd1', trackKey: 'djelomicna_1|I_visi_red|none|all' },
                    { docId: 'd2', trackKey: 'djelomicna_2|II_visi_red|none|all' },
                ],
            },
            canonicalParties: [
                { canonicalPartyId: 'oib:12345678903', canonicalName: 'Creditor A', oib: '12345678903', roles: ['vjerovnik'] },
                { canonicalPartyId: 'oib:16582230172', canonicalName: 'Debtor d.o.o.', oib: '16582230172', roles: ['duznik'] },
            ],
            flows: {
                entries: [
                    { docId: 'd1', kind: 'amount', amountRole: 'line_item', recipientCanonicalPartyId: 'oib:12345678903', valueEur: 100, currency: 'EUR', isplatniRed: 'I. viši isplatni red' },
                    { docId: 'd2', kind: 'amount', amountRole: 'line_item', recipientCanonicalPartyId: 'oib:12345678903', valueEur: 200, currency: 'EUR', isplatniRed: 'II. viši isplatni red' },
                    { docId: 'd1', kind: 'amount', amountRole: 'line_item', recipientCanonicalPartyId: 'oib:12345678903', value: 999999, valueEur: null, currency: 'USD', isplatniRed: 'I. viši isplatni red' },
                    { docId: 'd1', kind: 'amount', amountRole: 'line_item', payerCanonicalPartyId: 'oib:16582230172', canonicalPartyId: 'oib:16582230172', valueEur: 5000, currency: 'EUR' },
                ],
            },
        });

        expect(digest.topCreditors).toHaveLength(1);
        expect(digest.topCreditors[0].totalEur).toBe(300);
        expect(digest.byIsplatniRed).toEqual([
            { isplatniRed: 'II. viši isplatni red', count: 1, totalEur: 200, paidEur: 0 },
            { isplatniRed: 'I. viši isplatni red', count: 1, totalEur: 100, paidEur: 0 },
        ]);
    });

    test('reconciliation preserves cession chains across superseded prijava and avoids single-doc line_item conflicts', () => {
        const flows = collectFlows([
            {
                id: 'doc-old',
                amounts: [],
                propertyFlow: [
                    { description: 'Tražbina po kreditu', assetType: 'tražbina', eventType: 'prijava', claimRegistryNumber: '55', value: 1000, currency: 'EUR', valueRole: 'claim_balance', date: '2019-01-01' },
                ],
            },
            {
                id: 'doc-new',
                amounts: [
                    { description: 'Potraživanja od kupaca u zemlji', amount: 100, currency: 'EUR', amountRole: 'line_item' },
                    { description: 'Potraživanja od kupaca u zemlji', amount: 250, currency: 'EUR', amountRole: 'line_item' },
                ],
                propertyFlow: [
                    { description: 'Tražbina po kreditu', assetType: 'tražbina', eventType: 'ustup', claimRegistryNumber: '55', value: 800, currency: 'EUR', valueRole: 'claim_balance', date: '2020-01-01' },
                ],
            },
        ]);

        const res = reconcileFlows(flows, { activeFrontierDocIds: ['doc-new'] });
        expect(res.conflicts).toHaveLength(0);
        expect(res.valueChanges).toHaveLength(1);
        expect(res.valueChanges[0].delta).toBe(-200);

        // No self-loops and distinct ranks scope claimRegistryNumber
        const lifecycle = reconcileTrazbinaLifecycle([
            { id: 'f1', description: 'Claim X', assetType: 'tražbina', claimRegistryNumber: '10', isplatniRed: 'I. viši isplatni red', supersedes: 'f1', value: 100, currency: 'EUR' },
            { id: 'f2', description: 'Claim X', assetType: 'tražbina', claimRegistryNumber: '10', isplatniRed: 'II. viši isplatni red', value: 200, currency: 'EUR' },
        ]);
        expect(lifecycle.valueChanges).toHaveLength(0);
    });

    test('factChunkResolver returns null sourceChunkId on unmatched quotes and maps whitespace-normalized matches to real offsets', () => {
        const fullText = 'Uvodni tekst dokumenta.   Vjerovnik   INA d.d.   potražuje   500,00 EUR.';
        const chunks = [
            { id: 'ch-1', text: fullText, metadata: { startIndex: 0, endIndex: fullText.length } },
        ];
        const resolved = resolveFactRetrievalChunkIds({
            amounts: [
                { quote: 'Vjerovnik INA d.d. potražuje 500,00 EUR.' },
                { quote: 'Ovaj citat uopće ne postoji u dokumentu' },
            ],
        }, chunks, fullText);

        expect(resolved.amounts[0].sourceChunkId).toBe('ch-1');
        expect(resolved.amounts[0].sourceStartIndex).toBe(fullText.indexOf('Vjerovnik'));
        expect(resolved.amounts[0].sourceEndIndex).toBe(fullText.length);
        expect(resolved.amounts[1].sourceChunkId).toBeNull();
        expect(resolved.amounts[1].sourceStartIndex).toBeNull();
    });

    test('non-snapshot court rulings sharing a repeated claim take Math.max instead of multiplying Nx, while distinct distributions still sum', () => {
        const makeRuling = (docId, filingRef, amount) => ({
            caseResult: { caseNumber: 'St-2/2013', court: 'TS Split', participants: [] },
            analysis: {
                individualAnalyses: [{
                    id: docId,
                    docId,
                    contentHash: `hash-${docId}`,
                    fileName: `Rjesenje_${docId}.pdf`,
                    docLane: 'court_ruling',
                    entryDate: '2024-01-10',
                    aiResult: {
                        filingReference: filingRef,
                        documentParties: [{ name: 'Creditor Repeated d.o.o.', oib: '12345678903', role: 'vjerovnik' }],
                        amounts: [{
                            description: 'Utvrđena tražbina',
                            amount,
                            currency: 'EUR',
                            amountRole: 'line_item',
                            recipientName: 'Creditor Repeated d.o.o.',
                            recipientOib: '12345678903',
                            isplatniRed: 'II. viši isplatni red',
                            quote: `Utvrđena tražbina ${amount} EUR`,
                        }],
                        propertyFlow: [],
                        proceduralEvents: [],
                    },
                }],
            },
        });

        const pkg = attachAnalysesToEvidencePackage(
            { query: { type: 'case_number', value: 'St-2/2013' }, entries: [] },
            [
                makeRuling('doc-r1', 'St-2/2013-101', 10000),
                makeRuling('doc-r2', 'St-2/2013-202', 10000),
                makeRuling('doc-r3', 'St-2/2013-303', 10000),
            ],
        );

        const party = pkg.canonicalParties.find((p) => p.oib === '12345678903');
        expect(party.activeClaimTotalEur).toBe(10000);

        const digest = buildCreditorDigest(pkg);
        expect(digest.topCreditors).toHaveLength(1);
        expect(digest.topCreditors[0].totalEur).toBe(10000);

        // Distinct distribution snapshots (djelomicna_1 + djelomicna_2) still sum
        const distDigest = buildCreditorDigest({
            supersessionGraph: {
                activeFrontierDocIds: ['d1', 'd2'],
                documents: [
                    { docId: 'd1', trackKey: 'djelomicna_1|II_visi_red|none|all' },
                    { docId: 'd2', trackKey: 'djelomicna_2|II_visi_red|none|all' },
                ],
            },
            canonicalParties: [{ canonicalPartyId: 'oib:12345678903', canonicalName: 'Creditor Repeated d.o.o.', oib: '12345678903' }],
            flows: {
                entries: [
                    { docId: 'd1', kind: 'amount', amountRole: 'paid', recipientCanonicalPartyId: 'oib:12345678903', valueEur: 2500, currency: 'EUR', isplatniRed: 'II. viši isplatni red' },
                    { docId: 'd2', kind: 'amount', amountRole: 'paid', recipientCanonicalPartyId: 'oib:12345678903', valueEur: 3500, currency: 'EUR', isplatniRed: 'II. viši isplatni red' },
                ],
            },
        });
        expect(distDigest.topCreditors[0].paidEur).toBe(6000);
    });

    test('does not double activeClaimTotalEur or totalEur when same-rank claim appears in both ispitane_trazbine and zavrsna schedules', () => {
        const makeSchedule = (docId, fileName, amount) => ({
            caseResult: { caseNumber: 'St-2/2013', court: 'TS Split', participants: [] },
            analysis: {
                individualAnalyses: [{
                    id: docId,
                    docId,
                    contentHash: `hash-${docId}`,
                    fileName,
                    docLane: 'creditor_schedule',
                    entryDate: '2025-10-13',
                    aiResult: {
                        documentParties: [{ name: 'Diokom Novi d.o.o.', oib: '14723663506', role: 'vjerovnik' }],
                        amounts: [{
                            description: 'Utvrđena tražbina II. reda',
                            amount,
                            currency: 'EUR',
                            amountRole: 'line_item',
                            recipientName: 'Diokom Novi d.o.o.',
                            recipientOib: '14723663506',
                            isplatniRed: 'II. viši isplatni red',
                            quote: `Diokom Novi d.o.o. ${amount} EUR`,
                        }],
                        propertyFlow: [],
                        proceduralEvents: [],
                    },
                }],
            },
        });

        const pkg = attachAnalysesToEvidencePackage(
            { query: { type: 'oib', value: '66124057408' }, entries: [] },
            [
                makeSchedule('doc-ispit', 'Tablica ispitanih tražbina.pdf', 1126450.92),
                makeSchedule('doc-zavrsna', 'Prijedlog završne diobe.pdf', 1126450.92),
            ],
        );

        const diokom = pkg.canonicalParties.find((p) => p.oib === '14723663506');
        expect(diokom.activeClaimTotalEur).toBe(1126450.92);

        const digest = buildCreditorDigest(pkg);
        expect(digest.topCreditors).toHaveLength(1);
        expect(digest.topCreditors[0].totalEur).toBe(1126450.92);

        // Phase 2 & deterministic fallback must populate creditorDigest directly ($0)
        expect(pkg.creditorDigest?.topCreditors).toHaveLength(1);
        expect(pkg.creditorDigest.topCreditors[0].totalEur).toBe(1126450.92);
        const fallback = buildFallbackReport(pkg, { fallbackReason: 'provider-credits-exhausted' });
        expect(fallback.meta?.creditorDigest?.topCreditors).toHaveLength(1);
        expect(fallback.meta.creditorDigest.topCreditors[0].totalEur).toBe(1126450.92);
    });

    test('buildCreditorDigest falls back to factLedger when flows are truncated and upgrades role-only canonical names via aliases', () => {
        const pkgWithTruncatedFlows = {
            query: { type: 'oib', value: '66124057408' },
            canonicalParties: [
                {
                    partyId: 'oib:82023167977',
                    canonicalName: 'Primatelj tražbina / Cesionar',
                    oib: '82023167977',
                    aliases: ['Primatelj tražbina / Cesionar', 'ADRIS GRUPA d.d., Rovinj'],
                },
            ],
            flows: {
                truncated: true,
                entries: [
                    { id: 'slim-1', kind: 'amount', valueEur: 500000, docId: 'doc-1' },
                ],
            },
            factLedger: [
                {
                    id: 'fact-1',
                    kind: 'amount',
                    description: 'Utvrđena tražbina',
                    valueEur: 27682562.91,
                    currency: 'EUR',
                    amountRole: 'line_item',
                    isplatniRed: 'II. viši isplatni red',
                    canonicalPartyId: 'oib:82023167977',
                    docId: 'doc-1',
                    raw: {
                        parties: {
                            recipientCanonicalPartyId: 'oib:82023167977',
                            recipientOib: '82023167977',
                        },
                    },
                },
            ],
            sourceDocuments: [{ docId: 'doc-1', docLane: 'creditor_schedule' }],
            supersessionGraph: {
                activeFrontierDocIds: ['doc-1'],
                documents: [{ docId: 'doc-1', trackKey: 'zavrsna|II_visi_red|none|all' }],
            },
        };

        const digest = buildCreditorDigest(pkgWithTruncatedFlows);
        expect(digest.topCreditors).toHaveLength(1);
        expect(digest.topCreditors[0].creditor).toBe('ADRIS GRUPA d.d., Rovinj');
        expect(digest.topCreditors[0].totalEur).toBe(27682562.91);

        // buildSynthesisInput preserves pre-populated creditorDigest if flows were slimmed without factLedger
        const prePopulatedPkg = {
            ...pkgWithTruncatedFlows,
            factLedger: [],
            creditorDigest: digest,
        };
        const synInput = buildSynthesisInput(prePopulatedPkg, { results: [], queries: [] });
        expect(synInput.creditorDigest.topCreditors).toHaveLength(1);
        expect(synInput.creditorDigest.topCreditors[0].creditor).toBe('ADRIS GRUPA d.d., Rovinj');
    });
});
