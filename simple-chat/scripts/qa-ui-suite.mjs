import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(appRoot, '..');
const buildDir = path.join(appRoot, 'build');
const outDir = path.join(repoRoot, 'temp/qa-ui-screenshots');
const puppeteer = require(path.join(repoRoot, 'backend/node_modules/puppeteer'));

if (!fs.existsSync(path.join(buildDir, 'index.html'))) {
  console.error('simple-chat/build/index.html not found. Run `npm run build` first.');
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

const DONE_RESULT_JSON = {
  discoverySummary: {
    clusters: [
      { caseNumber: 'St-2/2013', selectedForReasoning: true, entryCount: 100 },
      { caseNumber: 'Pž-441/2020', selectedForReasoning: false, entryCount: 4 },
    ],
  },
  processedCases: [
    {
      caseResult: {
        title: 'Zaključak o diobi kupovnine i namirenju vjerovnika',
        caseNumber: 'St-2/2013',
        entryDisplayId: '1048291',
        detailLink: 'https://e-oglasna.pravosudje.hr/predmet/St-2-2013',
      },
      groupMetadata: { selectedForReasoning: true },
      analysis: {
        coverage: {
          analyzed: 163,
          total: 163,
          failed: 0,
          partial: 0,
          coverageRatio: 1,
          groundedClaims: 5566,
          totalClaims: 5705,
        },
      },
    },
  ],
  canonicalParties: [
    {
      canonicalPartyId: 'oib:66124057408',
      name: 'KERUM d.o.o. u stečaju',
      oib: '66124057408',
      roles: ['duznik'],
      aliases: ['KERUM d.o.o. u stečaju'],
      docCount: 142,
      factCount: 84,
    },
    {
      canonicalPartyId: 'oib:11223344556',
      name: 'B2 KAPITAL d.o.o.',
      oib: '11223344556',
      roles: ['vjerovnik', 'stjecatelj'],
      aliases: ['B2 KAPITAL d.o.o.'],
      docCount: 19,
      factCount: 41,
    },
  ],
  creditorDigest: {
    topCreditors: [
      {
        canonicalPartyId: 'oib:11223344556',
        name: 'B2 KAPITAL d.o.o.',
        isplatniRed: 'I. viši isplatni red',
        totalEur: 1245000.5,
        claimCount: 3,
        hasCession: true,
      },
    ],
  },
  clusterEvidencePackage: {
    documentLinks: [
      { id: 'link-1', text: 'Diobeni popis.pdf', url: 'https://e-oglasna.pravosudje.hr/dokument/1048291' },
    ],
    analyses: [{ id: 'doc-diobeni-1', fileName: 'Diobeni popis.pdf', sourceDocumentLinkId: 'link-1' }],
    flows: {
      entries: [
        {
          id: 'flow-1',
          kind: 'amount',
          date: '2024-03-14',
          description: 'Priznata tražbina B2 Kapital d.o.o. nakon ustupa',
          amountEur: 1245000.5,
          sourceAmount: 9380491.27,
          sourceCurrency: 'HRK',
          direction: 'potraživanje',
          amountRole: 'principal',
          eventType: 'ustup',
          canonicalPartyId: 'oib:11223344556',
          transferor: 'Hypo Alpe-Adria-Bank d.d.',
          transferee: 'B2 KAPITAL d.o.o.',
          docId: 'doc-diobeni-1',
          sourceChunkId: 'chunk-1',
          sourcePages: [4, 5],
          grounded: true,
          quote: 'B2 KAPITAL d.o.o. stupa na mjesto ranijeg vjerovnika za iznos od 1.245.000,50 EUR',
        },
      ],
    },
    reconciliation: { valueChanges: [] },
  },
  report: {
    generationMode: 'llm',
    narrative: 'Stečajni postupak nad društvom **KERUM d.o.o. u stečaju** (`St-2/2013`) obuhvaća 100 stratificiranih objava.',
    meta: {
      scope: {
        analysisStatus: 'sufficient',
        supported: ['docket_timeline', 'documented_claims'],
        blocked: [],
        corpus: {
          totalResults: 382,
          discoveredEntries: 382,
          capturedEntries: 100,
          analyzedDocuments: 163,
          dateRange: {
            oldestEntryDate: '2018-10-03T00:00:00.000Z',
            newestEntryDate: '2025-05-16T00:00:00.000Z',
            spanDays: 2417,
          },
        },
      },
      retrieval: { metrics: { matchCount: 38 } },
    },
    findings: [
      {
        id: 'find-1',
        claim: 'B2 KAPITAL d.o.o. preuzeo je tražbinu od 1.245.000,50 EUR.',
        verificationStatus: 'verified_deterministic',
        citations: [
          {
            source: 'St-2/2013-1155',
            fileName: 'Diobeni popis.pdf',
            pageNumbers: [4, 5],
            chunkId: 'chunk-1',
            docId: 'doc-diobeni-1',
            quote: 'B2 KAPITAL d.o.o. stupa na mjesto ranijeg vjerovnika za iznos od 1.245.000,50 EUR',
          },
        ],
      },
    ],
    conflicts: [],
    open_questions: [],
    timeline: [
      { date: '2024-03-14', title: 'Rješenje o djelomičnoj diobi', summary: 'Odobrena isplata I. višeg isplatnog reda.' },
    ],
  },
};

const FIXTURES = {
  runs: [
    {
      id: 'run-done',
      oib: '66124057408',
      query_type: 'oib',
      query_value: '66124057408',
      status: 'done',
      created_at: '2026-11-28T09:15:00.000Z',
      summary: {
        caseNumber: 'St-2/2013',
        queryType: 'oib',
        queryValue: '66124057408',
        participantNames: ['KERUM d.o.o. u stečaju'],
        court: 'Trgovački sud u Splitu',
        scanDepth: 'balanced',
        costUsd: 0.68,
        coverage: { analyzed: 163, total: 163, coverageRatio: 1, groundedClaims: 5566, totalClaims: 5705 },
        amounts: { singleDirection: true, eurTotal: 1245000.5 },
      },
    },
    {
      id: 'run-running',
      oib: '11223344556',
      query_type: 'case_number',
      query_value: 'St-357/2013',
      status: 'running',
      created_at: '2026-11-28T11:45:00.000Z',
      summary: { caseNumber: 'St-357/2013', coverage: { analyzed: 42, total: 100 } },
    },
  ],
  runDoneFull: {
    run: {
      id: 'run-done',
      oib: '66124057408',
      query_type: 'oib',
      query_value: '66124057408',
      status: 'done',
      created_at: '2026-11-28T09:15:00.000Z',
      result_json: JSON.stringify(DONE_RESULT_JSON),
    },
    events: [{ id: 1, seq: 1, event_type: 'completed', message: 'Analiza dovršena.', created_at: '2026-11-28T09:29:00.000Z', metadata: {} }],
  },
  runLegacyFull: {
    run: {
      id: 'run-legacy',
      oib: '99887766554',
      query_type: 'oib',
      query_value: '99887766554',
      status: 'done',
      created_at: '2025-12-21T14:35:00.000Z',
      result_json: JSON.stringify({ processedCases: [], canonicalParties: [], report: { generationMode: 'llm', narrative: 'Povijesni zapis.', findings: [] } }),
    },
    events: [],
  },
  runRunningFull: {
    run: {
      id: 'run-running',
      oib: '11223344556',
      query_type: 'case_number',
      query_value: 'St-357/2013',
      status: 'running',
      created_at: '2026-11-28T11:45:00.000Z',
      preflight: { estimatedMinUsd: 0.42, estimatedExpectedUsd: 0.71, ocrPages: 28, digitalDocs: 102, scannedDocs: 4 },
    },
    events: [
      {
        id: 1,
        seq: 1,
        event_type: 'ocr',
        message: 'OCR 2/4',
        created_at: '2026-11-28T11:46:10.000Z',
        metadata: {
          lanes: {
            download: { done: 5, failed: 0, total: 5, unit: 'datoteka' },
            preflight: { done: 10, failed: 0, total: 10, unit: 'datoteka' },
            ocr: { done: 14, failed: 0, total: 28, unit: 'stranica', docsDone: 2, docsTotal: 4, pagesDone: 14, pagesTotal: 28 },
            extract: { done: 3, failed: 0, total: 10, unit: 'dokument' },
          },
        },
      },
    ],
  },
  chunk1: {
    id: 'chunk-1',
    chunkId: 'chunk-1',
    docId: 'doc-diobeni-1',
    fileName: 'Diobeni popis.pdf',
    caseNumber: 'St-2/2013',
    pageNumbers: [4, 5],
    snippet: 'Otvara se <mark>stečaj</mark> — <mark>B2 KAPITAL d.o.o.</mark> stupa na mjesto ranijeg vjerovnika za iznos od 1.245.000,50 EUR.',
    text: 'TRGOVAČKI SUD U SPLITU\nPoslovni broj: St-2/2013-1155\nU stečaj postupku pod rednim brojem 98: B2 KAPITAL d.o.o. stupa na mjesto ranijeg vjerovnika za iznos od 1.245.000,50 EUR.',
  },
};

function startMockServer() {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath.startsWith('/api/')) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (urlPath === '/api/settings') return res.end(JSON.stringify({ settings: { defaultScanDepth: 'balanced', activeTaskRoutingOverrides: {} } }));
      if (urlPath === '/api/analysis/runs') return res.end(JSON.stringify({ runs: FIXTURES.runs, count: FIXTURES.runs.length, limit: 10, offset: 0 }));
      if (urlPath === '/api/analysis/runs/run-done/full') return res.end(JSON.stringify(FIXTURES.runDoneFull));
      if (urlPath === '/api/analysis/runs/run-legacy/full') return res.end(JSON.stringify(FIXTURES.runLegacyFull));
      if (urlPath === '/api/analysis/runs/run-running/full') return res.end(JSON.stringify(FIXTURES.runRunningFull));
      if (urlPath === '/api/analysis/runs/run-done/facts') return res.end(JSON.stringify({ facts: [], total: 0 }));
      if (urlPath === '/api/analysis/runs/run-done/chunks') return res.end(JSON.stringify({ chunks: [FIXTURES.chunk1], total: 1, limit: 20, offset: 0 }));
      if (urlPath === '/api/analysis/runs/run-done/chunks/chunk-1') return res.end(JSON.stringify(FIXTURES.chunk1));
      if (urlPath === '/api/analysis/runs/run-done/catalog/documents') {
        return res.end(JSON.stringify({
          documents: [{ docId: 'doc-diobeni-1', fileName: 'Diobeni popis.pdf', docLane: 'creditor_schedule', isActiveHead: true, filingReference: 'St-2/2013-1155', date: '2024-03-14', trackKey: 'dioba-1' }],
          total: 1,
        }));
      }
      if (urlPath === '/api/analysis/runs/run-done/revisions') {
        return res.end(JSON.stringify({ revisionDiffs: [], edges: [], currentState: [], total: 0 }));
      }
      if (urlPath === '/api/analysis/runs/run-done/parties') {
        return res.end(JSON.stringify({
          parties: [{ partyId: 'oib:11223344556', canonicalName: 'B2 KAPITAL d.o.o.', oib: '11223344556', roles: ['vjerovnik'], aliases: ['B2 KAPITAL d.o.o.'], activeClaimTotalEur: 1245000.5, factCount: 41 }],
          total: 1,
        }));
      }
      if (urlPath.endsWith('/catalog/documents')) return res.end(JSON.stringify({ documents: [], total: 0 }));
      if (urlPath.endsWith('/revisions')) return res.end(JSON.stringify({ revisionDiffs: [], edges: [], currentState: [], total: 0 }));
      if (urlPath.endsWith('/parties')) return res.end(JSON.stringify({ parties: [], total: 0 }));
      if (urlPath.endsWith('/facts')) return res.end(JSON.stringify({ facts: [], total: 0 }));
      if (urlPath.endsWith('/traces')) return res.end(JSON.stringify({ traces: [] }));
      if (urlPath === '/api/change-detection/history') return res.end(JSON.stringify({ snapshots: [], diffs: [] }));
      if (urlPath === '/api/bench/documents') return res.end(JSON.stringify({ documents: [], smokeDocIds: [] }));
      if (urlPath === '/api/bench/models') return res.end(JSON.stringify({ models: [{ modelId: 'z-ai/glm-5.3-flash' }] }));
      if (urlPath === '/api/bench/runs') return res.end(JSON.stringify({ runs: [] }));
      if (urlPath === '/api/bench/candidates') return res.end(JSON.stringify({ candidates: [] }));
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: 'Not found' }));
    }

    const reqFile = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    let fullPath = path.join(buildDir, reqFile);
    if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      fullPath = path.join(buildDir, 'index.html');
    }
    const ext = path.extname(fullPath);
    res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
    fs.createReadStream(fullPath).pipe(res);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

const LEAK_PATTERNS = [
  { label: 'literal <mark> tag', re: /<\/?mark>/i },
  { label: 'raw midnight ISO timestamp', re: /T00:00:00\.000Z/ },
  { label: 'raw provider-credits-exhausted slug', re: /provider-credits-exhausted/ },
];

async function verifyStep(page, name, screenshotName) {
  const result = await page.evaluate(() => ({
    overflowPx: document.documentElement.scrollWidth - window.innerWidth,
    text: document.body.innerText || '',
    h1Count: document.querySelectorAll('h1').length,
  }));

  const leaks = LEAK_PATTERNS.filter((p) => p.re.test(result.text)).map((p) => p.label);
  const filePath = path.join(outDir, `${screenshotName}.png`);
  await page.screenshot({ path: filePath, fullPage: false });

  return {
    name,
    overflowPx: result.overflowPx,
    h1Count: result.h1Count,
    leaks,
    filePath,
  };
}

async function run() {
  const { server, baseUrl } = await startMockServer();
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const consoleErrors = [];
  const pageErrors = [];
  const stepResults = [];

  try {
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (req.url().startsWith(baseUrl) || req.url().startsWith('data:')) {
        req.continue();
      } else {
        const isJs = req.url().includes('.js');
        req.respond({
          status: 200,
          headers: { 'Access-Control-Allow-Origin': '*' },
          contentType: isJs ? 'application/javascript' : 'text/css',
          body: '',
        });
      }
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    for (const vp of [{ width: 1440, height: 900 }, { width: 1280, height: 800 }]) {
      await page.setViewport(vp);

      // 1. Dashboard + NewAnalysisModal open/close
      await page.goto(`${baseUrl}/dashboard`, { waitUntil: 'networkidle0' });
      await new Promise((r) => setTimeout(r, 200));
      stepResults.push(await verifyStep(page, `dashboard-${vp.width}`, `dashboard-${vp.width}`));

      if (vp.width === 1440) {
        await page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.includes('Nova analiza'));
          if (btn) btn.click();
        });
        await new Promise((r) => setTimeout(r, 200));
        const modalOpen = await page.evaluate(() => Boolean(document.querySelector('[role="dialog"]')));
        if (!modalOpen) throw new Error('NewAnalysisModal did not open');
        await page.keyboard.press('Escape');
        await new Promise((r) => setTimeout(r, 150));

        // 2. Populated Wave 3 run: all 5 tabs + FTS5 search + EvidenceDrawer open/Escape
        await page.goto(`${baseUrl}/dashboard/runs/run-done`, { waitUntil: 'networkidle0' });
        await new Promise((r) => setTimeout(r, 200));
        stepResults.push(await verifyStep(page, 'run-done-overview', 'run-done-overview'));

        for (const tabName of ['Stranke i vjerovnici', 'Tražbine i imovina', 'Kronologija i spisi', 'Pretraga spisa']) {
          const clicked = await page.evaluate((label) => {
            const tab = Array.from(document.querySelectorAll('[role="tab"]')).find((el) => el.textContent.includes(label));
            if (!tab) return false;
            tab.click();
            return true;
          }, tabName);
          if (!clicked) throw new Error(`Tab "${tabName}" not found`);
          await new Promise((r) => setTimeout(r, 250));
          stepResults.push(await verifyStep(page, `run-done-${tabName}`, `run-done-${tabName.replace(/\s+/g, '-').toLowerCase()}`));
        }

        // Verify FTS5 search renders <mark> and EvidenceDrawer opens + closes on Escape
        const searchInput = await page.$('input[aria-label="Pretraga teksta spisa"]');
        if (!searchInput) throw new Error('Docket search input missing');
        await searchInput.type('stečaj');
        await new Promise((r) => setTimeout(r, 450));
        stepResults.push(await verifyStep(page, 'run-done-search-results', 'run-done-search-results'));

        await page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.includes('Prikaži u kontekstu'));
          if (btn) btn.click();
        });
        await page.waitForSelector('[role="dialog"] mark', { timeout: 3000 });
        const hasHighlight = await page.evaluate(() => document.querySelectorAll('[role="dialog"] mark').length > 0);
        if (!hasHighlight) throw new Error('EvidenceDrawer did not open with <mark> highlight');
        stepResults.push(await verifyStep(page, 'evidence-drawer', 'evidence-drawer'));
        await page.keyboard.press('Escape');
        await new Promise((r) => setTimeout(r, 150));

        // 3. Legacy 0-row run calm empty states
        await page.goto(`${baseUrl}/dashboard/runs/run-legacy?tab=parties`, { waitUntil: 'networkidle0' });
        await new Promise((r) => setTimeout(r, 250));
        stepResults.push(await verifyStep(page, 'run-legacy-parties', 'run-legacy-parties'));

        await page.goto(`${baseUrl}/dashboard/runs/run-legacy?tab=timeline`, { waitUntil: 'networkidle0' });
        await new Promise((r) => setTimeout(r, 250));
        stepResults.push(await verifyStep(page, 'run-legacy-timeline', 'run-legacy-timeline'));

        // 4. Running analysis LiveRunControlBar
        await page.goto(`${baseUrl}/dashboard/runs/run-running`, { waitUntil: 'networkidle0' });
        await new Promise((r) => setTimeout(r, 250));
        stepResults.push(await verifyStep(page, 'run-running-lanes', 'run-running-lanes'));

        // 5. Bench + Design System
        await page.goto(`${baseUrl}/dashboard/bench`, { waitUntil: 'networkidle0' });
        await new Promise((r) => setTimeout(r, 200));
        stepResults.push(await verifyStep(page, 'bench', 'bench'));

        await page.goto(`${baseUrl}/dashboard/design-system`, { waitUntil: 'networkidle0' });
        await new Promise((r) => setTimeout(r, 200));
        stepResults.push(await verifyStep(page, 'design-system', 'design-system'));
      }
    }

    const failures = [];
    if (consoleErrors.length > 0) failures.push(`console.error (${consoleErrors.length}): ${consoleErrors[0]}`);
    if (pageErrors.length > 0) failures.push(`pageerror (${pageErrors.length}): ${pageErrors[0]}`);
    for (const s of stepResults) {
      if (s.overflowPx > 0) failures.push(`${s.name}: horizontal overflow ${s.overflowPx}px`);
      if (s.leaks.length > 0) failures.push(`${s.name}: text leaks [${s.leaks.join(', ')}]`);
    }

    const report = {
      checkedAt: new Date().toISOString(),
      consoleErrors,
      pageErrors,
      steps: stepResults.map(({ name, overflowPx, h1Count, leaks }) => ({ name, overflowPx, h1Count, leaks })),
      passed: failures.length === 0,
      failures,
    };
    fs.writeFileSync(path.join(outDir, 'qa-report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));

    if (!report.passed) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
    server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
