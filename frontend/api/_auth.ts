/**
 * Self-hosted Better Auth instance for Vercel Node serverless functions.
 *
 * Design notes:
 * - Lazy initialization: never throws at import time and fails closed with 503
 *   when required server-only env vars are absent or placeholders.
 * - Reuses a single bounded pg.Pool across warm serverless invocations.
 * - Forces Google account selection via `prompt: "select_account"`.
 * - Enforces explicit account linking (no silent implicit email linking).
 * - Exposes EdDSA/Ed25519 JWKS at `/api/auth/jwks` and sets `set-auth-jwt`
 *   on `/api/auth/get-session` with stable issuer and audience.
 * - Fails closed for email OTP verification and password-reset delivery when no
 *   explicit owned-domain SMTP transport (or opt-in Brevo-verified Gmail
 *   sender) is configured.
 * - Uses HMAC-SHA256 keyed OTP storage, database-backed rate limits, per-recipient
 *   cooldown/hourly limits, and a global UTC-day outgoing email cap.
 */

import { createHash, createHmac } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { emailOTP, jwt } from 'better-auth/plugins';
import { Pool } from 'pg';
import {
  createPoolConfig,
  loadSelfHostedAuthConfig,
  type SelfHostedAuthConfig,
} from './_authConfig.js';
import {
  createSmtpMailSender,
  validateRecipientEmail,
  type AuthMailSender,
  type OtpEmailPurpose,
} from './_authEmail.js';
import {
  EMAIL_RATE_LIMIT_RETENTION_SECONDS,
  checkDailySendBudget,
  consumeDailySendBudget,
  enforceRecipientEmailLimits,
  type MinimalRateLimitAdapter,
} from './_emailGuard.js';

export const RESERVED_DEMO_OWNER_ID = '__demo__';
export const OTP_EXPIRES_IN_SECONDS = 300;
const DISPLAY_NAME_MAX_LENGTH = 100;
const UNSAFE_NAME_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200D\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const EMAIL_HANDLE_CHARS_RE = /[._+\-\d]/;
const LEGACY_PLACEHOLDER_NAMES = new Set(['aura user', 'aura-user', 'default user']);
const ALLOWED_OTP_SEND_TYPES = new Set<OtpEmailPurpose>([
  'email-verification',
  'forget-password',
]);
const EMAIL_SEND_HOOK_PATHS = new Set([
  '/email-otp/send-verification-otp',
  '/email-otp/request-password-reset',
  '/forget-password/email-otp',
  '/send-verification-email',
]);

function normalizeDisplayNameText(raw: string): string {
  return raw.replace(UNSAFE_NAME_CHARS_RE, '').replace(/\s+/g, ' ').trim();
}

export function isLegacyDefaultName(
  rawName: unknown,
  email?: string | null,
): boolean {
  if (typeof rawName !== 'string') return true;
  const cleaned = normalizeDisplayNameText(rawName);
  if (!cleaned) return true;
  const lower = cleaned.toLowerCase();
  if (LEGACY_PLACEHOLDER_NAMES.has(lower)) return true;
  if (cleaned.includes('@')) return true;
  if (typeof email === 'string' && email.trim()) {
    const lowerEmail = email.trim().toLowerCase();
    if (lower === lowerEmail) return true;
    const atIndex = lowerEmail.indexOf('@');
    const localPart = atIndex > 0 ? lowerEmail.slice(0, atIndex).trim() : '';
    if (
      localPart &&
      lower === localPart &&
      (cleaned === localPart || EMAIL_HANDLE_CHARS_RE.test(localPart))
    ) {
      return true;
    }
  }
  return false;
}

function validateManualDisplayName(
  raw: unknown,
): { ok: true; value: string } | { ok: false; message: string } {
  if (typeof raw !== 'string') {
    return { ok: false, message: 'Enter your name to continue.' };
  }
  const cleaned = normalizeDisplayNameText(raw);
  if (!cleaned) {
    return { ok: false, message: 'Enter your name to continue.' };
  }
  if (Array.from(cleaned).length > DISPLAY_NAME_MAX_LENGTH) {
    return {
      ok: false,
      message: `Use ${DISPLAY_NAME_MAX_LENGTH} characters or fewer for your name.`,
    };
  }
  if (cleaned.includes('@')) {
    return {
      ok: false,
      message: 'Enter your display name, not an email address.',
    };
  }
  return { ok: true, value: cleaned };
}

function extractGoogleProfileName(
  user: Record<string, unknown>,
  profile?: Record<string, unknown>,
): string | null {
  const candidates: unknown[] = [user.name, profile?.name];
  const given = typeof profile?.given_name === 'string' ? profile.given_name.trim() : '';
  const family = typeof profile?.family_name === 'string' ? profile.family_name.trim() : '';
  if (given || family) {
    candidates.push(`${given} ${family}`.trim());
  }
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const cleaned = normalizeDisplayNameText(candidate);
    if (!cleaned) continue;
    const codePoints = Array.from(cleaned);
    return codePoints.length > DISPLAY_NAME_MAX_LENGTH
      ? codePoints.slice(0, DISPLAY_NAME_MAX_LENGTH).join('').trim()
      : cleaned;
  }
  return null;
}

/**
 * Returns the Google display name to backfill ONLY when the existing stored
 * name is blank, an email address, the email local-part, or a known legacy
 * placeholder AND the Google profile supplies a non-placeholder name.
 * Never overwrites deliberate names and never returns an email/prefix.
 */
export function resolveGoogleNameBackfill(
  existingName: unknown,
  existingEmail: string | null | undefined,
  googleName: unknown,
): string | null {
  if (!isLegacyDefaultName(existingName, existingEmail)) {
    return null;
  }
  if (typeof googleName !== 'string') return null;
  const cleaned = normalizeDisplayNameText(googleName);
  if (!cleaned || isLegacyDefaultName(cleaned, existingEmail)) {
    return null;
  }
  const codePoints = Array.from(cleaned);
  return codePoints.length > DISPLAY_NAME_MAX_LENGTH
    ? codePoints.slice(0, DISPLAY_NAME_MAX_LENGTH).join('').trim()
    : cleaned;
}

function isErrorRedirectLocation(location: string | null | undefined): boolean {
  if (!location) return true;
  try {
    const parsed = new URL(location, 'https://placeholder.invalid');
    return parsed.searchParams.has('error');
  } catch {
    return true;
  }
}

function otpIdentifierFor(type: OtpEmailPurpose, email: string): string {
  return `${type}-otp-${email.trim().toLowerCase()}`;
}

export function buildBetterAuthOptions(
  config: SelfHostedAuthConfig,
  database: Pool,
  options?: { mailSender?: AuthMailSender | null },
) {
  const mailSender =
    options?.mailSender !== undefined
      ? options.mailSender
      : config.mail.enabled
        ? createSmtpMailSender(config.mail)
        : null;
  const mailEnabled = Boolean(config.mail.enabled && mailSender);
  const pendingSendFailures = new WeakMap<
    Request,
    {
      status: 'SERVICE_UNAVAILABLE' | 'TOO_MANY_REQUESTS' | 'BAD_REQUEST';
      code: string;
      message: string;
      retryAfterSeconds?: number;
    }
  >();
  const pendingGoogleLinkBackfills = new WeakMap<
    Request,
    { userId: string; googleName: string }
  >();

  async function maybeBackfillLegacyGoogleName(
    internalAdapter: {
      findUserById: (id: string) => Promise<{ id: string; name?: string | null; email?: string | null } | null>;
      updateUser: (id: string, data: { name: string }) => Promise<unknown>;
    },
    userId: string,
    googleName: string | null,
  ): Promise<void> {
    if (!googleName || !userId || userId === RESERVED_DEMO_OWNER_ID) return;
    try {
      const existing = await internalAdapter.findUserById(userId);
      if (!existing || existing.id === RESERVED_DEMO_OWNER_ID) return;
      const backfillName = resolveGoogleNameBackfill(
        existing.name,
        existing.email,
        googleName,
      );
      if (!backfillName) return;
      // Update name only — never overwrite email, image, or emailVerified.
      await internalAdapter.updateUser(existing.id, { name: backfillName });
    } catch {
      // Name backfill is best-effort and must never break Google sign-in or linking.
    }
  }

  return {
    database,
    secret: config.secret,
    baseURL: config.baseURL,
    basePath: config.basePath,
    trustedOrigins: config.trustedOrigins,
    session: {
      expiresIn: 60 * 60 * 24 * 7,
      updateAge: 60 * 60 * 24,
    },
    emailAndPassword: {
      enabled: config.emailPasswordEnabled,
      requireEmailVerification: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      autoSignIn: false,
      revokeSessionsOnPasswordReset: true,
    },
    socialProviders: {
      google: {
        clientId: config.googleClientId,
        clientSecret: config.googleClientSecret,
        prompt: 'select_account' as const,
      },
    },
    account: {
      accountLinking: {
        enabled: true,
        disableImplicitLinking: true,
        requireLocalEmailVerified: true,
        trustedProviders: [] as string[],
      },
    },
    rateLimit: {
      enabled: true,
      storage: 'database' as const,
      window: 60,
      max: 60,
      customRules: {
        '/email-otp/send-verification-otp': { window: 60, max: 3 },
        '/email-otp/request-password-reset': { window: 60, max: 3 },
        '/forget-password/email-otp': { window: 60, max: 3 },
        '/email-otp/verify-email': { window: 60, max: 5 },
        '/email-otp/reset-password': { window: 60, max: 5 },
        '/email-otp/check-verification-otp': { window: 60, max: 5 },
        '/request-password-reset': { window: 60, max: 3 },
        '/send-verification-email': { window: 60, max: 3 },
        // Non-routed rule raises Better Auth's rateLimit table prune horizon above 24h so
        // expired IP rows cannot trigger deletion of active mail:hr:* or mail:day:* buckets.
        '/__email-quota-retention': { window: EMAIL_RATE_LIMIT_RETENTION_SECONDS, max: 1 },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const path = ctx.path ?? '';
        if (path === '/sign-up/email' && config.emailPasswordEnabled) {
          const body =
            ctx.body && typeof ctx.body === 'object'
              ? (ctx.body as Record<string, unknown>)
              : {};
          const checked = validateManualDisplayName(body.name);
          if (!checked.ok) {
            throw new APIError('BAD_REQUEST', {
              code: 'INVALID_NAME',
              message: checked.message,
            });
          }
          return {
            context: {
              body: {
                ...body,
                name: checked.value,
              },
            },
          };
        }
        if (path === '/update-user') {
          const body =
            ctx.body && typeof ctx.body === 'object'
              ? (ctx.body as Record<string, unknown>)
              : {};
          if (body.name !== undefined) {
            const checked = validateManualDisplayName(body.name);
            if (!checked.ok) {
              throw new APIError('BAD_REQUEST', {
                code: 'INVALID_NAME',
                message: checked.message,
              });
            }
            return {
              context: {
                body: {
                  ...body,
                  name: checked.value,
                },
              },
            };
          }
          return;
        }
        if (!EMAIL_SEND_HOOK_PATHS.has(path)) {
          return;
        }
        if (!mailEnabled) {
          throw new APIError('SERVICE_UNAVAILABLE', {
            code: 'EMAIL_SENDER_NOT_CONFIGURED',
            message: 'Email verification delivery is not configured on this server.',
          });
        }
        const body =
          ctx.body && typeof ctx.body === 'object'
            ? (ctx.body as { email?: unknown; type?: unknown })
            : {};

        if (path === '/email-otp/send-verification-otp') {
          const requestedType = typeof body.type === 'string' ? body.type : '';
          if (!ALLOWED_OTP_SEND_TYPES.has(requestedType as OtpEmailPurpose)) {
            throw new APIError('BAD_REQUEST', {
              code: 'INVALID_OTP_TYPE',
              message: 'Requested verification code type is not supported.',
            });
          }
        }

        const adapter = ctx.context.adapter as unknown as MinimalRateLimitAdapter;
        const daily = await checkDailySendBudget(adapter, config.mail.dailyLimit);
        if (!daily.allowed) {
          throw new APIError(
            'TOO_MANY_REQUESTS',
            {
              code: 'EMAIL_DAILY_LIMIT_REACHED',
              message: 'Daily email sending limit reached. Please try again tomorrow.',
            },
            new Headers({ 'Retry-After': String(daily.retryAfterSeconds ?? 3600) }),
          );
        }

        const rawEmail = typeof body.email === 'string' ? body.email : '';
        const validEmail = validateRecipientEmail(rawEmail);
        if (!validEmail) {
          // Let Better Auth return standard 400 INVALID_EMAIL without creating rate-limit buckets.
          return;
        }

        const recipientLimit = await enforceRecipientEmailLimits(
          adapter,
          config.secret,
          validEmail,
        );
        if (!recipientLimit.allowed) {
          throw new APIError(
            'TOO_MANY_REQUESTS',
            {
              code: 'EMAIL_RATE_LIMITED',
              message: 'Please wait before requesting another code for this email address.',
            },
            new Headers({ 'Retry-After': String(recipientLimit.retryAfterSeconds ?? 60) }),
          );
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.request) {
          const pendingBackfill = pendingGoogleLinkBackfills.get(ctx.request);
          if (pendingBackfill) {
            pendingGoogleLinkBackfills.delete(ctx.request);
            const returned = ctx.context.returned as { headers?: Headers } | undefined;
            const location =
              ctx.context.responseHeaders?.get('location') ??
              returned?.headers?.get?.('location') ??
              null;
            if (!isErrorRedirectLocation(location)) {
              await maybeBackfillLegacyGoogleName(
                ctx.context.internalAdapter,
                pendingBackfill.userId,
                pendingBackfill.googleName,
              );
            }
          }
        }
        if (!ctx.request) return;
        const failure = pendingSendFailures.get(ctx.request);
        if (!failure) return;
        pendingSendFailures.delete(ctx.request);
        const headers =
          failure.retryAfterSeconds !== undefined
            ? new Headers({ 'Retry-After': String(failure.retryAfterSeconds) })
            : undefined;
        throw new APIError(
          failure.status,
          { code: failure.code, message: failure.message },
          headers,
        );
      }),
    },
    user: {
      validateUserInfo: async (
        data: {
          user: Record<string, unknown>;
          source: {
            method?: string;
            action?: string;
            oauth?: { providerId?: string; profile?: unknown };
          };
        },
        ctx: {
          request?: Request;
          context: {
            internalAdapter: {
              findUserById: (
                id: string,
              ) => Promise<{ id: string; name?: string | null; email?: string | null } | null>;
              updateUser: (id: string, data: { name: string }) => Promise<unknown>;
            };
          };
        },
      ) => {
        if (
          data.source.method !== 'oauth' ||
          data.source.oauth?.providerId !== 'google'
        ) {
          return;
        }
        const userId = typeof data.user.id === 'string' ? data.user.id.trim() : '';
        if (!userId || userId === RESERVED_DEMO_OWNER_ID) {
          return;
        }
        const profile =
          data.source.oauth.profile &&
          typeof data.source.oauth.profile === 'object' &&
          !Array.isArray(data.source.oauth.profile)
            ? (data.source.oauth.profile as Record<string, unknown>)
            : undefined;
        const googleName = extractGoogleProfileName(data.user, profile);
        if (!googleName) {
          return;
        }
        if (data.source.action === 'sign-in') {
          await maybeBackfillLegacyGoogleName(
            ctx.context.internalAdapter,
            userId,
            googleName,
          );
          return;
        }
        if (data.source.action === 'link-account' && ctx.request) {
          pendingGoogleLinkBackfills.set(ctx.request, { userId, googleName });
        }
      },
    },
    advanced: {
      useSecureCookies: config.isHttps,
      // The default signed state cookie expires at 5 min, before the chooser
      // closes. Match its 6 min limit within Better Auth's 10 min DB lifetime.
      cookies: { state: { attributes: { maxAge: 6 * 60 } } },
      ipAddress: {
        ipAddressHeaders: ['x-vercel-forwarded-for', 'x-real-ip', 'x-forwarded-for'],
      },
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: 'lax' as const,
        path: '/',
        secure: config.isHttps,
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (
            user: { id?: string; name?: string; email?: string },
            ctx?: { path?: string } | null,
          ) => {
            if (user.id === RESERVED_DEMO_OWNER_ID) {
              throw new APIError('UNAUTHORIZED', {
                code: 'INVALID_AUTH_SUBJECT',
                message: 'This account identifier is reserved.',
              });
            }
            if (ctx?.path === '/sign-up/email') {
              const checked = validateManualDisplayName(user.name);
              if (!checked.ok) {
                throw new APIError('BAD_REQUEST', {
                  code: 'INVALID_NAME',
                  message: checked.message,
                });
              }
              return { data: { name: checked.value } };
            }
            if (typeof user.name === 'string') {
              const cleaned = normalizeDisplayNameText(user.name);
              if (!cleaned || isLegacyDefaultName(cleaned, user.email)) {
                return { data: { name: '' } };
              }
              const codePoints = Array.from(cleaned);
              const bounded =
                codePoints.length > DISPLAY_NAME_MAX_LENGTH
                  ? codePoints.slice(0, DISPLAY_NAME_MAX_LENGTH).join('').trim()
                  : cleaned;
              if (bounded !== user.name) {
                return { data: { name: bounded } };
              }
            }
          },
        },
        update: {
          before: async (
            data: { name?: string },
            ctx?: { path?: string } | null,
          ) => {
            if (ctx?.path === '/update-user' && data.name !== undefined) {
              const checked = validateManualDisplayName(data.name);
              if (!checked.ok) {
                throw new APIError('BAD_REQUEST', {
                  code: 'INVALID_NAME',
                  message: checked.message,
                });
              }
              return { data: { name: checked.value } };
            }
          },
        },
      },
    },
    plugins: [
      jwt({
        jwks: {
          jwksPath: '/jwks',
          keyPairConfig: {
            alg: 'EdDSA',
            crv: 'Ed25519',
          },
          gracePeriod: 60 * 60 * 24 * 30,
        },
        jwt: {
          issuer: config.jwtIssuer,
          audience: config.jwtAudience,
          expirationTime: config.jwtExpirationTime,
          getSubject: ({ user }) => {
            if (!user.id || user.id === RESERVED_DEMO_OWNER_ID) {
              throw new APIError('UNAUTHORIZED', {
                code: 'INVALID_AUTH_SUBJECT',
                message: 'This account identifier is reserved.',
              });
            }
            return user.id;
          },
          definePayload: ({ user }) => ({
            email: user.email,
            email_verified: Boolean(user.emailVerified),
          }),
        },
      }),
      emailOTP({
        expiresIn: OTP_EXPIRES_IN_SECONDS,
        allowedAttempts: 5,
        storeOTP: {
          hash: async (otp: string) =>
            createHmac('sha256', config.secret)
              .update(`aura-otp-v1:${otp}`)
              .digest('base64url'),
        },
        overrideDefaultEmailVerification: true,
        sendVerificationOnSignUp: false,
        disableSignUp: true,
        rateLimit: {
          window: 60,
          max: 5,
        },
        sendVerificationOTP: async (data, ctx) => {
          // Better Auth's runInBackgroundOrAwait catches and logs thrown errors
          // and still returns HTTP 200. Record sanitized failures per Request so
          // hooks.after converts them into real 503/429 responses without logging.
          const recordFailure = (failure: {
            status: 'SERVICE_UNAVAILABLE' | 'TOO_MANY_REQUESTS' | 'BAD_REQUEST';
            code: string;
            message: string;
            retryAfterSeconds?: number;
          }) => {
            if (ctx?.request) {
              pendingSendFailures.set(ctx.request, failure);
              return;
            }
            const headers =
              failure.retryAfterSeconds !== undefined
                ? new Headers({ 'Retry-After': String(failure.retryAfterSeconds) })
                : undefined;
            throw new APIError(
              failure.status,
              { code: failure.code, message: failure.message },
              headers,
            );
          };

          // Strict $0 no-card architecture: never pretend email delivery succeeded
          // or log OTPs/emails when no explicit SMTP sender is configured.
          if (!mailEnabled || !mailSender) {
            recordFailure({
              status: 'SERVICE_UNAVAILABLE',
              code: 'EMAIL_SENDER_NOT_CONFIGURED',
              message:
                'Email verification delivery is not configured on this server.',
            });
            return;
          }
          const { email, otp, type } = data;
          if (!ALLOWED_OTP_SEND_TYPES.has(type as OtpEmailPurpose)) {
            recordFailure({
              status: 'BAD_REQUEST',
              code: 'INVALID_OTP_TYPE',
              message: 'Requested verification code type is not supported.',
            });
            return;
          }
          const purpose = type as OtpEmailPurpose;
          const cleanupOtp = async () => {
            try {
              await ctx?.context.internalAdapter.deleteVerificationByIdentifier(
                otpIdentifierFor(purpose, email),
              );
            } catch {
              // Ignore cleanup failures; caller receives sanitized error below.
            }
          };

          if (ctx?.context.adapter) {
            const budget = await consumeDailySendBudget(
              ctx.context.adapter as unknown as MinimalRateLimitAdapter,
              config.mail.dailyLimit,
            );
            if (!budget.allowed) {
              await cleanupOtp();
              recordFailure({
                status: 'TOO_MANY_REQUESTS',
                code: 'EMAIL_DAILY_LIMIT_REACHED',
                message: 'Daily email sending limit reached. Please try again tomorrow.',
                retryAfterSeconds: budget.retryAfterSeconds ?? 3600,
              });
              return;
            }
          }

          try {
            await mailSender.sendOtp({
              to: email,
              otp,
              purpose,
              expiresInSeconds: OTP_EXPIRES_IN_SECONDS,
            });
          } catch {
            await cleanupOtp();
            recordFailure({
              status: 'SERVICE_UNAVAILABLE',
              code: 'EMAIL_SEND_FAILED',
              message: 'Unable to send email right now. Please try again later.',
            });
          }
        },
      }),
    ],
  };
}

type AuthInstance = ReturnType<typeof betterAuth<ReturnType<typeof buildBetterAuthOptions>>>;

let cachedAuth: {
  key: string;
  pool: Pool;
  mailSender: AuthMailSender | null;
  auth: AuthInstance;
} | null = null;

function configFingerprint(config: SelfHostedAuthConfig): string {
  const secretDigest = createHash('sha256').update(config.secret).digest('hex');
  const mailDigest = config.mail.enabled
    ? createHash('sha256')
        .update(
          JSON.stringify([
            config.mail.senderMode,
            config.mail.host,
            config.mail.port,
            config.mail.user,
            config.mail.pass,
            config.mail.from,
            config.mail.dailyLimit,
            config.mail.allowInsecureLocal,
          ]),
        )
        .digest('hex')
    : `off:${config.mail.reason}:${config.mail.dailyLimit}`;
  return JSON.stringify([
    config.baseURL,
    config.jwtIssuer,
    config.jwtAudience,
    config.emailPasswordEnabled,
    config.isHttps,
    config.databaseUrl,
    config.trustedOrigins,
    config.googleClientId,
    secretDigest,
    mailDigest,
  ]);
}

export function getSelfHostedAuth():
  | { ok: true; auth: AuthInstance; config: SelfHostedAuthConfig; pool: Pool }
  | { ok: false; code: 'AUTH_NOT_CONFIGURED'; message: string } {
  const loaded = loadSelfHostedAuthConfig(process.env);
  if (!loaded.ok) {
    return loaded;
  }

  const key = configFingerprint(loaded.config);
  if (cachedAuth && cachedAuth.key === key) {
    return { ok: true, auth: cachedAuth.auth, config: loaded.config, pool: cachedAuth.pool };
  }

  if (cachedAuth) {
    cachedAuth.mailSender?.close();
    void cachedAuth.pool.end().catch(() => {});
    cachedAuth = null;
  }

  const pool = new Pool(createPoolConfig(loaded.config));
  // Prevent unhandled error events when idle Postgres connections close (e.g. scale-to-zero).
  pool.on('error', () => {});
  const mailSender = loaded.config.mail.enabled
    ? createSmtpMailSender(loaded.config.mail)
    : null;
  const auth = betterAuth(buildBetterAuthOptions(loaded.config, pool, { mailSender }));
  cachedAuth = { key, pool, mailSender, auth };
  return { ok: true, auth, config: loaded.config, pool };
}
