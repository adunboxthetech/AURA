import type {
  ChatMessage,
  CitationItem,
  GroundingMode,
  WebCitationItem,
} from '../types/contracts';

export type ChatMessageLike = Pick<ChatMessage, 'content' | 'grounding_mode' | 'web_citations_json'>
  & Partial<Pick<ChatMessage, 'citations_json'>>;

export interface NormalizedPdfCitation {
  kind: 'pdf';
  key: string;
  citationIndex: number | null;
  sourceLabel: string;
  fullSourceName: string;
  pageLabel: string;
  citation: CitationItem;
}

export interface NormalizedWebCitation {
  kind: 'web';
  key: string;
  citationIndex: number | null;
  sourceLabel: string;
  title: string;
  domain: string;
  url: string;
  citation: WebCitationItem;
}

export type NormalizedCitation = NormalizedPdfCitation | NormalizedWebCitation;

export type CitationPrepareMode =
  | 'none'
  | 'indexed'
  | 'legacy_candidate'
  | 'legacy_compact';

export interface PreparedMessageCitations {
  mode: CitationPrepareMode;
  groundingKind: GroundingMode;
  isLegacyFormat: boolean;
  pdfItems: NormalizedPdfCitation[];
  webItems: NormalizedWebCitation[];
  byKey: Map<string, NormalizedCitation>;
  byIndex: Map<number, NormalizedCitation>;
  droppedUnsafeWebCount: number;
}

export interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
  data?: {
    hName?: string;
    hProperties?: Record<string, string | number | boolean>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

const SKIP_NODE_TYPES = new Set([
  'code',
  'inlineCode',
  'math',
  'inlineMath',
  'html',
  'link',
  'linkReference',
  'definition',
  'image',
  'imageReference',
  'yaml',
  'toml',
]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const WHITESPACE_RE = /\s/;
const MAX_LEGACY_MARKER_ID = 99;

const BRACKET_CONTENT = '\\[\\s*\\d+(?:\\s*[,;]\\s*\\d+)*\\s*\\]';
// Require non-word/non-bracket boundary so array indexing like arr[1] / dp[1][2] and [[1] stay plain text.
const ADJACENT_MARKER_RUN_RE = new RegExp(
  `(?<![A-Za-z0-9_\\[\\]])${BRACKET_CONTENT}(?:(?:[ \\t]*[,;][ \\t]*|[ \\t]*)${BRACKET_CONTENT})*`,
  'g',
);

export function extractSafeHttpUrl(
  rawUrl: unknown,
): { href: string; domain: string } | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed) || trimmed.includes('\\') ||
      CONTROL_CHAR_RE.test(trimmed) || WHITESPACE_RE.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (!parsed.hostname || parsed.username.length > 0 || parsed.password.length > 0) {
    return null;
  }
  const domain = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (!domain.includes('.') || /(?:^|\.)(localhost|local|internal|lan|corp)$/.test(domain) ||
      /^(?:127|10|0|192\.168|169\.254|172\.(?:1[6-9]|2\d|3[01]))\./.test(domain)) return null;
  return { href: parsed.href, domain };
}

export function formatSourceShortName(
  sourceName: string,
  maxLen = 20,
): string {
  const cleaned = sourceName.replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'Source';
  const withoutPdf = cleaned.replace(/\.pdf$/i, '').trim() || cleaned;
  if (withoutPdf.length <= maxLen) return withoutPdf;
  return `${withoutPdf.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function formatPageLabel(pageStart: number, pageEnd: number): string {
  const safeStart = Number.isFinite(pageStart) && pageStart >= 1 ? Math.floor(pageStart) : 1;
  const safeEnd =
    Number.isFinite(pageEnd) && pageEnd >= safeStart ? Math.floor(pageEnd) : safeStart;
  return safeEnd > safeStart ? `p. ${safeStart}–${safeEnd}` : `p. ${safeStart}`;
}

export function formatChipLabel(items: readonly NormalizedCitation[]): string {
  if (items.length === 0) return '';
  const first = items[0];
  if (items.length === 1) {
    if (first.kind === 'pdf') {
      const page = Math.max(1, Math.floor(first.citation.page_start));
      return `${first.sourceLabel} p.${page}`;
    }
    return first.sourceLabel;
  }
  return `${first.sourceLabel} +${items.length - 1}`;
}

export function buildGroupAriaLabel(
  items: readonly NormalizedCitation[],
  options?: { isLegacyFormat?: boolean },
): string {
  if (items.length === 0) return 'Citations';
  const legacySuffix = options?.isLegacyFormat ? ', from earlier reply format' : '';
  const first = items[0];
  if (items.length === 1) {
    if (first.kind === 'pdf') {
      const method = first.citation.extraction_method === 'ocr' ? ' (OCR)' : '';
      return `Citation: ${first.fullSourceName}, ${first.pageLabel}${method}${legacySuffix}. Press Enter to inspect passage.`;
    }
    const label = first.title || first.domain;
    return `Web citation: ${label} (${first.domain})${legacySuffix}. Press Enter to view link.`;
  }
  const firstDesc =
    first.kind === 'pdf'
      ? `${first.fullSourceName}, ${first.pageLabel}`
      : first.title || first.domain;
  return `${items.length} citations starting with ${firstDesc} and ${items.length - 1} more${legacySuffix}. Press Enter to view all sources.`;
}

function parseValidCitationIndex(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    return null;
  }
  return value;
}

function isUsablePdfCitation(value: unknown): value is CitationItem {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<CitationItem>;
  return (
    typeof candidate.chunk_id === 'string' &&
    typeof candidate.source_id === 'string' &&
    typeof candidate.source_name === 'string' &&
    typeof candidate.page_start === 'number' &&
    Number.isFinite(candidate.page_start) &&
    candidate.page_start >= 1
  );
}

export function prepareMessageCitations(
  msg: Pick<ChatMessageLike, 'citations_json' | 'web_citations_json' | 'grounding_mode'>,
): PreparedMessageCitations {
  const rawPdf = Array.isArray(msg.citations_json) ? msg.citations_json : [];
  const rawWeb = Array.isArray(msg.web_citations_json) ? msg.web_citations_json : [];
  const groundingKind = msg.grounding_mode ?? 'sources';

  // Detect explicit citation_index on raw inputs so an unsafe dropped web URL never triggers legacy heuristics.
  const hasExplicitIndex =
    rawPdf.some((item) => item && parseValidCitationIndex(item.citation_index) !== null) ||
    rawWeb.some((item) => item && parseValidCitationIndex(item.citation_index) !== null);

  const byKey = new Map<string, NormalizedCitation>();
  const byIndex = new Map<number, NormalizedCitation>();
  const pdfItems: NormalizedPdfCitation[] = [];
  const webItems: NormalizedWebCitation[] = [];
  let droppedUnsafeWebCount = 0;

  for (let i = 0; i < rawPdf.length; i++) {
    const raw = rawPdf[i];
    if (!isUsablePdfCitation(raw)) continue;
    const key = `pdf:${pdfItems.length}`;
    const citationIndex = parseValidCitationIndex(raw.citation_index);
    const fullSourceName = raw.source_name.trim() || 'Source';
    const normalized: NormalizedPdfCitation = {
      kind: 'pdf',
      key,
      citationIndex,
      sourceLabel: formatSourceShortName(fullSourceName, 20),
      fullSourceName,
      pageLabel: formatPageLabel(raw.page_start, raw.page_end),
      citation: raw,
    };
    pdfItems.push(normalized);
  }

  for (let i = 0; i < rawWeb.length; i++) {
    const raw = rawWeb[i];
    if (!raw || typeof raw !== 'object') {
      droppedUnsafeWebCount++;
      continue;
    }
    const safeUrl = extractSafeHttpUrl(raw.url);
    if (!safeUrl) {
      droppedUnsafeWebCount++;
      continue;
    }
    const key = `web:${webItems.length}`;
    const citationIndex = parseValidCitationIndex(raw.citation_index);
    const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : safeUrl.domain;
    const normalized: NormalizedWebCitation = {
      kind: 'web',
      key,
      citationIndex,
      sourceLabel: formatSourceShortName(safeUrl.domain, 22),
      title,
      domain: safeUrl.domain,
      url: safeUrl.href,
      citation: raw,
    };
    webItems.push(normalized);
  }

  const items = [...pdfItems, ...webItems];
  const ambiguous = new Set<number>();
  for (const item of items) {
    byKey.set(item.key, item);
    if (item.citationIndex === null) continue;
    if (byIndex.has(item.citationIndex)) ambiguous.add(item.citationIndex);
    byIndex.set(item.citationIndex, item);
  }
  for (const index of ambiguous) byIndex.delete(index);
  const mode = hasExplicitIndex ? 'indexed' : !items.length ? 'none'
    : (pdfItems.length && webItems.length) || items.length !== rawPdf.length + rawWeb.length
      ? 'legacy_compact' : 'legacy_candidate';
  return {
    mode, groundingKind, pdfItems, webItems, byKey, byIndex, droppedUnsafeWebCount,
    isLegacyFormat: mode === 'legacy_compact' || mode === 'legacy_candidate',
  };
}

// Only visit prose nodes. Rewriting raw markdown also changes code, links and equations.
function mapProse(node: MdastNode, replace: (value: string) => MdastNode[]) {
  if (!node.children || SKIP_NODE_TYPES.has(node.type)) return;
  node.children = node.children.flatMap(child => {
    if (child.type === 'text' && child.value?.includes('[')) return replace(child.value);
    mapProse(child, replace);
    return [child];
  });
}

const textNode = (value: string): MdastNode => ({ type: 'text', value });
const numbers = (run: string) => Array.from(run.matchAll(/\d+/g), m => Number(m[0]));

export function createRemarkInlineCitations(prepared: PreparedMessageCitations) {
  return function remarkInlineCitations() {
    return (tree: MdastNode) => {
      const { mode, byKey, isLegacyFormat, groundingKind } = prepared;
      if (mode === 'none' && groundingKind !== 'general') return;
      const index = new Map(prepared.byIndex);
      if (mode === 'legacy_candidate') {
        // Older responses list citations in first-appearance order, even for sparse indices.
        const ids = new Set<number>();
        mapProse(tree, value => {
          for (const [run] of value.matchAll(ADJACENT_MARKER_RUN_RE)) {
            for (const n of numbers(run)) if (n > 0 && n <= MAX_LEGACY_MARKER_ID) ids.add(n);
          }
          return [textNode(value)];
        });
        if (ids.size === byKey.size) {
          const items = Array.from(byKey.values());
          Array.from(ids).forEach((n, i) => index.set(n, items[i]));
        }
      }
      if (isLegacyFormat && !index.size) {
        tree.children?.push({
          type: 'auraCitationFooter',
          data: { hName: 'aura-citation-footer', hProperties: {
            'data-pdf-keys': prepared.pdfItems.map(i => i.key).join(','),
            'data-web-keys': prepared.webItems.map(i => i.key).join(','),
          } },
        });
        return;
      }
      mapProse(tree, value => {
        const result: MdastNode[] = [];
        let cursor = 0;
        for (const match of value.matchAll(ADJACENT_MARKER_RUN_RE)) {
          const ids = numbers(match[0]);
          const keys = new Set(ids.map(n => index.get(n)?.key).filter(Boolean));
          if (!keys.size && groundingKind !== 'general') continue;
          result.push(textNode(value.slice(cursor, match.index)));
          if (keys.size) result.push({
            type: 'auraCitationGroup',
            data: { hName: 'aura-citation-group', hProperties: {
              'data-citation-keys': Array.from(keys).join(','),
              'data-citation-legacy': String(isLegacyFormat),
            } },
          });
          cursor = match.index + match[0].length;
        }
        result.push(textNode(value.slice(cursor)));
        return result;
      });
    };
  };
}

export function resolveKeysFromPrepared(rawKeys: unknown, prepared: PreparedMessageCitations) {
  if (typeof rawKeys !== 'string') return [];
  return rawKeys.split(',').flatMap(key => prepared.byKey.get(key) ?? []);
}
