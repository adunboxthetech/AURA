# Singapore P0 · New engineering PDFs

20 December 2026 · Preview only · No production traffic

The first page appeared 10.65× faster by median. The complete upload missed the target. The median time to observe a searchable file increased 11% in this small sample, even though acceptance was faster. Keep the release gate closed.

## Method

Headless Chrome ran the React workspace and PDF.js via a local Vite server, using a fresh signed-in test account per run against the Singapore staging API, database and private bucket. The baseline is the preceding direct-upload staging revision with a second storage write. The candidate previews the selected file locally and adopts a validated storage object. All benchmark uploads used new files in the account. No identical-file shortcuts. No padding, recompression or synthetic pages.

Two desktop passes per revision used opposite file orders. Time zero was entry into uploadSource after selection. Transfer end includes preparation, hashing and upload to browser XHR body completion. Acceptance is the server response. First page is the first draw to a visible PDF.js canvas matching the selected filename, excluding the previous page. Searchable is the first normal UI poll reporting ready, including network and polling delay. These measurements exclude file-picker time and login. They measure the test client on this connection, not all devices or networks.

| Median ms across 8 attempts per revision | Before | After | Before / after |
|---|---:|---:|---:|
| First page | 1895 | 178 | 10.65× |
| Transfer end | 1011 | 936 | 1.08× |
| Accepted | 1718.5 | 1347.5 | 1.28× |
| Searchable | 2189.5 | 2427 | 0.90× |

| Paper | Bytes | Pages | First page ms before → after | Searchable ms before → after |
|---|---:|---:|---:|---:|
| [ResNet](https://arxiv.org/abs/1512.03385) | 819,383 | 12 | 1290.5 → 184.5 | 1471.5 → 1765.5 |
| [Transformer](https://arxiv.org/abs/1706.03762) | 2,215,244 | 15 | 1658.5 → 174 | 1965.5 → 1551.5 |
| [Vision Transformer](https://arxiv.org/abs/2010.11929) | 3,743,814 | 22 | 1954 → 179 | 2547.5 → 2584.5 |
| [CLIP](https://arxiv.org/abs/2103.00020) | 6,813,639 | 48 | 3487.5 → 195.5 | 5378.5 → 4673 |

All 16 primary uploads reached ready with expected page counts and zero OCR pages. The 10× searchable target would require 219 ms, below even the fastest new-file transfer here. Network speeds varied. The polling intervals also cause step changes in observed readiness. The sample cannot isolate a parsing regression. Profile server-side chunk writes, embedding and exact readiness separately before further tuning.

## Raw timings

| Pass | Paper | First page ms | Transfer ms | Accepted ms | Ready ms |
|---|---|---:|---:|---:|---:|
| Baseline ascending | 1512.03385 | 1611 | 775 | 1127 | 1668 |
| Baseline ascending | 1706.03762 | 1951 | 377 | 1783 | 2256 |
| Baseline ascending | 2010.11929 | 1839 | 1247 | 1654 | 2123 |
| Baseline ascending | 2103.00020 | 2878 | 2152 | 2682 | 4780 |
| Baseline descending | 2103.00020 | 4097 | 2995 | 3873 | 5977 |
| Baseline descending | 2010.11929 | 2069 | 1381 | 1881 | 2972 |
| Baseline descending | 1706.03762 | 1366 | 706 | 1176 | 1675 |
| Baseline descending | 1512.03385 | 970 | 370 | 808 | 1275 |
| Candidate ascending | 1512.03385 | 179 | 831 | 1243 | 2328 |
| Candidate ascending | 1706.03762 | 174 | 386 | 1120 | 1582 |
| Candidate ascending | 2010.11929 | 170 | 1150 | 1556 | 2643 |
| Candidate ascending | 2103.00020 | 177 | 1937 | 2408 | 4495 |
| Candidate descending | 2103.00020 | 214 | 2370 | 2761 | 4851 |
| Candidate descending | 2010.11929 | 188 | 1041 | 1452 | 2526 |
| Candidate descending | 1706.03762 | 174 | 730 | 1047 | 1521 |
| Candidate descending | 1512.03385 | 190 | 381 | 742 | 1203 |
| QA run | 1512.03385 | 192 | 785 | 1269 | 1750 |
| QA run | 1706.03762 | 171 | 395 | 1080 | 1555 |
| QA run | 2010.11929 | 171 | 1355 | 1793 | 2273 |
| QA run | 2103.00020 | 207 | 2048 | 2452 | 4575 |
| Mobile viewport | 2103.00020 | 180 | 3174 | 3806 | 5961 |

QA and the 390×844 mobile viewport were separate checks. The viewport used desktop Chrome, not physical mobile hardware. The ascending candidate run preceded an extra guard against briefly requesting a previous workspace's PDF. The descending and QA runs used that guard and saw no such 404. Excluded setup runs included an invalid canvas timer that could count the previous page, and one interrupted by the staging-only 100 MiB monthly transfer limit. The staging application limit was increased to 180 MiB, preserving recorded usage. A separately timed quality run also reached ready for all four new files.

## Grounding checks

- ResNet cited pp. 3 and 2 for the identity shortcut. The base Transformer answer correctly gave eight heads on p. 5. Vision Transformer identified the patch projection on p. 3.
- CLIP failed the paraphrased minibatch question twice, abstaining with no citations. The stored file matched the original SHA-256. Local replay over 231 chunks reproduced all eight returned page numbers and ranked the correct passage ninth. With a question closer to the wording on p. 5, the passage ranked first and AURA answered 32,768 with the correct citation. An unrelated RAID question led to abstention in both tests.
- The mobile viewport test navigated to the next page during transfer and retained navigation after acceptance. A simulated rejected upload removed its preview and left zero sources. PostgreSQL tests covered ticket expiry, hash mismatch, ownership, duplicate handling, retention during cleanup and late acquisition.
- Live QA tested the candidate only. These results do not establish answer-quality parity or cover scanned PDFs, full Curriculum Audit or simultaneous users. The retrieval algorithm was unchanged. Before rollout, compare a wider candidate pool on a held-out question set and measure added latency and false positives.
