# Alimentacija.info - AI-Powered Court Entry Analyzer

This tool discovers, downloads, and analyzes Croatian court entries (`objave`) from the official [e-Oglasna ploča](https://e-oglasna.pravosudje.hr/) (e-Bulletin Board) using a fast CSV-export discovery client (with Puppeteer fallback) and OpenRouter LLM/OCR models.

It is a full-stack, single-purpose court-analysis dashboard: a user submits an OIB, case number, or free-text search, and the backend pipeline discovers the primary case cluster, processes its attachments, and generates a structured Croatian legal report with live 4-lane SSE progress updates, FTS5 full-text search, clickable quote-in-context provenance, and deterministic financial/property reconciliation.

> **Current Status:** The 100-entry foundation, tokenized 5-tab UI, and full-catalog Waves 0–3 architecture are implemented and live — 100% OpenRouter routing (`OPENROUTER_API_KEY` only), unified `better-sqlite3` (schema v6) + Croatian-normalized FTS5 persistence, `< 2 KB` `runBus` SSE streaming with 4-lane live progress, deterministic `(x,y)` table parsing & 5-lane document triage, bi-temporal supersession tracking, Cloyster multi-turn tool-calling investigator on `google/gemini-3.1-flash-lite`, Outer Catalogue & Canonical Parties views, and `/dashboard/bench`.

## About the project

Accessing and understanding court records is challenging because official portals provide raw filings without cross-document synthesis or financial reconciliation. This project provides a one-click analysis pipeline:

1. **Discover** court entries via e-Oglasna CSV export (primary) or Puppeteer fallback and select/stratify the primary case pool (`Uravnoteženo` up to `100` entries keeping all attached documents, or `Sve` for the full pool).
2. **Acquire, Preflight & Triage (`Stage T0` / `Stage T0.5`):** Download and extract nested `.zip` archives in isolated `node:worker_threads`, deduplicate by `sha256`, extract digital text and structured tabular blocks locally (`pdf.js` + deterministic `(x,y)` `pdfTableParser.js` at `$0`), classify documents into 5 lanes (`docRouter.js`, skipping pure `<= 2p` administrative noise cleanly), route routine `< 1,000`-char notices via `$0` `adminFastPath.js`, split court rulings structurally (`rulingSplitter.js`), and isolate scanned/hybrid pages.
3. **OCR (`Stage T`):** Transcribe scanned PDFs, scanned subsets of hybrid PDFs (with whole-document SQLite transcript caching), and standalone `.jpg`/`.jpeg`/`.png` attachments in `15`-page `pdf-lib` windows (up to `60` pages) via OpenRouter `or-mistral-ocr` hosted on `google/gemini-3.1-flash-lite`, with `google/gemma-4-31b-it` and `google/gemini-3.1-flash-lite` JPEG raster fallback.
4. **Extract, Sanitize & Reconcile (`Stage A` + Deterministic Core):** Extract grounded facts, OIBs (ISO 7064 validation), dual-currency amounts, and receivable lifecycles (`z-ai/glm-5.3-flash`), sanitize pre-2023 HRK figures mislabeled as EUR, resolve canonical parties (`partyRegistry.js`), convert HRK (`1 EUR = 7.53450 HRK`), deduplicate identical per-document claim cents, track bi-temporal revisions (`supersessionGraph.js`), and reconcile claims/transfers deterministically.
5. **Investigate, Synthesize & Verify (`Stage 2`):** Run the bounded **Cloyster** multi-turn tool-calling investigator (`google/gemini-3.1-flash-lite` querying facts, creditors, revision diffs, FTS5 chunks, and selective page vision), auto-hydrate clickable citations via `$0` FTS5 search, verify findings (`$0` deterministic pre-verify → `google/gemini-3.1-flash-lite`), and fall back gracefully to a `$0` deterministic report on `HTTP 402` or synthesis failure.

This project is GPLv3 licensed ([LICENSE.md](file:///home/oxioxi/proj/our_chattie/LICENSE.md)).

## Key Features

- **Primary CSV Discovery + Puppeteer Fallback:** Fetches complete e-Oglasna search exports in one HTTP request, with batched Puppeteer fallback when CSV export is unavailable.
- **5-Tab Run Detail Workspace:** Surfaces executive summary (`Pregled`), canonical parties & creditors (`Stranke i vjerovnici` backed by `/parties`), claims & property lifecycles (`Tražbine i imovina`), procedural timeline & Outer Catalogue with bi-temporal revision chains (`Kronologija i spisi` backed by `/catalog/documents` and `/revisions`), and Croatian-normalized FTS5 docket search (`Pretraga spisa`) with a slide-over `EvidenceDrawer`.
- **4-Lane Live Progress & Heartbeat UI:** Tracks `download`, `preflight`, `ocr` (docs + pages), and `extract` lanes independently with active filing metadata and terminal-state guards.
- **Metadata-Only Change Detection:** Checks for new court filings by comparing filenames and page counts without downloading documents.
- **Unified SQLite Persistence:** Stores runs, events, facts, FTS5 chunks, OCR transcripts, segment checkpoints, supersession graphs, canonical parties, registry cache, and `llm_traces` in `backend/data/analysis/analysis.db` with `runBus` SSE streaming and polling fallback.
- **Integrated Bench & Design System:** Programmatic PDF-engine benchmark and gold-fact annotation workspace (`/dashboard/bench`) plus live design-token catalog (`/dashboard/design-system`).

## Tech Stack

- **Frontend:** React 19, Vite 7, Tailwind CSS v4 (tokenized design system in `tokens.css`), Radix UI, React Router 7, `react-markdown`, Vitest 3 (`simple-chat/`)
- **Backend:** Node.js, Express.js (`backend/`)
- **Persistence:** SQLite via `better-sqlite3` + FTS5 (`backend/data/analysis/analysis.db`, schema v6, WAL mode)
- **Discovery & PDF ETL:** e-Oglasna CSV export, Puppeteer, `pdfjs-dist`, `pdf-lib`, `adm-zip`, `node:worker_threads`
- **AI & OCR:** 100% OpenRouter (`z-ai/glm-5.3-flash`, `or-mistral-ocr`, `google/gemma-4-31b-it`, `google/gemini-3.1-flash-lite`)

## Documentation

- [AGENTS.md](file:///home/oxioxi/proj/our_chattie/AGENTS.md) — Core invariants, frontend/backend conventions, API/SSE contracts, and pipeline rules.

## Getting Started

### Prerequisites

- Node.js (v20 or later; v24 recommended)
- npm

### Installation & Setup

1. **Install Backend Dependencies:**
   ```sh
   cd backend
   npm install
   ```

2. **Install Frontend Dependencies:**
   ```sh
   cd ../simple-chat
   npm install
   ```

3. **Set up Environment Variables:**
   Copy `backend/.env.example` to `backend/.env` and configure your API key:
   ```ini
   # .env in /backend
   OPENROUTER_API_KEY="your_openrouter_api_key" # Required sole LLM & OCR API key (100% OpenRouter)
   CORS_ORIGIN="http://localhost:3000"        # Optional; Vite dev origin
   PORT=3001                                  # Optional; backend port
   # ANALYSIS_DATA_DIR=/absolute/path/to/data # Optional; custom SQLite data directory
   ```
   The Vite dev server (`simple-chat/`, port `3000`) proxies `/api` to the backend on port `3001`, so no frontend env vars are required locally. Optional overrides in `simple-chat/.env.local`:
   ```ini
   # .env.local in /simple-chat
   VITE_API_URL="http://localhost:3001/api"
   VITE_ANALYSIS_DETAIL_SSE_ENABLED="true"
   ```

### Running the Application

1. **Start the Backend Server:**
   ```sh
   cd backend
   npm start
   ```

2. **Start the Frontend Development Server:**
   ```sh
   cd simple-chat
   npm start
   ```
   Open [http://localhost:3000](http://localhost:3000) to view it in the browser.

### Running QA / Test Lanes Locally

Unit tests and toolchain checks run completely offline (no live e-Oglasna or OpenRouter calls):
```sh
cd backend && npm run test:unit
cd simple-chat && npm run test:unit && npm run verify:tokens && npm run verify:toolchain && npm run build
# Optional headless UI QA suite (against simple-chat/build/):
cd simple-chat && npm run qa:ui
```

For live Puppeteer browser integration/smoke tests, use three terminals:
1. Terminal A: `cd backend && npm run start`
2. Terminal B: `cd simple-chat && npm run start -- --host 127.0.0.1 --port 3000`
3. Terminal C:
   ```sh
   cd backend
   npm run test:integration
   npm run test:e2e:smoke
   # Combined nightly suite (CI-only): npm run test:nightly-live
   ```

Smoke failure artifacts are written to `backend/test-artifacts/puppeteer-smoke/`.

### Za korisnike na hrvatskom jeziku

[Alimentacija.info](https://alimentacija.info/) je web aplikacija koja koristi umjetnu inteligenciju za automatsko pretraživanje, preuzimanje, OCR obradu i analizu sudskih objava s hrvatske e-Oglasne ploče.
Sustav dohvaća javno dostupne sudske dokumente, izdvaja stranke, OIB-e, novčane tijekove i ustupe tražbina te izrađuje strukturirani pregled na hrvatskom jeziku s referencama na izvorne spise.

Možete pokrenuti analizu unosom OIB-a, poslovnog broja predmeta ili ključne riječi.
