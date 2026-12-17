'use strict';

// Unit tests for the single-source-of-truth creditor realization engine
// (creditorDigest.js). 100% offline. The SQLite store used for the hydration
// test is ALWAYS in-memory — the production analysis.db is never touched.

const { createSqliteStore } = require('../../services/sqliteStore');
const {
    buildCreditorDigest,
    hasCreditorDigestData,
    hydrateCreditorDigestFromStore,
    computeActiveClaimTotalsByParty,
    classifyLedgerDomain,
    sourceTierOf,
    realizeClaimPool,
} = require('../../court-analysis/reasoning/ledger/creditorDigest');

const CREDITOR_A = 'oib:11111111111';
const CREDITOR_B = 'oib:22222222222';

function entry(overrides = {}) {
    return {
        id: overrides.id || `e-${Math.random().toString(36).slice(2, 8)}`,
        kind: 'amount',
        assetType: 'novac',
        amountRole: 'line_item',
        description: 'Utvrđena tražbina',
        value: 1000,
        valueEur: 1000,
        currency: 'EUR',
        isplatniRed: 'II. viši isplatni red',
        recipientCanonicalPartyId: CREDITOR_A,
        recipientName: 'Creditor A d.d.',
        recipientOib: '11111111111',
        docId: 'doc-1',
        fileName: 'Rjesenje.pdf',
        date: '2024-01-10',
        ...overrides,
    };
}

function pkg(entries, extra = {}) {
    return {
        canonicalParties: [
            { canonicalPartyId: CREDITOR_A, canonicalName: 'Creditor A d.d.', oib: '11111111111', roles: ['vjerovnik'] },
            { canonicalPartyId: CREDITOR_B, canonicalName: 'Creditor B d.d.', oib: '22222222222', roles: ['vjerovnik'] },
        ],
        flows: { entries, truncated: false },
        ...extra,
    };
}

describe('creditorDigest — single realization engine', () => {
    test('empty package yields an empty but well-formed digest', () => {
        const digest = buildCreditorDigest({ flows: { entries: [] } });
        expect(digest.byIsplatniRed).toEqual([]);
        expect(digest.topCreditors).toEqual([]);
        expect(digest.cessionChains).toEqual([]);
        expect(digest.recitalMentions).toEqual([]);
        expect(digest.recitalOnlyCount).toBe(0);
        expect(digest.contestedTotalEur).toBe(0);
        expect(digest.securedTotalEur).toBe(0);
        expect(digest.balanceAssertionSummary).toEqual({ total: 0, balanced: 0, deltaDetected: 0, unverifiable: 0 });
        expect(hasCreditorDigestData(digest)).toBe(false);
        expect(hasCreditorDigestData(buildCreditorDigest(pkg([entry()])))).toBe(true);
    });

    test('buckets claims by rank and rolls paid distributions across snapshot tracks', () => {
        const digest = buildCreditorDigest(pkg([
            entry({ id: 'a', docId: 'd1', value: 100, valueEur: 100, isplatniRed: 'I. viši isplatni red' }),
            entry({ id: 'b', docId: 'd2', value: 200, valueEur: 200, isplatniRed: 'II. viši isplatni red' }),
            entry({ id: 'p1', docId: 'd1', amountRole: 'paid', value: 25, valueEur: 25 }),
        ], {
            supersessionGraph: {
                activeFrontierDocIds: ['d1', 'd2'],
                documents: [
                    { docId: 'd1', trackKey: 'djelomicna_1|II_visi_red|none|all' },
                    { docId: 'd2', trackKey: 'djelomicna_2|II_visi_red|none|all' },
                ],
            },
        }));
        expect(digest.topCreditors).toHaveLength(1);
        expect(digest.topCreditors[0].totalEur).toBe(300);
        expect(digest.topCreditors[0].paidEur).toBe(25);
        expect(digest.byIsplatniRed).toEqual([
            { isplatniRed: 'II. viši isplatni red', count: 1, totalEur: 200, paidEur: 25 },
            { isplatniRed: 'I. viši isplatni red', count: 1, totalEur: 100, paidEur: 0 },
        ]);
    });

    test('falls back to factLedger when flows are truncated', () => {
        const digest = buildCreditorDigest({
            canonicalParties: [{ canonicalPartyId: CREDITOR_A, canonicalName: 'Creditor A d.d.', oib: '11111111111' }],
            flows: { truncated: true, entries: [{ id: 'slim', kind: 'amount', valueEur: 500000, docId: 'doc-1' }] },
            factLedger: [{
                id: 'fact-1',
                kind: 'amount',
                description: 'Utvrđena tražbina',
                valueEur: 27682562.91,
                currency: 'EUR',
                amountRole: 'line_item',
                isplatniRed: 'II. viši isplatni red',
                canonicalPartyId: CREDITOR_A,
                docId: 'doc-1',
                raw: { parties: { recipientCanonicalPartyId: CREDITOR_A, recipientOib: '11111111111' } },
            }],
        });
        expect(digest.topCreditors[0].totalEur).toBe(27682562.91);
    });

    test('classifyLedgerDomain prefers Worker A fields and falls back on tableKind / quarantine', () => {
        expect(classifyLedgerDomain({ ledgerDomain: 'estate_assets' })).toBe('estate_assets');
        expect(classifyLedgerDomain({ tableKind: 'pnl_rdg' })).toBe('historical_gl');
        expect(classifyLedgerDomain({ isQuarantined: true })).toBe('quarantined');
        expect(classifyLedgerDomain({ isCreditorDomain: false })).toBe('non_creditor');
        expect(classifyLedgerDomain({})).toBeNull();
        expect(sourceTierOf({ docId: 'd' }, new Map([['d', 'creditor_schedule']]))).toBe(3);
        expect(sourceTierOf({ docId: 'd' }, new Map([['d', 'court_ruling']]))).toBe(2);
        expect(sourceTierOf({ docId: 'd' }, new Map([['d', 'admin_notice']]))).toBe(1);
    });

    test('realizeClaimPool applies tier > latest date > single max (never a cross-tier sum)', () => {
        const mk = (sum, tier, dateTs) => ({ sum, tier, dateTs, trackKey: 't', isSchedule: tier === 3, seenCents: new Set() });
        // schedule tier wins over a much larger filing
        expect(realizeClaimPool(new Map([['a', mk(500, 3, 1)], ['b', mk(99999, 1, 2)]]))).toBe(500);
        // within one tier, latest date wins
        expect(realizeClaimPool(new Map([['a', mk(100, 1, 1)], ['b', mk(200, 1, 2)]]))).toBe(200);
        // same tier + same date collapse to max, not sum
        expect(realizeClaimPool(new Map([['a', mk(100, 2, 5)], ['b', mk(100, 2, 5)], ['c', mk(100, 2, 5)]]))).toBe(100);
        expect(realizeClaimPool(new Map())).toBe(0);
    });

    test('computeActiveClaimTotalsByParty mirrors the digest realization for factLedger rows', () => {
        const rows = [
            { id: 'r1', kind: 'amount', docId: 'd1', docLane: 'court_ruling', amountRole: 'line_item', valueEur: 10000, currency: 'EUR', direction: null, isplatniRed: 'II. viši isplatni red', claimRegistryNumber: '55', parties: { recipientName: 'Creditor A d.d.', recipientOib: '11111111111' }, filings: [] },
            { id: 'r2', kind: 'amount', docId: 'd2', docLane: 'court_ruling', amountRole: 'line_item', valueEur: 10000, currency: 'EUR', direction: null, isplatniRed: 'II. viši isplatni red', claimRegistryNumber: '55', parties: { recipientName: 'Creditor A d.d.', recipientOib: '11111111111' }, filings: [] },
            { id: 'r3', kind: 'amount', docId: 'd3', docLane: 'creditor_schedule', amountRole: 'line_item', valueEur: 700, currency: 'EUR', direction: null, isplatniRed: 'II. viši isplatni red', claimRegistryNumber: '56', parties: { recipientName: 'Creditor A d.d.', recipientOib: '11111111111' }, filings: [] },
            { id: 'r4', kind: 'amount', docId: 'd1', amountRole: 'total', valueEur: 999999, currency: 'EUR', parties: {}, filings: [] },
            { id: 'r5', kind: 'amount', docId: 'd1', amountRole: 'line_item', valueEur: 5, currency: 'EUR', direction: 'rejected', parties: { recipientName: 'Creditor B d.d.', recipientOib: '22222222222' }, filings: [] },
        ];
        const totals = computeActiveClaimTotalsByParty({
            rows,
            resolveRecipient: (name, oib) => (oib === '11111111111' ? CREDITOR_A : oib === '22222222222' ? CREDITOR_B : null),
            activeFrontierDocIds: ['d1', 'd2', 'd3'],
            docLaneByDocId: new Map([['d1', 'court_ruling'], ['d2', 'court_ruling'], ['d3', 'creditor_schedule']]),
        });
        // schedule doc wins the rank-II pool (700), not the sum of rulings
        expect(totals.get(CREDITOR_A)).toBe(700);
        expect(totals.get(CREDITOR_B)).toBeUndefined();
    });

    test('hydrateCreditorDigestFromStore reads facts/parties/catalog from an in-memory SQLite store', async () => {
        const store = createSqliteStore({ dbPath: ':memory:' });
        try {
            const run = await store.createAnalysisRun({ queryType: 'oib', queryValue: '66124057408' });
            store.persistCanonicalParties({
                runId: run.id,
                parties: [
                    { canonicalPartyId: CREDITOR_A, canonicalName: 'Creditor A d.d.', oib: '11111111111', roles: ['vjerovnik'] },
                    { canonicalPartyId: 'oib:66124057408', canonicalName: 'Debtor d.o.o.', oib: '66124057408', roles: ['duznik'] },
                ],
            });
            store.persistSupersessionGraph({
                runId: run.id,
                documents: [{ docId: 'doc-1', trackKey: 'zavrsna|II_visi_red|none|all', isActiveHead: true, snapshotJson: '{}' }],
                edges: [],
                revisionDiffs: [],
                currentState: [],
            });
            store.insertRunFacts({
                runId: run.id,
                facts: [{
                    id: 'fact-1', kind: 'amount', description: 'Utvrđena tražbina', value: 1234.56, valueEur: 1234.56,
                    currency: 'EUR', amountRole: 'line_item', isplatniRed: 'II. viši isplatni red',
                    claimRegistryNumber: '7', docId: 'doc-1', docLane: 'creditor_schedule', grounded: true,
                    recipientOib: '11111111111',
                    raw: { parties: { recipientName: 'Creditor A d.d.', recipientOib: '11111111111', recipientCanonicalPartyId: CREDITOR_A } },
                }],
            });
            const digest = hydrateCreditorDigestFromStore({ store, runId: run.id });
            expect(digest).not.toBeNull();
            expect(digest.topCreditors).toHaveLength(1);
            expect(digest.topCreditors[0].totalEur).toBe(1234.56);
            expect(digest.topCreditors[0].creditor).toBe('Creditor A d.d.');
        } finally {
            store.close();
        }
    });
});
