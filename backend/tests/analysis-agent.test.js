const fs = require('fs');
const path = require('path');

jest.mock('../llm/openrouterClient.js', () => ({
  createOpenRouterClient: () => ({ invoke: mockGeminiInvoke }),
}));

jest.mock('../llm/retry', () => ({
  withGeminiRetry: (fn) => fn(),
  withGeminiTimeout: (fn) => fn(),
}));

jest.mock('../llm/usage', () => ({
  trackUsageInvoke: (_client, prompt, _opts) => mockGeminiInvoke(Array.isArray(prompt) && prompt.length === 1 && typeof prompt[0]?.content === 'string' ? prompt[0].content : prompt),
}));

const mockGeminiInvoke = jest.fn();
const { analyzeClusterDocuments } = require('../court-analysis/extraction/documentAnalyzer');
const { mergeAnalysisChunkResults } = require('../court-analysis/extraction/chunkMerge');
test('mergeAnalysisChunkResults keeps the first concrete top-level decision outcome', () => {
    const makeResult = (id, decisionOutcome) => ({
        segment: { id, startIndex: 0, endIndex: 10, pageNumbers: [1] },
        value: { decisionOutcome },
        gaps: [],
    });
    expect(mergeAnalysisChunkResults([
        makeResult('segment-1', 'unknown'),
        makeResult('segment-2', 'rejected'),
        makeResult('segment-3', 'upheld'),
    ], 'source').decisionOutcome).toBe('rejected');
    expect(mergeAnalysisChunkResults([makeResult('segment-1', 'unknown')], 'source').decisionOutcome).toBe('unknown');
    expect(mergeAnalysisChunkResults([makeResult('segment-1', null)], 'source').decisionOutcome).toBeNull();
});


describe('AnalyzeDocumentsTool', () => {
    const testDocxPath = path.resolve(__dirname, 'test-analysis.docx');
    const testTxtPath = path.resolve(__dirname, 'test-analysis.txt');
    const testText = 'Case number: 12345\nParties: Alice vs Bob\nDate: 2025-07-05\nSummary: This is a test case.';

    beforeAll(() => {
        const { Document, Packer, Paragraph, TextRun } = require('docx');
        const docx = new Document({
            sections: [{
                properties: {},
                children: [
                    new Paragraph({
                        children: [
                            new TextRun(testText)
                        ]
                    })
                ]
            }]
        });
        return Promise.all([
            Packer.toBuffer(docx).then(buffer => fs.writeFileSync(testDocxPath, buffer)),
            fs.promises.writeFile(testTxtPath, testText)
        ]);
    });

    afterAll(() => {
        if (fs.existsSync(testDocxPath)) fs.unlinkSync(testDocxPath);
        if (fs.existsSync(testTxtPath)) fs.unlinkSync(testTxtPath);
    });

    beforeEach(() => {
        mockGeminiInvoke.mockReset();
        mockGeminiInvoke.mockResolvedValue({
            content: JSON.stringify({
                caseNumber: '12345',
                decisionDate: '2025-07-05',
                summary: 'Test summary.',
                amounts: [],
            }),
        });
    });

    it('extracts text from a DOCX file and calls Gemini', async () => {
        const result = await analyzeClusterDocuments({
            files: [{ filePath: testDocxPath, url: 'mock', text: 'Test DOCX' }],
            caseInfo: { participants: [] },
        });
        expect(result.individualAnalyses[0].aiResult).toBeDefined();
        expect(result.individualAnalyses[0].aiResult.summary).toBe('Test summary.');
        expect(mockGeminiInvoke).toHaveBeenCalledTimes(1);
    });

    it('extracts text from a TXT file and calls Gemini', async () => {
        const result = await analyzeClusterDocuments({
            files: [{ filePath: testTxtPath, url: 'mock', text: 'Test TXT' }],
            caseInfo: { participants: [] },
        });
        expect(result.individualAnalyses[0].aiResult).toBeDefined();
        expect(result.individualAnalyses[0].aiResult.summary).toBe('Test summary.');
        expect(mockGeminiInvoke).toHaveBeenCalledTimes(1);
    });

    it('returns error for missing file', async () => {
        const result = await analyzeClusterDocuments({
            files: [{ filePath: 'nonexistent.pdf', url: 'mock', text: 'Missing PDF' }],
            caseInfo: { participants: [] },
        });
        expect(result.individualAnalyses[0].aiResult).toBeNull();
        expect(result.individualAnalyses[0].error).toMatch(/Could not extract text|no such file|not found|ENOENT/i);
    });

    it('returns error for unsupported file type', async () => {
        const result = await analyzeClusterDocuments({
            files: [{ filePath: '/tmp/test.xyz', url: 'mock', text: 'Bad type' }],
            caseInfo: { participants: [] },
        });
        expect(result.individualAnalyses[0].aiResult).toBeNull();
        expect(result.individualAnalyses[0].error).toMatch(/Could not extract text|not found|ENOENT/i);
    });

    it('emits structured per-file events with live counts', async () => {
        const fileA = path.resolve(__dirname, 'live-a.txt');
        const fileB = path.resolve(__dirname, 'live-b.txt');
        fs.writeFileSync(fileA, 'Case A text');
        fs.writeFileSync(fileB, 'Case B text');
        try {
            const events = [];
            const result = await analyzeClusterDocuments({
                files: [
                    { filePath: fileA, url: 'mock', text: 'A.txt' },
                    { filePath: fileB, url: 'mock', text: 'B.txt' },
                ],
                caseInfo: { participants: [] },
                progressCallback: (event) => events.push(event),
            });

            expect(result.individualAnalyses).toHaveLength(2);

            const fileEvents = events.filter((event) => event.kind === 'file');
            expect(fileEvents).toHaveLength(2);
            expect(fileEvents.every((event) => event.step === 'analyzing')).toBe(true);
            expect(fileEvents[0].metadata.status).toBe('ok');
            expect(fileEvents[0].metadata.fileName).toBe('A.txt');
            expect(fileEvents[0].metadata.total).toBe(2);
            expect(fileEvents[0].metadata.done).toBe(1);
            expect(Number.isFinite(fileEvents[0].metadata.durationMs)).toBe(true);
            expect(fileEvents[1].metadata.done).toBe(2);
            expect(fileEvents[1].message).toContain('2/2');
        } finally {
            fs.unlinkSync(fileA);
            fs.unlinkSync(fileB);
        }
    });

    it('emits reasoning stage-counter events beside file events', async () => {
        const fileA = path.resolve(__dirname, 'live-c.txt');
        const fileB = path.resolve(__dirname, 'live-d.txt');
        fs.writeFileSync(fileA, 'Case C text');
        fs.writeFileSync(fileB, 'Case D text');
        try {
            const events = [];
            await analyzeClusterDocuments({
                files: [
                    { filePath: fileA, url: 'mock', text: 'C.txt' },
                    { filePath: fileB, url: 'mock', text: 'D.txt' },
                ],
                caseInfo: { participants: [] },
                progressCallback: (event) => events.push(event),
            });

            const reasoningCounters = events.filter((event) => event?.metadata?.kind === 'stage-counter' && event?.metadata?.stage === 'reasoning');
            expect(reasoningCounters.length).toBeGreaterThanOrEqual(2);
            expect(reasoningCounters[0].metadata).toEqual(expect.objectContaining({
                stage: 'reasoning',
                unit: 'dokument',
                total: 2,
            }));
            const last = reasoningCounters[reasoningCounters.length - 1];
            expect(last.metadata.done).toBe(2);
        } finally {
            fs.unlinkSync(fileA);
            fs.unlinkSync(fileB);
        }
    });

    it('emits a failed file event carrying the extraction error reason', async () => {
        const events = [];
        await analyzeClusterDocuments({
            files: [{ filePath: 'nonexistent.pdf', url: 'mock', text: 'missing.pdf' }],
            caseInfo: { participants: [] },
            progressCallback: (event) => events.push(event),
        });

        const failedEvents = events.filter((event) => event.kind === 'file');
        expect(failedEvents).toHaveLength(1);
        expect(failedEvents[0].metadata.status).toBe('failed');
        expect(failedEvents[0].metadata.error).toContain('Could not extract text from file');
    });

    it('emits heartbeats with live counts while the batch is in flight', async () => {
        jest.useFakeTimers();
        try {
            // Hold only the FIRST invoke pending; later invokes resolve
            // immediately so the serial batch finishes deterministically once
            // the gate is released.
            const gateResolvers = [];
            let gateOpen = false;
            mockGeminiInvoke.mockImplementation(() => {
                if (gateOpen) {
                    return Promise.resolve({
                        content: JSON.stringify({ caseNumber: '1', decisionDate: 'd', summary: 's', amounts: [] }),
                    });
                }
                return new Promise((resolve) => gateResolvers.push(resolve));
            });

            const fileA = path.resolve(__dirname, 'hb-a.txt');
            const fileB = path.resolve(__dirname, 'hb-b.txt');
            fs.writeFileSync(fileA, 'Heartbeat A');
            fs.writeFileSync(fileB, 'Heartbeat B');

            const events = [];
            const promise = analyzeClusterDocuments({
                files: [
                    { filePath: fileA, url: 'mock', text: 'hb-a.txt' },
                    { filePath: fileB, url: 'mock', text: 'hb-b.txt' },
                ],
                caseInfo: { participants: [] },
                progressCallback: (event) => events.push(event),
            });

            // Let the first worker reach its pending Gemini invoke.
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();

            jest.advanceTimersByTime(45000);
            jest.advanceTimersByTime(45000);

            const heartbeats = events.filter((event) => event.kind === 'heartbeat');
            expect(heartbeats.length).toBeGreaterThanOrEqual(2);
            expect(heartbeats[0].metadata.total).toBe(2);
            expect(heartbeats[0].metadata.currentFile).toBeTruthy();

            // Release the gate; the remaining files resolve immediately.
            gateOpen = true;
            gateResolvers.forEach((resolve) => resolve({
                content: JSON.stringify({ caseNumber: '1', decisionDate: 'd', summary: 's', amounts: [] }),
            }));
            const result = await promise;

            expect(result.individualAnalyses).toHaveLength(2);
            expect(events.filter((event) => event.kind === 'file')).toHaveLength(2);
            fs.unlinkSync(fileA);
            fs.unlinkSync(fileB);
        } finally {
            jest.useRealTimers();
        }
    });

    it('asks the model for J identity/direction fields in the extraction prompt', async () => {
        await analyzeClusterDocuments({
            files: [{ filePath: testTxtPath, url: 'mock', text: 'Test TXT' }],
            caseInfo: { participants: [] },
        });
        const prompt = String(mockGeminiInvoke.mock.calls[0][0] || '');
        for (const field of ['documentParties', 'oib', 'role', 'quote', 'direction', 'payerOib', 'recipientOib', 'isplatniRed', 'claimRegistryNumber', 'filingReference', 'citedFilingReferences', 'decisionOutcome', 'amountRole']) {
            expect(prompt).toContain(field);
        }
        expect(prompt).toContain('Every individual data row/transaction');
        expect(prompt).toContain('never mixing payout into amountEur');
        expect(prompt).toContain('decisionOutcome MUST be "rejected" (the disposition of the appeal), not "upheld"');
    });
    it('accepts source party OIBs without requiring an amount or summary', async () => {
        mockGeminiInvoke.mockResolvedValue({
            content: JSON.stringify({
                documentParties: [{
                    name: 'ADRIA RIJEKA d.o.o.',
                    oib: '08697489827',
                    role: 'dužnik',
                    quote: 'ADRIA RIJEKA d.o.o., OIB: 08697489827',
                }],
            }),
        });
        const result = await analyzeClusterDocuments({
            files: [{ filePath: testTxtPath, text: 'Test TXT' }],
            caseInfo: { participants: [] },
        });

        expect(mockGeminiInvoke).toHaveBeenCalledTimes(1);
        expect(result.individualAnalyses[0].aiResult.documentParties).toEqual([
            expect.objectContaining({ oib: '08697489827', name: 'ADRIA RIJEKA d.o.o.' }),
        ]);
        expect(result.individualAnalyses[0].aiResult.amounts).toEqual([]);
        expect(result.individualAnalyses[0].aiResult.parties).toEqual([]);
    });

    it('carries J-05 citedFilingReferences through, defaulting to []', async () => {
        mockGeminiInvoke.mockResolvedValue({
            content: JSON.stringify({
                caseNumber: 'St-2/2013',
                decisionDate: '2026-05-19',
                summary: 'Žalba.',
                documentParties: [{ name: 'ADRIA', oib: '08697489827', role: 'dužnik', quote: 'OIB: 08697489827' }],
                amounts: [],
                propertyFlow: [],
                citedFilingReferences: ['St-2/2013-1214', ''],
            }),
        });
        const result = await analyzeClusterDocuments({
            files: [{ filePath: testTxtPath, url: 'mock', text: 'Test TXT' }],
            caseInfo: { participants: [] },
        });
        expect(result.individualAnalyses[0].aiResult.citedFilingReferences).toEqual(['St-2/2013-1214']);
        expect(result.individualAnalyses[0].aiResult.documentParties).toEqual([
            expect.objectContaining({
                name: 'ADRIA',
                oib: '08697489827',
                role: 'dužnik',
                quote: 'OIB: 08697489827',
                grounded: false,
            }),
        ]);

        mockGeminiInvoke.mockResolvedValue({
            content: JSON.stringify({ caseNumber: '1', decisionDate: 'd', summary: 's', amounts: [] }),
        });
        const result2 = await analyzeClusterDocuments({
            files: [{ filePath: testTxtPath, url: 'mock', text: 'Test TXT' }],
            caseInfo: { participants: [] },
        });
        expect(result2.individualAnalyses[0].aiResult.citedFilingReferences).toEqual([]);
    });
});
