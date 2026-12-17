'use strict';

const { buildSupersessionGraph, deriveTrackKey } = require('../../court-analysis/reasoning/ledger/supersessionGraph');

describe('supersessionGraph', () => {
    test('derives the four-part track key for distribution, rank, hearing, and parcel', () => {
        expect(deriveTrackKey({
            fileName: 'Djelomična dioba 1, I. viši red, posebno ispitno ročište 12.02.2020.',
            propertyFlow: [{ description: 'Razlučno namirenje', identifier: 'k.o. Split, zk.ul. 123' }],
        })).toBe('djelomicna_1|I_visi_red|posebno_ispitno_rociste:12-02-2020|razlucno_namirenje:split_123');
    });

    test('amends overlays a patch onto the base snapshot and emits a revision diff', () => {
        const graph = buildSupersessionGraph([
            {
                id: 'base', docId: 'base', fileName: 'Završni račun',
                proceduralEvents: [{ filingReference: 'St-2/2013-10' }],
                amounts: [{ claimRegistryNumber: '22', description: 'Tražbina vjerovnika', amount: 1.23, currency: 'EUR' }],
            },
            {
                id: 'correction', docId: 'correction', fileName: 'Ispravak Završnog računa',
                proceduralEvents: [{ filingReference: 'St-2/2013-11', targetFilingReference: 'St-2/2013-10' }],
                amounts: [{ claimRegistryNumber: '22', description: 'Tražbina vjerovnika', amount: 1.2, currency: 'EUR' }],
            },
        ]);
        expect(graph.edges).toEqual([expect.objectContaining({ type: 'amends', fromDocId: 'correction', toDocId: 'base' })]);
        expect(graph.revisionDiffs[0].changes).toEqual([expect.objectContaining({ change: 'updated', before: expect.objectContaining({ amount: 1.23 }), after: expect.objectContaining({ amount: 1.2 }) })]);
        expect(graph.currentState[0].snapshot.amounts[0].amount).toBe(1.2);
        expect(graph.activeFrontierDocIds).toEqual(['base']);
    });

    test('supersedes replaces the earlier snapshot in the active frontier', () => {
        const graph = buildSupersessionGraph([
            { id: 'old', docId: 'old', fileName: 'Diobeni popis', proceduralEvents: [{ filingReference: 'St-2/2013-10' }], amounts: [{ description: 'Tražbina', amount: 1, currency: 'EUR' }] },
            { id: 'new', docId: 'new', fileName: 'Diobeni popis novi', proceduralEvents: [{ filingReference: 'St-2/2013-11', targetFilingReference: 'St-2/2013-10' }], amounts: [{ description: 'Tražbina', amount: 2, currency: 'EUR' }] },
        ]);
        expect(graph.edges[0].type).toBe('supersedes');
        expect(graph.activeFrontierDocIds).toEqual(['new']);
        expect(graph.currentState[0].snapshot.amounts[0].amount).toBe(2);
    });

    test('separates Croatian ordinal distribution rounds and ignores passive citations', () => {
        expect(deriveTrackKey({ fileName: '1. djelomična dioba I. viši isplatni red' }))
            .toBe('djelomicna_1|I_visi_red|none|all');
        expect(deriveTrackKey({ fileName: '1. djelomična dioba I. viši red', summary: 'I. viši red' }))
            .toBe('djelomicna_1|I_visi_red|none|all');
        expect(deriveTrackKey({ fileName: '2. djelomična dioba, I. viši red' }))
            .toBe('djelomicna_2|I_visi_red|none|all');
        expect(deriveTrackKey({ fileName: 'Završna dioba II. viši red' }))
            .toBe('zavrsna|II_visi_red|none|all');

        const graph = buildSupersessionGraph([
            {
                id: 'ruling',
                docId: 'ruling',
                fileName: 'Rješenje o tražbinama',
                proceduralEvents: [{ filingReference: 'St-2/2013-50' }],
                amounts: [{ claimRegistryNumber: '1', description: 'Priznata tražbina', amount: 500, currency: 'EUR' }],
            },
            {
                id: 'podnesak',
                docId: 'podnesak',
                fileName: 'Podnesak vjerovnika',
                proceduralEvents: [{ filingReference: 'St-2/2013-51', citedFilingReferences: ['St-2/2013-50'] }],
                amounts: [],
            },
        ]);
        expect(graph.edges).toEqual([]);
        expect(graph.activeFrontierDocIds).toEqual(expect.arrayContaining(['ruling', 'podnesak']));
    });

    test('guards amends edges between court_ruling documents with different dispositive topics unless explicit amendment targets the other', () => {
        const unlinkedGraph = buildSupersessionGraph([
            {
                id: 'ruling-rociste',
                docId: 'ruling-rociste',
                docLane: 'court_ruling',
                fileName: 'Rješenje.pdf',
                entryTitle: 'Rješenje o određivanju ročišta',
                summary: 'Određuje se ispitno ročište.',
                proceduralEvents: [{ filingReference: 'St-2/2013-100' }],
                amounts: [{ description: 'Trošak ročišta', amount: 200, currency: 'EUR' }],
            },
            {
                id: 'ruling-prigovor',
                docId: 'ruling-prigovor',
                docLane: 'court_ruling',
                fileName: 'Rješenje.pdf',
                entryTitle: 'Rješenje - odbijen prigovor',
                summary: 'Odbija se prigovor vjerovnika na ispravak diobenog popisa uz poziv na raniju objavu.',
                proceduralEvents: [{
                    eventType: 'decision',
                    filingReference: 'St-2/2013-101',
                    citedFilingReferences: ['St-2/2013-100'],
                }],
                amounts: [{ description: 'Trošak prigovora', amount: 400, currency: 'EUR' }],
            },
        ]);

        expect(unlinkedGraph.edges).toEqual([]);
        expect(unlinkedGraph.activeFrontierDocIds).toEqual(expect.arrayContaining(['ruling-rociste', 'ruling-prigovor']));

        const explicitCorrectionGraph = buildSupersessionGraph([
            {
                id: 'ruling-rociste',
                docId: 'ruling-rociste',
                docLane: 'court_ruling',
                fileName: 'Rješenje.pdf',
                entryTitle: 'Rješenje o određivanju ročišta',
                proceduralEvents: [{ filingReference: 'St-2/2013-100' }],
                amounts: [{ claimRegistryNumber: '1', description: 'Trošak ročišta', amount: 200, currency: 'EUR' }],
            },
            {
                id: 'ruling-ispravak',
                docId: 'ruling-ispravak',
                docLane: 'court_ruling',
                fileName: 'Ispravak rješenja.pdf',
                entryTitle: 'Rješenje o ispravku',
                proceduralEvents: [{
                    eventType: 'correction',
                    filingReference: 'St-2/2013-102',
                    targetFilingReference: 'St-2/2013-100',
                }],
                amounts: [{ claimRegistryNumber: '1', description: 'Trošak ročišta', amount: 250, currency: 'EUR' }],
            },
        ]);

        expect(explicitCorrectionGraph.edges).toEqual([
            expect.objectContaining({ type: 'amends', fromDocId: 'ruling-ispravak', toDocId: 'ruling-rociste' }),
        ]);
        expect(explicitCorrectionGraph.currentState[0].snapshot.amounts[0].amount).toBe(250);
    });
});

describe('Wave C: speech-act gating, pair exclusivity, entryDate chronology', () => {
    const ruling = {
        id: 'r1', docId: 'r1', docLane: 'court_ruling', fileName: 'Rješenje.pdf',
        proceduralEvents: [{ eventType: 'decision', filingReference: 'St-2/2013-1214', outcome: 'rejected' }],
    };

    test('Podnesak/Žalba/zk-ul-br reporting a ruling emit no overturns or supersedes edges (#9)', () => {
        const graph = buildSupersessionGraph([
            ruling,
            {
                id: 'p1', docId: 'p1', docLane: 'contract_or_substantive_filing', fileName: 'Podnesak.pdf',
                proceduralEvents: [{ eventType: 'appellate-decision', outcome: 'overturned', targetFilingReference: 'St-2/2013-1214', actScope: 'party_submission' }],
            },
            {
                id: 'z1', docId: 'z1', fileName: 'Žalba.pdf',
                proceduralEvents: [{ eventType: 'appellate-decision', outcome: 'overturned', targetFilingReference: 'St-2/2013-1214' }],
            },
            {
                id: 'zk1', docId: 'zk1', fileName: 'zk ul br 2094.pdf',
                propertyFlow: [{ description: 'Teret', supersedes: 'St-2/2013-1214' }],
            },
        ]);
        expect(graph.edges.filter((e) => ['p1', 'z1', 'zk1'].includes(e.fromDocId))).toEqual([]);
    });

    test('self_dispositive appellate ruling still emits overturns (#9 control)', () => {
        const graph = buildSupersessionGraph([
            ruling,
            {
                id: 'a1', docId: 'a1', docLane: 'court_ruling', fileName: 'Rješenje o žalbi.pdf',
                proceduralEvents: [{ eventType: 'appellate-decision', outcome: 'overturned', filingReference: 'P-1/2020-1', targetFilingReference: 'St-2/2013-1214', actScope: 'self_dispositive' }],
            },
        ]);
        expect(graph.edges).toEqual([expect.objectContaining({ type: 'overturns', fromDocId: 'a1', toDocId: 'r1' })]);
    });

    test('one (from,to) pair keeps a single edge even with contradictory event types (#13)', () => {
        const base = {
            id: 'b1', docId: 'b1', docLane: 'court_ruling', fileName: 'Rješenje.pdf',
            summary: 'Diobeni popis utvrđen.',
            proceduralEvents: [{ eventType: 'decision', filingReference: 'St-2/2013-100', outcome: 'granted' }],
        };
        const multi = {
            id: 'm1', docId: 'm1', docLane: 'court_ruling', fileName: 'Rješenje.pdf',
            summary: 'Odbija se prigovor na diobeni popis.',
            proceduralEvents: [
                { eventType: 'appeal', filingReference: 'St-2/2013-101', targetFilingReference: 'St-2/2013-100' },
                { eventType: 'correction', filingReference: 'St-2/2013-101', targetFilingReference: 'St-2/2013-100' },
                { eventType: 'appellate-decision', outcome: 'upheld', targetFilingReference: 'St-2/2013-100' },
            ],
        };
        const graph = buildSupersessionGraph([base, multi]);
        const pair = graph.edges.filter((e) => e.fromDocId === 'm1' && e.toDocId === 'b1');
        expect(pair).toHaveLength(1);
        expect(pair[0].type).toBe('upholds');
    });

    test('falls back to a subnumbered filing reference parsed from fileName when events carry none', () => {
        const graph = buildSupersessionGraph([
            { id: 'a', docId: 'a', fileName: 'Prilog St-2_2013-1227-3 - Podnesak.pdf' },
            { id: 'b', docId: 'b', fileName: '4 St-2_2013-747.pdf' },
            { id: 'c', docId: 'c', fileName: 'Rješenje.pdf', proceduralEvents: [{ filingReference: 'St-2/2013-999' }] },
            { id: 'd', docId: 'd', fileName: 'Dokument bez broja.pdf' },
        ]);
        expect(graph.documents.find((d) => d.docId === 'a').filingReference).toBe('St-2/2013-1227');
        expect(graph.documents.find((d) => d.docId === 'b').filingReference).toBe('4 St-2/2013-747');
        expect(graph.documents.find((d) => d.docId === 'c').filingReference).toBe('St-2/2013-999');
        expect(graph.documents.find((d) => d.docId === 'd').filingReference).toBeNull();
    });

    test('entryDate (not LLM decisionDate) drives snapshot-track chronology (#13)', () => {
        const graph = buildSupersessionGraph([
            { id: 'old', docId: 'old', fileName: 'Završni račun.pdf', entryDate: '2025-01-10', decisionDate: '2025-01-10', proceduralEvents: [{ filingReference: 'St-2/2013-500' }] },
            { id: 'new', docId: 'new', fileName: 'Završni račun - novi.pdf', entryDate: '2025-10-14', decisionDate: '2022-01-27', proceduralEvents: [{ filingReference: 'St-2/2013-600' }] },
        ]);
        expect(graph.edges).toEqual([expect.objectContaining({ type: 'supersedes', fromDocId: 'new', toDocId: 'old', details: expect.objectContaining({ chronological: true }) })]);
        const newDoc = graph.documents.find((d) => d.docId === 'new');
        expect(newDoc.entryDate).toBe('2025-10-14');
        expect(newDoc.decisionDate).toBe('2022-01-27');
    });
});

describe('Wave 3 (Item 20): tie-breaker, chain skipping, lane/case scoping, current_state', () => {
    const scheduleDoc = (docId, { entryDate, sourceEntryIndex, filingSuffix, lane = 'creditor_schedule', fileName = '1. djelomična dioba.pdf', amounts = [{ description: 'Stavka', amount: 1, currency: 'EUR' }] } = {}) => ({
        id: docId,
        docId,
        fileName,
        docLane: lane,
        entryDate,
        sourceEntryIndex,
        proceduralEvents: [{ filingReference: `St-2/2013-${filingSuffix}` }],
        amounts,
    });

    test('on tied dates the LARGER sourceEntryIndex supersedes the smaller one (consistent with compareDocsChronologically)', () => {
        const graph = buildSupersessionGraph([
            scheduleDoc('early', { entryDate: '2024-05-01', sourceEntryIndex: 10, filingSuffix: 100 }),
            scheduleDoc('late', { entryDate: '2024-05-01', sourceEntryIndex: 20, filingSuffix: 200 }),
        ]);
        expect(graph.edges).toEqual([
            expect.objectContaining({ type: 'supersedes', fromDocId: 'late', toDocId: 'early', details: expect.objectContaining({ chronological: true }) }),
        ]);
        expect(graph.activeFrontierDocIds).toEqual(['late']);
    });

    test('an intervening admin notice does not sever the supersession chain between two schedules', () => {
        const graph = buildSupersessionGraph([
            scheduleDoc('sched-v1', { entryDate: '2024-01-01', sourceEntryIndex: 1, filingSuffix: 101 }),
            {
                id: 'notice', docId: 'notice', fileName: 'Obavijest.pdf', docLane: 'admin_notice',
                entryDate: '2024-06-01', sourceEntryIndex: 2,
                proceduralEvents: [{ filingReference: 'St-2/2013-102' }],
                amounts: [],
            },
            scheduleDoc('sched-v2', { entryDate: '2024-09-01', sourceEntryIndex: 3, filingSuffix: 103 }),
        ]);
        const chainEdge = graph.edges.find((e) => e.fromDocId === 'sched-v2' && e.toDocId === 'sched-v1');
        expect(chainEdge).toBeTruthy();
        expect(chainEdge.type).toBe('supersedes');
        expect(graph.edges.some((e) => e.fromDocId === 'notice')).toBe(false);
        expect(graph.activeFrontierDocIds).toEqual(expect.arrayContaining(['sched-v2', 'notice']));
        expect(graph.activeFrontierDocIds).not.toContain('sched-v1');
    });

    test('a short prose court_ruling never supersedes an authoritative creditor_schedule on the same distribution', () => {
        const graph = buildSupersessionGraph([
            scheduleDoc('kerum-129', { entryDate: '2024-01-01', sourceEntryIndex: 1, filingSuffix: 201 }),
            scheduleDoc('prose-ruling', { entryDate: '2024-08-01', sourceEntryIndex: 2, filingSuffix: 202, lane: 'court_ruling', amounts: [] }),
        ]);
        expect(graph.edges.filter((e) => e.type === 'supersedes')).toEqual([]);
        expect(graph.activeFrontierDocIds).toEqual(expect.arrayContaining(['kerum-129', 'prose-ruling']));
        const keys = new Set(graph.documents.map((d) => d.trackKey));
        expect([...keys].some((k) => k.includes('creditor_schedule'))).toBe(true);
        expect([...keys].some((k) => k.includes('court_ruling'))).toBe(true);
    });

    test('snapshot tracks are case-scoped with the register prefix preserved and filename fallback', () => {
        expect(deriveTrackKey({
            fileName: 'Rješenje St-2_2013-747.pdf',
        })).toBe('snapshot|unclassified|none|odluka:St-2/2013-747');
        // leading register prefix preserved: 4 St-2/2013 ≠ St-2/2013
        expect(deriveTrackKey({ fileName: 'Rješenje 4 St-2_2013-747.pdf' }))
            .toBe('snapshot|unclassified|none|odluka:4 St-2/2013-747');
        // bare root case number is never used as a scope
        expect(deriveTrackKey({
            fileName: '1. djelomična dioba.pdf',
            docLane: 'creditor_schedule',
            caseNumber: 'St-2/2013',
        })).toBe('djelomicna_1|unclassified|none|all|creditor_schedule');
        expect(deriveTrackKey({
            fileName: '1. djelomična dioba.pdf',
            docLane: 'creditor_schedule',
            proceduralEvents: [{ filingReference: '4 St-2/2013-100' }],
        })).toBe('djelomicna_1|unclassified|none|all|creditor_schedule|case:4 St-2/2013');
        expect(deriveTrackKey({
            fileName: '1. djelomična dioba.pdf',
            docLane: 'creditor_schedule',
            proceduralEvents: [{ filingReference: 'St-2/2013-100' }],
        })).toBe('djelomicna_1|unclassified|none|all|creditor_schedule|case:St-2/2013');
    });

    test('current_state snapshot stays with the active head and is not clobbered on the default track', () => {
        const graph = buildSupersessionGraph([
            { id: 'a', docId: 'a', fileName: 'Popis.pdf', proceduralEvents: [{ filingReference: 'St-2/2013-10' }], amounts: [{ description: 'Stavka', amount: 1, currency: 'EUR' }] },
            { id: 'b', docId: 'b', fileName: 'Popis 2.pdf', proceduralEvents: [{ filingReference: 'St-2/2013-11' }], amounts: [{ description: 'Stavka', amount: 2, currency: 'EUR' }] },
            { id: 'c', docId: 'c', fileName: 'Popis 3.pdf', proceduralEvents: [{ filingReference: 'St-2/2013-12' }], amounts: [{ description: 'Stavka', amount: 3, currency: 'EUR' }] },
            {
                id: 'd', docId: 'd', fileName: 'Ispravak popisa.pdf',
                proceduralEvents: [{ eventType: 'correction', filingReference: 'St-2/2013-13', targetFilingReference: 'St-2/2013-12' }],
                amounts: [{ description: 'Stavka', amount: 33, currency: 'EUR' }],
            },
            { id: 'e', docId: 'e', fileName: 'Popis 4.pdf', proceduralEvents: [{ filingReference: 'St-2/2013-14' }], amounts: [{ description: 'Stavka', amount: 4, currency: 'EUR' }] },
        ]);
        expect(graph.edges).toEqual([expect.objectContaining({ type: 'amends', fromDocId: 'd', toDocId: 'c' })]);
        const state = graph.currentState.find((s) => s.trackKey === 'snapshot|unclassified|none|all');
        expect(state).toBeDefined();
        expect(state.docId).toBe('e');
        expect(state.activeDocIds).toEqual(expect.arrayContaining(['a', 'b', 'c', 'e']));
        expect(state.activeDocIds).not.toContain('d');
        // the amended doc's overlaid snapshot (amount 33) must NOT clobber the
        // catch-all track state whose active head is 'e'
        expect(state.snapshot.amounts[0].amount).not.toBe(33);
    });
});
