# Local answers and upload recovery — Singapore preview

Use **Find or ask this PDF** in the PDF pane after uploading a text PDF, then tap **Ask**. The result is one verbatim passage with whitespace normalized. Tap to navigate to the source page. Use cloud Chat for explanation, synthesis or multiple documents. Local results stay out of cloud conversations and audit evidence. Extractive relevance is heuristic and can be wrong.

## P0 reliability checks

Cloud fallback is opt-in. If enabled, a submitted question with no confident local excerpt waits for the PDF to be ready and chat to be idle. It then goes to the current conversation with only that PDF selected and web search disabled. Editing the question, changing documents or switching conversations cancels the pending request. A local-to-server ID change keeps the same PDF.js document and search when the preview is adopted. A stalled four-page indexing batch stops local processing after 12 seconds and leaves the index marked incomplete.

Run these offline regressions from the frontend directory with the original arXiv PDFs named by identifier. The six prompts are tuning cases. Each has an expected page and excerpt check plus an unrelated RAID question. The handoff script exercises the Node PDF.js build before, during and after opening ViT. It checks document identity, file reads, remote downloads and indexed page count. Browser rendering, IndexedDB restoration and mobile CPU throttling require separate tests.

```sh
node --import tsx scripts/paper-regression.mjs /path/to/papers /path/to/other/papers
node scripts/pdf-handoff.mjs /path/to/papers/2010.11929.pdf
```

For CaMeL, run the following from the backend directory. The optional environment variable `AURA_TEST_CAMEL_POSTGRES_URL` accepts an asyncpg connection URI for a disposable test database. It adds a temporary-table round trip of all chunks, headings, full-text search vectors and page segments. Keep the URI out of logs and source control.

```sh
AURA_CAMEL_PDF=/path/to/2503.18813v2.pdf pytest tests/test_phase1_pdf_and_ocr.py -k 'nul or camel'
```

## Original preview test protocol

Chrome via Playwright ran a local Vite frontend against the Singapore staging API, object storage and hosted chat. The authenticated preview served the same hashed main asset as the staging build. Each batch used a fresh user and workspace. Mobile was 390 × 844 touch emulation at DPR 2 with 4× CPU throttling. No physical device or cellular shaping. Times start at upload form submission, after selection and any precomputation. The harness filled the question immediately on viewer availability, then submitted the same question to the cloud after readiness. Local measures DOM insertion of a complete quote. Cloud measures receipt of the first token, excluding time to finish the answer. These are different outputs. This is a paired comparison on the same upload, not a before/after test of cloud generation. No production calls.

The first mobile and desktop batches preceded final relevance tuning and a queue recheck. The final mobile batch reversed the order. A separate harness startup timed out before file selection and was retried. All 12 completed upload tests had empty queues afterward.

| Batch | Paper | Local ms | Ask → quote ms | Cloud ready ms | Cloud token ms | Ratio |
|---|---|---:|---:|---:|---:|---:|
| Mobile initial | 1512.03385 | 540 | 114 | 2731 | 4245 | 7.86× |
| Mobile initial | 1706.03762 | 370 | 34 | 2010 | 3492 | 9.44× |
| Mobile initial | 2010.11929 | 576 | 77 | 2477 | 4540 | 7.88× |
| Mobile initial | 2103.00020 | 560 | 276 | 4382 | 6025 | 10.76× |
| Desktop initial | 2103.00020 | 285 | 191 | 4464 | 6178 | 21.68× |
| Desktop initial | 2010.11929 | 80 | 8 | 2370 | 4340 | 54.25× |
| Desktop initial | 1706.03762 | 95 | 4 | 1227 | 2409 | 25.36× |
| Desktop initial | 1512.03385 | 81 | 6 | 985 | 2727 | 33.67× |
| Mobile final | 2103.00020 | 813 | 454 | 4627 | 6465 | 7.95× |
| Mobile final | 2010.11929 | 283 | 57 | 2352 | — | Unavailable |
| Mobile final | 1706.03762 | 297 | 11 | 1484 | 3287 | 11.07× |
| Mobile final | 1512.03385 | 233 | 13 | 1168 | 2348 | 10.08× |

## Quality and limits

ResNet returned the F + x shortcut on p3. Transformer returned eight heads on p5. CLIP returned 32,768 on p5. Vision Transformer returned the linear embeddings overview on p1, less detail than cloud chat's p3 explanation. One final ViT stream returned no tokens or citations. The event reason was not captured. All 11 other streams included the expected source and page. These four prompts were used for tuning. Four rewordings initially exposed two bad matches and were used to refine the ranking. They are no longer independent evaluation data. Two unrelated questions (tuition and mobile GPU memory) on each PDF and a RAID question returned no local quote. No claim of quality parity, OCR, Curriculum Audit parity or 10× consistent performance.

## Recovery

With a 2 MiB split threshold, one mobile test interrupted the second Vision Transformer PUT. IndexedDB recorded part 0. Reloading and reopening the workspace issued one missing PUT and created one source. The queue cleared. Server ownership, validation, quotas and processing remain authoritative.

Pending files and short-lived signed part URLs stay in origin-local IndexedDB. Resume needs a signed-in browser with the space open or reopened. Completed parts are reused for 150 seconds if the digest, wire length and storage host match. Later attempts may restart the transfer. Pending records are pruned at next queue access after 24 hours, successful sign-out clears that user's jobs. Browser eviction can remove them earlier. A lost final response requires checking Sources to avoid replay. No closed-browser transfer guarantee. Interrupted single-part and fallback transfers cannot resume at a byte offset. Background processing while closed, real-device resource use, longer interruptions, large scans and multi-tab failure scenarios need further testing before general release.

## Verification regression check

A later Singapore staging run used a new workspace and the deployed server
with Decision review enabled. Three of three Vision Transformer answers
cited page 3. Three of three answers defining recursive self-improvement
on arXiv 2607.07663v2 cited the selected paper, including page 1. The
unrelated RAID question abstained for each source. All six live answers
passed on the first draft. Forced rejection, retry success, repeated
rejection and throttling were tested separately with simulated providers.
The earlier empty stream did not record its terminal reason, so its exact
cause remains unknown. The test workspace and test account were removed.
