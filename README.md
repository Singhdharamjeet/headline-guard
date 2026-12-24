# Headline Guard

A Next.js + FastAPI web app that analyzes news headlines and viral claims using two complementary layers:

1. **Writing-style ML models** — scores clickbait phrasing and suspicious wording patterns using scikit-learn TF-IDF + logistic regression models.
2. **Live fact-checking** — cross-checks headlines against current news reports and fact-checkers via Google News RSS (keyless by default) and optional search/LLM APIs.

> **Important:** Writing-style scores alone cannot verify facts — a calm, news-like headline can still contain swapped names or false claims. Always review the live fact-check sources before drawing conclusions.

---

## Features

- **Single headline check**
  - Glanceable **writing-style verdict banner** (`Low risk`, `Moderate`, `High risk style`) and **Copy summary** action.
  - **Dual-tone Signal X-Ray** — highlights contributing tokens from both the clickbait model (amber) and suspicious-wording model (rose), plus dual-styled highlights when a token triggers both. Includes `All / Clickbait / Suspicious / None` filter pills and click-to-focus weight comparison.
  - **Radial SVG score gauges & ranked terms** — exact backend labels (`normal` / `clickbait`, `no strong signals` / `suspicious`), threshold markers (`40%`, `50%`, `70%`), and per-term weight bars.
  - **Input conveniences** — `0 / 300` character counter, **Paste** button, `Ctrl + Enter` shortcut, one-click sample chips, and `localStorage` **Recent checks** history.
  - **Auto / Dark / Light** theme toggle and feedback buttons (`Yes` / `No` → `POST /api/feedback`).
- **Live fact-check**
  - Runs in parallel with `/api/predict` (toggleable via the **Live fact-check** checkbox or triggered manually with **Verify facts live** / **Re-check live**).
  - Returns `Supported`, `Contradicted`, `Misleading`, or `Unverified` with confidence, method badge (`AI + Live Sources`, `Fact-Check Report`, or `Live Headline Match`), discrepancy notes, and clickable source links.
  - Keyless mode runs out of the box using dual-query Google News RSS (`en-IN`), detecting both published debunk headlines and entity-swap mismatches.
- **Batch CSV evaluation**
  - Upload a UTF-8 CSV with a `headline` column (and optional `label`: `0` real, `1` suspicious) such as `training/data/india_test.csv`.
  - Scores rows concurrently against `/api/predict`, provides a live **flag threshold** slider, confusion matrix, Precision / Recall / F1 / Accuracy metrics, `All / Flagged / Errors` filters, and CSV export.

---

## Project Structure

```text
headline-guard/
├── app/
│   ├── globals.css          # Theme tokens (light/dark), highlight & card styles
│   ├── layout.tsx           # App metadata and Geist font setup
│   └── page.tsx             # Single check, Signal X-Ray, live fact-check & Batch CSV UI
├── api/
│   ├── index.py             # FastAPI app (/api/health, /api/predict, /api/fact-check, /api/feedback)
│   ├── fact_check.py        # Stdlib-only live retrieval & verification pipeline
│   ├── ml/headline_model.py # HeadLineModel (word + char TF-IDF, hand features, LogReg)
│   └── models/              # Trained clickbait.joblib and fakenews.joblib artifacts
├── training/                # Dataset prep, audit, and model training scripts
├── requirements.txt         # Python API dependencies
├── vercel.json              # Vercel rewrites and Python function bundling config
└── .env.example             # Optional environment variables reference (git-ignored)
```

---

## API Endpoints

| Method | Path | Request Body | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/health` | — | Health check (`{ "ok": true }`) |
| `POST` | `/api/predict` | `{ "headline": string }` (3–300 chars) | Returns `{ clickbait, fake }` style scores, labels, and top signal words |
| `POST` | `/api/fact-check` | `{ "headline": string }` (3–300 chars) | Returns `{ verdict, confidence, method, summary, mismatches, sources, note }` |
| `POST` | `/api/feedback` | `{ headline, clickbait_score, fake_score, correct }` | Saves feedback to Postgres (returns `503` if `DATABASE_URL` is unset) |

---

## Optional Environment Variables

Leave these unset to run in free keyless mode (Google News RSS headline matching). Configure any of them locally or in **Vercel Project Settings → Environment Variables** to upgrade fact-checking and enable feedback storage:

| Variable | Purpose |
| --- | --- |
| `GEMINI_API_KEY` | Enables claim-level AI verification via Gemini (default model: `gemini-2.5-flash`, override with `GEMINI_MODEL`) |
| `OPENAI_API_KEY` | Alternative AI verifier via OpenAI (default model: `gpt-4o-mini`, override with `OPENAI_MODEL`) |
| `GOOGLE_FACT_CHECK_API_KEY` | Adds Google Fact Check Tools API claim lookup |
| `TAVILY_API_KEY` | Adds Tavily web search snippets as extra evidence |
| `DATABASE_URL` | Postgres connection string used by `POST /api/feedback` |

---

## Local Development

### Prerequisites
- Node.js 20+
- Python 3.10+ (with dependencies from `requirements.txt`)

### Setup

```bash
# 1. Install frontend dependencies
npm install

# 2. Install Python backend dependencies (in a virtual environment)
python -m venv .venv
# Windows PowerShell:
.\.venv\Scripts\Activate.ps1
# macOS/Linux:
# source .venv/bin/activate
pip install -r requirements.txt
```

### Run the app
- **Full stack (Next.js + FastAPI `/api/*`):**
  ```bash
  vercel dev
  ```
- **Frontend only:**
  ```bash
  npm run dev
  ```
  *(Note: `npm run dev` serves the UI on `http://localhost:3000`, while `/api/*` rewrites are handled by `vercel.json` in `vercel dev` or Vercel deployments.)*

### Checks & build

```bash
npx tsc --noEmit
npm run lint
npm run build
```

---

## Deploy on Vercel

Push to the connected GitHub repository (or deploy with `vercel`). `vercel.json` routes `/api/*` to `api/index.py` and bundles `api/{ml,models}/**`. Note that `.env*` files are ignored by `.gitignore`, so add any optional API keys in the Vercel dashboard.
