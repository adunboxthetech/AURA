/**
 * Pure configuration loader and validator for self-hosted Better Auth.
 *
 * Security invariants:
 * - Fail closed on missing, placeholder, or weak values.
 * - Never log or include secret values, database URLs, or raw env names in errors.
 * - Never allow wildcard trusted origins or non-HTTPS origins outside localhost.
 */

import { parseAuthMailConfig, type AuthMailConfig } from './_authEmail.js';

export interface SelfHostedAuthConfig {
  secret: string;
  baseURL: string; // Origin only (e.g. https://preview.vercel.app)
  basePath: '/api/auth';
  databaseUrl: string;
  databaseIsLocal: boolean;
  googleClientId: string;
  googleClientSecret: string;
  trustedOrigins: string[];
  jwtIssuer: string;
  jwtAudience: string;
  jwtExpirationTime: string;
  isHttps: boolean;
  emailPasswordEnabled: boolean;
  smtpConfigured: boolean;
  mail: AuthMailConfig;
}

export type AuthConfigLoadResult =
  | { ok: true; config: SelfHostedAuthConfig }
  | { ok: false; code: 'AUTH_NOT_CONFIGURED'; message: string };

const PLACEHOLDER_MARKERS = [
  'replace-me',
  'your-',
  'example.com',
  'placeholder',
  'changeme',
  'change-me',
];

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isMissingOrPlaceholder(raw: string | undefined): boolean {
  if (!raw) return true;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  return PLACEHOLDER_MARKERS.some((marker) => lower.includes(marker));
}

function parseStrictOrigin(raw: string, allowHttpLocalhost: boolean): URL | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('*') || trimmed.includes('\\')) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }
  const isLocal = LOCAL_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol === 'https:') {
    return parsed;
  }
  if (allowHttpLocalhost && isLocal && parsed.protocol === 'http:') {
    return parsed;
  }
  return null;
}

function parsePostgresUrl(
  raw: string | undefined,
): { url: string; isLocal: boolean } | null {
  if (isMissingOrPlaceholder(raw)) return null;
  const trimmed = raw!.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    return null;
  }
  if (!parsed.hostname) return null;
  const isLocal = LOCAL_HOSTS.has(parsed.hostname.toLowerCase());
  return { url: trimmed, isLocal };
}

function fail(): AuthConfigLoadResult {
  return {
    ok: false,
    code: 'AUTH_NOT_CONFIGURED',
    message: 'Self-hosted authentication is not configured in this environment.',
  };
}

export function loadSelfHostedAuthConfig(
  env: Record<string, string | undefined> = process.env,
): AuthConfigLoadResult {
  const secret = env.BETTER_AUTH_SECRET?.trim();
  if (!secret || isMissingOrPlaceholder(secret) || secret.length < 32) {
    return fail();
  }

  const rawBaseUrl = env.BETTER_AUTH_URL?.trim();
  if (isMissingOrPlaceholder(rawBaseUrl)) return fail();
  const baseUrlParsed = parseStrictOrigin(rawBaseUrl!, true);
  if (!baseUrlParsed) return fail();
  const baseOrigin = baseUrlParsed.origin;
  const isHttps = baseUrlParsed.protocol === 'https:';

  const db = parsePostgresUrl(env.AUTH_DATABASE_URL);
  if (!db) return fail();

  const googleClientId = env.GOOGLE_CLIENT_ID?.trim();
  const googleClientSecret = env.GOOGLE_CLIENT_SECRET?.trim();
  if (
    isMissingOrPlaceholder(googleClientId) ||
    isMissingOrPlaceholder(googleClientSecret)
  ) {
    return fail();
  }

  const trustedSet = new Set<string>([baseOrigin]);
  const extraTrusted = env.AUTH_TRUSTED_ORIGINS?.trim();
  if (extraTrusted) {
    for (const candidate of extraTrusted.split(',')) {
      const cleaned = candidate.trim();
      if (!cleaned) continue;
      if (isMissingOrPlaceholder(cleaned)) return fail();
      const parsed = parseStrictOrigin(cleaned, true);
      if (!parsed) return fail();
      trustedSet.add(parsed.origin);
    }
  }

  const rawIssuer = env.AUTH_JWT_ISSUER?.trim();
  let jwtIssuer = baseOrigin;
  if (rawIssuer) {
    if (isMissingOrPlaceholder(rawIssuer)) return fail();
    const parsedIssuer = parseStrictOrigin(rawIssuer, true);
    if (!parsedIssuer) return fail();
    jwtIssuer = parsedIssuer.origin;
  }

  const rawAudience = env.AUTH_JWT_AUDIENCE?.trim();
  let jwtAudience = baseOrigin;
  if (rawAudience) {
    if (isMissingOrPlaceholder(rawAudience) || rawAudience.includes('*')) return fail();
    jwtAudience = rawAudience;
  }

  const emailPasswordEnabled = env.AUTH_ENABLE_EMAIL_PASSWORD === 'true';
  const mail = parseAuthMailConfig(env, { isHttps });

  return {
    ok: true,
    config: {
      secret,
      baseURL: baseOrigin,
      basePath: '/api/auth',
      databaseUrl: db.url,
      databaseIsLocal: db.isLocal,
      googleClientId: googleClientId!,
      googleClientSecret: googleClientSecret!,
      trustedOrigins: Array.from(trustedSet),
      jwtIssuer,
      jwtAudience,
      jwtExpirationTime: '15m',
      isHttps,
      emailPasswordEnabled,
      smtpConfigured: mail.enabled,
      mail,
    },
  };
}

export function createPoolConfig(config: SelfHostedAuthConfig) {
  return {
    connectionString: config.databaseUrl,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    ssl: config.databaseIsLocal ? false : { rejectUnauthorized: true },
  };
}
