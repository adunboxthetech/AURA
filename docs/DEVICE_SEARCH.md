# Device search experiment on Singapore staging

**Keep experimental.** The median cloud-ready time changed from 1732 to 1747 ms with the feature enabled on emulated mobile. The 10× target would require 173 ms. Even the median transfer phase took 1022 ms. Server validation, storage and indexing still apply. Production was excluded.

## Scope

Set `VITE_DEVICE_SEARCH=true` at build time to opt in. On validated selection the viewer cache starts PDF.js extraction in four-page groups. A page-level inverted index supports local word search with phrase boosting. Submit starts the existing cloud upload while the viewer stays usable. The cache transfers ownership to the permanent source ID on acceptance. Dismissing an unsubmitted selection releases the temporary entry. Closing the tab can interrupt sync. There is no persistent offline upload queue. Local text is never an input to cloud answers, citations or Curriculum Audit.

New uploads only, while resident in the PDF cache. Limits per document are 40 MiB, 500 pages, 200k input characters per page, 1.5M normalized characters and 120k tokens. Empty or unreadable pages and pages outside those limits do not contribute. Partial coverage is labeled. Scanned pages still require cloud OCR. Word matches are case-insensitive and may match just one query term. Local results do not establish semantic relevance.

## Measurements

Chrome through Playwright ran the local React development frontend against the live Singapore staging API with temporary accounts, fresh spaces, real storage and back-to-back uploads. Mobile used 390 × 844, touch, DPR 2 and 4× CPU throttling. No network throttling or physical handset. The Vercel preview returned the same hashed main asset as a local staging build. Browser timing used the local frontend. The initial run used groups of three pages. Control and final mobile ran in the same descending order. Desktop and initial mobile ran ascending. Each table row is one upload. This sample cannot establish tail latency or performance on student Wi-Fi.

Times are milliseconds from upload handler entry except selection → full, which starts at the file input change and includes the automated submit delay. First and full measure when the visible find control reported indexed pages and completion. Paint measures the first visible canvas draw. Transfer is the client processing-phase transition, acceptance is the source response, cloud is the first ready list response. All 16 uploads reached ready. The 12 local runs indexed every page and retained the search query across acceptance.

| Run | arXiv PDF | Pages | Paint | First | Full | Selection → full | Transfer | Accept | Cloud |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Mobile off | 2103.00020 | 48 | 391 | — | — | — | 3341 | 3629 | 4711 |
| Mobile off | 2010.11929 | 22 | 294 | — | — | — | 1390 | 1728 | 2149 |
| Mobile off | 1706.03762 | 15 | 334 | — | — | — | 594 | 1003 | 1315 |
| Mobile off | 1512.03385 | 12 | 272 | — | — | — | 426 | 798 | 1116 |
| Mobile initial | 1512.03385 | 12 | 384 | 398 | 493 | 581 | 1105 | 1546 | 1943 |
| Mobile initial | 1706.03762 | 15 | 222 | 59 | 78 | 373 | 579 | 1410 | 1726 |
| Mobile initial | 2010.11929 | 22 | 142 | 63 | 271 | 519 | 1330 | 1699 | 2140 |
| Mobile initial | 2103.00020 | 48 | 182 | 58 | 706 | 973 | 2466 | 2819 | 3972 |
| Mobile final | 2103.00020 | 48 | 319 | 301 | 888 | 1034 | 2438 | 2894 | 3803 |
| Mobile final | 2010.11929 | 22 | 183 | 139 | 342 | 651 | 1316 | 1688 | 2024 |
| Mobile final | 1706.03762 | 15 | 243 | 62 | 98 | 371 | 667 | 1222 | 1470 |
| Mobile final | 1512.03385 | 12 | 142 | 55 | 94 | 392 | 727 | 1110 | 1383 |
| Desktop final | 1512.03385 | 12 | 46 | 23 | 23 | 284 | 881 | 1132 | 1389 |
| Desktop final | 1706.03762 | 15 | 49 | 20 | 26 | 256 | 341 | 1242 | 1484 |
| Desktop final | 2010.11929 | 22 | 40 | 19 | 19 | 246 | 1132 | 1537 | 1878 |
| Desktop final | 2103.00020 | 48 | 47 | 20 | 214 | 442 | 2535 | 2882 | 3826 |

## Quality checks

| Paper | Local query | Expected page and local rank | Staging Q&A |
|---|---|---|---|
| ResNet | identity mapping | p3 rank 2 | Identity shortcut adds x, p3 |
| Transformer | parallel attention | p5 rank 1 | Eight heads, p5 |
| Vision Transformer | patch embeddings | p3 rank 1 | Flatten patches and apply learned projection, p3 |
| CLIP | 32,768 | p5 rank 1 | 32,768 pairs per minibatch, p5 |

All five returned citations referenced the selected source. The unrelated RAID question on CLIP abstained. This is a small smoke test. No new Curriculum Audit comparison, scanned-document benchmark, physical Android or Safari run, or broad semantic parity claim. Before rollout test interrupted transfers, background tab eviction, low-memory devices, multilingual and equation-heavy sources and cloud quality on a larger blinded set.
