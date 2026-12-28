/**
 * Pure display-name normalization, validation, and safe fallback helpers.
 *
 * Security & privacy invariants:
 * - Never derive or fall back to an email address or email local-part (before `@`).
 * - Strip control and bidirectional override characters and collapse whitespace.
 * - Return generic `'Account'` for closed UI chrome when no safe display name exists.
 */

import type { AuthUser } from '../types/contracts';

export const DISPLAY_NAME_MAX_LENGTH = 100;
export const GENERIC_ACCOUNT_LABEL = 'Account';

// ASCII C0/DEL, C1 controls, zero-width format chars, and Unicode bidi isolate/override controls.
const UNSAFE_NAME_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200D\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const EMAIL_HANDLE_CHARS_RE = /[._+\-\d]/;
const HONORIFIC_PREFIX_RE = /^(?:dr|prof|mr|mrs|ms)\.?$/i;
const LEGACY_PLACEHOLDER_NAMES = new Set(['aura user', 'aura-user', 'default user']);

function containsEmailOrAt(value: string): boolean {
  return value.includes('@');
}

export function collapseDisplayNameWhitespace(raw: string): string {
  return raw.replace(UNSAFE_NAME_CHARS_RE, '').replace(/\s+/g, ' ').trim();
}

export function isLegacyDefaultName(
  rawName: unknown,
  email?: string | null,
): boolean {
  if (typeof rawName !== 'string') return true;
  const cleaned = collapseDisplayNameWhitespace(rawName);
  if (!cleaned) return true;

  const lower = cleaned.toLowerCase();
  if (LEGACY_PLACEHOLDER_NAMES.has(lower)) return true;
  if (containsEmailOrAt(cleaned)) return true;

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

/**
 * Validates user-entered display names (manual sign-up and profile update).
 * Allows Unicode letters, marks, spaces, hyphens, apostrophes, and periods.
 */
export function validateDisplayNameInput(
  raw: string,
  options?: { email?: string | null; emptyMessage?: string },
): { ok: true; value: string } | { ok: false; message: string } {
  const cleaned = collapseDisplayNameWhitespace(raw);
  if (!cleaned) {
    return {
      ok: false,
      message: options?.emptyMessage ?? 'Enter your name to create an account.',
    };
  }
  if (Array.from(cleaned).length > DISPLAY_NAME_MAX_LENGTH) {
    return {
      ok: false,
      message: `Use ${DISPLAY_NAME_MAX_LENGTH} characters or fewer for your name.`,
    };
  }
  if (containsEmailOrAt(cleaned)) {
    return {
      ok: false,
      message: 'Enter your display name, not an email address.',
    };
  }
  return { ok: true, value: cleaned };
}

/**
 * Returns a safe, normalized display name from a verified user record, or null
 * when missing or equal to an email address, email local-part, or legacy placeholder.
 */
export function normalizeVerifiedDisplayName(
  rawName: unknown,
  email?: string | null,
): string | null {
  if (typeof rawName !== 'string') return null;
  if (isLegacyDefaultName(rawName, email)) return null;
  const cleaned = collapseDisplayNameWhitespace(rawName);
  if (!cleaned) return null;
  return Array.from(cleaned).length > DISPLAY_NAME_MAX_LENGTH
    ? Array.from(cleaned).slice(0, DISPLAY_NAME_MAX_LENGTH).join('').trim()
    : cleaned;
}

/**
 * Display label for closed account chrome (mobile and desktop).
 * Falls back strictly to generic `'Account'`, never to email or email prefix.
 */
export function getDisplayLabel(
  user: Pick<AuthUser, 'name' | 'email'> | null | undefined,
): string {
  return normalizeVerifiedDisplayName(user?.name, user?.email) ?? GENERIC_ACCOUNT_LABEL;
}

/**
 * Extracts a warm, safe first name for welcome copy.
 * Skips common honorific prefixes (`Dr.`, `Prof.`, `Mr.`, `Mrs.`, `Ms.`) when followed by a name token.
 */
export function getFirstName(
  user: Pick<AuthUser, 'name' | 'email'> | null | undefined,
): string | null {
  const full = normalizeVerifiedDisplayName(user?.name, user?.email);
  if (!full) return null;
  const parts = full.split(' ').filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length >= 2 && HONORIFIC_PREFIX_RE.test(parts[0])) {
    return parts[1];
  }
  return parts[0];
}
