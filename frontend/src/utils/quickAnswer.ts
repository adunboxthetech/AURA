const stop = new Set(
  'a an and as at are by can did do does during for from has how in is it many much of on or paper that the their this to use used uses was were what when where which who why with each have into'.split(
    ' ',
  ),
);

function terms(text: string) {
  const normalized = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/pre[- ]?train(?:ed|ing)?\b/g, 'pretrain');
  return [
    ...new Set(
      (normalized.match(/[\p{L}\p{N}]+/gu) ?? [])
        .filter((t) => !stop.has(t))
        .map((t) =>
          t
            .replace(/^(embed)(ded|dings?)$/, '$1')
            .replace(/^(add)(ed|ition|ing)$/, '$1')
            .replace(/ies$/, 'y')
            .replace(/(ch|sh)es$/, '$1')
            .replace(/([^s])s$/, '$1'),
        ),
    ),
  ];
}

const quantity =
  /\b\d[\d,]*(?:\.\d+)?(?:[kmbt]\b|\s+(?:thousand|million|billion|trillion)\b)?\s+([\p{L} -]{1,65})/giu;

function matchesQuantity(sentence: string, units: string[], batch: boolean) {
  // Include an appositive unit such as "8 parallel attention layers, or heads".
  sentence = sentence.replace(/,\s+or\s+(\p{L}+)\b/giu, ' $1');
  for (const match of sentence.matchAll(quantity)) {
    const phrase = terms(match[1].split(/\b(?:and|but|with|for|from|of|on|to)\b/i)[0]).slice(0, 5);
    if (units.every((word) => phrase.includes(word))) return true;
  }
  return batch && /\bminibatch size of \d[\d,]*/i.test(sentence);
}

// Only quote a single source sentence. Context can rank evidence but cannot supply a missing number.
export function quickAnswer(pages: Map<number, string>, question: string) {
  const query = question.slice(0, 200);
  const words = terms(query);
  if (!words.length) return null;
  const count = query.match(
    /\bhow (?:many|much) (.+?)(?=\s+(?:was|were|is|are|do|does|did|has|have|in|of|per)\b|[?]|$)/i,
  );
  const units = count ? terms(count[1]) : [];
  const purpose = /\b(purpose|goal|aim)\b/i.test(query);
  const definition = /^\s*(?:what (?:is|are)|define)\b/i.test(query) && !purpose;
  const subjects = query.match(/\b(?:[A-Z][a-zA-Z]*[A-Z][a-zA-Z]*|[A-Z][a-z]+ \d+)\b/g) ?? [];
  const corpus = new Set(terms([...pages.values()].join(' ')));
  const subjectPatterns = subjects.map((name) => new RegExp('\\b' + name + '\\b', 'i'));
  if (
    words.filter((t) => corpus.has(t) || (purpose && t === 'purpose' && corpus.has('goal'))).length <
    Math.ceil(words.length * 0.7)
  )
    return null;
  if (subjects.some((name) => !terms(name).every((t) => corpus.has(t)))) return null;
  const numberedSubject = subjects.some((name) => /\d/.test(name));

  let best: { page: number; quote: string; score: number } | null = null;
  for (const [page, text] of pages) {
    const sentences = text.split(/(?<=[.!?])\s+(?=[A-Z0-9])/);
    for (const quote of sentences) {
      if (
        quote.length < 20 ||
        quote.length > 750 ||
        /^(?:\d+\s|fig(?:ure)?\.?\s*\d|table\s*\d)|\b(?:mean median|std dev)\b/i.test(quote)
      )
        continue;
      const hits = new Set(terms(quote));
      const matched = words.filter((w) => hits.has(w));
      if (!matched.length) continue;
      const novel = [...hits].filter((w) => !words.includes(w)).length;
      // Count questions may introduce just the numeric answer; other questions must add substance beyond echoing the prompt.
      if (novel < (count ? 1 : 3)) continue;
      const lower = quote.toLowerCase();
      const named = subjectPatterns.every((pattern) => pattern.test(quote));
      if (
        purpose &&
        (/\b(?:not|never|doesn['’]t|cannot)\b/i.test(quote) ||
          !named ||
          !/\b(?:goal|purpose|aim|designed|intended)\b.{0,60}\bto\b/i.test(quote))
      )
        continue;
      if (
        definition &&
        !/\b(?:is|are|refers?\s+to|means?|defined\s+as|describes?|denotes?|consists?\s+of|involves?)\b/i.test(
          quote,
        )
      )
        continue;
      if (count) {
        // Model version numbers cannot count as the requested measurement.
        const evidence = subjectPatterns.reduce((text, pattern) => text.replace(pattern, ''), quote);
        const batch = words.includes('minibatch') && hits.has('minibatch') && units.includes('pair');
        if (!units.length || !matchesQuantity(evidence, units, batch)) continue;
        if (matched.length < 2 && words.length > 1 && !batch) continue;
        if (numberedSubject && !named) continue;
        if (words.includes('pretrain') && !batch && !hits.has('pretrain')) continue;
        if (!named && !batch && matched.length < 3) continue;
      } else if (/\b(?:what number|what (?:[a-z-]+ )?size)\b/i.test(query)) {
        if (!/\b\d/.test(quote) || !named || matched.length < 2) continue;
      } else if (!purpose) {
        const equation =
          words.includes('add') &&
          hits.has('add') &&
          quote.includes('+') &&
          words.filter((w) => text.toLowerCase().includes(w)).length >= 3;
        if (words.includes('add') && !hits.has('add')) continue;
        const strongPhrase = matched.length >= 4 && matched.length >= words.length * 0.65;
        if (
          !equation &&
          (matched.length < Math.max(2, Math.ceil(words.length * 0.55)) || (!named && !strongPhrase))
        )
          continue;
      }
      const pairs = words.slice(1).filter((word, i) => lower.includes(words[i] + ' ' + word)).length;
      const score =
        (purpose && /primary goal/i.test(quote) ? 4 : 0) +
        matched.length * 3 +
        pairs +
        (named ? 3 : 0) -
        quote.length / 750;
      if (!best || score > best.score) best = { page, quote, score };
    }
  }
  return best;
}
