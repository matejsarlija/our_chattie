# Alimentacija.info - AI-Powered Court Entry Analyzer

This tool discovers, downloads, and analyzes Croatian court entries (`objave`) from the official [e-Oglasna ploča](https://e-oglasna.pravosudje.hr/) (e-Bulletin Board) using a fast CSV-export discovery client (with Puppeteer fallback) and OpenRouter LLM/OCR models.

It is a full-stack, single-purpose court-analysis dashboard: a user submits an OIB, case number, or free-text search, and the backend pipeline discovers the primary case cluster, processes its attachments, and generates a structured Croatian legal report with live SSE progress updates, FTS5 full-text search, clickable quote-in-context provenance, and deterministic financial/property reconciliation.

> **Current Status & Active Roadmap (Road to 382):** The 100-entry foundation (`[R100-001]`–`[R100-030]`) and tokenized UI sprint (`[FE-001]`–`[FE-016]`) are complete — 100% OpenRouter routing (`OPENROUTER_API_KEY` only), unified `better-sqlite3` + FTS5 persistence, `< 2 KB` `runBus` SSE streaming with `?afterSeq=` replay, `Uravnoteženo` (100-entry) / `Sve` scan depth, and `/dashboard/bench`. Active work follows Waves 0–3 in [docs/road-to-382.md](file:///home/oxioxi/proj/our_chattie/docs/road-to-382.md) to scale cleanly to full `382+`-entry case catalogs. See [docs/engineering-learnings.md](file:///home/oxioxi/proj/our_chattie/docs/engineering-learnings.md) for architecture and wire contracts.

## About the project

Accessing and understanding court records is challenging because official portals provide raw filings without cross-document synthesis or financial reconciliation. This project provides a one-click analysis pipeline:

1. **Discover** court entries via e-Oglasna CSV export (primary) or Puppeteer fallback and select/stratify the primary case pool (`Uravnoteženo` up to `100` entries keeping all attached documents, or `Sve` for the full pool).
2. **Acquire & Preflight (`Stage T0` / `Stage T0.5`):** Download and extract nested `.zip` archives in isolated `node:worker_threads`, deduplicate by `sha256`, extract digital text locally (`pdf.js` at `$0`), route routine `< 1,000`-char administrative notices via `$0` `adminFastPath.js`, and isolate scanned/hybrid pages.
3. **OCR (`Stage T`):** Transcribe scanned PDFs and scanned pages of hybrid PDFs in `15`-page `pdf-lib` windows (up to `60` pages) via OpenRouter `or-mistral-ocr` (with `google/gemma-4-31b-it` and `google/gemini-2.5-flash` raster fallback).
4. **Extract & Reconcile (`Stage A` + Deterministic Core):** Extract grounded facts, OIBs, dual-currency amounts, and receivable lifecycles (`z-ai/glm-5.3-flash`), then resolve parties (`partyRegistry.js`), convert HRK (`1 EUR = 7.53450 HRK`), and reconcile claims/transfers deterministically.
5. **Synthesize & Verify (`Stage 2`):** Generate a Croatian executive report (`google/gemini-2.5-flash`) from Markdown pipe tables and a `25%` FTS5 BM25 floor, verify findings (`$0` deterministic pre-verify → `google/gemini-2.5-flash`), and fall back gracefully to a `$0` deterministic report on `HTTP 402` or synthesis failure.

This project is GPLv3 licensed ([LICENSE.md](file:///home/oxioxi/proj/our_chattie/LICENSE.md)).

## Key Features

- **Primary CSV Discovery + Puppeteer Fallback:** Fetches complete e-Oglasna search exports in one HTTP request, with batched Puppeteer fallback when CSV export is unavailable.
- **5-Tab Run Detail Workspace:** Surfaces executive summary (`Pregled`), canonical parties & creditors (`Stranke i vjerovnici`), claims & property lifecycles (`Tražbine i imovina`), procedural timeline (`Kronologija i spisi`), and FTS5 docket search (`Pretraga spisa`) with a slide-over `EvidenceDrawer`.
- **Metadata-Only Change Detection:** Checks for new court filings by comparing filenames and page counts without downloading documents.
- **Live Progress & Unified SQLite Persistence:** Stores runs, events, facts, FTS5 chunks, OCR transcripts, segment checkpoints, registry cache, and `llm_traces` in `backend/data/analysis/analysis.db` with `runBus` SSE streaming and polling fallback.
- **Integrated Bench (`/dashboard/bench`):** Programmatic PDF-engine benchmark and gold-fact annotation workspace.

## Tech Stack

- **Frontend:** React 19, Vite 7, Tailwind CSS v4 (tokenized design system in `tokens.css`), Radix UI, React Router 7, `react-markdown`, Vitest 3 (`simple-chat/`)
- **Backend:** Node.js, Express.js (`backend/`)
- **Persistence:** SQLite via `better-sqlite3` + FTS5 (`backend/data/analysis/analysis.db`, WAL mode)
- **Discovery & PDF ETL:** e-Oglasna CSV export, Puppeteer, `pdfjs-dist`, `pdf-lib`, `adm-zip`, `node:worker_threads`
- **AI & OCR:** 100% OpenRouter (`z-ai/glm-5.3-flash`, `or-mistral-ocr`, `google/gemma-4-31b-it`, `google/gemini-2.5-flash`)

## Documentation

- [AGENTS.md](file:///home/oxioxi/proj/our_chattie/AGENTS.md) — Core invariants, frontend/backend conventions, and pipeline rules.
- [docs/engineering-learnings.md](file:///home/oxioxi/proj/our_chattie/docs/engineering-learnings.md) — Incident post-mortems, empirical benchmarks, and API/SSE wire contracts.
- [docs/road-to-382.md](file:///home/oxioxi/proj/our_chattie/docs/road-to-382.md) — Active Wave 0–3 architecture blueprint for full `382+`-entry catalog scaling.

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
