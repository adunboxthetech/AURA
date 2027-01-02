import { register } from 'node:module';

register(
  `data:text/javascript,${encodeURIComponent(`
    export async function load(url, context, nextLoad) {
      if (url.includes('?url')) {
        return { format: 'module', shortCircuit: true, source: 'export default "/stub-worker.mjs";' };
      }
      if (url.endsWith('.webp') || url.endsWith('.png') || url.endsWith('.svg')) {
        return { format: 'module', shortCircuit: true, source: 'export default "/stub-asset";' };
      }
      if (url.endsWith('.css')) {
        return { format: 'module', shortCircuit: true, source: 'export default {};' };
      }
      return nextLoad(url, context);
    }
  `)}`,
  import.meta.url,
);

import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ChatMessage, CitationItem, SourceDocument } from '../types/contracts';
import {
  buildGroupAriaLabel,
  extractSafeHttpUrl,
  formatChipLabel,
  formatPageLabel,
  formatSourceShortName,
  prepareMessageCitations,
} from '../utils/inlineCitations';

const {
  CitationPopoverItemList,
  GroundedMarkdown,
  GroundingBadge,
  InlineCitationGroup,
  computePopoverPosition,
  getNextFocusableIndex,
} = await import('./InlineCitations');
const { ChatPanel } = await import('./ChatPanel');

const PDF_A: CitationItem = {
  citation_index: 1,
  chunk_id: 'chunk-a',
  source_id: 'src-a',
  source_name: 'Operating Systems Notes.pdf',
  page_start: 4,
  page_end: 4,
  excerpt: 'Deadlock requires mutual exclusion, hold and wait, no preemption, and circular wait.',
  extraction_method: 'embedded',
};

const PDF_B_OCR: CitationItem = {
  citation_index: 3,
  chunk_id: 'chunk-b',
  source_id: 'src-b',
  source_name: 'Scanned Algorithms PYQ.pdf',
  page_start: 17,
  page_end: 18,
  excerpt: 'Prim grows one minimum spanning tree using a priority queue.',
  extraction_method: 'ocr',
};

const PDF_C: CitationItem = {
  citation_index: 5,
  chunk_id: 'chunk-c',
  source_id: 'src-c',
  source_name: 'Graph Theory Handout.pdf',
  page_start: 9,
  page_end: 9,
  excerpt: 'A tree with n vertices has exactly n - 1 edges.',
  extraction_method: 'embedded',
};

function stripIndex(item: CitationItem): CitationItem {
  const { citation_index: _unused, ...rest } = item;
  return rest;
}

function collectElements(node: ReactNode, out: ReactElement<Record<string, unknown>>[] = []): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown>>;
  out.push(el);
  if (el.props.children !== undefined) {
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

const noop = () => {};
const asyncNoop = async () => {};

test('extractSafeHttpUrl accepts only credential-free http(s) URLs and strips www.', () => {
  assert.deepEqual(extractSafeHttpUrl('https://www.example.edu/docs/os?page=2'), {
    href: 'https://www.example.edu/docs/os?page=2',
    domain: 'example.edu',
  });
  assert.deepEqual(extractSafeHttpUrl('http://sub.domain.org/path'), {
    href: 'http://sub.domain.org/path',
    domain: 'sub.domain.org',
  });

  const rejected = [
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'ftp://example.com/file.pdf',
    '/relative/path',
    '//evil.example/path',
    'https://user:pass@evil.example/path',
    'https://trusted.edu@evil.example/',
    'https://evil.example/a b',
    'https://evil.example/\nfoo',
    'not a url',
    '',
    null,
    undefined,
  ];
  for (const url of rejected) {
    assert.equal(extractSafeHttpUrl(url), null, `Expected rejection for ${String(url)}`);
  }
});

test('chip formatting helpers produce concise labels and clear accessible descriptions', () => {
  assert.equal(formatSourceShortName('Operating Systems Notes.pdf', 20), 'Operating Systems N…');
  assert.equal(formatSourceShortName('Trees.pdf', 20), 'Trees');
  assert.equal(formatPageLabel(4, 4), 'p. 4');
  assert.equal(formatPageLabel(17, 18), 'p. 17–18');

  const prepared = prepareMessageCitations({
    grounding_mode: 'mixed',
    citations_json: [PDF_A, PDF_B_OCR],
    web_citations_json: [{ citation_index: 2, title: 'MDN Web Docs', url: 'https://developer.mozilla.org/en-US/' }],
  });
  const pdfOne = prepared.byIndex.get(1)!;
  const webTwo = prepared.byIndex.get(2)!;
  const pdfThree = prepared.byIndex.get(3)!;

  assert.equal(formatChipLabel([pdfOne]), 'Operating Systems N… p.4');
  assert.equal(formatChipLabel([pdfOne, webTwo, pdfThree]), 'Operating Systems N… +2');
  assert.match(buildGroupAriaLabel([pdfOne]), /Operating Systems Notes\.pdf, p\. 4/);
  assert.match(buildGroupAriaLabel([pdfThree]), /\(OCR\)/);
  assert.match(buildGroupAriaLabel([pdfOne, webTwo]), /2 citations starting with Operating Systems Notes\.pdf, p\. 4 and 1 more/);
  assert.match(buildGroupAriaLabel([pdfOne], { isLegacyFormat: true }), /earlier reply format/);
});

test('renders inline single and grouped citations via ReactMarkdown without trailing dumps', () => {
  const html = renderToStaticMarkup(
    createElement(GroundedMarkdown, {
      onCite: noop,
      msg: {
        grounding_mode: 'mixed',
        content:
          'Deadlock has four conditions [1][2], and spanning trees are acyclic [3, 5]. Also [1] [2] and [1], [2] and [1; 2] group cleanly, while duplicates [1][1] collapse.',
        citations_json: [PDF_A, PDF_B_OCR, PDF_C],
        web_citations_json: [
          {
            citation_index: 2,
            title: 'Wikipedia Deadlock',
            url: 'https://en.wikipedia.org/wiki/Deadlock',
          },
        ],
      },
    }),
  );

  // Grounding mode badge distinguishes mixed answers.
  assert.match(html, /Uploaded sources \+ Web/);
  // No trailing footer dump when every valid citation is placed inline.
  assert.doesNotMatch(html, /data-citation-footer=/);
  assert.doesNotMatch(html, /Cited passages/);
  // Mixed group chips show source +1 with dual tone.
  const mixedChips = html.match(/data-citation-chip="mixed" data-citation-count="2"/g) ?? [];
  assert.equal(mixedChips.length, 4, 'Expected [1][2], [1] [2], [1], [2], and [1; 2] to each render one mixed chip');
  // PDF group chip [3, 5] shows +1 and sage/teal tone.
  assert.match(html, /data-citation-chip="pdf" data-citation-count="2"/);
  assert.match(html, /Scanned Algorithms…<\/span><span[^>]*>\+1/);
  // Duplicate [1][1] collapses to a single count=1 chip.
  assert.match(html, /data-citation-chip="pdf" data-citation-count="1"/);
  // Raw bracket markers should not remain in rendered prose.
  assert.doesNotMatch(html, /\[1\]/);
  assert.doesNotMatch(html, /\[2\]/);
  assert.doesNotMatch(html, /\[3, 5\]/);
});

test('maps sparse indices without shifting unknown references in a group', () => {
  const html = renderToStaticMarkup(
    createElement(GroundedMarkdown, {
      onCite: noop,
      msg: {
        grounding_mode: 'sources',
        content: 'First [2] then unknown [1], mixed run [99], [2], and [2, 99], and [2][99][5]. Separate [5].',
        citations_json: [
          { ...PDF_A, citation_index: 2 },
          { ...PDF_C, citation_index: 5 },
        ],
        web_citations_json: [],
      },
    }),
  );

  assert.match(html, />Operating Systems N… p\.4</);
  assert.match(html, />Graph Theory Handout p\.9</);
  assert.match(html, /data-citation-count="2"/);
  assert.match(html, /unknown \[1\]/);
  assert.doesNotMatch(html, /data-citation-count="3"/);

  assert.doesNotMatch(html, /data-citation-footer=/);
});

test('does not attach unreferenced indexed citations', () => {
  const html = renderToStaticMarkup(
    createElement(GroundedMarkdown, {
      onCite: noop,
      msg: {
        grounding_mode: 'sources',
        content: 'Only first source cited inline [1].',
        citations_json: [PDF_A, { ...PDF_B_OCR, citation_index: 2 }],
        web_citations_json: [],
      },
    }),
  );

  assert.doesNotMatch(html, /data-citation-footer=/);
  assert.doesNotMatch(html, /Additional sources/);
  assert.doesNotMatch(html, /Scanned Algorithms… p\.17/);
});

test('legacy answers without citation_index map first-appearance sparse order when unambiguous', () => {
  const html = renderToStaticMarkup(
    createElement(GroundedMarkdown, {
      onCite: noop,
      msg: {
        grounding_mode: 'sources',
        content: 'First claim [3], second claim [1], repeated [3], third claim [5]. Also year [2024].',
        citations_json: [stripIndex(PDF_B_OCR), stripIndex(PDF_A), stripIndex(PDF_C)],
        web_citations_json: [],
      },
    }),
  );

  // [3] -> first item (PDF_B_OCR, p.17), [1] -> second item (PDF_A, p.4), [5] -> third item (PDF_C, p.9)
  const firstChip = html.indexOf('Scanned Algorithms… p.17');
  const secondChip = html.indexOf('Operating Systems N… p.4');
  const thirdChip = html.indexOf('Graph Theory Handout p.9');
  assert.ok(firstChip > -1 && secondChip > firstChip && thirdChip > secondChip);
  assert.match(html, /\[2024\]/);
  assert.doesNotMatch(html, /data-citation-footer=/);
});

test('unmarked and ambiguous legacy answers fall back conservatively to compact grouped chip', () => {
  const unmarked = renderToStaticMarkup(
    createElement(GroundedMarkdown, {
      onCite: noop,
      msg: {
        grounding_mode: 'sources',
        content: 'A tree with n vertices has n minus 1 edges and no cycles.',
        citations_json: [stripIndex(PDF_A), stripIndex(PDF_B_OCR), stripIndex(PDF_C)],
        web_citations_json: [],
      },
    }),
  );
  assert.match(unmarked, /data-citation-footer="legacy_compact"/);
  assert.match(unmarked, /Cited sources · Earlier format/);
  // One compact grouped chip (+2), NOT three separate trailing pills.
  assert.equal((unmarked.match(/data-citation-chip="pdf"/g) ?? []).length, 1);
  assert.match(unmarked, /data-citation-count="3"/);
  assert.match(unmarked, /Operating Systems N…<\/span><span[^>]*>\+2/);

  const ambiguous = renderToStaticMarkup(
    createElement(GroundedMarkdown, {
      onCite: noop,
      msg: {
        grounding_mode: 'sources',
        content: 'Notes discuss graphs [1], trees [2], and cycles [4].',
        citations_json: [stripIndex(PDF_A), stripIndex(PDF_C)],
        web_citations_json: [],
      },
    }),
  );
  assert.match(ambiguous, /data-citation-footer="legacy_compact"/);
  // Markers remain plain text because count (3) != items (2).
  assert.match(ambiguous, /\[1\]/);
  assert.match(ambiguous, /\[2\]/);
  assert.match(ambiguous, /\[4\]/);
  assert.equal((ambiguous.match(/data-citation-chip="pdf"/g) ?? []).length, 1);
  assert.match(ambiguous, /data-citation-count="2"/);
});

test('distinguishes legacy web_fallback, new web, new indexed web_fallback, legacy mixed, and general unverified', () => {
  const legacyWebFallback = renderToStaticMarkup(
    createElement(GroundedMarkdown, {
      onCite: noop,
      msg: {
        grounding_mode: 'web_fallback',
        content: 'Found online [1].',
        citations_json: [],
        web_citations_json: [{ title: 'Example', url: 'https://example.org/a' }],
      },
    }),
  );
  assert.match(legacyWebFallback, /Not in your uploaded sources · Web search/);
  assert.match(legacyWebFallback, /Earlier format/);
  assert.doesNotMatch(legacyWebFallback, /data-citation-footer=/);
  assert.match(legacyWebFallback, /data-citation-chip="web"/);

  const newIndexedWebFallback = renderToStaticMarkup(
    createElement(GroundedMarkdown, {
      onCite: noop,
      msg: {
        grounding_mode: 'web_fallback',
        content: 'Found online [1].',
        citations_json: [],
        web_citations_json: [{ citation_index: 1, title: 'Example', url: 'https://example.org/a' }],
      },
    }),
  );
  assert.match(newIndexedWebFallback, /Not in your uploaded sources · Web search/);
  assert.doesNotMatch(newIndexedWebFallback, /Earlier format/);
  assert.doesNotMatch(newIndexedWebFallback, /data-citation-footer=/);
  assert.match(newIndexedWebFallback, /data-citation-chip="web"/);

  const newWeb = renderToStaticMarkup(
    createElement(GroundedMarkdown, {
      onCite: noop,
      msg: {
        grounding_mode: 'web',
        content: 'Current spec summary [1].',
        citations_json: [],
        web_citations_json: [{ citation_index: 1, title: 'MDN', url: 'https://developer.mozilla.org/' }],
      },
    }),
  );
  assert.match(newWeb, />Web search</);
  assert.doesNotMatch(newWeb, /Not in your uploaded sources/);
  assert.match(newWeb, /data-citation-chip="web"/);

  const legacyMixed = renderToStaticMarkup(
    createElement(GroundedMarkdown, {
      onCite: noop,
      msg: {
        grounding_mode: 'mixed',
        content: 'Combined answer [1][2].',
        citations_json: [stripIndex(PDF_A)],
        web_citations_json: [{ title: 'Example', url: 'https://example.org/b' }],
      },
    }),
  );
  assert.match(legacyMixed, /Uploaded sources \+ Web/);
  assert.match(legacyMixed, /Earlier format/);
  assert.match(legacyMixed, /Sources · Earlier format/);
  assert.match(legacyMixed, /\[1\]\[2\]/);

  const general = renderToStaticMarkup(
    createElement(GroundedMarkdown, {
      onCite: noop,
      msg: {
        grounding_mode: 'general',
        content: 'General explanation without uploaded sources.',
        citations_json: [],
        web_citations_json: [],
      },
    }),
  );
  assert.match(general, /role="note"/);
  assert.match(general, /General knowledge · Unverified/);
  assert.match(general, /No supporting citations\./);
  assert.doesNotMatch(general, /data-citation-chip=/);
});

test('avoids code, inline code, math, display math, array indexing, and double brackets', () => {
  const html = renderToStaticMarkup(
    createElement(GroundedMarkdown, {
      onCite: noop,
      msg: {
        grounding_mode: 'sources',
        content: [
          'Inline code `[1]` and array arr[1] and dp[1][2] and [[1].',
          '',
          '```text',
          'Verbatim excerpt [1]',
          '```',
          '',
          'Inline math $a[1] + b[1]$ and block math:',
          '',
          '$$',
          'A[1] = 1',
          '$$',
          '',
          'Real prose citation **bold [1]** and in list:',
          '',
          '- Item citing notes [1]',
          '',
          '> Quote citing notes [1]',
        ].join('\n'),
        citations_json: [PDF_A],
        web_citations_json: [],
      },
    }),
  );

  assert.match(html, /<code>\[1\]<\/code>/);
  assert.match(html, /arr\[1\]/);
  assert.match(html, /dp\[1\]\[2\]/);
  assert.match(html, /\[\[1\]/);
  assert.match(html, /Verbatim excerpt \[1\]/);
  assert.match(html, /class="katex"/);
  // Only the 3 real prose locations (bold, list item, blockquote) get citation chips.
  assert.equal((html.match(/data-citation-chip="pdf"/g) ?? []).length, 3);
  assert.doesNotMatch(html, /data-citation-footer=/);
});

test('blocks model links, raw HTML, remote images, and unsafe web citation URLs', () => {
  const html = renderToStaticMarkup(
    createElement(GroundedMarkdown, {
      onCite: noop,
      msg: {
        grounding_mode: 'web',
        content: [
          'Bad [click here](https://evil.example) and autolink https://evil.example/auto.',
          'Raw <script>alert(1)</script> and <img src="x" onerror="alert(1)"> and <a href="javascript:alert(1)">link</a>.',
          'Image ![tracker](https://evil.example/px.png) and unsafe cite [1] vs safe cite [2].',
        ].join('\n\n'),
        citations_json: [],
        web_citations_json: [
          { citation_index: 1, title: 'Bad JS', url: 'javascript:alert(1)' },
          { citation_index: 2, title: 'MDN', url: 'https://developer.mozilla.org/en-US/' },
        ],
      },
    }),
  );

  assert.doesNotMatch(html, /<a\b/i);
  assert.doesNotMatch(html, /<script\b/i);
  assert.doesNotMatch(html, /<img\b/i);
  assert.match(html, /click here/);
  assert.match(html, /unsafe cite \[1\]/);
  assert.equal((html.match(/data-citation-chip="web"/g) ?? []).length, 1);

  // Even when the sole indexed citation is unsafe, do not fall back to legacy heuristic.
  const onlyUnsafe = prepareMessageCitations({
    grounding_mode: 'web',
    citations_json: [],
    web_citations_json: [{ citation_index: 1, title: 'Bad', url: 'data:text/html,evil' }],
  });
  assert.equal(onlyUnsafe.mode, 'indexed');
  assert.equal(onlyUnsafe.byIndex.size, 0);
  assert.equal(onlyUnsafe.droppedUnsafeWebCount, 1);
});

test('handles streaming empty citations and partial markers safely without broken chips', () => {
  const midStreamEmpty = renderToStaticMarkup(
    createElement(GroundedMarkdown, {
      onCite: noop,
      msg: {
        grounding_mode: 'sources',
        content: 'Trees are acyclic [1][2',
        citations_json: [],
        web_citations_json: [],
      },
    }),
  );
  assert.match(midStreamEmpty, /Trees are acyclic \[1\]\[2/);
  assert.doesNotMatch(midStreamEmpty, /data-citation-chip=/);
  assert.doesNotMatch(midStreamEmpty, /data-citation-footer=/);

  for (const snippet of ['Start [', 'Start [1', 'Start [1,', 'Start [1, 2', 'Start [[1']) {
    const html = renderToStaticMarkup(
      createElement(GroundedMarkdown, {
        onCite: noop,
        msg: {
          grounding_mode: 'sources',
          content: snippet,
          citations_json: [PDF_A],
          web_citations_json: [],
        },
      }),
    );
    const paragraph = html.match(/<p>[\s\S]*?<\/p>/)?.[0] ?? '';
    assert.equal(paragraph, `<p>${snippet}</p>`, `Partial marker must remain plain text: ${snippet}`);
    assert.doesNotMatch(paragraph, /data-citation-chip=/, `Partial marker must not render inline chip: ${snippet}`);
    assert.doesNotMatch(html, /data-citation-footer=/);
  }

  const closedThenPartial = renderToStaticMarkup(
    createElement(GroundedMarkdown, {
      onCite: noop,
      msg: {
        grounding_mode: 'sources',
        content: 'Confirmed [1][2',
        citations_json: [PDF_A],
        web_citations_json: [],
      },
    }),
  );
  assert.equal((closedThenPartial.match(/data-citation-chip="pdf"/g) ?? []).length, 1);
  assert.match(closedThenPartial, /\[2<\/p>/);
});

test('renders inline citations cleanly inside GFM table cells and handles legacy sources+web without mixed mode', () => {
  const tableHtml = renderToStaticMarkup(
    createElement(GroundedMarkdown, {
      onCite: noop,
      msg: {
        grounding_mode: 'sources',
        content: '| Concept | Note |\n| --- | --- |\n| Deadlock | Four conditions [1] |',
        citations_json: [PDF_A],
        web_citations_json: [],
      },
    }),
  );
  assert.match(tableHtml, /overflow-x-auto/);
  assert.match(tableHtml, /<td>Four conditions <span/);
  assert.match(tableHtml, /data-citation-chip="pdf"/);

  const legacySourcesAndWeb = renderToStaticMarkup(
    createElement(GroundingBadge, {
      groundingKind: 'sources',
      isLegacyFormat: true,
      pdfCount: 1,
      webCount: 1,
    }),
  );
  assert.match(legacySourcesAndWeb, /Sources \+ Web/);
  assert.match(legacySourcesAndWeb, /Earlier format/);

  const abstainedBadge = renderToStaticMarkup(
    createElement(GroundingBadge, {
      groundingKind: 'abstained',
    }),
  );
  assert.match(abstainedBadge, /Insufficient evidence in selected sources/);
});

test('expanded InlineCitationGroup and CitationPopoverItemList preserve accessibility, touch targets, safe web links, and exact onCite payload', () => {
  const prepared = prepareMessageCitations({
    grounding_mode: 'mixed',
    citations_json: [PDF_B_OCR],
    web_citations_json: [
      { citation_index: 2, title: 'MDN Docs', url: 'https://developer.mozilla.org/en-US/docs/Web' },
    ],
  });
  const items = [prepared.byIndex.get(3)!, prepared.byIndex.get(2)!];

  const closedHtml = renderToStaticMarkup(
    createElement(InlineCitationGroup, { items, onCite: noop }),
  );
  assert.match(closedHtml, /aria-haspopup="dialog"/);
  assert.match(closedHtml, /aria-expanded="false"/);
  assert.doesNotMatch(closedHtml, /data-citation-popover/);
  assert.match(closedHtml, /Scanned Algorithms…<\/span><span[^>]*>\+1/);

  const openHtml = renderToStaticMarkup(
    createElement(InlineCitationGroup, { items, onCite: noop, defaultOpen: true }),
  );
  assert.match(openHtml, /aria-expanded="true"/);
  assert.match(openHtml, /role="dialog"/);
  assert.match(openHtml, /aria-label="Close citations"/);
  assert.match(openHtml, /role="list"/);
  assert.match(openHtml, /role="listitem"/);
  assert.match(openHtml, /min-h-\[44px\]/);
  assert.match(openHtml, /Scanned Algorithms PYQ\.pdf/);
  assert.match(openHtml, /p\. 17–18/);
  assert.match(openHtml, />OCR</);
  assert.match(openHtml, /Prim grows one minimum spanning tree/);
  assert.match(openHtml, /href="https:\/\/developer\.mozilla\.org\/en-US\/docs\/Web"/);
  assert.match(openHtml, /target="_blank"/);
  assert.match(openHtml, /rel="noopener noreferrer"/);
  assert.match(openHtml, /dark:bg-\[#101014\]/);
  assert.match(openHtml, /dark:text-\[#9FC2EC\]/);
  assert.match(openHtml, /dark:text-\[#8FD1C5\]/);

  // Invoke the actual rendered PDF button handler and verify exact unmodified CitationItem forwarding.
  const cited: CitationItem[] = [];
  const closedCalls: boolean[] = [];
  const tree = CitationPopoverItemList({
    items,
    onCite: (c) => cited.push(c),
    onClose: (restore) => closedCalls.push(restore),
  });
  const pdfButton = collectElements(tree).find(
    (el) => el.type === 'button' && el.props['data-citation-kind'] === 'pdf',
  );
  assert.ok(pdfButton, 'Expected PDF citation button inside popover list');
  (pdfButton.props.onClick as () => void)();
  assert.equal(cited.length, 1);
  assert.strictEqual(cited[0], PDF_B_OCR);
  assert.equal(cited[0].page_start, 17);
  assert.equal(cited[0].page_end, 18);
  assert.deepEqual(closedCalls, [false]);
});

test('popover positioning and keyboard navigation helpers handle desktop, bottom-flip, and mobile bounds', () => {
  const desktopBottom = computePopoverPosition(
    { top: 120, left: 200, bottom: 142, width: 120 },
    { width: 1280, height: 800 },
    260,
  );
  assert.equal(desktopBottom.placement, 'bottom');
  assert.equal(desktopBottom.top, 148);
  assert.equal(desktopBottom.left, 200);

  const nearBottom = computePopoverPosition(
    { top: 720, left: 1100, bottom: 742, width: 120 },
    { width: 1280, height: 800 },
    260,
  );
  assert.equal(nearBottom.placement, 'top');
  assert.ok(nearBottom.top < 720);
  assert.ok(nearBottom.left + nearBottom.width <= 1280 - 12);

  const narrowMobile = computePopoverPosition(
    { top: 180, left: 260, bottom: 202, width: 110 },
    { width: 360, height: 740 },
    240,
  );
  assert.ok(narrowMobile.left >= 12);
  assert.ok(narrowMobile.left + narrowMobile.width <= 348);

  assert.equal(getNextFocusableIndex('ArrowDown', -1, 3), 0);
  assert.equal(getNextFocusableIndex('ArrowDown', 2, 3), 0);
  assert.equal(getNextFocusableIndex('ArrowUp', 0, 3), 2);
  assert.equal(getNextFocusableIndex('Home', 2, 3), 0);
  assert.equal(getNextFocusableIndex('End', 0, 3), 2);
  assert.equal(getNextFocusableIndex('a', 0, 3), null);
});

test('ChatPanel AssistantMessageCard uses inline grouped citations with no trailing Cited passages dump', () => {
  const source: SourceDocument = {
    id: 'src-a',
    workspace_id: 'ws-1',
    filename: 'Operating Systems Notes.pdf',
    doc_type: 'notes',
    status: 'ready',
    total_pages: 20,
    processed_pages: 20,
    size_bytes: 1024,
    extraction_summary: { embedded_pages: 20, ocr_pages: 0, indexed_pages: 20 },
    error_code: null,
    error_message: null,
    retryable: false,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  };
  const message: ChatMessage = {
    id: 'msg-1',
    conversation_id: 'conv-1',
    role: 'assistant',
    content: 'Deadlock requires four Coffman conditions [1].',
    citations_json: [PDF_A],
    retrieval_trace_json: [],
    abstained: false,
    grounding_mode: 'sources',
    web_citations_json: [],
    created_at: '2026-12-01T00:00:00.000Z',
  };
  const renderChat = (overrides: Partial<React.ComponentProps<typeof ChatPanel>> = {}) =>
    renderToStaticMarkup(createElement(ChatPanel, {
      showSearchModes: false,
      pendingUpload: false,
      previewOnly: false,
      loadingSources: false,
      onAddPdf: noop,
      onChoosePages: noop,
      workspaceId: 'ws-1',
      theme: 'dark',
      workspaceName: 'OS Notes',
      isDemoWorkspace: true,
      sources: [source],
      selectedSourceIds: null,
      conversations: [],
      activeConversationId: null,
      messages: [message],
      isStreaming: false,
      streamStatus: null,
      streamError: null,
      onSelectConversation: noop,
      onNewConversation: noop,
      onDeleteConversation: asyncNoop,
      onDeleteUserMessage: asyncNoop,
      onSendQuestion: asyncNoop,
      preferredProvider: 'default',
      searchMode: 'local',
      onChangePreferredProvider: noop,
      onSearchModeChange: noop,
      onRetryWithWebSearch: asyncNoop,
      onStopStreaming: noop,
      onCitationClick: noop,
      ...overrides,
    }));

  const auto = renderChat({ messages: [], sources: [], showSearchModes: true, searchMode: 'auto' });
  assert.match(auto, /aria-label="Answer sources"/);
  assert.match(auto, /Auto · Web \+ selected PDFs/);
  assert.match(auto, /Web search may receive your question/);
  assert.match(auto, /chat-suggestion-btn/);
  assert.doesNotMatch(auto, /Add a PDF to start/);
  const unavailable = renderChat({
    messages: [], showSearchModes: true, searchMode: 'auto', webConfigured: false,
  });
  assert.match(unavailable, /Web search is unavailable/);
  const draft = { ...message, grounding_mode: undefined, citations_json: [] };
  assert.match(renderChat({ messages: [{ ...draft, delivery: 'streaming' }] }), /Sources pending/);
  assert.match(renderChat({ messages: [{ ...draft, delivery: 'incomplete' }] }), /Incomplete answer · Unverified/);

  const html = renderChat();
  assert.doesNotMatch(html, /Sources pending|Incomplete answer|Answer sources/);
  assert.match(html, /data-citation-chip="pdf"/);
  assert.match(html, /Operating Systems N… p\.4/);
  assert.doesNotMatch(html, /Cited passages/);
  assert.doesNotMatch(html, /data-citation-footer=/);
});
