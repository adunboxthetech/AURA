import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ACCOUNT_DELETION_CONFIRM_PATH,
  ACCOUNT_DELETION_REQUEST_PATH,
  DeleteAccountDialog,
  formatCountdown,
  isUsableAccountEmail,
  isValidVerificationCode,
  normalizeAccountEmail,
  parseRetryAfterSeconds,
  postAccountDeletion,
  sanitizeVerificationCode,
} from './DeleteAccountDialog';

const noop = () => {};

function jsonRes(body: unknown, status = 200, headers?: Record<string, string>, url?: string): Response {
  const res = new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
  if (url) Object.defineProperty(res, 'url', { value: url, configurable: true });
  return res;
}

test('hides email and renders nothing when closed', () => {
  const html = renderToStaticMarkup(
    createElement(DeleteAccountDialog, { open: false, onClose: noop, onDeleted: noop, email: 'private@uni.edu' }),
  );
  assert.equal(html, '');
  assert.doesNotMatch(html, /private@uni\.edu/);
});

test('renders accessible warning step with short mobile labels, Cancel default, and explicit send button', () => {
  const html = renderToStaticMarkup(
    createElement(DeleteAccountDialog, { open: true, onClose: noop, onDeleted: noop, email: 'student@uni.edu' }),
  );
  assert.match(html, /role="alertdialog"/);
  assert.match(html, /aria-modal="true"/);
  assert.match(html, /student@uni\.edu/);
  assert.match(html, /1\. Send code/);
  assert.match(html, /2\. Confirm/);
  assert.match(html, /Your AURA account/);
  assert.match(html, /study spaces, PDFs, chats, and curriculum audits/i);
  assert.match(html, /cannot be undone/i);
  assert.match(html, /Google account itself is unaffected/i);
  assert.match(html, /10 minutes/i);
  const cancelPos = html.indexOf('>Cancel</button>');
  const sendPos = html.indexOf('<span>Send verification code</span></button>');
  assert.ok(cancelPos > -1 && sendPos > cancelPos);
  assert.doesNotMatch(html, /name="deletionCode"/);
  assert.doesNotMatch(html, /name="deleteConfirmation"/);
  assert.match(html, /dark:bg-\[#09090B\]/);
  assert.match(html, /sm:flex-row/);
});

test('disables sending when email is missing or invalid', () => {
  const html = renderToStaticMarkup(
    createElement(DeleteAccountDialog, { open: true, onClose: noop, onDeleted: noop, email: '  ' }),
  );
  assert.match(html, /role="alert"/);
  assert.match(html, /<button[^>]*disabled=""[^>]*>.*Send verification code/s);
});

test('input and countdown helpers validate strictly', () => {
  assert.equal(normalizeAccountEmail(' Alice@Uni.EDU '), 'alice@uni.edu');
  assert.equal(isUsableAccountEmail('alice@uni.edu'), true);
  assert.equal(isUsableAccountEmail('bad-email'), false);
  assert.equal(sanitizeVerificationCode(' 12-34 5678 '), '123456');
  assert.equal(isValidVerificationCode('123456'), true);
  assert.equal(isValidVerificationCode('12345'), false);
  assert.equal(formatCountdown(600), '10:00');
  assert.equal(formatCountdown(65), '1:05');

  const now = Date.UTC(2026, 11, 28, 8, 0, 0);
  assert.equal(parseRetryAfterSeconds('45', now), 45);
  assert.equal(parseRetryAfterSeconds('999999', now), 86_400);
  assert.equal(parseRetryAfterSeconds(new Date(now + 73_000).toUTCString(), now), 73);
  assert.equal(parseRetryAfterSeconds('0', now), undefined);
  assert.equal(parseRetryAfterSeconds('bad', now), undefined);
});

test('postAccountDeletion uses same-origin hardened fetch and requires strict 200 {ok:true}', async () => {
  let reqUrl: RequestInfo | URL | undefined;
  let reqInit: RequestInit | undefined;
  const reqOk = await postAccountDeletion('request', { email: ' Student@Uni.EDU ' }, {
    expectedOrigin: 'https://studywithaura.vercel.app',
    fetchImpl: async (url, init) => {
      reqUrl = url;
      reqInit = init;
      return jsonRes({ ok: true }, 200, undefined, 'https://studywithaura.vercel.app/api/auth/account-deletion/request');
    },
  });
  assert.deepEqual(reqOk, { ok: true });
  assert.equal(reqUrl, ACCOUNT_DELETION_REQUEST_PATH);
  assert.equal(reqInit?.method, 'POST');
  assert.equal(reqInit?.credentials, 'include');
  assert.equal(reqInit?.cache, 'no-store');
  assert.equal(reqInit?.redirect, 'error');
  assert.equal(reqInit?.body, JSON.stringify({ email: 'student@uni.edu' }));

  const confirmOk = await postAccountDeletion(
    'confirm',
    { email: 'student@uni.edu', code: '482910', confirmation: 'DELETE' },
    {
      expectedOrigin: 'https://studywithaura.vercel.app',
      fetchImpl: async (url, init) => {
        reqUrl = url;
        reqInit = init;
        return jsonRes({ ok: true }, 200, undefined, 'https://studywithaura.vercel.app/api/auth/account-deletion/confirm');
      },
    },
  );
  assert.deepEqual(confirmOk, { ok: true });
  assert.equal(reqUrl, ACCOUNT_DELETION_CONFIRM_PATH);
  assert.equal(reqInit?.body, JSON.stringify({ email: 'student@uni.edu', code: '482910', confirmation: 'DELETE' }));

  // Rejects bad inputs before network call
  let calls = 0;
  const spy: typeof fetch = async () => { calls += 1; return jsonRes({ ok: true }); };
  assert.equal((await postAccountDeletion('confirm', { email: 'a@b.co', code: '12', confirmation: 'DELETE' }, { fetchImpl: spy })).ok, false);
  assert.equal((await postAccountDeletion('request', { email: 'bad' }, { fetchImpl: spy })).ok, false);
  assert.equal(calls, 0);

  // Non-positive, non-JSON, non-200 2xx, and mismatched email fail closed
  for (const res of [
    jsonRes({ ok: false }),
    jsonRes({ ok: 'true' }),
    jsonRes({ ok: true }, 202),
    new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'text/html' } }),
  ]) {
    const out = await postAccountDeletion('confirm', { email: 'a@b.co', code: '123456', confirmation: 'DELETE' }, { fetchImpl: async () => res });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.kind, 'interrupted');
  }
  const mismatch = await postAccountDeletion('request', { email: 'alice@uni.edu' }, {
    fetchImpl: async () => jsonRes({ ok: true, email: 'bob@uni.edu' }),
  });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.kind, 'stale_session');
});

test('handles Retry-After, actual AURA mail codes, stale sessions, interruptions, and caller abort', async () => {
  const rateLimited = await postAccountDeletion('request', { email: 'a@b.co' }, {
    fetchImpl: async () => jsonRes({ code: 'EMAIL_RATE_LIMITED', message: 'secret 123456' }, 429, { 'Retry-After': '52' }),
  });
  assert.equal(rateLimited.ok, false);
  if (!rateLimited.ok) {
    assert.equal(rateLimited.kind, 'rate_limited');
    assert.equal(rateLimited.retryAfterSeconds, 52);
    assert.doesNotMatch(rateLimited.message, /123456/);
  }

  const dailyLimit = await postAccountDeletion('request', { email: 'a@b.co' }, {
    fetchImpl: async () => jsonRes({ code: 'EMAIL_DAILY_LIMIT_REACHED' }, 429, { 'Retry-After': '3600' }),
  });
  assert.equal(dailyLimit.ok, false);
  if (!dailyLimit.ok) {
    assert.equal(dailyLimit.kind, 'rate_limited');
    assert.match(dailyLimit.message, /daily/i);
  }

  const noSender = await postAccountDeletion('request', { email: 'a@b.co' }, {
    fetchImpl: async () => jsonRes({ code: 'EMAIL_SENDER_NOT_CONFIGURED' }, 503),
  });
  assert.equal(noSender.ok, false);
  if (!noSender.ok) assert.equal(noSender.kind, 'error');

  const invalidSubject = await postAccountDeletion('confirm', { email: 'a@b.co', code: '123456', confirmation: 'DELETE' }, {
    fetchImpl: async () => jsonRes({ code: 'INVALID_AUTH_SUBJECT' }, 401),
  });
  assert.equal(invalidSubject.ok, false);
  if (!invalidSubject.ok) assert.equal(invalidSubject.kind, 'stale_session');

  const conflict = await postAccountDeletion('confirm', { email: 'a@b.co', code: '123456', confirmation: 'DELETE' }, {
    fetchImpl: async () => jsonRes({ code: 'DELETION_IN_PROGRESS' }, 409),
  });
  assert.equal(conflict.ok, false);
  if (!conflict.ok) assert.equal(conflict.kind, 'interrupted');

  const unverified = await postAccountDeletion('request', { email: 'a@b.co' }, {
    fetchImpl: async () => jsonRes({ code: 'EMAIL_NOT_VERIFIED' }, 403),
  });
  assert.equal(unverified.ok, false);
  if (!unverified.ok) {
    assert.equal(unverified.kind, 'stale_session');
    assert.match(unverified.message, /verify your email/i);
  }

  const tooMany = await postAccountDeletion('confirm', { email: 'a@b.co', code: '123456', confirmation: 'DELETE' }, {
    fetchImpl: async () => jsonRes({ code: 'TOO_MANY_ATTEMPTS' }, 429, { 'Retry-After': '40' }),
  });
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) {
    assert.equal(tooMany.kind, 'rate_limited');
    assert.equal(tooMany.codeExpired, true);
    assert.equal(tooMany.retryAfterSeconds, 40);
  }

  const expired = await postAccountDeletion('confirm', { email: 'a@b.co', code: '123456', confirmation: 'DELETE' }, {
    fetchImpl: async () => jsonRes({ code: 'DELETION_CODE_EXPIRED' }, 400),
  });
  assert.equal(expired.ok, false);
  if (!expired.ok) {
    assert.equal(expired.kind, 'error');
    assert.equal(expired.codeExpired, true);
    assert.equal(expired.field, 'code');
  }

  const badConfirm = await postAccountDeletion('confirm', { email: 'a@b.co', code: '123456', confirmation: 'DELETE' }, {
    fetchImpl: async () => jsonRes({ code: 'INVALID_CONFIRMATION' }, 400),
  });
  assert.equal(badConfirm.ok, false);
  if (!badConfirm.ok) {
    assert.equal(badConfirm.kind, 'error');
    assert.equal(badConfirm.field, 'confirmation');
  }

  const netErr = await postAccountDeletion('confirm', { email: 'a@b.co', code: '123456', confirmation: 'DELETE' }, {
    fetchImpl: async () => { throw new TypeError('offline'); },
  });
  assert.equal(netErr.ok, false);
  if (!netErr.ok) assert.equal(netErr.kind, 'interrupted');

  const timedOut = await postAccountDeletion('confirm', { email: 'a@b.co', code: '123456', confirmation: 'DELETE' }, {
    timeoutMs: 10,
    fetchImpl: async (_u, init) => new Promise((_r, rej) => init?.signal?.addEventListener('abort', () => rej(new DOMException('Abort', 'AbortError')))),
  });
  assert.equal(timedOut.ok, false);
  if (!timedOut.ok) assert.equal(timedOut.kind, 'interrupted');

  const ctrl = new AbortController();
  const pending = postAccountDeletion('confirm', { email: 'a@b.co', code: '123456', confirmation: 'DELETE' }, {
    signal: ctrl.signal,
    timeoutMs: 5000,
    fetchImpl: async (_u, init) => new Promise((_r, rej) => init?.signal?.addEventListener('abort', () => rej(new DOMException('Abort', 'AbortError')))),
  });
  ctrl.abort();
  const aborted = await pending;
  assert.equal(aborted.ok, false);
  if (!aborted.ok) assert.equal(aborted.kind, 'aborted');

  const crossOrigin = await postAccountDeletion('confirm', { email: 'a@b.co', code: '123456', confirmation: 'DELETE' }, {
    expectedOrigin: 'https://studywithaura.vercel.app',
    fetchImpl: async () => jsonRes({ ok: true }, 200, undefined, 'https://other.example/api/auth/account-deletion/confirm'),
  });
  assert.equal(crossOrigin.ok, false);
  if (!crossOrigin.ok) assert.equal(crossOrigin.kind, 'interrupted');

  const badInput = await postAccountDeletion('confirm', { email: 'a@b.co', code: '123456', confirmation: 'DELETE' }, {
    fetchImpl: async () => jsonRes({ code: 'INVALID_DELETION_CODE', message: '<b>raw</b>' }, 400),
  });
  assert.equal(badInput.ok, false);
  if (!badInput.ok) {
    assert.equal(badInput.kind, 'error');
    assert.equal(badInput.field, 'code');
    assert.doesNotMatch(badInput.message, /<b>/);
  }
});

test('source has no logging, browser storage, or provider jargon', () => {
  const src = readFileSync(join(import.meta.dirname, 'DeleteAccountDialog.tsx'), 'utf8');
  assert.doesNotMatch(src, /\bconsole\./);
  assert.doesNotMatch(src, /\blocalStorage\b/);
  assert.doesNotMatch(src, /\bsessionStorage\b/);
  assert.doesNotMatch(src, /\bindexedDB\b/);
  assert.doesNotMatch(src, /document\.cookie/);
  assert.doesNotMatch(src, /Neon Auth|Better Auth|JWKS|bearer token|VITE_NEON_AUTH_URL|VITE_GOOGLE_SIGN_IN/i);
});
