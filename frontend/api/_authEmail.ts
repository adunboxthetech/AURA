/**
 * Optional SMTP mail transport for self-hosted Better Auth verification and
 * password-reset OTP delivery.
 *
 * Security invariants:
 * - Explicit opt-in (`AUTH_EMAIL_TRANSPORT_ENABLED=true`) and fail-closed by default.
 * - Requires an owned sender domain by default; rejects free webmail domains
 *   (DMARC mismatch) and provider testing/rewrite domains (e.g. `resend.dev`,
 *   `brevosend.com`, `t-sender-sib.com`).
 * - Optional explicit opt-in (`AUTH_BREVO_VERIFIED_SENDER=true`) allows a
 *   Brevo-verified `@gmail.com` From address ONLY via exact
 *   `smtp-relay.brevo.com` on TLS port `587` (mandatory STARTTLS) or `465`
 *   (implicit TLS), with insecure local mode forbidden, daily limit capped at
 *   `300` (default `80`), and unknown mail/SMTP/Brevo flags rejected.
 * - Enforces implicit TLS (port 465) or mandatory STARTTLS (other remote ports)
 *   with TLS >= 1.2 and certificate verification. Plaintext SMTP is permitted
 *   ONLY for ordinary owned-domain mode when
 *   `AUTH_EMAIL_ALLOW_INSECURE_LOCAL_SMTP=true` AND both the SMTP host is
 *   loopback AND `BETTER_AUTH_URL` is local HTTP.
 * - Never logs recipient email addresses, OTP codes, SMTP credentials, or raw
 *   transport errors.
 */

import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';

export type OtpEmailPurpose = 'email-verification' | 'forget-password';
export type AccountDeletionEmailPurpose = 'account-deletion';
export type AuthMailSenderMode = 'owned_domain' | 'brevo_verified_gmail';

export interface ValidSmtpMailConfig {
  enabled: true;
  senderMode: AuthMailSenderMode;
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
  fromAddress: string;
  secure: boolean;
  requireTLS: boolean;
  ignoreTLS: boolean;
  isLoopbackHost: boolean;
  dailyLimit: number;
  allowInsecureLocal: boolean;
}

export interface DisabledMailConfig {
  enabled: false;
  reason: 'disabled' | 'invalid_config';
  dailyLimit: number;
}

export type AuthMailConfig = ValidSmtpMailConfig | DisabledMailConfig;

export interface AuthMailSender {
  sendOtp(params: {
    to: string;
    otp: string;
    purpose: OtpEmailPurpose;
    expiresInSeconds: number;
  }): Promise<void>;
  close(): void;
}

export interface AccountDeletionMailSender {
  sendDeletionOtp(params: {
    to: string;
    otp: string;
    expiresInSeconds: number;
  }): Promise<void>;
  close(): void;
}

export const DEFAULT_EMAIL_DAILY_LIMIT = 80;
export const MAX_EMAIL_DAILY_LIMIT = 1000;
export const BREVO_SMTP_HOST = 'smtp-relay.brevo.com';
export const BREVO_ALLOWED_PORTS = new Set([465, 587]);
export const BREVO_MAX_EMAIL_DAILY_LIMIT = 300;
const SMTP_CONNECTION_TIMEOUT_MS = 5_000;
const SMTP_GREETING_TIMEOUT_MS = 5_000;
const SMTP_SOCKET_TIMEOUT_MS = 8_000;
const SMTP_DNS_TIMEOUT_MS = 4_000;

const KNOWN_AUTH_MAIL_ENV_KEYS = new Set([
  'AUTH_EMAIL_TRANSPORT_ENABLED',
  'AUTH_EMAIL_DAILY_LIMIT',
  'AUTH_EMAIL_ALLOW_INSECURE_LOCAL_SMTP',
  'AUTH_BREVO_VERIFIED_SENDER',
  'AUTH_SMTP_HOST',
  'AUTH_SMTP_PORT',
  'AUTH_SMTP_USER',
  'AUTH_SMTP_PASS',
  'AUTH_SMTP_FROM',
]);

const RESERVED_GMAIL_LOCAL_PARTS = new Set([
  'noreply',
  'donotreply',
  'postmaster',
  'mailerdaemon',
  'abuse',
  'onboarding',
  'admin',
  'administrator',
  'security',
  'root',
]);

const GMAIL_LOCAL_PART_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.]*[A-Za-z0-9])?$/;

const PLACEHOLDER_MARKERS = [
  'replace-me',
  'your-',
  'example.com',
  'placeholder',
  'changeme',
  'change-me',
];

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * Consumer/free webmail domains cannot pass DMARC alignment over external
 * transactional SMTP relays, and provider sandbox domains restrict recipients.
 */
const DISALLOWED_SENDER_DOMAINS = [
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.co.uk',
  'yahoo.co.in',
  'ymail.com',
  'rocketmail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'pm.me',
  'yandex.com',
  'yandex.ru',
  'mail.ru',
  'zoho.com',
  'gmx.com',
  'gmx.net',
  'fastmail.com',
  'tutanota.com',
  'tuta.io',
  'resend.dev',
  'brevosend.com',
  't-sender-sib.com',
  'sendgrid.net',
  'mailgun.org',
  'amazonses.com',
  'example.com',
  'example.org',
  'example.net',
  'localhost',
];

const DISALLOWED_SENDER_TLDS = new Set(['invalid', 'test', 'local', 'example']);

const SINGLE_EMAIL_PATTERN =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

const OTP_DIGITS_PATTERN = /^[0-9]{4,12}$/;
const ACCOUNT_DELETION_OTP_PATTERN = /^[0-9]{6}$/;
const HOSTNAME_LABEL_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function isMissingOrPlaceholder(raw: string | undefined): boolean {
  if (!raw) return true;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  return PLACEHOLDER_MARKERS.some((marker) => lower.includes(marker));
}

function parseStrictBooleanFlag(raw: string | undefined): boolean | null {
  if (raw === undefined || raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  return null;
}

function hasUnknownAuthMailEnvKey(env: Record<string, string | undefined>): boolean {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      (upper.startsWith('AUTH_EMAIL_') ||
        upper.startsWith('AUTH_SMTP_') ||
        upper.startsWith('AUTH_BREVO_')) &&
      !KNOWN_AUTH_MAIL_ENV_KEYS.has(key)
    ) {
      return true;
    }
  }
  return false;
}

function parseDailyLimit(raw: string | undefined, maxLimit: number): number | null {
  if (raw === undefined || raw === '') return DEFAULT_EMAIL_DAILY_LIMIT;
  if (!/^[0-9]+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > maxLimit) {
    return null;
  }
  return parsed;
}

function parseSmtpHost(raw: string | undefined): { host: string; isLoopback: boolean } | null {
  if (isMissingOrPlaceholder(raw)) return null;
  const trimmed = raw!.trim();
  if (hasControlChars(trimmed) || /\s/.test(trimmed) || /[/?#@\\]/.test(trimmed)) {
    return null;
  }
  const unbracketed =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  const lower = unbracketed.toLowerCase();
  if (!lower) return null;
  if (LOOPBACK_HOSTS.has(lower)) {
    return { host: unbracketed, isLoopback: true };
  }
  if (lower.includes(':')) {
    // Reject arbitrary raw IPv6 remotes without bracket validation; require valid hex groups.
    if (!/^[0-9a-f:]+$/.test(lower)) return null;
    return { host: unbracketed, isLoopback: false };
  }
  if (lower.length > 253) return null;
  const labels = lower.split('.');
  if (labels.some((label) => !HOSTNAME_LABEL_PATTERN.test(label))) return null;
  return { host: unbracketed, isLoopback: false };
}

function parseSmtpPort(raw: string | undefined): number | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (!/^[0-9]{1,5}$/.test(trimmed)) return null;
  const port = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(port) || port < 1 || port > 65535) return null;
  return port;
}

export function isDisallowedSenderDomain(domain: string): boolean {
  const lower = domain.trim().toLowerCase().replace(/\.$/, '');
  if (!lower || !lower.includes('.')) return true;
  const labels = lower.split('.');
  if (labels.some((label) => !HOSTNAME_LABEL_PATTERN.test(label))) return true;
  const tld = labels[labels.length - 1];
  if (!tld || DISALLOWED_SENDER_TLDS.has(tld)) return true;
  return DISALLOWED_SENDER_DOMAINS.some(
    (blocked) => lower === blocked || lower.endsWith(`.${blocked}`),
  );
}

export function parseSenderAddress(
  raw: string | undefined,
): { header: string; address: string } | null {
  if (isMissingOrPlaceholder(raw)) return null;
  const trimmed = raw!.trim();
  if (hasControlChars(trimmed) || /[,;]/.test(trimmed)) return null;

  let address = trimmed;
  let displayName: string | null = null;

  const angledMatch = /^([^<>"]+?)\s*<([^<>]+)>$/.exec(trimmed);
  if (angledMatch) {
    displayName = angledMatch[1].trim();
    address = angledMatch[2].trim();
    if (!displayName || displayName.length > 80 || /["<>\\@]/.test(displayName)) {
      return null;
    }
  } else if (/[<>]/.test(trimmed)) {
    return null;
  }

  if (address.length > 254 || !SINGLE_EMAIL_PATTERN.test(address)) return null;
  const atIndex = address.lastIndexOf('@');
  const domain = address.slice(atIndex + 1).toLowerCase();
  if (isDisallowedSenderDomain(domain)) return null;

  const header = displayName ? `${displayName} <${address}>` : address;
  return { header, address: address.toLowerCase() };
}

export function parseBrevoVerifiedGmailSender(
  raw: string | undefined,
): { header: string; address: string } | null {
  if (isMissingOrPlaceholder(raw)) return null;
  const trimmed = raw!.trim();
  if (hasControlChars(trimmed) || /[,;]/.test(trimmed)) return null;

  let address = trimmed;
  let displayName: string | null = null;

  const angledMatch = /^([^<>"]+?)\s*<([^<>]+)>$/.exec(trimmed);
  if (angledMatch) {
    displayName = angledMatch[1].trim();
    address = angledMatch[2].trim();
    if (!displayName || displayName.length > 80 || /["<>\\@]/.test(displayName)) {
      return null;
    }
  } else if (/[<>]/.test(trimmed)) {
    return null;
  }

  if (address.length > 254 || !SINGLE_EMAIL_PATTERN.test(address)) return null;
  const atIndex = address.lastIndexOf('@');
  const localPart = address.slice(0, atIndex);
  const domain = address.slice(atIndex + 1);
  // Require exact lowercase `gmail.com` (rejects subdomains, trailing dots,
  // googlemail.com, sandbox/rewrite domains, and mixed-case domain spoofs).
  if (domain !== 'gmail.com') return null;
  if (
    localPart.length < 6 ||
    localPart.length > 30 ||
    localPart.includes('..') ||
    !GMAIL_LOCAL_PART_PATTERN.test(localPart)
  ) {
    return null;
  }
  const canonicalLocal = localPart.toLowerCase().replace(/\./g, '');
  if (RESERVED_GMAIL_LOCAL_PARTS.has(canonicalLocal)) return null;

  const header = displayName ? `${displayName} <${address}>` : address;
  return { header, address: address.toLowerCase() };
}

export function validateRecipientEmail(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (
    !trimmed ||
    trimmed.length > 254 ||
    hasControlChars(trimmed) ||
    /[,;<>]/.test(trimmed) ||
    !SINGLE_EMAIL_PATTERN.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export function parseAuthMailConfig(
  env: Record<string, string | undefined>,
  context: { isHttps: boolean },
): AuthMailConfig {
  const transportEnabled = parseStrictBooleanFlag(env.AUTH_EMAIL_TRANSPORT_ENABLED);
  if (transportEnabled === null) {
    return {
      enabled: false,
      reason: 'invalid_config',
      dailyLimit: DEFAULT_EMAIL_DAILY_LIMIT,
    };
  }
  if (!transportEnabled) {
    const ownedDaily = parseDailyLimit(env.AUTH_EMAIL_DAILY_LIMIT, MAX_EMAIL_DAILY_LIMIT);
    return {
      enabled: false,
      reason: 'disabled',
      dailyLimit: ownedDaily ?? DEFAULT_EMAIL_DAILY_LIMIT,
    };
  }

  if (hasUnknownAuthMailEnvKey(env)) {
    return {
      enabled: false,
      reason: 'invalid_config',
      dailyLimit: DEFAULT_EMAIL_DAILY_LIMIT,
    };
  }

  const brevoVerifiedSender = parseStrictBooleanFlag(env.AUTH_BREVO_VERIFIED_SENDER);
  const allowInsecureLocal = parseStrictBooleanFlag(env.AUTH_EMAIL_ALLOW_INSECURE_LOCAL_SMTP);
  if (brevoVerifiedSender === null || allowInsecureLocal === null) {
    return {
      enabled: false,
      reason: 'invalid_config',
      dailyLimit: DEFAULT_EMAIL_DAILY_LIMIT,
    };
  }

  const maxDailyLimit = brevoVerifiedSender
    ? BREVO_MAX_EMAIL_DAILY_LIMIT
    : MAX_EMAIL_DAILY_LIMIT;
  const dailyLimit = parseDailyLimit(env.AUTH_EMAIL_DAILY_LIMIT, maxDailyLimit);
  if (dailyLimit === null) {
    return { enabled: false, reason: 'invalid_config', dailyLimit: DEFAULT_EMAIL_DAILY_LIMIT };
  }

  const user = env.AUTH_SMTP_USER?.trim();
  const pass = env.AUTH_SMTP_PASS;

  if (brevoVerifiedSender) {
    // Explicit Brevo-verified Gmail opt-in: never permit insecure modes,
    // alternate hosts, or non-TLS/fallback ports (e.g. 25, 2525).
    if (allowInsecureLocal) {
      return { enabled: false, reason: 'invalid_config', dailyLimit };
    }
    if (env.AUTH_SMTP_HOST !== BREVO_SMTP_HOST) {
      return { enabled: false, reason: 'invalid_config', dailyLimit };
    }
    if (env.AUTH_SMTP_PORT !== '587' && env.AUTH_SMTP_PORT !== '465') {
      return { enabled: false, reason: 'invalid_config', dailyLimit };
    }
    const port = env.AUTH_SMTP_PORT === '465' ? 465 : 587;
    const sender = parseBrevoVerifiedGmailSender(env.AUTH_SMTP_FROM);
    if (
      isMissingOrPlaceholder(user) ||
      hasControlChars(user!) ||
      !pass ||
      isMissingOrPlaceholder(pass) ||
      hasControlChars(pass) ||
      !sender
    ) {
      return { enabled: false, reason: 'invalid_config', dailyLimit };
    }

    return {
      enabled: true,
      senderMode: 'brevo_verified_gmail',
      host: BREVO_SMTP_HOST,
      port,
      user: user!,
      pass,
      from: sender.header,
      fromAddress: sender.address,
      secure: port === 465,
      requireTLS: port === 587,
      ignoreTLS: false,
      isLoopbackHost: false,
      dailyLimit,
      allowInsecureLocal: false,
    };
  }

  const hostParsed = parseSmtpHost(env.AUTH_SMTP_HOST);
  const port = parseSmtpPort(env.AUTH_SMTP_PORT);
  const sender = parseSenderAddress(env.AUTH_SMTP_FROM);

  if (
    !hostParsed ||
    port === null ||
    isMissingOrPlaceholder(user) ||
    hasControlChars(user!) ||
    !pass ||
    isMissingOrPlaceholder(pass) ||
    hasControlChars(pass) ||
    !sender
  ) {
    return { enabled: false, reason: 'invalid_config', dailyLimit };
  }

  // Never permit weakening TLS outside an explicit localhost-only test setup.
  if (allowInsecureLocal && (!hostParsed.isLoopback || context.isHttps)) {
    return { enabled: false, reason: 'invalid_config', dailyLimit };
  }

  // Port 25 is blocked on Vercel serverless and typically unencrypted; reject outside loopback.
  if (!hostParsed.isLoopback && port === 25) {
    return { enabled: false, reason: 'invalid_config', dailyLimit };
  }

  const useImplicitTls = port === 465 && !(allowInsecureLocal && hostParsed.isLoopback);
  const ignoreTLS = allowInsecureLocal && hostParsed.isLoopback && !useImplicitTls;
  const requireTLS = !useImplicitTls && !ignoreTLS;

  return {
    enabled: true,
    senderMode: 'owned_domain',
    host: hostParsed.host,
    port,
    user: user!,
    pass,
    from: sender.header,
    fromAddress: sender.address,
    secure: useImplicitTls,
    requireTLS,
    ignoreTLS,
    isLoopbackHost: hostParsed.isLoopback,
    dailyLimit,
    allowInsecureLocal,
  };
}

export function buildOtpEmailMessage(params: {
  from: string;
  to: string;
  otp: string;
  purpose: OtpEmailPurpose;
  expiresInSeconds: number;
}): {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  headers: Record<string, string>;
} {
  // Reject any non-standard purpose (including 'account-deletion') so generic
  // verification/reset callers can never render or send deletion OTPs.
  if (
    params.purpose !== 'email-verification' &&
    params.purpose !== 'forget-password'
  ) {
    throw new Error('INVALID_OTP_PURPOSE');
  }
  const recipient = validateRecipientEmail(params.to);
  if (!recipient) {
    throw new Error('INVALID_RECIPIENT');
  }
  if (!OTP_DIGITS_PATTERN.test(params.otp)) {
    throw new Error('INVALID_OTP');
  }
  const minutes = Math.max(1, Math.round(params.expiresInSeconds / 60));

  if (params.purpose === 'forget-password') {
    const subject = 'Your AURA password reset code';
    const text = [
      `Your AURA password reset code is: ${params.otp}`,
      '',
      `This code expires in ${minutes} minutes and can only be used once.`,
      'Resetting your password signs out existing sessions.',
      '',
      'If you did not request a password reset, you can ignore this email and your password will not change.',
    ].join('\n');
    const html = [
      '<div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.5;color:#141518">',
      '<p>Your AURA password reset code is:</p>',
      `<p style="font-size:24px;font-weight:700;letter-spacing:4px;font-family:ui-monospace,monospace">${params.otp}</p>`,
      `<p>This code expires in ${minutes} minutes and can only be used once. Resetting your password signs out existing sessions.</p>`,
      '<p style="color:#52525B;font-size:13px">If you did not request a password reset, you can ignore this email and your password will not change.</p>',
      '</div>',
    ].join('');
    return {
      from: params.from,
      to: recipient,
      subject,
      text,
      html,
      headers: {
        'Auto-Submitted': 'auto-generated',
        'X-Auto-Response-Suppress': 'All',
      },
    };
  }

  const subject = 'Your AURA verification code';
  const text = [
    `Your AURA email verification code is: ${params.otp}`,
    '',
    `This code expires in ${minutes} minutes and can only be used once.`,
    '',
    'If you did not request this code, you can ignore this email.',
  ].join('\n');
  const html = [
    '<div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.5;color:#141518">',
    '<p>Your AURA email verification code is:</p>',
    `<p style="font-size:24px;font-weight:700;letter-spacing:4px;font-family:ui-monospace,monospace">${params.otp}</p>`,
    `<p>This code expires in ${minutes} minutes and can only be used once.</p>`,
    '<p style="color:#52525B;font-size:13px">If you did not request this code, you can ignore this email.</p>',
    '</div>',
  ].join('');
  return {
    from: params.from,
    to: recipient,
    subject,
    text,
    html,
    headers: {
      'Auto-Submitted': 'auto-generated',
      'X-Auto-Response-Suppress': 'All',
    },
  };
}

export function buildAccountDeletionOtpEmailMessage(params: {
  from: string;
  to: string;
  otp: string;
  expiresInSeconds: number;
}): {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  headers: Record<string, string>;
} {
  const recipient = validateRecipientEmail(params.to);
  if (!recipient) {
    throw new Error('INVALID_RECIPIENT');
  }
  if (!ACCOUNT_DELETION_OTP_PATTERN.test(params.otp)) {
    throw new Error('INVALID_OTP');
  }
  const minutes = Math.max(1, Math.round(params.expiresInSeconds / 60));
  const subject = 'Confirm AURA account deletion';
  const text = [
    `Your AURA account deletion confirmation code is: ${params.otp}`,
    '',
    `This code expires in ${minutes} minutes and can only be used once.`,
    'WARNING: Entering this code will permanently delete your AURA account, all of your personal spaces, uploaded PDFs, conversations, and curriculum audits. This action cannot be undone.',
    '',
    'Never share this code with anyone. AURA will never ask you for this code outside the account deletion dialog.',
    'If you did not request to delete your account, ignore this email and consider securing your account immediately.',
  ].join('\n');
  const html = [
    '<div style="font-family:system-ui,-apple-system,sans-serif;line-height:1.5;color:#141518">',
    '<p>Your AURA account deletion confirmation code is:</p>',
    `<p style="font-size:24px;font-weight:700;letter-spacing:4px;font-family:ui-monospace,monospace">${params.otp}</p>`,
    `<p>This code expires in ${minutes} minutes and can only be used once.</p>`,
    '<p><strong>Warning:</strong> Entering this code will permanently delete your AURA account, all of your personal spaces, uploaded PDFs, conversations, and curriculum audits. This action cannot be undone.</p>',
    '<p>Never share this code with anyone. AURA will never ask you for this code outside the account deletion dialog.</p>',
    '<p style="color:#52525B;font-size:13px">If you did not request to delete your account, ignore this email and consider securing your account immediately.</p>',
    '</div>',
  ].join('');
  return {
    from: params.from,
    to: recipient,
    subject,
    text,
    html,
    headers: {
      'Auto-Submitted': 'auto-generated',
      'X-Auto-Response-Suppress': 'All',
    },
  };
}

function createSmtpTransporter(config: ValidSmtpMailConfig): Transporter {
  return nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    requireTLS: config.requireTLS,
    ignoreTLS: config.ignoreTLS,
    auth: {
      user: config.user,
      pass: config.pass,
    },
    ...(config.ignoreTLS
      ? {}
      : {
          tls: {
            minVersion: 'TLSv1.2',
            rejectUnauthorized: true,
            ...(config.senderMode === 'brevo_verified_gmail'
              ? { servername: BREVO_SMTP_HOST }
              : {}),
          },
        }),
    connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
    greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
    socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
    dnsTimeout: SMTP_DNS_TIMEOUT_MS,
    disableFileAccess: true,
    disableUrlAccess: true,
    logger: false,
    debug: false,
  });
}

export function createSmtpMailSender(config: ValidSmtpMailConfig): AuthMailSender {
  let transporter: Transporter | null = null;

  const getTransporter = (): Transporter => {
    if (!transporter) {
      transporter = createSmtpTransporter(config);
    }
    return transporter;
  };

  return {
    async sendOtp(params) {
      const message = buildOtpEmailMessage({
        from: config.from,
        to: params.to,
        otp: params.otp,
        purpose: params.purpose,
        expiresInSeconds: params.expiresInSeconds,
      });
      try {
        await getTransporter().sendMail(message);
      } catch {
        // Never rethrow raw SMTP/nodemailer errors (may contain host, auth, or recipient info).
        throw new Error('SMTP_SEND_FAILED');
      }
    },
    close() {
      if (transporter) {
        try {
          transporter.close();
        } catch {
          // Ignore close errors during shutdown/rotation
        }
        transporter = null;
      }
    },
  };
}

export function createAccountDeletionMailSender(
  config: ValidSmtpMailConfig,
): AccountDeletionMailSender {
  let transporter: Transporter | null = null;

  const getTransporter = (): Transporter => {
    if (!transporter) {
      transporter = createSmtpTransporter(config);
    }
    return transporter;
  };

  return {
    async sendDeletionOtp(params) {
      const message = buildAccountDeletionOtpEmailMessage({
        from: config.from,
        to: params.to,
        otp: params.otp,
        expiresInSeconds: params.expiresInSeconds,
      });
      try {
        await getTransporter().sendMail(message);
      } catch {
        // Never rethrow raw SMTP/nodemailer errors (may contain host, auth, or recipient info).
        throw new Error('SMTP_SEND_FAILED');
      }
    },
    close() {
      if (transporter) {
        try {
          transporter.close();
        } catch {
          // Ignore close errors during shutdown/rotation
        }
        transporter = null;
      }
    },
  };
}
