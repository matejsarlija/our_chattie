# AGENTS.md - Development Guide for Agentic Coding

Full-stack monorepo for an AI-powered legal assistant that analyzes Croatian court records.

## What This App Is

A single-purpose **court-analysis dashboard**. Despite the repo name (`our_chattie`), there is no chat surface; treat any chat references as stale. Users submit an OIB, case-number, or free-text query; `backend/court-analysis/` discovers and analyzes Croatian court filings; `simple-chat/` renders the run list, the 5-tab run detail report, and the PDF-engine Bench at `/dashboard/bench`.

The full-catalog pipeline is implemented and live: the 100-entry foundation, tokenized 5-tab UI, and Waves 0–3 (deterministic `(x,y)` table parsing, 5-lane document triage, bi-temporal supersession graph, and the bounded Cloyster multi-turn tool-calling investigator). Active post-382 pipeline hardening items and execution waves (`Wave A` → `Wave D`) are tracked in [docs/post-382.md](file:///home/oxioxi/proj/our_chattie/docs/post-382.md). Verify plans and reviews against current code before modifying behavior, and do not create standalone HTML design documents or prototypes unless explicitly requested.

## Core Invariants

1. **100% OpenRouter (`OPENROUTER_API_KEY` only):** no direct Google/LangChain SDKs (`@google/genai`, `@langchain/*`) and no `GOOGLE_API_KEY` fallbacks.
2. **One SQLite store (`PRAGMA user_version = 8`):** run metadata, facts (`run_facts` with `doc_id`, `doc_lane`, and `run_fact_parties` junction table), chunks (`run_chunks` with `UNIQUE(run_id, chunk_id)` and `run_id`-scoped `run_chunks_fts` FTS5 with `_ai`/`_ad`/`_au` sync triggers and `normalizeCroatianForFts` diacritic normalization), OCR transcripts, segment checkpoints, change-detection snapshots, registry cache, supersession graph (`run_documents`, `document_edges`, `revision_diffs`, `current_state`), `canonical_parties`, `run_events`, and raw `llm_traces` (all 20 tables + FTS5, persisted atomically via `persistRunReasoningBundle`) live in `backend/data/analysis/analysis.db` (`better-sqlite3`, `WAL`, `PRAGMA foreign_keys = ON`, `synchronous = NORMAL`, `busy_timeout = 5000`, `cache_size = -64000`; branch `dbPath === ':memory:'` before `path.resolve`/`fs.mkdirSync`). Every new run-scoped table must include `run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE` and bump `PRAGMA user_version` in `sqliteStore.js`. Prune traces via `pruneOldLlmTraces({ retentionDays = 30 })`.
3. **Scan depth:** `balanced` (`Uravnoteženo`) = `100` court entries keeping all attached documents; `full` (`Sve`) = whole primary pool. CPU-heavy work (`pdf.js` preflight/table parsing, ZIP extraction, JPEG rasterization) runs in `node:worker_threads`.
4. **Load-bearing — do not delete:** `reasoning/ledger/contextNode.js` (imported by `caseContextBuilder.js`) and `reasoning/ledger/propertyFlow.js` (`tražbina` lifecycle engine imported by `reconciliation.js`).
5. **Retired / do-not-reintroduce:** never add live Python/GPU OCR sidecars in production (Docling / PP-StructureV3 are offline Colab R&D only), `nativePdfDocument.js`, `p-queue`, `moneyFlow.js`, the 5 pruned LLM micro-passes (`queryPlanner`, `rerankerClient`, `claimJudge`, `significance`, `followUpVerification`), Analysis Lab (`analysisLab/`, `AnalysisLab/`, `/dashboard/lab`), `serve-pdf-bench-lab.js`, or any chat surface.

## Frontend Conventions

- **Custom hooks over prop drilling:** run/event/drawer state lives in focused hooks (`useAnalysisRunDetail`, `useAnalysisRunStream`, `useAnalysisEvents`, `useRunFacts`, `useRunParties`, `useRunCatalog`, `useRunRevisions`, `useDocketSearch`, `useEvidenceDrawer`, …), not a global store.
- **SSE with polling fallback & live progress UI:** `useAnalysisRunDetail` prefers `useAnalysisRunStream` while a run is active and visible, falling back to backoff-with-jitter polling on error or hidden tabs. Live progress renders a 4-lane bar (`LiveRunControlBar`: `download`, `preflight`, `ocr`, `extract`), active file heartbeat (`AnalysisActivityLog`), and a 4-phase stepper (`PipelinePhases` with terminal-state spin guard).
- **Defensive UI:** LLM-authored markdown (`AnalysisCaseBrief`) stays wrapped in `ErrorBoundary`.
- **Toolchain:** Vite 7 + Vitest 3; read env vars only via `src/lib/env.js`.
- **React keys by `docId`:** never key file/source/bench lists by filename (many filings share `Podnesak.pdf`).

### UI Design & Accessibility

- **WCAG AA:** body text `>= 4.5:1`; operable borders and focus rings `>= 3:1`. Keep decorative separators (`border-line`) distinct from operable borders (`border-line-control`); never communicate state by color or border alone.
- **Calm, multi-channel status:** pair status color with a visible label and glyph (`StatusBadge.jsx`); visually recess unverified findings rather than deleting them.
- **Accessible interaction:** keep visible `:focus-visible` outlines, semantic tables/controls, and inline `role="alert"` validation errors; use Radix-backed `Dialog.jsx` / `Sheet.jsx` for modals and drawers (`EvidenceDrawer.jsx`).
- **Distinguish states:** render loading, genuinely empty, failed/unavailable, and populated distinctly.
- **Answer over telemetry:** conclusions, scope/coverage, and clickable source evidence come before pipeline telemetry; `AnalysisReportAnnex` is the single owner of structured findings (never duplicate them in prose).

### Design System

- **Tokens:** [tokens.css](file:///home/oxioxi/proj/our_chattie/simple-chat/src/styles/tokens.css) (`:root` + `@theme inline`: `bg-bg`, `bg-surface`, `bg-surface-muted`, `text-ink`, `text-ink-muted`, `border-line`, `border-line-control`, `accent`, calm `success`/`warning`/`danger`/`info` pairs, `10px` card radius). Tailwind v4 emits no CSS for undefined `@theme` tokens.
- **Primitives:** use owned components in `simple-chat/src/components/ui/` (`Button`, `Card`, `Input`, `Badge`, `StatusBadge`, `Callout`, `Tabs`, `Dialog`, `Sheet`, plus domain primitives `PipelinePhases`, `AmountCell`, `CoverageCell`, `LifecycleTimeline`) instead of hand-rolled variants.
- **Enforcement:** `npm run verify:tokens` ([verify-design-tokens.mjs](file:///home/oxioxi/proj/our_chattie/simple-chat/scripts/verify-design-tokens.mjs)) bans raw Tailwind color scales, `var(--...)` bracket classes, off-scale card radii, and undefined semantic tokens in `src/components/`. Live catalog: `/dashboard/design-system`.

## Project Structure

```text
our_chattie/
├── backend/
│   ├── server.js            # Express/lifecycle bootstrapper
│   ├── routes/              # courtAnalysis, analysisRuns, bench, changeDetection
│   ├── http/                # SSE, runBus, stream handler, report retry, payload slimming, abort registry, lifecycle
│   ├── llm/                 # openrouterClient, taskRouter, providerPool, creditLatch, tokenBudgetPolicy, usage
│   ├── bench/               # Bench services behind /api/bench (corpus, runner, goldEditor, review, metrics, gbench)
│   ├── change-detection/    # Metadata-only "new filings" checks
│   ├── court-registry/      # Sudski registar enrichment (24h SQLite cache)
│   ├── court-analysis/
│   │   ├── pipeline.js      # Stage orchestrator
│   │   ├── discoveryStage.js
│   │   ├── acquisition/     # downloader, downloadCache, archiveExtractor
│   │   ├── extraction/      # workerPool, pdfPreflight (T0), adminFastPath (T0.5), docRouter,
│   │   │                    # pdfTableParser, rulingSplitter, pageSimHash, ocrRouter (T),
│   │   │                    # prompts (EXTRACTION_SIGNATURE_V5), chunkMerge, documentAnalyzer (A)
│   │   ├── reasoning/
│   │   │   ├── ledger/      # factLedger, partyRegistry, supersessionGraph, reconciliation, contextNode, propertyFlow, ...
│   │   │   ├── retrieval/   # chunker, indexer, retriever, factChunkResolver, findingProvenance
│   │   │   ├── synthesis/   # cloysterInvestigator, cloysterTools, reportService, synthesisInputBuilder, verifier, ...
│   │   │   └── schema/, eval/
│   │   └── utils/           # docId, oibValidator, scanDepth, stratify, queryClassifier, runSummary, proceduralMetadata, ...
│   ├── scraper/             # CSV export discovery (primary) + Puppeteer HTML pool (fallback)
│   ├── scripts/             # inspect-run.js and CLI utilities
│   ├── services/            # sqliteStore.js, canonicalJson.js, logger.js
│   └── tests/               # unit, reasoning/, replays/, resilience/, change-detection/
└── simple-chat/src/
    ├── components/          # Dashboard/, Bench/, DesignSystem/, ui/
    ├── hooks/               # Run/SSE, Wave 3 catalog/revisions/parties, search, drawer, bench, settings
    ├── lib/                 # apiClient, env, utils
    ├── styles/tokens.css    # Tailwind v4 design tokens
    └── utils/               # errorHandler, sseEventParser, streamingParser
```

## Build/Lint/Test Commands

- **Backend (from `backend/`):** `npm run dev` · `npm start` · `npm run test:unit` (default, offline) · `npm run eval:reasoning` · `npm run bench:dry-run`. `npm run test:integration` / `npm run test:e2e:smoke` are Puppeteer-gated. `npm run test:nightly-live` hits live e-Oglasna + OpenRouter (CI-nightly only; never run casually).
- **Frontend (from `simple-chat/`):** `npm start` · `npm run build` · `npm test` (watch) · `npm run test:unit` · `npm run verify:tokens` · `npm run verify:toolchain` · `npm run qa:ui` ([qa-ui-suite.mjs](file:///home/oxioxi/proj/our_chattie/simple-chat/scripts/qa-ui-suite.mjs), headless Puppeteer QA against `simple-chat/build/`).

## Key Integration Points

- **LLM & OCR routing (`backend/llm/taskRouter.js`, `ocrRouter.js`):**
  - **Stage A (`ExtractDoc`, `ExtractTableChunk`, `ExtractProseChunk`, `ExtractAdminNotice`):** `z-ai/glm-5.3-flash` (`['Novita', 'DeepInfra', 'Z.AI']`, provider pool `10`, `ANALYSIS_FILE_CONCURRENCY = 8`), circuit breaker trips after `5` consecutive failures → `meta/muse-ember` (`reasoning: { max_tokens: 1536, exclude: true }`).
  - **Stage T OCR (`ocrRouter.js`):** `or-mistral-ocr` hosted on `google/gemini-3.1-flash-lite` (latches `mistralFilesBalanceExhausted` on file-balance `HTTP 402`) → `google/gemma-4-31b-it` raster → `google/gemini-3.1-flash-lite` raster; standalone `.jpg`/`.jpeg`/`.png` images route through `transcribeImageViaStageT`.
  - **Repair (`FieldRepair`, `FullRepair`):** `google/gemini-3.1-flash-lite` primary (`maxTokens: 4096` / `8192`) → `meta/muse-ember` backup (`fallbackMaxTokens: 6144` / `12288`, `fallbackReasoning: { max_tokens: 1024 | 1536, exclude: true }`).
  - **Stage 2 & Verify (`InvestigateCase`, `SynthesizeCase`, `VerifyReport`, `VerifyFindings`):** `meta/muse-ember` (`InvestigateCase` `maxTokens: 20480`, `reasoning: { max_tokens: 3072, exclude: true }`; `VerifyReport` / `VerifyFindings` `maxTokens: 12288`, `reasoning: { max_tokens: 2048, exclude: true }` → `google/gemini-3.1-flash-lite` fallback `8192`); `$0` deterministic pre-verify → LLM verify.
  - Pin 2–3 providers with `quantizations: ['bf16', 'fp16', 'fp8']`, `stream: true` + `stream_options: { include_usage: true }`, `60s` idle / `240s` total timeouts. On `HTTP 402`, trip `creditLatch` and degrade gracefully (`partial_reason: 'provider-credits-exhausted'`), including inside `ocrRouter.js` and Cloyster turns.
- **No untraced calls:** `llm_traces.prompt_hash` is `NOT NULL` — every `createOpenRouterClient` / `taskRouter` caller (including `ocrRouter.js` and tool-calling loops) must pass a non-null `promptHash`, `traceStore`, `runId`, `taskType`, `creditLatch`, and `usageTracker` stage. Persist raw completions and tool calls to `llm_traces` before `JSON.parse`.
- **Run lifecycle, SSE & authoritative enums:**
  - `POST /api/court-analysis` → `202 { analysisId, status: 'queued' }`. `GET /api/analysis/runs/:id/stream` emits `< 2 KB` (`2048`-byte max) `runBus` deltas with `?afterSeq=` replay, stripping keys outside `ALLOWED_METADATA` (`analysisStage.js` `CANONICAL_STAGES`) and emitting lane-scoped `stage.progress` (`download`, `preflight`, `ocr`, `extract`), plus one REST snapshot fetch on terminal/reconnect.
  - `POST .../cancel` → `canceled`; stale runs marked `interrupted` on startup/shutdown. `POST .../report` upgrades `deterministic_fallback` (`partial` → `done`, returns `409` on `'llm'`). `GET/PUT /api/settings` persists `defaultScanDepth` and `uiPreferences`.
  - Canonical enums (accept legacy `'provider_credits_exhausted'` → `'provider-credits-exhausted'`, `'standard'` → `'balanced'` on read):
    - `runs.status`: `'queued' | 'running' | 'done' | 'partial' | 'error' | 'interrupted' | 'canceled'`
    - `generationMode`: `'llm' | 'deterministic_fallback'`
    - `verificationStatus`: `'verified_deterministic' | 'verified_llm' | 'unverified' | 'not_checked'`
    - `docClass`: `'digital_text' | 'scanned_full' | 'hybrid_mixed' | 'empty_or_corrupt'`
    - `docLane`: `'noise_attachment' | 'admin_notice' | 'creditor_schedule' | 'court_ruling' | 'contract_or_substantive_filing'`
- **Payload budget & read APIs:** keep `run_artifacts.result_json` `< 500 KB` (`<= 250 KB` target) as an executive summary only—strip `aiResult`, duplicate `processedCases[].analysis` / `clusterEvidencePackage` / `report.meta` arrays, and bound `entries`/`documentLinks`. `GET /api/analysis/runs` omits `result_text`/`result_json`. Serve full detail via live paginated endpoints: `/facts` (filters: `kind`, `partyId`, `grounded`, `q`, `limit`, `offset`, `activeOnly`), `/chunks?q=` (FTS5; omits full text in list responses), `/chunks/:chunkId` (full text), `/traces`, `/catalog/documents` (`docLane`, `isActiveHead`, `search`), `/revisions`, and `/parties`. Audit every frontend consumer (`AnalysisRunDetailPage.jsx`, hooks) whenever payload keys move.
- **Bench API (`/api/bench/*`):** pure JSON + SSE; lock contention returns `409 { activeJobId }`; live calls require `approved: true` + `maxCost > 0`; `POST /gbench/gate` enforces `< $0.002` smoke gate; `/gold/{sets,template,page}` uses `ETag` + `304`.
- **No model-authored diagrams** (Mermaid/visualizer) without explicit approval and a grounded data contract.
- **TypeSafe AI (`TYPESAFE_API_KEY`, [SKILL.md](file:///home/oxioxi/proj/our_chattie/.agent/skills/typesafe-ai/SKILL.md)):** €5 total project budget; bounded calibrated gates only (e.g., visual release checks), never in loops.

## Court-Analysis Pipeline Rules

### Discovery, Acquisition & Data Integrity
1. **Never fail a run, fail loudly (no silent `catch {}`):** degrade per item/segment on transient or `HTTP 402` failures (`status: 'partial'`, `$0` deterministic fallback report) and keep cached progress. Every fallback must log loudly (`logger.warn`) and be tested against real module exports.
2. **Bound analysis independently of discovery:** `SCAN_DEPTH_POLICIES` and `computeStratificationQuotas(budget)` decide scope; CSV export and Puppeteer pool harvesting (`4` pages/batch up to `40`/`200` pages) both feed `stratifyClusterEntries`.
3. **Acquisition & ZIP isolation:** `DOWNLOAD_CONCURRENCY = 5` with collision-proof temp filenames; `DownloadCache` hardlinks in `backend/uploads/.dl-cache` must be preserved during `uploads/` sweeps. Worker ZIP extraction jails paths into `uploads/extracted/<archiveId>/` under `500 MB` uncompressed / `10,000`-entry zip-bomb caps and isolates corrupt nested `.zip`s without losing outer siblings.
4. **Dates & identifiers:** normalize CSV wall-clock timestamps to `YYYY-MM-DD`. Preserve leading register prefixes everywhere (`4 St-2/2013` ≠ `St-2/2013`, `4. St-2/2013-747` ≠ `St-2/2013-747`, including `proceduralMetadata.js`). Never join facts or build `document_edges` / DAG links on bare root case numbers (`St-2/2013` without `-<subnumber>`). Validate 11-digit OIBs non-destructively (ISO 7064 in `oibValidator.js`: invalid checksum sets `oib: null` without dropping the creditor/amount row).
5. **Scale audits & change detection:** check every downstream consumer's bounds at `100`-entry (`200–300+` docs) and `382+`-entry catalog scale. Change detection compares filenames + page counts only and never downloads.

### Extraction & ETL
1. **ETL & triage before inference:** `Stage T0` sniffs magic bytes to reject HTML-as-PDF (`reasonCode: 'html-as-pdf'`); never send digital PDFs over the wire (`pdf.js` extracts locally at `$0` inside single-pass `workerPool.js` with `pdf.destroy()` in `finally`). `Stage T0.5` (`adminFastPath.js`) routes `< 1,000`-char routine admin notices with zero currency/cession at `$0`. 5-lane `docRouter.js` (`doc-router-v2`) applies `noise_attachment` hard vetoes **only** when `pageCount <= 2` AND zero substantive Croatian legal/asset cues exist (`reasonCode: 'skipped-noise'`, excluded from `failedFiles`). Share one 64-char `docId` helper (`utils/docId.js`) across preflight, extraction, chunks, and graph edges.
2. **OCR & caching:** scanned pages are OCR'd in `15p` `pdf-lib` windows with **all pages processed by default** (no 60-page cap; set `MAX_DOC_OCR_PAGES` / legacy `OCR_MAX_PAGES` to restore a head/tail cap, `OCR_HARD_MAX_PAGES` for an absolute reject). Large PDFs slice windows lazily (never materializing all window buffers) with bounded concurrency (`OCR_WINDOW_CONCURRENCY`, default 3 in-flight windows for 4+ windows), checking `creditLatch`/abort signal before every window and emitting per-page progress. Each completed page is cached to `ocr_transcripts` immediately, so an interrupted/`HTTP 402`-stopped run resumes from the exact next uncached page; a truncated transcript only short-circuits the whole-document cache when it covers every selected page. Truncation emits `[OCR TRUNCATED: omitted pages X–Y]` markers that survive `rulingSplitter.js`/`chunker.js` without corrupting `pageRanges`. mistral-ocr output (Markdown pipe tables) is parsed at `$0` by `markdownTableParser.js`. `hybrid_mixed` checks whole-document `ocr_transcripts` cache hits before transcribing scanned subsets. `ocrRouter.js` latches `mistralFilesBalanceExhausted` on Mistral file-balance `HTTP 402` and routes standalone `.jpg`/`.jpeg`/`.png` through `transcribeImageViaStageT`.
3. **Deterministic table parsing & ruling splitting:** `pdfTableParser.js` runs a per-page/per-`TABELA` state machine, normalizes `/Rotate 90|270` transforms via `page.getViewport({ scale: 1 })`, falls back to LLM with injected header context if `< 70%` of block rows align, and emits header-prefixed `15–20`-row chunks without splitting rows or crossing `TABELA` blocks. `markdownTableParser.js` mirrors the same contract at `$0` for mistral-ocr Markdown pipe tables (multi-page carried-over headers, Croatian/US numerics, subtotal/total rows, `isplatniRed` context, wrapped rows). Every table block is classified by `tableKind` (`creditor_schedule | distribution_list | asset_sales | estate_costs | balance_sheet_gl | pnl_rdg | valuation | bank_statement | unknown`) via `tableKind.js`, and ruling sections/chunks carry `authorityLevel` (`operative` for `[IZREKA]`/table rows, `recital` for `[OBRAZLOŽENJE]`, `header`); `chunkMerge.js` consolidates recital facts that repeat an operative holding in the same document. `rulingSplitter.js` structures `[ZAGLAVLJE] | [IZREKA] | [OBRAZLOŽENJE]`, strips `Uputa o pravnom lijeku`, and lowers the retrieval floor to `40` chars for `[IZREKA]`; `pageSimHash.js` deduplicates `> 95%`-similar re-filed pages.
4. **Deterministic grounding & provenance:** `grounding.js` checks each claim's verbatim `quote` against its own document text (forward-only; party OIBs verified exactly — line breaks never glue digit groups — with ellipsis-aware segment matching and OIB+name proximity). Every numeric `amount` in `amounts[]` must additionally parse from its own verbatim quote (Croatian/US formats, ±0.01, dual HRK/EUR) — 100× decimal shifts and OIB/MBS-as-amount are marked `grounded:false` with a `groundingCode`, reinforced in `factLedger.js`. Contract invariant: `grounded === true && retrievalChunks.length > 0 ⇒ sourceChunkId !== null` with valid chunk-relative `sourceStartIndex < sourceEndIndex` (`factChunkResolver.js`: ellipsis splitting, symmetric NFKD, token-window span localization, `propertyFlow`/`proceduralEvents` anchors). Every extracted fact (`run_facts.source_chunk_id`) must resolve to a valid `run_chunks.chunk_id` with **chunk-relative** `sourceStartIndex`/`sourceEndIndex` for `EvidenceDrawer.jsx`. Tag subtotals/totals (`rowKind: 'subtotal' | 'total'`) as `amountRole: 'total'` so they never pollute `creditorDigest`.
5. **Chunking & token budget:** chunking is a permanent focus aperture (unchunked 5–7p rulings collapsed recall by 20–27 pp). Chunk docs `> 4,000` chars, `> 2` pages, or `table_dense` (`~3,500` chars on newlines); anchor overlap dedup to the segment's overlap span. `TokenBudgetPolicy` separates `answerTokens` from `reasoningHeadroom`; use compact `tableRows[]`; bisect on `finish_reason === 'length'` (`depth <= 2`, floor `800` chars). Persist usable repaired segments (`repaired: true`) in `segment_checkpoints` scoped to `(prompt_hash, schema_version, docLane/routerVersion)`.
6. **Single-source prompt contract:** keep `STATIC_EXTRACTION_SYSTEM_PROMPT` 100% static (pass lane/table/section hints via `buildDynamicUserContent`). Prompts, schema, and repairs compile from `EXTRACTION_SIGNATURE_V5` (`extraction/prompts.js`), locked by `backend/tests/promptLockstep.test.js` and `backend/tests/promptParity.test.js`.

### Reasoning & Reporting
1. **One fact pipeline & bi-temporal supersession:** `factLedger.js` (`amount | property | party | procedural_outcome`) → `flow.js` → `supersessionGraph.js` → `reconciliation.js`. Lifecycle links resolve via `row.id` / `claimRegistryNumber` / `filingReference`. Keep Plane A facts immutable; distinguish `supersedes` (snapshot replacement) from `amends` (*ispravak* patch overlay), `appeals`, `overturns`, and `upholds`. Scope `track_key` by `track:dioba:<case>:<stage>:<rank>`, `track:ispitane_trazbine:<case>:<hearing_scope>`, `track:zavrsni_racun:<case>`, `track:razlucno_namirenje:<case>:<ko_zkul_or_parcel>`, or `track:odluka:<prefixed_subnumber>`. In reconciliation, read `group.scale` directly and apply `DIVERGENCE_RATIO_THRESHOLD = 1.05`.
2. **Identity, sanitization & currency:** resolve parties via `partyRegistry.js`. `flowGroupKey` is identity-scoped (`scale :: claimRegistryNumber :: canonicalPartyId :: assetType :: amountRole :: descriptionKey`). Sanitize pre-`2023-01-01` HRK mislabeled as EUR and coerce unattributed aggregate class summaries (`recipientOib` absent) to `amountRole: 'total'` in `factLedger.js`; deduplicate identical per-`(creditorPartyId, docId)` cents in `evidencePackage.js` and `synthesisInputBuilder.js`. Convert HRK at `1 EUR = 7.53450 HRK` (`currencyConversion.js`) and parse Croatian thousands separators in `asFiniteNumberOrNull`.
3. **Provenance:** `grounding.js` (claim ↔ text), `findingProvenance.js` (`docId`/`sourceEntryIndex`, never filename), `llm_traces`.
4. **Stage 2 Cloyster Investigator & Verification:** `queryClassifier.js` owns query type (`oib | case_number | text`). When `analysisStore` + `runId` are available, **Cloyster** (`cloysterInvestigator.js` + `cloysterTools.js` with 6 SQLite/FTS5/vision tools: `query_facts`, `query_creditor`, `query_diffs`, `fts_search`, `read_chunk`, `inspect_page_vision` `<= 4p/run` with transcript fallback) is the default Stage-2 path on `google/gemini-3.1-flash-lite`, bypassing legacy JS `retrieveEvidence()`. Enforce `MAX_TURNS = 10` (hard `12`), `MAX_TOOL_CALLS_PER_TURN = 4`, `MAX_TOOL_RESULT_CHARS = 6000`, `<= 180k` input tokens, `tool_choice: 'none'` on the final turn, `creditLatch.assertNotTripped()` before every turn, and `$0` FTS5 `searchRunChunks` citation hydration (rejecting placeholder `"none"` `chunkId`s). Keep `verifier.js` evidence pool in lockstep with Stage-2 inputs (Pipe Tables, Croatian prose dates, `[C<N>]` / `chunk_id` anchors) and surface `groundedClaims`/`totalClaims` and `runScorecard` with calm markers.
5. **Testing loop:** follow live smoke runs with post-mortems and offline replay/chaos fixtures (`backend/tests/fixtures/replays/`, `backend/tests/resilience/`, `backend/tests/reasoning/kerumGolden.test.js`, `backend/tests/replays/kerumReplay.test.js`). `test:unit` never hits live services.
6. **Benchmarks measure, they don't mutate:** `backend/bench/` + `/dashboard/bench` (and `$0` `bench_candidates`) run on frozen fixtures behind `approved: true` + `maxCost > 0` and never alter production defaults.

## Knowledge Base

Historical sessions live in [.opencode/kb.db](file:///home/oxioxi/proj/our_chattie/.opencode/kb.db) (29 sessions dated Jan 2026 covering the legacy chat/canvas era — historical archive only, not current court-analysis documentation).
