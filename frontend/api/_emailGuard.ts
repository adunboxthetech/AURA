/**
 * Abuse and quota guards for self-hosted auth email delivery.
 *
 * Uses Better Auth's existing `rateLimit` table via `ctx.context.adapter` so
 * limits persist across Vercel serverless instances without adding extra schema
 * tables or storing raw recipient email addresses.
 *
 * Guard ordering prevents account enumeration:
 * - Unsupported OTP types are rejected before user lookup.
 * - Global daily send-budget exhaustion returns 429 identically for all emails
 *   before user lookup.
 * - Per-recipient cooldown (60s) and hourly cap (5/hr) run against HMAC-SHA256
 *   keyed email digests before user lookup.
 * - Real outgoing emails atomically consume from the global daily budget inside
 *   `sendVerificationOTP`, so nonexistent emails cannot burn the free-tier cap.
 */

import { createHmac } from 'node:crypto';

export const EMAIL_COOLDOWN_WINDOW_SECONDS = 60;
export const EMAIL_COOLDOWN_MAX = 1;
export const EMAIL_HOURLY_WINDOW_SECONDS = 3600;
export const EMAIL_HOURLY_MAX = 5;
export const EMAIL_DAILY_WINDOW_SECONDS = 86_400;
// Keep Better Auth's rateLimit pruner from deleting active hourly/daily email buckets (1h clock-skew buffer).
export const EMAIL_RATE_LIMIT_RETENTION_SECONDS =
  EMAIL_DAILY_WINDOW_SECONDS + EMAIL_HOURLY_WINDOW_SECONDS;
const MAX_CAS_RETRIES = 5;

export interface RateLimitRow {
  key: string;
  count: number;
  lastRequest: number;
}

export interface MinimalRateLimitAdapter {
  findMany: (args: {
    model: 'rateLimit';
    where: Array<{ field: string; operator?: 'eq' | 'lte' | 'gt' | 'lt'; value: string | number }>;
  }) => Promise<Array<{ key: string; count: number; lastRequest: number | bigint }>>;
  create: (args: {
    model: 'rateLimit';
    data: { key: string; count: number; lastRequest: number };
  }) => Promise<unknown>;
  incrementOne: (args: {
    model: 'rateLimit';
    where: Array<{ field: string; operator?: 'eq' | 'lte' | 'gt' | 'lt'; value: string | number }>;
    increment: Record<string, number>;
    set: Record<string, number>;
  }) => Promise<unknown>;
  deleteMany: (args: {
    model: 'rateLimit';
    where: Array<{ field: string; operator?: 'eq' | 'lte' | 'gt' | 'lt'; value: string | number }>;
  }) => Promise<unknown>;
}

export interface GuardDecision {
  allowed: boolean;
  retryAfterSeconds: number | null;
}

export function hashRecipientKey(secret: string, scope: 'cd' | 'hr', email: string): string {
  const normalized = email.trim().toLowerCase();
  const digest = createHmac('sha256', secret)
    .update(`aura-mail-rl-v1:${scope}:${normalized}`)
    .digest('base64url');
  return `mail:${scope}:${digest}`;
}

export function getUtcDayBucketKey(nowMs = Date.now()): string {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  return `mail:day:${day}`;
}

export function secondsUntilUtcMidnight(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  const nextMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(1, Math.ceil((nextMidnight - nowMs) / 1000));
}

function getRetryAfterSeconds(lastRequestMs: number, windowSeconds: number, nowMs: number): number {
  const remainingMs = lastRequestMs + windowSeconds * 1000 - nowMs;
  return Math.max(1, Math.ceil(remainingMs / 1000));
}

async function readBucket(
  adapter: MinimalRateLimitAdapter,
  key: string,
): Promise<RateLimitRow | null> {
  const rows = await adapter.findMany({
    model: 'rateLimit',
    where: [{ field: 'key', value: key }],
  });
  const first = rows[0];
  if (!first) return null;
  return {
    key: first.key,
    count: Number(first.count),
    lastRequest: Number(first.lastRequest),
  };
}

export async function consumeSlidingBucket(
  adapter: MinimalRateLimitAdapter,
  key: string,
  windowSeconds: number,
  max: number,
  nowMs = Date.now(),
  retry = 0,
): Promise<GuardDecision> {
  if (retry >= MAX_CAS_RETRIES) {
    return { allowed: false, retryAfterSeconds: Math.min(windowSeconds, 10) };
  }
  const windowMs = windowSeconds * 1000;
  const existing = await readBucket(adapter, key);

  if (!existing) {
    try {
      await adapter.create({
        model: 'rateLimit',
        data: { key, count: 1, lastRequest: nowMs },
      });
      return { allowed: true, retryAfterSeconds: null };
    } catch {
      const raced = await readBucket(adapter, key);
      if (!raced) {
        return { allowed: false, retryAfterSeconds: 5 };
      }
      return consumeSlidingBucket(adapter, key, windowSeconds, max, nowMs, retry + 1);
    }
  }

  if (nowMs - existing.lastRequest >= windowMs) {
    const reset = await adapter.incrementOne({
      model: 'rateLimit',
      where: [
        { field: 'key', value: key },
        { field: 'lastRequest', operator: 'lte', value: existing.lastRequest },
      ],
      increment: {},
      set: { count: 1, lastRequest: nowMs },
    });
    if (reset) {
      return { allowed: true, retryAfterSeconds: null };
    }
    return consumeSlidingBucket(adapter, key, windowSeconds, max, nowMs, retry + 1);
  }

  const windowStart = nowMs - windowMs;
  const incremented = await adapter.incrementOne({
    model: 'rateLimit',
    where: [
      { field: 'key', value: key },
      { field: 'lastRequest', operator: 'gt', value: windowStart },
      { field: 'count', operator: 'lt', value: max },
    ],
    increment: { count: 1 },
    set: { lastRequest: nowMs },
  });
  if (incremented) {
    return { allowed: true, retryAfterSeconds: null };
  }

  const fresh = await readBucket(adapter, key);
  if (!fresh || nowMs - fresh.lastRequest >= windowMs) {
    return consumeSlidingBucket(adapter, key, windowSeconds, max, nowMs, retry + 1);
  }
  return {
    allowed: false,
    retryAfterSeconds: getRetryAfterSeconds(fresh.lastRequest, windowSeconds, nowMs),
  };
}

/**
 * Read-only check so exhausted daily budgets block identically before user
 * lookup without revealing account existence.
 */
export async function checkDailySendBudget(
  adapter: MinimalRateLimitAdapter,
  maxPerDay: number,
  nowMs = Date.now(),
): Promise<GuardDecision> {
  const key = getUtcDayBucketKey(nowMs);
  const existing = await readBucket(adapter, key);
  if (!existing) return { allowed: true, retryAfterSeconds: null };
  if (nowMs - existing.lastRequest >= EMAIL_DAILY_WINDOW_SECONDS * 1000) {
    return { allowed: true, retryAfterSeconds: null };
  }
  if (existing.count >= maxPerDay) {
    return { allowed: false, retryAfterSeconds: secondsUntilUtcMidnight(nowMs) };
  }
  return { allowed: true, retryAfterSeconds: null };
}

/**
 * Atomically consumes one slot from the UTC-day global outgoing email budget.
 */
export async function consumeDailySendBudget(
  adapter: MinimalRateLimitAdapter,
  maxPerDay: number,
  nowMs = Date.now(),
): Promise<GuardDecision> {
  const key = getUtcDayBucketKey(nowMs);
  const decision = await consumeSlidingBucket(
    adapter,
    key,
    EMAIL_DAILY_WINDOW_SECONDS,
    maxPerDay,
    nowMs,
  );
  if (!decision.allowed) {
    return { allowed: false, retryAfterSeconds: secondsUntilUtcMidnight(nowMs) };
  }
  return decision;
}

export async function enforceRecipientEmailLimits(
  adapter: MinimalRateLimitAdapter,
  secret: string,
  email: string,
  nowMs = Date.now(),
): Promise<GuardDecision> {
  const cooldownKey = hashRecipientKey(secret, 'cd', email);
  const cooldown = await consumeSlidingBucket(
    adapter,
    cooldownKey,
    EMAIL_COOLDOWN_WINDOW_SECONDS,
    EMAIL_COOLDOWN_MAX,
    nowMs,
  );
  if (!cooldown.allowed) return cooldown;

  const hourlyKey = hashRecipientKey(secret, 'hr', email);
  const hourly = await consumeSlidingBucket(
    adapter,
    hourlyKey,
    EMAIL_HOURLY_WINDOW_SECONDS,
    EMAIL_HOURLY_MAX,
    nowMs,
  );
  return hourly;
}
