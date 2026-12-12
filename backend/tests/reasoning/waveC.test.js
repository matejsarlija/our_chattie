'use strict';

// Wave C (post-382): #9 speech-act gating, #10 transferor/transferee OIBs,
// #13 supersession exclusivity + entryDate + overlay provenance,
// #16 doc_lane + procedural_outcome party linkage, #18 vision fallback metadata.

const {
    validateExtraction,
    validatePropertyItem,
    validateCitedFilingReferences,
    ACT_SCOPES,
    FIELD_SPECS,
} = require('../../court-analysis/reasoning/schema/extractionSchema');
const {
    buildSupersessionGraph,
    overlaySnapshot,
    deriveTrackKey,
} = require('../../court-analysis/reasoning/ledger/supersessionGraph');
const { buildFactLedger } = require('../../court-analysis/reasoning/ledger/factLedger');
const { attachAnalysesToEvidencePackage } = require('../../court-analysis/reasoning/ledger/evidencePackage');
const { checkDigestClaimSupport } = require('../../court-analysis/reasoning/synthesis/verifier');
const { createCloysterToolExecutor } = require('../../court-analysis/reasoning/synthesis/cloysterTools');
const { createSqliteStore } = require('../../services/sqliteStore');

const VALID_OIB_A = '66124057408'; // KERUM d.o.o. u stečaju (checksum-valid)
const VALID_OIB_B = '82023167977'; // ADRIS GRUPA d.d. (checksum-valid)
const VALID_OIB_C = '79478632402'; // checksum-valid

describe('Wave C #9 — speech-act typing on citations and events', () => {
    test('validateCitedFilingReferences keeps legacy strings and normalizes typed objects', () => {
        const result = validateCitedFilingReferences([
            'St-2/2013-1196-1',
            { reference: 'St-2/2013-1214', actScope: 'reported_event', relation: 'cites' },
            { reference: 'P-287/2019-23', actScope: 'party_submission' },
            null,
            '  ',
        ]);
        expect(result.references).toEqual(['St-2/2013-1196-1', 'St-2/2013-1214', 'P-287/2019-23']);
        expect(result.details).toEqual([
            { reference: 'St-2/2013-1214', actScope: 'reported_event', relation: 'cites' },
            { reference: 'P-287/2019-23', actScope: 'party_submission', relation: null },
        ]);
        expect(result.gaps).toEqual([]);
    });

    test('validateExtraction exposes citedFilingReferenceDetails while keeping string array backward compatible', () => {
        const result = validateExtraction({
            citedFilingReferences: [
                'St-2/2013-1',
                { reference: 'St-2/2013-2', actScope: 'self_dispositive', relation: 'overturns' },
            ],
        });
        expect(result.valid).toBe(true);
        expect(result.value.citedFilingReferences).toEqual(['St-2/2013-1', 'St-2/2013-2']);
        expect(result.value.citedFilingReferenceDetails).toEqual([
            { reference: 'St-2/2013-2', actScope: 'self_dispositive', relation: 'overturns' },
        ]);
    });

    test('invalid actScope is a schema gap; ACT_SCOPES enum is exported', () => {
        expect(ACT_SCOPES).toEqual(['self_dispositive', 'reported_event', 'party_submission']);
        const bad = validateCitedFilingReferences([{ reference: 'St-2/2013-9', actScope: 'invented' }]);
        expect(bad.gaps).toEqual([expect.objectContaining({ field: 'citedFilingReferences[0].actScope', code: 'schema-mismatch' })]);
        const event = validateExtraction({
            proceduralEvents: [{ eventType: 'decision', outcome: 'granted', description: 'Odluka', actScope: 'self_dispositive' }],
        });
        expect(event.valid).toBe(true);
        expect(event.value.proceduralEvents[0].actScope).toBe('self_dispositive');
        const badEvent = validateExtraction({
            proceduralEvents: [{ eventType: 'decision', outcome: 'granted', description: 'Odluka', actScope: 'nope' }],
        });
        expect(badEvent.valid).toBe(false);
        expect(badEvent.gaps).toEqual([expect.objectContaining({ field: 'proceduralEvents[0].actScope' })]);
    });

    test('FIELD_SPECS carry actScope guidance for events and typed citations for references', () => {
        expect(FIELD_SPECS.proceduralEvents).toContain('actScope');
        expect(FIELD_SPECS.proceduralEvents).toContain('self_dispositive');
        expect(FIELD_SPECS.proceduralEvents).toContain('affectedParties');
    });

    test('party submissions and land-registry extracts never emit overturns/supersedes/amends (#9)', () => {
        const ruling = {
            id: 'ruling-1214', docId: 'ruling-1214', docLane: 'court_ruling',
            fileName: 'Rješenje.pdf', entryTitle: 'Rješenje o prigovoru',
            proceduralEvents: [{ eventType: 'decision', filingReference: 'St-2/2013-1214', outcome: 'rejected' }],
        };
        const ruling37 = {
            id: 'ruling-37', docId: 'ruling-37', docLane: 'court_ruling',
            fileName: 'Rješenje o otvaranju.pdf',
            proceduralEvents: [{ eventType: 'decision', filingReference: 'St-2/2013-37', outcome: 'granted' }],
        };
        // Podnesak reporting that an appellate court overturned St-2/2013-1214.
        const podnesak = {
            id: 'podnesak', docId: 'podnesak', docLane: 'contract_or_substantive_filing',
            fileName: 'Podnesak.pdf',
            summary: 'Očituje se na odluku; žalba je odbačena, prvostupanjsko rješenje ukinuto.',
            proceduralEvents: [{
                eventType: 'appellate-decision', outcome: 'overturned',
                targetFilingReference: 'St-2/2013-1214', actScope: 'party_submission',
            }],
        };
        // Same event but without actScope — filename heuristic must still block it.
        const zalba = {
            id: 'zalba', docId: 'zalba', docLane: 'contract_or_substantive_filing',
            fileName: 'Žalba.pdf',
            proceduralEvents: [{
                eventType: 'appellate-decision', outcome: 'overturned',
                targetFilingReference: 'St-2/2013-1214',
            }],
        };
        // Land-registry extract citing the bankruptcy opening ruling in its encumbrance history.
        const zkExtract = {
            id: 'zk', docId: 'zk', docLane: 'contract_or_substantive_filing',
            fileName: 'zk ul br 2094.pdf',
            summary: 'Izvadak iz zemljišne knjige; uknjižba 12. ST-2/2013-37.',
            propertyFlow: [{ description: 'Uknjižba tereta', supersedes: 'St-2/2013-37' }],
        };
        // A self-dispositive appellate ruling must still emit overturns.
        const appellateRuling = {
            id: 'appellate', docId: 'appellate', docLane: 'court_ruling',
            fileName: 'Rješenje o žalbi.pdf',
            proceduralEvents: [{
                eventType: 'appellate-decision', outcome: 'overturned',
                filingReference: 'P-287/2019-23', targetFilingReference: 'St-2/2013-1214',
                actScope: 'self_dispositive',
            }],
        };
        // A judicial document that merely reports another ruling (reported_event) is blocked too.
        const reportingRuling = {
            id: 'reporting', docId: 'reporting', docLane: 'court_ruling',
            fileName: 'Rješenje o ročištu.pdf',
            citedFilingReferenceDetails: [{ reference: 'St-2/2013-1214', actScope: 'reported_event' }],
            proceduralEvents: [{
                eventType: 'appellate-decision', outcome: 'overturned',
                targetFilingReference: 'St-2/2013-1214',
            }],
        };

        const graph = buildSupersessionGraph([ruling, ruling37, podnesak, zalba, zkExtract, appellateRuling, reportingRuling]);
        const byPair = (from, to) => graph.edges.filter((e) => e.fromDocId === from && e.toDocId === to);

        expect(byPair('podnesak', 'ruling-1214')).toEqual([]);
        expect(byPair('zalba', 'ruling-1214')).toEqual([]);
        expect(byPair('zk', 'ruling-37')).toEqual([]);
        expect(byPair('reporting', 'ruling-1214')).toEqual([]);
        expect(byPair('appellate', 'ruling-1214')).toEqual([
            expect.objectContaining({ type: 'overturns' }),
        ]);
    });
});

describe('Wave C #10 — transferorOib/transfereeOib binding rules', () => {
    test('validatePropertyItem keeps checksum-valid OIBs printed in the quote', () => {
        const { value, gaps } = validatePropertyItem({
            description: 'Ustup tražbine',
            assetType: 'tražbina',
            transferor: 'COAST d.o.o.',
            transferorOib: VALID_OIB_A,
            transferee: 'ŠPICA d.o.o.',
            transfereeOib: VALID_OIB_C,
            value: 1000,
            currency: 'EUR',
            quote: `Ustup izvršuju COAST d.o.o., OIB ${VALID_OIB_A}, na ŠPICA d.o.o., OIB ${VALID_OIB_C}.`,
        }, 0);
        expect(gaps).toEqual([]);
        expect(value.transferorOib).toBe(VALID_OIB_A);
        expect(value.transfereeOib).toBe(VALID_OIB_C);
    });

    test('recital OIBs (not printed in the quote) and invalid checksums are dropped non-destructively', () => {
        const recital = validatePropertyItem({
            description: 'Ustup tražbine',
            transferor: 'Cesionar',
            transferorOib: VALID_OIB_B, // appears only in a prior-cession recital, not in this quote
            transferee: 'ŠPICA d.o.o.',
            transfereeOib: '12345678901', // invalid checksum
            value: 500,
            currency: 'EUR',
            quote: 'Cesionar ustupa tražbinu prema ugovoru o ustupu.',
        }, 0);
        expect(recital.value).not.toBeNull();
        expect(recital.value.transferorOib).toBeNull();
        expect(recital.value.transfereeOib).toBeNull();
        expect(recital.gaps).toEqual([]); // non-destructive: no repair loop
        expect(recital.value.transferor).toBe('Cesionar');
    });

    test('FIELD_SPECS.propertyFlow documents the recital-OIB / generic-label prohibition', () => {
        expect(FIELD_SPECS.propertyFlow).toContain('transferorOib');
        expect(FIELD_SPECS.propertyFlow).toContain('transfereeOib');
        expect(FIELD_SPECS.propertyFlow).toContain('Cesionar');
        expect(FIELD_SPECS.propertyFlow).toContain('PRIOR cession');
    });

    test('factLedger carries transferorOib/transfereeOib into party resolution', () => {
        const rows = buildFactLedger([{
            id: 'doc-c3', docId: 'doc-c3', fileName: 'C3.pdf', docLane: 'contract_or_substantive_filing',
            propertyFlow: [{
                description: 'Ustup tražbine Coast -> Špica',
                assetType: 'tražbina', eventType: 'ustup',
                transferor: 'COAST d.o.o.', transferorOib: VALID_OIB_A,
                transferee: 'ŠPICA d.o.o.', transfereeOib: VALID_OIB_C,
                value: 1000, currency: 'EUR', quote: 'ustup',
            }],
        }]);
        const property = rows.find((r) => r.kind === 'property');
        expect(property.transferorOib).toBe(VALID_OIB_A);
        expect(property.transfereeOib).toBe(VALID_OIB_C);
        expect(property.parties.transferorCanonicalPartyId).toBe(`oib:${VALID_OIB_A}`);
        expect(property.parties.transfereeCanonicalPartyId).toBe(`oib:${VALID_OIB_C}`);
        expect(property.docLane).toBe('contract_or_substantive_filing');
    });

    test('validateExtraction keeps header-corroborated OIBs when quote omits them and rejects conflicting recital OIBs even inside quote', () => {
        const { validateExtraction } = require('../../court-analysis/reasoning/schema/extractionSchema');
        const headerCorroborated = validateExtraction({
            documentParties: [
                { name: 'COAST d.o.o.', oib: VALID_OIB_A, role: 'ustupitelj', quote: `COAST d.o.o., OIB ${VALID_OIB_A}` },
                { name: 'ŠPICA GRAĐENJE d.o.o.', oib: VALID_OIB_C, role: 'cesionar', quote: `ŠPICA GRAĐENJE d.o.o., OIB ${VALID_OIB_C}` },
            ],
            propertyFlow: [{
                description: 'Ustup tražbine',
                assetType: 'tražbina',
                eventType: 'ustup',
                transferor: 'COAST d.o.o.',
                transferorOib: VALID_OIB_A,
                transferee: 'ŠPICA GRAĐENJE d.o.o.',
                transfereeOib: VALID_OIB_C,
                value: 27682562.91,
                currency: 'EUR',
                quote: 'Cedent ustupa Cesionaru preostali nenamireni novčani iznos od 27.682.562,91 EUR.',
            }],
        });
        expect(headerCorroborated.valid).toBe(true);
        expect(headerCorroborated.gaps).toEqual([]);
        expect(headerCorroborated.value.propertyFlow[0].transferorOib).toBe(VALID_OIB_A);
        expect(headerCorroborated.value.propertyFlow[0].transfereeOib).toBe(VALID_OIB_C);

        const conflictingRecital = validateExtraction({
            documentParties: [
                { name: 'ADRIS GRUPA d.d.', oib: VALID_OIB_B, role: 'prethodni_cedent', quote: `ADRIS GRUPA d.d., OIB ${VALID_OIB_B}` },
                { name: 'ŠPICA GRAĐENJE d.o.o.', oib: VALID_OIB_C, role: 'cesionar', quote: `ŠPICA GRAĐENJE d.o.o., OIB ${VALID_OIB_C}` },
            ],
            propertyFlow: [{
                description: 'Ustup tražbine',
                assetType: 'tražbina',
                eventType: 'ustup',
                transferor: 'COAST d.o.o.',
                transferorOib: VALID_OIB_A,
                transferee: 'ŠPICA GRAĐENJE d.o.o.',
                transfereeOib: VALID_OIB_B, // mismatched Adris OIB even though printed in quote
                value: 27682562.91,
                currency: 'EUR',
                quote: `Tražbina iz prethodnog ustupa ADRIS GRUPA d.d., OIB ${VALID_OIB_B}, prenosi se na Cesionara.`,
            }],
        });
        expect(conflictingRecital.valid).toBe(true);
        expect(conflictingRecital.gaps).toEqual([]);
        expect(conflictingRecital.value.propertyFlow[0].transfereeOib).toBeNull();
    });
});

describe('Wave C #13 — supersession exclusivity, entryDate, overlay provenance', () => {
    test('one (sourceDocId, targetDocId) pair keeps at most one edge — no contradictory amends+appeals+upholds', () => {
        const base = {
            id: 'base', docId: 'base', docLane: 'court_ruling',
            fileName: 'Rješenje.pdf', summary: 'Diobeni popis — utvrđene tražbine.',
            proceduralEvents: [{ eventType: 'decision', filingReference: 'St-2/2013-100', outcome: 'granted' }],
            amounts: [{ claimRegistryNumber: '1', description: 'Tražbina', amount: 100, currency: 'EUR' }],
        };
        const multi = {
            id: 'multi', docId: 'multi', docLane: 'court_ruling',
            fileName: 'Rješenje.pdf', summary: 'Odbija se prigovor na diobeni popis.',
            proceduralEvents: [
                { eventType: 'appeal', filingReference: 'St-2/2013-101', targetFilingReference: 'St-2/2013-100' },
                { eventType: 'correction', filingReference: 'St-2/2013-101', targetFilingReference: 'St-2/2013-100' },
                { eventType: 'appellate-decision', outcome: 'upheld', targetFilingReference: 'St-2/2013-100' },
            ],
        };
        const graph = buildSupersessionGraph([base, multi]);
        const pairEdges = graph.edges.filter((e) => e.fromDocId === 'multi' && e.toDocId === 'base');
        expect(pairEdges).toHaveLength(1);
        expect(['upholds', 'amends', 'overturns', 'supersedes', 'appeals']).toContain(pairEdges[0].type);
        // highest-priority dispositive type wins: upholds(4) > amends(3) > supersedes(2) > appeals(1)
        expect(pairEdges[0].type).toBe('upholds');
    });

    test('authoritative entryDate drives chronology so a mis-extracted decisionDate cannot shift tracks', () => {
        const prev = {
            id: 'prev', docId: 'prev', fileName: 'Završni račun.pdf',
            entryDate: '2025-01-10', decisionDate: '2025-01-10',
            proceduralEvents: [{ filingReference: 'St-2/2013-500' }],
        };
        const curr = {
            id: 'curr', docId: 'curr', fileName: 'Završni račun - novi.pdf',
            entryDate: '2025-10-14', decisionDate: '2022-01-27', // LLM mis-extraction
            proceduralEvents: [{ filingReference: 'St-2/2013-600' }],
        };
        expect(deriveTrackKey(curr)).toBe(deriveTrackKey(prev));
        const graph = buildSupersessionGraph([prev, curr]);
        const docsById = new Map(graph.documents.map((d) => [d.docId, d]));
        expect(docsById.get('curr').entryDate).toBe('2025-10-14');
        expect(docsById.get('curr').decisionDate).toBe('2022-01-27');
        const chrono = graph.edges.find((e) => e.fromDocId === 'curr' && e.toDocId === 'prev' && e.type === 'supersedes');
        expect(chrono).toBeTruthy();
        expect(chrono.details.chronological).toBe(true);
    });

    test('amends overlay stamps patchedFromDocId without mutating the base snapshot (#13 provenance)', () => {
        const baseAnalysis = {
            id: 'base', docId: 'base', fileName: 'Završni račun.pdf',
            proceduralEvents: [{ filingReference: 'St-2/2013-10' }],
            amounts: [{ claimRegistryNumber: '22', description: 'Tražbina', amount: 1.23, currency: 'EUR', sourceChunkId: 'chunk-base-1' }],
        };
        const patchAnalysis = {
            id: 'corr', docId: 'corr', fileName: 'Ispravak Završnog računa.pdf',
            proceduralEvents: [{ filingReference: 'St-2/2013-11', targetFilingReference: 'St-2/2013-10' }],
            amounts: [{ claimRegistryNumber: '22', description: 'Tražbina', amount: 1.2, currency: 'EUR', sourceChunkId: 'chunk-patch-1' }],
        };
        const graph = buildSupersessionGraph([baseAnalysis, patchAnalysis]);
        expect(graph.edges).toEqual([expect.objectContaining({ type: 'amends', fromDocId: 'corr', toDocId: 'base' })]);

        const overlaid = graph.effectiveSnapshots.base.amounts[0];
        expect(overlaid.amount).toBe(1.2);
        expect(overlaid.patchedFromDocId).toBe('corr');
        // base document snapshot was not mutated in place
        const baseDoc = graph.documents.find((d) => d.docId === 'base');
        expect(baseDoc.snapshot.amounts[0].patchedFromDocId).toBeUndefined();
        expect(baseAnalysis.amounts[0].amount).toBe(1.23);

        // overlaySnapshot direct: base rows are copied, not mutated
        const baseSnap = { amounts: [{ claimRegistryNumber: '1', description: 'x', amount: 5 }] };
        const merged = overlaySnapshot(baseSnap, { amounts: [{ claimRegistryNumber: '1', description: 'x', amount: 6 }] }, 'patch-doc');
        expect(baseSnap.amounts[0].amount).toBe(5);
        expect(merged.amounts[0].amount).toBe(6);
        expect(merged.amounts[0].patchedFromDocId).toBe('patch-doc');

        // factLedger preserves per-item provenance on overlaid rows
        const rows = buildFactLedger([{ id: 'base', docId: 'base', amounts: graph.effectiveSnapshots.base.amounts }]);
        expect(rows[0].docId).toBe('base');
        expect(rows[0].sourceDocId).toBe('corr');
        expect(rows[0].patchedFromDocId).toBe('corr');
        expect(rows[0].sourceChunkId).toBe('chunk-patch-1');
    });

    test('evidencePackage keeps entryDate separate from LLM decisionDate', () => {
        const pkg = attachAnalysesToEvidencePackage({
            packageType: 'ClusterEvidencePackage',
            schemaVersion: 1,
            reasoningScope: 'single-cluster',
            selectedClusterIds: ['St-2/2013'],
            clusterId: 'St-2/2013',
            entries: [{ index: 0, caseNumber: 'St-2/2013', date: '2025-10-14', caseInfo: { date: '2025-10-14' }, documentLinks: [{ id: 'l1', url: 'u1', text: 'Završni račun.pdf', entryIndex: 0 }] }],
            documentLinks: [{ id: 'l1', url: 'u1', text: 'Završni račun.pdf', entryIndex: 0, caseNumber: 'St-2/2013' }],
        }, [{
            analysis: {
                individualAnalyses: [{
                    docId: 'doc-zr', text: 'Završni račun.pdf', filePath: '/tmp/zr.pdf', url: 'u1',
                    sourceDocumentLinkId: 'l1', sourceEntryIndex: 0,
                    docLane: 'creditor_schedule',
                    aiResult: {
                        caseNumber: 'St-2/2013',
                        decisionDate: '2022-01-27',
                        summary: 'Završni račun.',
                        amounts: [], propertyFlow: [], proceduralEvents: [],
                    },
                }],
            },
        }], null);
        const analysis = pkg.analyses[0];
        expect(analysis.decisionDate).toBe('2022-01-27');
        expect(analysis.entryDate).toBe('2025-10-14');
        expect(analysis.docLane).toBe('creditor_schedule');
        const doc = pkg.supersessionPayload.documents.find((d) => d.docId === 'doc-zr');
        expect(doc.entryDate).toBe('2025-10-14');
        expect(doc.decisionDate).toBe('2022-01-27');
    });
});

describe('Wave C #16 — doc_lane on ledger rows + procedural_outcome party linkage', () => {
    test('procedural_outcome facts resolve affected parties into parties.affectedParties', () => {
        const rows = buildFactLedger([{
            id: 'ruling-1', docId: 'ruling-1', fileName: 'Rješenje.pdf', docLane: 'court_ruling',
            documentParties: [{ name: 'KERUM d.o.o. u stečaju', oib: VALID_OIB_A, role: 'dužnik', quote: 'KERUM d.o.o. u stečaju, OIB 66124057408' }],
            proceduralEvents: [{
                eventType: 'decision', outcome: 'granted', instance: 'TS Zagreb',
                filingReference: 'St-2/2013-1214',
                description: 'Usvaja se prigovor dužnika.',
                quote: 'Usvaja se prigovor.',
            }],
        }]);
        const proc = rows.find((r) => r.kind === 'procedural_outcome');
        expect(proc).toBeTruthy();
        expect(proc.docLane).toBe('court_ruling');
        expect(proc.canonicalPartyId).toBe(`oib:${VALID_OIB_A}`);
        expect(proc.parties.affectedParties).toEqual([
            expect.objectContaining({ canonicalPartyId: `oib:${VALID_OIB_A}`, role: 'affected_party' }),
        ]);
    });

    test('explicit event-level affectedParties with roles win over documentParties fallback', () => {
        const rows = buildFactLedger([{
            id: 'zalba-doc', docId: 'zalba-doc', docLane: 'court_ruling',
            documentParties: [{ name: 'KERUM d.o.o. u stečaju', oib: VALID_OIB_A, quote: 'OIB 66124057408' }],
            proceduralEvents: [{
                eventType: 'appeal', outcome: 'pending',
                description: 'Žalba izjavljena protiv rješenja.',
                affectedParties: [{ name: 'ADRIS GRUPA d.d.', oib: VALID_OIB_B, role: 'appellant' }],
            }],
        }]);
        const proc = rows.find((r) => r.kind === 'procedural_outcome');
        expect(proc.canonicalPartyId).toBe(`oib:${VALID_OIB_B}`);
        expect(proc.parties.affectedParties).toEqual([
            expect.objectContaining({ canonicalPartyId: `oib:${VALID_OIB_B}`, role: 'appellant' }),
        ]);
    });

    test('every ledger row carries docLane from its analysis', () => {
        const rows = buildFactLedger([{
            id: 'doc-1', docId: 'doc-1', docLane: 'creditor_schedule',
            amounts: [{ description: 'Tražbina', amount: 10, currency: 'EUR' }],
        }]);
        expect(rows[0].docLane).toBe('creditor_schedule');
    });
});

describe('Wave C #17 — deterministic digest cross-check', () => {
    const digestEvidence = (ledgerRows) => ({
        timeline: [],
        claims: [],
        factLedger: ledgerRows,
        creditorDigest: {
            topCreditors: [{
                creditor: 'ADRIS GRUPA d.d.',
                oib: VALID_OIB_B,
                canonicalPartyId: `oib:${VALID_OIB_B}`,
                totalEur: 112228627.42,
                claimCount: 3,
            }],
        },
        meta: {},
    });

    test('digest-only total covered by a fraction of grounded line items is flagged unsupported', () => {
        const finding = { text: `ADRIS GRUPA d.d. (OIB ${VALID_OIB_B}) ima ukupnu priznatu tražbinu od 112.228.627,42 EUR.` };
        const evidence = digestEvidence([
            {
                id: 'f1', kind: 'amount', value: 27682562.91, valueEur: 27682562.91, currency: 'EUR',
                grounded: true, amountRole: 'line_item', direction: 'potraživanje',
                canonicalPartyId: `oib:${VALID_OIB_B}`,
                parties: { recipientName: 'ADRIS GRUPA d.d.', recipientOib: VALID_OIB_B, recipientCanonicalPartyId: `oib:${VALID_OIB_B}` },
            },
        ]);
        const flag = checkDigestClaimSupport(finding, evidence);
        expect(flag).toBeTruthy();
        expect(flag.supported).toBe(false);
        expect(flag.claimedEur).toBe(112228627.42);
        expect(flag.supportedEur).toBeCloseTo(27682562.91, 2);
        expect(flag.note).toContain('needs_review');
    });

    test('digest total with full grounded arithmetic support is not flagged', () => {
        const finding = { text: `ADRIS GRUPA d.d. ima tražbinu od 112.228.627,42 EUR.` };
        const rows = [60000000, 52228627.42].map((v, i) => ({
            id: `f${i}`, kind: 'amount', value: v, valueEur: v, currency: 'EUR',
            grounded: true, amountRole: 'line_item', direction: 'potraživanje',
            canonicalPartyId: `oib:${VALID_OIB_B}`,
            parties: { recipientName: 'ADRIS GRUPA d.d.', recipientOib: VALID_OIB_B, recipientCanonicalPartyId: `oib:${VALID_OIB_B}` },
        }));
        expect(checkDigestClaimSupport(finding, digestEvidence(rows))).toBeNull();
    });

    test('mixed-OIB cession support under a single digest total is flagged', () => {
        const finding = { text: `ADRIS GRUPA d.d. tražbina iznosi 112.228.627,42 EUR.` };
        const rows = [90000000, 12228627.42].map((v, i) => ({
            id: `f${i}`, kind: 'amount', value: v, valueEur: v, currency: 'EUR',
            grounded: true, amountRole: 'line_item',
            canonicalPartyId: `oib:${VALID_OIB_B}`,
            parties: { recipientOib: i === 0 ? VALID_OIB_B : VALID_OIB_C, recipientCanonicalPartyId: `oib:${VALID_OIB_B}` },
        }));
        const flag = checkDigestClaimSupport(finding, digestEvidence(rows));
        expect(flag).toBeTruthy();
        expect(flag.mixedOib).toBe(true);
    });

    test('unrelated findings are untouched', () => {
        expect(checkDigestClaimSupport({ text: 'Stečaj otvoren 2013.' }, digestEvidence([]))).toBeNull();
        expect(checkDigestClaimSupport({ text: '' }, digestEvidence([]))).toBeNull();
    });
});

describe('Wave C #18 + #16 — cloyster tool metadata and doc_lane filtering', () => {
    function seedStore() {
        const store = createSqliteStore({ dbPath: ':memory:' });
        return store.createAnalysisRun({ queryType: 'oib', queryValue: VALID_OIB_A }).then((run) => {
            store.insertRunChunks({
                runId: run.id,
                chunks: [
                    { chunkId: 'ch-1', docId: 'doc-1', fileName: 'Rješenje.pdf', pageNumbers: [1, 2], text: 'Stranica 1-2 izreka ukida rješenje.' },
                    { chunkId: 'ch-2', docId: 'doc-1', fileName: 'Rješenje.pdf', pageNumbers: [3], text: 'Stranica 3 obrazloženje.' },
                    { chunkId: 'ch-3', docId: 'doc-1', fileName: 'Rješenje.pdf', pageNumbers: [], text: 'Nenumerirani odlomak.' },
                ],
            });
            store.insertRunFacts({
                runId: run.id,
                facts: [
                    { id: 'f-ruling', kind: 'procedural_outcome', description: 'Rješenje doneseno', docId: 'doc-1', docLane: 'court_ruling', canonicalPartyId: `oib:${VALID_OIB_A}`, parties: { affectedParties: [{ canonicalPartyId: `oib:${VALID_OIB_A}`, role: 'affected_party' }] } },
                    { id: 'f-sched', kind: 'amount', description: 'Tražbina', value: 10, valueEur: 10, currency: 'EUR', docId: 'doc-2', docLane: 'creditor_schedule' },
                ],
            });
            return { store, run };
        });
    }

    test('inspect_page_vision returns explicit page_metadata_unavailable instead of masquerading head chunks as page N', async () => {
        const { store, run } = await seedStore();
        try {
            const executor = createCloysterToolExecutor({ sqliteStore: store, runId: run.id, evidencePackage: { sourceDocuments: [] } });
            // page 5 has no page_numbers_json coverage -> explicit metadata
            const missing = JSON.parse(await executor.executeTool('inspect_page_vision', { docId: 'doc-1', page: 5 }));
            expect(missing.available).toBe(false);
            expect(missing.found).toBe(false);
            expect(missing.reason).toBe('page_metadata_unavailable');
            expect(missing.pageMetadataAvailable).toBe(false);
            expect(Array.isArray(missing.fallbackChunks)).toBe(true);
            expect(missing.fallbackChunks.length).toBeGreaterThan(0);
            expect(missing.fallbackTranscript).toBeTruthy();
            expect(missing.note).toContain('page 5');

            // page 2 is covered -> normal transcript fallback with the original reason
            const covered = JSON.parse(await executor.executeTool('inspect_page_vision', { docId: 'doc-1', page: 2 }));
            expect(covered.available).toBe(false);
            expect(covered.reason).toBe('PDF file is not available on disk (post-cleanup retry).');
            expect(covered.fallbackTranscript).toContain('Stranica 1-2');
        } finally {
            store.close();
        }
    });

    test('read_chunk with an uncovered page reports page_metadata_unavailable plus labeled fallback chunks', async () => {
        const { store, run } = await seedStore();
        try {
            const executor = createCloysterToolExecutor({ sqliteStore: store, runId: run.id, evidencePackage: {} });
            const missing = JSON.parse(await executor.executeTool('read_chunk', { docId: 'doc-1', page: 9 }));
            expect(missing.found).toBe(false);
            expect(missing.reason).toBe('page_metadata_unavailable');
            expect(missing.fallbackChunks.length).toBeGreaterThan(0);
            expect(missing.fallbackChunks[0].note).toContain('not page 9');

            const covered = JSON.parse(await executor.executeTool('read_chunk', { docId: 'doc-1', page: 3 }));
            expect(covered.found).toBe(true);
            expect(covered.chunks[0].chunkId).toBe('ch-2');
        } finally {
            store.close();
        }
    });

    test('query_facts supports docLane filtering and returns docLane on compact facts', async () => {
        const { store, run } = await seedStore();
        try {
            const executor = createCloysterToolExecutor({ sqliteStore: store, runId: run.id, evidencePackage: {} });
            const rulingFacts = JSON.parse(await executor.executeTool('query_facts', { docLane: 'court_ruling' }));
            expect(rulingFacts.total).toBe(1);
            expect(rulingFacts.facts[0].id).toBe('f-ruling');
            expect(rulingFacts.facts[0].docLane).toBe('court_ruling');

            const scheduleFacts = JSON.parse(await executor.executeTool('query_facts', { docLane: 'creditor_schedule' }));
            expect(scheduleFacts.facts.map((f) => f.id)).toEqual(['f-sched']);

            const none = JSON.parse(await executor.executeTool('query_facts', { docLane: 'noise_attachment' }));
            expect(none.total).toBe(0);
        } finally {
            store.close();
        }
    });

    test('query_facts docLane tool definition is part of the exposed schema', async () => {
        const { CLOYSTER_TOOL_DEFINITIONS } = require('../../court-analysis/reasoning/synthesis/cloysterTools');
        const queryFacts = CLOYSTER_TOOL_DEFINITIONS.find((t) => t.function.name === 'query_facts');
        expect(queryFacts.function.parameters.properties.docLane.enum).toContain('court_ruling');
    });
});
