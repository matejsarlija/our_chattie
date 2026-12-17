'use strict';

const {
    LEDGER_DOMAINS,
    classifyLedgerAccount,
    isCreditorEligibleDomain,
    isQuarantinedDomain,
} = require('../../court-analysis/reasoning/ledger/chartOfAccounts');

describe('chartOfAccounts (Wave 3 Item 16)', () => {
    test('LEDGER_DOMAINS declares the typed domains and the gates agree with it', () => {
        for (const domain of [
            'claims_bankruptcy',
            'claims_contested',
            'claims_secured_mortgage',
            'estate_distributions',
            'estate_assets',
            'estate_receivables',
            'estate_costs',
            'historical_gl',
        ]) {
            expect(LEDGER_DOMAINS[domain]).toBeDefined();
        }
        expect(isCreditorEligibleDomain('claims_bankruptcy')).toBe(true);
        expect(isCreditorEligibleDomain('claims_contested')).toBe(true);
        expect(isCreditorEligibleDomain('claims_secured_mortgage')).toBe(true);
        expect(isCreditorEligibleDomain('estate_distributions')).toBe(true);
        expect(isCreditorEligibleDomain('historical_gl')).toBe(false);
        expect(isCreditorEligibleDomain('estate_assets')).toBe(false);
        expect(isCreditorEligibleDomain('estate_receivables')).toBe(false);
        expect(isCreditorEligibleDomain('estate_costs')).toBe(false);
        expect(isCreditorEligibleDomain('unclassified')).toBe(false);
        expect(isCreditorEligibleDomain('nonsense')).toBe(false);
        expect(isQuarantinedDomain('historical_gl')).toBe(true);
        expect(isQuarantinedDomain('claims_bankruptcy')).toBe(false);
        expect(isQuarantinedDomain('estate_assets')).toBe(false);
    });

    test('established bankruptcy claims map to Rank1/Rank2 by isplatni red', () => {
        const rank1 = classifyLedgerAccount({
            kind: 'amount',
            tableKind: 'creditor_schedule',
            description: 'Prijavljena tražbina vjerovnika',
            isplatniRed: 'I. viši isplatni red',
            canonicalPartyId: 'oib:66124057408',
        });
        expect(rank1).toEqual({
            accountPath: 'Claims:Bankruptcy:Rank1:oib-66124057408',
            ledgerDomain: 'claims_bankruptcy',
            isCreditorDomain: true,
            isQuarantined: false,
        });

        const rank2 = classifyLedgerAccount({
            kind: 'amount',
            tableKind: 'creditor_schedule',
            description: 'Utvrđena tražbina',
            quote: 'II. višeg isplatnog reda priznato 1.000,00 EUR',
            isplatniRed: 'drugi viši isplatni red',
            canonicalPartyId: 'oib:57509775367',
        });
        expect(rank2.accountPath).toBe('Claims:Bankruptcy:Rank2:oib-57509775367');
        expect(rank2.ledgerDomain).toBe('claims_bankruptcy');
    });

    test('claim with registry number but no tableKind still classifies as bankruptcy claim', () => {
        const row = classifyLedgerAccount({
            kind: 'amount',
            description: 'Tražbina vjerovnika',
            claimRegistryNumber: '106',
            recipientName: 'B2 KAPITAL d.o.o.',
        });
        expect(row.ledgerDomain).toBe('claims_bankruptcy');
        expect(row.accountPath).toBe('Claims:Bankruptcy:Rank1:b2-kapital-d-o-o');
    });

    test('contested claims get their own account and are never established claims', () => {
        const contested = classifyLedgerAccount({
            kind: 'amount',
            tableKind: 'creditor_schedule',
            description: 'Osporeda tražbina vjerovnika',
            quote: 'Tražbina je osporena u cijelosti',
            canonicalPartyId: 'oib:57509775367',
        });
        expect(contested.ledgerDomain).toBe('claims_contested');
        expect(contested.accountPath).toBe('Claims:Contested:oib-57509775367');
        expect(contested.isCreditorDomain).toBe(true);
        expect(contested.ledgerDomain).not.toBe('claims_bankruptcy');
    });

    test('razlučno / založno rights map to the mortgage-cap memo account with zk ulozak', () => {
        const secured = classifyLedgerAccount({
            kind: 'property',
            description: 'Razlučno pravo na nekretnini',
            quote: 'zk.ul. 1234, k.o. Split — hipotekarna tražbina',
            identifier: 'zk.ul. 1234',
            canonicalPartyId: 'oib:92963223473',
        });
        expect(secured.ledgerDomain).toBe('claims_secured_mortgage');
        expect(secured.accountPath).toBe('Claims:Secured:MortgageCap:1234:oib-92963223473');
        expect(secured.isCreditorDomain).toBe(true);
    });

    test('distributions (diobe / diobeni popis / namirenja) map to Estate:Cash:Distributions:RankN', () => {
        const dioba = classifyLedgerAccount({
            kind: 'amount',
            tableKind: 'distribution_list',
            description: 'Djelomična dioba — isplata vjerovnika',
            isplatniRed: 'II. viši isplatni red',
        });
        expect(dioba.ledgerDomain).toBe('estate_distributions');
        expect(dioba.accountPath).toBe('Estate:Cash:Distributions:Rank2');

        const namirenje = classifyLedgerAccount({
            kind: 'amount',
            eventType: 'namirenje',
            description: 'Namirenje tražbine',
            isplatniRed: 'prvi viši isplatni red',
        });
        expect(namirenje.accountPath).toBe('Estate:Cash:Distributions:Rank1');
    });

    test('a creditor_schedule row quoting a diobeni popis is still a claim, not a distribution', () => {
        const row = classifyLedgerAccount({
            kind: 'amount',
            tableKind: 'creditor_schedule',
            description: 'Priznata tražbina',
            quote: 'prema diobeni popisu redni broj 5',
            claimRegistryNumber: '5',
            canonicalPartyId: 'oib:66124057408',
        });
        expect(row.ledgerDomain).toBe('claims_bankruptcy');
    });

    test('asset sales and valuations map to Estate:Assets:RealEstate:<zkUlozak>', () => {
        const sale = classifyLedgerAccount({
            kind: 'property',
            tableKind: 'asset_sales',
            description: 'Prodaja nekretnine zk.ul. 777',
            identifier: 'zk.ul. 777, k.o. Zagreb',
        });
        expect(sale.ledgerDomain).toBe('estate_assets');
        expect(sale.accountPath).toBe('Estate:Assets:RealEstate:777');
        expect(sale.isCreditorDomain).toBe(false);

        const valuation = classifyLedgerAccount({
            kind: 'amount',
            tableKind: 'valuation',
            description: 'Procjena vrijednosti nekretnine',
        });
        expect(valuation.ledgerDomain).toBe('estate_assets');
        expect(valuation.accountPath).toBe('Estate:Assets:RealEstate:unknown');
    });

    test('debtor receivables map to Estate:Receivables:<counterparty>', () => {
        const receivable = classifyLedgerAccount({
            kind: 'amount',
            description: 'Potraživanje od Neva Kerum d.o.o.',
            quote: 'Potraživanja dužnika prema Neva Kerum iznose 100 EUR',
            payerName: 'Neva Kerum d.o.o.',
            canonicalPartyId: 'oib:14723663506',
        });
        expect(receivable.ledgerDomain).toBe('estate_receivables');
        expect(receivable.accountPath).toBe('Estate:Receivables:oib-14723663506');
        expect(receivable.isCreditorDomain).toBe(false);
    });

    test('estate costs split into Admin vs Litigation', () => {
        const admin = classifyLedgerAccount({
            kind: 'amount',
            tableKind: 'estate_costs',
            description: 'Troškovi stečajnog postupka — naknada upravitelja',
        });
        expect(admin.ledgerDomain).toBe('estate_costs');
        expect(admin.accountPath).toBe('Estate:Costs:Admin');

        const litigation = classifyLedgerAccount({
            kind: 'amount',
            tableKind: 'estate_costs',
            description: 'Odvjetnički troškovi i sudski troškovi parničnog postupka',
        });
        expect(litigation.accountPath).toBe('Estate:Costs:Litigation');
        expect(litigation.isCreditorDomain).toBe(false);
    });

    test('historical GL tables are quarantined and never creditor-eligible', () => {
        const bs = classifyLedgerAccount({
            kind: 'amount',
            tableKind: 'balance_sheet_gl',
            description: 'Bruto bilanca — konto 1200 Potraživanja od kupaca',
            quote: '1200 Potraživanja od kupaca 5.000,00',
        });
        expect(bs.ledgerDomain).toBe('historical_gl');
        expect(bs.accountPath).toBe('Historical:GL:BalanceSheet:1200');
        expect(bs.isQuarantined).toBe(true);
        expect(bs.isCreditorDomain).toBe(false);

        const pnl = classifyLedgerAccount({
            kind: 'amount',
            tableKind: 'pnl_rdg',
            description: 'RDG — ukupni prihodi poslovanja',
        });
        expect(pnl.ledgerDomain).toBe('historical_gl');
        expect(pnl.accountPath).toBe('Historical:GL:PnL:unknown');
        expect(pnl.isQuarantined).toBe(true);
    });

    test('strong GL text without tableKind is still quarantined (kerum.pdf sintetika rows)', () => {
        const gl = classifyLedgerAccount({
            kind: 'amount',
            description: 'Sintetika 252 — bruto bilanca dugoročne obveze',
        });
        expect(gl.ledgerDomain).toBe('historical_gl');
        expect(gl.isQuarantined).toBe(true);
    });

    test('ASCII-folded Croatian matching: diacritics do not change the domain', () => {
        const withDiacritics = classifyLedgerAccount({
            kind: 'amount',
            description: 'Razlučno pravo na nekretnini',
            quote: 'RAZLUČNO PRAVO — založni vjerovnik',
        });
        expect(withDiacritics.ledgerDomain).toBe('claims_secured_mortgage');
        const contested = classifyLedgerAccount({
            kind: 'amount',
            description: 'OSPORENA TRAŽBINA vjerovnika',
        });
        expect(contested.ledgerDomain).toBe('claims_contested');
    });

    test('unknown facts fall back to the unclassified domain, never creditor-eligible', () => {
        const row = classifyLedgerAccount({ kind: 'procedural_outcome', description: 'Određeno ročište' });
        expect(row.ledgerDomain).toBe('unclassified');
        expect(row.isCreditorDomain).toBe(false);
        expect(row.isQuarantined).toBe(false);
        expect(row.accountPath).toBe('Unclassified:procedural-outcome');
    });

    test('context tableKind/docLane are used when the fact carries none', () => {
        const row = classifyLedgerAccount(
            { kind: 'amount', description: 'Stavka popisa' },
            { tableKind: 'creditor_schedule', docLane: 'creditor_schedule' },
        );
        expect(row.ledgerDomain).toBe('claims_bankruptcy');
    });
});
