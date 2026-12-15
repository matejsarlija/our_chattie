const { buildTimeline, buildCaseTimeline } = require('../../court-analysis/reasoning/synthesis/timelineBuilder');

describe('TimelineBuilder', () => {
    test('sorts events by date ascending', () => {
        const events = [
            { description: 'Event 2', date: '2023-05-10', evidence: [] },
            { description: 'Event 1', date: '2023-01-01', evidence: [] },
            { description: 'Event 3', date: '2023-12-25', evidence: [] }
        ];
        const timeline = buildTimeline(events);
        expect(timeline[0].description).toBe('Event 1');
        expect(timeline[1].description).toBe('Event 2');
        expect(timeline[2].description).toBe('Event 3');
    });

    test('handles Croatian date formats (dd.mm.yyyy)', () => {
        const events = [
            { description: 'Late', date: '10.5.2023.', evidence: [] },
            { description: 'Early', date: '01.01.2023.', evidence: [] }
        ];
        const timeline = buildTimeline(events);
        expect(timeline[0].description).toBe('Early');
        expect(timeline[1].description).toBe('Late');
    });

    test('places undated events at the end', () => {
        const events = [
            { description: 'Dated', date: '2023-01-01', evidence: [] },
            { description: 'Undated', date: null, evidence: [] }
        ];
        const timeline = buildTimeline(events);
        expect(timeline[0].description).toBe('Dated');
        expect(timeline[1].description).toBe('Undated');
    });

    test('preserves evidence', () => {
        const events = [
            { 
                description: 'Event', 
                date: '2023-01-01', 
                evidence: [{ sourceId: '1', text: 'quote' }] 
            }
        ];
        const timeline = buildTimeline(events);
        expect(timeline[0].evidence).toHaveLength(1);
        expect(timeline[0].evidence[0].sourceId).toBe('1');
    });

    test('returns empty array for empty input', () => {
        expect(buildTimeline([])).toEqual([]);
    });
});

describe('buildCaseTimeline', () => {
    test('prefers active grounded dated procedural_outcome facts, deduplicates and sorts chronologically', () => {
        const pkg = {
            factLedger: [
                {
                    kind: 'procedural_outcome',
                    date: '2023-05-10',
                    description: 'Druga odluka',
                    docId: 'doc-2',
                    sourceChunkId: 'chunk-2',
                    quote: 'Druga odluka citat',
                    grounded: true,
                    fileName: 'Odluka-2.pdf',
                },
                {
                    kind: 'procedural_outcome',
                    date: '2023-01-01',
                    description: 'Prva odluka',
                    docId: 'doc-1',
                    grounded: true,
                },
                {
                    kind: 'procedural_outcome',
                    date: '01.01.2023.',
                    description: 'prva ODLUKA',
                    docId: 'doc-duplicate',
                    grounded: true,
                },
                {
                    kind: 'procedural_outcome',
                    date: '2023-02-01',
                    description: 'Neaktivna odluka',
                    docId: 'doc-inactive',
                    grounded: true,
                    isActive: false,
                },
                {
                    kind: 'procedural_outcome',
                    date: '2023-03-01',
                    description: 'Nepotvrđena odluka',
                    docId: 'doc-ungrounded',
                    grounded: false,
                },
                { kind: 'amount', date: '2022-01-01', description: 'Nije postupovni ishod', grounded: true },
                { kind: 'procedural_outcome', date: 'nije-datum', description: 'Bez valjanog datuma', grounded: true },
            ],
        };

        const timeline = buildCaseTimeline(pkg);
        expect(timeline.map((event) => event.description)).toEqual(['Prva odluka', 'Druga odluka']);
        expect(timeline[0]).toEqual({
            date: '2023-01-01',
            description: 'Prva odluka',
            citations: [{ source: 'doc-1', text: 'Prva odluka', docId: 'doc-1' }],
        });
        expect(timeline[1]).toEqual({
            date: '2023-05-10',
            description: 'Druga odluka',
            citations: [{
                source: 'doc-2',
                text: 'Druga odluka citat',
                docId: 'doc-2',
                chunkId: 'chunk-2',
                fileName: 'Odluka-2.pdf',
            }],
        });
    });

    test('keeps ungrounded facts when no grounded ones exist', () => {
        const timeline = buildCaseTimeline({
            factLedger: [
                {
                    kind: 'procedural_outcome',
                    date: '2024-02-02',
                    description: 'Nepotvrđeni ishod',
                    grounded: false,
                    sourceChunkId: 'chunk-u',
                },
            ],
        });
        expect(timeline).toHaveLength(1);
        expect(timeline[0].citations[0]).toEqual({
            source: 'chunk-u',
            text: 'Nepotvrđeni ishod',
            chunkId: 'chunk-u',
        });
    });

    test('falls back to entries, cleans repeated Prilog od title spam, and formats citations', () => {
        const timeline = buildCaseTimeline({
            clusterId: 'ST-2/2013',
            factLedger: [
                { kind: 'procedural_outcome', date: '', description: 'Bez datuma' },
            ],
            entries: [
                {
                    date: '2024-12-05',
                    title: 'Podnesak od 05.12.2024.; Prilog od: 05.12.2024.; Prilog od: 05.12.2024.',
                    detailLink: 'https://e-oglasna.pravosudje.hr/objave/1',
                },
                {
                    date: '2024-12-06',
                    title: 'Rješenje; Prilog od: 06.12.2024.',
                },
                {
                    date: '2024-12-07',
                    title: 'Prilog od: 07.12.2024.',
                },
            ],
        });

        expect(timeline.map((event) => event.description)).toEqual([
            'Podnesak od 05.12.2024. (+2 priloga)',
            'Rješenje (+1 prilog)',
            'Prilog od: 07.12.2024.',
        ]);
        expect(timeline[0].citations).toEqual([{
            source: 'https://e-oglasna.pravosudje.hr/objave/1',
            text: 'Podnesak od 05.12.2024. (+2 priloga)',
        }]);
        expect(timeline[1].citations).toEqual([{
            source: 'ST-2/2013:entry-2',
            text: 'Rješenje (+1 prilog)',
        }]);
    });

    test('spans the full entries range instead of slicing the oldest years away', () => {
        const entries = Array.from({ length: 240 }, (_, index) => {
            const year = 2013 + Math.floor(index / 20);
            const month = (index % 12) + 1;
            const day = (index % 20) + 1;
            return {
                date: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
                title: `Događaj ${index + 1}`,
            };
        });

        const timeline = buildCaseTimeline({ clusterId: 'ST-2/2013', entries }, { maxEntries: 12 });
        expect(timeline).toHaveLength(12);
        expect(timeline[0].description).toBe('Događaj 1');
        expect(timeline[timeline.length - 1].description).toBe('Događaj 240');
        expect(Number(timeline[6].description.split(' ')[1])).toBeGreaterThan(60);
        expect(timeline.some((event) => event.date.startsWith('2024-'))).toBe(true);
        expect(timeline.some((event) => event.date.startsWith('2013-'))).toBe(true);
    });
});
