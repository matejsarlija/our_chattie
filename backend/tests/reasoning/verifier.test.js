const { SCHEMA_VERSION } = require('../../court-analysis/reasoning/schema/schema');

const mockInvoke = jest.fn();
jest.mock('../../llm/openrouterClient.js', () => ({
    createOpenRouterClient: () => ({ invoke: mockInvoke })
}));

const {
    verifyReport,
    tryDeterministicVerify,
    buildEvidencePool,
    checkNarrativeNumericSanity,
} = require('../../court-analysis/reasoning/synthesis/verifier');

// Mock retry helper
jest.mock("../../llm/retry", () => ({
    withGeminiRetry: jest.fn((fn) => fn()),
    withGeminiTimeout: jest.fn((callable) => callable(undefined))
}));

describe('Verifier', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    const mockReport = {
        schemaVersion: SCHEMA_VERSION,
        findings: [
            { text: 'Defendant paid the debt', confidence: 'medium', citations: [] },
            { text: 'Case was dismissed', confidence: 'medium', citations: [] }
        ],
        claims: [
            { id: 'c1', text: 'Raw extracted claim: debt payment mentioned in source', confidence: 'medium', evidence: [] },
            { id: 'c2', text: 'Raw extracted claim: dismissal not yet verified', confidence: 'medium', evidence: [] }
        ],
        openQuestions: [],
        conflicts: [],
        timeline: [
            { date: '2023-01-01', description: 'Debt was paid in full', citations: [{ source: 'd1', text: 'quote' }] }
        ],
        meta: {}
    };

    const mockEvidence = {
        timeline: [
            { date: '2023-01-01', description: 'Debt was paid in full', evidence: [] }
        ],
        claims: []
    };

    test('verifies supported claims and adds evidence', async () => {
        // Mock LLM response: c1 supported, c2 unsupported
        mockInvoke.mockResolvedValue({
            content: `\`\`\`json
            [
                { "index": 1, "status": "supported", "reason": "Timeline mentions debt paid", "confidence": "high" },
                { "index": 2, "status": "unsupported", "reason": "No mention of dismissal", "confidence": "low" }
            ]
            \`\`\``
        });

        const verifiedReport = await verifyReport(mockReport, mockEvidence);

        expect(verifiedReport.findings).toHaveLength(2); // Zero silent deletion; unsupported kept as unverified
        expect(verifiedReport.findings[0]).toMatchObject({
            text: 'Defendant paid the debt',
            confidence: 'high',
            verificationStatus: 'verified_llm',
        });
        expect(verifiedReport.findings[1]).toMatchObject({
            text: 'Case was dismissed',
            verificationStatus: 'unverified',
        });

        expect(verifiedReport.claims).toEqual(mockReport.claims);
        expect(verifiedReport.openQuestions).toHaveLength(1);
        expect(verifiedReport.openQuestions[0]).toContain('Nepotvrđen nalaz: Case was dismissed');
        expect(verifiedReport.timeline).toEqual(mockReport.timeline);
    });

    test('handles contradictions correctly', async () => {
        // Mock LLM response: c1 contradicted
        mockInvoke.mockResolvedValue({
            content: `\`\`\`json
            [
                { "index": 1, "status": "contradicted", "reason": "Evidence says debt NOT paid", "confidence": "low" },
                { "index": 2, "status": "unsupported", "reason": "Not found", "confidence": "low" }
            ]
            \`\`\``
        });

        const verifiedReport = await verifyReport(mockReport, mockEvidence);

        expect(verifiedReport.findings[0].text).toBe('Defendant paid the debt');
        expect(verifiedReport.findings[0].confidence).toBe('low');
        
        expect(verifiedReport.conflicts).toHaveLength(1);
        expect(verifiedReport.conflicts[0].finding).toContain('Defendant paid the debt');
        expect(verifiedReport.conflicts[0].reason).toContain('Evidence says debt NOT paid');
    });

    test('does not let verification raise structural findings above low confidence when document coverage is poor', async () => {
        mockInvoke.mockResolvedValue({
            content: JSON.stringify([
                { index: 1, status: 'supported', reason: 'Poveznica je pronađena.', confidence: 'high' },
                { index: 2, status: 'unsupported', reason: 'Nije pronađeno.', confidence: 'low' }
            ])
        });

        const result = await verifyReport(mockReport, {
            ...mockEvidence,
            meta: { coverage: { analyzed: 0, failed: 2, total: 2 } }
        });

        expect(result.findings[0].confidence).toBe('low');
        expect(result.openQuestions.join(' ')).toContain('Analiza dokumenata nije potpuna');
    });

    test('handles empty report gracefully', async () => {
        const emptyReport = { schemaVersion: SCHEMA_VERSION, claims: [], findings: [], meta: {} };
        const result = await verifyReport(emptyReport, mockEvidence);
        expect(result).toBe(emptyReport);
    });

    test('keeps non-verifiable document-link findings in place while verifying the rest', async () => {
        const mechanicalOne = {
            text: 'Dokument "Prilog 1.pdf" pripada odabranom predmetu St-2/2013.',
            confidence: 'medium',
            citations: [{ sourceId: 'doc-1', metadata: { sourceType: 'document-link' } }],
        };
        const substantive = {
            text: 'Tražbina od 100.000 EUR je priznata.',
            confidence: 'medium',
            citations: [],
        };
        const mechanicalTwo = {
            text: 'Dokument "Prilog 2.pdf" pripada odabranom predmetu St-2/2013.',
            confidence: 'high',
            evidence: [{ sourceId: 'doc-2', metadata: { sourceType: 'document-link' } }],
        };
        const mixedReport = {
            schemaVersion: SCHEMA_VERSION,
            findings: [mechanicalOne, substantive, mechanicalTwo],
            claims: [],
            openQuestions: [],
            conflicts: [],
            meta: {},
        };

        mockInvoke.mockResolvedValue({
            content: JSON.stringify([
                { index: 1, status: 'supported', reason: 'Potvrđeno u dokumentima.', confidence: 'high' },
            ]),
        });

        const result = await verifyReport(mixedReport, mockEvidence);

        // All three findings survive, in the original order.
        expect(result.findings.map((finding) => finding.text)).toEqual([
            mechanicalOne.text,
            substantive.text,
            mechanicalTwo.text,
        ]);
        // Only the substantive finding was verified.
        expect(result.findings[1].confidence).toBe('high');
        expect(result.findings[1].verificationStatus).toBe('verified_llm');
        // Mechanical findings keep not_checked status — skipped, not deleted.
        expect(result.findings[0]).toMatchObject({ text: mechanicalOne.text, verificationStatus: 'not_checked' });
        expect(result.findings[2]).toMatchObject({ text: mechanicalTwo.text, verificationStatus: 'not_checked' });

        // The prompt diet still holds: only the substantive text is sent.
        const prompt = mockInvoke.mock.calls[0][0];
        expect(prompt).toContain(substantive.text);
        expect(prompt).not.toContain(mechanicalOne.text);
        expect(prompt).not.toContain(mechanicalTwo.text);
    });

    test('parses verification results from a LangChain content-block array', async () => {
        mockInvoke.mockResolvedValue({
            content: [{
                type: 'text',
                text: JSON.stringify([
                    { index: 1, status: 'supported', reason: 'Potvrđeno u evidenciji.', confidence: 'high' },
                    { index: 2, status: 'unsupported', reason: 'Nema potvrde.', confidence: 'low' },
                ]),
            }],
        });

        const result = await verifyReport(mockReport, mockEvidence);

        expect(result.meta.verification).toMatchObject({ status: 'complete', failedCount: 0 });
        expect(result.findings).toHaveLength(2);
        expect(result.findings[0]).toMatchObject({ text: 'Defendant paid the debt', verificationStatus: 'verified_llm' });
        expect(result.findings[1]).toMatchObject({ text: 'Case was dismissed', verificationStatus: 'unverified' });
    });

    test('records verification failure as partial without discarding the report', async () => {
        mockInvoke.mockResolvedValue({ content: '[{"index":1,"status":"supported"' });
        const result = await verifyReport(mockReport, mockEvidence);
        expect(result).not.toBe(mockReport);
        expect(result.findings).toHaveLength(2);
        expect(result.findings[0].verificationStatus).toBe('unverified');
        expect(result.meta.verification).toMatchObject({
            status: 'partial',
            failedCount: mockReport.findings.length,
        });
        expect(result.openQuestions).toContain('Dio nalaza nije mogao biti provjeren; rezultat provjere nije dostupan.');
    });

    test('verifies ledger-backed findings deterministically at $0 without invoking LLM', async () => {
        const report = {
            schemaVersion: SCHEMA_VERSION,
            claims: [],
            findings: [{
                id: 'f-det',
                text: 'Vjerovnik B2 KAPITAL d.o.o. (OIB 49803335555) ima tražbinu od 15.000,00 EUR.',
                confidence: 'medium',
                citations: [{ docId: 'doc-1', text: '15.000,00 EUR' }],
            }],
            openQuestions: [],
            conflicts: [],
            meta: {},
        };
        const evidence = {
            timeline: [],
            claims: [],
            factLedger: [{
                id: 'fact-1',
                kind: 'amount',
                value: 15000,
                valueEur: 15000,
                currency: 'EUR',
                grounded: true,
                parties: { recipientName: 'B2 KAPITAL d.o.o.', recipientOib: '49803335555' },
            }],
            meta: {},
        };

        const result = await verifyReport(report, evidence);

        expect(mockInvoke).not.toHaveBeenCalled();
        expect(result.findings[0]).toMatchObject({
            verificationStatus: 'verified_deterministic',
            verificationNote: expect.stringContaining('determinističkom provjerom'),
        });
        expect(result.meta.verification).toMatchObject({
            status: 'complete',
            attemptedCount: 1,
            verifiedCount: 1,
            deterministicVerifiedCount: 1,
            failedCount: 0,
        });
    });

    test('verifies grounded single-fact findings deterministically at $0 even without OIB in finding prose', async () => {
        const report = {
            schemaVersion: SCHEMA_VERSION,
            claims: [],
            findings: [{
                id: 'f-det-no-oib',
                text: 'Društvo B2 KAPITAL d.o.o. ostvaruje namirenje od 15.000,00 EUR.',
                confidence: 'medium',
                citations: [{ docId: 'doc-hash-1', text: '15.000,00 EUR' }],
            }],
            openQuestions: [],
            conflicts: [],
            meta: {},
        };
        const evidence = {
            timeline: [],
            claims: [],
            factLedger: [{
                id: 'fact-2',
                kind: 'amount',
                docId: 'doc-hash-1',
                value: 15000,
                valueEur: 15000,
                currency: 'EUR',
                grounded: true,
                parties: { recipientName: 'B2 KAPITAL d.o.o.', recipientOib: '49803335555' },
            }],
            meta: {},
        };

        const result = await verifyReport(report, evidence);
        expect(mockInvoke).not.toHaveBeenCalled();
        expect(result.findings[0].verificationStatus).toBe('verified_deterministic');
    });
});

describe('Verifier evidence diet', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    const summary = 'Stecajni postupak otvoren je 2013. protiv CroGo-Kerum d.o.o.';

    const evidenceWithNoise = () => ({
        timeline: [{ date: '2023-01-01', description: 'Objava otvaranja', evidence: [] }],
        claims: [
            {
                id: 'doc-1',
                text: 'Dokument "Prilog 1.pdf" pripada odabranom predmetu St-2/2013.',
                confidence: 'medium',
                evidence: [{
                    sourceId: 'doc-1',
                    text: 'Prilog 1.pdf',
                    metadata: { sourceType: 'document-link' },
                }],
            },
            {
                id: 'analysis-1',
                text: summary,
                confidence: 'medium',
                evidence: [{
                    sourceId: 'file-1',
                    text: summary,
                    metadata: { sourceType: 'analysis' },
                }],
            },
            {
                id: 'money-1',
                text: 'Financijski iznos 1.500 EUR (trgovacki dug).',
                confidence: 'medium',
                evidence: [{
                    sourceId: 'money-1',
                    text: '1500 EUR trgovacki dug',
                    metadata: { sourceType: 'analysis-amount' },
                }],
            },
        ],
        meta: {},
    });

    const reportWithFindings = () => ({
        schemaVersion: SCHEMA_VERSION,
        findings: [
            { text: 'Postupak je otvoren 2013.', confidence: 'medium', citations: [] },
        ],
        claims: [],
        openQuestions: [],
        conflicts: [],
        meta: {},
    });

    test('excludes document-link claims and duplicated claim echoes from the prompt', async () => {
        mockInvoke.mockResolvedValue({
            content: JSON.stringify([
                { index: 1, status: 'supported', reason: 'Potvrdeno', confidence: 'high' },
            ]),
        });

        await verifyReport(reportWithFindings(), evidenceWithNoise());

        const prompt = mockInvoke.mock.calls[0][0];
        expect(prompt).not.toContain('pripada odabranom predmetu');
        // The analysis summary appears exactly once even though the claim's
        // citation echoes it verbatim.
        expect(prompt.split(summary).length - 1).toBe(1);
        // Money-flow claims stay in scope for verification.
        expect(prompt).toContain('Financijski iznos');
    });

    test('merges repeated claim text without losing distinct attached source passages', async () => {
        mockInvoke.mockResolvedValue({
            content: JSON.stringify([{ index: 1, status: 'supported', reason: 'Potvrđeno', confidence: 'high' }]),
        });
        await verifyReport(reportWithFindings(), {
            timeline: [],
            claims: [
                { text: summary, evidence: [{ sourceId: 'doc-1', text: 'Prvi zaseban izvorni odlomak.' }] },
                { text: summary, evidence: [{ sourceId: 'doc-2', text: 'Drugi zaseban izvorni odlomak.' }] },
            ],
        });
        const prompt = mockInvoke.mock.calls[0][0];
        expect(prompt.split(`[Source Claim] ${summary}`).length - 1).toBe(1);
        expect(prompt).toContain('[Citation doc-1] Prvi zaseban izvorni odlomak.');
        expect(prompt).toContain('[Citation doc-2] Drugi zaseban izvorni odlomak.');
        expect(prompt).not.toContain('[Dokazni materijal je skraćen');
    });

    test.each(['finding', 'claim'])('keeps attached evidence when a %s citation already contains the claim text', async (citationOrigin) => {
        mockInvoke.mockResolvedValue({
            content: JSON.stringify([{ index: 1, status: 'supported', reason: 'Potvrđeno', confidence: 'high' }]),
        });
        const echoedClaim = 'Naknadni zahtjev vjerovnika je odbijen.';
        const report = reportWithFindings();
        const claims = [{
            text: echoedClaim,
            evidence: [{ sourceId: 'decision', text: 'Sud odbija zahtjev zbog nedostatka dokaza.' }],
        }];
        if (citationOrigin === 'finding') {
            report.findings[0].citations = [{ sourceId: 'echo', text: echoedClaim }];
        } else {
            claims.unshift({
                text: 'Postupak je otvoren 2013.',
                evidence: [{ sourceId: 'echo', text: echoedClaim }],
            });
        }
        await verifyReport(report, { timeline: [], claims });
        const prompt = mockInvoke.mock.calls[0][0];
        expect(prompt).toContain(`[Citation echo] ${echoedClaim}`);
        expect(prompt).toContain('[Citation decision] Sud odbija zahtjev zbog nedostatka dokaza.');
        expect(prompt).not.toContain('[Dokazni materijal je skraćen');
    });

    test('retains identical passages from distinct sources but deduplicates the same citation', async () => {
        mockInvoke.mockResolvedValue({
            content: JSON.stringify([{ index: 1, status: 'supported', reason: 'Potvrđeno', confidence: 'high' }]),
        });
        const report = reportWithFindings();
        report.findings[0].citations = [
            { sourceId: 'doc-1', text: 'Zahtjev je povučen.' },
            { sourceId: 'doc-2', text: 'Zahtjev je povučen.' },
        ];
        await verifyReport(report, {
            timeline: [],
            claims: [
                { text: summary, evidence: report.findings[0].citations },
                { text: 'Zasebna tvrdnja.', evidence: [{ sourceId: 'doc-3', text: 'Zahtjev je povučen.' }] },
            ],
        });
        const prompt = mockInvoke.mock.calls[0][0];
        for (const sourceId of ['doc-1', 'doc-2', 'doc-3']) {
            expect(prompt.split(`[Citation ${sourceId}] Zahtjev je povučen.`).length - 1).toBe(1);
        }
    });

    test('skips the model entirely when only mechanical claims exist', async () => {
        const linkOnlyEvidence = {
            timeline: [],
            claims: [
                {
                    id: 'doc-1',
                    text: 'Dokument "a.pdf" pripada odabranom predmetu St-2/2013.',
                    confidence: 'medium',
                    evidence: [{ sourceId: 'doc-1', text: 'a.pdf', metadata: { sourceType: 'document-link' } }],
                },
            ],
            meta: {},
        };
        const report = {
            schemaVersion: SCHEMA_VERSION,
            findings: [],
            claims: [
                {
                    id: 'doc-1',
                    text: 'Dokument "a.pdf" pripada odabranom predmetu St-2/2013.',
                    confidence: 'medium',
                    evidence: [{ sourceId: 'doc-1', text: 'a.pdf', metadata: { sourceType: 'document-link' } }],
                },
            ],
            openQuestions: [],
            conflicts: [],
            meta: {},
        };

        const result = await verifyReport(report, linkOnlyEvidence);

        expect(mockInvoke).not.toHaveBeenCalled();
        expect(result).toBe(report);
    });

    test('legacy claims without sourceType remain verifiable', async () => {
        mockInvoke.mockResolvedValue({
            content: JSON.stringify([
                { index: 1, status: 'supported', reason: 'ok', confidence: 'high' },
            ]),
        });

        const legacyReport = {
            schemaVersion: SCHEMA_VERSION,
            findings: [{ text: 'Legacy finding', confidence: 'medium', citations: [] }],
            claims: [],
            openQuestions: [],
            conflicts: [],
            meta: {},
        };

        const result = await verifyReport(legacyReport, {
            timeline: [],
            claims: [{ id: 'c1', text: 'Legacy substantive claim', confidence: 'medium', evidence: [] }],
            meta: {},
        });

        expect(mockInvoke).toHaveBeenCalledTimes(1);
        expect(result.findings[0].confidence).toBe('high');
    });
    test('normalizes Croatian prose dates during deterministic verification', () => {
        const result = tryDeterministicVerify(
            { text: 'Kerum predaja izvještaja sudski postupak 2. prosinca 2020.', citations: [] },
            {
                factLedger: [{
                    date: '2020-12-02',
                    description: 'predaja izvještaja sudski postupak',
                    grounded: true,
                    parties: { recipientName: 'Kerum' },
                }],
                flows: { entries: [] },
            },
        );
        expect(result?.verificationStatus).toBe('verified_deterministic');
    });

    test('makes creditor, procedural outcome, and conflict pipe tables available to the verifier', () => {
        const pool = buildEvidencePool({
            timeline: [],
            claims: [],
            creditorDigest: { topCreditors: [{ creditor: 'Vjerovnik', totalEur: 123, claimCount: 2 }] },
            proceduralOutcomes: { milestoneEvents: [{ date: '2020-12-02', eventType: 'odluka', description: 'Rješenje' }] },
            reconciliation: { conflicts: [{ kind: 'arithmetic', finding: 'Ukupno', reason: 'Razlika' }] },
        });
        expect(pool.pipeTableLines.join('\\n')).toEqual(expect.stringContaining('Vjerovnik'));
        expect(pool.pipeTableLines.join('\\n')).toEqual(expect.stringContaining('Rješenje'));
        expect(pool.pipeTableLines.join('\\n')).toEqual(expect.stringContaining('Razlika'));
    });

    test('hydrates cited run chunks via sqliteStore.getRunChunk during deterministic verification', async () => {
        const mockGetRunChunk = jest.fn(({ chunkId }) => (
            chunkId === 'chunk-cloyster-1'
                ? {
                    chunkId: 'chunk-cloyster-1',
                    docId: 'doc-cloyster-1',
                    text: 'Rješenjem Trgovačkog suda u Splitu utvrđena je tražbina vjerovnika Alfa d.o.o. u iznosu od 12.500,00 EUR dana 15.02.2024.',
                }
                : null
        ));
        const report = {
            schemaVersion: SCHEMA_VERSION,
            claims: [],
            findings: [{
                id: 'f-chunk-hydrated',
                text: 'Tražbina vjerovnika Alfa d.o.o. utvrđena je u iznosu od 12.500,00 EUR dana 15.02.2024.',
                confidence: 'high',
                citations: [{ docId: 'doc-cloyster-1', chunkId: 'chunk-cloyster-1', text: '12.500,00 EUR' }],
            }],
            openQuestions: [],
            conflicts: [],
            meta: {},
        };

        const result = await verifyReport(report, {
            timeline: [],
            claims: [],
            factLedger: [],
            flows: { entries: [] },
            meta: {},
        }, {
            runId: 'run-chunk-test',
            sqliteStore: { getRunChunk: mockGetRunChunk },
        });

        expect(mockGetRunChunk).toHaveBeenCalledWith({ runId: 'run-chunk-test', chunkId: 'chunk-cloyster-1' });
        expect(mockInvoke).not.toHaveBeenCalled();
        expect(result.findings[0]).toMatchObject({
            verificationStatus: 'verified_deterministic',
        });
    });

    test('flags narrative claim totals exceeding 2.5x creditorDigest + factLedger bounds in meta.verification.narrativeWarnings and openQuestions', async () => {
        const report = {
            schemaVersion: SCHEMA_VERSION,
            narrative: 'Ukupne prijavljene tražbine u predmetu iznose 2,8 milijardi EUR, dok je najveći vjerovnik potraživao 100 milijuna EUR.',
            claims: [],
            findings: [{
                id: 'f-det',
                text: 'Vjerovnik B2 KAPITAL d.o.o. (OIB 49803335555) ima tražbinu od 134.000.000,00 EUR.',
                confidence: 'medium',
                citations: [{ docId: 'doc-1', text: '134.000.000,00 EUR' }],
            }],
            openQuestions: [],
            conflicts: [],
            meta: {},
        };
        const evidence = {
            timeline: [],
            claims: [],
            creditorDigest: {
                byIsplatniRed: [{ isplatniRed: 'I. viši isplatni red', count: 10, totalEur: 134000000, paidEur: 0 }],
                topCreditors: [{ creditor: 'B2 KAPITAL d.o.o.', totalEur: 134000000, claimCount: 1 }],
            },
            factLedger: [{
                id: 'fact-1',
                kind: 'amount',
                docId: 'doc-1',
                value: 134000000,
                valueEur: 134000000,
                currency: 'EUR',
                grounded: true,
                parties: { recipientName: 'B2 KAPITAL d.o.o.', recipientOib: '49803335555' },
            }],
            meta: {},
        };

        const result = await verifyReport(report, evidence);
        expect(mockInvoke).not.toHaveBeenCalled();
        expect(result.meta.verification.narrativeWarnings).toHaveLength(1);
        expect(result.meta.verification.narrativeWarnings[0]).toMatchObject({
            kind: 'narrative_amount_outlier',
            rawMatch: '2,8 milijardi EUR',
            narrativeEur: 2800000000,
            referenceMaxEur: 134000000,
        });
        expect(result.openQuestions.some((q) => q.includes('2,8 milijardi EUR') && q.includes('Upozorenje'))).toBe(true);

        const cleanCheck = checkNarrativeNumericSanity(
            { narrative: 'Ukupne tražbine iznose oko 134 milijuna EUR.' },
            evidence,
        );
        expect(cleanCheck.warnings).toEqual([]);
    });
});

describe('Wave C #17: digest-total cross-check downgrades unsupported LLM-supported findings', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('digest-only total without full arithmetic support is downgraded to unverified/needs_review even when LLM says supported', async () => {
        const { checkDigestClaimSupport } = require('../../court-analysis/reasoning/synthesis/verifier');
        mockInvoke.mockResolvedValue({
            content: JSON.stringify({
                verdicts: [{ index: 1, status: 'supported', reason: 'Vidljivo u TOP CREDITORS DIGEST tablici.', confidence: 'high' }],
            }),
        });
        const report = {
            schemaVersion: SCHEMA_VERSION,
            findings: [{
                id: 'finding-3',
                text: 'ADRIS GRUPA d.d. (OIB 82023167977) ima ukupnu priznatu tražbinu od 112.228.627,42 EUR.',
                confidence: 'medium',
                citations: [{ chunkId: 'a600f9be', docId: 'doc-c3', text: '27.682.562,91 EUR' }],
            }],
            openQuestions: [],
            conflicts: [],
            meta: {},
        };
        const evidence = {
            timeline: [],
            claims: [],
            factLedger: [{
                id: 'fact-adris-1',
                kind: 'amount',
                value: 27682562.91,
                valueEur: 27682562.91,
                currency: 'EUR',
                grounded: true,
                amountRole: 'line_item',
                direction: 'potraživanje',
                canonicalPartyId: 'oib:82023167977',
                parties: { recipientName: 'ADRIS GRUPA d.d.', recipientOib: '82023167977', recipientCanonicalPartyId: 'oib:82023167977' },
            }],
            creditorDigest: {
                topCreditors: [{
                    creditor: 'ADRIS GRUPA d.d.',
                    oib: '82023167977',
                    canonicalPartyId: 'oib:82023167977',
                    totalEur: 112228627.42,
                    claimCount: 3,
                }],
            },
            meta: {},
        };
        expect(checkDigestClaimSupport(report.findings[0], evidence)?.supported).toBe(false);
        const result = await verifyReport(report, evidence);
        expect(mockInvoke).toHaveBeenCalled();
        expect(result.findings[0].verificationStatus).toBe('unverified');
        expect(result.findings[0].verificationNote).toContain('needs_review');
    });

    test('digest total with full grounded support can still verify normally', async () => {
        mockInvoke.mockResolvedValue({
            content: JSON.stringify({
                verdicts: [{ index: 1, status: 'supported', reason: 'Potvrđeno.', confidence: 'high' }],
            }),
        });
        const rows = [60000000, 52228627.42].map((v, i) => ({
            id: `fact-full-${i}`,
            kind: 'amount',
            value: v,
            valueEur: v,
            currency: 'EUR',
            grounded: true,
            amountRole: 'line_item',
            canonicalPartyId: 'oib:82023167977',
            parties: { recipientOib: '82023167977', recipientCanonicalPartyId: 'oib:82023167977' },
        }));
        const report = {
            schemaVersion: SCHEMA_VERSION,
            findings: [{ id: 'f-ok', text: 'ADRIS GRUPA d.d. ima tražbinu od 112.228.627,42 EUR.', confidence: 'medium', citations: [] }],
            openQuestions: [],
            conflicts: [],
            meta: {},
        };
        const evidence = {
            timeline: [], claims: [], factLedger: rows,
            creditorDigest: { topCreditors: [{ creditor: 'ADRIS GRUPA d.d.', oib: '82023167977', canonicalPartyId: 'oib:82023167977', totalEur: 112228627.42 }] },
            meta: {},
        };
        const result = await verifyReport(report, evidence);
        expect(result.findings[0].verificationStatus).toBe('verified_llm');
    });
});
