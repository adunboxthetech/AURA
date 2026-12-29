/**
 * Vercel Node serverless handler for self-hosted Better Auth.
 *
 * Routed via vercel.json rewrite:
 *   /api/auth/:path* -> /api/auth?__aura_auth_path=:path*
 * Keeps all cookies, JWKS, OAuth callbacks, and session tokens same-origin
 * on the deployment hosting the React/Vite app.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { getSelfHostedAuth } from './_auth.js';
import {
  ACCOUNT_DELETION_CONFIRM_PATH,
  ACCOUNT_DELETION_REQUEST_PATH,
  handleAccountDeletionRequest,
} from './_accountDeletion.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

const MAX_BODY_BYTES = 1 * 1024 * 1024; // 1 MiB ceiling for auth JSON requests
const REWRITE_PATH_PARAM = '__aura_auth_path';
const OAUTH_CALLBACK_PATH_PATTERN = /^\/api\/auth\/callback\/[a-z0-9_-]+$/i;
const EMAIL_SEND_PATHS = new Set([
  '/api/auth/email-otp/send-verification-otp',
  '/api/auth/email-otp/request-password-reset',
  '/api/auth/forget-password/email-otp',
  '/api/auth/request-password-reset',
  '/api/auth/send-verification-email',
  '/api/auth/email-otp/request-email-change',
]);
const ACCOUNT_DELETION_PATHS = new Set([
  ACCOUNT_DELETION_REQUEST_PATH,
  ACCOUNT_DELETION_CONFIRM_PATH,
]);
const BLOCKED_AUTH_PATHS = new Set([
  '/api/auth/delete-user',
  '/api/auth/delete-user/callback',
]);

type AuthServerTimingMetric = 'auth_cb' | 'auth_session';

function elapsedMs(startNs: bigint, endNs: bigint): number {
  const ms = Number(endNs - startNs) / 1e6;
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.round(ms * 10) / 10;
}

function getServerTimingMetric(
  method: string,
  normalizedPath: string,
): AuthServerTimingMetric | null {
  if (method !== 'GET' && method !== 'POST') return null;
  if (normalizedPath === '/api/auth/get-session') return 'auth_session';
  if (OAUTH_CALLBACK_PATH_PATTERN.test(normalizedPath)) return 'auth_cb';
  return null;
}

function formatServerTimingHeader(
  metric: AuthServerTimingMetric,
  totalMs: number,
  initMs: number,
  handlerMs: number,
): string {
  return `${metric};dur=${totalMs}, auth_init;dur=${initMs}, auth_handler;dur=${handlerMs}`;
}

function sendJsonError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  retryable: boolean,
  serverTiming?: string | null,
): void {
  const payload = JSON.stringify({
    code,
    message,
    error: {
      code,
      message,
      retryable,
    },
  });
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (serverTiming) {
    res.setHeader('Server-Timing', serverTiming);
  }
  res.end(payload);
}

function resolveRequestOrigin(req: IncomingMessage, fallbackOrigin: string): string {
  const rawProto = req.headers['x-forwarded-proto'];
  const protoHeader = (Array.isArray(rawProto) ? rawProto[0] : rawProto)
    ?.split(',')[0]
    ?.trim()
    ?.toLowerCase();
  const proto = protoHeader === 'https' || protoHeader === 'http' ? protoHeader : null;
  const rawHost = req.headers['x-forwarded-host'] ?? req.headers.host;
  const host = (Array.isArray(rawHost) ? rawHost[0] : rawHost)?.split(',')[0]?.trim();
  if (proto && host) {
    try {
      return new URL(`${proto}://${host}`).origin;
    } catch {
      return fallbackOrigin;
    }
  }
  return fallbackOrigin;
}

function reconstructAuthUrl(rawUrl: string, origin: string): URL | null {
  const url = new URL(rawUrl, origin);
  if (url.searchParams.has(REWRITE_PATH_PARAM)) {
    const rawSubPath = url.searchParams.get(REWRITE_PATH_PARAM) ?? '';
    url.searchParams.delete(REWRITE_PATH_PARAM);
    if (rawSubPath.includes('..') || rawSubPath.includes('\\')) {
      return null;
    }
    const cleanSub = rawSubPath.replace(/^\/+/, '');
    url.pathname = cleanSub ? `/api/auth/${cleanSub}` : '/api/auth';
  }
  return url;
}

function buildHeaders(nodeHeaders: IncomingMessage['headers']): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(nodeHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

async function readRequestBody(
  req: IncomingMessage & { body?: unknown },
): Promise<Uint8Array | undefined> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') return undefined;

  if (req.readableEnded && req.body !== undefined) {
    if (Buffer.isBuffer(req.body)) return new Uint8Array(req.body);
    if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
    if (req.body !== null) return Buffer.from(JSON.stringify(req.body), 'utf8');
    return undefined;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) {
      throw new Error('PAYLOAD_TOO_LARGE');
    }
    chunks.push(buf);
  }
  if (total === 0 && req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) return new Uint8Array(req.body);
    if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
    return Buffer.from(JSON.stringify(req.body), 'utf8');
  }
  return total > 0 ? Buffer.concat(chunks) : undefined;
}

function writeWebResponse(
  res: ServerResponse,
  response: Response,
  isJwks: boolean,
  serverTiming?: string | null,
): Promise<void> {
  res.statusCode = response.status;
  const setCookies =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [];

  response.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === 'set-cookie' || lower === 'content-length') return;
    res.setHeader(key, value);
  });

  // Better Auth emits `X-Retry-After` on 429 responses without a `code` field;
  // mirror to standard `Retry-After` and normalize JSON envelope per CONTRACTS.md.
  if (response.status === 429 && !response.headers.has('retry-after')) {
    const xRetryAfter = response.headers.get('x-retry-after');
    if (xRetryAfter && /^[0-9]+$/.test(xRetryAfter.trim())) {
      res.setHeader('Retry-After', xRetryAfter.trim());
    }
  }

  if (setCookies.length > 0) {
    res.setHeader('Set-Cookie', setCookies);
  }

  if (serverTiming) {
    res.setHeader('Server-Timing', serverTiming);
  }

  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (isJwks && response.ok) {
    res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=60');
  } else {
    res.setHeader('Cache-Control', 'no-store');
  }

  return response.arrayBuffer().then((buffer) => {
    if (response.status === 429) {
      try {
        const parsed = JSON.parse(Buffer.from(buffer).toString('utf8')) as {
          code?: unknown;
          message?: unknown;
        };
        if (parsed && typeof parsed === 'object' && !parsed.code) {
          const message =
            typeof parsed.message === 'string' && parsed.message.trim()
              ? parsed.message.trim()
              : 'Too many requests. Please try again later.';
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(
            JSON.stringify({
              code: 'AUTH_RATE_LIMITED',
              message,
              error: {
                code: 'AUTH_RATE_LIMITED',
                message,
                retryable: true,
              },
            }),
          );
          return;
        }
      } catch {
        // Fall through to raw body if non-JSON
      }
    }
    res.end(Buffer.from(buffer));
  });
}

export default async function handler(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
): Promise<void> {
  const reqStartNs = process.hrtime.bigint();
  const authResult = getSelfHostedAuth();
  const initEndNs = process.hrtime.bigint();
  if (!authResult.ok) {
    sendJsonError(res, 503, authResult.code, authResult.message, false);
    return;
  }

  const method = (req.method ?? 'GET').toUpperCase();
  const origin = resolveRequestOrigin(req, authResult.config.baseURL);
  const requestUrl = reconstructAuthUrl(req.url ?? '/api/auth', origin);
  if (!requestUrl) {
    sendJsonError(res, 400, 'INVALID_REQUEST', 'Invalid authentication path.', false);
    return;
  }

  // Enforce strict Origin allowlist on state-changing requests (defense-in-depth
  // against cross-site login/link CSRF when Better Auth skips Origin check).
  const isMutating = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
  const rawOriginHeader = req.headers.origin;
  const originHeader = (Array.isArray(rawOriginHeader) ? rawOriginHeader[0] : rawOriginHeader)?.trim();
  if (isMutating && originHeader) {
    let parsedOrigin: string | null = null;
    try {
      parsedOrigin = new URL(originHeader).origin;
    } catch {
      parsedOrigin = null;
    }
    if (!parsedOrigin || !authResult.config.trustedOrigins.includes(parsedOrigin)) {
      sendJsonError(
        res,
        403,
        'INVALID_ORIGIN',
        'Request origin is not allowed for authentication.',
        false,
      );
      return;
    }
  }

  const normalizedPath = requestUrl.pathname.replace(/\/+$/, '');

  // Never expose built-in Better Auth user-deletion bypass routes.
  if (BLOCKED_AUTH_PATHS.has(normalizedPath.toLowerCase())) {
    sendJsonError(
      res,
      404,
      'ENDPOINT_NOT_FOUND',
      'This authentication endpoint is not available.',
      false,
    );
    return;
  }

  // Handle self-hosted account deletion request/confirm on exact same-origin POST.
  if (ACCOUNT_DELETION_PATHS.has(normalizedPath)) {
    try {
      await handleAccountDeletionRequest({
        req,
        res,
        pathname: normalizedPath,
        resolvedOrigin: origin,
        webHeaders: buildHeaders(req.headers),
        auth: authResult.auth,
        config: authResult.config,
        pool: authResult.pool,
      });
    } catch {
      if (!res.headersSent) {
        sendJsonError(
          res,
          500,
          'AUTH_INTERNAL_ERROR',
          'Authentication service encountered an unexpected error.',
          true,
        );
      } else {
        res.destroy();
      }
    }
    return;
  }

  // Fail closed unconditionally on all email-sending endpoints when no explicit
  // owned-domain SMTP transport (or opt-in Brevo-verified Gmail sender) is
  // configured (prevents anti-enumeration 200 responses that imply delivery or
  // leak existence via differential status).
  if (
    method === 'POST' &&
    EMAIL_SEND_PATHS.has(normalizedPath) &&
    !authResult.config.mail.enabled
  ) {
    sendJsonError(
      res,
      503,
      'EMAIL_SENDER_NOT_CONFIGURED',
      'Email verification delivery is not configured on this server.',
      false,
    );
    return;
  }

  const isJwks = method === 'GET' && normalizedPath === '/api/auth/jwks';

  let bodyBytes: Uint8Array | undefined;
  try {
    bodyBytes = await readRequestBody(req);
  } catch (err) {
    if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
      sendJsonError(res, 413, 'PAYLOAD_TOO_LARGE', 'Request body is too large.', false);
      return;
    }
    sendJsonError(res, 400, 'INVALID_REQUEST', 'Unable to read request body.', false);
    return;
  }

  const webRequest = new Request(requestUrl.toString(), {
    method,
    headers: buildHeaders(req.headers),
    body: bodyBytes ? Buffer.from(bodyBytes) : undefined,
  });

  const timingMetric = getServerTimingMetric(method, normalizedPath);
  const handlerStartNs = process.hrtime.bigint();
  try {
    const response = await authResult.auth.handler(webRequest);
    const handlerEndNs = process.hrtime.bigint();
    const serverTiming = timingMetric
      ? formatServerTimingHeader(
          timingMetric,
          elapsedMs(reqStartNs, handlerEndNs),
          elapsedMs(reqStartNs, initEndNs),
          elapsedMs(handlerStartNs, handlerEndNs),
        )
      : null;
    await writeWebResponse(res, response, isJwks, serverTiming);
  } catch {
    if (!res.headersSent) {
      const errorEndNs = process.hrtime.bigint();
      const serverTiming = timingMetric
        ? formatServerTimingHeader(
            timingMetric,
            elapsedMs(reqStartNs, errorEndNs),
            elapsedMs(reqStartNs, initEndNs),
            elapsedMs(handlerStartNs, errorEndNs),
          )
        : null;
      sendJsonError(
        res,
        500,
        'AUTH_INTERNAL_ERROR',
        'Authentication service encountered an unexpected error.',
        true,
        serverTiming,
      );
    } else {
      res.destroy();
    }
  }
}
