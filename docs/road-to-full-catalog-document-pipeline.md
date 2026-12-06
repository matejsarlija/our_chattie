# Road to Full Case Entry Processing: Document Pipeline Architecture (Discussion Draft)

**Status:** Draft for critique & architectural review (pre-ticketing)  
**Scope:** Document triage, layout-aware extraction, and non-LLM/classical-ML optimization for scaling from `100` entries to the full case entry catalog (`382+` entries, reference scenario: Kerum d.o.o., OIB `66124057408`).

---

## 1. Purpose & Problem Statement

In our latest `100`-entry production baseline (`2bd7ab2b-73b5-4e55-9a22-d559f6a4e07c`), the pipeline processed `163/163` documents for `$1.86`, breaking down physically across `146` PDFs into `100` digital, `41` scanned, and `4` hybrid documents (plus routine/fast-path items).

Auditing that run and the extraction code shows that **character-level OCR is not our bottleneck** (`or-mistral-ocr` succeeded on `45/45` scanned/hybrid documents at `~$0.002/page`). Instead, our accuracy, provenance, and cost bottlenecks come from two structural gaps:

1. **Flattening digital PDF tables strips away layout geometry and Page-1 headers:**  
   `pdf.js` extracts embedded text into a flat stream, which is sliced into `~3,500`-character windows (`table-1`, `table-2`, …). Page `1` retains column headers, while Pages `2..N` become bare numbers (e.g., `1. Nina Gruica 84599538591 Rendićeva 15, Split 18.617,45 18.617,45 100 18.617,45`). Without column boundaries, `glm-5.3-flash` must guess HRK vs. EUR and recognized claim vs. payout—driving `586` `ExtractTableChunk` + `42` `FieldRepair` calls (`$1.01`) and producing false reconciliation conflicts (such as `INA dd` or `Grad Zagreb` colliding across currencies and payment roles).
2. **Untyped extraction across all legal document shapes:**  
   Stage T0 (`pdfPreflight.js`) and `tokenBudgetPolicy.js` split work by *physical* shape (`digital`, `scanned`, `hybrid`, `table_dense`), and `adminFastPath.js` catches routine notices. Every other document—whether a 1-page `Rješenje`, a 30-page `Diobeni popis`, or an attachment—still enters the exact same `STATIC_EXTRACTION_SYSTEM_PROMPT` and untyped `buildDynamicUserContent` in `backend/court-analysis/extraction/prompts.js`, without even a document-type hint or column context.

To process `382+` entries holistically at minimal cost, we need **two-stage triage (physical shape → semantic legal type)** followed by **shape-specialized extractors** converging on a single canonical output contract.

---

## 2. Target Architecture: Two-Stage Triage & Specialized Extraction Lanes

```text
PDF arrives
   │
   ▼
[Stage 1: Physical Triage — $0, pdfPreflight.js]
   ├─ Digital text?  ──► pdf.js text + (x, y) coordinates ($0)
   └─ Scanned/image? ──► Filename + metadata + optional Page-1 check
   │
   ▼
[Stage 2: Semantic Legal Router — $0, <1 ms local classifier]
   │
   ├── Lane 1: noise_attachment (ID cards, PoAs, delivery slips, newspaper ads)
   │     └─► SKIP OCR & LLM; record metadata only ("skipped: noise")
   │
   ├── Lane 2: admin_notice (hearing invitations, deadline notices, cover letters)
   │     └─► adminFastPath.js ($0 regex) → date, caseNumber, proceduralEvent
   │
   ├── Lane 3: creditor_schedule / final_account (Diobeni popis, Tablica tražbina, Završni račun)
   │     ├─ Digital  ──► Deterministic pdf.js (x, y) parser ($0)
   │     │               (locks Page-1 x-coordinate column bands across Pages 1..N)
   │     └─ Scanned  ──► or-mistral-ocr Markdown tables + JS header carry-over
   │                     (vision fallback only on garbled/skewed pages)
   │
   ├── Lane 4: court_ruling (Rješenje, Presuda, Zaključak)
   │     └─► Deterministic section splitter (IZREKA vs. Obrazloženje; strip appeal boilerplate)
   │         ──► LLM with ruling-focused user hint (system prompt stays cached)
   │
   └── Lane 5: contract_or_substantive_filing (Ugovor o ustupu, Prijava tražbine, Žalba, Izvješće)
         └─► (+ low-confidence fallback < 0.75)
             ──► LLM with filing-focused user hint (propertyFlow, claims, parties)
   │
   ▼
[Single Canonical Output Contract — extractionSchema.js]
   Every lane emits the same validated schema:
   { caseNumber, decisionDate, decisionOutcome, documentParties, amounts,
     tableRows, propertyFlow, proceduralEvents, citedFilingReferences, quote }
   + provenance anchors (docId, page, source_chunk_id)
   │
   ▼
[SQLite: run_chunks (FTS5) + run_facts (factLedger.js → flow.js → reconciliation.js)]
```

### Preserving Prompt Caching & Schema Uniformity

* **System prompt stays static:** All type hints, filenames, and Page-1 column headers belong in `buildDynamicUserContent` (the user turn), keeping OpenRouter prefix caching intact on `STATIC_EXTRACTION_SYSTEM_PROMPT`.
* **Adapters, not forks:** Downstream reasoning (`factLedger.js`, `flow.js`, `reconciliation.js`) never inspects *which* lane extracted a document. Every deterministic parser and LLM extractor outputs the exact schema defined in `extractionSchema.js`.

---

## 3. Non-LLM & Classical ML Toolbox (Ranked by ROI)

Before spending LLM tokens on a page, deterministic and classical-ML layers should eliminate boilerplate, lock structure, and validate identifiers:

### Tier 1: Deterministic & Classical NLP (`$0`, runs in ms in Node.js)

1. **`pdf.js` `(x, y)` Table Parser (Digital Schedules):**  
   Cluster `page.getTextContent()` spans by `y` to reconstruct rows (handling multi-line wrapped creditor names), detect the Page-1 header row, and lock `x`-coordinate column bands across Pages `1..N`. Every cell on Page `4` deterministically inherits its exact column label (`Utvrđena tražbina (HRK)`, `Utvrđena tražbina (EUR)`, `%`, `Iznos za isplatu (EUR)`) with zero LLM cost.
2. **Croatian Legal Section Splitter (`IZREKA` vs. `Obrazloženje`):**  
   Croatian rulings follow a statutory skeleton (`Header` → `IZREKA` / `RJEŠENJE` → `Obrazloženje` → `Uputa o pravnom lijeku`). Stripping appeal boilerplate and tagging `IZREKA` separately stops the LLM from confusing cited prior rulings in `Obrazloženje` with the active `decisionOutcome`.
3. **Checksum & Identifier Validators:**  
   Validate 11-digit OIBs deterministically using **ISO 7064 (MOD 11, 10)**, alongside strict regex extraction for land-registry references (`k.č.br.`, `zk.ul.`, `k.o.`), IBANs, and register-prefixed `poslovni broj` values.
4. **Near-Duplicate Fingerprinting (`SimHash` / `MinHash`):**  
   In `382`-entry bankruptcies, creditor schedules and court templates are frequently re-filed with new cover sheets or stamps. Per-page `SimHash` detects `>95%` duplicate pages before OCR/Stage A and links them to existing extractions.
5. **Fuzzy Entity Resolution (`partyRegistry.js`):**  
   Combine OIB blocking with token-sort / Jaro-Winkler / trigram similarity to merge name variants (e.g., `INA dd` vs. `INA - Industrija nafte d.d.`) deterministically before reconciliation.

### Tier 2: Lightweight Classical ML

* **`$0` Local Legal-Document Classifier:**  
  A compact **TF-IDF + Linear SVM / Logistic Regression** model trained on `~150–250` labeled Kerum filings (filename tokens + first-page text/layout features). Its weights serialize to `<100 KB` JSON in Node.js, execute in `<1 ms`, and route documents into Lanes `1–5` with an explicit confidence fallback (`< 0.75` → Lane `5`).
* **Bounded Calibrated Gates (TypeSafe / Jev, `€5` total project budget):**  
  Reserve calibrated decision models strictly for bounded offline tasks—such as silver/gold labeling a training seed for the local classifier or running visual/release quality gates—never inside unbounded per-page production loops.

### Tier 3: Specialized Vision/Layout Models (`PP-StructureV3` & `Docling`)

Recent local vision pipelines—such as Baidu's **PP-StructureV3** (`<100M` params: deskewing + layout detection + `SLANet` table structure + `PP-OCRv5`) and IBM's **Docling** (`docling-layout-heron` RT-DETR detector + `granite-docling-258M` `DocTags` VLM)—achieve high accuracy on degraded scans and mobile photos without general-purpose VLMs.

**Architectural decision for now:** Do **not** add a live Python/GPU OCR sidecar to production while `or-mistral-ocr` already processes our scanned court filings cleanly for pennies. Instead, leverage available **offline Colab GPU (`~20h`)** for two high-ROI R&D jobs:
1. Benchmark `PP-StructureV3` and `granite-docling-258M` against `or-mistral-ocr` in our Bench on the hardest scanned Croatian creditor tables (`45` scanned/hybrid Kerum docs) to quantify whether a sidecar ever pays off at higher volume.
2. Train, calibrate, and export the `<100 KB` JSON weights for the Stage 2 Node.js semantic legal router.

---

## 4. Open Questions & Critique Checklist (Before Ticketing)

1. **Taxonomy granularity & safety floor:** Are the 5 lanes above sufficient, or does `Završni račun` (balance-sheet/estate-expense layout) warrant a separate sub-schema from `Diobeni popis`? What confidence threshold (`0.75` vs. `0.85`) safely prevents `noise_attachment` false positives?
2. **`(x, y)` table parser edge cases:** How should the deterministic parser handle merged two-tier headers (e.g., *Utvrđene tražbine* spanning *Glavnica / Kamate*), rotated landscape pages, and subtotals interleaved with creditor rows?
3. **Chunk-ID provenance invariant:** In `2bd7ab2b`, `0 / 9,272` `run_facts.source_chunk_id` values matched `run_chunks` (synthetic `table-1` IDs vs. SHA-256 retrieval chunk IDs), causing `"Isječak nije dostupan"` in `EvidenceDrawer.jsx`. Any new `(x, y)` table lane or section splitter must emit chunk IDs that resolve `100%` against `run_chunks` before shipping.
4. **Bench gate before production default:** Following our Bench rule (*benchmarks measure, they don't mutate*), define the frozen Kerum table/ruling gold subset and acceptance thresholds (field F1, OIB precision, conflict reduction, cost delta) before wiring new extractors into `pipeline.js`.
