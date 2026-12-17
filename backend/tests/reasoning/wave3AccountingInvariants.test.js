'use strict';

// Wave 3 Worker B — Beancount-inspired bankruptcy accounting invariants.
// 100% offline: pure function tests over balanceAssertions.js, claimLots.js,
// creditorDigest.js, propertyFlow.js and reconciliation.js. No SQLite, no
// network, no OpenRouter.

const {
    buildBalanceAssertions,
    evaluateBalanceAssertions,
    computePadBaselines,
    accountScopeOf,
} = require('../../court-analysis/reasoning/ledger/balanceAssertions');
const { buildClaimLotLedger } = require('../../court-analysis/reasoning/ledger/claimLots');
const { buildCreditorDigest } = require('../../court-analysis/reasoning/ledger/creditorDigest');
const { reconcileFlows } = require('../../court-analysis/reasoning/ledger/reconciliation');
const { collectFlows } = require('../../court-analysis/reasoning/ledger/flow');

const CREDITOR_A = 'oib:11111111111';
const CREDITOR_B = 'oib:22222222222';

function amountEntry(overrides = {}) {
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

function digestPkg(entries, extra = {}) {
    return {
        canonicalParties: [
            { canonicalPartyId: CREDITOR_A, canonicalName: 'Creditor A d.d.', oib: '11111111111', roles: ['vjerovnik'] },
            { canonicalPartyId: CREDITOR_B, canonicalName: 'Creditor B d.d.', oib: '22222222222', roles: ['vjerovnik'] },
        ],
        flows: { entries, truncated: false },
        ...extra,
    };
}

describe('Wave 3 accounting invariants (Items 17/18/19/21)', () => {
    describe('1. Cession conservation (zero-sum ustup)', () => {
        const prijava = {
            id: 'f-prijava', assetType: 'tražbina', eventType: 'prijava',
            claimRegistryNumber: '200', isplatniRed: 'II. viši isplatni red',
            description: 'Prijava i utvrđenje tražbine', value: 27888441.11, valueEur: 27888441.11,
            currency: 'EUR', transferee: 'Zagrebačka banka d.d.', date: '2019-05-03', docId: 'doc-prijava',
        };
        const ustup = {
            id: 'f-ustup', assetType: 'tražbina', eventType: 'ustup',
            claimRegistryNumber: '200', isplatniRed: 'II. viši isplatni red',
            description: 'Ustup tražbine na cesionara', value: 27888441.11, valueEur: 27888441.11,
            currency: 'EUR', transferor: 'Zagrebačka banka d.d.', transferee: 'DDM INVEST III AG',
            date: '2019-09-27', docId: 'doc-ustup',
        };

        test('total Rank II claims before ustup === after (zero-sum -X cedent / +X cesionar)', () => {
            const ledger = buildClaimLotLedger([prijava, ustup], [prijava, ustup], { booking: 'STRICT' });
            expect(ledger.unlinkedCessions).toHaveLength(0);

            const cedentLot = ledger.lots.find((l) => l.originCreditorName === 'Zagrebačka banka d.d.');
            const cesionarLot = ledger.lots.find((l) => l.viaCessionFromLotId === cedentLot.lotId);
            expect(cedentLot).toBeDefined();
            expect(cesionarLot).toBeDefined();
            // cedent balance drops to 0, cesionar gains exactly X
            expect(cedentLot.remainingAmountEur).toBe(0);
            expect(cesionarLot.currentHolderName).toBe('DDM INVEST III AG');
            expect(cesionarLot.remainingAmountEur).toBe(27888441.11);
            expect(cesionarLot.originalAmountEur).toBe(27888441.11);

            const rank2 = ledger.cessionConservation.find((c) => c.rank === 2);
            expect(rank2.beforeEur).toBe(27888441.11);
            expect(rank2.afterEur).toBe(27888441.11);
            expect(rank2.deltaEur).toBe(0);
            expect(ledger.rankTotals['2'].remainingEur).toBe(27888441.11);
        });

        test('partial cession leaves residual on cedent and still conserves the rank total', () => {
            const partial = { ...ustup, id: 'f-ustup-partial', value: 10000, valueEur: 10000 };
            const ledger = buildClaimLotLedger([prijava, partial], [prijava, partial], { booking: 'STRICT' });
            const cedentLot = ledger.lots.find((l) => l.originCreditorName === 'Zagrebačka banka d.d.');
            const cesionarLot = ledger.lots.find((l) => l.viaCessionFromLotId === cedentLot.lotId);
            expect(cedentLot.remainingAmountEur).toBe(27878441.11);
            expect(cesionarLot.remainingAmountEur).toBe(10000);
            const rank2 = ledger.cessionConservation.find((c) => c.rank === 2);
            expect(rank2.deltaEur).toBe(0);
        });

        test('unlinked cession under STRICT produces an explicit diagnostic and never double-counts', () => {
            const orphan = {
                id: 'f-orphan', assetType: 'tražbina', eventType: 'ustup',
                claimRegistryNumber: '999', description: 'Ustup nepoznate tražbine',
                value: 5000, valueEur: 5000, currency: 'EUR',
                transferor: 'Nepoznati cedent d.o.o.', transferee: 'Cesionar X d.o.o.',
                date: '2021-01-01', docId: 'doc-orphan',
            };
            const ledger = buildClaimLotLedger([prijava, orphan], [prijava, orphan], { booking: 'STRICT' });
            expect(ledger.unlinkedCessions).toHaveLength(1);
            expect(ledger.unlinkedCessions[0]).toEqual(expect.objectContaining({
                claimRegistryNumber: '999',
                cedentName: 'Nepoznati cedent d.o.o.',
                cesionarName: 'Cesionar X d.o.o.',
                amountEur: 5000,
                booking: 'STRICT',
            }));
            expect(ledger.unlinkedCessions[0].reason).toMatch(/could not be matched/);
            // no phantom lot created: only the prijava origin lot exists
            expect(ledger.lots).toHaveLength(1);
            expect(ledger.lots[0].remainingAmountEur).toBe(27888441.11);
            const rank2 = ledger.cessionConservation.find((c) => c.rank === 2);
            expect(rank2.deltaEur).toBe(0);
        });

        test('namirenje reduces the lot remaining amount (distribution / offset)', () => {
            const namirenje = {
                id: 'f-namirenje', assetType: 'novac', kind: 'amount', amountRole: 'paid',
                eventType: 'namirenje', claimRegistryNumber: '200',
                description: 'Djelomično namirenje tražbine 200', value: 8888441.11, valueEur: 8888441.11,
                currency: 'EUR', recipientName: 'Zagrebačka banka d.d.', date: '2020-06-01', docId: 'doc-namirenje',
            };
            const ledger = buildClaimLotLedger([prijava, namirenje], [prijava], { booking: 'STRICT' });
            const lot = ledger.lots.find((l) => l.originCreditorName === 'Zagrebačka banka d.d.');
            expect(lot.remainingAmountEur).toBe(19000000);
            expect(lot.distributions).toHaveLength(1);
            expect(lot.distributions[0].amountEur).toBe(8888441.11);
        });

        test('reconciliation bridges propertyFlow and amounts into claimLots + unlinkedCessions', () => {
            const flows = collectFlows([
                { id: 'doc-prijava', fileName: 'prijava.pdf', amounts: [], propertyFlow: [prijava] },
                { id: 'doc-ustup', fileName: 'ustup.pdf', amounts: [], propertyFlow: [ustup] },
            ]);
            const result = reconcileFlows(flows);
            expect(Array.isArray(result.claimLots)).toBe(true);
            expect(result.claimLots.length).toBe(2);
            expect(Array.isArray(result.unlinkedCessions)).toBe(true);
            expect(result.unlinkedCessions).toHaveLength(0);
            expect(Array.isArray(result.balanceAssertions)).toBe(true);
            expect(Array.isArray(result.padBaselines)).toBe(true);
            const rank2 = result.claimLotSummary.cessionConservation.find((c) => c.rank === 2);
            expect(rank2.deltaEur).toBe(0);
        });

        test('ustup chains to its origin prijava via cedent-transferee identity even with different prose', () => {
            // Regression for run 50628f96 (cessionChains = 0): prose-token
            // pre-partitioning split the chain; identity matching must not.
            const origin = {
                id: 'o-1', assetType: 'tražbina', eventType: 'prijava',
                description: 'Prijava potraživanja vjerovnika banke u stečaju',
                value: 84500, valueEur: 84500, currency: 'EUR',
                transferee: 'Zagrebačka banka d.d.', date: '2019-05-03', docId: 'd-o',
            };
            const cession = {
                id: 'o-2', assetType: 'tražbina', eventType: 'ustup',
                description: 'Cesija ugovora o kreditu na investicijski fond',
                value: 84500, valueEur: 84500, currency: 'EUR',
                transferor: 'Zagrebačka banka d.d.', transferee: 'DDM INVEST III AG',
                date: '2019-09-27', docId: 'd-u',
            };
            const result = reconcileFlows({ entries: [origin, cession] });
            expect(result.valueChanges).toHaveLength(1);
            expect(result.valueChanges[0].stages.map((s) => s.id)).toEqual(['o-1', 'o-2']);
        });
    });

    describe('2. Domain isolation', () => {
        test('Historical:GL / Contested / Secured / Receivables / Assets / quarantined rows change established totals by exactly 0.00', () => {
            const entries = [
                amountEntry({ id: 'ok-1', value: 1000, valueEur: 1000 }),
                amountEntry({ id: 'gl-1', value: 5000, valueEur: 5000, ledgerDomain: 'historical_gl', description: 'Saldo konta 0120' }),
                amountEntry({ id: 'gl-2', value: 6000, valueEur: 6000, tableKind: 'balance_sheet_gl', description: 'Saldo analitike' }),
                amountEntry({ id: 'pnl-1', value: 7000, valueEur: 7000, tableKind: 'pnl_rdg', description: 'Neto dobit' }),
                amountEntry({ id: 'contested-1', value: 8000, valueEur: 8000, ledgerDomain: 'claims_contested', description: 'Osporena tražbina' }),
                amountEntry({ id: 'secured-1', value: 9000, valueEur: 9000, ledgerDomain: 'claims_secured_mortgage', description: 'Hipotekarna tražbina' }),
                amountEntry({ id: 'recv-1', value: 3000, valueEur: 3000, ledgerDomain: 'estate_receivables', description: 'Potraživanja od kupaca' }),
                amountEntry({ id: 'assets-1', value: 4000, valueEur: 4000, ledgerDomain: 'estate_assets', description: 'Prodaja strojeva' }),
                amountEntry({ id: 'quar-1', value: 11000, valueEur: 11000, isQuarantined: true, description: 'Karantena stavka' }),
            ];
            const digest = buildCreditorDigest(digestPkg(entries));
            expect(digest.topCreditors).toHaveLength(1);
            expect(digest.topCreditors[0].totalEur).toBe(1000);
            const rankTotal = digest.byIsplatniRed.reduce((acc, r) => acc + r.totalEur, 0);
            expect(rankTotal).toBe(1000);
            // contested / secured are tracked separately, not mixed into Rank II
            expect(digest.contestedTotalEur).toBe(8000);
            expect(digest.securedTotalEur).toBe(9000);
            expect(digest.domainExclusionCounts.historical_gl).toBe(3);
            expect(digest.domainExclusionCounts.quarantined).toBe(1);
        });
    });

    describe('3. Authority separation (operative vs recital)', () => {
        test('[OBRAZLOŽENJE] recital mentions never inflate [IZREKA] operative totals', () => {
            const entries = [
                amountEntry({ id: 'op-1', value: 1000, valueEur: 1000, authorityLevel: 'operative' }),
                amountEntry({ id: 'rec-1', value: 99999, valueEur: 99999, authorityLevel: 'recital', description: 'U obrazloženju navedeni iznos' }),
                amountEntry({
                    id: 'rec-2', value: 500, valueEur: 500, authorityLevel: 'recital',
                    recipientCanonicalPartyId: CREDITOR_B, recipientName: 'Creditor B d.d.', recipientOib: '22222222222',
                    description: 'Recital za drugog vjerovnika',
                }),
            ];
            const digest = buildCreditorDigest(digestPkg(entries));
            expect(digest.topCreditors).toHaveLength(1);
            expect(digest.topCreditors[0].totalEur).toBe(1000);
            expect(digest.recitalMentions).toHaveLength(2);
            expect(digest.recitalMentions.find((m) => m.valueEur === 99999)).toBeDefined();
            // Creditor B appears ONLY in a recital → counted as recital-only
            expect(digest.recitalOnlyCount).toBe(1);
        });
    });

    describe('4. balance-assertion sensitivity', () => {
        const parts = [
            { id: 'p1', kind: 'amount', assetType: 'novac', amountRole: 'line_item', description: 'Tražbina vjerovnika A', value: 600, valueEur: 600, currency: 'EUR', docId: 'doc-tab', fileName: 'Tablica ispitanih trazbina.pdf', date: '2019-03-01' },
            { id: 'p2', kind: 'amount', assetType: 'novac', amountRole: 'line_item', description: 'Tražbina vjerovnika B', value: 400, valueEur: 400, currency: 'EUR', docId: 'doc-tab', fileName: 'Tablica ispitanih trazbina.pdf', date: '2019-03-01' },
        ];
        const totalRow = (value, overrides = {}) => ({
            id: 'tot', kind: 'amount', assetType: 'novac', amountRole: 'total',
            description: 'Ukupno prijavljenih tražbina', value, valueEur: value, currency: 'EUR',
            docId: 'doc-tab', fileName: 'Tablica ispitanih trazbina.pdf', date: '2019-03-01',
            quote: `UKUPNO ${value} EUR`, ...overrides,
        });

        test('exact table sum passes as balanced with deltaEur === 0', () => {
            const entries = [...parts, totalRow(1000)];
            const assertions = buildBalanceAssertions(entries);
            expect(assertions).toHaveLength(1);
            expect(assertions[0]).toEqual(expect.objectContaining({
                accountScope: 'Claims:Bankruptcy',
                expectedEur: 1000,
                currency: 'EUR',
                docId: 'doc-tab',
                date: '2019-03-01',
            }));
            const evaluated = evaluateBalanceAssertions(assertions, entries);
            expect(evaluated[0].status).toBe('balanced');
            expect(evaluated[0].deltaEur).toBe(0);
            expect(evaluated[0].realizedEur).toBe(1000);
            expect(evaluated[0].deltaPct).toBe(0);
        });

        test('a 100x decimal typo flags delta_detected with exact deltaEur', () => {
            const entries = [...parts, totalRow(100000)];
            const evaluated = evaluateBalanceAssertions(buildBalanceAssertions(entries), entries);
            expect(evaluated[0].status).toBe('delta_detected');
            expect(evaluated[0].deltaEur).toBe(-99000);
            expect(evaluated[0].realizedEur).toBe(1000);
        });

        test('a dropped creditor row flags delta_detected with exact negative deltaEur', () => {
            const entries = [parts[0], totalRow(1000)];
            const evaluated = evaluateBalanceAssertions(buildBalanceAssertions(entries), entries);
            expect(evaluated[0].status).toBe('delta_detected');
            expect(evaluated[0].deltaEur).toBe(-400);
            expect(evaluated[0].postingCount).toBe(1);
        });

        test('a total with no parts in scope is unverifiable, never throws', () => {
            const entries = [totalRow(5000, { docId: 'doc-dioba', fileName: 'Diobeni popis.pdf', description: 'Ukupno za isplatu', id: 'tot2' })];
            const evaluated = evaluateBalanceAssertions(buildBalanceAssertions(entries), entries);
            expect(evaluated[0].status).toBe('unverifiable');
            expect(evaluated[0].deltaEur).toBeNull();
        });

        test('pad baselines bridge pre-docket and inter-snapshot gaps transparently', () => {
            const entries = [
                ...parts,
                totalRow(1000),
                { id: 'd1', kind: 'amount', assetType: 'novac', amountRole: 'line_item', description: 'Isplata vjerovniku A', value: 5000, valueEur: 5000, currency: 'EUR', docId: 'doc-dioba', fileName: 'Diobeni popis.pdf', date: '2025-06-01' },
                totalRow(5000, { docId: 'doc-dioba', fileName: 'Diobeni popis.pdf', description: 'Ukupno za isplatu', id: 'tot2', date: '2025-06-01' }),
            ];
            const evaluated = evaluateBalanceAssertions(buildBalanceAssertions(entries), entries);
            expect(evaluated.map((a) => a.status)).toEqual(['balanced', 'balanced']);
            const pads = computePadBaselines(evaluated);
            expect(pads).toHaveLength(2);
            expect(pads[0]).toEqual(expect.objectContaining({
                account: 'Unobserved:Pre-2019-Docket',
                kind: 'pre-docket',
                amountEur: 1000,
            }));
            expect(pads[1]).toEqual(expect.objectContaining({
                account: 'Unobserved:Inter-Snapshot-Gap',
                fromAccountScope: 'Claims:Bankruptcy',
                toAccountScope: 'Estate:Distributions',
                amountEur: 4000,
                date: '2025-06-01',
            }));
        });

        test('HRK totals convert at the fixed 7.53450 reporting-time rate without mutating raw postings', () => {
            const entries = [
                { id: 'h1', kind: 'amount', assetType: 'novac', amountRole: 'line_item', description: 'Tražbina A', value: 3767.25, currency: 'HRK', docId: 'doc-hrk', fileName: 'Tablica ispitanih trazbina.pdf', date: '2019-03-01' },
                { id: 'h2', kind: 'amount', assetType: 'novac', amountRole: 'line_item', description: 'Tražbina B', value: 3767.25, currency: 'HRK', docId: 'doc-hrk', fileName: 'Tablica ispitanih trazbina.pdf', date: '2019-03-01' },
                { id: 'ht', kind: 'amount', assetType: 'novac', amountRole: 'total', description: 'Ukupno tražbina', value: 7534.5, currency: 'HRK', docId: 'doc-hrk', fileName: 'Tablica ispitanih trazbina.pdf', date: '2019-03-01' },
            ];
            const evaluated = evaluateBalanceAssertions(buildBalanceAssertions(entries), entries);
            expect(evaluated[0].status).toBe('balanced');
            expect(evaluated[0].expectedEur).toBe(1000);
            expect(evaluated[0].realizedEur).toBe(1000);
            // raw native postings stay HRK
            expect(entries.find((e) => e.id === 'ht').value).toBe(7534.5);
            expect(entries.find((e) => e.id === 'ht').currency).toBe('HRK');
        });
    });

    describe('5. Authoritative-source priority', () => {
        test('active creditor_schedule beats a larger unverified party filing (no Math.max inflation)', () => {
            const entries = [
                amountEntry({ id: 'sched', docId: 'doc-sched', value: 500, valueEur: 500, description: 'Utvrđena tražbina II. reda' }),
                amountEntry({ id: 'filing', docId: 'doc-filing', value: 99999, valueEur: 99999, description: 'Prijavljena tražbina iz podneska' }),
            ];
            const digest = buildCreditorDigest(digestPkg(entries, {
                sourceDocuments: [
                    { docId: 'doc-sched', docLane: 'creditor_schedule' },
                    { docId: 'doc-filing', docLane: 'contract_or_substantive_filing' },
                ],
            }));
            expect(digest.topCreditors).toHaveLength(1);
            // Math.max() would report 99999; priority reports the schedule's 500.
            expect(digest.topCreditors[0].totalEur).toBe(500);
        });

        test('court ruling outranks a party filing within the non-schedule tiers', () => {
            const entries = [
                amountEntry({ id: 'ruling', docId: 'doc-ruling', value: 700, valueEur: 700 }),
                amountEntry({ id: 'filing', docId: 'doc-filing', value: 99999, valueEur: 99999 }),
            ];
            const digest = buildCreditorDigest(digestPkg(entries, {
                sourceDocuments: [
                    { docId: 'doc-ruling', docLane: 'court_ruling' },
                    { docId: 'doc-filing', docLane: 'contract_or_substantive_filing' },
                ],
            }));
            expect(digest.topCreditors[0].totalEur).toBe(700);
        });

        test('Neklasificirano / non-schedule rows do not multiply identical claims (no 4x bug)', () => {
            const base = {
                amountRole: 'line_item', claimRegistryNumber: '55',
                recipientCanonicalPartyId: CREDITOR_A, recipientName: 'Creditor A d.d.', recipientOib: '11111111111',
                value: 10000, valueEur: 10000, currency: 'EUR', description: 'Utvrđena tražbina',
                // no isplatniRed → Neklasificirano
            };
            const entries = [
                { ...base, id: 'r1', docId: 'doc-r1', fileName: 'R1.pdf', date: '2024-01-10' },
                { ...base, id: 'r2', docId: 'doc-r2', fileName: 'R2.pdf', date: '2024-01-10' },
                { ...base, id: 'r3', docId: 'doc-r3', fileName: 'R3.pdf', date: '2024-01-10' },
                // same-document duplicate row: deduped by cents+regKey within the doc
                { ...base, id: 'r1dup', docId: 'doc-r1', fileName: 'R1.pdf', date: '2024-01-10' },
            ];
            const digest = buildCreditorDigest(digestPkg(entries, {
                sourceDocuments: [
                    { docId: 'doc-r1', docLane: 'court_ruling' },
                    { docId: 'doc-r2', docLane: 'court_ruling' },
                    { docId: 'doc-r3', docLane: 'court_ruling' },
                ],
            }));
            expect(digest.topCreditors).toHaveLength(1);
            expect(digest.topCreditors[0].totalEur).toBe(10000);
            const nek = digest.byIsplatniRed.find((r) => r.isplatniRed === 'Neklasificirano');
            expect(nek.totalEur).toBe(10000);
            expect(nek.count).toBe(1);
        });

        test('ceded claim is never counted under both cedent and cesionar in the digest', () => {
            const cedentName = 'Zagrebačka banka d.d.';
            const cesionarName = 'DDM INVEST III AG';
            const scheduleClaim = amountEntry({
                id: 's-1', docId: 'doc-sched', value: 10000, valueEur: 10000,
                claimRegistryNumber: '200', description: 'Tražbina Zagrebačke banke',
                recipientCanonicalPartyId: CREDITOR_A, recipientName: cedentName, recipientOib: '11111111111',
            });
            const cessionClaim = amountEntry({
                id: 'c-1', docId: 'doc-ustup', value: 10000, valueEur: 10000,
                claimRegistryNumber: '200', description: 'Ustupljena tražbina',
                recipientCanonicalPartyId: CREDITOR_B, recipientName: cesionarName, recipientOib: '22222222222',
            });
            const ustupFlow = {
                id: 'f-ustup', assetType: 'tražbina', eventType: 'ustup', claimRegistryNumber: '200',
                description: 'Ustup tražbine 200', value: 10000, valueEur: 10000, currency: 'EUR',
                transferor: cedentName, transferee: cesionarName,
                date: '2019-09-27', docId: 'doc-ustup',
            };
            const flows = collectFlows([
                { id: 'doc-sched', fileName: 'Tablica.pdf', amounts: [scheduleClaim], propertyFlow: [] },
                { id: 'doc-ustup', fileName: 'Ustup.pdf', amounts: [cessionClaim], propertyFlow: [ustupFlow] },
            ]);
            const reconciliation = reconcileFlows(flows);
            const digest = buildCreditorDigest({
                ...digestPkg(flows.entries, {
                    canonicalParties: [
                        { canonicalPartyId: CREDITOR_A, canonicalName: cedentName, oib: '11111111111', roles: ['vjerovnik'] },
                        { canonicalPartyId: CREDITOR_B, canonicalName: cesionarName, oib: '22222222222', roles: ['vjerovnik'] },
                    ],
                    sourceDocuments: [
                        { docId: 'doc-sched', docLane: 'creditor_schedule' },
                        { docId: 'doc-ustup', docLane: 'contract_or_substantive_filing' },
                    ],
                }),
                reconciliation,
            });
            const cedent = digest.topCreditors.find((c) => c.canonicalPartyId === CREDITOR_A);
            const cesionar = digest.topCreditors.find((c) => c.canonicalPartyId === CREDITOR_B);
            // cedent's established balance drops by the ceded amount; the claim
            // is counted exactly once (under the cesionar).
            expect(cedent.totalEur).toBe(0);
            expect(cedent.cededOutEur).toBe(10000);
            expect(cesionar.totalEur).toBe(10000);
            expect(digest.unlinkedCessionCount).toBe(0);
        });
    });

    describe('accountScope classification', () => {
        test('maps ledgerDomain, tableKind, description and file-name signals deterministically', () => {
            expect(accountScopeOf({ ledgerDomain: 'historical_gl' })).toBe('Historical:GL');
            expect(accountScopeOf({ tableKind: 'balance_sheet_gl' })).toBe('Historical:GL');
            expect(accountScopeOf({ tableKind: 'pnl_rdg' })).toBe('Historical:GL');
            expect(accountScopeOf({ tableKind: 'creditor_schedule' })).toBe('Claims:Bankruptcy');
            expect(accountScopeOf({ tableKind: 'distribution_list' })).toBe('Estate:Distributions');
            expect(accountScopeOf({ description: 'Ukupno prijavljenih tražbina' })).toBe('Claims:Bankruptcy');
            expect(accountScopeOf({ description: 'Ukupno za isplatu u diobi' })).toBe('Estate:Distributions');
            expect(accountScopeOf({ fileName: 'Diobeni popis.pdf' })).toBe('Estate:Distributions');
            expect(accountScopeOf({ fileName: 'Završni račun.pdf' })).toBe('Estate:Distributions');
            expect(accountScopeOf({ description: 'Nepoznata stavka' })).toBe('Unclassified:Totals');
        });
    });
});
