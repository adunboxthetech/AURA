import type { ChatMessage, SourceDocument } from '../types/contracts';

export type SubjectDomain =
  | 'computer_science'
  | 'mathematics'
  | 'physics_astronomy'
  | 'biology_medicine'
  | 'history_humanities'
  | 'general_atelier';

const DOMAIN_KEYWORDS: Record<Exclude<SubjectDomain, 'general_atelier'>, RegExp[]> = {
  computer_science: [
    /\bcs\d*\b/i,
    /\bcomputer\s*science\b/i,
    /\boperating\s*systems?\b/i,
    /\balgorithms?\b/i,
    /\bdata\s*structures?\b/i,
    /\bcompiler/i,
    /\bkernel\b/i,
    /\bdistributed\s*systems?\b/i,
    /\bmachine\s*learning\b/i,
    /\bdeep\s*learning\b/i,
    /\bneural\s*net/i,
    /\bdatabases?\b/i,
    /\bsql\b/i,
    /\bnetworking\b/i,
    /\bnetworks?\b/i,
    /\bcryptography\b/i,
    /\bsoftware\b/i,
    /\bautomata\b/i,
    /\bdeadlock\b/i,
    /\bvirtual\s*memory\b/i,
    /\btlb\b/i,
    /\bprogramming\b/i,
    /\b(?:os|ai|ml|nlp)\b/i,
  ],
  mathematics: [
    /\bmath\d*\b/i,
    /\bmathematics\b/i,
    /\bcalculus\b/i,
    /\blinear\s*algebra\b/i,
    /\babstract\s*algebra\b/i,
    /\btopology\b/i,
    /\bgeometry\b/i,
    /\bprobability\b/i,
    /\bstatistics\b/i,
    /\bdifferential\s*equations?\b/i,
    /\breal\s*analysis\b/i,
    /\bcomplex\s*analysis\b/i,
    /\bnumber\s*theory\b/i,
    /\bcombinatorics\b/i,
    /\bdiscrete\s*math/i,
    /\bstochastic\b/i,
  ],
  physics_astronomy: [
    /\bphys\d*\b/i,
    /\bphysics\b/i,
    /\bquantum\b/i,
    /\bthermodynamics\b/i,
    /\belectromagnetism\b/i,
    /\bmechanics\b/i,
    /\brelativity\b/i,
    /\bastrophysics\b/i,
    /\bastronomy\b/i,
    /\bcosmology\b/i,
    /\boptics\b/i,
    /\bphotonics\b/i,
    /\bkinematics\b/i,
    /\bfluid\s*dynamics\b/i,
    /\bsemiconductor\b/i,
    /\belectrical\s*engineering\b/i,
  ],
  biology_medicine: [
    /\bbio\d*\b/i,
    /\bbiology\b/i,
    /\bgenetics\b/i,
    /\bgenomics\b/i,
    /\bmolecular\b/i,
    /\bbiochemistry\b/i,
    /\bneuroscience\b/i,
    /\banatomy\b/i,
    /\bphysiology\b/i,
    /\bmedicine\b/i,
    /\bmedical\b/i,
    /\bimmunology\b/i,
    /\bmicrobiology\b/i,
    /\bpharmacology\b/i,
    /\becology\b/i,
    /\bbotany\b/i,
    /\bchemistry\b/i,
    /\borganic\s*chem/i,
    /\bcell\s*biology\b/i,
    /\bdna\b/i,
  ],
  history_humanities: [
    /\bhist\d*\b/i,
    /\bhistory\b/i,
    /\bphilosophy\b/i,
    /\bliterature\b/i,
    /\bclassics\b/i,
    /\beconomics\b/i,
    /\becon\d*\b/i,
    /\blaw\b/i,
    /\bjurisprudence\b/i,
    /\bpolitics\b/i,
    /\bpolitical\b/i,
    /\bsociology\b/i,
    /\banthropology\b/i,
    /\barchitecture\b/i,
    /\bart\s*history\b/i,
    /\bethics\b/i,
    /\barchaeology\b/i,
    /\bmedieval\b/i,
    /\brenaissance\b/i,
    /\bhistorical\b/i,
  ],
};

function scoreTextForDomains(
  text: string,
  weight: number,
  scores: Record<Exclude<SubjectDomain, 'general_atelier'>, number>,
): void {
  if (!text.trim()) return;
  const normalized = text.replace(/[_./-]+/g, ' ');
  for (const domain of Object.keys(DOMAIN_KEYWORDS) as Array<
    Exclude<SubjectDomain, 'general_atelier'>
  >) {
    for (const pattern of DOMAIN_KEYWORDS[domain]) {
      if (pattern.test(normalized)) {
        scores[domain] += weight;
      }
    }
  }
}

/**
 * Pure deterministic academic subject classifier (zero binary/DOM imports so it is
 * directly unit-testable under node:test).
 */
export function detectSubjectDomain(input: {
  workspaceName?: string | null;
  sources?: Pick<SourceDocument, 'filename'>[];
  messages?: Pick<ChatMessage, 'role' | 'content'>[];
}): SubjectDomain {
  const scores: Record<Exclude<SubjectDomain, 'general_atelier'>, number> = {
    computer_science: 0,
    mathematics: 0,
    physics_astronomy: 0,
    biology_medicine: 0,
    history_humanities: 0,
  };

  if (input.workspaceName) {
    scoreTextForDomains(input.workspaceName, 3, scores);
  }

  if (input.sources && input.sources.length > 0) {
    for (const src of input.sources) {
      scoreTextForDomains(src.filename, 2, scores);
    }
  }

  if (input.messages && input.messages.length > 0) {
    const recent = input.messages.slice(-4);
    for (const msg of recent) {
      scoreTextForDomains(msg.content.slice(0, 260), 1, scores);
    }
  }

  let bestDomain: SubjectDomain = 'general_atelier';
  let bestScore = 0;

  for (const domain of Object.keys(scores) as Array<
    Exclude<SubjectDomain, 'general_atelier'>
  >) {
    if (scores[domain] > bestScore) {
      bestScore = scores[domain];
      bestDomain = domain;
    }
  }

  return bestDomain;
}
