# New PDF search readiness on Singapore staging

20 December 2026 · Staging only

**The 10× goal was missed.** For four public papers, median upload-to-search fell from 2.427 s to 1.886 s. The release target was 243 ms. The median transfer alone took 1.079 s. The largest observed candidate time was 5.573 s.

## Comparison

The previous [P0 staging benchmark](SINGAPORE_P0.md) and this run used two opposite-order passes, each with a new test account and four unmodified research papers. Chrome ran the React workspace locally via Vite against the deployed Singapore services. Each upload waited for the prior source to reach ready. Timings start on entry to uploadSource and include hashing, transport preparation, requests and UI polling. First page is a local canvas draw. Searchable means the first UI poll that confirmed ready with the primary index complete. Actual answer generation and optional Gemini enrichment are separate. No production data or traffic was used.

| Median over 8 new uploads each | Previous ms | Candidate ms |
|---|---:|---:|
| First page | 178 | 187 |
| Transfer end | 936 | 1079 |
| Accepted | 1347.5 | 1520 |
| Acceptance to searchable | 1079.5 | 375.5 |
| Start to searchable | 2427 | 1885.5 |

These are independent medians. They do not add. All eight candidate uploads needed one status check. Acceptance and transfer both slowed in this sample. The measurements were taken at different times, so networking, cold connections, load and polling granularity may affect the comparison. With two observations per paper, individual times and ranges are more useful than tail percentiles.

| Paper | Pages | Previous ready ms | Candidate ready ms | Candidate individual times ms |
|---|---:|---:|---:|---|
| [ResNet](https://arxiv.org/abs/1512.03385) | 12 | 1765.5 | 1288.5 | 1629, 948 |
| [Transformer](https://arxiv.org/abs/1706.03762) | 15 | 1551.5 | 1474.0 | 1754, 1194 |
| [Vision Transformer](https://arxiv.org/abs/2010.11929) | 22 | 2584.5 | 2190.5 | 2017, 2364 |
| [CLIP](https://arxiv.org/abs/2103.00020) | 48 | 4673.0 | 4574.0 | 3575, 5573 |

## Profile and transport experiments

The main comparison used one PUT with selective lossless gzip. The Transformer paper went from 2,215,244 to 1,140,172 bytes. The other three stayed unchanged. Byte recovery is bounded by the declared size and checked against the original SHA-256. Compressed and split uploads require reassembly and a canonical write. A smaller payload does not guarantee faster acceptance.

The parallel experiment split CLIP into two concurrent PUTs. The final build took 3.618 s to ready versus 3.575 s and 5.573 s for single PUT. An earlier two-part run, before the binary vector write optimization, took 5.016 s. This is inconclusive, so the preview keeps parallel transfers opt-in. The QA pass interleaved questions and is excluded from the main comparison.

All times below are milliseconds from upload start except the final four stage durations. Parse includes progress writes. Write covers replacing source chunks and committing vectors. Other checks, transaction overhead and polling are not included in those four durations.

| Run | Paper | Paint | Transfer | Accept | Ready | Parse | Chunk | Embed | Write |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Ascending | ResNet | 248 | 808 | 1224 | 1629 | 137.6 | 4.8 | 57.8 | 138.4 |
| Ascending | Transformer | 175 | 307 | 1448 | 1754 | 114.5 | 2.4 | 32.0 | 97.7 |
| Ascending | Vision Transformer | 187 | 1350 | 1592 | 2017 | 151.3 | 4.0 | 59.2 | 153.3 |
| Ascending | CLIP | 179 | 1821 | 2387 | 3575 | 439.5 | 12.9 | 192.2 | 490.4 |
| Descending | CLIP | 198 | 3902 | 4587 | 5573 | 439.8 | 12.7 | 197.8 | 269.9 |
| Descending | Vision Transformer | 187 | 1668 | 2018 | 2364 | 146.8 | 4.0 | 60.1 | 87.8 |
| Descending | Transformer | 177 | 498 | 934 | 1194 | 119.2 | 2.4 | 32.5 | 58.2 |
| Descending | ResNet | 190 | 353 | 673 | 948 | 87.6 | 3.9 | 52.5 | 81.2 |
| QA | ResNet | 212 | 773 | 1061 | 1337 | 89.7 | 3.9 | 52.5 | 81.6 |
| QA | Transformer | 192 | 295 | 1340 | 1605 | 115.4 | 2.5 | 33.1 | 60.8 |
| QA | Vision Transformer | 187 | 1250 | 1621 | 2041 | 153.5 | 4.0 | 59.5 | 151.4 |
| QA | CLIP | 195 | 1900 | 2481 | 3618 | 426.9 | 13.0 | 192.5 | 456.9 |

## Quality and safety

The original CLIP question asked how many image-text pairs each pretraining minibatch contained. The passage on page 5 ranked ninth. The second review window recovered the answer of 32,768 on both live QA passes. The final pass also correctly cited ResNet identity shortcuts on page 3, eight Transformer heads on page 5 and patch projection on page 3 of the Vision Transformer paper. The unrelated RAID question triggered abstention without citations. All returned citations pointed to the selected PDF. These checks do not prove general quality parity. No OCR-heavy workloads or Curriculum Audit quality comparison were included in this run.

Staging had 187,436,168 bytes reserved against a 180 MiB application cap, leaving only 1.24 MiB. The limit was raised to 384 MiB and the usage history was retained. The external test harness capped its own new input at 64 MiB including a 48-page smoke test. One setup failure occurred before prepare and transferred no PDF. This harness cap does not create a separate provider quota. Test accounts and workspaces were deleted. Temporary upload tickets drain via the existing cleanup task.

Next measure the actual network upload ceiling across representative student connections. For CLIP the median time to ready must fall below 468 ms to reach 10×. Even its fastest transfer was over 1.8 s. The next architectural experiment would be an independently evaluated on-device search index, with server validation, full readiness and citation quality still measured separately.
