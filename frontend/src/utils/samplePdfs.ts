import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

interface PageSection {
  heading: string;
  paragraphs: string[];
  table?: { headers: string[]; rows: string[][] };
  isSimulatedOcrScan?: boolean;
}

/**
 * Wraps long text lines to fit cleanly inside a Letter/A4 column width.
 */
function wrapText(text: string, maxChars: number): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= maxChars) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

async function buildAcademicPdf(
  docTitle: string,
  docSubtitle: string,
  pages: PageSection[],
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(docTitle);
  pdfDoc.setSubject('MAKAUT B.Tech CSE Coursework Demo Corpus');

  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const fontMono = await pdfDoc.embedFont(StandardFonts.Courier);
  const fontItalic = await pdfDoc.embedFont(StandardFonts.HelveticaOblique);

  const pageWidth = 595.28; // A4 width in pt
  const pageHeight = 841.89; // A4 height in pt
  const marginX = 52;

  pages.forEach((section, index) => {
    const page = pdfDoc.addPage([pageWidth, pageHeight]);
    const pageNum = index + 1;

    if (section.isSimulatedOcrScan) {
      // Simulate a lightly aged scanned lecture handout sheet visually
      page.drawRectangle({
        x: 0,
        y: 0,
        width: pageWidth,
        height: pageHeight,
        color: rgb(0.965, 0.96, 0.945),
      });
      page.drawRectangle({
        x: 34,
        y: 34,
        width: pageWidth - 68,
        height: pageHeight - 68,
        borderColor: rgb(0.75, 0.74, 0.71),
        borderWidth: 0.75,
        color: rgb(0.985, 0.982, 0.972),
      });
    } else {
      page.drawRectangle({
        x: 0,
        y: 0,
        width: pageWidth,
        height: pageHeight,
        color: rgb(1, 1, 1),
      });
    }

    // Running header
    page.drawText(docTitle, {
      x: marginX,
      y: pageHeight - 40,
      size: 8.5,
      font: fontBold,
      color: rgb(0.35, 0.4, 0.48),
    });
    page.drawText(`Page ${pageNum} of ${pages.length}`, {
      x: pageWidth - marginX - 58,
      y: pageHeight - 40,
      size: 8.5,
      font: fontMono,
      color: rgb(0.45, 0.5, 0.58),
    });
    page.drawLine({
      start: { x: marginX, y: pageHeight - 48 },
      end: { x: pageWidth - marginX, y: pageHeight - 48 },
      thickness: 0.6,
      color: rgb(0.84, 0.87, 0.91),
    });

    let y = pageHeight - 82;

    if (pageNum === 1) {
      page.drawText(docTitle, {
        x: marginX,
        y,
        size: 18,
        font: fontBold,
        color: rgb(0.06, 0.09, 0.16),
      });
      y -= 20;
      page.drawText(docSubtitle, {
        x: marginX,
        y,
        size: 10.5,
        font: fontItalic,
        color: rgb(0.32, 0.38, 0.47),
      });
      y -= 28;
    }

    if (section.isSimulatedOcrScan) {
      // Visual stamp signifying scanned whiteboard/handout origin
      page.drawRectangle({
        x: marginX,
        y: y - 4,
        width: 245,
        height: 18,
        color: rgb(0.95, 0.91, 0.82),
      });
      page.drawText('SCANNED HANDOUT — EXTRACTED VIA TESSERACT OCR', {
        x: marginX + 6,
        y: y + 1,
        size: 7.5,
        font: fontMono,
        color: rgb(0.55, 0.34, 0.07),
      });
      y -= 28;
    }

    // Section heading
    page.drawText(section.heading, {
      x: marginX,
      y,
      size: 13.5,
      font: fontBold,
      color: rgb(0.11, 0.25, 0.55),
    });
    y -= 22;

    for (const para of section.paragraphs) {
      const isFormulaOrCode = para.startsWith('FORMULA:') || para.startsWith('RULE:');
      const displayPara = isFormulaOrCode ? para.replace(/^(FORMULA:|RULE:)\s*/, '') : para;
      const lines = wrapText(displayPara, isFormulaOrCode ? 68 : 78);

      if (isFormulaOrCode) {
        const boxHeight = lines.length * 15 + 14;
        page.drawRectangle({
          x: marginX,
          y: y - boxHeight + 10,
          width: pageWidth - marginX * 2,
          height: boxHeight,
          color: rgb(0.95, 0.965, 0.985),
          borderColor: rgb(0.83, 0.87, 0.93),
          borderWidth: 0.75,
        });
        let boxY = y - 4;
        for (const line of lines) {
          page.drawText(line, {
            x: marginX + 12,
            y: boxY,
            size: 9.5,
            font: fontMono,
            color: rgb(0.09, 0.14, 0.24),
          });
          boxY -= 15;
        }
        y -= boxHeight + 14;
      } else {
        for (const line of lines) {
          page.drawText(line, {
            x: marginX,
            y,
            size: 10.5,
            font: section.isSimulatedOcrScan ? fontItalic : fontRegular,
            color: rgb(0.14, 0.18, 0.25),
          });
          y -= 16;
        }
        y -= 10;
      }
    }

    if (section.table) {
      y -= 6;
      const colCount = section.table.headers.length;
      const tableWidth = pageWidth - marginX * 2;
      const colWidth = tableWidth / colCount;

      // Table header row
      page.drawRectangle({
        x: marginX,
        y: y - 6,
        width: tableWidth,
        height: 22,
        color: rgb(0.93, 0.95, 0.98),
      });
      section.table.headers.forEach((header, ci) => {
        page.drawText(header, {
          x: marginX + ci * colWidth + 8,
          y: y + 1,
          size: 9,
          font: fontBold,
          color: rgb(0.08, 0.12, 0.2),
        });
      });
      y -= 24;

      section.table.rows.forEach((row) => {
        page.drawLine({
          start: { x: marginX, y: y + 14 },
          end: { x: pageWidth - marginX, y: y + 14 },
          thickness: 0.5,
          color: rgb(0.85, 0.88, 0.92),
        });
        row.forEach((cell, ci) => {
          page.drawText(cell, {
            x: marginX + ci * colWidth + 8,
            y: y,
            size: 8.8,
            font: ci === 0 ? fontBold : fontRegular,
            color: rgb(0.18, 0.22, 0.3),
          });
        });
        y -= 20;
      });
    }

    // Running footer
    page.drawLine({
      start: { x: marginX, y: 46 },
      end: { x: pageWidth - marginX, y: 46 },
      thickness: 0.5,
      color: rgb(0.86, 0.89, 0.93),
    });
    page.drawText('AURA Coursework Demo Corpus · CS701 Operating Systems & Algorithms', {
      x: marginX,
      y: 32,
      size: 8,
      font: fontRegular,
      color: rgb(0.5, 0.55, 0.62),
    });
  });

  return pdfDoc.save();
}

export interface GeneratedDemoPdfs {
  syllabusBytes: Uint8Array;
  notesBytes: Uint8Array;
}

let cachedDemoPdfsPromise: Promise<GeneratedDemoPdfs> | null = null;

/**
 * Generates and caches two valid multi-page CS coursework PDFs client-side via pdf-lib:
 * 1) CS701_Syllabus_2026.pdf (3 pages, doc_type: syllabus)
 * 2) OS_Algorithms_Lecture_Notes.pdf (5 pages, doc_type: notes, page 4 simulated OCR)
 */
export function getGeneratedDemoPdfs(): Promise<GeneratedDemoPdfs> {
  if (!cachedDemoPdfsPromise) {
    cachedDemoPdfsPromise = Promise.all([
      buildAcademicPdf(
        'CS701: Operating Systems & Design of Algorithms — Syllabus',
        'B.Tech Computer Science & Engineering · Semester VII · 4 Credits (3L-1T-0P)',
        [
          {
            heading: 'Module 1: Process Synchronization & Deadlock Avoidance',
            paragraphs: [
              '1.1 Critical-section problem, Peterson solution, hardware synchronization primitives (Test-and-Set, Compare-and-Swap), mutex locks, and counting semaphores.',
              '1.2 Deadlock characterization (mutual exclusion, hold and wait, no preemption, circular wait), resource-allocation graphs, and Banker Algorithm safety and resource-request checks.',
              '1.3 Deadlock detection algorithms for single and multiple resource instances, and recovery via process termination or resource preemption.',
            ],
            table: {
              headers: ['Module', 'Core Outcomes', 'Contact Hours'],
              rows: [
                ['Module 1', 'Synchronization & Banker Algorithm', '10 hrs'],
                ['Module 2', 'Paging, TLB & Replacement Policies', '12 hrs'],
                ['Module 3', 'Divide-and-Conquer & Master Theorem', '10 hrs'],
                ['Module 4', 'Distributed Consensus & Raft Protocol', '8 hrs'],
              ],
            },
          },
          {
            heading: 'Module 2: Memory Management & Virtual Memory',
            paragraphs: [
              '2.1 Contiguous allocation, external and internal fragmentation, paging hardware, hierarchical page tables, and Translation Lookaside Buffer (TLB) Effective Access Time calculations.',
              '2.2 Demand paging, copy-on-write, page replacement algorithms (FIFO, Optimal, LRU, Second-Chance Clock), and Belady Anomaly under non-stack replacement policies.',
              '2.3 Frame allocation strategies, global vs. local replacement, thrashing dynamics, and Denning Working-Set Model for preventing thrashing.',
            ],
          },
          {
            heading: 'Module 3 & Module 4: Recurrence Analysis & Distributed Consensus',
            paragraphs: [
              '3.1 Asymptotic notation, recursion trees, substitution method, and the Master Theorem for solving divide-and-conquer recurrences T(n) = aT(n/b) + f(n) across all three regularity cases.',
              '3.2 Dynamic programming optimal substructure, overlapping subproblems, and memoization vs. bottom-up tabulation complexity.',
              '4.1 Fault-tolerant distributed state machines, FLP impossibility overview, leader election, log replication, and safety invariants in the Raft Consensus Algorithm.',
              '4.2 Byzantine fault tolerance (PBFT) message complexity bounds and quorum intersection requirements.',
            ],
          },
        ],
      ),
      buildAcademicPdf(
        'CS701 Lecture Notes: OS Internals & Algorithm Analysis',
        'Compiled Lecture Compendium · Modules 1–3 (Embedded Text + Scanned Board Handout)',
        [
          {
            heading: '1. Deadlock Avoidance and Banker Algorithm',
            paragraphs: [
              'Deadlock avoidance requires each process to declare its maximum claim for each resource type in advance. A system state is defined as safe if there exists at least one safe sequence <P1, P2, ..., Pn> such that every process Pi can satisfy its remaining Need[i] using currently Available resources plus resources held by all preceding processes Pj (j < i).',
              'FORMULA: Need[i, j] = Max[i, j] - Allocation[i, j]   |   Safety Check Complexity: O(m * n^2)',
              'In the Banker Algorithm safety check, Work is initialized to Available and Finish[i] is set to false for all n processes. We repeatedly locate an unfinished process i with Need[i] <= Work; upon finding one, we simulate completion by setting Work = Work + Allocation[i] and Finish[i] = true.',
              'Every safe state is guaranteed to be deadlock-free, whereas an unsafe state is not necessarily deadlocked immediately; rather, an unsafe state removes the operating system guarantee that deadlock can be avoided under worst-case future requests.',
            ],
          },
          {
            heading: '2. Page Replacement Policies & Belady Anomaly',
            paragraphs: [
              'When a page fault occurs and no free physical frame is available, the operating system selects a victim frame using a page replacement policy. Optimal (OPT / Belady MIN) replaces the page that will not be used for the longest future period and achieves the theoretical minimum fault count, serving as an offline benchmark.',
              'Belady anomaly occurs under FIFO page replacement when increasing the number of allocated physical page frames paradoxically causes an increase in the total number of page faults. For example, on reference string 1, 2, 3, 4, 1, 2, 5, 1, 2, 3, 4, 5, FIFO produces 9 faults with 3 frames but 10 faults with 4 frames.',
              'RULE: Stack algorithms (such as LRU and Optimal) satisfy the inclusion property and are mathematically immune to Belady anomaly.',
            ],
            table: {
              headers: ['Policy', 'Stack Property', 'Belady Anomaly', 'Implementation Cost'],
              rows: [
                ['FIFO', 'No', 'Yes (Vulnerable)', 'Low (Circular queue)'],
                ['Optimal (OPT)', 'Yes', 'No (Immune)', 'Offline only (Oracle)'],
                ['LRU', 'Yes', 'No (Immune)', 'Medium (Counters / Stack)'],
                ['Clock (2nd Chance)', 'No (Approx.)', 'Rare in practice', 'Low (Reference bit)'],
              ],
            },
          },
          {
            heading: '3. Divide-and-Conquer & The Master Theorem',
            paragraphs: [
              'The Master Theorem provides direct asymptotic bounds for divide-and-conquer recurrences of the form T(n) = aT(n/b) + f(n), where a >= 1, b > 1, and f(n) is asymptotically positive. We compare f(n) against the watershed function n^(log_b a).',
              'FORMULA: Case 1: f(n) = O(n^(log_b a - eps)) => T(n) = Theta(n^(log_b a))',
              'FORMULA: Case 2: f(n) = Theta(n^(log_b a) * log^k n) => T(n) = Theta(n^(log_b a) * log^(k+1) n)',
              'FORMULA: Case 3: f(n) = Omega(n^(log_b a + eps)) and a*f(n/b) <= c*f(n) => T(n) = Theta(f(n))',
              'For Merge Sort, T(n) = 2T(n/2) + Theta(n) gives a = 2, b = 2, watershed n^(log_2 2) = n, matching Case 2 with k = 0, yielding T(n) = Theta(n log n). For Strassen matrix multiplication, a = 7, b = 2, giving T(n) = Theta(n^(log_2 7)) approx O(n^2.807).',
            ],
          },
          {
            heading: '4. Thrashing & Denning Working-Set Model (Board Handout)',
            isSimulatedOcrScan: true,
            paragraphs: [
              'Thrashing occurs when a process spends more CPU time servicing continuous page faults than executing useful instructions. As multiprogramming degree rises past the physical memory knee, CPU utilization collapses sharply because ready processes queue behind the paging disk.',
              'Denning Working-Set Model defines the working set W(t, Delta) as the set of distinct pages referenced in the most recent Delta virtual time window. If total demand D = sum(WSS_i) exceeds total available physical frames m, the scheduler must suspend one or more processes to restore locality.',
              'FORMULA: D = Sum_{i=1..n} WSS_i   |   Thrashing condition: D > m (total available frames)',
              'Note: Choosing Delta too small fails to cover the active locality; choosing Delta too large spans multiple program phases and overestimates memory demand. Page-Fault Frequency (PFF) provides a practical direct feedback alternative using upper and lower fault-rate thresholds.',
            ],
          },
          {
            heading: '5. Virtual Memory & TLB Effective Access Time (EAT)',
            paragraphs: [
              'The Translation Lookaside Buffer (TLB) is a high-speed associative hardware cache that stores recent virtual-to-physical page frame translations. Let alpha denote the TLB hit ratio, epsilon be the TLB lookup latency, and m be the main memory access time.',
              'FORMULA: EAT = alpha * (epsilon + m) + (1 - alpha) * (epsilon + 2m) = epsilon + (2 - alpha) * m',
              'Example calculation: Given a TLB hit ratio alpha = 0.98, TLB lookup time epsilon = 10 ns, and main memory access time m = 100 ns, a TLB hit takes 110 ns while a TLB miss requires reading the page table in memory plus the target word (210 ns). The resulting Effective Access Time is 0.98(110) + 0.02(210) = 112 ns, representing only a 12 percent overhead over bare physical memory.',
              'Note on Dynamic Programming (brief lecture addendum): Dynamic programming applies when problems exhibit optimal substructure and overlapping subproblems, such as 0/1 Knapsack or Longest Common Subsequence, though full worked proofs are scheduled for the tutorial sheet.',
            ],
          },
        ],
      ),
    ]).then(([syllabusBytes, notesBytes]) => ({ syllabusBytes, notesBytes }));
  }
  return cachedDemoPdfsPromise;
}
