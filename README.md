# App Notes — AI Lecture Study Notes

![App Notes — AI Lecture Study Notes](frontend/public/og-image.png)

## Project Overview

App Notes is a full-stack academic study workspace built to turn technical YouTube lectures, uploaded lecture subtitles, companion PDF slides, and video snips into structured, textbook-grade study notes. It combines a split-screen YouTube Studio with a rich `StudyNotesViewer` featuring Mermaid diagrams, KaTeX math formulas, syntax-highlighted code blocks, clickable seek timestamps, English/Hinglish language support, and multi-page print/PDF layouts.

---

## Live Demo

- **Production Web App:** [https://app-notes-3qa.pages.dev](https://app-notes-3qa.pages.dev)

*(Hosted on Cloudflare Pages for the React frontend and Render for the Express backend; initial backend requests on free-tier hosting may take a few seconds to wake from sleep.)*

---

## Screenshots

![App Notes Showcase Banner](frontend/public/og-image.png)

Interactive screens available in the [Live Demo](https://app-notes-3qa.pages.dev) and local app:
- **Public Landing & Auth Flow (`/`, `/login`, `/signup`):** Branded entry experience backed by Supabase Email/Password authentication and password recovery routes.
- **YouTube Studio Split Workspace (`/youtube-notes`):** Side-by-side embedded YouTube player with `Study Notes`, `Live Progress` (SSE streaming), and `Transcript` panels, language toggle (`English` / `Hinglish`), subtitle upload (`.srt`/`.vtt`/`.txt`), companion slide upload, and lecture snip capture.
- **Academic Study Notes Viewer & Library (`/notes`, `/read-note/:id`):** Searchable, pinnable, categorized notes library paired with a sticky Table of Contents, font scaling (`A-` / `A` / `A+`), Mermaid diagram rendering, and `@media print` multi-page PDF export.

---

## Features

- **YouTube Studio Split Workspace:** Embedded YouTube IFrame player with timestamp-click seeking (`youtubeSeekManager`) synchronized beside the generated notes and transcript views.
- **Subject-Aware AI Synthesis:** Automatically classifies lecture discipline (`chemistry`, `biology`, `physics`, `mathematics`, `computer_science`, `general`) across representative transcript slices so STEM theory lectures prioritize equations, molecular/biological diagrams, and derivations rather than unrelated programming snippets, while programming lectures retain full code blocks.
- **Multi-Pass Chunking & Coverage Audit:** Splits long transcripts into overlapping chunks (`chunkEngine`), merges them via master synthesis, audits topic/formula coverage, and runs targeted recovery for missing items before returning notes over Server-Sent Events (SSE).
- **Persistent Transcript Reliability:** Cache-first transcript lookup (`GET /api/youtube/transcript/:videoId`) stored per user in Supabase Storage, validated `.srt`/`.vtt`/`.txt` subtitle upload, manual transcript saving, and explicit upstream error classification (`HTTP 429` rate limits, `404` disabled/missing captions, `502` network/abort timeouts).
- **English & Hinglish Note Generation:** Supports generating structured notes in academic English or natural Roman-script Hinglish while preserving technical terms, API names, code syntax, and formulas.
- **Rich Academic Rendering & Print Layout:** Marked Markdown rendering, KaTeX math expressions, PrismJS syntax highlighting (with static Python syntax verification), on-demand Mermaid diagram rendering, reading progress bar, and `@media print` pagination rules.
- **Companion Slides & Lecture Snips:** Client-side PDF slide rendering (`pdfjs-dist`), synchronized slide manifests, and timestamped lecture visual/snip persistence.
- **Notes Library Management:** Dashboard and My Notes views (`/dashboard`, `/notes`) with search, category (`Study`, `Programming`, `Personal`, `Ideas`, `Other`) and source filters, pin/unpin, export/import, editing, and rollback-safe Supabase saves.

---

## Tech Stack

| Layer | Technologies |
| --- | --- |
| **Frontend** | React 19, Vite 8, React Router 7, Tailwind CSS v4, Lucide React |
| **Rendering & Media** | Marked, KaTeX, Mermaid 12, PrismJS, PDF.js (`pdfjs-dist`), jsPDF |
| **Backend** | Node.js, Express 5, Google GenAI SDK (`@google/genai`), `youtube-transcript`, Multer |
| **Auth, Database & Storage** | Supabase Auth (JWT), Supabase PostgreSQL with Row-Level Security (RLS), Supabase Storage (`lecture-media`) |
| **Security & Middleware** | Helmet, `cors` allowlist, `express-rate-limit` |
| **Deployment** | Cloudflare Pages (frontend) & Render (backend) |

---

## Architecture

App Notes separates concerns cleanly between a React SPA (`frontend/`) and a stateless Express 5 API server (`backend/`), with Supabase handling authentication, PostgreSQL persistence, and private file storage:

```mermaid
flowchart LR
    U["Student Browser (React 19 + Vite SPA)"]
    Auth["Supabase Auth & PostgreSQL (notes, note_contents + RLS)"]
    API["Express 5 Backend (backend/server.js)"]
    Storage["Supabase Storage Private Bucket (lecture-media)"]
    Gemini["Google Gemini API (Subject-Aware Transcript Synthesis)"]
    YT["YouTube Public Player & Captions"]

    U -->|"JWT Sign-In & Saved Notes"| Auth
    U -->|"Authenticated REST & SSE (Bearer Token)"| API
    U <-->|"Embedded IFrame Player & Seek"| YT
    API -->|"Verify Bearer JWT"| Auth
    API -->|"User-Scoped Transcripts, Slides & Snips"| Storage
    API -->|"Server-Side Prompt & Chunk Synthesis"| Gemini
    API -->|"Optional Auto-Transcript Fetch"| YT
```

---

## How It Works

1. **Authenticate:** Users sign in through Supabase Auth on the frontend (`frontend/src/services/supabase.js`). Authenticated API calls pass the Supabase Bearer token via `fetchWithAuth()` (`frontend/src/services/backend.js`), which proactively refreshes expired sessions and retries once on `401`.
2. **Load Lecture & Transcript:** Pasting a YouTube URL validates the video ID, loads any previously saved study notes for that video from Supabase PostgreSQL, and checks the user-scoped transcript cache (`GET /api/youtube/transcript/:videoId`). If uncached or rate-limited (`429`), students can upload `.srt`/`.vtt`/`.txt` captions or paste a transcript directly.
3. **Subject-Aware Synthesis:** Starting note generation triggers `POST /api/youtube/generate-notes-stream` (verified by `requireAuth`). The backend samples representative slices across the full transcript to infer the subject profile, processes chunks with Google Gemini (`gemini-3.8-flash` primary with multi-model fallback and optional local Ollama fallback), audits topic coverage, and streams real-time stage progress to the UI.
4. **Persist & Study:** On completion, the frontend saves metadata to `public.notes` and section content to `public.note_contents` (rolling back orphaned `notes` rows if content insertion fails). Notes render in `StudyNotesViewer` with clickable lecture timestamps, diagrams, math, code syntax validation badges, and multi-page print support.

---

## Installation and Environment Setup

### Prerequisites
- **Node.js** `v20+` and **npm**
- A **Supabase** project with Authentication enabled
- A **Google Gemini API key** from [Google AI Studio](https://aistudio.google.com/)

### 1. Clone and Install Dependencies

Install backend and frontend dependencies independently:

```bash
cd backend
npm install

cd ../frontend
npm install
```

### 2. Configure Environment Files

Copy the provided example templates (never commit `.env` files):

```bash
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
```

**Backend (`backend/.env`):**

| Variable | Required | Default / Example | Description |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | **Required** | `your-google-gemini-api-key` | Server-side Google Gemini API key. Never exposed to the browser. |
| `SUPABASE_URL` | **Required** | `https://your-project-ref.supabase.co` | Supabase project URL for JWT verification and Storage API access. |
| `SUPABASE_ANON_KEY` | **Required** | `your-supabase-anon-or-publishable-key` | Supabase anon/publishable key (`SUPABASE_PUBLISHABLE_KEY` also supported). Never place a `service_role` key here. |
| `PORT` | Optional | `5000` | Express HTTP port (`PORT` is injected automatically by Render). |
| `NODE_ENV` | Optional | `development` | Set to `production` in deployed environments. |
| `ALLOWED_ORIGINS` | Optional (Required in prod) | `http://localhost:5173` | Comma-separated allowlist of permitted browser origins for CORS. |
| `MEDIA_STORAGE_PROVIDER` | Optional | `local` (dev) / `supabase` (prod) | Chooses local disk cache or private Supabase Storage (`local` is rejected in production). |
| `SUPABASE_STORAGE_BUCKET` | Optional | `lecture-media` | Private Supabase Storage bucket name. |
| `TRANSCRIPT_FETCH_TIMEOUT_MS` | Optional | `15000` | Abort timeout (ms) for upstream auto-transcript requests. |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_GENERAL_MAX` | Optional | `900000` / `200` | General API window and cap per user/IP. |
| `RATE_LIMIT_AI_WINDOW_MS` / `RATE_LIMIT_AI_MAX` | Optional | `900000` / `20` | Stricter window and cap for AI generation endpoints. |

**Frontend (`frontend/.env`):**

| Variable | Required | Default / Example | Description |
| --- | --- | --- | --- |
| `VITE_API_URL` | **Required** | `http://localhost:5000` | Root backend origin URL (normalizes accidental trailing slashes or `/api`/`/api/health` suffixes). |
| `VITE_SUPABASE_URL` | **Required** | `https://your-project-ref.supabase.co` | Supabase project URL for auth and PostgreSQL access. |
| `VITE_SUPABASE_ANON_KEY` | **Required** | `your-supabase-anon-or-publishable-key` | Client-safe Supabase anon/publishable key enforced by RLS. |

### 3. Run Locally

Start the backend (`http://localhost:5000`) and frontend (`http://localhost:5173`) in separate terminals:

```bash
# Terminal 1
cd backend
npm start

# Terminal 2
cd frontend
npm run dev
```

Verify backend health at `http://localhost:5000/api/health`.

---

## Supabase Setup

Use the verified SQL scripts in `backend/sql/` when provisioning a **fresh** Supabase project (do not execute them blindly against an existing production database without reviewing existing policies):

1. **Enable Supabase Auth:** Configure Email/Password sign-in and allowed redirect URLs in **Authentication -> Providers / URL Configuration** first (schema foreign keys and RLS policies depend on `auth.users` and `auth.uid()`).
2. **Apply Database Schema & RLS Policies:** Run [backend/sql/supabase_database_schema.sql](backend/sql/supabase_database_schema.sql) in the Supabase SQL Editor. This creates:
   - `public.notes` and `public.note_contents` with `CHECK` constraints and `ON DELETE CASCADE` foreign keys.
   - Verified indexes (`idx_notes_user_id`, `idx_note_contents_note_id`, `idx_note_contents_type`).
   - Row-Level Security (`ENABLE ROW LEVEL SECURITY`) with 8 `authenticated`-only policies enforcing `auth.uid() = user_id` on `notes` and parent-note ownership (`EXISTS (...)`) on `note_contents` across `SELECT`, `INSERT`, `UPDATE`, and `DELETE`.
3. **Apply Storage Bucket Policies:** Run [backend/sql/supabase_storage_policies.sql](backend/sql/supabase_storage_policies.sql) in the Supabase SQL Editor to create the private `lecture-media` bucket (`public = false`, 10 MB limit) and per-user object folder RLS policies (`<userId>/<videoId>/<category>/<filename>`).

---

## Security

- **Server-Side AI Key Isolation:** `GEMINI_API_KEY` stays strictly in `backend/.env`; no Gemini credentials exist in `frontend/`.
- **Strict Configuration Validation:** Missing Supabase environment variables fail explicitly rather than falling back to hardcoded project defaults (`backend/middleware/auth.js`, `backend/services/supabaseStorage.js`, `frontend/src/services/supabase.js`).
- **JWT-Protected APIs & RLS:** Protected backend AI, transcript, slide, and snip endpoints enforce `requireAuth`, while Supabase PostgreSQL and private Storage enforce per-user ownership via RLS.
- **CORS, Headers & Rate Limiting:** Production CORS checks `ALLOWED_ORIGINS` (rejecting unauthorized browser origins with `403`), Helmet sets security headers, and `express-rate-limit` throttles general and AI routes per authenticated user ID (with IP fallback).
- **Static Code Verification Only:** [backend/services/codeVerifier.js](backend/services/codeVerifier.js) checks generated Python syntax statically and intentionally does not auto-execute AI-generated code on the server host.
- **Sanitized Diagnostics:** [backend/services/transcriptService.js](backend/services/transcriptService.js) redacts cookies, Bearer tokens, JWTs, API keys, sensitive URL query parameters, and CR/LF log-injection sequences before logging.

---

## Automated Verification

Nine mocked regression test suites in `backend/tests/` cover Direct Video disablement, streaming JWT refresh, Supabase Storage error classification, transcript reliability & subtitle uploads, subject-aware notes generation, end-to-end persistence/viewer handling, Markdown/code/Mermaid verification, and diagnostic log sanitization. Run any suite with Node (`node backend/tests/<file>.cjs`) and build the frontend via `npm run build` inside `frontend/`.

---

## Current Limitations

- **YouTube Cloud IP Rate Limits:** YouTube commonly blocks or rate-limits (`HTTP 429`) unauthenticated caption fetches from cloud datacenter IPs such as Render. App Notes returns an explicit `429` status instead of attempting to bypass restrictions and relies on cached transcripts, `.srt`/`.vtt`/`.txt` uploads, or manual transcript pasting.
- **Gemini Direct Video Temporarily Disabled:** Direct Video analysis endpoints and UI controls are intentionally disabled (`DIRECT_VIDEO_ENABLED = false`, returning `HTTP 503 DIRECT_VIDEO_DISABLED`) to prevent unexpected video API quota usage.
- **Client-Managed `updated_at` & Video ID Fallback:** `public.notes` and `public.note_contents` do not currently define a server-side `BEFORE UPDATE` trigger for `updated_at`, and `public.notes` does not include a `youtube_id` column (video association relies on parsing `source_url`).
- **Free-Tier Cold Starts & In-Memory Rate Limits:** Free-tier backend hosting sleeps during idle periods, and `express-rate-limit` stores counters in memory (resetting on server restarts).
- **Manual Print Preview Inspection:** Automated suites validate DOM/Markdown/Mermaid sanitization logic with mocks, while final multi-page print pagination should be checked visually in Chrome Print Preview (`Print -> Save as PDF`).

---

## License

This project is licensed under the [ISC License](LICENSE).
