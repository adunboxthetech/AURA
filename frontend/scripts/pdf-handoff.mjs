// Run from frontend with node scripts/pdf-handoff.mjs /path/to/2010.11929.pdf
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const require = createRequire(process.cwd() + '/package.json');
const build = await require('esbuild').build({
  stdin: {
    contents:
      "export * from './src/utils/pdfDocumentCache'; export {deviceIndexes} from './src/utils/deviceSearch';",
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  define: { 'import.meta.env.VITE_DEVICE_SEARCH': '"true"' },
  plugins: [
    {
      name: 'node-pdfjs',
      setup(build) {
        build.onResolve({ filter: /^pdfjs-dist$/ }, () => ({
          path: pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href,
          external: true,
        }));
        build.onResolve({ filter: /worker.min.mjs\?url/ }, () => ({
          path: 'worker',
          namespace: 'test',
        }));
        build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
          contents:
            'export default ' +
            JSON.stringify(
              pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')).href,
            ),
        }));
      },
    },
  ],
});
const cache = await import(
  'data:text/javascript;base64,' + Buffer.from(build.outputFiles[0].contents).toString('base64')
);
const bytes = readFileSync(process.argv[2]);
for (let i = 0; i < 10; i++) {
  let reads = 0,
    remote = 0;
  const file = {
    size: bytes.length,
    async arrayBuffer() {
      reads++;
      return Uint8Array.from(bytes).buffer;
    },
  };
  const api = {
    getSourceFileData() {
      remote++;
      throw Error('unexpected download');
    },
  };
  const open = cache.loadCachedPdfDocument(api, 'space', 'local-1', { uploadedFile: file });
  if (i % 3 === 1) await Promise.resolve();
  if (i % 3 === 2) await open;
  assert.ok(cache.adoptLocalPreview('space', 'local-1', 'cloud'));
  cache.invalidateCachedPdfDocument('space', 'local-1');
  const doc = await cache.loadCachedPdfDocument(api, 'space', 'cloud');
  assert.equal(doc, await open);
  const search = cache.deviceIndexes.get(doc);
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('index timeout')), 5000);
    function check() {
      if (search.snapshot().done) {
        clearTimeout(timeout);
        resolve();
      }
    }
    search.subscribe(check);
    check();
  });
  assert.equal(search.snapshot().indexed, 22);
  assert.equal(reads, 1);
  assert.equal(remote, 0);
  cache.clearPdfCache();
}
console.log('10/10 ViT handoffs, all 22 pages indexed, one file read, zero downloads');
