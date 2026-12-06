import type { ChatMessage, SourceDocument } from '../types/contracts';
import { detectSubjectDomain, type SubjectDomain } from './subjectDomain';

import csDarkImg from '../assets/images/artwork_cs_dark.webp';
import csLightImg from '../assets/images/artwork_cs_light.webp';
import mathDarkImg from '../assets/images/artwork_math_dark.webp';
import mathLightImg from '../assets/images/artwork_math_light.webp';
import physDarkImg from '../assets/images/artwork_phys_dark.webp';
import physLightImg from '../assets/images/artwork_phys_light.webp';
import bioDarkImg from '../assets/images/artwork_bio_dark.webp';
import bioLightImg from '../assets/images/artwork_bio_light.webp';
import histDarkImg from '../assets/images/artwork_hist_dark.webp';
import histLightImg from '../assets/images/artwork_hist_light.webp';
import atelierDarkImg from '../assets/images/artwork_atelier_dark.webp';
import atelierLightImg from '../assets/images/artwork_atelier_light.webp';
import lampDomeCutoutImg from '../assets/images/study_lamp_dome_cutout.webp';

export type { SubjectDomain };
export { detectSubjectDomain };

export const STUDIO_LAMP_DOME_SRC = lampDomeCutoutImg;

export interface SubjectArtworkSpec {
  domain: SubjectDomain;
  label: string;
  motif: string;
  /** Dark-mode obsidian studio sculpture (Retina 512×512 WebP) */
  imagePath: string;
  /** Native daylight alabaster & brushed-steel studio sculpture for Light Mode (Retina 512×512 WebP) */
  lightImagePath: string;
  alt: string;
}

export const SUBJECT_ARTWORKS: Record<SubjectDomain, SubjectArtworkSpec> = {
  computer_science: {
    domain: 'computer_science',
    label: 'Computer Science',
    motif: 'Algorithmic Architecture',
    imagePath: csDarkImg,
    lightImagePath: csLightImg,
    alt: 'Sculptural geometric lattice with travertine stone and champagne-brass pathways representing computer science',
  },
  mathematics: {
    domain: 'mathematics',
    label: 'Mathematics',
    motif: 'Topological Forms',
    imagePath: mathDarkImg,
    lightImagePath: mathLightImg,
    alt: 'Sculptural Klein bottle entwined with brushed steel and brass geodesic rings representing mathematics',
  },
  physics_astronomy: {
    domain: 'physics_astronomy',
    label: 'Physics & Astronomy',
    motif: 'Celestial Mechanics',
    imagePath: physDarkImg,
    lightImagePath: physLightImg,
    alt: 'Sculptural armillary sphere in stone, brushed steel, and brass representing physics and astronomy',
  },
  biology_medicine: {
    domain: 'biology_medicine',
    label: 'Life Sciences',
    motif: 'Molecular Botany',
    imagePath: bioDarkImg,
    lightImagePath: bioLightImg,
    alt: 'Frosted glass botanical fern intertwined with metallic double-helix lattice representing life sciences',
  },
  history_humanities: {
    domain: 'history_humanities',
    label: 'Humanities & History',
    motif: 'Classical Archive',
    imagePath: histDarkImg,
    lightImagePath: histLightImg,
    alt: 'Fluted classical marble column intersected by a brushed brass architectural arch representing humanities',
  },
  general_atelier: {
    domain: 'general_atelier',
    label: 'Academic Studio',
    motif: 'Archival Prism',
    imagePath: atelierDarkImg,
    lightImagePath: atelierLightImg,
    alt: 'Architectural stone prism intersecting brushed steel and brass astrolabe rings representing multidisciplinary scholarship',
  },
};

/**
 * Module-level retained HTMLImageElement cache.
 * Holding references to decoded Image instances prevents Chromium from evicting
 * decoded bitmaps between Light <-> Dark toggles and Space switches (0ms paint).
 */
const DECODED_IMAGE_CACHE = new Map<string, HTMLImageElement>();

export function preloadImageAsset(src: string): void {
  if (typeof window === 'undefined' || !src) return;
  if (DECODED_IMAGE_CACHE.has(src)) return;

  const img = new Image();
  img.decoding = 'sync';
  img.src = src;
  DECODED_IMAGE_CACHE.set(src, img);

  if (typeof img.decode === 'function') {
    img.decode().catch(() => {
      // Safe no-op; browser will still render via normal image pipeline
    });
  }
}

/**
 * Eagerly fetches and decodes both theme lighting twins for a subject sculpture
 * plus the overhead study lamp dome so Light <-> Dark transitions have 0ms delay.
 */
export function preloadArtworkPair(spec: SubjectArtworkSpec): void {
  preloadImageAsset(STUDIO_LAMP_DOME_SRC);
  preloadImageAsset(spec.imagePath);
  preloadImageAsset(spec.lightImagePath);
}

let idlePreloadScheduled = false;

/**
 * Immediately warms the prioritized domain + lamp, then decodes every remaining
 * subject discipline during browser idle time (~166 KB total across all 13 assets).
 */
export function warmAllStudioArtworks(priorityDomain: SubjectDomain = 'computer_science'): void {
  if (typeof window === 'undefined') return;
  preloadArtworkPair(SUBJECT_ARTWORKS[priorityDomain]);

  if (idlePreloadScheduled) return;
  idlePreloadScheduled = true;

  const warmRest = () => {
    for (const spec of Object.values(SUBJECT_ARTWORKS)) {
      preloadImageAsset(spec.imagePath);
      preloadImageAsset(spec.lightImagePath);
    }
  };

  const idle = (
    globalThis as typeof globalThis & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    }
  ).requestIdleCallback;

  if (idle) {
    idle(warmRest, { timeout: 600 });
  } else {
    globalThis.setTimeout(warmRest, 120);
  }
}

/**
 * Deterministically detects the academic discipline of the active studio from
 * its workspace title, uploaded PDF source filenames, and recent conversation turns,
 * returning the curated fine-art backdrop spec for the chat canvas.
 */
export function detectSubjectArtwork(input: {
  workspaceName?: string | null;
  sources?: Pick<SourceDocument, 'filename'>[];
  messages?: Pick<ChatMessage, 'role' | 'content'>[];
}): SubjectArtworkSpec {
  return SUBJECT_ARTWORKS[detectSubjectDomain(input)];
}
