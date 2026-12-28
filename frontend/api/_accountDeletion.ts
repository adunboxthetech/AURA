/**
 * Server-side self-hosted account deletion for Google and password users.
 *
 * Security invariants:
 * - Mounted on same-origin POST `/api/auth/account-deletion/request` and
 *   POST `/api/auth/account-deletion/confirm` inside `frontend/api/auth.ts`.
 * - Requires exact same-origin trusted `Origin` (`Sec-Fetch-Site: same-origin`
 *   when present) and `application/json`.
 * - Requires a DB-verified session (`disableCookieCache`, `disableRefresh`),
 *   rejects reserved `__demo__`, and requires `emailVerified === true`.
 * - Body `email` is a constant-time stale-UI guard only; owner ID and OTP
 *   recipient always come from the server session/DB row.
 * - 6-digit CSPRNG OTP expiring in 10 minutes, stored in Better Auth's
 *   `"verification"` table as an HMAC-SHA256 digest bound to purpose, user ID,
 *   session ID, and challenge ID. Single-use with `FOR UPDATE` locking,
 *   5-attempt lockout, 90s in-progress lease, and shared `_emailGuard.ts`
 *   cooldown/hourly/daily quotas.
 * - Deletes all owned spaces via server-only fetch to `VITE_API_BASE_URL` using
 *   a short-lived trusted Better Auth JWT, with no arbitrary space-count cap,
 *   rejecting demo/invalid IDs and redirects, bounded by per-call and total
 *   timeouts, failing closed and retryably on partial/429/timeout/non-empty
 *   recheck, then transactionally revokes sessions, deletes accounts, exact
 *   relevant verification rows, and user row, and clears session cookies.
 */

import {
  createHash,
  createHmac,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool, PoolClient } from 'pg';
import type { SelfHostedAuthConfig } from './_authConfig.js';
import {
  createAccountDeletionMailSender,
  validateRecipientEmail,
  type AccountDeletionMailSender,
} from './_authEmail.js';
import {
  checkDailySendBudget,
  consumeDailySendBudget,
  consumeSlidingBucket,
  enforceRecipientEmailLimits,
  type MinimalRateLimitAdapter,
} from './_emailGuard.js';

export const ACCOUNT_DELETION_REQUEST_PATH = '/api/auth/account-deletion/request';
export const ACCOUNT_DELETION_CONFIRM_PATH = '/api/auth/account-deletion/confirm';
export const ACCOUNT_DELETION_OTP_EXPIRES_IN_SECONDS = 600;
export const MAX_DELETION_OTP_ATTEMPTS = 5;
export const DELETION_IN_PROGRESS_LEASE_MS = 90_000;
export const DELETION_FETCH_TIMEOUT_MS = 10_000;
export const DELETION_CLEANUP_TOTAL_TIMEOUT_MS = 45_000;

const MAX_DELETION_BODY_BYTES = 16 * 1024;
const MAX_JWT_LIFETIME_SECONDS = 16 * 60;
const RESERVED_DEMO_OWNER_ID = '__demo__';
const DELETION_PURPOSE = 'account-deletion';
const DELETION_IDENT_PREFIX = 'aura-acct-del-v1:';
const CONFIRMATION_PHRASE = 'DELETE';
const SIX_DIGIT_RE = /^[0-9]{6}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const PLACEHOLDER_MARKERS = ['replace-me', 'your-', 'example.com', 'placeholder', 'changeme', 'change-me'];
const SESSION_COOKIE_BASE_NAMES = [
  'better-auth.session_token',
  'better-auth.session_data',
  'better-auth.dont_remember',
] as const;

type ChallengeState = 'pending' | 'in_progress' | 'locked';

interface StoredChallenge {
  v: 1;
  purpose: typeof DELETION_PURPOSE;
  challengeId: string;
  sessionHash: string;
  otpHash: string | null;
  attempts: number;
  maxAttempts: number;
  state: ChallengeState;
  leaseExpiresAt: number | null;
}

interface VerifiedSession {
  userId: string;
  sessionId: string;
  email: string;
}

interface ApiFailure {
  status: number;
  code: string;
  message: string;
  retryable: boolean;
  retryAfterSeconds?: number;
  allowPost?: boolean;
}

export interface WorkspaceCleanupFailure extends ApiFailure {
  ok: false;
}

export type WorkspaceCleanupResult =
  | { ok: true; deletedIds: string[] }
  | WorkspaceCleanupFailure;

export interface AccountDeletionAuthLike {
  api: {
    getSession: (input: {
      headers: Headers;
      query?: { disableCookieCache?: boolean; disableRefresh?: boolean };
    }) => Promise<{
      session?: { id?: unknown; expiresAt?: unknown } | null;
      user?: { id?: unknown; email?: unknown; emailVerified?: unknown } | null;
    } | null>;
    getToken: (input: { headers: Headers }) => Promise<{ token?: unknown } | null>;
  };
}

export interface AccountDeletionDeps {
  mailSender?: AccountDeletionMailSender | null;
  fetchFn?: typeof fetch;
  now?: () => number;
  env?: Record<string, string | undefined>;
  fetchTimeoutMs?: number;
  totalTimeoutMs?: number;
  rateLimitAdapter?: MinimalRateLimitAdapter;
}

function fail(
  status: number,
  code: string,
  message: string,
  retryable = false,
  extra?: { retryAfterSeconds?: number; allowPost?: boolean },
): ApiFailure {
  return { status, code, message, retryable, ...extra };
}

function cleanupFail(
  status: number,
  code: string,
  message: string,
  retryable: boolean,
  retryAfterSeconds?: number,
): WorkspaceCleanupFailure {
  return { ok: false, status, code, message, retryable, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) };
}

function hmacHex(secret: string, input: string): string {
  return createHmac('sha256', secret).update(input).digest('hex');
}

function constantTimeEqualUtf8(a: string, b: string): boolean {
  return timingSafeEqual(
    createHash('sha256').update(a, 'utf8').digest(),
    createHash('sha256').update(b, 'utf8').digest(),
  );
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b) || a.length !== b.length) return false;
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function generateDeletionOtp(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

export function getDeletionVerificationIdentifier(secret: string, userId: string): string {
  return `${DELETION_IDENT_PREFIX}${hmacHex(secret, `acct-del-ident:${userId}`)}`;
}

export function hashDeletionSessionBinding(secret: string, sessionId: string): string {
  return hmacHex(secret, `acct-del-sess:${sessionId}`);
}

export function hashDeletionOtp(
  secret: string,
  params: { userId: string; sessionId: string; challengeId: string; code: string },
): string {
  return hmacHex(
    secret,
    ['aura-account-delete-otp-v1', params.userId, params.sessionId, params.challengeId, params.code].join('\0'),
  );
}

export function getRelevantVerificationIdentifiers(
  secret: string,
  userId: string,
  emails: readonly string[],
): string[] {
  const ids = new Set<string>([getDeletionVerificationIdentifier(secret, userId)]);
  for (const raw of emails) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    for (const candidate of [trimmed.toLowerCase(), trimmed]) {
      ids.add(`email-verification-otp-${candidate}`);
      ids.add(`forget-password-otp-${candidate}`);
      ids.add(`sign-in-otp-${candidate}`);
    }
  }
  return Array.from(ids);
}

export function parseAccountDeletionApiBaseUrl(
  raw: string | undefined,
  options: { isHttps: boolean },
): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (
    PLACEHOLDER_MARKERS.some((m) => lower.includes(m)) ||
    trimmed.includes('*') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const isLocal = LOCAL_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== 'https:' && !(!options.isHttps && isLocal && parsed.protocol === 'http:')) {
    return null;
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (!cleanPath || (cleanPath !== '/api' && !cleanPath.endsWith('/api'))) return null;
  return `${parsed.origin}${cleanPath}`;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  opts?: { retryAfterSeconds?: number; allowPost?: boolean; setCookies?: string[] },
): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (opts?.allowPost) res.setHeader('Allow', 'POST');
  if (opts?.retryAfterSeconds !== undefined) {
    res.setHeader('Retry-After', String(Math.max(1, Math.min(86_400, Math.ceil(opts.retryAfterSeconds)))));
  }
  if (opts?.setCookies?.length) res.setHeader('Set-Cookie', opts.setCookies);
  res.end(JSON.stringify(body));
}

function sendError(res: ServerResponse, f: ApiFailure): void {
  sendJson(
    res,
    f.status,
    { code: f.code, message: f.message, error: { code: f.code, message: f.message, retryable: f.retryable } },
    { retryAfterSeconds: f.retryAfterSeconds, allowPost: f.allowPost },
  );
}

function headerValue(headers: IncomingMessage['headers'], name: string): string | undefined {
  const raw = headers[name];
  return Array.isArray(raw) ? raw[0] : raw;
}

function validateSameOrigin(
  headers: IncomingMessage['headers'],
  resolvedOrigin: string,
  trustedOrigins: readonly string[],
): boolean {
  const rawOrigin = headerValue(headers, 'origin')?.trim();
  if (!rawOrigin || rawOrigin.includes('*') || rawOrigin.includes('\\')) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    return false;
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== '/' && parsed.pathname !== '') ||
    parsed.origin !== resolvedOrigin ||
    !trustedOrigins.includes(parsed.origin)
  ) {
    return false;
  }
  const secFetchSite = headerValue(headers, 'sec-fetch-site')?.trim().toLowerCase();
  return !secFetchSite || secFetchSite === 'same-origin';
}

function parseJsonObjectText(
  raw: Buffer | string,
  byteLength: number,
): { ok: true; value: Record<string, unknown> } | { ok: false; failure: ApiFailure } {
  if (byteLength > MAX_DELETION_BODY_BYTES) {
    return { ok: false, failure: fail(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large.') };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : raw);
  } catch {
    return { ok: false, failure: fail(400, 'INVALID_REQUEST', 'Request body must be valid JSON.') };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, failure: fail(400, 'INVALID_REQUEST', 'Request body must be a JSON object.') };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

function parsePreparsedBody(
  body: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; failure: ApiFailure } {
  if (Buffer.isBuffer(body)) return parseJsonObjectText(body, body.byteLength);
  if (typeof body === 'string') return parseJsonObjectText(body, Buffer.byteLength(body, 'utf8'));
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    try {
      const size = Buffer.byteLength(JSON.stringify(body), 'utf8');
      if (size > MAX_DELETION_BODY_BYTES) {
        return { ok: false, failure: fail(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large.') };
      }
      return { ok: true, value: body as Record<string, unknown> };
    } catch {
      return { ok: false, failure: fail(400, 'INVALID_REQUEST', 'Request body must be valid JSON.') };
    }
  }
  return { ok: false, failure: fail(400, 'INVALID_REQUEST', 'Request body must be a JSON object.') };
}

async function readStrictJsonBody(
  req: IncomingMessage & { body?: unknown },
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; failure: ApiFailure }> {
  if (req.readableEnded && req.body !== undefined) {
    return parsePreparsedBody(req.body);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > MAX_DELETION_BODY_BYTES) {
        return { ok: false, failure: fail(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large.') };
      }
      chunks.push(buf);
    }
  } catch {
    return { ok: false, failure: fail(400, 'INVALID_REQUEST', 'Unable to read request body.') };
  }
  if (total === 0 && req.body !== undefined) {
    return parsePreparsedBody(req.body);
  }
  return parseJsonObjectText(Buffer.concat(chunks), total);
}

function parseDeletionPayload(
  body: Record<string, unknown>,
  isConfirm: boolean,
): { ok: true; email: string; code: string } | { ok: false; failure: ApiFailure } {
  const allowed = new Set(isConfirm ? ['email', 'code', 'confirmation'] : ['email']);
  if (!Object.keys(body).every((k) => allowed.has(k))) {
    return {
      ok: false,
      failure: fail(400, 'INVALID_REQUEST', isConfirm ? 'Unexpected fields in account deletion request.' : 'Provide only your account email address.'),
    };
  }
  const email = typeof body.email === 'string' ? validateRecipientEmail(body.email) : null;
  if (!email) return { ok: false, failure: fail(400, 'INVALID_EMAIL', 'Enter a valid email address.') };
  if (!isConfirm) return { ok: true, email, code: '' };
  if (typeof body.code !== 'string' || !SIX_DIGIT_RE.test(body.code)) {
    return { ok: false, failure: fail(400, 'INVALID_DELETION_CODE', 'Enter the 6-digit confirmation code sent to your email.') };
  }
  if (body.confirmation !== CONFIRMATION_PHRASE) {
    return { ok: false, failure: fail(400, 'INVALID_CONFIRMATION', 'Type DELETE to confirm permanent account deletion.') };
  }
  return { ok: true, email, code: body.code };
}

export function buildExpiredSessionCookies(
  cookieHeader: string | undefined,
  options: { isHttps: boolean },
): string[] {
  const prefix = options.isHttps ? '__Secure-' : '';
  const names = new Set<string>(SESSION_COOKIE_BASE_NAMES.map((b) => `${prefix}${b}`));
  if (cookieHeader) {
    for (const part of cookieHeader.split(';')) {
      const eq = part.indexOf('=');
      if (eq === -1) continue;
      const rawName = part.slice(0, eq).trim();
      for (const base of SESSION_COOKIE_BASE_NAMES) {
        const expected = `${prefix}${base}`;
        if (rawName === expected || (rawName.startsWith(`${expected}.`) && /^[0-9]+$/.test(rawName.slice(expected.length + 1)))) {
          names.add(rawName);
        }
      }
    }
  }
  const attrs = ['Path=/', 'Max-Age=0', 'Expires=Thu, 01 Jan 1970 00:00:00 GMT', 'HttpOnly', 'SameSite=Lax', ...(options.isHttps ? ['Secure'] : [])].join('; ');
  return Array.from(names).map((n) => `${n}=; ${attrs}`);
}

const RL_OPS: Record<'eq' | 'lte' | 'gt' | 'lt', string> = { eq: '=', lte: '<=', gt: '>', lt: '<' };
const RL_FIELDS = new Set(['key', 'count', 'lastRequest']);
const rlCol = (field: string) => {
  if (!RL_FIELDS.has(field)) throw new Error('INVALID_RATE_LIMIT_FIELD');
  return field === 'lastRequest' ? '"lastRequest"' : field;
};
const rlWhere = (where: Array<{ field: string; operator?: 'eq' | 'lte' | 'gt' | 'lt'; value: string | number }>, params: Array<string | number>) =>
  where.map((w) => {
    const op = RL_OPS[w.operator ?? 'eq'];
    if (!op) throw new Error('INVALID_RATE_LIMIT_OPERATOR');
    params.push(w.value);
    return `${rlCol(w.field)} ${op} $${params.length}`;
  });

export function createPgRateLimitAdapter(pool: Pool): MinimalRateLimitAdapter {
  return {
    async findMany({ where }) {
      const params: Array<string | number> = [];
      const clauses = rlWhere(where, params);
      const res = await pool.query<{ key: string; count: number; lastRequest: string | number }>(
        `SELECT key, count, "lastRequest" FROM "rateLimit"${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''}`,
        params,
      );
      return res.rows.map((r) => ({ key: r.key, count: Number(r.count), lastRequest: Number(r.lastRequest) }));
    },
    async create({ data }) {
      await pool.query(
        `INSERT INTO "rateLimit" (id, key, count, "lastRequest") VALUES ($1, $2, $3, $4)`,
        [randomUUID(), data.key, data.count, data.lastRequest],
      );
    },
    async incrementOne({ where, increment, set }) {
      const params: Array<string | number> = [];
      const sets: string[] = [];
      const touched = new Set<string>();
      for (const [k, delta] of Object.entries(increment)) {
        touched.add(k);
        params.push(delta);
        sets.push(`${rlCol(k)} = ${rlCol(k)} + $${params.length}`);
      }
      for (const [k, val] of Object.entries(set)) {
        if (touched.has(k)) throw new Error('OVERLAPPING_RATE_LIMIT_UPDATE');
        params.push(val);
        sets.push(`${rlCol(k)} = $${params.length}`);
      }
      if (!sets.length) return null;
      const clauses = rlWhere(where, params);
      const res = await pool.query(
        `UPDATE "rateLimit" SET ${sets.join(', ')}${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} RETURNING key, count, "lastRequest"`,
        params,
      );
      return res.rowCount && res.rowCount > 0 ? res.rows[0] : null;
    },
    async deleteMany({ where }) {
      const params: Array<string | number> = [];
      const clauses = rlWhere(where, params);
      await pool.query(`DELETE FROM "rateLimit"${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''}`, params);
    },
  };
}

function parseChallengeValue(raw: string): StoredChallenge | null {
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (
      !obj ||
      typeof obj !== 'object' ||
      Array.isArray(obj) ||
      obj.v !== 1 ||
      obj.purpose !== DELETION_PURPOSE ||
      typeof obj.challengeId !== 'string' ||
      !obj.challengeId ||
      typeof obj.sessionHash !== 'string' ||
      !obj.sessionHash ||
      (obj.otpHash !== null && typeof obj.otpHash !== 'string') ||
      !Number.isInteger(obj.attempts) ||
      (obj.attempts as number) < 0 ||
      !Number.isInteger(obj.maxAttempts) ||
      (obj.maxAttempts as number) < 1 ||
      (obj.state !== 'pending' && obj.state !== 'in_progress' && obj.state !== 'locked') ||
      (obj.leaseExpiresAt !== null && (typeof obj.leaseExpiresAt !== 'number' || !Number.isFinite(obj.leaseExpiresAt)))
    ) {
      return null;
    }
    return obj as unknown as StoredChallenge;
  } catch {
    return null;
  }
}

function parseRetryAfterHeader(raw: string | null, fallback = 60): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^[0-9]+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(3600, parsed) : fallback;
}

function mapUpstreamFailure(response: Response): WorkspaceCleanupFailure {
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    return cleanupFail(502, 'WORKSPACE_CLEANUP_FAILED', 'Unexpected redirect from workspace service. Your account was not deleted.', false);
  }
  if (response.status === 429) {
    return cleanupFail(429, 'WORKSPACE_CLEANUP_RATE_LIMITED', 'Too many requests while deleting your spaces. Your account was not deleted; please wait and try again.', true, parseRetryAfterHeader(response.headers.get('retry-after')));
  }
  if (response.status === 401) {
    return cleanupFail(502, 'WORKSPACE_CLEANUP_AUTH_FAILED', 'Could not authorize workspace cleanup. Your account was not deleted.', false);
  }
  if (response.status === 403) {
    return cleanupFail(502, 'WORKSPACE_CLEANUP_FORBIDDEN', 'Workspace cleanup was refused. Your account was not deleted.', false);
  }
  return cleanupFail(503, 'WORKSPACE_CLEANUP_FAILED', 'Could not finish deleting all of your spaces right now. Your account was not deleted; please request a new code and try again.', true);
}

function validateWorkspaceList(data: unknown): { ok: true; ids: string[] } | WorkspaceCleanupFailure {
  const items = data && typeof data === 'object' && !Array.isArray(data) ? (data as { items?: unknown }).items : undefined;
  if (!Array.isArray(items)) {
    return cleanupFail(502, 'WORKSPACE_CLEANUP_INVALID_RESPONSE', 'Could not verify your spaces before deletion. Your account was not deleted.', true);
  }
  const ids = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return cleanupFail(502, 'WORKSPACE_CLEANUP_INVALID_RESPONSE', 'Could not verify your spaces before deletion. Your account was not deleted.', true);
    }
    const rec = item as { id?: unknown; is_demo?: unknown };
    if (rec.is_demo !== false) {
      return cleanupFail(502, 'WORKSPACE_CLEANUP_INVALID_RESPONSE', 'Unexpected workspace record returned. Your account was not deleted.', false);
    }
    if (typeof rec.id !== 'string' || !UUID_RE.test(rec.id)) {
      return cleanupFail(502, 'WORKSPACE_CLEANUP_INVALID_RESPONSE', 'Invalid workspace identifier returned. Your account was not deleted.', false);
    }
    ids.add(rec.id);
  }
  return { ok: true, ids: Array.from(ids) };
}

async function fetchBounded(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    return await fetchFn(url, { ...init, redirect: 'manual', signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function deleteAllOwnerWorkspaces(params: {
  apiBaseUrl: string;
  bearerToken: string;
  fetchFn?: typeof fetch;
  fetchTimeoutMs?: number;
  totalTimeoutMs?: number;
  now?: () => number;
}): Promise<WorkspaceCleanupResult> {
  const fetchFn = params.fetchFn ?? fetch;
  const fetchTimeoutMs = params.fetchTimeoutMs ?? DELETION_FETCH_TIMEOUT_MS;
  const deadline = (params.now ?? Date.now)() + (params.totalTimeoutMs ?? DELETION_CLEANUP_TOTAL_TIMEOUT_MS);
  const now = params.now ?? Date.now;
  const headers = { Authorization: `Bearer ${params.bearerToken}`, Accept: 'application/json' };
  const nextTimeout = () => {
    const rem = deadline - now();
    return rem <= 0 ? null : Math.min(fetchTimeoutMs, rem);
  };
  const timeoutFailure = () =>
    cleanupFail(503, 'WORKSPACE_CLEANUP_TIMEOUT', 'Deleting your spaces timed out. Your account was not deleted; please request a new code and try again.', true);

  const listWorkspaces = async (): Promise<{ ok: true; ids: string[] } | WorkspaceCleanupFailure> => {
    const timeout = nextTimeout();
    if (timeout === null) return timeoutFailure();
    let res: Response;
    try {
      res = await fetchBounded(fetchFn, `${params.apiBaseUrl}/workspaces`, { method: 'GET', headers }, timeout);
    } catch {
      return cleanupFail(503, 'WORKSPACE_CLEANUP_FAILED', 'Could not reach the workspace service right now. Your account was not deleted; please request a new code and try again.', true);
    }
    if (res.type === 'opaqueredirect' || res.status !== 200) return mapUpstreamFailure(res);
    try {
      return validateWorkspaceList(await res.json());
    } catch {
      return cleanupFail(502, 'WORKSPACE_CLEANUP_INVALID_RESPONSE', 'Could not read your spaces before deletion. Your account was not deleted.', true);
    }
  };

  const initial = await listWorkspaces();
  if (!initial.ok) return initial;

  const deletedIds: string[] = [];
  for (const id of initial.ids) {
    const timeout = nextTimeout();
    if (timeout === null) return timeoutFailure();
    let res: Response;
    try {
      res = await fetchBounded(fetchFn, `${params.apiBaseUrl}/workspaces/${encodeURIComponent(id)}`, { method: 'DELETE', headers }, timeout);
    } catch {
      return cleanupFail(503, 'WORKSPACE_CLEANUP_FAILED', 'Could not finish deleting all of your spaces right now. Your account was not deleted; please request a new code and try again.', true);
    }
    if (res.type === 'opaqueredirect' || (res.status !== 204 && res.status !== 200 && res.status !== 404)) {
      return mapUpstreamFailure(res);
    }
    deletedIds.push(id);
  }

  const recheck = await listWorkspaces();
  if (!recheck.ok) return recheck;
  if (recheck.ids.length > 0) {
    return cleanupFail(409, 'WORKSPACE_CLEANUP_INCOMPLETE', 'Some spaces still remain on this account. Your account was not deleted; please request a new code and try again.', true);
  }
  return { ok: true, deletedIds };
}

function verifyIssuedJwtClaims(
  token: string,
  expected: { userId: string; issuer: string; audience: string; nowSeconds: number },
): boolean {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    const audOk = payload.aud === expected.audience || (Array.isArray(payload.aud) && payload.aud.includes(expected.audience));
    return (
      typeof payload.sub === 'string' &&
      payload.sub === expected.userId &&
      payload.sub !== RESERVED_DEMO_OWNER_ID &&
      payload.iss === expected.issuer &&
      audOk &&
      typeof payload.exp === 'number' &&
      Number.isFinite(payload.exp) &&
      payload.exp > expected.nowSeconds &&
      typeof payload.iat === 'number' &&
      Number.isFinite(payload.iat) &&
      payload.exp - payload.iat > 0 &&
      payload.exp - payload.iat <= MAX_JWT_LIFETIME_SECONDS
    );
  } catch {
    return false;
  }
}

async function resolveVerifiedSession(
  auth: AccountDeletionAuthLike,
  webHeaders: Headers,
  nowMs: number,
): Promise<{ ok: true; session: VerifiedSession } | { ok: false; failure: ApiFailure }> {
  let result: Awaited<ReturnType<AccountDeletionAuthLike['api']['getSession']>>;
  try {
    result = await auth.api.getSession({ headers: webHeaders, query: { disableCookieCache: true, disableRefresh: true } });
  } catch {
    return { ok: false, failure: fail(401, 'AUTH_REQUIRED', 'Sign in to delete your account.') };
  }
  const user = result?.user;
  const session = result?.session;
  if (!user || !session || typeof user.id !== 'string' || !user.id.trim() || typeof session.id !== 'string' || !session.id.trim()) {
    return { ok: false, failure: fail(401, 'AUTH_REQUIRED', 'Sign in to delete your account.') };
  }
  const userId = user.id.trim();
  const sessionId = session.id.trim();
  if (userId === RESERVED_DEMO_OWNER_ID) {
    return { ok: false, failure: fail(401, 'INVALID_AUTH_SUBJECT', 'This account identifier is reserved.') };
  }
  const expMs =
    session.expiresAt instanceof Date
      ? session.expiresAt.getTime()
      : typeof session.expiresAt === 'string' || typeof session.expiresAt === 'number'
        ? new Date(session.expiresAt).getTime()
        : NaN;
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    return { ok: false, failure: fail(401, 'AUTH_REQUIRED', 'Your session expired. Sign in again to delete your account.') };
  }
  const email = user.emailVerified === true && typeof user.email === 'string' ? validateRecipientEmail(user.email) : null;
  if (!email) {
    return { ok: false, failure: fail(403, 'EMAIL_NOT_VERIFIED', 'Verify your email address before deleting your account.') };
  }
  return { ok: true, session: { userId, sessionId, email } };
}

async function lockSessionAndUser(
  client: PoolClient,
  session: VerifiedSession,
  nowMs: number,
): Promise<{ ok: true; rawEmail: string; normalizedEmail: string } | { ok: false; failure: ApiFailure }> {
  const sRes = await client.query(
    `SELECT id FROM "session" WHERE id = $1 AND "userId" = $2 AND "expiresAt" > $3 FOR UPDATE`,
    [session.sessionId, session.userId, new Date(nowMs)],
  );
  if (sRes.rowCount !== 1) {
    return { ok: false, failure: fail(401, 'AUTH_REQUIRED', 'Your session is no longer active. Sign in again.') };
  }
  const uRes = await client.query<{ id: string; email: string; emailVerified: boolean }>(
    `SELECT id, email, "emailVerified" FROM "user" WHERE id = $1 FOR UPDATE`,
    [session.userId],
  );
  const row = uRes.rows[0];
  if (!row) return { ok: false, failure: fail(401, 'AUTH_REQUIRED', 'Your account is no longer active.') };
  if (row.emailVerified !== true) {
    return { ok: false, failure: fail(403, 'EMAIL_NOT_VERIFIED', 'Verify your email address before deleting your account.') };
  }
  const dbEmail = validateRecipientEmail(row.email);
  if (!dbEmail || !constantTimeEqualUtf8(dbEmail, session.email)) {
    return { ok: false, failure: fail(403, 'EMAIL_MISMATCH', 'The email address does not match the signed-in account.') };
  }
  return { ok: true, rawEmail: row.email, normalizedEmail: dbEmail };
}

async function withTx<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<{ commit: boolean; value: T }>,
  onError: T,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query(out.commit ? 'COMMIT' : 'ROLLBACK');
    return out.value;
  } catch {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors on dropped connections.
    }
    return onError;
  } finally {
    client.release();
  }
}

async function deleteChallengeBestEffort(
  pool: Pool,
  rowId: string,
  identifier: string,
  challengeId: string,
): Promise<void> {
  try {
    await pool.query(
      `DELETE FROM "verification" WHERE id = $1 AND identifier = $2 AND value::jsonb->>'challengeId' = $3`,
      [rowId, identifier, challengeId],
    );
  } catch {
    // Lease expiry prevents permanent lockout if cleanup fails.
  }
}

const rlKey = (secret: string, scope: string, value: string) =>
  `acct-del:${scope}:${hmacHex(secret, `aura-acct-del-rl-v1:${scope}:${value}`)}`;

function clientIpFromHeaders(headers: IncomingMessage['headers']): string {
  for (const h of ['x-vercel-forwarded-for', 'x-real-ip', 'x-forwarded-for']) {
    const first = headerValue(headers, h)?.split(',')[0]?.trim();
    if (first && first.length <= 128) return first;
  }
  return 'unknown';
}

export async function handleAccountDeletionRequest(params: {
  req: IncomingMessage & { body?: unknown };
  res: ServerResponse;
  pathname: string;
  resolvedOrigin: string;
  webHeaders: Headers;
  auth: AccountDeletionAuthLike;
  config: SelfHostedAuthConfig;
  pool: Pool;
  deps?: AccountDeletionDeps;
}): Promise<void> {
  const { req, res, pathname, resolvedOrigin, webHeaders, auth, config, pool, deps } = params;
  const now = deps?.now ?? Date.now;
  const env = deps?.env ?? process.env;

  if ((req.method ?? 'GET').toUpperCase() !== 'POST') {
    sendError(res, fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.', false, { allowPost: true }));
    return;
  }
  if (!validateSameOrigin(req.headers, resolvedOrigin, config.trustedOrigins)) {
    sendError(res, fail(403, 'INVALID_ORIGIN', 'Request origin is not allowed for account deletion.'));
    return;
  }
  if (headerValue(req.headers, 'content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    sendError(res, fail(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json.'));
    return;
  }
  const isRequest = pathname === ACCOUNT_DELETION_REQUEST_PATH;
  const isConfirm = pathname === ACCOUNT_DELETION_CONFIRM_PATH;
  if (!isRequest && !isConfirm) {
    sendError(res, fail(404, 'ENDPOINT_NOT_FOUND', 'Endpoint not found.'));
    return;
  }

  const bodyRes = await readStrictJsonBody(req);
  if (!bodyRes.ok) return sendError(res, bodyRes.failure);
  const parsed = parseDeletionPayload(bodyRes.value, isConfirm);
  if (!parsed.ok) return sendError(res, parsed.failure);

  const nowMs = now();
  const sessionRes = await resolveVerifiedSession(auth, webHeaders, nowMs);
  if (!sessionRes.ok) return sendError(res, sessionRes.failure);
  const session = sessionRes.session;

  if (!constantTimeEqualUtf8(parsed.email, session.email)) {
    sendError(res, fail(403, 'EMAIL_MISMATCH', 'The email address does not match the signed-in account.'));
    return;
  }
  const apiBaseUrl = parseAccountDeletionApiBaseUrl(env.VITE_API_BASE_URL, { isHttps: config.isHttps });
  if (!apiBaseUrl) {
    sendError(res, fail(503, 'WORKSPACE_CLEANUP_NOT_CONFIGURED', 'Account deletion is temporarily unavailable on this server.'));
    return;
  }

  const rl = deps?.rateLimitAdapter ?? createPgRateLimitAdapter(pool);
  const ip = clientIpFromHeaders(req.headers);
  const ident = getDeletionVerificationIdentifier(config.secret, session.userId);
  const sessionHash = hashDeletionSessionBinding(config.secret, session.sessionId);

  const checkLimit = async (key: string, windowS: number, max: number, msg: string) => {
    const decision = await consumeSlidingBucket(rl, key, windowS, max, nowMs);
    return decision.allowed ? null : fail(429, 'AUTH_RATE_LIMITED', msg, true, { retryAfterSeconds: decision.retryAfterSeconds ?? 60 });
  };

  if (isRequest) {
    const ownedSender = deps?.mailSender !== undefined ? null : config.mail.enabled ? createAccountDeletionMailSender(config.mail) : null;
    const mailSender = deps?.mailSender !== undefined ? deps.mailSender : ownedSender;
    try {
      if (!config.mail.enabled || !mailSender) {
        return sendError(res, fail(503, 'EMAIL_SENDER_NOT_CONFIGURED', 'Email verification delivery is not configured on this server.'));
      }
      const rateErr =
        (await checkLimit(rlKey(config.secret, 'req-ip', ip), 60, 10, 'Too many requests. Please try again later.')) ??
        (await checkLimit(rlKey(config.secret, 'req-usr', session.userId), 60, 3, 'Too many deletion code requests. Please wait before trying again.'));
      if (rateErr) return sendError(res, rateErr);

      const preflight = await withTx<{ ok: true; dbEmail: string } | { ok: false; failure: ApiFailure }>(
        pool,
        async (client) => {
          const check = await lockSessionAndUser(client, session, nowMs);
          if (!check.ok) return { commit: false, value: check };
          const cur = await client.query<{ value: string }>(`SELECT value FROM "verification" WHERE identifier = $1 FOR UPDATE`, [ident]);
          const ex = cur.rows[0] ? parseChallengeValue(cur.rows[0].value) : null;
          if (ex && ex.state === 'in_progress' && ex.leaseExpiresAt !== null && ex.leaseExpiresAt > nowMs) {
            return { commit: false, value: { ok: false, failure: fail(409, 'DELETION_IN_PROGRESS', 'Account deletion is already in progress. Please wait.', true) } };
          }
          return { commit: true, value: { ok: true, dbEmail: check.normalizedEmail } };
        },
        { ok: false, failure: fail(500, 'AUTH_INTERNAL_ERROR', 'Could not start account deletion right now. Please try again.', true) },
      );
      if (!preflight.ok) return sendError(res, preflight.failure);

      const daily = await checkDailySendBudget(rl, config.mail.dailyLimit, nowMs);
      if (!daily.allowed) {
        return sendError(res, fail(429, 'EMAIL_DAILY_LIMIT_REACHED', 'Daily email sending limit reached. Please try again tomorrow.', true, { retryAfterSeconds: daily.retryAfterSeconds ?? 3600 }));
      }
      const recipient = await enforceRecipientEmailLimits(rl, config.secret, preflight.dbEmail, nowMs);
      if (!recipient.allowed) {
        return sendError(res, fail(429, 'EMAIL_RATE_LIMITED', 'Please wait before requesting another code for this email address.', true, { retryAfterSeconds: recipient.retryAfterSeconds ?? 60 }));
      }

      const rowId = randomUUID();
      const challengeId = randomUUID();
      const code = generateDeletionOtp();
      const payload: StoredChallenge = {
        v: 1,
        purpose: DELETION_PURPOSE,
        challengeId,
        sessionHash,
        otpHash: hashDeletionOtp(config.secret, { userId: session.userId, sessionId: session.sessionId, challengeId, code }),
        attempts: 0,
        maxAttempts: MAX_DELETION_OTP_ATTEMPTS,
        state: 'pending',
        leaseExpiresAt: null,
      };
      const stored = await withTx<ApiFailure | null>(
        pool,
        async (client) => {
          const check = await lockSessionAndUser(client, session, nowMs);
          if (!check.ok) return { commit: false, value: check.failure };
          const cur = await client.query<{ value: string }>(`SELECT value FROM "verification" WHERE identifier = $1 FOR UPDATE`, [ident]);
          const ex = cur.rows[0] ? parseChallengeValue(cur.rows[0].value) : null;
          if (ex && ex.state === 'in_progress' && ex.leaseExpiresAt !== null && ex.leaseExpiresAt > nowMs) {
            return { commit: false, value: fail(409, 'DELETION_IN_PROGRESS', 'Account deletion is already in progress. Please wait.', true) };
          }
          await client.query(`DELETE FROM "verification" WHERE identifier = $1`, [ident]);
          const createdAt = new Date(nowMs);
          await client.query(
            `INSERT INTO "verification" (id, identifier, value, "expiresAt", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, $5)`,
            [rowId, ident, JSON.stringify(payload), new Date(nowMs + ACCOUNT_DELETION_OTP_EXPIRES_IN_SECONDS * 1000), createdAt],
          );
          return { commit: true, value: null };
        },
        fail(500, 'AUTH_INTERNAL_ERROR', 'Could not issue a deletion confirmation code. Please try again.', true),
      );
      if (stored) return sendError(res, stored);

      const budget = await consumeDailySendBudget(rl, config.mail.dailyLimit, nowMs);
      if (!budget.allowed) {
        await deleteChallengeBestEffort(pool, rowId, ident, challengeId);
        return sendError(res, fail(429, 'EMAIL_DAILY_LIMIT_REACHED', 'Daily email sending limit reached. Please try again tomorrow.', true, { retryAfterSeconds: budget.retryAfterSeconds ?? 3600 }));
      }
      try {
        await mailSender.sendDeletionOtp({ to: preflight.dbEmail, otp: code, expiresInSeconds: ACCOUNT_DELETION_OTP_EXPIRES_IN_SECONDS });
      } catch {
        await deleteChallengeBestEffort(pool, rowId, ident, challengeId);
        return sendError(res, fail(503, 'EMAIL_SEND_FAILED', 'Unable to send the confirmation email right now. Please try again later.', true));
      }
      sendJson(res, 200, { ok: true });
      return;
    } finally {
      ownedSender?.close();
    }
  }

  // Confirmation flow
  const rateErr =
    (await checkLimit(rlKey(config.secret, 'cfm-ip', ip), 60, 20, 'Too many attempts. Please wait before trying again.')) ??
    (await checkLimit(rlKey(config.secret, 'cfm-usr', session.userId), 900, 10, 'Too many deletion confirmation attempts. Please try again later.'));
  if (rateErr) return sendError(res, rateErr);

  const lease = await withTx<{ ok: true; rowId: string; challengeId: string; dbEmail: string } | { ok: false; failure: ApiFailure }>(
    pool,
    async (client) => {
      const check = await lockSessionAndUser(client, session, nowMs);
      if (!check.ok) return { commit: false, value: check };
      const resRow = await client.query<{ id: string; value: string; expiresAt: Date | string }>(
        `SELECT id, value, "expiresAt" FROM "verification" WHERE identifier = $1 FOR UPDATE`,
        [ident],
      );
      const row = resRow.rows[0];
      if (!row) return { commit: false, value: { ok: false, failure: fail(400, 'INVALID_DELETION_CODE', 'Confirmation code is invalid or has not been requested.') } };
      const ch = parseChallengeValue(row.value);
      if (!ch) {
        await client.query(`DELETE FROM "verification" WHERE id = $1`, [row.id]);
        return { commit: true, value: { ok: false, failure: fail(400, 'INVALID_DELETION_CODE', 'Confirmation code is invalid. Please request a new code.') } };
      }
      const expMs = row.expiresAt instanceof Date ? row.expiresAt.getTime() : new Date(row.expiresAt).getTime();
      if (ch.state === 'in_progress') {
        if (ch.leaseExpiresAt !== null && ch.leaseExpiresAt > nowMs) {
          return { commit: false, value: { ok: false, failure: fail(409, 'DELETION_IN_PROGRESS', 'Account deletion is already in progress. Please wait.', true) } };
        }
        await client.query(`DELETE FROM "verification" WHERE id = $1`, [row.id]);
        return { commit: true, value: { ok: false, failure: fail(400, 'DELETION_CODE_EXPIRED', 'This confirmation code is no longer valid. Please request a new code.') } };
      }
      if (!Number.isFinite(expMs) || expMs <= nowMs) {
        await client.query(`DELETE FROM "verification" WHERE id = $1`, [row.id]);
        return { commit: true, value: { ok: false, failure: fail(400, 'DELETION_CODE_EXPIRED', 'This confirmation code has expired. Please request a new code.') } };
      }
      const remaining = Math.max(1, Math.ceil((expMs - nowMs) / 1000));
      if (ch.state === 'locked' || ch.attempts >= ch.maxAttempts) {
        return { commit: false, value: { ok: false, failure: fail(429, 'TOO_MANY_ATTEMPTS', 'Too many incorrect confirmation codes. Wait briefly and request a new code.', true, { retryAfterSeconds: remaining }) } };
      }
      if (ch.state !== 'pending' || !ch.otpHash) {
        await client.query(`DELETE FROM "verification" WHERE id = $1`, [row.id]);
        return { commit: true, value: { ok: false, failure: fail(400, 'INVALID_DELETION_CODE', 'Confirmation code is invalid. Please request a new code.') } };
      }
      const matches =
        constantTimeEqualHex(ch.sessionHash, sessionHash) &&
        constantTimeEqualHex(ch.otpHash, hashDeletionOtp(config.secret, { userId: session.userId, sessionId: session.sessionId, challengeId: ch.challengeId, code: parsed.code }));
      if (!matches) {
        const nextAttempts = ch.attempts + 1;
        const locked = nextAttempts >= ch.maxAttempts;
        const updated: StoredChallenge = { ...ch, otpHash: locked ? null : ch.otpHash, attempts: nextAttempts, state: locked ? 'locked' : 'pending' };
        await client.query(`UPDATE "verification" SET value = $2, "updatedAt" = $3 WHERE id = $1`, [row.id, JSON.stringify(updated), new Date(nowMs)]);
        return {
          commit: true,
          value: {
            ok: false,
            failure: locked
              ? fail(429, 'TOO_MANY_ATTEMPTS', 'Too many incorrect confirmation codes. Wait briefly and request a new code.', true, { retryAfterSeconds: remaining })
              : fail(400, 'INVALID_DELETION_CODE', 'The confirmation code is incorrect.'),
          },
        };
      }
      const leased: StoredChallenge = { ...ch, otpHash: null, attempts: ch.attempts + 1, state: 'in_progress', leaseExpiresAt: nowMs + DELETION_IN_PROGRESS_LEASE_MS };
      await client.query(`UPDATE "verification" SET value = $2, "updatedAt" = $3 WHERE id = $1`, [row.id, JSON.stringify(leased), new Date(nowMs)]);
      return { commit: true, value: { ok: true, rowId: row.id, challengeId: ch.challengeId, dbEmail: check.normalizedEmail } };
    },
    { ok: false, failure: fail(500, 'AUTH_INTERNAL_ERROR', 'Could not verify the confirmation code right now. Please try again.', true) },
  );
  if (!lease.ok) return sendError(res, lease.failure);

  let bearerToken: string;
  try {
    const tokenRes = await auth.api.getToken({ headers: webHeaders });
    const raw = tokenRes?.token;
    if (typeof raw !== 'string' || !verifyIssuedJwtClaims(raw, { userId: session.userId, issuer: config.jwtIssuer, audience: config.jwtAudience, nowSeconds: Math.floor(now() / 1000) })) {
      throw new Error('INVALID_ISSUED_JWT');
    }
    bearerToken = raw;
  } catch {
    await deleteChallengeBestEffort(pool, lease.rowId, ident, lease.challengeId);
    return sendError(res, fail(503, 'WORKSPACE_CLEANUP_FAILED', 'Could not prepare workspace cleanup right now. Your account was not deleted; please request a new code and try again.', true));
  }

  const cleanup = await deleteAllOwnerWorkspaces({
    apiBaseUrl,
    bearerToken,
    fetchFn: deps?.fetchFn,
    fetchTimeoutMs: deps?.fetchTimeoutMs,
    totalTimeoutMs: deps?.totalTimeoutMs,
    now,
  });
  if (!cleanup.ok) {
    await deleteChallengeBestEffort(pool, lease.rowId, ident, lease.challengeId);
    return sendError(res, cleanup);
  }

  const finalized = await withTx<ApiFailure | null>(
    pool,
    async (client) => {
      const check = await lockSessionAndUser(client, session, now());
      if (!check.ok) return { commit: false, value: check.failure };
      const cRes = await client.query<{ value: string }>(`SELECT value FROM "verification" WHERE id = $1 AND identifier = $2 FOR UPDATE`, [lease.rowId, ident]);
      const active = cRes.rows[0] ? parseChallengeValue(cRes.rows[0].value) : null;
      if (!active || active.state !== 'in_progress' || active.challengeId !== lease.challengeId || !constantTimeEqualHex(active.sessionHash, sessionHash)) {
        return { commit: false, value: fail(409, 'DELETION_STATE_CONFLICT', 'Account deletion state changed. Please request a new code and try again.', true) };
      }
      await client.query(`DELETE FROM "session" WHERE "userId" = $1`, [session.userId]);
      await client.query(`DELETE FROM "account" WHERE "userId" = $1`, [session.userId]);
      const ids = getRelevantVerificationIdentifiers(config.secret, session.userId, [lease.dbEmail, check.rawEmail, check.normalizedEmail]);
      await client.query(`DELETE FROM "verification" WHERE identifier = ANY($1::text[])`, [ids]);
      const del = await client.query(`DELETE FROM "user" WHERE id = $1`, [session.userId]);
      if (del.rowCount !== 1) {
        return { commit: false, value: fail(409, 'ACCOUNT_CHANGED', 'Account state changed before completion. Please try again.', true) };
      }
      return { commit: true, value: null };
    },
    fail(503, 'ACCOUNT_DELETION_FAILED', 'Your spaces were cleaned up, but finalizing account deletion failed. Please request a new code and try again.', true),
  );
  if (finalized) {
    await deleteChallengeBestEffort(pool, lease.rowId, ident, lease.challengeId);
    return sendError(res, finalized);
  }

  sendJson(res, 200, { ok: true }, { setCookies: buildExpiredSessionCookies(headerValue(req.headers, 'cookie'), { isHttps: config.isHttps }) });
}
