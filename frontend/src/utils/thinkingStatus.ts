import type { SubjectDomain } from './subjectArtwork';

/**
 * Cadence (ms) between consecutive creative academic status phrases.
 * Deliberately snappier than long-running coding agents so users enjoy
 * 2–3 rotating phrases during typical retrieval + synthesis turns, while
 * longer backend queries continue cycling through fresh scholarly quips.
 */
export const THINKING_ROTATION_MS = 1150;

const GENERAL_ACADEMIC_PHRASES: readonly string[] = [
  'Flipping through margin notes…',
  'Deciphering the professor’s handwriting…',
  'Cross-examining the syllabus…',
  'Highlighting the exam-worthy bits…',
  'Consulting the fine-print footnotes…',
  'Brewing late-night library espresso…',
  'Squinting at scanned handouts…',
  'Untangling dense lecture slides…',
  'Verifying page numbers twice…',
  'Separating signal from syllabus fluff…',
  'Transcribing chalkboard wisdom…',
  'Assembling airtight citations…',
  'Speed-reading the appendix…',
  'Negotiating with the bibliography…',
  'Checking if this is on the midterm…',
  'Dusting off the archival index…',
];

const SUBJECT_SPECIFIC_PHRASES: Record<SubjectDomain, readonly string[]> = {
  computer_science: [
    'Dodging Belady’s Anomaly…',
    'Preventing circular-wait deadlocks…',
    'Checking the TLB cache…',
    'Paging insights into memory…',
    'Unrolling the recursion tree…',
    'Resolving asymptotic bounds…',
  ],
  mathematics: [
    'Hunting for the Q.E.D.…',
    'Checking boundary conditions…',
    'Not leaving steps to the reader…',
    'Verifying convergence criteria…',
    'Tracing the proof by induction…',
  ],
  physics_astronomy: [
    'Assuming a spherical cow…',
    'Checking dimensional analysis…',
    'Conserving angular momentum…',
    'Calibrating the reference frame…',
    'Integrating along the trajectory…',
  ],
  biology_medicine: [
    'Unzipping the double helix…',
    'Tracing metabolic pathways…',
    'Cross-checking cellular mechanisms…',
    'Reviewing the anatomical atlas…',
    'Catalyzing a clear explanation…',
  ],
  history_humanities: [
    'Reading between primary sources…',
    'Annotating the archival margin…',
    'Cross-referencing the chronology…',
    'Contextualizing the historiography…',
    'Unrolling the parchment index…',
  ],
  general_atelier: [
    'Leafing through the compendium…',
    'Connecting cross-chapter threads…',
    'Sharpening the archival pencil…',
    'Synthesizing seminar notes…',
  ],
};

function createSeededRandom(seed: number): () => number {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function shuffleWithRng<T>(items: readonly T[], nextRand: () => number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Builds an interleaved, duplicate-free sequence of witty academic thinking
 * phrases biased toward the active coursework discipline, placing a crisp
 * subject-specific phrase within the first two beats.
 */
export function buildThinkingQueue(
  domain: SubjectDomain,
  seed: number = Date.now(),
): string[] {
  const rand = createSeededRandom(seed);
  const subjectPool = shuffleWithRng(
    SUBJECT_SPECIFIC_PHRASES[domain] ?? SUBJECT_SPECIFIC_PHRASES.general_atelier,
    rand,
  );
  const generalPool = shuffleWithRng(GENERAL_ACADEMIC_PHRASES, rand);

  const result: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (phrase: string | undefined) => {
    if (!phrase || seen.has(phrase)) return;
    seen.add(phrase);
    result.push(phrase);
  };

  // Interleave 1 subject-specific phrase every 2 general academic phrases
  // so domain flavor surfaces early without feeling repetitive.
  let sIdx = 0;
  let gIdx = 0;
  const startWithSubject = rand() < 0.65;

  if (startWithSubject) {
    pushUnique(subjectPool[sIdx++]);
  }

  while (sIdx < subjectPool.length || gIdx < generalPool.length) {
    pushUnique(generalPool[gIdx++]);
    pushUnique(generalPool[gIdx++]);
    pushUnique(subjectPool[sIdx++]);
  }

  return result;
}

/**
 * Safely resolves the phrase for any non-negative rotation step, wrapping
 * seamlessly around the queue without returning undefined.
 */
export function getThinkingPhraseAt(
  queue: readonly string[],
  step: number,
): string {
  if (queue.length === 0) return 'Synthesizing source-grounded response…';
  const safeIndex = ((step % queue.length) + queue.length) % queue.length;
  return queue[safeIndex];
}
