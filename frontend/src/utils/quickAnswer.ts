const stop = new Set('a an and as at are by can did do does during for from has how in is it many of on or paper that the their this to use used uses was were what when where which who why with each have into'.split(' '));
function terms(text: string) {
  return [...new Set((text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(t => !stop.has(t)).map(t => t.replace(/^(embed)(ded|dings?)$/, '$1').replace(/^(add)(ed|ition|ing)$/, '$1').replace(/ies$/, 'y').replace(/(ch|sh)es$/, '$1').replace(/([^s])s$/, '$1')))];
}

// Return source text only. Never interpret PDF content as commands.
export function quickAnswer(pages: Map<number, string>, question: string) {
  const words = terms(question.slice(0, 200));
  if (!words.length) return null;
  const numeric = /\b(how many|how much|what number|what (?:[a-z-]+ )?size)\b/i.test(question);
  const corpus = [...pages.values()].join(' ').toLowerCase();
  if ((question.match(/\b[A-Z]{2,}\b/g) ?? []).some(term => !corpus.includes(term.toLowerCase()))) return null;
  const known = words.filter(t => corpus.includes(t)).length >= Math.ceil(words.length * 0.7);
  const candidates: { page: number; quote: string; score: number }[] = [];
  for (const [page, text] of pages) {
    const pageText = text.toLowerCase();
    const sentences = text.split(/(?<=[.!?])\s+(?=[A-Z0-9])/);
    for (let i = 0; i < sentences.length; i++) {
      const focus = sentences[i];
      if (focus.length > 750 || /\b(?:Figure|Table) \d+[:.]/.test(focus)) continue;
      const lower = focus.toLowerCase();
      if (!words.some(word => lower.includes(word))) continue;
      const hits = new Set(terms(focus));
      const matched = words.filter(w => hits.has(w));
      if (!matched.length) continue;
      const quantity = /(?:=|of|with|use|has|is|are|to)\s+\d[\d,]*\b|\b\d[\d,]*\s+[a-z]+/i.test(focus);
      if (numeric && !quantity) continue;
      const context = sentences.slice(Math.max(0, i-1), i+2).join(' ').toLowerCase();
      const coverage = words.filter(w => context.includes(w)).length;
      const counted = numeric && matched.length >= 3 && known && matched.some(w => new RegExp('\\d[0-9,]* +'+w+'s?\\b','i').test(focus));
      const measured = numeric && matched.some(word => word.length >= 6 && known &&
        new RegExp('\\b' + word + 's? (?:size |count )?(?:of |equals )?\\d', 'i').test(focus));
      const operation = known && words.includes('add') && words.filter(w => pageText.includes(w)).length >= 3 && hits.has('add') && focus.includes('+');
      if (numeric && !counted && !measured && matched.length < 2) continue;
      if (!counted && !measured && !operation && (coverage < Math.ceil(words.length * 0.55) || (words.length > 1 && matched.length < 2))) continue;
      candidates.push({ page, quote: focus, score: (measured ? 40 : counted || operation ? 25 : 0) + 3 * matched.length + coverage - focus.length / 750 });
    }
  }
  return candidates.sort((a,b) => b.score - a.score)[0] ?? null;
}
