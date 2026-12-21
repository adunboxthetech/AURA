// Run with node --import tsx scripts/paper-regression.mjs <paper directory> [additional directory]
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { DeviceSearch } from '../src/utils/deviceSearch.ts';

const cases = [
  ['1512.03385', 'What is added to the residual function when input and output dimensions are equal?'],
  ['1706.03762', 'How many parallel attention heads does the base Transformer use?'],
  ['2010.11929', 'How does ViT convert an image into a sequence of patch embeddings?'],
  ['2103.00020', 'How many image-text pairs are used in each minibatch during CLIP pretraining?'],
  ['2407.21783v3', 'How many tokens was Llama 3 pretrained on?'],
  ['2503.18813v2', 'What is the purpose of the CaMeL defense?'],
];
const expected = [
  [3, /F \+ x/],
  [5, /8 parallel attention/],
  [1, /linear embeddings/],
  [5, /32,768/],
  [1, /15T multilingual tokens/],
  [4, /stop prompt injection/],
];
for (const [i, [id, question]] of cases.entries()) {
  const path = process.argv
    .slice(2)
    .map((dir) => join(dir, id + '.pdf'))
    .find(existsSync);
  if (!path) throw Error('Missing ' + id);
  const task = getDocument({ data: new Uint8Array(readFileSync(path)), verbosity: 0 });
  try {
    const search = new DeviceSearch();
    await search.run(await task.promise);
    const result = search.index.answer(question);
    const [page, pattern] = expected[i];
    assert.equal(result?.page, page, id);
    assert.match(result.quote, pattern, id);
    assert.equal(search.index.answer('Which RAID level is recommended for disk replacement?'), null, id);
    console.log(id, 'page', result.page, 'and negative control passed');
  } finally {
    await task.destroy();
  }
}
