// memora — AI that knows everything you've seen, said, or heard
// https://github.com/shrirampai3000/memora

# Memora

**Local-first AI memory for your computer.**

Memora continuously captures what happens on your screen, extracts context
from OCR + accessibility data, stores everything privately in a local
SQLite database, and lets you ask natural-language questions like
*"what was I doing on YouTube today?"* — with answers grounded in your
own screen memory, never in the cloud.

---

## Why Memora

Your digital day is scattered across dozens of tabs, apps, and files.
Existing tools either don't preserve context (browser history), require
manual effort (note-taking apps), or send your data to the cloud
(Microsoft Recall, meeting assistants). Memora keeps every byte of
memory on your device and answers questions about it using a local LLM.

## What it does — the three surfaces

| Section       | What it shows                                                                                     |
|---------------|---------------------------------------------------------------------------------------------------|
| **Timeline**  | A scrubbable feed of every captured frame with the app, URL, and OCR/accessibility text.          |
| **Brain**     | A searchable memory graph — SQLite + FTS5 full-text index + local embeddings for semantic search. |
| **Chat**      | Natural-language Q&A over your screen memory, powered by a local Ollama model.                    |

## Key Principles

- **Local-first** — all captured data stays on your device in `~/.memora/db.sqlite`. No cloud sync, no telemetry.
- **Screen-focused** — event-driven screen capture, OCR, and accessibility-tree extraction.
- **Privacy by construction** — exclude sensitive apps, windows, URLs, and time ranges from the record.
- **AI optional & local** — chat runs against Ollama on `localhost:11434` by default. No paywalls, no lock-in.
- **Offline capable** — full functionality without an internet connection.

---

## Architecture at a glance

```
Screen capture (event-driven: app switch, click, typing pause)
        │  raw frames
        ▼
OCR + Accessibility text (per platform: Apple Vision / Tesseract / UIA)
        │  extracted text + metadata
        ▼
SQLite (WAL) + FTS5 full-text index + local vector embeddings
        │  ~/.memora/db.sqlite
        ▼
REST API on 127.0.0.1:3030 (Axum, Bearer-auth, localhost-only)
        │
        ├── Timeline UI (frames + JPEG preview)
        ├── Brain UI   (search + semantic retrieval + graph)
        └── Chat UI    (evidence from /raw_sql → Ollama for synthesis)
```

## Repository layout

```
apps/
  memora-app-tauri/         # Desktop application (Next.js 15 + React 18 + Tauri v2)

crates/
  memora-engine/            # Core recording engine & REST server (Rust, Axum)
  memora-screen/            # Screen capture & frame processing
  memora-a11y/              # Accessibility tree extraction (UIA / AX)
  memora-db/                # Local SQLite storage & query engine
  memora-semantic/          # Semantic search & local embeddings
  memora-capture/           # Event-driven capture orchestration
  memora-config/            # Privacy & recording settings
  memora-core/              # Common primitives, paths, skill registry
  memora-vault/             # Local encryption & security
  memora-secrets/           # Safe key management
  memora-connect/           # Integration bridges & MCP servers
  memora-sqlite-coordinator/# Single-writer SQLite coordinator
  memora-events/            # UI event capture (clicks, typing, app switches)
  memora-redact/            # PII redaction hooks
  memora-overlay-win/       # Windows overlay preview
```

18 crates in total — modular so any layer (capture, storage, retrieval,
synthesis) can be swapped without touching the others.

---

## Getting Started (quick)

### Prerequisites

- [Rust](https://rustup.rs/) (stable) with MSVC build tools on Windows
- [Bun](https://bun.sh/) (frontend dev + package manager)
- [Node.js](https://nodejs.org/) 18+
- [Ollama](https://ollama.com/download) with a small local model:
  `ollama pull llama3.2:1b && ollama serve`

### Two-terminal run (browser-dev mode)

Terminal 1 — the recording engine:

```bash
cargo build -p memora --release
./target/release/MEMORA.exe record --enable-semantic-context
# Grab the API token it prints, or:
./target/release/MEMORA.exe auth token
```

Terminal 2 — the frontend against the live engine:

```bash
cd apps/memora-app-tauri
bun install
MEMORA_LOCAL_API_KEY=<paste-token> bun run dev:web:live
# open http://127.0.0.1:1420/home
```

On Windows PowerShell:

```powershell
$env:MEMORA_LOCAL_API_KEY = "<paste-token>"
bun run dev:web:live
```

Chat, Timeline, and Brain all work against the real engine + real Ollama.
See [SETUP.md](SETUP.md) for the full walk-through, seed script, and
troubleshooting.

---

## How the chat works

The chat isn't a raw LLM — it's an **evidence-grounded assistant**:

1. **Intent parsing** — extracts keywords, time window (`today` → 24h,
   `last hour` → 1h, `this week` → 7d), and detects yes/no questions.
2. **Retrieval** — `/raw_sql` aggregation over the `frames` table
   (`GROUP BY app_name, browser_url`) gives accurate visit counts and
   dwell time (`MIN`/`MAX` timestamp, capped at ~5s per frame).
3. **URL-match preference** — a query about "whatsapp" matches
   `browser_url LIKE '%whatsapp%'` first, then falls back to OCR text.
4. **Deterministic answer** — a truthful natural-language sentence is
   built directly from the SQL result and streamed first.
5. **Evidence block** — per-surface breakdown with time spent, frame
   count, URL, and OCR keywords.
6. **LLM synthesis (optional)** — a single sentence from local Ollama,
   passed through a hallucination + speculation guard that drops any
   output mentioning unlisted apps/hosts or speculative language
   ("likely", "probably", "to send", …). If the guard fires, the
   deterministic sentence is the final answer.

Every reply is grounded in real captured data — no cloud calls, no
fabrication.

---

## Project outcomes

| Outcome                       | How it's delivered                                    |
|-------------------------------|-------------------------------------------------------|
| Intelligent Digital Memory    | Event-driven capture, OCR, a11y — ~1 frame per 5s     |
| AI-Powered Semantic Search    | SQLite FTS5 + local embeddings + natural-language chat|
| Faster Information Retrieval  | `/search` and `/raw_sql` return in < 1s on 1000s of frames |
| Privacy-Preserving System     | Engine binds `127.0.0.1` only, no outbound network    |
| Modular Architecture          | 18 Rust crates + Tauri IPC + REST + MCP surface       |
| Improved Productivity         | Grounded chat answers "what was I doing" in one turn  |

---

## Documentation

- [SETUP.md](SETUP.md) — Step-by-step local build & run, seed script, provider setup.
- [PRIVACY.md](PRIVACY.md) — Privacy design and local data boundaries.
- [SECURITY.md](SECURITY.md) — Local encryption and vulnerability disclosure.

---

## License

[MIT](LICENSE.txt)
