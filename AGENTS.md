# AGENTS.md - Development Guide for Agentic Coding

Full-stack monorepo for an AI-powered legal assistant that analyzes Croatian court records.

## What This App Is

A single-purpose **court-analysis dashboard**. Despite the repo name (`our_chattie`), there is no chat surface; treat any chat references as stale. Users submit an OIB, case-number, or free-text query; `backend/court-analysis/` discovers and analyzes Croatian court filings; `simple-chat/` renders the run list, the 5-tab run detail report, and the PDF-engine Bench at `/dashboard/bench`.

- **Architecture & Wire Contracts:** [docs/engineering-learnings.md](file:///home/oxioxi/proj/our_chattie/docs/engineering-learnings.md)
- **Active Full-Catalog Roadmap (Wave 0–3):** [docs/road-to-382.md](file:///home/oxioxi/proj/our_chattie/docs/road-to-382.md)

Verify plans and reviews against current code before ticketing. Do not create standalone HTML design documents or prototypes unless explicitly requested.

## Core Invariants

1. **100% OpenRouter (`OPENROUTER_API_KEY` only):** no direct Google/LangChain SDKs (`@google/genai`, `@langchain/*`) and no `GOOGLE_API_KEY` fallbacks.
2. **One SQLite store:** run metadata, facts, chunks (FTS5 `run_chunks_fts` with sync triggers), OCR transcripts, segment checkpoints, change-detection snapshots, registry cache, and raw `llm_traces` live in `backend/data/analysis/analysis.db` (`better-sqlite3`, WAL, `PRAGMA foreign_keys = ON`). Every new run-scoped table must include `run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE` and bump `PRAGMA user_version` in `sqliteStore.js`.
3. **Scan depth:** `balanced` (`Uravnoteženo`) = `100` court entries keeping all attached documents; `full` (`Sve`) = whole primary pool. CPU-heavy work (`pdf.js` preflight/table parsing, ZIP extraction, JPEG rasterization) runs in `node:worker_threads`.
4. **Load-bearing — do not delete:** `reasoning/ledger/contextNode.js` (imported by `caseContextBuilder.js`) and `reasoning/ledger/propertyFlow.js` (`tražbina` lifecycle engine imported by `reconciliation.js`).

## Frontend Conventions

- **Custom hooks over prop drilling:** run/event/drawer state lives in focused hooks (`useAnalysisRunDetail`, `useAnalysisEvents`, `useRunFacts`, `useDocketSearch`, `useEvidenceDrawer`, …), not a global store.
- **SSE with polling fallback:** `useAnalysisRunDetail` prefers `useAnalysisRunStream` while a run is active and visible, and falls back to backoff-with-jitter polling on error or hidden tabs.
- **Defensive UI:** LLM-authored markdown (`AnalysisCaseBrief`) stays wrapped in `ErrorBoundary`.
- **Toolchain:** Vite 7 + Vitest 3; read env vars only via `src/lib/env.js`.
- **React keys by `docId`:** never key file/source/bench lists by filename (many filings share `Podnesak.pdf`).

### UI Design & Accessibility

- **WCAG AA:** body text `>= 4.5:1`; operable borders and focus rings `>= 3:1`. Keep decorative separators (`border-line`) distinct from operable borders (`border-line-control`); never communicate state by color or border alone.
- **Calm, multi-channel status:** pair status color with a visible label and glyph (`StatusBadge.jsx`); visually recess unverified findings rather than deleting them.
- **Accessible interaction:** keep visible `:focus-visible` outlines, semantic tables/controls, and inline `role="alert"` validation errors; use Radix-backed `Dialog.jsx` / `Sheet.jsx` for modals and drawers.
- **Distinguish states:** render loading, genuinely empty, failed/unavailable, and populated distinctly.
- **Answer over telemetry:** conclusions, scope/coverage, and clickable source evidence come before pipeline telemetry; `AnalysisReportAnnex` is the single owner of structured findings (never duplicate them in prose).

### Design System

- **Tokens:** [tokens.css](file:///home/oxioxi/proj/our_chattie/simple-chat/src/styles/tokens.css) (`:root` + `@theme inline`: `bg-bg`, `bg-surface`, `bg-surface-muted`, `text-ink`, `text-ink-muted`, `border-line`, `border-line-control`, `accent`, calm `success`/`warning`/`danger`/`info` pairs, `10px` card radius). Tailwind v4 emits no CSS for undefined `@theme` tokens.
- **Primitives:** use owned components in `simple-chat/src/components/ui/` (`Button`, `Card`, `Input`, `Badge`, `StatusBadge`, `Callout`, `Tabs`, `Dialog`, `Sheet`) instead of hand-rolled variants.
- **Enforcement:** `npm run verify:tokens` ([verify-design-tokens.mjs](file:///home/oxioxi/proj/our_chattie/simple-chat/scripts/verify-design-tokens.mjs)) bans raw Tailwind color scales, `var(--...)` bracket classes, off-scale card radii, and undefined semantic tokens in `src/components/`. Live catalog: `/dashboard/design-system`.

## Project Structure

```text
our_chattie/
├── backend/
│   ├── server.js            # Express/lifecycle bootstrapper
│   ├── routes/              # courtAnalysis, analysisRuns, bench, changeDetection
│   ├── http/                # SSE, runBus, stream handler, report retry, payload slimming, abort registry, lifecycle
│   ├── llm/                 # openrouterClient, taskRouter, providerPool, creditLatch, tokenBudgetPolicy, usage
│   ├── bench/               # Bench services behind /api/bench (corpus, runner, gold, review, metrics, gbench)
│   ├── change-detection/    # Metadata-only "new filings" checks
│   ├── court-registry/      # Sudski registar enrichment (24h SQLite cache)
│   ├── court-analysis/
│   │   ├── pipeline.js      # Stage orchestrator
│   │   ├── discoveryStage.js
│   │   ├── acquisition/     # downloader, downloadCache, archiveExtractor
│   │   ├── extraction/      # workerPool, pdfPreflight (T0), adminFastPath (T0.5), ocrRouter (T),
│   │   │                    # prompts (EXTRACTION_SIGNATURE_V5), chunkMerge, documentAnalyzer (A)
│   │   ├── reasoning/       # schema/, ledger/, retrieval/, synthesis/, eval/
│   │   └── utils/           # scanDepth, stratify, queryClassifier, runSummary, proceduralMetadata, ...
│   ├── scraper/             # CSV export discovery (primary) + Puppeteer HTML pool (fallback)
│   ├── services/            # sqliteStore.js, canonicalJson.js, logger.js
│   └── tests/               # unit, reasoning/, replays/, resilience/, change-detection/
└── simple-chat/src/
    ├── components/          # Dashboard/, Bench/, DesignSystem/, ui/
    ├── hooks/
    └── lib/                 # apiClient, env, utils
```

## Build/Lint/Test Commands

- **Backend (from `backend/`):** `npm run dev` · `npm start` · `npm run test:unit` (default, offline). `npm run test:integration` / `npm run test:e2e:smoke` are Puppeteer-gated. `npm run test:nightly-live` hits live e-Oglasna + OpenRouter (CI-nightly only; never run casually).
- **Frontend (from `simple-chat/`):** `npm start` · `npm run build` · `npm test` (watch) · `npm run test:unit` · `npm run verify:tokens` · `npm run verify:toolchain`.

## Key Integration Points

- **LLM & OCR routing:** all calls go through `backend/llm/` (`taskRouter.js`, `providerPool.js`). Models: `z-ai/glm-5.3-flash` (Stage A extraction); `or-mistral-ocr` → `google/gemma-4-31b-it` raster → `google/gemini-3.1-flash-lite` (Stage T OCR); `google/gemini-3.1-flash-lite` (Stage 2 synthesis); `$0` deterministic pre-verify → `google/gemini-3.1-flash-lite` (verify). Pin 2–3 providers with `quantizations: ['bf16', 'fp16', 'fp8']`, `stream: true` + `stream_options: { include_usage: true }`, `60s` idle / `240s` total timeouts. On `HTTP 402`, trip `creditLatch` and degrade gracefully (`partial_reason: 'provider-credits-exhausted'`), including inside `ocrRouter.js` and multi-turn investigators.
- **No untraced calls:** `llm_traces.prompt_hash` is `NOT NULL` — every `createOpenRouterClient` / `taskRouter` caller (including `ocrRouter.js` and tool-calling loops) must pass a non-null `promptHash`, `traceStore`, `runId`, `taskType`, `creditLatch`, and `usageTracker` stage. Persist raw completions and tool calls to `llm_traces` before `JSON.parse`.
- **Run lifecycle & SSE:** `POST /api/court-analysis` → `202 { analysisId, status: 'queued' }`. `GET /api/analysis/runs/:id/stream` emits `< 2 KB` (`2048`-byte max) `runBus` deltas with `?afterSeq=` replay, stripping keys outside `ALLOWED_METADATA` (`analysisStage.js` `CANONICAL_STAGES`) and emitting lane-scoped `stage.progress` (`download`, `preflight`, `ocr`, `extract`), plus one REST snapshot fetch on terminal/reconnect. `POST .../cancel` → `canceled`; stale runs marked `interrupted` on startup/shutdown.
- **Payload budget & read APIs:** keep `run_artifacts.result_json` `< 500 KB` (`<= 250 KB` target) as an executive summary only—strip `aiResult`, duplicate `processedCases[].analysis` / `clusterEvidencePackage` / `report.meta` arrays, and bound `entries`/`documentLinks`. Serve full detail via paginated `/facts`, `/chunks?q=` (FTS5), `/chunks/:chunkId`, `/traces` (and Wave 3 `/catalog/documents`, `/revisions`, `/parties`). Audit every frontend consumer (`AnalysisRunDetailPage.jsx`, hooks) whenever payload keys move. `POST .../report` upgrades `deterministic_fallback` (`partial` → `done`).
- **Enum renames:** accept legacy values on read (`'provider_credits_exhausted'` → `'provider-credits-exhausted'`, `'standard'` → `'balanced'`).
- **No model-authored diagrams** (Mermaid/visualizer) without explicit approval and a grounded data contract.
- **TypeSafe AI (`TYPESAFE_API_KEY`, [SKILL.md](file:///home/oxioxi/proj/our_chattie/.agent/skills/typesafe-ai/SKILL.md)):** €5 total project budget; bounded calibrated gates only (e.g., visual release checks), never in loops.

## Court-Analysis Pipeline Rules

### Discovery & Data Integrity
1. **Never fail a run, but fail loudly:** degrade per item/segment on transient or `HTTP 402` failures (`status: 'partial'`, `$0` deterministic fallback report) and keep cached progress. Every fallback must log loudly and be tested against real module exports.
2. **Bound analysis independently of discovery:** `SCAN_DEPTH_POLICIES` decide scope. CSV export and Puppeteer pool harvesting both feed `stratifyClusterEntries`.
3. **Dates & identifiers:** normalize CSV wall-clock timestamps to `YYYY-MM-DD`. Preserve leading register prefixes everywhere (`4 St-2/2013` ≠ `St-2/2013`, `4. St-2/2013-747` ≠ `St-2/2013-747`, including `proceduralMetadata.js`). Never join facts or build `document_edges` / DAG links on bare root case numbers (`St-2/2013` without `-<subnumber>`). Validate 11-digit OIBs non-destructively (invalid ISO 7064 checksum sets `oib: null` without dropping the creditor/amount row).
4. **Scale audits:** check every downstream consumer's bounds at `100`-entry (`200–300+` docs) and `382+`-entry catalog scale. Change detection compares filenames + page counts only and never downloads.

### Extraction & ETL
1. **ETL before inference:** never send digital PDFs over the wire; `pdf.js` extracts locally (`$0`). Run single-pass `pdf.js` inspection/geometry in `workerPool.js` (`pdf.destroy()` in `finally`); share one 64-char `docId` helper across preflight, extraction, chunks, and graph edges. Scanned pages are OCR'd in `15p` `pdf-lib` windows up to `60p` (`40p` head + `20p` tail).
2. **Deterministic grounding & provenance:** `grounding.js` checks each claim's verbatim `quote` against its own document text (forward-only). Every extracted fact (`run_facts.source_chunk_id`) must resolve to a valid `run_chunks.chunk_id` with **chunk-relative** `sourceStartIndex`/`sourceEndIndex` for `EvidenceDrawer.jsx`. Tag subtotals/totals (`rowKind: 'subtotal' | 'total'`) as `amountRole: 'total'` so they never pollute `creditorDigest`.
3. **Chunking & token budget:** chunk docs `> 4,000` chars, `> 2` pages, or `table_dense` (`~3,500` chars on newlines); anchor overlap dedup to the segment's overlap span. `TokenBudgetPolicy` separates `answerTokens` from `reasoningHeadroom`; use compact `tableRows[]`; bisect on `finish_reason === 'length'` (`depth <= 2`, floor `800` chars). Scope `buildCheckpointKey` and `hasSegmentCheckpointForContentHash` to active `(prompt_hash, schema_version, docLane/routerVersion)`.
4. **Single-source prompt contract:** keep `STATIC_EXTRACTION_SYSTEM_PROMPT` 100% static (pass lane/table/section hints via `buildDynamicUserContent`). Prompts, schema, and repairs compile from `EXTRACTION_SIGNATURE_V5` (`extraction/prompts.js`), locked by `backend/tests/promptLockstep.test.js` and `backend/tests/promptParity.test.js`.

### Reasoning & Reporting
1. **One fact pipeline & supersession:** `factLedger.js` (`amount | property | party | procedural_outcome`) → `flow.js` → `reconciliation.js`. Lifecycle links resolve via `row.id` / `claimRegistryNumber` / `filingReference`. Keep Plane A facts immutable; distinguish `supersedes` (snapshot replacement) from `amends` (*ispravak* row/rate patch overlay) and scope `track_key` by distribution round + payment rank + parcel.
2. **Identity & currency:** resolve parties via `partyRegistry.js`. `flowGroupKey` is identity-scoped (`scale :: claimRegistryNumber :: canonicalPartyId :: assetType :: amountRole :: descriptionKey`). Convert HRK at `1 EUR = 7.53450 HRK` (`currencyConversion.js`) and parse Croatian thousands separators in `asFiniteNumberOrNull`.
3. **Provenance:** `grounding.js` (claim ↔ text), `findingProvenance.js` (`docId`/`sourceEntryIndex`, never filename), `llm_traces` (pruned via `pruneOldLlmTraces`).
4. **Stage 2 & verification:** `queryClassifier.js` owns query type (`oib | case_number | text`). Synthesis receives Markdown pipe tables, `[C<N>]` / `chunk_id` anchors, upfront `reconciliation.conflicts`, and a 25% non-evictable FTS5 BM25 floor; claim budgets spread across years (`spreadItems`). Keep `verifier.js` evidence pool in lockstep with Stage-2 inputs (including Pipe Tables and Croatian prose dates). Surface `groundedClaims`/`totalClaims` and `runScorecard` with calm markers.
5. **Testing loop:** follow live smoke runs with post-mortems and offline replay/chaos fixtures (`backend/tests/fixtures/replays/`, `backend/tests/resilience/`, `backend/tests/reasoning/kerumGolden.test.js`, `backend/tests/replays/kerumReplay.test.js`). `test:unit` never hits live services.
6. **Benchmarks measure, they don't mutate:** `backend/bench/` + `/dashboard/bench` (and `$0` `bench_candidates`) run on frozen fixtures behind `approved: true` + `maxCost > 0` and never alter production defaults.

## Knowledge Base

Historical sessions live in [.opencode/kb.db](file:///home/oxioxi/proj/our_chattie/.opencode/kb.db) (tables `sessions`, `messages`, `search_index` FTS5). Query with `sqlite3`.
