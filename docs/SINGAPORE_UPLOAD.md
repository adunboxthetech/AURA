# Singapore staging upload benchmark

20 December 2026 · Chrome on the development machine · Azure Container Apps and Neon Singapore · production untouched

**New PDFs missed the 10× goal.** Reuse crossed it. The old multipart route and new direct route ran against the same staging API and index configuration. Chrome used the actual frontend HTTP client and PDF.js through a local Vite harness. Timings start at uploadSource, after file selection. They include hashing, API calls and status checks. They exclude sign-in, file picker, modal setup and React layout. First paint measures rendering page one to a canvas. Ready means the first source-list poll reporting ready. The first poll waited 350 ms. Transfer end comes from browser upload completion, before server acceptance. For reuse it measures the reuse decision with no PUT.

Three synthetic 44-page PDFs each contain searchable text and random padding to 5,021,529 bytes. The same files ran in multiple fresh accounts. All nine fresh direct attempts returned PUT 200. Repeats ran in the original account and issued zero PUTs. All 15 results reported ready with 44 pages. Each test workspace and account was deleted. This is a small sequential sample with warm and cold browser connections. It does not represent slow mobile connections or OCR-heavy PDFs.

| Median elapsed | Multipart (3) | Direct (9) | Speedup | Reuse (3) | Speedup |
|---|---:|---:|---:|---:|---:|
| Transfer end or reuse decision | 8.942 s | 1.442 s | 6.20× | 0.131 s | 68.26× |
| Accepted | 9.194 s | 2.006 s | 4.58× | 0.371 s | 24.78× |
| First page | 9.346 s | 2.161 s | 4.32× | 0.502 s | 18.62× |
| Searchable | 9.661 s | 2.466 s | 3.92× | 0.826 s | 11.70× |

The 966 ms target for new files is shorter than even the fastest observed direct transfer (1,299 ms). A 5 MB PDF would require over 41 Mbps of sustained payload throughput before accounting for request setup or ingestion. Test a faster network and reduced server handoff costs separately. Opening a local viewer during transfer may improve perceived responsiveness but must not count as readiness.

## Individual measurements in milliseconds

| Path | File | Transfer end or reuse | Accepted | Page one | Ready |
|---|---|---:|---:|---:|---:|
| Multipart | big0 | 9130 | 9337 | 9494 | 9797 |
| Multipart | big1 | 8595 | 9058 | 9215 | 9526 |
| Multipart | big2 | 8942 | 9194 | 9346 | 9661 |
| Direct | big0 | 1688 | 2470 | 2673 | 2934 |
| Direct | big1 | 1299 | 1760 | 1897 | 2215 |
| Direct | big2 | 1409 | 1862 | 2005 | 2317 |
| Reuse | big0 | 122 | 371 | 502 | 826 |
| Reuse | big1 | 131 | 366 | 483 | 821 |
| Reuse | big2 | 134 | 377 | 537 | 832 |
| Direct | big0 | 3267 | 3853 | 4000 | 4312 |
| Direct | big1 | 1526 | 2033 | 2179 | 2489 |
| Direct | big2 | 1442 | 2006 | 2161 | 2466 |
| Direct | big2 | 1854 | 2793 | 2944 | 3256 |
| Direct | big1 | 1415 | 1955 | 2092 | 2414 |
| Direct | big0 | 1386 | 1833 | 1983 | 2318 |

## Quality and enrichment

The public OSTEP Scheduling Introduction chapter (118,326 bytes, 13 pages) took the small-file multipart path. Search was ready in 1.067 s. Measured from the start of subsequent monitoring, the database showed 0/28 secondary vectors at 1.0 s, 16/28 at 3.7 s and 28/28 with a completed job at 16.7 s. The initial FIFO question returned correct evidence on page 3 in 1.623 s. After completion it still cited page 3 in 2.100 s. This is a quality feature and the comparison does not show an answer latency gain.

| After completion | Cited pages | Elapsed | Observation |
|---|---|---:|---|
| FIFO convoy effect | 3 | 2.100 s | Correct blocking mechanism |
| Turnaround time | 2 | 1.917 s | Completion minus arrival |
| Round Robin time slice | 8, 7 | 2.257 s | Correct tradeoff, wording about later slices was imprecise for first-response time |
| Response time | 6 | 2.252 s | First run minus arrival |
| RAID recommendation | None | 0.975 s | Abstained |

Two post-enrichment questions skipped passage selection. All four answers showed citation verification. A separate replay with cached vectors for 55 chunks across four OSTEP chapters and the current reciprocal rank fusion code retrieved an expected page at rank one for 20/25 static and 22/25 Gemini questions. Top three was 23/25 and 25/25 respectively. One query fell from first to second. For 11 audit topics the top result matched 8/11 and 10/11. This replay excludes unanswerable queries and measures page retrieval only. Live Curriculum Audit still uses the primary index. The sample does not prove quality parity.

Local PostgreSQL tests exercise quota backoff, resumption with a replacement worker, partial-index exclusion, ownership, timeout/provider fallback, expired tickets, digest mismatch and replay. No live outage was induced.
