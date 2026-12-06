# Road to 382: Full Case Catalog Architecture Plan

**Status:** Ready for Wave 0–3 Ticket Breakdown (Audited against live codebase & Kerum PDFs in [conversation 23873d45](conversation://23873d45-92ed-49b8-be71-491b5caae28c))  
**Target:** Scale holistically from the `100`-entry pipeline to the full `382+` entry case catalog (reference case: Kerum d.o.o., `OIB: 66124057408`, `St-2/2013` / `4 St-2/2013`), keeping **LLM extraction + synthesis spend `< $0.65`** (`< $0.25` at `100` entries; warm-OCR runs `$0.25–$0.55`), plus **one-time cold `or-mistral-ocr` fees** (`~$0.002/scanned page`, `$0` on warm `ocr_transcripts` cache), `0` arbitrary `150`-claim truncation, `< 500 KB` `run_artifacts.result_json`, `100%` clickable quote-in-context provenance, and zero false revision conflicts.  
**Supersedes / Merges:** [road-to-full-catalog-document-pipeline.md](file:///home/oxioxi/proj/our_chattie/docs/road-to-full-catalog-document-pipeline.md) (ingestion, triage & `$0` ETL) + Two-Layer Case Ontology & Bi-Temporal Supersession Graph (reasoning, synthesis & catalog UI).

---

## 1. Baseline Forensics (`2bd7ab2b`) & Code-Verified Gaps

In the latest `100`-entry production run (`2bd7ab2b-73b5-4e55-9a22-d559f6a4e07c`), the pipeline processed `163/163` documents (`146` PDFs: `100` digital, `41` scanned, `4` hybrid + routine/fast-path items) in `43 min` (cold) for `$1.8567` total (`$1.0085` on `586` `ExtractTableChunk` + `42` `FieldRepair` calls), producing `5,985 / 6,028` grounded claims, `9,272` `run_facts`, and a `538,818`-byte `result_json` artifact.

Auditing that run, the live source code, and real Kerum PDFs (`19:Diobeni popis.pdf`, `19:Završni račun.pdf`, `text-kerum.csv`) establishes one non-negotiable baseline fact:
- **OCR is NOT our bottleneck:** `or-mistral-ocr` succeeded on `45/45` scanned/hybrid documents (`344` pages) at `~$0.002/page`, and `100/146` PDFs already contain embedded digital text. **Do not** introduce a live Python/GPU OCR sidecar (Docling / PP-StructureV3) into production right now.

Instead, cost, missing evidence, and noise come from **five proven bugs** and **two structural bottlenecks**:

### A. Five Proven Bugs (Must Close in Wave 0)
1. **Broken provenance (`0 / 9,272` matches → `"Isječak nije dostupan"` + broken offsets):**  
   `pipeline.js` populates `run_chunks` with SHA-256 `chunk.id` values from `buildRetrievalChunks` (`backend/court-analysis/reasoning/retrieval/chunker.js`), whereas `factLedger.js` stores Stage A's adaptive segment IDs (`"Diobeni popis.pdf:table-1"`) in `run_facts.source_chunk_id` (and `adminFastPath.js` emits `sourceChunkId: null`). Additionally, `fact.sourceStartIndex` / `sourceEndIndex` are document-global offsets, whereas `EvidenceDrawer.jsx` slices `chunk.text.slice(start, end)` (`end <= chunk.text.length`).  
   **Fix:** Resolve every extracted fact across **all** lanes (LLM, `adminFastPath`, `pdfTableParser`) to its overlapping `run_chunks.chunk_id` via deterministic quote-span lookup (`resolveFactRetrievalChunkIds`), translate `sourceStartIndex`/`sourceEndIndex` to **chunk-relative** offsets so `EvidenceDrawer.jsx` highlights the exact quote, and truncate/format `sourceChunkId` cleanly in `LifecycleTimeline.jsx`.
2. **Untraced OCR spend + missing `creditLatch` propagation:**  
   `ocrRouter.js` (`runMistralOcrWindow`, `runRasterOcrForPages`, `extractTextViaOCR`) already calls `createOpenRouterClient`, **but omits `promptHash`**. Because `sqliteStore.js` enforces `prompt_hash TEXT NOT NULL` on `llm_traces`, `insertLlmTrace` throws `SQLITE_CONSTRAINT_NOTNULL` and `openrouterClient.js#L417` silently swallows the error in `catch {}` — leaving `0` OCR rows in `llm_traces` and `byStage.ocr.calls = 0` (`~$0.82` invisible). Furthermore, `documentAnalyzer.js` does not pass `creditLatch` into `ocrRouter.js` (so an `HTTP 402` cascades through Gemma + Gemini raster instead of tripping immediately), and `or-mistral-ocr` logs `MISTRAL_OCR_HOST_MODEL` (`google/gemini-2.5-flash`) instead of `or-mistral-ocr`.  
   **Fix:** Pass explicit `promptHash` in all 3 `ocrRouter.js` callers, add a non-null `promptHash` fallback + `logger.warn` on trace insert failure in `openrouterClient.js`, propagate `creditLatch` into `ocrRouter.js` on `HTTP 402`, and record `actualModel: 'or-mistral-ocr'` when the `mistral-ocr` file-parser plugin runs.
3. **False `unverified` findings in `verifier.js` + `nextSteps` slop:**  
   `verifier.js` flagged valid findings in `2bd7ab2b` because (a) `buildEvidencePool` omits the `creditorDigest`, `proceduralOutcomes`, and `reconciliation.conflicts` Pipe Tables shown to `synthesizer.js`, and (b) `tryDeterministicVerify` compares ISO `YYYY-MM-DD` strings literally against Croatian prose dates (`"2. prosinca 2020."`). Meanwhile, `"Sljedeći koraci"` (`nextSteps`) generates generic boilerplate.  
   **Fix:** Include the Pipe-Table blocks in `verifier.js` `buildEvidencePool` and normalize Croatian prose dates in `tryDeterministicVerify`. Keep `report.nextSteps` as `[]` in `schema.js` for persisted-run backward compatibility (`composeOverviewMarkdown` and `AnalysisCaseBrief` already hide empty arrays), while moving `fallbackReportBuilder` `402` retry guidance into the UI fallback `Callout`.
4. **`docId` mismatch + dead intra-run dedup + stale warm-cache preflight:**  
   `pdfPreflight.js` truncates `computeDocId()` to `.slice(0, 24)` (`fallbackIndex` when null), while `documentAnalyzer.js` keeps full 64-char hex in `computeStableDocId` (and passes `path.basename` instead of `docId` into `buildAdaptiveSegments`). Worse, `documentAnalyzer.js#L742` checks `preflightDoc?.duplicateOfHash`, which does not exist (`pdfPreflight.js` sets `{ isDuplicate: true, dedupedOfDocId }`), making intra-run preflight dedup dead code. Finally, `hasSegmentCheckpointForContentHash` in `sqliteStore.js` queries `WHERE content_hash = ?` without scoping to active `(prompt_hash, schema_version)`.  
   **Fix:** Extract one shared `computeDocId` helper (`64`-char SHA-256 hex, uniform `sourceEntryIndex ?? ''`), fix the `isDuplicate`/`dedupedOfDocId` check in `documentAnalyzer.js#L742`, pass `docId` into `buildAdaptiveSegments`, and scope `hasSegmentCheckpointForContentHash` to active `(prompt_hash, schema_version)` (plus `docLane`/`ROUTER_VERSION` once Wave 1+ lands).
5. **Payload budget (`< 500 KB`) already violated (`538,818` bytes at `100` entries) + broken UI top-level keys:**  
   `result_json` in `2bd7ab2b` is already `26 KB` over `512,000` bytes because `processedCases[0].analysis` (`76 KB`) duplicates `pkg.sourceDocuments` (`89 KB`) and `pkg.coverage` (`30 KB`), and `pkg.entries` / `pkg.documentLinks` are not capped in length. In addition, `AnalysisRunDetailPage.jsx` reads top-level `parsedResult?.canonicalParties` / `creditorDigest`, while `courtAnalysisPayload.js` nests both inside `clusterEvidencePackage` and strips `report.meta.creditorDigest`.  
   **Fix (Wave 0):** Deduplicate `processedCases[0].analysis` vs `pkg.sourceDocuments`/`pkg.coverage`, cap `entries`/`documentLinks` arrays in `result_json`, and align `canonicalParties`/`creditorDigest` wiring between `courtAnalysisPayload.js` and `AnalysisRunDetailPage.jsx`.

### B. Two Structural Bottlenecks
1. **Flattened digital PDF tables (`586` `ExtractTableChunk` + `42` `FieldRepair` calls = `$1.0085`):**  
   `pdf.js` flattens digital schedules into `~3,500`-char windows (`table-1..table-N`), stripping Page-1 headers on Pages `2..N` (`1. Nina Gruica 84599538591 Rendićeva 15, Split 18.617,45 18.617,45 100 18.617,45`). `glm-5.3-flash` must guess HRK vs. EUR and recognized claim vs. dividend payout, creating false reconciliation conflicts and `UKUPNO` total-row pollution.
2. **Untyped extraction + flattened time + fixed `150`-claim synthesis ceiling:**  
   Every non-fast-path document gets identical untyped `buildDynamicUserContent` in `prompts.js`. Downstream, v1 flattens 13 years of revisions (`2013–2026`), turning a corrected `Diobeni popis` (`1.23%` → `1.20%`) into `168` false revision conflicts, and truncates synthesis to `150` chronological `spreadItems` slots.

---

## 2. Core Two-Layer Case Ontology

To scale to all `382+` entries without losing historical detail or truncating the narrative, split the system into two coupled layers backed by `backend/data/analysis/analysis.db`:

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  OUTER LAYER: "The Full Catalogue" (All 382+ Entries, $0–Low Cost)      │
│  ─────────────────────────────────────────────────────────────────────  │
│  • Plane A: Immutable log of every entry, doc, party, judge, OIB,       │
│    parcel (k.č./zk.ul.), table row, and FTS5 chunk (SQLite tables)      │
│  • Two-Stage Triage + $0 pdf.js (x, y) per-table-block digital parser   │
│  • Plane B + C: Supersession Graph (document_edges), Revision Diffs     │
│    (revision_diffs), and Materialized Active Frontier (current_state)   │
│  • UI + REST Surface: /catalog/documents, /revisions, /parties, /facts, │
│    /chunks (FTS5 search + working chunk-relative EvidenceDrawer)        │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   │  SQLite + Bounded Tool Pull
                                   ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  INNER LAYER: "The Cloyster" (Bounded Investigator Agent, No 150 Cap)   │
│  ─────────────────────────────────────────────────────────────────────  │
│  • Starts from a compact Case Brief (~15–25 KB): Active Frontier +      │
│    Revision Diffs + Open Appeals + Phase Summary                        │
│  • Pulls deeper evidence on demand (8–12 turn budget) via SQLite tools: │
│    query_facts, query_creditor, query_diffs, fts_search,                │
│    read_chunk(chunk_id | doc_id, page), inspect_page_vision(doc_id, p)  │
│  • Outputs: Situational legal report citing real run_chunks.chunk_id    │
│    anchors. No 150-claim cap. No "Sljedeći koraci" (`nextSteps`) slop.  │
└─────────────────────────────────────────────────────────────────────────┘
```

### Why This Eliminates the `150`-Claim Ceiling Permanently
The `150`-claim cap only existed because v1 tried to **push** raw extracted rows into a single prompt. In the two-layer model:
- The **Outer Layer** stores `100%` of extracted rows across all `382+` entries in SQLite (`run_documents`, `run_facts`, `run_chunks`, `document_edges`, `revision_diffs`, `current_state`), partitioned by track and revision, served via paginated REST endpoints so `result_json` stays `< 500 KB` (`<= 250 KB` target).
- The **Inner Layer ("Cloyster")** sees the materialized **Active Frontier** and pulls targeted records on demand when an appeal, large creditor, cession, or revision diff warrants investigation.

---

## 3. Event-Sourced Bi-Temporal Supersession Graph

Bankruptcy (`St-2/2013` / `4 St-2/2013`) is a cumulative state machine, not a flat bag of contemporaneous facts. Newer filings supersede or amend older drafts, yet **older versions must remain intact** because they carry unique judges, historical creditors, settled claims, ceded assets, and property records.

Model this across **three coupled planes** inside `analysis.db` (every new table includes `run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE` and bumps `PRAGMA user_version` cleanly in `sqliteStore.js`):

1. **Plane A — Immutable Append-Only Document & Fact Log (Never Discard History):**  
   Every entry and attachment keeps its unified 64-char `doc_id`, `entry_date`, `case_number` (with register prefix intact), `court`, `judge`, `doc_kind`, `track_key`, and extracted entities/facts.
2. **Plane B — Supersession & Procedural Graph (`document_edges`):**  
   Link documents with typed, directional edges:
   - `supersedes` (*novi / dopunjeni popis, nova dioba*) — **wholesale snapshot replacement**: newer snapshot replaces older snapshot as the active track head.
   - `amends` (*ispravak rješenja / popisa*) — **patch-overlay semantics**: a 1–2 page *ispravak* overlays only modified `(claimRegistryNumber | canonicalPartyId)` rows or global header payout rates onto its base snapshot (`base_doc_id` + `patch_doc_id`s), retaining unamended base rows rather than wiping out the other 200 creditors.
   - `appeals` (*žalba*) — marks target ruling `under_appeal` (not final).
   - `overturns` (*preinačuje / ukida (VTSRH)*) — appellate ruling invalidates/remands lower ruling.
   - `upholds` (*potvrđuje (VTSRH)*) — locks lower ruling as `final` (*pravomoćno*).

   **Register-Prefix & Bare-Root Safety Guard (`proceduralMetadata.js`):**  
   Fix `CASE_REFERENCE_PATTERN` / `normalizeFilingReference` in `backend/court-analysis/utils/proceduralMetadata.js` so leading register prefixes are preserved (`4. St-2/2013-747` ≠ `St-2/2013-747`, `64 Pž-1651/2021-2` ≠ `Pž-1651/2021-2`). **Explicitly ban bare root case numbers** (references without `-<subnumber>`, such as `St-2/2013`) from generating `document_edges` or joining facts.

   **Canonical 4-Part `track_key` Grammar:**  
   - *Distribution Schedules (`diobeni_popis`):* `track:dioba:<case_with_prefix>:<distribution_stage>:<rank_key>`, separating partial/final rounds (`djelomicna_1 | djelomicna_2 | zavrsna | naknadna` — so `2. djelomična dioba` in 2025 never overwrites `1. djelomična dioba` from 2020!) and payment ranks (`I_visi_red | II_visi_red | nizi_red`).
   - *Claim Examination Tables (`tablica_trazbina`):* `track:ispitane_trazbine:<case_with_prefix>:<hearing_scope>` (`ispitno_rociste` vs `posebno_ispitno_rociste:<YYYY-MM-DD>`, where special hearings append rather than replace general tables).
   - *Final Account (`zavrsni_racun`):* `track:zavrsni_racun:<case_with_prefix>`.
   - *Secured Creditors (`razlučni vjerovnici`):* `track:razlucno_namirenje:<case_with_prefix>:<ko_zkul_or_parcel>` (scoped per liquidated real-estate parcel/auction, not collapsed globally).
   - *Rulings, Appeals & Ispravci:* `track:odluka:<full_register_prefixed_subnumber>`. *Ispravak*, *žalba*, and *VTSRH Pž-* rulings attach strictly via explicit `targetFilingReference`.

3. **Plane C — Materialized Current-State Projection (`current_state`) & `revision_diffs`:**  
   A `$0` deterministic reducer computes:
   - **Active Frontier (`current_state`):** Only the non-overturned **HEAD** (plus applied `amends` patch overlays) of each track feeds current totals, creditor balances, and active procedural status.
   - **Revision Diffs (`revision_diffs`):** Deterministically compares `v_n` vs `v_{n-1}` (added/removed/ceded creditors, payout % delta, amount delta, ruling status transitions). `1.23%` vs `1.20%` becomes a high-signal narrative diff instead of a reconciliation conflict.

---

## 4. Two-Stage Triage & `$0` Deterministic Extraction Lanes

```text
PDF arrives
   │
   ▼
[Stage 1: Physical Triage — $0, pdfPreflight.js (unified 64-char docId + workerPool span geometry)]
   ├─ Digital text?  ──► pdf.js text + viewport-normalized (x, y) spans ($0)
   └─ Scanned/image? ──► Filename + entryTitle + optional Page-1 check
   │
   ▼
[Stage 2: Deterministic Legal Rule Router — $0, <1 ms (lanes added incrementally Wave 1 → Wave 2)]
   │
   ├── Lane 1: noise_attachment (HARD VETOES required — see below)
   │     └─► SKIP OCR & Stage A LLM; record in Outer Catalogue (reasonCode: 'skipped-noise')
   │
   ├── Lane 2: admin_notice (hearing invitations, deadline notices, cover letters)
   │     └─► adminFastPath.js ($0 regex) → date, caseNumber, proceduralEvent (+ resolved chunkId)
   │
   ├── Lane 3: creditor_schedule / composite_account
   │     ├─ Digital  ──► Per-page / per-table-block pdfTableParser.js ($0) + ExtractProseChunk on narrative pages
   │     │               (fall back to LLM w/ Page-1 header carry-over if block band alignment < 70%)
   │     └─ Scanned  ──► or-mistral-ocr (traced in llm_traces, creditLatch-aware) + JS header carry-over
   │
   ├── Lane 4: court_ruling (Rješenje, Presuda, Zaključak)
   │     └─► Deterministic section splitter ([ZAGLAVLJE] | [IZREKA] | [OBRAZLOŽENJE]; strip Uputa o pravnom lijeku)
   │         ──► LLM with ruling-focused hint in buildDynamicUserContent
   │
   └── Lane 5: contract_or_substantive_filing (+ low-confidence fallback < 0.75)
         └─► LLM with filing-focused hint in buildDynamicUserContent
   │
   ▼
[Single Canonical Contract — extractionSchema.js]
   Every lane emits validated schema + 100% resolved chunk-relative run_chunks.chunk_id provenance
```

### Preserving OpenRouter Prompt Caching & Checkpoint Integrity
- **Keep `STATIC_EXTRACTION_SYSTEM_PROMPT` 100% static:** Pass `docLane`, `fileName`, `tableBlockType`, `columnContext`, and `sectionHint` in `buildDynamicUserContent` (`prompts.js`), keeping OpenRouter prefix caching and `EXTRACTION_SIGNATURE_V5` (`promptLockstep.test.js` & `promptParity.test.js`) intact.
- **Include `docLane` + `ROUTER_VERSION` in `buildCheckpointKey`:** Update `documentAnalyzer.js` and `hasSegmentCheckpointForContentHash` (`sqliteStore.js`) when lane routing ships so warm reruns never serve stale untyped checkpoints or false `fromCache: true` preflight counts.

### Code-Verified Edge-Case Guards (Must-Haves)
1. **Lane 1 (`noise_attachment`) Hard Vetoes:**  
   Never classify a document as `noise_attachment` unless **all** hold:
   - `pageCount <= 2` (multi-page PDFs often bind a *Punomoć* cover sheet ahead of a substantive *Ugovor o ustupu*).
   - Zero substantive legal/asset cues in `entryTitle`, `fileName`, or digital text (`tabularn`, `ugovor`, `ustup`, `cesij`, `nekretnin`, `dražb`, `prodaj`, `rješenj`, `presud`, `zaključ`, `diob`, `tražbin`, `izvod`, `račun`, `izvješć`, `prigovor`, `žalb`). Note: `oglas o prodaji nekretnine` is a substantive auction notice, **never** noise; and `tabularna izjava` is a title-transfer deed, **never** noise even though it contains `"izjava"`.
   - Always record `reasonCode: 'skipped-noise'` in Outer Catalogue & coverage accounting (`analyzed + skippedNoise + failed === total`, never counted as `failed`).
2. **`pdf.js` Per-Block `(x, y)` Digital Table Parser (`pdfTableParser.js`):**
   - **Per-page / per-table-block hybrid segmentation (`Završni račun.pdf` & `Diobeni popis.pdf`):** Real Kerum filings mix prose and multiple distinct tables inside one PDF (`19:Završni račun.pdf` has narrative pages `p1, p6–8, p35, p38–39` plus `Tabela I` real-estate sales, `Tabele II–III` 234 lawsuits, and `Tabela IV` final inflows/outflows; `19:Diobeni popis.pdf` has `80%` narrative prose on Page 1 above `TABELA I`). `pdfTableParser.js` must detect table blocks per page (`TABELA I..IV` state machine), extracting grid blocks deterministically while sending narrative prose pages to `ExtractProseChunk` — **never** forcing whole-file single-header locking.
   - **Coordinate & rotation normalization inside `workerPool.js`:** Do not rely on `item.transform` alone (`/Rotate 90|270` PDFs often keep unrotated CTM matrices). Normalize coordinates using `page.getViewport({ scale: 1 })` + `pdfjsLib.Util.transform(viewport.transform, item.transform)` inside the single existing `workerPool.js` `pdf.js` pass so PDFs are never parsed twice.
   - **Multi-tier merged headers & currency carry-over:** Detect stacked multi-line headers (`2–7` `y`-clusters above the first data row) and flatten parent + child labels (`"Utvrđene tražbine — (HRK / EUR)"`). If block alignment `< 70%`, fall back cleanly to LLM with injected header context.
   - **Subtotals (`UKUPNO`) & Digest Hygiene:** Tag `UKUPNO` / `Sveukupno` / `I. viši isplatni red — ukupno` rows as `rowKind: 'subtotal' | 'total'`. Update `expandTableRows` (`extractionSchema.js`) to emit `amountRole: 'total'` instead of `line_item`, and filter `entry.amountRole !== 'total'` in `buildCreditorDigest` (`synthesisInputBuilder.js`).
   - **ISO 7064 (MOD 11, 10) OIB Validation — Non-Destructive Rule:** Real court schedules (`Diobeni popis` rows `198`, `200`) contain 10-digit OIB typos. On invalid checksum, set `oib: null` (`oibInvalid: rawDigits`) while **preserving the creditor name and amount row** so `total-vs-parts` reconciliation closes cleanly.
   - **Chunking, Grounding & `[IZREKA]` Minimum Length:** Prepend the flattened 1-line column header to every `15–20`-row retrieval chunk (`~1,200–1,800` chars, never splitting mid-row or crossing `TABELA` blocks), emit row-aligned `extraction.text` so `grounding.js` (`isDocumentPartyGrounded`) passes `100%`, and lower `RETRIEVAL_MIN_CHUNK_CHARS` in `chunker.js` from `120` → `40` when tagging short `[IZREKA]` blocks.
3. **Rule-Based Stage 2 Router First (Offline R&D Guarded):**  
   Ship the `100%` deterministic Croatian rule router first (`docRoles.js` extended with `entryTitle`, `fileName`, Page-1 header cues, `tableDense`, `pageCount`). Defer Colab TF-IDF/LogReg `<100 KB` weights unless testing across all `382+` Kerum docs reveals `< 95%` classification precision/recall. Colab GPU (`20h`) & TypeSafe/Jev (`€5` budget) remain strictly offline R&D/Bench tools.

---

## 5. Phased Implementation Sequence & Acceptance Gates

| Wave | Focus | Key Deliverables | Hard Acceptance Gate |
| :--- | :--- | :--- | :--- |
| **Wave 0: Provenance, Telemetry & Payload Diet** | Close all 5 proven `2bd7ab2b` bugs & restore `< 500 KB` budget | 1. Post-extraction `resolveFactRetrievalChunkIds` across all lanes + chunk-relative `sourceStartIndex`/`sourceEndIndex` + `LifecycleTimeline.jsx` hash formatting.<br>2. Pass `promptHash` in all 3 `ocrRouter.js` callers, log `or-mistral-ocr`, add `promptHash` fallback + `logger.warn` in `openrouterClient.js`, propagate `creditLatch` into `ocrRouter.js`.<br>3. Feed Pipe Tables into `verifier.js` `buildEvidencePool`, normalize Croatian prose dates in `tryDeterministicVerify`, set `nextSteps: []` (UI fallback Callout for `402`).<br>4. Unify 64-char `computeDocId`, fix dead `duplicateOfHash` check in `documentAnalyzer.js#L742`, pass `docId` into `buildAdaptiveSegments`, scope `hasSegmentCheckpointForContentHash`.<br>5. Deduplicate `processedCases[0].analysis` vs `pkg.sourceDocuments`/`pkg.coverage`, cap `entries`/`documentLinks` in `result_json`, align `canonicalParties`/`creditorDigest` in `AnalysisRunDetailPage.jsx`.<br>6. Add `inspect-run.js` SQLite digest CLI. | `100%` of `run_facts.source_chunk_id` join cleanly to `run_chunks` with valid chunk-relative highlight bounds; `0` untraced OCR calls; `EvidenceDrawer.jsx` renders snippets on Kerum replay; `0` false `unverified` Pipe-Table findings; `result_json < 500 KB` on `163`-doc `2bd7ab2b` shape. |
| **Wave 1: `$0` `(x, y)` Per-Block Table Parser + Minimal Rule Router** | Kill `>50%` Stage A spend & table-induced conflicts without checkpoint churn | 1. Ship minimal deterministic `docLane` rule router (`admin_notice`, `creditor_schedule`) + `docLane`/`ROUTER_VERSION` in `buildCheckpointKey`.<br>2. Build `pdfTableParser.js` inside `workerPool.js` (per-page / `TABELA I..IV` block parser, `getViewport` + `Util.transform` rotation normalization, multi-tier header carry-over, `rowKind: 'subtotal'`, `amountRole !== 'total'` digest filter, `<70%` fallback, prose preservation on Page 1 & narrative pages).<br>3. Header-prefixed `15–20`-row retrieval chunks + non-destructive ISO 7064 OIB checksum + fuzzy `partyRegistry.js` normalization.<br>4. Freeze Kerum table/ruling gold subset in `backend/bench/` (unmocked `pdfjs-dist` in parser tests). | **Bench gate (frozen Kerum gold):** Field F1 `>= 0.95`, non-destructive OIB precision `>= 0.99`, `>= 80%` drop in table-induced reconciliation conflicts, `$0` LLM spend on deterministic digital table blocks. |
| **Wave 2: Full Triage, Splitter & Supersession Graph** | Stop paying for true noise; eliminate false revision conflicts | 1. Complete Stage 2 deterministic rule router (`noise_attachment` w/ hard vetoes, `court_ruling`, `contract_or_substantive_filing`). Only add Colab TF-IDF weights if Kerum 382 evaluation `< 95%` accuracy.<br>2. Type-hinted `buildDynamicUserContent` (caching-safe, `EXTRACTION_SIGNATURE_V5` lockstep intact).<br>3. Croatian `[IZREKA]`/`[OBRAZLOŽENJE]` splitter (`RETRIEVAL_MIN_CHUNK_CHARS = 40` for `[IZREKA]`) + per-page `SimHash` dedup.<br>4. Fix `proceduralMetadata.js` register prefixes (`4. St-2/2013-747`), ban bare root edges, implement `document_edges` (`supersedes`, `amends` patch overlay, `appeals`, `overturns`, `upholds`), 4-part `track_key`, `current_state`, and `revision_diffs` (tables w/ `ON DELETE CASCADE` & `PRAGMA user_version` bump). | `0` false-positive `noise_attachment` skips on Kerum gold; `1.23%` vs `1.20%` `Diobeni popis` emits a `revision_diff` instead of a conflict; `100`-entry Kerum **LLM extraction + synthesis spend `< $0.25`** (excluding one-time `$0.002/p` cold OCR fees). |
| **Wave 3: Inner Cloyster + Outer Catalogue UI + 382 Smoke** | Kill the `150`-claim limit & surface the full 382-entry catalog | 1. Add `tools` / `tool_choice` + streamed `delta.tool_calls` support + raw `tool_calls` tracing in `openrouterClient.js`.<br>2. Build bounded 8–12 turn Cloyster Investigator (max 4 tools/turn, 6k chars/result, 180k input tokens, `<= 4` `inspect_page_vision` pages w/ post-cleanup fallback on `/report` retries, mid-loop `creditLatch` `402` → `partial` + `$0` fallback, SSE progress within `runBus` `ALLOWED_METADATA` `< 2 KB`, real `chunk_id` citations).<br>3. Add paginated REST endpoints (`/catalog/documents`, `/revisions`, `/parties`) + Outer Catalogue UI facets.<br>4. Live 382-entry Kerum full-catalog smoke test. | Full `382+`-entry Kerum run completes with **LLM extraction + synthesis spend `< $0.65`** (warm-OCR `$0.25–$0.55`, plus `$0.002/p` cold OCR), `0` `150`-claim truncation, `100%` grounded findings citing valid `run_chunks.chunk_id`s, `result_json < 500 KB`. |

---

## 6. Resolved Architectural Decisions (Pre-Ticketing Lock)

1. **`result_json` vs. SQLite/REST Split:** `result_json` is strictly an **executive summary** (`<= 250 KB` target, `< 500 KB` hard ceiling: `report`, top `25` active-frontier `creditorDigest`, top `60` `canonicalParties`, aggregate counts, `supersessionSummary`, `usage`, `scorecard`). Full `382+`-entry records live in SQLite behind `/catalog/documents`, `/facts`, `/revisions`, `/parties`, and `/chunks`.
2. **Retrieval Chunk Granularity:** `(x, y)` tables chunk in header-prefixed groups of `15–20` rows (`~1,200–1,800` chars) preserving page/`TABELA` boundaries; `[IZREKA]` blocks allow chunks down to `40` chars.
3. **Stage 2 Router Timing:** Ship the minimal deterministic rule router (`admin_notice`, `creditor_schedule`) in **Wave 1** alongside `buildCheckpointKey` updates; complete all 5 lanes in **Wave 2**; hold Colab TF-IDF weights unless Kerum 382 accuracy `< 95%`.
4. **Track Scopes & Patch Semantics:** `amends` (*ispravak*) applies row/rate patch overlays onto its base snapshot; `track_key` separates distribution rounds, payment ranks, special examination hearings, and per-parcel *razlučni vjerovnici* settlements; bare root case numbers never form edges.
5. **Cloyster Guardrails:** Enforced 10–12 turn cap, `openrouterClient.js` `delta.tool_calls` + raw trace support, `<= 4` vision pages with `/report`-retry graceful fallback, mid-loop `creditLatch` degradation, `< 2 KB` `runBus` progress compliance, and direct `run_chunks.chunk_id` citations.
