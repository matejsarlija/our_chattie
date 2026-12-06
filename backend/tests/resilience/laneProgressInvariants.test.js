const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('fast-check');
const { createSqliteStore } = require('../../services/sqliteStore');
const { createRunBus, MAX_SSE_FRAME_BYTES, LANES, STAGE_TO_LANE } = require('../../http/runBus');

const STAGE_POOL = ['downloading', 'preflight', 'ocr', 'extracting', 'reasoning', 'verifying'];
const UNITS_BY_LANE = {
  download: 'datoteka',
  preflight: 'datoteka',
  ocr: 'stranica',
  extract: 'dokument',
};

describe('lane progress invariants and multi-stage replay', () => {
  let dataDir;
  let store;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-inv-'));
    store = createSqliteStore({ dataDir });
  });

  afterEach(() => {
    store?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('property: runBus never wipes numeric lane progress on narrative updates or regresses done within same total/unit', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            // Numeric counter event
            fc.record({
              kind: fc.constant('counter'),
              stage: fc.constantFrom(...STAGE_POOL),
              done: fc.integer({ min: 0, max: 200 }),
              failed: fc.integer({ min: 0, max: 20 }),
              total: fc.oneof(fc.constant(null), fc.integer({ min: 1, max: 200 })),
            }),
            // Narrative-only event without numeric counters
            fc.record({
              kind: fc.constant('narrative'),
              stage: fc.constantFrom(...STAGE_POOL),
              message: fc.string({ minLength: 1, maxLength: 60 }),
            }),
          ),
          { minLength: 3, maxLength: 25 },
        ),
        async (events) => {
          const run = await store.createAnalysisRun({ status: 'queued' });
          const bus = createRunBus({ analysisStore: store });
          const frames = [];
          const unsub = bus.subscribe(run.id, (msg) => frames.push(msg));

          let prevLanes = Object.fromEntries(LANES.map((l) => [l, null]));

          for (const ev of events) {
            const lane = STAGE_TO_LANE[ev.stage];
            const unit = UNITS_BY_LANE[lane] || 'stavka';
            const metadata = ev.kind === 'counter'
              ? {
                kind: 'stage-counter',
                stage: ev.stage,
                done: ev.done,
                failed: ev.failed,
                total: ev.total,
                unit,
                ...(lane === 'ocr' && ev.total !== null
                  ? { docsDone: Math.min(ev.done, 10), docsTotal: 10, pagesDone: ev.done, pagesTotal: ev.total }
                  : {}),
              }
              : {};

            await bus.publish({
              runId: run.id,
              eventType: ev.stage,
              message: ev.message || `Stage ${ev.stage}`,
              metadata,
            });

            const lastFrame = frames[frames.length - 1];
            expect(Buffer.byteLength(lastFrame.frame)).toBeLessThan(MAX_SSE_FRAME_BYTES);
            const nextLanes = lastFrame.payload.lanes;

            for (const key of LANES) {
              const prev = prevLanes[key];
              const next = nextLanes[key];
              // An established numeric lane must never be wiped back to null.
              if (prev !== null) {
                expect(next).not.toBeNull();
              }
              if (prev && next && prev.unit === next.unit) {
                // Known numeric total must not be overwritten by null within the same unit.
                if (prev.total !== null) {
                  expect(next.total).not.toBeNull();
                }
                // Within the same (total, unit), done must be monotonically non-decreasing.
                if (prev.total !== null && next.total === prev.total && prev.done !== null && next.done !== null) {
                  expect(next.done).toBeGreaterThanOrEqual(prev.done);
                }
              }
            }
            prevLanes = nextLanes;
          }

          unsub();
        },
      ),
      { numRuns: 20 },
    );
  });

  test('multi-stage replay preserves download, preflight, ocr docs/pages, extracting, and case metadata', async () => {
    const run = await store.createAnalysisRun({ status: 'queued' });
    const bus = createRunBus({ analysisStore: store });
    const frames = [];
    const unsub = bus.subscribe(run.id, (msg) => frames.push(msg));

    await bus.publish({
      runId: run.id,
      eventType: 'downloading',
      message: 'Preuzimanje 5/5',
      metadata: {
        kind: 'stage-counter',
        done: 5,
        failed: 0,
        total: 5,
        unit: 'datoteka',
        caseNumber: 'St-2/2013',
        entryTitle: 'Rješenje o zaključenju',
        currentFile: 'Podnesak.pdf',
      },
    });
    // Narrative message on downloading must not clobber 5/5
    await bus.publish({
      runId: run.id,
      eventType: 'downloading',
      message: 'Preuzeto 5/5 datoteka za predmet St-2/2013.',
      metadata: {},
    });
    // Archive extraction maps to preflight
    await bus.publish({
      runId: run.id,
      eventType: 'preflight',
      message: 'Priprema dokumenata',
      metadata: { kind: 'stage-counter', done: 10, failed: 0, total: 10, unit: 'datoteka' },
    });
    // OCR carries batch docsDone/docsTotal alongside pagesDone/pagesTotal
    await bus.publish({
      runId: run.id,
      eventType: 'ocr',
      message: 'OCR 2/4',
      metadata: {
        kind: 'stage-counter',
        done: 14,
        failed: 0,
        total: 28,
        unit: 'stranica',
        docsDone: 2,
        docsTotal: 4,
        pagesDone: 14,
        pagesTotal: 28,
      },
    });
    // Stage A extraction counter
    await bus.publish({
      runId: run.id,
      eventType: 'extracting',
      message: 'Ekstrakcija 3/10',
      metadata: { kind: 'stage-counter', done: 3, failed: 0, total: 10, unit: 'dokument' },
    });

    const firstMeta = frames[0].payload.event.metadata;
    expect(firstMeta.caseNumber).toBe('St-2/2013');
    expect(firstMeta.entryTitle).toBe('Rješenje o zaključenju');
    expect(firstMeta.currentFile).toBe('Podnesak.pdf');

    const latestLanes = frames[frames.length - 1].payload.lanes;
    expect(latestLanes.download).toEqual({ done: 5, failed: 0, total: 5, unit: 'datoteka' });
    expect(latestLanes.preflight).toEqual({ done: 10, failed: 0, total: 10, unit: 'datoteka' });
    expect(latestLanes.ocr).toEqual({
      done: 14,
      failed: 0,
      total: 28,
      unit: 'stranica',
      docsDone: 2,
      docsTotal: 4,
      pagesDone: 14,
      pagesTotal: 28,
    });
    expect(latestLanes.extract).toEqual({ done: 3, failed: 0, total: 10, unit: 'dokument' });

    await bus.publishTerminal(run.id, 'done');
    unsub();
  });
});
