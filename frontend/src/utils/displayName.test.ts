import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildBetterAuthOptions,
  isLegacyDefaultName as serverIsLegacyDefaultName,
  resolveGoogleNameBackfill,
} from '../../api/_auth.ts';
import { loadSelfHostedAuthConfig } from '../../api/_authConfig.ts';
import {
  DISPLAY_NAME_MAX_LENGTH,
  GENERIC_ACCOUNT_LABEL,
  getDisplayLabel,
  getFirstName,
  isLegacyDefaultName,
  normalizeVerifiedDisplayName,
  validateDisplayNameInput,
} from './displayName.ts';

const VALID_ENV = {
  BETTER_AUTH_SECRET: 'b'.repeat(48),
  BETTER_AUTH_URL: 'https://aura-preview.vercel.app',
  AUTH_DATABASE_URL:
    'postgresql://user:pass@ep-test-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require',
  AUTH_ENABLE_EMAIL_PASSWORD: 'true',
  GOOGLE_CLIENT_ID: '123456789-test.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'GOCSPX-test-secret-value-not-real',
};

test('validateDisplayNameInput trims, collapses whitespace, supports Unicode, and rejects blank/email/oversized', () => {
  assert.deepEqual(validateDisplayNameInput('   Ananya   Sen  '), {
    ok: true,
    value: 'Ananya Sen',
  });
  assert.deepEqual(validateDisplayNameInput('অনন্যা  সেন'), {
    ok: true,
    value: 'অনন্যা সেন',
  });
  assert.deepEqual(validateDisplayNameInput('José María\u202E O’Connor'), {
    ok: true,
    value: 'José María O’Connor',
  });
  assert.deepEqual(validateDisplayNameInput('李明'), {
    ok: true,
    value: '李明',
  });

  assert.equal(validateDisplayNameInput('   ').ok, false);
  assert.equal(validateDisplayNameInput('\u200B\u202E\uFEFF').ok, false);
  assert.equal(validateDisplayNameInput('student@uni.edu').ok, false);
  assert.equal(validateDisplayNameInput('Person <student@uni.edu>').ok, false);
  assert.equal(validateDisplayNameInput('name@localhost').ok, false);
  assert.equal(validateDisplayNameInput('a'.repeat(DISPLAY_NAME_MAX_LENGTH + 1)).ok, false);
  assert.equal(validateDisplayNameInput('a'.repeat(DISPLAY_NAME_MAX_LENGTH)).ok, true);
});

test('normalizeVerifiedDisplayName and getDisplayLabel never fall back to email, embedded email, or legacy email local-part while preserving legitimate capitalized simple names', () => {
  assert.equal(normalizeVerifiedDisplayName('ananya.das', 'ananya.das@gmail.com'), null);
  assert.equal(normalizeVerifiedDisplayName('ANANYA.DAS', 'ananya.das@gmail.com'), null);
  assert.equal(normalizeVerifiedDisplayName('alex', 'alex@uni.edu'), null);
  assert.equal(normalizeVerifiedDisplayName('Alex99', 'alex99@uni.edu'), null);
  assert.equal(normalizeVerifiedDisplayName('Alex', 'alex@uni.edu'), 'Alex');
  assert.equal(normalizeVerifiedDisplayName('ananya.das@gmail.com', 'ananya.das@gmail.com'), null);
  assert.equal(normalizeVerifiedDisplayName('Person <ananya.das@gmail.com>', 'ananya.das@gmail.com'), null);
  assert.equal(normalizeVerifiedDisplayName('other@domain.edu', 'ananya@gmail.com'), null);
  assert.equal(normalizeVerifiedDisplayName('AURA user', 'ananya@gmail.com'), null);
  assert.equal(normalizeVerifiedDisplayName('', 'ananya@gmail.com'), null);
  assert.equal(normalizeVerifiedDisplayName(null, 'ananya@gmail.com'), null);
  assert.equal(normalizeVerifiedDisplayName('Ananya Das', 'ananya.das@gmail.com'), 'Ananya Das');

  assert.equal(getDisplayLabel({ name: 'ananya.das', email: 'ananya.das@gmail.com' }), GENERIC_ACCOUNT_LABEL);
  assert.equal(getDisplayLabel({ name: 'Person <ananya@gmail.com>', email: 'ananya@gmail.com' }), GENERIC_ACCOUNT_LABEL);
  assert.equal(getDisplayLabel({ name: 'ananya.das@gmail.com', email: 'ananya.das@gmail.com' }), GENERIC_ACCOUNT_LABEL);
  assert.equal(getDisplayLabel({ name: null, email: 'ananya.das@gmail.com' }), GENERIC_ACCOUNT_LABEL);
  assert.equal(getDisplayLabel({ name: 'Ananya Das', email: 'ananya.das@gmail.com' }), 'Ananya Das');
  assert.equal(isLegacyDefaultName('ananya.das', 'ananya.das@gmail.com'), true);
  assert.equal(isLegacyDefaultName('alex', 'alex@uni.edu'), true);
  assert.equal(isLegacyDefaultName('Alex', 'alex@uni.edu'), false);
  assert.equal(isLegacyDefaultName('Person <alex@uni.edu>', 'alex@uni.edu'), true);
  assert.equal(isLegacyDefaultName('Ananya Das', 'ananya.das@gmail.com'), false);
});

test('getFirstName extracts warm first name, skips honorifics, handles Unicode and missing names', () => {
  assert.equal(getFirstName({ name: 'Ananya Sen', email: 'as@uni.edu' }), 'Ananya');
  assert.equal(getFirstName({ name: 'Dr. Ananya Sen', email: 'as@uni.edu' }), 'Ananya');
  assert.equal(getFirstName({ name: 'Prof. José María', email: 'jm@uni.edu' }), 'José');
  assert.equal(getFirstName({ name: 'অনন্যা সেন', email: 'as@uni.edu' }), 'অনন্যা');
  assert.equal(getFirstName({ name: '李明', email: 'lm@uni.edu' }), '李明');
  assert.equal(getFirstName({ name: 'ananya', email: 'ananya@uni.edu' }), null);
  assert.equal(getFirstName({ name: 'AURA user', email: 'ananya@uni.edu' }), null);
  assert.equal(getFirstName({ name: null, email: 'ananya@uni.edu' }), null);
});

test('server Google name backfill replaces legacy email-prefix/default names and preserves intentional names', () => {
  assert.equal(serverIsLegacyDefaultName('ananya.das', 'ananya.das@gmail.com'), true);
  assert.equal(
    resolveGoogleNameBackfill('ananya.das', 'ananya.das@gmail.com', 'Ananya Das'),
    'Ananya Das',
  );
  assert.equal(
    resolveGoogleNameBackfill('ANANYA.DAS', 'ananya.das@gmail.com', '  Ananya   Das  '),
    'Ananya Das',
  );
  assert.equal(
    resolveGoogleNameBackfill('', 'ananya.das@gmail.com', 'Ananya Das'),
    'Ananya Das',
  );
  assert.equal(
    resolveGoogleNameBackfill('AURA user', 'ananya.das@gmail.com', 'Ananya Das'),
    'Ananya Das',
  );
  assert.equal(
    resolveGoogleNameBackfill('ananya.das@gmail.com', 'ananya.das@gmail.com', 'Ananya Das'),
    'Ananya Das',
  );

  // Never overwrite intentional names!
  assert.equal(
    resolveGoogleNameBackfill('Ananya (MTech)', 'ananya.das@gmail.com', 'Ananya Das'),
    null,
  );
  assert.equal(
    resolveGoogleNameBackfill('Dr. Sen', 'ananya.das@gmail.com', 'Ananya Das'),
    null,
  );

  // Never backfill with missing, email, or email-prefix values!
  assert.equal(
    resolveGoogleNameBackfill('ananya.das', 'ananya.das@gmail.com', ''),
    null,
  );
  assert.equal(
    resolveGoogleNameBackfill('ananya.das', 'ananya.das@gmail.com', 'ananya.das'),
    null,
  );
  assert.equal(
    resolveGoogleNameBackfill('ananya.das', 'ananya.das@gmail.com', 'ananya.das@gmail.com'),
    null,
  );
  assert.equal(
    resolveGoogleNameBackfill('ananya.das', 'ananya.das@gmail.com', 'Person <ananya.das@gmail.com>'),
    null,
  );
  assert.equal(
    resolveGoogleNameBackfill('alex', 'alex@uni.edu', 'Alex Rivera'),
    'Alex Rivera',
  );
  assert.equal(
    resolveGoogleNameBackfill('Alex', 'alex@uni.edu', 'Alex Rivera'),
    null,
  );
});

test('buildBetterAuthOptions validates manual signup name, preserves deliberate names on Google sign-in, and backfills legacy linked users without touching email', async () => {
  const loaded = loadSelfHostedAuthConfig(VALID_ENV);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;

  const opts = buildBetterAuthOptions(loaded.config, {} as never);

  // Must NOT blindly enable overrideUserInfoOnSignIn (which overwrites email and intentional names).
  assert.equal(
    (opts.socialProviders.google as { overrideUserInfoOnSignIn?: boolean }).overrideUserInfoOnSignIn,
    undefined,
  );

  // Manual signup rejects blank name and trims valid Unicode name.
  await assert.rejects(
    async () =>
      opts.hooks.before({
        path: '/sign-up/email',
        body: { email: 'new@uni.edu', password: 'password123', name: '   ' },
        context: {},
      } as never),
    (err: unknown) =>
      typeof err === 'object' &&
      err !== null &&
      'body' in err &&
      (err as { body?: { code?: string } }).body?.code === 'INVALID_NAME',
  );

  const normalized = await opts.hooks.before({
    path: '/sign-up/email',
    body: { email: 'new@uni.edu', password: 'password123', name: '  অনন্যা   সেন ' },
    context: {},
  } as never);
  assert.deepEqual(normalized, {
    context: {
      body: { email: 'new@uni.edu', password: 'password123', name: 'অনন্যা সেন' },
    },
  });

  // Google user.create.before clears email-prefix/email names instead of persisting them.
  const googleCreateEmailName = await opts.databaseHooks.user.create.before(
    { id: 'u-google-1', email: 'legacy.user@gmail.com', name: 'legacy.user' },
    { path: '/callback/:id' } as never,
  );
  assert.equal(googleCreateEmailName?.data?.name, '');

  // Google sign-in validateUserInfo backfills ONLY name for legacy linked user whose name is email local part.
  const updates: Array<{ id: string; data: Record<string, unknown> }> = [];
  const legacyUser = {
    id: 'legacy-1',
    email: 'ananya.das@gmail.com',
    name: 'ananya.das',
  };
  await opts.user.validateUserInfo(
    {
      user: { id: legacyUser.id, email: legacyUser.email, name: 'Ananya Das' },
      source: {
        method: 'oauth',
        action: 'sign-in',
        oauth: { providerId: 'google', profile: { name: 'Ananya Das' } },
      },
    } as never,
    {
      context: {
        internalAdapter: {
          findUserById: async (id: string) => (id === legacyUser.id ? legacyUser : null),
          updateUser: async (id: string, data: Record<string, unknown>) => {
            updates.push({ id, data });
            return { ...legacyUser, ...data };
          },
        },
      },
    } as never,
  );
  assert.deepEqual(updates, [{ id: 'legacy-1', data: { name: 'Ananya Das' } }]);
  assert.equal('email' in updates[0].data, false);

  // Deliberate name is NEVER overwritten on Google sign-in.
  const deliberateUpdates: Array<{ id: string; data: Record<string, unknown> }> = [];
  const customUser = {
    id: 'custom-1',
    email: 'ananya.das@gmail.com',
    name: 'Dr. Ananya Sen',
  };
  await opts.user.validateUserInfo(
    {
      user: { id: customUser.id, email: customUser.email, name: 'Ananya Das' },
      source: {
        method: 'oauth',
        action: 'sign-in',
        oauth: { providerId: 'google', profile: { name: 'Ananya Das' } },
      },
    } as never,
    {
      context: {
        internalAdapter: {
          findUserById: async (id: string) => (id === customUser.id ? customUser : null),
          updateUser: async (id: string, data: Record<string, unknown>) => {
            deliberateUpdates.push({ id, data });
            return { ...customUser, ...data };
          },
        },
      },
    } as never,
  );
  assert.deepEqual(deliberateUpdates, []);

  // Explicit link-account defers backfill until hooks.after confirms a non-error redirect!
  const linkErrUpdates: Array<{ id: string; data: Record<string, unknown> }> = [];
  const fakeReq = new Request('https://aura-preview.vercel.app/api/auth/callback/google');
  await opts.user.validateUserInfo(
    {
      user: { id: legacyUser.id, email: legacyUser.email, name: 'Ananya Das' },
      source: {
        method: 'oauth',
        action: 'link-account',
        oauth: { providerId: 'google', profile: { name: 'Ananya Das' } },
      },
    } as never,
    {
      request: fakeReq,
      context: {
        internalAdapter: {
          findUserById: async (id: string) => (id === legacyUser.id ? legacyUser : null),
          updateUser: async (id: string, data: Record<string, unknown>) => {
            linkErrUpdates.push({ id, data });
            return { ...legacyUser, ...data };
          },
        },
      },
    } as never,
  );
  assert.equal(linkErrUpdates.length, 0);

  // Error redirect must NOT backfill.
  await opts.hooks.after({
    request: fakeReq,
    context: {
      responseHeaders: new Headers({ location: 'https://aura-preview.vercel.app/?error=email_does_not_match' }),
      internalAdapter: {
        findUserById: async () => legacyUser,
        updateUser: async (id: string, data: Record<string, unknown>) => {
          linkErrUpdates.push({ id, data });
          return { ...legacyUser, ...data };
        },
      },
    },
  } as never);
  assert.equal(linkErrUpdates.length, 0);

  // Clean redirect DOES backfill only name.
  const linkOkUpdates: Array<{ id: string; data: Record<string, unknown> }> = [];
  const okReq = new Request('https://aura-preview.vercel.app/api/auth/callback/google');
  await opts.user.validateUserInfo(
    {
      user: { id: legacyUser.id, email: legacyUser.email, name: 'Ananya Das' },
      source: {
        method: 'oauth',
        action: 'link-account',
        oauth: { providerId: 'google', profile: { name: 'Ananya Das' } },
      },
    } as never,
    {
      request: okReq,
      context: {
        internalAdapter: {
          findUserById: async () => legacyUser,
          updateUser: async (id: string, data: Record<string, unknown>) => {
            linkOkUpdates.push({ id, data });
            return { ...legacyUser, ...data };
          },
        },
      },
    } as never,
  );
  await opts.hooks.after({
    request: okReq,
    context: {
      responseHeaders: new Headers({ location: 'https://aura-preview.vercel.app/' }),
      internalAdapter: {
        findUserById: async () => legacyUser,
        updateUser: async (id: string, data: Record<string, unknown>) => {
          linkOkUpdates.push({ id, data });
          return { ...legacyUser, ...data };
        },
      },
    },
  } as never);
  assert.deepEqual(linkOkUpdates, [{ id: 'legacy-1', data: { name: 'Ananya Das' } }]);
});
