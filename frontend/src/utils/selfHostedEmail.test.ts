import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import net from 'node:net';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from '@better-auth/memory-adapter';
import {
  BREVO_SMTP_HOST,
  buildOtpEmailMessage,
  createSmtpMailSender,
  isDisallowedSenderDomain,
  parseAuthMailConfig,
  parseBrevoVerifiedGmailSender,
  parseSenderAddress,
  type ValidSmtpMailConfig,
} from '../../api/_authEmail.ts';
import {
  checkDailySendBudget,
  consumeDailySendBudget,
  enforceRecipientEmailLimits,
  hashRecipientKey,
  type MinimalRateLimitAdapter,
} from '../../api/_emailGuard.ts';
import { loadSelfHostedAuthConfig } from '../../api/_authConfig.ts';
import { buildBetterAuthOptions } from '../../api/_auth.ts';
import handler from '../../api/auth.ts';
import { HttpAuraApiClient, type AuraApiClient } from '../api/client.ts';
import { AuthCoordinator } from './authCoordinator.ts';
import { AuthModal } from '../components/AuthModal.tsx';

const TEST_SECRET = 's'.repeat(48);
const SYNTHETIC_SENDER = 'AURA Auth Test <noreply@aura-rehearsal.org>';
const SYNTHETIC_USER_ID = 'orig-neon-owner-uuid-0001';
const SYNTHETIC_EMAIL = 'synthetic-student@aura-rehearsal.org';
const SYNTHETIC_INITIAL_PW = 'InitialPass!2026';
const SYNTHETIC_NEW_PW = 'RotatedPass!2026';

interface CapturedMail {
  mailFrom: string;
  rcptTo: string[];
  raw: string;
  authMechanismsUsed: string[];
  otp: string | null;
}

/**
 * Minimal loopback-only SMTP sink speaking EHLO, AUTH PLAIN, MAIL FROM,
 * RCPT TO, DATA, and QUIT. Captures synthetic test messages in memory only.
 */
async function startLocalSmtpSink(expectedUser: string, expectedPass: string) {
  const messages: CapturedMail[] = [];
  const sockets = new Set<net.Socket>();
  const expectedPlainToken = Buffer.from(`\0${expectedUser}\0${expectedPass}`, 'utf8').toString('base64');

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));

    let lineBuffer = '';
    let inData = false;
    let dataLines: string[] = [];
    let mailFrom = '';
    let rcptTo: string[] = [];
    let authenticated = false;
    const authMechanismsUsed: string[] = [];
    let awaitingAuthPlainNext = false;

    const send = (line: string) => {
      if (!socket.destroyed) {
        socket.write(`${line}\r\n`);
      }
    };

    send('220 127.0.0.1 ESMTP local-sink');

    socket.on('data', (chunk) => {
      lineBuffer += chunk.toString('utf8');
      while (true) {
        const idx = lineBuffer.indexOf('\r\n');
        if (idx === -1) break;
        const line = lineBuffer.slice(0, idx);
        lineBuffer = lineBuffer.slice(idx + 2);

        if (inData) {
          if (line === '.') {
            inData = false;
            const raw = dataLines.join('\r\n');
            const otpMatch = /\b([0-9]{6})\b/.exec(raw);
            messages.push({
              mailFrom,
              rcptTo: [...rcptTo],
              raw,
              authMechanismsUsed: [...authMechanismsUsed],
              otp: otpMatch ? otpMatch[1] : null,
            });
            dataLines = [];
            mailFrom = '';
            rcptTo = [];
            send('250 2.0.0 Ok: queued locally');
            continue;
          }
          dataLines.push(line.startsWith('..') ? line.slice(1) : line);
          continue;
        }

        if (awaitingAuthPlainNext) {
          awaitingAuthPlainNext = false;
          if (line.trim() === expectedPlainToken) {
            authenticated = true;
            send('235 2.7.0 Authentication successful');
          } else {
            send('535 5.7.8 Authentication credentials invalid');
          }
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          send('250-127.0.0.1');
          send('250-AUTH PLAIN');
          send('250 OK');
        } else if (upper.startsWith('AUTH PLAIN')) {
          authMechanismsUsed.push('PLAIN');
          const token = line.slice('AUTH PLAIN'.length).trim();
          if (!token) {
            awaitingAuthPlainNext = true;
            send('334 ');
          } else if (token === expectedPlainToken) {
            authenticated = true;
            send('235 2.7.0 Authentication successful');
          } else {
            send('535 5.7.8 Authentication credentials invalid');
          }
        } else if (upper.startsWith('MAIL FROM:')) {
          if (!authenticated) {
            send('530 5.7.0 Authentication required');
            continue;
          }
          mailFrom = line.slice('MAIL FROM:'.length).trim();
          rcptTo = [];
          send('250 2.1.0 Ok');
        } else if (upper.startsWith('RCPT TO:')) {
          rcptTo.push(line.slice('RCPT TO:'.length).trim());
          send('250 2.1.5 Ok');
        } else if (upper === 'DATA') {
          inData = true;
          dataLines = [];
          send('354 End data with <CR><LF>.<CR><LF>');
        } else if (upper === 'RSET') {
          mailFrom = '';
          rcptTo = [];
          dataLines = [];
          inData = false;
          send('250 2.0.0 Ok');
        } else if (upper === 'NOOP') {
          send('250 2.0.0 Ok');
        } else if (upper === 'QUIT') {
          send('221 2.0.0 Bye');
          socket.end();
        } else {
          send('502 5.5.2 Command not implemented');
        }
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  return {
    host: '127.0.0.1',
    port: addr.port,
    messages,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function createFakeMemoryDb() {
  return {
    user: [] as Array<Record<string, unknown>>,
    session: [] as Array<Record<string, unknown>>,
    account: [] as Array<Record<string, unknown>>,
    verification: [] as Array<Record<string, unknown>>,
    jwks: [] as Array<Record<string, unknown>>,
    rateLimit: [] as Array<Record<string, unknown>>,
  };
}

function invokeHandler(
  method: string,
  url: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
  const reqStream = payload ? Readable.from([payload]) : Readable.from([]);
  const req = Object.assign(reqStream, {
    method,
    url,
    headers: {
      host: 'preview.aura-rehearsal.org',
      'x-forwarded-proto': 'https',
      ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
      ...headers,
    },
  }) as unknown as IncomingMessage;

  return new Promise((resolve) => {
    const respHeaders: Record<string, string | string[] | undefined> = {};
    const chunks: Buffer[] = [];
    const resState = {
      statusCode: 200,
      headersSent: false,
      setHeader(name: string, value: string | string[]) {
        respHeaders[name.toLowerCase()] = value;
      },
      getHeader(name: string) {
        return respHeaders[name.toLowerCase()];
      },
      write(chunk: Buffer | string) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      },
      end(chunk?: Buffer | string) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        resState.headersSent = true;
        resolve({
          status: resState.statusCode,
          headers: respHeaders,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      },
      destroy() {
        resolve({ status: resState.statusCode, headers: respHeaders, body: '' });
      },
    };

    void handler(req, resState as unknown as ServerResponse);
  });
}

function extractCookies(response: Response): string {
  const raw =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [];
  return raw.map((c) => c.split(';')[0]).join('; ');
}

test('parseAuthMailConfig fails closed by default and enforces owned sender + TLS invariants', () => {
  const validRemoteEnv = {
    AUTH_EMAIL_TRANSPORT_ENABLED: 'true',
    AUTH_SMTP_HOST: 'smtp.resend.com',
    AUTH_SMTP_PORT: '465',
    AUTH_SMTP_USER: 'resend',
    AUTH_SMTP_PASS: 're_synthetic_key_not_real',
    AUTH_SMTP_FROM: 'AURA <auth@study.aura-rehearsal.org>',
    AUTH_EMAIL_DAILY_LIMIT: '80',
  };

  // Explicit opt-in required even when all SMTP vars are populated.
  const disabled = parseAuthMailConfig(
    { ...validRemoteEnv, AUTH_EMAIL_TRANSPORT_ENABLED: 'false' },
    { isHttps: true },
  );
  assert.equal(disabled.enabled, false);
  if (!disabled.enabled) assert.equal(disabled.reason, 'disabled');

  const implicit = parseAuthMailConfig(validRemoteEnv, { isHttps: true });
  assert.equal(implicit.enabled, true);
  if (implicit.enabled) {
    assert.equal(implicit.senderMode, 'owned_domain');
    assert.equal(implicit.secure, true);
    assert.equal(implicit.requireTLS, false);
    assert.equal(implicit.ignoreTLS, false);
    assert.equal(implicit.dailyLimit, 80);
  }

  // Ordinary owned-domain SMTP preserves max 1000 daily cap when Brevo opt-in is off.
  const ownedMax = parseAuthMailConfig(
    { ...validRemoteEnv, AUTH_BREVO_VERIFIED_SENDER: 'false', AUTH_EMAIL_DAILY_LIMIT: '1000' },
    { isHttps: true },
  );
  assert.equal(ownedMax.enabled, true);
  if (ownedMax.enabled) {
    assert.equal(ownedMax.senderMode, 'owned_domain');
    assert.equal(ownedMax.dailyLimit, 1000);
  }

  const starttls = parseAuthMailConfig(
    { ...validRemoteEnv, AUTH_SMTP_HOST: 'smtp-relay.brevo.com', AUTH_SMTP_PORT: '587' },
    { isHttps: true },
  );
  assert.equal(starttls.enabled, true);
  if (starttls.enabled) {
    assert.equal(starttls.senderMode, 'owned_domain');
    assert.equal(starttls.secure, false);
    assert.equal(starttls.requireTLS, true);
    assert.equal(starttls.ignoreTLS, false);
  }

  // Disallowed sender domains (consumer webmail + provider testing/rewrite domains + reserved).
  for (const blocked of [
    'gmail.com',
    'yahoo.com',
    'outlook.com',
    'icloud.com',
    'proton.me',
    'resend.dev',
    'mail.resend.dev',
    'brevosend.com',
    't-sender-sib.com',
    'mail.t-sender-sib.com',
    'example.com',
    'study.invalid',
    'localhost',
  ]) {
    assert.equal(isDisallowedSenderDomain(blocked), true, `expected ${blocked} to be rejected`);
    const cfg = parseAuthMailConfig(
      { ...validRemoteEnv, AUTH_SMTP_FROM: `noreply@${blocked}` },
      { isHttps: true },
    );
    assert.equal(cfg.enabled, false, `expected SMTP config with ${blocked} to fail closed`);
  }

  // Header injection, display-name @ spoofing, and multiple recipients rejected.
  assert.equal(parseSenderAddress('AURA\r\nBcc:evil@aura-rehearsal.org <noreply@aura-rehearsal.org>'), null);
  assert.equal(parseSenderAddress('admin@google.com <noreply@aura-rehearsal.org>'), null);
  assert.equal(parseSenderAddress('a@aura-rehearsal.org, b@aura-rehearsal.org'), null);
  assert.equal(parseSenderAddress('bad<noreply@aura-rehearsal.org'), null);

  // Port 25 rejected for remote hosts; invalid ports and daily limits fail closed.
  assert.equal(parseAuthMailConfig({ ...validRemoteEnv, AUTH_SMTP_PORT: '25' }, { isHttps: true }).enabled, false);
  assert.equal(parseAuthMailConfig({ ...validRemoteEnv, AUTH_SMTP_PORT: '0' }, { isHttps: true }).enabled, false);
  assert.equal(parseAuthMailConfig({ ...validRemoteEnv, AUTH_SMTP_PORT: '70000' }, { isHttps: true }).enabled, false);
  assert.equal(parseAuthMailConfig({ ...validRemoteEnv, AUTH_EMAIL_DAILY_LIMIT: '0' }, { isHttps: true }).enabled, false);
  assert.equal(parseAuthMailConfig({ ...validRemoteEnv, AUTH_EMAIL_DAILY_LIMIT: '5000' }, { isHttps: true }).enabled, false);

  // Insecure local flag rejected for remote hosts or HTTPS deployments.
  assert.equal(
    parseAuthMailConfig(
      { ...validRemoteEnv, AUTH_EMAIL_ALLOW_INSECURE_LOCAL_SMTP: 'true' },
      { isHttps: false },
    ).enabled,
    false,
  );
  assert.equal(
    parseAuthMailConfig(
      {
        ...validRemoteEnv,
        AUTH_SMTP_HOST: '127.0.0.1',
        AUTH_SMTP_PORT: '2525',
        AUTH_EMAIL_ALLOW_INSECURE_LOCAL_SMTP: 'true',
      },
      { isHttps: true },
    ).enabled,
    false,
  );

  // Rejects CR/LF or non-digit OTP in message builder.
  assert.throws(() =>
    buildOtpEmailMessage({
      from: SYNTHETIC_SENDER,
      to: 'bad\r\n@aura-rehearsal.org',
      otp: '123456',
      purpose: 'email-verification',
      expiresInSeconds: 300,
    }),
  );
  assert.throws(() =>
    buildOtpEmailMessage({
      from: SYNTHETIC_SENDER,
      to: SYNTHETIC_EMAIL,
      otp: '<script>123456</script>',
      purpose: 'forget-password',
      expiresInSeconds: 300,
    }),
  );
});

test('AUTH_BREVO_VERIFIED_SENDER enforces exact Brevo host, TLS 587/465, Gmail sender, quota <= 300, no insecure mode, and no unknown flags', () => {
  const validBrevo587 = {
    AUTH_EMAIL_TRANSPORT_ENABLED: 'true',
    AUTH_BREVO_VERIFIED_SENDER: 'true',
    AUTH_SMTP_HOST: BREVO_SMTP_HOST,
    AUTH_SMTP_PORT: '587',
    AUTH_SMTP_USER: '123456@smtp-brevo.com',
    AUTH_SMTP_PASS: 'xsmtpsib-synthetic-not-a-real-key',
    AUTH_SMTP_FROM: 'AURA Auth <Aura.Sender@gmail.com>',
  };

  // Positive: port 587 STARTTLS, default quota 80.
  const cfg587 = parseAuthMailConfig(validBrevo587, { isHttps: true });
  assert.equal(cfg587.enabled, true);
  if (cfg587.enabled) {
    assert.equal(cfg587.senderMode, 'brevo_verified_gmail');
    assert.equal(cfg587.host, 'smtp-relay.brevo.com');
    assert.equal(cfg587.port, 587);
    assert.equal(cfg587.secure, false);
    assert.equal(cfg587.requireTLS, true);
    assert.equal(cfg587.ignoreTLS, false);
    assert.equal(cfg587.isLoopbackHost, false);
    assert.equal(cfg587.allowInsecureLocal, false);
    assert.equal(cfg587.dailyLimit, 80);
    assert.equal(cfg587.fromAddress, 'aura.sender@gmail.com');
  }

  // Positive: port 465 implicit TLS, bare Gmail address, max quota 300, TLS enforced even if isHttps=false.
  const cfg465 = parseAuthMailConfig(
    {
      ...validBrevo587,
      AUTH_SMTP_PORT: '465',
      AUTH_SMTP_FROM: 'aura.verify@gmail.com',
      AUTH_EMAIL_DAILY_LIMIT: '300',
    },
    { isHttps: false },
  );
  assert.equal(cfg465.enabled, true);
  if (cfg465.enabled) {
    assert.equal(cfg465.senderMode, 'brevo_verified_gmail');
    assert.equal(cfg465.port, 465);
    assert.equal(cfg465.secure, true);
    assert.equal(cfg465.requireTLS, false);
    assert.equal(cfg465.ignoreTLS, false);
    assert.equal(cfg465.allowInsecureLocal, false);
    assert.equal(cfg465.dailyLimit, 300);
  }

  // Positive: transactional message contains no marketing/tracking links, pixels, or external assets.
  for (const purpose of ['email-verification', 'forget-password'] as const) {
    const msg = buildOtpEmailMessage({
      from: 'AURA Auth <aura.verify@gmail.com>',
      to: SYNTHETIC_EMAIL,
      otp: '482913',
      purpose,
      expiresInSeconds: 300,
    });
    assert.equal(msg.headers['Auto-Submitted'], 'auto-generated');
    assert.equal(msg.headers['X-Auto-Response-Suppress'], 'All');
    assert.doesNotMatch(msg.html, /https?:\/\/|<img|<a\s|unsubscribe|tracking/i);
    assert.doesNotMatch(msg.text, /https?:\/\/|unsubscribe|newsletter|promo/i);
  }

  // Negative: disabled transport stays disabled even with Brevo opt-in set.
  for (const offValue of [undefined, '', 'false']) {
    const offCfg = parseAuthMailConfig(
      { ...validBrevo587, AUTH_EMAIL_TRANSPORT_ENABLED: offValue },
      { isHttps: true },
    );
    assert.equal(offCfg.enabled, false);
    if (!offCfg.enabled) assert.equal(offCfg.reason, 'disabled');
  }

  // Negative: non-exact boolean flags fail closed with invalid_config.
  for (const badBool of ['1', 'yes', 'TRUE', 'true ', 'false ', 'brevo', 'gmail', 'on']) {
    const badTransport = parseAuthMailConfig(
      { ...validBrevo587, AUTH_EMAIL_TRANSPORT_ENABLED: badBool },
      { isHttps: true },
    );
    assert.equal(badTransport.enabled, false);
    if (!badTransport.enabled) assert.equal(badTransport.reason, 'invalid_config');

    const badBrevoFlag = parseAuthMailConfig(
      { ...validBrevo587, AUTH_BREVO_VERIFIED_SENDER: badBool },
      { isHttps: true },
    );
    assert.equal(badBrevoFlag.enabled, false);
    if (!badBrevoFlag.enabled) assert.equal(badBrevoFlag.reason, 'invalid_config');

    const badInsecureFlag = parseAuthMailConfig(
      { ...validBrevo587, AUTH_EMAIL_ALLOW_INSECURE_LOCAL_SMTP: badBool },
      { isHttps: true },
    );
    assert.equal(badInsecureFlag.enabled, false);
    if (!badInsecureFlag.enabled) assert.equal(badInsecureFlag.reason, 'invalid_config');
  }

  // Negative: insecure local SMTP is unconditionally rejected with Brevo opt-in (even on HTTP).
  for (const isHttps of [true, false]) {
    const insecure = parseAuthMailConfig(
      { ...validBrevo587, AUTH_EMAIL_ALLOW_INSECURE_LOCAL_SMTP: 'true' },
      { isHttps },
    );
    assert.equal(insecure.enabled, false);
    if (!insecure.enabled) assert.equal(insecure.reason, 'invalid_config');
  }

  // Negative: unknown AUTH_EMAIL_* / AUTH_SMTP_* / AUTH_BREVO_* flags fail closed.
  for (const unknownKey of [
    'AUTH_BREVO_ALLOW_ANY_DOMAIN',
    'AUTH_BREVO_VERIFED_SENDER',
    'AUTH_BREVO_EXTRA',
    'AUTH_SMTP_IGNORE_TLS',
    'AUTH_SMTP_REQUIRE_TLS',
    'AUTH_EMAIL_DISABLE_QUOTA',
    'auth_brevo_verified_sender',
  ]) {
    const res = parseAuthMailConfig({ ...validBrevo587, [unknownKey]: 'false' }, { isHttps: true });
    assert.equal(res.enabled, false, `expected unknown flag ${unknownKey} to fail closed`);
    if (!res.enabled) assert.equal(res.reason, 'invalid_config');
  }
  const emptyUnknown = parseAuthMailConfig(
    { ...validBrevo587, AUTH_BREVO_UNKNOWN: '' },
    { isHttps: true },
  );
  assert.equal(emptyUnknown.enabled, false);

  // Negative: confusing/alternate hosts rejected (exact `smtp-relay.brevo.com` only).
  for (const badHost of [
    'SMTP-RELAY.BREVO.COM',
    'smtp-relay.brevo.com.',
    ' smtp-relay.brevo.com ',
    'smtp-relay.brevo.com.evil.com',
    'evil.smtp-relay.brevo.com',
    'smtp.brevo.com',
    'smtp-relay.brevosend.com',
    'smtp-relay.t-sender-sib.com',
    'smtp.resend.com',
    'smtp.gmail.com',
    '127.0.0.1',
    'localhost',
    'smtp-relay.br\u0435vo.com',
    'smtp-relay.brevo.com:587',
    'https://smtp-relay.brevo.com',
  ]) {
    const res = parseAuthMailConfig({ ...validBrevo587, AUTH_SMTP_HOST: badHost }, { isHttps: true });
    assert.equal(res.enabled, false, `expected host ${JSON.stringify(badHost)} to be rejected`);
  }

  // Negative: unsafe/fallback/non-exact ports rejected (only exact '587' or '465').
  for (const badPort of ['25', '2525', '443', '80', '1025', '0587', ' 587 ', '5870', '0', '']) {
    const res = parseAuthMailConfig({ ...validBrevo587, AUTH_SMTP_PORT: badPort }, { isHttps: true });
    assert.equal(res.enabled, false, `expected port ${JSON.stringify(badPort)} to be rejected`);
  }

  // Negative: unsafe, spoofed, sandbox, rewrite, reserved, and non-Gmail From addresses rejected.
  for (const badFrom of [
    'noreply@study.aura-rehearsal.org',
    'aura.verify@yahoo.com',
    'aura.verify@outlook.com',
    'aura.verify@mail.gmail.com',
    'aura.verify@gmail.com.evil.com',
    'aura.verify@gmail.com.',
    'aura.verify@GMAIL.COM',
    'aura.verify@googlemail.com',
    'aura.verify@gma\u0131l.com',
    'aura.verify@brevosend.com',
    'aura.verify@t-sender-sib.com',
    'onboarding@resend.dev',
    'aura.verify@example.com',
    'aura.verify@localhost',
    'noreply@gmail.com',
    'no-reply@gmail.com',
    'no.reply@gmail.com',
    'donotreply@gmail.com',
    'postmaster@gmail.com',
    'abuse@gmail.com',
    'onboarding@gmail.com',
    'admin@gmail.com',
    'security@gmail.com',
    'a@gmail.com',
    'aura+otp@gmail.com',
    'aura_otp@gmail.com',
    'aura..otp@gmail.com',
    '.auraotp@gmail.com',
    'auraotp.@gmail.com',
    `${'a'.repeat(31)}@gmail.com`,
    'your-name@gmail.com',
    'placeholder@gmail.com',
    'support@google.com <aura.verify@gmail.com>',
    'AURA\r\nBcc:evil@aura-rehearsal.org <aura.verify@gmail.com>',
    'aura.verify@gmail.com, other@gmail.com',
  ]) {
    assert.equal(
      parseBrevoVerifiedGmailSender(badFrom),
      null,
      `expected Brevo sender ${JSON.stringify(badFrom)} to be rejected`,
    );
    const res = parseAuthMailConfig({ ...validBrevo587, AUTH_SMTP_FROM: badFrom }, { isHttps: true });
    assert.equal(res.enabled, false, `expected config with From ${JSON.stringify(badFrom)} to fail closed`);
  }

  // Negative: daily cap > 300 or malformed fails closed.
  for (const badLimit of ['0', '-1', '301', '500', '1000', '80.5', ' 80 ', '   ', 'abc']) {
    const res = parseAuthMailConfig(
      { ...validBrevo587, AUTH_EMAIL_DAILY_LIMIT: badLimit },
      { isHttps: true },
    );
    assert.equal(res.enabled, false, `expected daily limit ${JSON.stringify(badLimit)} to fail closed`);
  }

  // Negative: missing/placeholder SMTP credentials or control chars fail closed.
  assert.equal(
    parseAuthMailConfig({ ...validBrevo587, AUTH_SMTP_USER: 'replace-me' }, { isHttps: true }).enabled,
    false,
  );
  assert.equal(
    parseAuthMailConfig({ ...validBrevo587, AUTH_SMTP_PASS: 'xsmtpsib\r\nspoof' }, { isHttps: true }).enabled,
    false,
  );
});

test('emailGuard enforces HMAC-keyed recipient cooldown, hourly cap, and UTC-day cap without storing emails', async () => {
  const rows = new Map<string, { key: string; count: number; lastRequest: number }>();
  const adapter: MinimalRateLimitAdapter = {
    async findMany({ where }) {
      const key = String(where.find((w) => w.field === 'key')?.value ?? '');
      const row = rows.get(key);
      return row ? [{ ...row }] : [];
    },
    async create({ data }) {
      if (rows.has(data.key)) throw new Error('UNIQUE');
      rows.set(data.key, { ...data });
      return data;
    },
    async incrementOne({ where, increment, set }) {
      const key = String(where.find((w) => w.field === 'key')?.value ?? '');
      const row = rows.get(key);
      if (!row) return null;
      for (const cond of where) {
        if (cond.field === 'key') continue;
        const actual = cond.field === 'lastRequest' ? row.lastRequest : row.count;
        const target = Number(cond.value);
        if (cond.operator === 'lte' && !(actual <= target)) return null;
        if (cond.operator === 'gt' && !(actual > target)) return null;
        if (cond.operator === 'lt' && !(actual < target)) return null;
      }
      row.count += Number(increment.count ?? 0);
      if (set.count !== undefined) row.count = Number(set.count);
      if (set.lastRequest !== undefined) row.lastRequest = Number(set.lastRequest);
      return { ...row };
    },
    async deleteMany() {},
  };

  const keyHash = hashRecipientKey(TEST_SECRET, 'cd', SYNTHETIC_EMAIL);
  assert.ok(!keyHash.includes(SYNTHETIC_EMAIL));
  assert.ok(!keyHash.includes('aura-rehearsal'));

  const baseNow = Date.UTC(2026, 11, 26, 12, 0, 0);
  const first = await enforceRecipientEmailLimits(adapter, TEST_SECRET, SYNTHETIC_EMAIL, baseNow);
  assert.equal(first.allowed, true);
  // Cooldown blocks second send within 60 seconds.
  const second = await enforceRecipientEmailLimits(adapter, TEST_SECRET, SYNTHETIC_EMAIL, baseNow + 10_000);
  assert.equal(second.allowed, false);
  assert.ok((second.retryAfterSeconds ?? 0) >= 40);

  // 4 more sends spaced > 60s succeed (reaching 5/hr), 6th is blocked.
  for (let i = 1; i <= 4; i++) {
    const ok = await enforceRecipientEmailLimits(adapter, TEST_SECRET, SYNTHETIC_EMAIL, baseNow + i * 65_000);
    assert.equal(ok.allowed, true);
  }
  const sixth = await enforceRecipientEmailLimits(adapter, TEST_SECRET, SYNTHETIC_EMAIL, baseNow + 5 * 65_000);
  assert.equal(sixth.allowed, false);

  // Confirm no raw email leaked into any stored key.
  for (const key of rows.keys()) {
    assert.ok(!key.includes(SYNTHETIC_EMAIL));
  }

  // Global daily cap blocks once exhausted.
  assert.equal((await checkDailySendBudget(adapter, 2, baseNow)).allowed, true);
  assert.equal((await consumeDailySendBudget(adapter, 2, baseNow)).allowed, true);
  assert.equal((await consumeDailySendBudget(adapter, 2, baseNow + 1_000)).allowed, true);
  const readOnlyBlocked = await checkDailySendBudget(adapter, 2, baseNow + 2_000);
  assert.equal(readOnlyBlocked.allowed, false);
  assert.ok((readOnlyBlocked.retryAfterSeconds ?? 0) > 0);
});

test('api/auth handler fails closed with 503 EMAIL_SENDER_NOT_CONFIGURED across every mail endpoint', async () => {
  const savedEnv = { ...process.env };
  try {
    process.env.BETTER_AUTH_SECRET = TEST_SECRET;
    process.env.BETTER_AUTH_URL = 'https://preview.aura-rehearsal.org';
    process.env.AUTH_DATABASE_URL = 'postgresql://user:pass@127.0.0.1:5432/aura_auth_test';
    process.env.GOOGLE_CLIENT_ID = '123456789-test.apps.googleusercontent.com';
    process.env.GOOGLE_CLIENT_SECRET = 'GOCSPX-test-secret-not-real';
    process.env.AUTH_ENABLE_EMAIL_PASSWORD = 'true';
    process.env.AUTH_EMAIL_TRANSPORT_ENABLED = 'false';

    for (const path of [
      '/api/auth/email-otp/send-verification-otp',
      '/api/auth/email-otp/request-password-reset',
      '/api/auth/forget-password/email-otp',
      '/api/auth/request-password-reset',
      '/api/auth/send-verification-email',
      '/api/auth/email-otp/request-email-change',
    ]) {
      const res = await invokeHandler('POST', path, {}, { email: SYNTHETIC_EMAIL, type: 'email-verification' });
      assert.equal(res.status, 503, `expected 503 on ${path}`);
      assert.equal(res.headers['cache-control'], 'no-store');
      const parsed = JSON.parse(res.body) as { code?: string };
      assert.equal(parsed.code, 'EMAIL_SENDER_NOT_CONFIGURED', `wrong code on ${path}`);
    }

    // Misconfigured Brevo opt-in (e.g. fallback port 2525 or daily limit > 300) also fails closed with 503.
    process.env.AUTH_EMAIL_TRANSPORT_ENABLED = 'true';
    process.env.AUTH_BREVO_VERIFIED_SENDER = 'true';
    process.env.AUTH_SMTP_HOST = BREVO_SMTP_HOST;
    process.env.AUTH_SMTP_PORT = '2525';
    process.env.AUTH_SMTP_USER = '123456@smtp-brevo.com';
    process.env.AUTH_SMTP_PASS = 'xsmtpsib-synthetic-not-a-real-key';
    process.env.AUTH_SMTP_FROM = 'aura.verify@gmail.com';
    process.env.AUTH_EMAIL_DAILY_LIMIT = '301';

    const misconfiguredRes = await invokeHandler(
      'POST',
      '/api/auth/email-otp/send-verification-otp',
      {},
      { email: SYNTHETIC_EMAIL, type: 'email-verification' },
    );
    assert.equal(misconfiguredRes.status, 503);
    assert.equal(misconfiguredRes.headers['cache-control'], 'no-store');
    assert.equal((JSON.parse(misconfiguredRes.body) as { code?: string }).code, 'EMAIL_SENDER_NOT_CONFIGURED');
  } finally {
    process.env = savedEnv;
  }
});

test('Better Auth real verification OTP, password reset, expiry, bad codes, rate limits, unavailable sender, and owner ID preservation via loopback SMTP sink', async () => {
  const sink = await startLocalSmtpSink('sink-user', 'sink-pass-synthetic');
  const loggedLines: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args) => loggedLines.push(args.map(String).join(' '));
  console.warn = (...args) => loggedLines.push(args.map(String).join(' '));
  console.error = (...args) => loggedLines.push(args.map(String).join(' '));

  const db = createFakeMemoryDb();
  const smtpEnv = {
    BETTER_AUTH_SECRET: TEST_SECRET,
    BETTER_AUTH_URL: 'http://127.0.0.1:3000',
    AUTH_DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/aura_auth_test',
    GOOGLE_CLIENT_ID: '123456789-test.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'GOCSPX-test-secret-not-real',
    AUTH_ENABLE_EMAIL_PASSWORD: 'true',
    AUTH_EMAIL_TRANSPORT_ENABLED: 'true',
    AUTH_SMTP_HOST: sink.host,
    AUTH_SMTP_PORT: String(sink.port),
    AUTH_SMTP_USER: 'sink-user',
    AUTH_SMTP_PASS: 'sink-pass-synthetic',
    AUTH_SMTP_FROM: SYNTHETIC_SENDER,
    AUTH_EMAIL_ALLOW_INSECURE_LOCAL_SMTP: 'true',
    AUTH_EMAIL_DAILY_LIMIT: '10',
  };

  const loaded = loadSelfHostedAuthConfig(smtpEnv);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;

  const mailSender = createSmtpMailSender(loaded.config.mail as ValidSmtpMailConfig);
  const auth = betterAuth({
    ...buildBetterAuthOptions(loaded.config, {} as never, { mailSender }),
    database: memoryAdapter(db),
  });

  const post = (path: string, body: Record<string, unknown>, extraHeaders: Record<string, string> = {}) =>
    auth.handler(
      new Request(`http://127.0.0.1:3000/api/auth${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://127.0.0.1:3000',
          'x-forwarded-for': '203.0.113.10',
          ...extraHeaders,
        },
        body: JSON.stringify(body),
      }),
    );

  const getSession = (cookieHeader: string) =>
    auth.handler(
      new Request('http://127.0.0.1:3000/api/auth/get-session', {
        method: 'GET',
        headers: {
          Cookie: cookieHeader,
          'x-forwarded-for': '203.0.113.10',
        },
      }),
    );

  const clearRecipientRateLimits = () => {
    db.rateLimit = db.rateLimit.filter((r) => !String(r.key).startsWith('mail:cd:') && !String(r.key).startsWith('mail:hr:'));
  };

  const clearAllRateLimits = () => {
    db.rateLimit = [];
  };

  try {
    // 1. Unsupported OTP types are rejected before user lookup (prevents passwordless sign-in abuse).
    const badTypeRes = await post('/email-otp/send-verification-otp', {
      email: SYNTHETIC_EMAIL,
      type: 'sign-in',
    });
    assert.equal(badTypeRes.status, 400);
    assert.equal((await badTypeRes.json()).code, 'INVALID_OTP_TYPE');
    assert.equal(sink.messages.length, 0);

    // 2. Provision an unverified synthetic user with a preserved original owner ID.
    const ctx = await auth.$context;
    const initialHash = await ctx.password.hash(SYNTHETIC_INITIAL_PW);
    db.user.push({
      id: SYNTHETIC_USER_ID,
      email: SYNTHETIC_EMAIL,
      emailVerified: false,
      name: 'Synthetic Student',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    db.account.push({
      id: 'acct-synth-1',
      accountId: SYNTHETIC_USER_ID,
      providerId: 'credential',
      userId: SYNTHETIC_USER_ID,
      password: initialHash,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // 3. Unverified user cannot sign in.
    const unverifiedSignIn = await post('/sign-in/email', {
      email: SYNTHETIC_EMAIL,
      password: SYNTHETIC_INITIAL_PW,
    });
    assert.equal(unverifiedSignIn.status, 403);

    // 4. Non-existent email returns identical 200 and sends ZERO SMTP messages.
    const ghostSend = await post('/email-otp/send-verification-otp', {
      email: 'nobody@aura-rehearsal.org',
      type: 'email-verification',
    });
    assert.equal(ghostSend.status, 200);
    assert.equal(sink.messages.length, 0);

    // 5. Real verification OTP sent via SMTP AUTH PLAIN to local loopback sink.
    const realSend = await post('/email-otp/send-verification-otp', {
      email: SYNTHETIC_EMAIL,
      type: 'email-verification',
    });
    assert.equal(realSend.status, 200);
    assert.equal(sink.messages.length, 1);
    const verifyMsg = sink.messages[0];
    assert.deepEqual(verifyMsg.authMechanismsUsed, ['PLAIN']);
    assert.ok(verifyMsg.mailFrom.includes('noreply@aura-rehearsal.org'));
    assert.ok(verifyMsg.otp && /^[0-9]{6}$/.test(verifyMsg.otp));
    assert.match(verifyMsg.raw, /5 minutes/);

    // Stored OTP is HMAC-SHA256 keyed (neither plaintext nor bare SHA-256).
    const storedVerify = db.verification.find((v) => String(v.identifier).includes('email-verification-otp-'));
    assert.ok(storedVerify);
    const plainSha256 = createHash('sha256').update(verifyMsg.otp!).digest('base64url');
    assert.ok(!String(storedVerify.value).includes(verifyMsg.otp!));
    assert.ok(!String(storedVerify.value).includes(plainSha256));

    // Immediate resend from a DIFFERENT IP still hits 60s per-recipient cooldown with Retry-After header!
    const cooldownRes = await post(
      '/email-otp/send-verification-otp',
      {
        email: SYNTHETIC_EMAIL,
        type: 'email-verification',
      },
      { 'x-forwarded-for': '203.0.113.11' },
    );
    assert.equal(cooldownRes.status, 429);
    assert.equal((await cooldownRes.json()).code, 'EMAIL_RATE_LIMITED');
    assert.ok(Number(cooldownRes.headers.get('retry-after')) >= 1);

    // 4th request from the SAME IP hits Better Auth's per-IP rate limit (max 3/min) with X-Retry-After!
    const ipLimitRes = await post('/email-otp/send-verification-otp', {
      email: 'another@aura-rehearsal.org',
      type: 'email-verification',
    });
    assert.equal(ipLimitRes.status, 429);
    assert.ok(Number(ipLimitRes.headers.get('x-retry-after')) >= 1);

    // 6. Wrong OTP is rejected.
    const badOtp = verifyMsg.otp === '000000' ? '111111' : '000000';
    const wrongVerify = await post('/email-otp/verify-email', {
      email: SYNTHETIC_EMAIL,
      otp: badOtp,
    });
    assert.equal(wrongVerify.status, 400);

    // 7. Expired OTP is rejected (re-query because wrongVerify consumed and restored the row).
    const currentVerifyRow = db.verification.find((v) =>
      String(v.identifier).includes('email-verification-otp-'),
    );
    assert.ok(currentVerifyRow);
    currentVerifyRow.expiresAt = new Date(Date.now() - 60_000);
    const expiredVerify = await post('/email-otp/verify-email', {
      email: SYNTHETIC_EMAIL,
      otp: verifyMsg.otp!,
    });
    assert.equal(expiredVerify.status, 400);
    assert.equal((await expiredVerify.json()).code, 'OTP_EXPIRED');

    // 8. Re-issue verification OTP, verify email, confirm original ID preserved.
    clearAllRateLimits();
    const resendOk = await post('/email-otp/send-verification-otp', {
      email: SYNTHETIC_EMAIL,
      type: 'email-verification',
    });
    assert.equal(resendOk.status, 200);
    const verifyMsg2 = sink.messages[1];
    assert.ok(verifyMsg2.otp);
    const verifyOk = await post('/email-otp/verify-email', {
      email: SYNTHETIC_EMAIL,
      otp: verifyMsg2.otp!,
    });
    assert.equal(verifyOk.status, 200);
    const userAfterVerify = db.user.find((u) => u.email === SYNTHETIC_EMAIL);
    assert.equal(userAfterVerify?.id, SYNTHETIC_USER_ID);
    assert.equal(userAfterVerify?.emailVerified, true);

    // 9. Replaying consumed verification OTP is rejected.
    clearAllRateLimits();
    const replayVerify = await post('/email-otp/verify-email', {
      email: SYNTHETIC_EMAIL,
      otp: verifyMsg2.otp!,
    });
    assert.equal(replayVerify.status, 400);

    // 10. Sign in succeeds and creates an active session + EdDSA JWT carrying original ID.
    const signInOk = await post('/sign-in/email', {
      email: SYNTHETIC_EMAIL,
      password: SYNTHETIC_INITIAL_PW,
    });
    assert.equal(signInOk.status, 200);
    const oldSessionCookie = extractCookies(signInOk);
    assert.ok(oldSessionCookie.length > 0);
    const preResetSession = await getSession(oldSessionCookie);
    assert.equal(preResetSession.status, 200);
    const preResetJwt = preResetSession.headers.get('set-auth-jwt');
    assert.ok(preResetJwt);
    const preResetSub = JSON.parse(
      Buffer.from(preResetJwt!.split('.')[1], 'base64url').toString('utf8'),
    ).sub;
    assert.equal(preResetSub, SYNTHETIC_USER_ID);

    // 11. Password reset request for non-existent user returns 200 without sending email.
    clearAllRateLimits();
    const ghostReset = await post('/email-otp/request-password-reset', {
      email: 'ghost@aura-rehearsal.org',
    });
    assert.equal(ghostReset.status, 200);
    assert.equal(sink.messages.length, 2);

    // 12. Password reset request for real user delivers 6-digit reset OTP.
    const resetReq = await post('/email-otp/request-password-reset', {
      email: SYNTHETIC_EMAIL,
    });
    assert.equal(resetReq.status, 200);
    assert.equal(sink.messages.length, 3);
    const resetMsg = sink.messages[2];
    assert.ok(resetMsg.otp);
    assert.match(resetMsg.raw, /password reset/i);

    // Cooldown triggers identically on repeat reset request.
    const resetCooldown = await post('/email-otp/request-password-reset', {
      email: SYNTHETIC_EMAIL,
    });
    assert.equal(resetCooldown.status, 429);
    assert.equal((await resetCooldown.json()).code, 'EMAIL_RATE_LIMITED');
    assert.ok(Number(resetCooldown.headers.get('retry-after')) >= 1);

    // 13. Bad OTP, short password, and expired reset OTP are rejected.
    clearAllRateLimits();
    const badResetOtp = resetMsg.otp === '999999' ? '888888' : '999999';
    assert.equal(
      (await post('/email-otp/reset-password', { email: SYNTHETIC_EMAIL, otp: badResetOtp, password: SYNTHETIC_NEW_PW })).status,
      400,
    );
    assert.equal(
      (await post('/email-otp/reset-password', { email: SYNTHETIC_EMAIL, otp: resetMsg.otp!, password: 'short' })).status,
      400,
    );
    const currentResetRow = db.verification.find((v) =>
      String(v.identifier).includes('forget-password-otp-'),
    );
    assert.ok(currentResetRow);
    currentResetRow.expiresAt = new Date(Date.now() - 10_000);
    const expiredReset = await post('/email-otp/reset-password', {
      email: SYNTHETIC_EMAIL,
      otp: resetMsg.otp!,
      password: SYNTHETIC_NEW_PW,
    });
    assert.equal(expiredReset.status, 400);
    assert.equal((await expiredReset.json()).code, 'OTP_EXPIRED');

    // 14. Fresh reset OTP + 5 wrong guesses lock out the code.
    clearRecipientRateLimits();
    const resetReq2 = await post('/email-otp/request-password-reset', {
      email: SYNTHETIC_EMAIL,
    });
    assert.equal(resetReq2.status, 200);
    const resetMsg2 = sink.messages[3];
    assert.ok(resetMsg2.otp);
    const wrongGuess = resetMsg2.otp === '123456' ? '654321' : '123456';
    for (let i = 0; i < 6; i++) {
      clearAllRateLimits();
      const attempt = await post('/email-otp/reset-password', {
        email: SYNTHETIC_EMAIL,
        otp: wrongGuess,
        password: SYNTHETIC_NEW_PW,
      });
      assert.ok(attempt.status === 400 || attempt.status === 403);
    }
    clearAllRateLimits();
    const afterLockout = await post('/email-otp/reset-password', {
      email: SYNTHETIC_EMAIL,
      otp: resetMsg2.otp!,
      password: SYNTHETIC_NEW_PW,
    });
    assert.ok(afterLockout.status === 400 || afterLockout.status === 403);

    // 15. Fresh reset OTP succeeds, revokes old sessions, updates password, and preserves original owner ID.
    clearAllRateLimits();
    const resetReq3 = await post('/email-otp/request-password-reset', {
      email: SYNTHETIC_EMAIL,
    });
    assert.equal(resetReq3.status, 200);
    const resetMsg3 = sink.messages[4];
    assert.ok(resetMsg3.otp);
    const resetOk = await post('/email-otp/reset-password', {
      email: SYNTHETIC_EMAIL,
      otp: resetMsg3.otp!,
      password: SYNTHETIC_NEW_PW,
    });
    assert.equal(resetOk.status, 200);

    // Old session cookie is revoked!
    const afterResetSession = await getSession(oldSessionCookie);
    assert.equal(await afterResetSession.text(), 'null');

    // Replay of used reset OTP fails!
    clearAllRateLimits();
    const replayReset = await post('/email-otp/reset-password', {
      email: SYNTHETIC_EMAIL,
      otp: resetMsg3.otp!,
      password: 'AnotherPassword!2026',
    });
    assert.equal(replayReset.status, 400);

    // Old password rejected, new password succeeds with original owner ID preserved in JWT sub!
    clearAllRateLimits();
    const oldPwRes = await post('/sign-in/email', {
      email: SYNTHETIC_EMAIL,
      password: SYNTHETIC_INITIAL_PW,
    });
    assert.equal(oldPwRes.status, 401);

    const newPwRes = await post('/sign-in/email', {
      email: SYNTHETIC_EMAIL,
      password: SYNTHETIC_NEW_PW,
    });
    assert.equal(newPwRes.status, 200);
    const newSession = await getSession(extractCookies(newPwRes));
    const newJwt = newSession.headers.get('set-auth-jwt');
    assert.ok(newJwt);
    const newSub = JSON.parse(
      Buffer.from(newJwt!.split('.')[1], 'base64url').toString('utf8'),
    ).sub;
    assert.equal(newSub, SYNTHETIC_USER_ID);
    assert.equal(db.user.length, 1);
    assert.equal(db.user[0].id, SYNTHETIC_USER_ID);

    // 16. Verify zero OTPs, emails, or SMTP credentials were logged!
    const allLogs = loggedLines.join('\n');
    for (const msg of sink.messages) {
      if (msg.otp) assert.ok(!allLogs.includes(msg.otp), 'OTP must never be logged');
    }
    assert.ok(!allLogs.includes(SYNTHETIC_EMAIL), 'email must never be logged');
    assert.ok(!allLogs.includes('sink-pass-synthetic'), 'SMTP password must never be logged');
  } finally {
    mailSender.close();
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
    await sink.close();
  }
});

test('Better Auth with unavailable SMTP sender fails closed with 503 EMAIL_SEND_FAILED and deletes un-emailed OTP; daily cap blocks identically', async () => {
  const db = createFakeMemoryDb();
  const smtpEnv = {
    BETTER_AUTH_SECRET: TEST_SECRET,
    BETTER_AUTH_URL: 'http://127.0.0.1:3000',
    AUTH_DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/aura_auth_test',
    GOOGLE_CLIENT_ID: '123456789-test.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'GOCSPX-test-secret-not-real',
    AUTH_ENABLE_EMAIL_PASSWORD: 'true',
    AUTH_EMAIL_TRANSPORT_ENABLED: 'true',
    AUTH_SMTP_HOST: '127.0.0.1',
    AUTH_SMTP_PORT: '1', // unreachable port simulating unavailable sender
    AUTH_SMTP_USER: 'sink-user',
    AUTH_SMTP_PASS: 'sink-pass-synthetic',
    AUTH_SMTP_FROM: SYNTHETIC_SENDER,
    AUTH_EMAIL_ALLOW_INSECURE_LOCAL_SMTP: 'true',
    AUTH_EMAIL_DAILY_LIMIT: '1',
  };
  const loaded = loadSelfHostedAuthConfig(smtpEnv);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;

  const failingAuth = betterAuth({
    ...buildBetterAuthOptions(loaded.config, {} as never),
    database: memoryAdapter(db),
  });
  db.user.push({
    id: SYNTHETIC_USER_ID,
    email: SYNTHETIC_EMAIL,
    emailVerified: true,
    name: 'Synthetic Student',
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const failRes = await failingAuth.handler(
    new Request('http://127.0.0.1:3000/api/auth/email-otp/request-password-reset', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:3000',
        'x-forwarded-for': '203.0.113.50',
      },
      body: JSON.stringify({ email: SYNTHETIC_EMAIL }),
    }),
  );
  assert.equal(failRes.status, 503);
  const failBody = await failRes.json();
  assert.equal(failBody.code, 'EMAIL_SEND_FAILED');
  assert.ok(!JSON.stringify(failBody).includes('127.0.0.1'));
  assert.ok(!JSON.stringify(failBody).includes(SYNTHETIC_EMAIL));
  // Un-emailed OTP was cleaned up after SMTP failure!
  assert.equal(db.verification.length, 0);

  // Daily budget is already consumed (limit = 1): both existing AND nonexistent emails get 429!
  db.rateLimit = db.rateLimit.filter((r) => String(r.key).startsWith('mail:day:'));
  for (const email of [SYNTHETIC_EMAIL, 'unknown-user@aura-rehearsal.org']) {
    const blocked = await failingAuth.handler(
      new Request('http://127.0.0.1:3000/api/auth/email-otp/request-password-reset', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://127.0.0.1:3000',
          'x-forwarded-for': '203.0.113.51',
        },
        body: JSON.stringify({ email }),
      }),
    );
    assert.equal(blocked.status, 429);
    assert.equal((await blocked.json()).code, 'EMAIL_DAILY_LIMIT_REACHED');
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
  }
});

test('HttpAuraApiClient and AuthCoordinator enforce self-hosted-only password reset and clean error mapping', async () => {
  const managedClient = new HttpAuraApiClient(
    'https://api.example.test/api',
    'https://auth.example.test',
    {
      authMode: 'managed',
      emailPasswordEnabled: true,
      emailAuth: {
        enabled: true,
        getOrigin: () => 'https://app.example.test',
        loadClient: async () => ({}) as never,
      },
    },
  );
  const managedRes = await managedClient.requestPasswordResetCode(SYNTHETIC_EMAIL);
  assert.equal(managedRes.ok, false);
  if (!managedRes.ok) assert.equal(managedRes.code, 'PASSWORD_RESET_UNSUPPORTED');

  const origFetch = globalThis.fetch;
  try {
    const responses: Array<Response> = [
      new Response(JSON.stringify({ code: 'EMAIL_DAILY_LIMIT_REACHED' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '120' },
      }),
      new Response(JSON.stringify({ code: 'OTP_EXPIRED' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ];
    globalThis.fetch = async () => responses.shift()!;

    const selfHostedClient = new HttpAuraApiClient(
      'https://api.example.test/api',
      'https://preview.aura-rehearsal.org/api/auth',
      {
        authMode: 'self_hosted',
        emailPasswordEnabled: true,
        emailAuth: {
          enabled: true,
          getOrigin: () => 'https://preview.aura-rehearsal.org',
          loadClient: async () => ({}) as never,
        },
      },
    );

    const dailyErr = await selfHostedClient.requestPasswordResetCode(SYNTHETIC_EMAIL);
    assert.equal(dailyErr.ok, false);
    if (!dailyErr.ok) {
      assert.equal(dailyErr.code, 'EMAIL_DAILY_LIMIT_REACHED');
      assert.equal(dailyErr.retryAfterSeconds, 120);
    }

    const expErr = await selfHostedClient.resetPasswordWithCode(SYNTHETIC_EMAIL, '123456', SYNTHETIC_NEW_PW);
    assert.equal(expErr.ok, false);
    if (!expErr.ok) assert.equal(expErr.code, 'OTP_EXPIRED');

    const okRes = await selfHostedClient.resetPasswordWithCode(SYNTHETIC_EMAIL, '654321', SYNTHETIC_NEW_PW);
    assert.equal(okRes.ok, true);
  } finally {
    globalThis.fetch = origFetch;
  }

  const stubClient = {
    isOfflineDemo: false,
    getAuthMode: () => 'self_hosted' as const,
    isEmailVerificationEnabled: () => true,
    requestPasswordResetCode: async () => ({ ok: true as const, message: 'Sent.' }),
    resetPasswordWithCode: async () => ({ ok: true as const, message: 'Updated.' }),
  } as unknown as AuraApiClient;
  const coordinator = new AuthCoordinator(stubClient);
  coordinator.openAuthModal('signin', 'header');
  coordinator.setPasswordResetMode(true);
  assert.equal(coordinator.getSnapshot().passwordResetMode, true);
  const resetOk = await coordinator.resetPasswordWithCode(SYNTHETIC_EMAIL, '654321', SYNTHETIC_NEW_PW);
  assert.equal(resetOk.ok, true);
  assert.equal(coordinator.getSnapshot().passwordResetMode, false);
  assert.equal(coordinator.getSnapshot().passwordResetNotice?.kind, 'verified');
  coordinator.dismissAuthModal();
  assert.equal(coordinator.getSnapshot().passwordResetNotice, null);
});

test('AuthModal shows Forgot password only in self-hosted email/password sign-in mode', () => {
  const baseProps = {
    isOpen: true,
    mode: 'signin' as const,
    onModeChange: () => {},
    isOfflineDemo: false,
    emailPasswordEnabled: true,
    emailVerificationEnabled: true,
    onClose: () => {},
    onSubmit: async () => ({ ok: true }),
    onSendVerificationCode: async () => ({ ok: true }),
    onVerifyEmailCode: async () => ({ ok: true }),
    onRequestPasswordResetCode: async () => ({ ok: true }),
    onResetPasswordWithCode: async () => ({ ok: true }),
  };

  // Managed mode: untouched, no Forgot password link.
  const managedHtml = renderToStaticMarkup(
    createElement(AuthModal, { ...baseProps, authMode: 'managed', passwordResetEnabled: false }),
  );
  assert.doesNotMatch(managedHtml, /Forgot password\?/);

  // Google-only preview: no password field, no Forgot password link.
  const googleOnlyHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      ...baseProps,
      authMode: 'self_hosted',
      emailPasswordEnabled: false,
      googleSignInEnabled: true,
      passwordResetEnabled: false,
      onGoogleSignIn: async () => ({ ok: true }),
    }),
  );
  assert.doesNotMatch(googleOnlyHtml, /Forgot password\?/);
  assert.doesNotMatch(googleOnlyHtml, /type="password"/);

  // Offline demo: no Forgot password link.
  const offlineHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      ...baseProps,
      authMode: 'self_hosted',
      isOfflineDemo: true,
      passwordResetEnabled: true,
    }),
  );
  assert.doesNotMatch(offlineHtml, /Forgot password\?/);

  // Self-hosted email/password sign-in: shows Forgot password link.
  const selfHostedHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      ...baseProps,
      authMode: 'self_hosted',
      passwordResetEnabled: true,
    }),
  );
  assert.match(selfHostedHtml, /Forgot password\?/);

  // Reset view: renders reset code input, new password input, and Reset password button.
  const resetViewHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      ...baseProps,
      authMode: 'self_hosted',
      passwordResetEnabled: true,
      passwordResetMode: true,
    }),
  );
  assert.match(resetViewHtml, /Send reset code/);
  assert.match(resetViewHtml, /aura-auth-reset-otp/);
  assert.match(resetViewHtml, /aura-auth-reset-password/);
  assert.match(resetViewHtml, /Reset password/);
});
