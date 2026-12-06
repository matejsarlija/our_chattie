# Road to 382 — Engineering Ticket Breakdown (`[R382-001]`–`[R382-020]`)

**Status:** Ready for Wave 0 Execution (`[R382-001]`–`[R382-006]`)  
**Date:** 2026-12-02  
**Authoritative Master Plan:** [road-to-382.md](file:///home/oxioxi/proj/our_chattie/docs/road-to-382.md)  
**Supporting References:**
- [AGENTS.md](file:///home/oxioxi/proj/our_chattie/AGENTS.md) (Repository invariants, UI/WCAG AA & test-lane rules)
- [engineering-learnings.md](file:///home/oxioxi/proj/our_chattie/docs/engineering-learnings.md) (Wire-contract invariants & post-mortems)
- Pre-ticketing codebase audit: [conversation 23873d45](conversation://23873d45-92ed-49b8-be71-491b5caae28c)

---

## Global Engineering Guardrails (Read Before Starting Any Ticket)

1. **Zero Broken Intermediate States:** Every ticket must leave `cd backend && npm run test:unit` (and `cd simple-chat && npm run test:unit && npm run verify:tokens && npm run build` whenever touching frontend files) green before moving on.
2. **Core `AGENTS.md` Invariants:**
   - **100% OpenRouter (`OPENROUTER_API_KEY` only):** No Python/GPU OCR sidecars, ONNX runtimes, Google SDKs, or LangChain SDKs in production.
   - **One SQLite Store (`backend/data/analysis/analysis.db`, `PRAGMA foreign_keys = ON`):** Every new table must carry `run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE` and bump `PRAGMA user_version` cleanly in `sqliteStore.js`.
   - **Payload & SSE Budgets:** Keep `run_artifacts.result_json < 500 KB` (`512,000` bytes) and `runBus` SSE deltas `< 2 KB` (`2,048` bytes) within `ALLOWED_METADATA`.
   - **Prompt Lockstep:** Keep `STATIC_EXTRACTION_SYSTEM_PROMPT` static (`EXTRACTION_SIGNATURE_V5`, guarded by `promptLockstep.test.js` & `promptParity.test.js`); pass lane/section/column hints only via `buildDynamicUserContent`.
   - **Bench Rule:** Benchmarks measure on frozen fixtures behind `approved: true` + `maxCost > 0`; they never silently mutate production defaults.
   - **Offline `test:unit`:** Unit tests never hit live e-Oglasna, Sudski registar, or OpenRouter endpoints.
   - **Load-Bearing — Do Not Delete:** Keep `reasoning/ledger/contextNode.js` and `reasoning/ledger/propertyFlow.js`.
   - **Repo Rules (`.agents/AGENTS.md`):** Never delete files you didn't create; put any one-off helper scripts in `temp/`.

---

## Master Wave & Dependency Map

```text
Wave 0: Provenance, Telemetry & Payload Diet
  [R382-001] docId Unification + Dead Dedup Fix + Checkpoint Scoping
  [R382-002] resolveFactRetrievalChunkIds + Chunk-Relative Offsets + UI Slice Polish
  [R382-003] OCR promptHash Tracing + actualModel + creditLatch Propagation
  [R382-004] verifier.js Pipe-Table & Date Normalization + Strike nextSteps
  [R382-005] result_json < 500 KB Payload Diet + Top-Level Digest/Party Wiring
  [R382-006] Local inspect-run.js SQLite Digest CLI + Wave 0 Offline Gate
      │
      ▼
Wave 1: $0 (x, y) Per-Block Digital Table Parser & Minimal Rule Router
  [R382-007] Minimal Deterministic docLane Router (admin, schedule) + Checkpoint Key
  [R382-008] pdfTableParser.js (Per-Block TABELA I..IV, Rotation, Multi-Tier Headers, Subtotals)
  [R382-009] Header-Prefixed Retrieval Chunks + Non-Destructive ISO 7064 OIB + Fuzzy partyRegistry
  [R382-010] Freeze Kerum Table/Ruling Gold Subset + Unmocked pdfjs-dist Bench Gate
      │
      ▼
Wave 2: Full Two-Stage Triage, Ruling Splitter & Supersession Graph
  [R382-011] Complete 5-Lane Rule Router (noise_attachment Vetoes) + Type-Hinted Prompts
  [R382-012] Croatian [IZREKA]/[OBRAZLOŽENJE] Splitter + Per-Page SimHash Dedup
  [R382-013] proceduralMetadata.js Register-Prefix Fix (4. St-2/2013-747) + Ban Bare-Root Edges
  [R382-014] document_edges, revision_diffs, current_state + 4-Part track_key + amends Patch Reducer
  [R382-015] Wave 2 Offline Replay & LLM Spend Gate (< $0.25 at 100 Entries excl. Cold OCR)
      │
      ▼
Wave 3: Inner Cloyster Investigator, Outer Catalogue UI & 382 Smoke
  [R382-016] openrouterClient.js Tool-Calling (tools/tool_choice, delta.tool_calls, Raw Trace)
  [R382-017] Bounded 8–12 Turn Cloyster Investigator (SQLite/FTS5/Diff Tools + creditLatch + SSE)
  [R382-018] Paginated Outer Catalogue REST Endpoints (/catalog/documents, /revisions, /parties)
  [R382-019] Outer Catalogue UI Facets (Revision Chains/Diffs, Creditor/Property Tables, Design Tokens)
  [R382-020] Live 382-Entry Kerum Smoke Run + Post-Mortem + Offline Replay Fixture
```

---

## Wave 0 — Provenance, Telemetry & Payload Diet (`[R382-001]`–`[R382-006]`)

### `[R382-001]` Unify `computeDocId`, Fix Dead Intra-Run Dedup & Scope Cache Preflight
- **Goal:** Guarantee one identical `docId` across preflight, extraction, chunks, and SQLite, repair broken intra-run dedup, and stop warm preflight from reporting stale checkpoint hits.
- **Files:**
  - Create `backend/court-analysis/utils/docId.js`
  - Modify `backend/court-analysis/extraction/pdfPreflight.js`
  - Modify `backend/court-analysis/extraction/documentAnalyzer.js`
  - Modify `backend/court-analysis/evidencePackage.js`
  - Modify `backend/services/sqliteStore.js`
  - Tests: `backend/tests/pdfPreflight.test.js`, `backend/tests/sqliteStore.test.js`
- **Concrete Changes:**
  1. Extract shared `computeDocId(contentHash, file)` in `utils/docId.js` returning the full 64-char SHA-256 hex digest using uniform `file?.sourceEntryIndex ?? file?.entryIndex ?? ''` (remove `.slice(0, 24)` from `pdfPreflight.js` and `computeStableDocId` duplicate from `documentAnalyzer.js`). Re-export `computeDocId` from `pdfPreflight.js` if existing callers/tests import it.
  2. In `documentAnalyzer.js#L742`, replace the non-existent `preflightDoc?.duplicateOfHash` check with `preflightDoc?.isDuplicate && preflightDoc?.dedupedOfDocId` (resolving against `completedByDocId` / `completedByHash`) so intra-run duplicate files actually skip redundant extraction/OCR cleanly.
  3. In `documentAnalyzer.js#L943`, pass the unified `docId` (not `path.basename(...)`) into `buildAdaptiveSegments` and inspect `evidencePackage.js` / `sqliteStore.js` fallback `docId` chains.
  4. Update `sqliteStore.hasSegmentCheckpointForContentHash(contentHash, { promptHash, schemaVersion })` (plus callers in `pdfPreflight.js`) to filter by active `(prompt_hash, schema_version)`.
- **Acceptance / Verification:**
  - `preflight_json.documents[].docId` matches `sourceDocuments[].docId` and `run_chunks.doc_id` 100%.
  - `pdfPreflight.test.js` and new unit tests confirm intra-run duplicates skip extraction via `isDuplicate`/`dedupedOfDocId` and stale prompt/schema checkpoints do not report `fromCache: true`.
  - `cd backend && npm run test:unit` passes.

### `[R382-002]` Post-Extraction `resolveFactRetrievalChunkIds` & Chunk-Relative `EvidenceDrawer` Offsets
- **Goal:** Eliminate `"Isječak nije dostupan"` (`0 / 9,272` matches) across *every* extraction lane and make `<mark>` quote highlighting work inside `EvidenceDrawer.jsx`.
- **Files:**
  - Create or update `backend/court-analysis/reasoning/retrieval/chunker.js` (or `factChunkResolver.js`)
  - Modify `backend/court-analysis/extraction/documentAnalyzer.js`
  - Modify `backend/court-analysis/extraction/adminFastPath.js` (if needed so `sourceChunkId` resolves cleanly)
  - Modify `simple-chat/src/components/ui/LifecycleTimeline.jsx`
  - Inspect/update `simple-chat/src/components/Dashboard/EvidenceDrawer.jsx` (verify offset contract)
  - Tests: `backend/tests/analysis-agent.chunking.integration.test.js`, `backend/tests/factLedger.test.js`, `simple-chat/src/components/Dashboard/EvidenceDrawer.test.jsx`
- **Concrete Changes:**
  1. Implement `resolveFactRetrievalChunkIds(aiResult, retrievalChunks, fullText, segments)` called in `documentAnalyzer.js` after *every* lane (`LLM`, `adminFastPath`, cached/deduped):
     - Locate each extracted entity/amount/property/event `quote` span `[quoteStart, quoteEnd]` inside `fullText` (bounded by the originating `segment.startIndex..segment.endIndex` when available, with normalized whitespace fallback).
     - Select the `retrievalChunk` with maximum character overlap (falling back to page-range or `retrievalChunks[0]` when `quote` is null/unindexed, e.g. `adminFastPath`).
     - Set `fact.sourceChunkId = chunk.id` (`run_chunks.chunk_id`) and translate `sourceStartIndex` / `sourceEndIndex` to **chunk-relative** character bounds (`0 <= start < end <= chunk.text.length`) so `EvidenceDrawer.jsx`'s `chunk.text.slice(start, end)` succeeds.
  2. Preserve backward compatibility in unit tests that supply synthetic `chunk-before` IDs when `retrievalChunks` isn't invoked, while asserting real `run_chunks.chunk_id` resolution on pipeline/integration runs.
  3. Update `LifecycleTimeline.jsx#L37` so long 64-char SHA-256 `sourceChunkId` hashes render concisely (e.g., short 8-char suffix or friendly `"Izvor"` label) instead of breaking pill layout.
- **Acceptance / Verification:**
  - `100%` of `run_facts.source_chunk_id` values in Kerum replay/integration runs join to `run_chunks.chunk_id`.
  - Frontend test verifies `EvidenceDrawer` renders and highlights the exact quote slice on chunk `2..N` (offset > `1,000` in original document).
  - Backend unit tests + frontend `npm run test:unit && npm run verify:tokens && npm run build` pass.

### `[R382-003]` Fix `ocrRouter.js` `promptHash` Tracing, `actualModel` & `creditLatch` Propagation
- **Goal:** Close the `~$0.82` OCR `llm_traces` gap, stop silent trace failures, record `or-mistral-ocr` accurately, and prevent `HTTP 402` from cascading across raster fallbacks.
- **Files:**
  - Modify `backend/court-analysis/extraction/ocrRouter.js`
  - Modify `backend/court-analysis/extraction/documentAnalyzer.js`
  - Modify `backend/llm/openrouterClient.js`
  - Tests: `backend/tests/ocrRouter.test.js`, `backend/tests/openrouterClient.test.js`
- **Concrete Changes:**
  1. Pass deterministic non-null `promptHash` (e.g., `ocr_mistral_v${OCR_PROMPT_VERSION}`, `ocr_raster_v${OCR_PROMPT_VERSION}`, `ocr_legacy_v${OCR_PROMPT_VERSION}`) in all 3 `createOpenRouterClient` calls inside `ocrRouter.js` (`runMistralOcrWindow`, `runRasterOcrForPages`, `extractTextViaOCR`).
  2. Add a safe fallback in `openrouterClient.js` (`tracePayload.promptHash = promptHash || hashPromptText(messages)`) and replace the silent `catch {}` around `insertLlmTrace` with `logger.warn` so trace DB errors are never swallowed invisibly.
  3. Record `actualModel: 'or-mistral-ocr'` (or plugin identifier) when the `mistral-ocr` file-parser plugin runs instead of attributing OCR calls to `MISTRAL_OCR_HOST_MODEL` (`google/gemini-2.5-flash`).
  4. Pass `creditLatch` from `documentAnalyzer.js` into `transcribeDocumentViaStageT` (`ocrRouter.js`); if `isCreditExhaustedError(err)` occurs in Tier 1/2/3 OCR, trip `creditLatch` and abort further raster escalation immediately.
- **Acceptance / Verification:**
  - `ocrRouter.test.js` with an in-memory SQLite `sqliteStore` verifies `llm_traces` persists `TranscribePage` rows with non-null `prompt_hash`, `byStage.ocr.calls > 0`, and `HTTP 402` trips `creditLatch` without escalating to Gemma/Gemini raster.

### `[R382-004]` Fix `verifier.js` Pipe-Table Grounding & Strike `nextSteps`
- **Goal:** Eliminate false `unverified` findings on aggregate table summaries/Croatian dates and remove generic `"Sljedeći koraci"` prose while preserving backward compatibility and `402` retry UX.
- **Files:**
  - Modify `backend/court-analysis/reasoning/synthesis/verifier.js`
  - Modify `backend/court-analysis/reasoning/synthesis/synthesizer.js`
  - Modify `backend/court-analysis/reasoning/synthesis/fallbackReportBuilder.js`
  - Modify `backend/court-analysis/reasoning/synthesis/schema.js` (keep `nextSteps: []` schema-valid)
  - Modify `backend/services/reportService.js` / UI Callout in `simple-chat/` (for `provider-credits-exhausted` recovery notice)
  - Update affected assertions in backend/frontend tests
- **Concrete Changes:**
  1. In `verifier.js`: include `creditorDigest`, `proceduralOutcomes`, and `reconciliation.conflicts` Pipe Tables in `buildEvidencePool` (matching what `synthesizer.js` injects via `formatRlmPipeTables`).
  2. Update `tryDeterministicVerify` in `verifier.js` to normalize Croatian prose dates (`"2. prosinca 2020."`, `"19. veljače 2025."`) alongside ISO `YYYY-MM-DD` dates (`"2020-12-02"`).
  3. Remove `nextSteps` generation from synthesis prompts and return `nextSteps: []` (keeping the field optional in `schema.js` so historical `analysis.db` runs still validate). Move actionable `HTTP 402` recovery instructions out of `nextSteps` into the UI `partial_reason === 'provider-credits-exhausted'` `Callout` (`POST .../report`).
- **Acceptance / Verification:**
  - Replay test with `2bd7ab2b`-style findings containing Pipe-Table amounts and `"2. prosinca 2020."` / `"19. veljače 2025."` verifies `0` false `unverified` items.
  - All backend (`promptLockstep`, `synthesizer`, `verifier`, `fallbackReportBuilder`, `kerumReplay`, etc.) and frontend (`AnalysisRunDetailPage.test.jsx`) tests pass.

### `[R382-005]` Enforce `< 500 KB` `result_json` Diet & Fix Top-Level Digest/Party Wiring
- **Goal:** Bring `run_artifacts.result_json` well below `512,000` bytes on `100`-entry runs (`2bd7ab2b` was `538,818` bytes) and fix `AnalysisRunDetailPage.jsx` reading top-level `canonicalParties` / `creditorDigest`.
- **Files:**
  - Modify `backend/http/courtAnalysisPayload.js`
  - Modify `simple-chat/src/components/Dashboard/AnalysisRunDetailPage.jsx`
  - Tests: `backend/tests/courtAnalysisPayload.test.js`, `simple-chat/src/components/Dashboard/AnalysisRunDetailPage.test.jsx`
- **Concrete Changes:**
  1. Deduplicate `processedCases[0].analysis` vs `clusterEvidencePackage.sourceDocuments` and `clusterEvidencePackage.coverage` in `courtAnalysisPayload.js` so `163+` document analyses and coverage lists are not persisted twice inside `result_json`.
  2. Cap `clusterEvidencePackage.entries`, `documentLinks`, `partialFiles`, and `failedFiles` arrays in persisted/slimmer `result_json` (retaining exact total counts in `coverage`), with tests simulating `163+` docs and `382+` entries.
  3. Expose/align top-level or consistent `canonicalParties` and `creditorDigest` paths between `courtAnalysisPayload.js` and `AnalysisRunDetailPage.jsx` so UI cards always receive them cleanly.
- **Acceptance / Verification:**
  - `courtAnalysisPayload.test.js` asserts serialized `result_json` for a `163`-doc / `9,272`-fact synthetic `2bd7ab2b`-scale fixture is `< 500 KB` (`< 350 KB` target) and `AnalysisRunDetailPage` reads `canonicalParties` and `creditorDigest` without empty fallbacks.

### `[R382-006]` Local `inspect-run.js` SQLite Digest CLI & Wave 0 Gate
- **Goal:** Provide instant `$0` local observability over `analysis.db` for runs, traces, chunk-ID join rates, and payload sizes, and verify all Wave 0 fixes end-to-end offline.
- **Files:**
  - Create `backend/scripts/inspect-run.js`
  - Tests: `backend/tests/inspectRun.test.js` (or CLI helper unit test)
- **Concrete Changes:**
  1. Build `node backend/scripts/inspect-run.js <runId|--latest> [--db path]` outputting: status/coverage, `result_json` byte size, `run_facts.source_chunk_id` → `run_chunks.chunk_id` join `%`, `llm_traces` cost/call breakdown by stage (incl. `ocr`) & model, `unverified` findings count, and top reconciliation conflicts.
  2. Run `inspect-run.js` against `2bd7ab2b` as a read-only sanity check (confirming it reports the baseline bugs accurately) and run the full Wave 0 test gate (`backend npm run test:unit`, `kerumReplay.test.js`, `simple-chat npm run test:unit && npm run verify:tokens && npm run build`).
- **Acceptance / Verification:**
  - Wave 0 gate passes 100% offline with zero live API calls.

---

## Wave 1 — `$0` `(x, y)` Per-Block Digital Table Parser & Minimal Rule Router (`[R382-007]`–`[R382-010]`)

### `[R382-007]` Minimal Deterministic `docLane` Rule Router + Checkpoint Key Versioning
- **Goal:** Introduce the canonical `docLane` enum (`admin_notice`, `creditor_schedule`, `unclassified_llm`) early so Wave 1 schedules route deterministically without causing Wave 2 checkpoint churn.
- **Files:**
  - Create `backend/court-analysis/extraction/docRouter.js`
  - Modify `backend/court-analysis/utils/docRoles.js`
  - Modify `backend/court-analysis/extraction/pdfPreflight.js`
  - Modify `backend/court-analysis/extraction/documentAnalyzer.js`
  - Tests: `backend/tests/docRouter.test.js`, `backend/tests/documentAnalyzer.test.js`
- **Concrete Changes:**
  1. Export `DOC_LANES` and `ROUTER_VERSION` in `docRouter.js`, initially classifying deterministic `admin_notice` and `creditor_schedule` (`Diobeni popis`, `Tablica ispitanih tražbina`, `Završni račun`, `Popis tražbina`) from `entryTitle`, `fileName`, and Page-1 text signals.
  2. Attach `docLane` to preflight records and include `docLane` + `ROUTER_VERSION` in `buildCheckpointKey` (`documentAnalyzer.js`) and `hasSegmentCheckpointForContentHash` (`sqliteStore.js`).
- **Acceptance / Verification:**
  - Unit tests confirm `docRouter` correctly tags `19:Diobeni popis.pdf` and `19:Završni račun.pdf` as `creditor_schedule` and checkpoint keys change cleanly when `docLane` changes.

### `[R382-008]` `pdfTableParser.js` Inside `workerPool.js` (Per-Block `TABELA I..IV`, Rotation & Totals)
- **Goal:** Parse digital Croatian schedules and composite accounts for `$0` using `pdf.js` geometry without losing Page-1 headers, rotated pages, or narrative prose pages.
- **Files:**
  - Create `backend/court-analysis/extraction/pdfTableParser.js`
  - Modify `backend/court-analysis/extraction/pdfText.js`
  - Modify `backend/court-analysis/extraction/workerPool.js`
  - Modify `backend/court-analysis/extraction/documentAnalyzer.js`
  - Modify `backend/court-analysis/reasoning/schema/extractionSchema.js`
  - Modify `backend/court-analysis/reasoning/synthesis/synthesisInputBuilder.js`
  - Tests: `backend/tests/pdfTableParser.test.js` (importing unmocked `pdfjs-dist/legacy/build/pdf.js`)
- **Concrete Changes:**
  1. Inside the single `workerPool.js` / `pdfText.js` `pdf.js` pass, preserve compact viewport-normalized span geometry (`page.getViewport({ scale: 1 })` + `pdfjsLib.Util.transform(viewport.transform, item.transform)`) for digital schedule candidates so `/Rotate 90|270` and CTM-skewed tables normalize identically and PDFs are parsed once.
  2. Implement a **per-page / per-table-block (`TABELA I..IV`) state machine** in `pdfTableParser.js`:
     - Cluster spans by `y` (handling multi-line wrapped creditor names/addresses) and detect multi-tier stacked column headers (`2–7` header `y`-clusters above data rows), flattening parent + child labels + currency (`HRK` vs `EUR` vs `%`).
     - Handle composite PDFs (`19:Završni račun.pdf` Pages `1, 6–8, 35, 38–39` narrative + `Tabela I` property liquidations + `Tabele II–III` lawsuit tables + `Tabela IV` final account; `19:Diobeni popis.pdf` Page-1 prose above `TABELA I`) by emitting deterministic `tableRows[]` / `propertyFlow[]` / `proceduralEvents[]` for structured grid blocks while returning remaining narrative prose pages to standard `ExtractProseChunk` LLM segments.
     - Fallback rule: if `< 70%` of candidate data rows in a table block align to detected column `x`-bands, fall back that block to `ExtractTableChunk` LLM with injected header context.
  3. Tag `UKUPNO`, `Sveukupno`, and rank total rows as `rowKind: 'subtotal' | 'total'`. Update `expandTableRows` (`extractionSchema.js`) to map those to `amountRole: 'total'` instead of `'line_item'`, and filter `entry.amountRole !== 'total'` in `buildCreditorDigest` (`synthesisInputBuilder.js`).
- **Acceptance / Verification:**
  - Unmocked `pdfTableParser.test.js` extracts all `201` creditor rows from local `19:Diobeni popis.pdf` matching exact `732.156.185,01 HRK` / `97.173.825,07 EUR` / `1.200.000,00 EUR` totals with `0` `UKUPNO` creditor rows and preserves Page-1 narrative prose + `Tabele I–IV` boundaries on `19:Završni račun.pdf`.

### `[R382-009]` Header-Prefixed Retrieval Chunks, Non-Destructive ISO 7064 OIB & Fuzzy `partyRegistry`
- **Goal:** Ensure `$0` table rows ground 100%, render cleanly in `EvidenceDrawer`, retain court-typo creditor rows safely, and stop name variants (`INA dd` vs `INA - Industrija nafte d.d.`) from colliding.
- **Files:**
  - Modify `backend/court-analysis/reasoning/retrieval/chunker.js`
  - Modify `backend/court-analysis/extraction/pdfTableParser.js`
  - Create `backend/court-analysis/utils/oibValidator.js` (ISO 7064 MOD 11, 10)
  - Modify `backend/court-analysis/reasoning/ledger/partyRegistry.js`
  - Tests: `backend/tests/oibValidator.test.js`, `backend/tests/partyRegistry.test.js`, `backend/tests/grounding.test.js`
- **Concrete Changes:**
  1. Emit header-prefixed table text for `pdfTableParser` pages so `buildRetrievalChunks` creates `15–20`-row (`~1,200–1,800`-char) chunks never splitting mid-row or crossing `TABELA` blocks, and emit row-aligned `extraction.text` matching `row.quote` verbatim so `grounding.js` (`isDocumentPartyGrounded`) passes `100%` and `[R382-002]` chunk-relative `EvidenceDrawer` highlights work seamlessly.
  2. Add ISO 7064 (MOD 11, 10) OIB validation: on invalid OIBs (e.g., 10-digit truncated OIBs in `Diobeni popis` rows `198`, `200`), set `oib: null` (`oibInvalid: rawDigits`) while **preserving the creditor name and amount row**.
  3. Upgrade `partyRegistry.js` to combine OIB blocking with normalized token-sort / trigram similarity (merging corporate suffix/punctuation variants deterministically).
- **Acceptance / Verification:**
  - `grounding.test.js` confirms 100% grounding on `pdfTableParser` output; `oibValidator.test.js` preserves rows `198` & `200` with `oib: null`; `partyRegistry.test.js` merges `INA dd` / `INA d.d.` / `INA - Industrija nafte d.d.` without merging distinct entities.

### `[R382-010]` Freeze Kerum Table/Ruling Gold Subset & Run Wave 1 Bench Gate
- **Goal:** Establish an offline, repeatable Bench quality & conflict gate before Wave 2 triage ships.
- **Files:**
  - Create/update frozen fixture manifest under `backend/bench/` + `backend/tests/fixtures/` (respecting `corpus.js` without mutating production defaults)
  - Create `backend/tests/benchWave1Gate.test.js`
- **Concrete Changes:**
  1. Register the frozen local Kerum table/ruling gold subset (`19:Diobeni popis.pdf`, `19:Završni račun.pdf`, `19:Prilog ... Iznosi tražbina`, `186:Rješenje - utvrđene i osporene tražbine.pdf` from `backend/tests/fixtures/real-documents/66124057408/`) in `backend/bench/` via static fixture support without altering production defaults.
  2. Measure and assert Wave 1 gate offline: Field F1 `>= 0.95`, non-destructive OIB precision `>= 0.99`, `>= 80%` drop in table-induced reconciliation conflicts vs. baseline flat-text extraction, and `$0` LLM spend on deterministic digital table blocks.
- **Acceptance / Verification:**
  - `cd backend && npm run test:unit` + `benchWave1Gate.test.js` pass 100% offline.

---

## Wave 2 — Full Two-Stage Triage, Ruling Splitter & Supersession Graph (`[R382-011]`–`[R382-015]`)

### `[R382-011]` Complete 5-Lane Rule Router (`noise_attachment` Hard Vetoes) + Type-Hinted Prompts
- **Goal:** Stop burning OCR/LLM tokens on true noise attachments while protecting vital filings (`tabularna izjava`, `oglas o prodaji`), and pass document-type hints in `buildDynamicUserContent` without busting OpenRouter system-prompt prefix caching.
- **Files:**
  - Modify `backend/court-analysis/extraction/docRouter.js`
  - Modify `backend/court-analysis/extraction/prompts.js`
  - Modify `backend/court-analysis/extraction/documentAnalyzer.js`
  - Tests: `backend/tests/docRouter.test.js`, `backend/tests/promptLockstep.test.js`, `backend/tests/promptParity.test.js`
- **Concrete Changes:**
  1. Expand `docRouter.js` to all 5 lanes (`noise_attachment`, `admin_notice`, `creditor_schedule`, `court_ruling`, `contract_or_substantive_filing`). Enforce all `noise_attachment` **hard vetoes**: `pageCount <= 2`, zero substantive legal/asset cues (`tabularn`, `ugovor`, `ustup`, `cesij`, `nekretnin`, `dražb`, `prodaj`, `rješenj`, `presud`, `zaključ`, `diob`, `tražbin`, `izvod`, `račun`, `izvješć`, `prigovor`, `žalb`), never skip `oglas o prodaji nekretnine` or `tabularna izjava`, and record skipped items in coverage as `reasonCode: 'skipped-noise'` (never `failed`). *(Note: Defer Colab TF-IDF weights unless Kerum 382 evaluation falls `< 95%` accuracy.)*
  2. Extend `buildDynamicUserContent` (`prompts.js`) with optional `{ docLane, fileName, tableBlockType, columnContext, sectionHint }` while keeping `STATIC_EXTRACTION_SYSTEM_PROMPT` byte-for-byte identical (`EXTRACTION_SIGNATURE_V5`). Fix the pre-existing positional-arg bug noted at `promptLockstep.test.js#L25` if verified during implementation.
- **Acceptance / Verification:**
  - `promptLockstep.test.js` & `promptParity.test.js` pass; `docRouter.test.js` passes `0` false-positive skips on `tabularna izjava`, `oglas o prodaji`, `kerum.pdf`, `32139680.docx`, and multi-page `punomoć + cesija` PDFs.

### `[R382-012]` Croatian `[IZREKA]`/`[OBRAZLOŽENJE]` Ruling Splitter + Per-Page `SimHash` Dedup
- **Goal:** Stop prior-case citations inside `Obrazloženje` from polluting active `decisionOutcome` / `citedFilingReferences`, keep short `[IZREKA]` chunks searchable, and skip redundant OCR/extraction on `>95%` re-filed pages.
- **Files:**
  - Create `backend/court-analysis/extraction/rulingSplitter.js`
  - Create `backend/court-analysis/extraction/pageSimHash.js`
  - Modify `backend/court-analysis/reasoning/retrieval/chunker.js`
  - Modify `backend/court-analysis/extraction/documentAnalyzer.js`
  - Modify `backend/court-analysis/extraction/ocrRouter.js`
  - Tests: `backend/tests/rulingSplitter.test.js`, `backend/tests/pageSimHash.test.js`
- **Concrete Changes:**
  1. Build `rulingSplitter.js` for Lane 4 (`court_ruling`): tag `[ZAGLAVLJE]`, `[IZREKA]` (before `Obrazloženje`), `[OBRAZLOŽENJE]`, and strip trailing `Uputa o pravnom lijeku` boilerplate. Preserve `decisionOutcome` primacy from `[IZREKA]`.
  2. Update `chunker.js` to force a clean boundary between `[IZREKA]` and `[OBRAZLOŽENJE]` and allow `RETRIEVAL_MIN_CHUNK_CHARS = 40` for `[IZREKA]`-prefixed blocks so concise 1-sentence dispositions are never dropped.
  3. Implement 64-bit `SimHash` fingerprinting per page (`> 95%` Hamming similarity threshold) to skip redundant extraction/OCR on re-filed duplicate schedule pages while surfacing page-overlap metrics to Wave 2 supersession edge discovery.
- **Acceptance / Verification:**
  - Unit tests prove cited adverse rulings in `Obrazloženje` do not override `IZREKA` outcomes, short 50-char `[IZREKA]` chunks survive `buildRetrievalChunks`, and `>95%` identical re-filed pages are deduplicated.

### `[R382-013]` Fix `proceduralMetadata.js` Register Prefixes & Ban Bare-Root Graph Joins
- **Goal:** Prevent `4. St-2/2013-747` from collapsing into `St-2/2013-747` and enforce the `AGENTS.md` rule against joining facts or building DAG edges on bare root case numbers (`St-2/2013`).
- **Files:**
  - Modify `backend/court-analysis/utils/proceduralMetadata.js`
  - Inspect/verify callers in `backend/court-analysis/reasoning/caseContextBuilder.js` & `citationGraph.js`
  - Tests: `backend/tests/proceduralMetadata.test.js`
- **Concrete Changes:**
  1. Update `CASE_REFERENCE_PATTERN` / `normalizeFilingReference` in `proceduralMetadata.js` to retain leading register prefixes (`4. St-2/2013-747` → `4 St-2/2013-747`, `64 Pž -1651/2021-2` → `64 Pž-1651/2021-2`).
  2. Export a strict `isSubnumberedFilingReference(ref)` guard (`-\d+$`) so graph/edge builders reject bare root case numbers (`St-2/2013`).
- **Acceptance / Verification:**
  - `proceduralMetadata.test.js` verifies `4. St-2/2013-747 !== St-2/2013-747` and bare root refs never emit graph edges.

### `[R382-014]` SQLite Supersession Graph (`document_edges`, `revision_diffs`, `current_state`) & Patch Reducer
- **Goal:** Model cumulative bankruptcy state across time so superseded schedule drafts (`1.23%` vs `1.20%`) produce crisp `revision_diffs` instead of reconciliation conflicts while retaining 100% historical metadata.
- **Files:**
  - Modify `backend/services/sqliteStore.js` (schema migration + `PRAGMA user_version` bump)
  - Create `backend/court-analysis/reasoning/ledger/supersessionGraph.js`
  - Modify `backend/court-analysis/reasoning/reconciliation.js`
  - Modify `backend/court-analysis/pipeline.js`
  - Tests: `backend/tests/supersessionGraph.test.js`, `backend/tests/sqliteCascadeAndCrash.test.js`
- **Concrete Changes:**
  1. Add `run_documents`, `document_edges`, `revision_diffs`, and `current_state` tables in `sqliteStore.js`, each with `run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE`, bumping `PRAGMA user_version`.
  2. Implement deterministic `$0` track assignment (`4-part track_key` separating `djelomicna_1 | djelomicna_2 | zavrsna | naknadna`, `I_visi_red | II_visi_red | nizi_red`, `posebno_ispitno_rociste:<date>`, per-parcel `razlucno_namirenje:<ko_zkul>`, and `odluka:<prefixed_subnumber>`).
  3. Build `supersessionGraph.js` reducer: `supersedes` performs wholesale snapshot replacement on a track; `amends` (*ispravak*) applies row/rate **patch overlays** onto its base snapshot; `appeals` / `overturns` / `upholds` update ruling procedural finality. Compute `current_state` (Active Frontier) and `revision_diffs` (added/removed/ceded creditors, `%` & EUR deltas).
  4. Restrict `reconciliation.js` cross-filing conflict checks to Active Frontier heads (plus contemporaneous same-period tracks) so superseded drafts produce `revision_diffs`, not false conflicts.
- **Acceptance / Verification:**
  - `supersessionGraph.test.js` verifies: `2. djelomična dioba` (2025) does not overwrite `1. djelomična dioba` (2020); a 1-page `amends` (*ispravak* `1.23%` → `1.20%`) preserves all 201 base creditors; `sqliteCascadeAndCrash.test.js` passes.

### `[R382-015]` Wave 2 Offline Replay & LLM Spend Gate
- **Goal:** Verify triage safety, supersession diffing, and `< $0.25` LLM spend (at 100-entry scale, excluding one-time cold OCR fees) before building Wave 3 Cloyster.
- **Files:**
  - Modify/add replay fixture tests under `backend/tests/replays/` & `backend/tests/reasoning/kerumReplay.test.js`
- **Concrete Changes:**
  1. Replay `2bd7ab2b`-scale fixture through Wave 0–2 stages offline: assert `0` false-positive `noise_attachment` drops, `1.23%` vs `1.20%` `Diobeni popis` emits a `revision_diff` instead of a conflict, and verify projected/measured LLM extraction + synthesis cost `< $0.25` at 100 entries (clearly itemized separately from `$0.002/p` cold OCR fees).
- **Acceptance / Verification:**
  - `cd backend && npm run test:unit` + `kerumReplay.test.js` pass 100% offline.

---

## Wave 3 — Inner Cloyster Investigator, Outer Catalogue UI & 382 Smoke (`[R382-016]`–`[R382-020]`)

### `[R382-016]` OpenRouter Tool-Calling & Raw `tool_calls` Tracing in `openrouterClient.js`
- **Goal:** Enable streamed OpenRouter function/tool calling with mandatory raw trace capture before JSON parsing.
- **Files:**
  - Modify `backend/llm/openrouterClient.js`
  - Modify `backend/llm/taskRouter.js`
  - Modify `backend/llm/usage.js` (`InvestigateCase` → `synthesis` stage mapping)
  - Tests: `backend/tests/openrouterClient.test.js`, `backend/tests/taskRouter.test.js`
- **Concrete Changes:**
  1. Extend `openrouterClient.js` request payload serialization for `tools` and `tool_choice`.
  2. Extend `consumeSseResponse` in `openrouterClient.js` to accumulate streamed `delta.tool_calls` (multi-chunk `index`, `id`, `function.name`, `function.arguments`).
  3. Persist raw `tool_calls` JSON into `llm_traces.raw_response` before `JSON.parse` of tool arguments, preserving non-null `promptHash` and `usage` telemetry.
- **Acceptance / Verification:**
  - `openrouterClient.test.js` verifies multi-chunk streamed `delta.tool_calls` reconstruction, `llm_traces` capture prior to parse, and backward compatibility with existing non-tool calls.

### `[R382-017]` Bounded 8–12 Turn Cloyster Investigator (`synthesizer` v2)
- **Goal:** Eliminate the `150`-claim truncation bottleneck with a bounded pull-based investigator reading SQLite `current_state`, `revision_diffs`, `run_facts`, and FTS5 `run_chunks`.
- **Files:**
  - Create `backend/court-analysis/reasoning/synthesis/cloysterInvestigator.js` (and tool registry)
  - Modify `backend/court-analysis/reasoning/synthesis/synthesizer.js`
  - Modify `backend/court-analysis/pipeline.js`
  - Modify `backend/http/reportRetry.js` (ensure `POST .../report` invokes Cloyster cleanly on SQLite tables)
  - Tests: `backend/tests/cloysterInvestigator.test.js`, `backend/tests/resilience/`
- **Concrete Changes:**
  1. Implement bounded investigator loop: starts from compact `~15–25 KB` Case Brief (`current_state` + `revision_diffs` + open appeals + phase summary), enforces `MAX_TURNS = 10` (hard `12`), `MAX_TOOL_CALLS_PER_TURN = 4`, `MAX_TOOL_RESULT_CHARS = 6000`, `<= 180,000` input tokens, disabling tools (`tool_choice: 'none'`) on the final turn.
  2. Expose read-only SQLite tools (`query_facts`, `query_creditor`, `query_diffs`, `fts_search`, `read_chunk`) plus `inspect_page_vision(doc_id, page)` hard-capped at `<= 4` pages/run (and degrading gracefully to `{ available: false, fallbackTranscript }` on post-cleanup `POST .../report` retries).
  3. Enforce `creditLatch.assertNotTripped()` before every turn; if `HTTP 402` trips mid-loop, preserve Turns `1..k-1` traces & SQLite Outer Catalogue, build `$0` fallback report seeded from `current_state` + `revision_diffs`, and return `status: 'partial'`, `partial_reason: 'provider-credits-exhausted'`.
  4. Emit `< 300`-byte `step: 'reasoning'` SSE progress deltas strictly via `runBus` whitelisted `ALLOWED_METADATA` keys, and output findings citing real `run_chunks.chunk_id` anchors directly.
- **Acceptance / Verification:**
  - Unit & chaos resilience tests verify turn cap, `<= 4` vision page cap, `/report` post-cleanup fallback, mid-loop `HTTP 402` graceful degradation, `< 2 KB` SSE events, and `100%` valid `chunk_id` citations.

### `[R382-018]` Paginated Outer Catalogue SQLite REST Endpoints
- **Goal:** Serve the complete `382+`-entry Outer Catalogue without bloating `run_artifacts.result_json`.
- **Files:**
  - Modify `backend/routes/analysisRuns.js`
  - Modify `backend/services/sqliteStore.js`
  - Tests: `backend/tests/analysisRunsRouter.test.js`
- **Concrete Changes:**
  1. Add paginated, filterable endpoints under `/api/analysis/runs/:id/`:
     - `GET /catalog/documents` (`run_documents`: filter by `docLane`, `isActiveHead`, `search`, paginated).
     - `GET /revisions` (`document_edges` + `revision_diffs` chains/deltas).
     - `GET /parties` (full `canonical_parties` directory beyond top-60 summary, with OIB, aliases, roles, active claim totals).
  2. Support `?activeOnly=true` / `is_active_frontier` filtering on existing `GET /facts`.
- **Acceptance / Verification:**
  - Router tests verify pagination, filters, empty/missing run `404` handling, and `ON DELETE CASCADE` cleanup.

### `[R382-019]` Outer Catalogue UI Facets (Revision Chains, Full Entities/Property & Evidence Drawer)
- **Goal:** Surface Revision Chains/Diffs and the full 382-entry catalogue in `simple-chat/` adhering strictly to `AGENTS.md` WCAG AA & design token rules.
- **Files:**
  - Create/update hooks in `simple-chat/src/hooks/` (`useRunRevisions.js`, `useRunCatalog.js`, `useRunParties.js`)
  - Update `simple-chat/src/lib/apiClient.js`
  - Create/update components in `simple-chat/src/components/Dashboard/` using `src/components/ui/` primitives (`Card`, `Badge`, `StatusBadge`, `Tabs`, `Input`, `Sheet`/`Dialog`)
  - Tests: component & hook Vitest specs
- **Concrete Changes:**
  1. Wire paginated `/catalog/documents`, `/revisions`, `/parties`, and `activeOnly` `/facts` views with distinct loading, empty, error, and populated states.
  2. Render Revision Chains & `revision_diffs` badges calmly (e.g., `1,23% → 1,20%` delta marker) and React-key every document/revision/party list strictly by `docId` / canonical ID (never filename).
  3. Keep clickable `EvidenceDrawer` citations working across findings, facts, and revision diffs.
- **Acceptance / Verification:**
  - `cd simple-chat && npm run test:unit && npm run verify:tokens && npm run build` passes with zero token violations.

### `[R382-020]` Live 382-Entry Kerum Smoke Run, Post-Mortem & Replay Fixture
- **Goal:** Prove the full `382+`-entry catalog end-to-end on real Kerum (`OIB: 66124057408`) under `full` scan depth and lock regressions with offline replay fixtures.
- **Files:**
  - Create offline replay/regression fixture from sanitized run output under `backend/tests/fixtures/replays/`
  - Update `docs/` / post-mortem record if needed
- **Concrete Changes:**
  1. Run live `full` scan depth analysis on OIB `66124057408` (`382+` entries) and audit with `node backend/scripts/inspect-run.js <runId>`.
  2. Verify every hard gate: **LLM extraction + synthesis spend `< $0.65`** (warm-OCR `$0.25–$0.55`, cold OCR itemized separately at `~$0.002/p`), `0` `150`-claim truncation, `100%` `run_facts.source_chunk_id` → `run_chunks.chunk_id` resolution, `0` false-positive `noise_attachment` drops, `0` false revision conflicts on `Diobeni popis`, `result_json < 500 KB`, and working UI exploration across all 5 tabs.
  3. Capture sanitized offline replay fixture & regression test in `backend/tests/`.
- **Acceptance / Verification:**
  - Full live smoke metrics recorded and offline `backend` + `simple-chat` test suites green.
