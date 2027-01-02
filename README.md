# PROJ-CS781 — Coursework Knowledge Retrieval

**Intelligent Coursework Knowledge Retrieval and Curriculum Analysis System using Retrieval-Augmented Generation (RAG)** is a MAKAUT B.Tech CSE Project II. It is a live, student-facing web app for uploading coursework PDFs, asking cited questions, and auditing syllabus coverage.

## Product

A split-screen workspace places a source-grounded streaming chat and course controls beside a PDF viewer. Citation clicks jump to the cited page. Students can upload searchable PDFs up to the configured limits; scanned pages use local Tesseract OCR, subject to a separate scanned-page limit. OCR also checks for scanned bodies beneath selectable headers or footers. Curriculum audits distinguish past-paper questions from likely explanations and retain citations for both. A read-only demo workspace lets visitors try the product without signing up. `OFFLINE_DEMO_MODE` supports viva demos without network/provider calls.

For a scanned textbook, open **Add PDF** and choose a section of up to 40 consecutive pages, or **Read without uploading** to keep the full book on this device for the session. Type a page number in the reader to jump there. **Choose pages** starts at that page and offers a single page, a longer section, or a custom range with previews. The browser names the new PDF with the original range first so it stays visible in narrow source lists. Citation page 1 refers to the first page of that section. The copy omits links and annotations. The original stays unchanged. Selected PDFs contribute to chat as their pages are indexed. See [how uploads work](docs/ARCHITECTURE.md) and [technical contracts](CONTRACTS.md).

In live chat, **Auto** checks the web when configured and uses relevant pages from your selected PDFs. **PDFs only** keeps web search off. **Web only** excludes workspace documents. Web searches use the current question, so keep sensitive material out of it. Answers without supporting citations are labeled as unverified. Open an inline source or its **+N** group to inspect a passage, jump to its PDF page or follow a web result. Offline demo answers use fixtures.

## Architecture and cost

Vercel Hobby hosts the React/Vite frontend (`frontend/` root, region `sin1`). Neon Free provides Postgres (`pgvector` + `tsvector`) and S3-compatible object storage. [AURA](https://studywithaura.vercel.app) uses same-origin self-hosted Better Auth under `/api/auth` (with a dedicated Singapore Neon Postgres auth database and opt-in Brevo Free verified Gmail SMTP on port `587` STARTTLS, `80`/day cap), with a separate application database and Azure FastAPI container app (`aura-api-sg`) in Singapore. Code defaults remain `VITE_AUTH_MODE=managed`; see [deployment and recovery](docs/DEPLOYMENT.md) and [auth migration](docs/AUTH_MIGRATION.md) for operating details, historical reports, and live verification status. FastAPI runs as a stateless Docker container through the active Azure for Students period, then the same image can move to Render Free or a comparable no-card host without migrating database or file storage. Free quotas and terms can change; the app must not auto-upgrade or silently incur charges.

[Open the hosted demo](https://studywithaura.vercel.app) · [Deployment, quotas and recovery](docs/DEPLOYMENT.md)

### Your profile and account

Create an account with your name and email, or use your Google profile. On mobile, Google sign-in continues in the same tab. Tap your name or **Account** to see your email. The [account deletion flow](docs/SELF_HOSTED_AUTH.md#account-deletion) requires a separate email code and permanently removes your AURA spaces and their contents.

## Read next

- [Agent rules](AGENTS.md)
- [Performance measurements and benchmark instructions](docs/PERFORMANCE.md)
- [Single source of truth: API, schema, SSE, auth, configuration](CONTRACTS.md)
- [Project brief](docs/PROJECT_BRIEF.md)
- [Technical stack](docs/TECH_STACK.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Google sign-in plan and rollout checklist](docs/GOOGLE_SIGN_IN.md)
- [Self-hosted Better Auth (same-origin `/api/auth`, Google chooser, Brevo Free SMTP OTP/reset)](docs/SELF_HOSTED_AUTH.md)
- [Auth migration runbook, cutover procedure, and historical rehearsals](docs/AUTH_MIGRATION.md)
- [Development plan](docs/DEVELOPMENT_PLAN.md)
- [Environment placeholders](.env.example)

The React/Vite frontend (including offline demo mode) is implemented in `frontend/`; backend phases are built incrementally per `docs/DEVELOPMENT_PLAN.md`.
