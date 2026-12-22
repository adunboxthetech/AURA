// From frontend/, run node scripts/scan-studio.mjs with Chrome and playwright-core
// available. No server, credentials, personal files, or external requests.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { build } from 'vite';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const book = await PDFDocument.create();
for (let n = 1; n <= 152; n++) {
  const page = book.addPage([600, 800]);
  page.drawText('https://example.invalid/long-watermark-without-coursework', { x: 20, y: 775, size: 10 });
  page.drawRectangle({ x: 50, y: 300, width: n, height: 100 });
}
const file = { name: 'book.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await book.save()) };
const out = mkdtempSync(join(tmpdir(), 'aura-studio-'));
const origin = 'https://aura.test';
const workspace = { id: 'space', name: 'Machine Learning', is_demo: false, source_count: 0, storage_used_bytes: 0 };
const sources = '/api/workspaces/space/sources';
const session = { user: { id: 'u', email: 'test@example.invalid' }, web_search_available: false };
const payload = Buffer.from(JSON.stringify({ sub: session.user.id })).toString('base64url');

async function exercise(browser, mobile) {
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1400, height: 880 },
    isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block',
  });
  page.setDefaultTimeout(12000);
  if (mobile) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  }
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const requests = [];
  const accepted = Promise.withResolvers();
  const chapter = {
    workspace_id: workspace.id, filename: 'chapter.pdf', id: 'chapter', size_bytes: 0,
    doc_type: 'notes', status: 'parsing', processed_pages: 1, total_pages: 4,
    extraction_summary: { indexed_pages: 1, ocr_pages: 1 },
  };
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (path === '/auth/get-session') {
      return route.fulfill({ headers: { 'set-auth-jwt': 'test.' + payload + '.mock' }, json: {} });
    }
    if (path.startsWith('/api/')) {
      if (request.method() !== 'GET' || path.endsWith('/file')) requests.push(path);
      if (path === sources && request.method() === 'POST') {
        const form = await new Response(request.postDataBuffer(), { headers: request.headers() }).formData();
        chapter.size_bytes = form.get('file').size;
        await accepted.promise;
        return route.fulfill({ status: 202, json: { ...chapter, status: 'pending', extraction_summary: {} } });
      }
      const responses = {
        '/api/demo/session': { workspace: { id: 'demo', is_demo: true } },
        '/api/auth/session': session,
        '/api/workspaces': { items: [workspace] },
        [sources]: { items: chapter.size_bytes ? [chapter] : [] },
      };
      return route.fulfill({ json: responses[path] ?? { items: [] } });
    }
    const asset = join(path.startsWith('/src/assets/') ? process.cwd() : out, path === '/' ? 'index.html' : path);
    return existsSync(asset) ? route.fulfill({ path: asset }) : route.abort();
  });
  try {
    await page.goto(origin);
    await page.getByText(workspace.name, { exact: true }).first().click();
    await page.getByText('Add PDF', { exact: true }).click();
    await page.locator('input[type=file]').last().setInputFiles(file);
    await page.getByText('Upload pages 1–40', { exact: true }).waitFor();
    await page.getByText('Read without uploading').click();
    await page.locator('[data-testid=device-find][data-indexed="0"][data-done=true]').waitFor();
    const jump = page.getByLabel('Go to PDF page');
    await jump.fill('45');
    await jump.press('Enter');
    const choose = mobile ? page.getByTestId('device-find').getByText('Choose pages')
      : page.getByText('Upload pages', { exact: true });
    await choose.click();
    await page.getByText('Upload page 45', { exact: true }).waitFor();
    await page.getByText('Back to PDF').click();
    assert.equal(await jump.inputValue(), '45');
    await choose.click();
    await page.getByText('10 pages', { exact: true }).click();
    await page.getByText('Upload pages 45–54', { exact: true }).waitFor();
    await page.getByLabel('Preview of page 54').waitFor();
    assert.deepEqual(requests, []);
    await page.getByLabel('To page', { exact: true }).fill('48');
    await page.getByText('Upload pages 45–48', { exact: true }).click();
    if (mobile) await page.getByRole('tab', { name: /Studio/ }).click();
    const draft = 'What does the diagram mean?';
    await page.getByPlaceholder('Draft your question…').fill(draft);
    accepted.resolve();
    await page.getByText(/Searching 1 of 4 pages/).waitFor();
    assert.equal(await page.getByPlaceholder('Ask your sources…').inputValue(), draft);
    assert.equal(await page.getByRole('switch', { name: /Search web sources/ }).count(), 0);
    if (mobile) await page.getByRole('tab', { name: /PDF Viewer/ }).click();
    await page.getByLabel('Active PDF document').selectOption({ label: 'book.pdf' });
    await page.locator('[aria-label="Go to PDF page"]').waitFor();
    await page.waitForFunction(() => document.querySelector('[aria-label="Go to PDF page"]')?.value === '45');
    assert.deepEqual(requests, [sources]);
    assert.ok(chapter.size_bytes < file.buffer.length);
    assert.deepEqual(errors, []);
    console.log(mobile ? 'Mobile emulation passed' : 'Desktop passed');
  } finally {
    accepted.resolve();
    await page.close();
  }
}

try {
  Object.assign(process.env, {
    VITE_NEON_AUTH_URL: origin + '/auth', VITE_API_BASE_URL: origin + '/api',
    VITE_OFFLINE_DEMO_MODE: 'false', VITE_DIRECT_UPLOAD: 'false', VITE_DEVICE_SEARCH: 'true', VITE_RESUME_HOST: '',
  });
  await build({ envFile: false, logLevel: 'error', build: { outDir: out } });
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    for (const mobile of [false, true]) await exercise(browser, mobile);
  } finally {
    await browser.close();
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}
