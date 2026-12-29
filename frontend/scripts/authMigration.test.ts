import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { betterAuth } from 'better-auth';
import { hashPassword } from 'better-auth/crypto';
import { getMigrations } from 'better-auth/db/migration';
import { Pool } from 'pg';
import { buildBetterAuthOptions } from '../api/_auth.ts';
import { loadSelfHostedAuthConfig } from '../api/_authConfig.ts';
import {
  MigrationSafetyError,
  PG_DRIVER_ENV_OVERRIDES,
  RESERVED_DEMO_OWNER_ID,
  type SourceSnapshot,
  type TargetSchemaInspection,
  applyMigrationPlanToLocalTarget,
  assertDisposableLocalTarget,
  assertJwksHasNoPrivateKeys,
  assertNoPgDriverEnvOverrides,
  assertProductionImportDisabled,
  assertReportHasNoSecrets,
  assertSafeSyntheticSourceSchema,
  assertSafeTargetSchema,
  auditAppOwners,
  buildMigrationPlan,
  buildStrictLocalPoolConfig,
  classifyPasswordHash,
  introspectTargetSchema,
  parsePostgresConnection,
  readSourceSnapshot,
  verifyConnectedDisposableLocalTarget,
  withReadOnlyTransaction,
} from './authMigrationCore.ts';

const NOW = new Date('2026-12-26T00:00:00.000Z');
const SAMPLE_SCRYPT_HASH = `${'a'.repeat(32)}:${'b'.repeat(128)}`;
const SAMPLE_BCRYPT_HASH = '$2b$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234';
const SAMPLE_ARGON2_HASH = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdHNhbHQ$aGFzaGhhc2g';

function makeBaseTarget(supportsBanFields = false, supportsRoleField = false): TargetSchemaInspection {
  const userColumns = ['id', 'name', 'email', 'emailVerified', 'image', 'createdAt', 'updatedAt'];
  if (supportsBanFields) {
    userColumns.push('banned', 'banReason', 'banExpires');
  }
  if (supportsRoleField) {
    userColumns.push('role');
  }
  return {
    schemaName: 'public',
    hasUserTable: true,
    hasAccountTable: true,
    hasSessionTable: true,
    hasVerificationTable: true,
    hasJwksTable: true,
    userColumns,
    accountColumns: [
      'id', 'accountId', 'providerId', 'userId', 'accessToken', 'refreshToken',
      'idToken', 'accessTokenExpiresAt', 'refreshTokenExpiresAt', 'scope',
      'password', 'createdAt', 'updatedAt',
    ],
    missingUserColumns: [],
    missingAccountColumns: [],
    supportsBanFields,
    supportsRoleField,
  };
}

function makeBaseSnapshot(): SourceSnapshot {
  return {
    schema: {
      schemaName: 'neon_auth',
      presentTables: ['user', 'account', 'session', 'verification'],
      userColumns: [
        'id', 'name', 'email', 'emailVerified', 'image', 'createdAt', 'updatedAt',
        'role', 'banned', 'banReason', 'banExpires',
      ],
      accountColumns: [
        'id', 'accountId', 'providerId', 'userId', 'accessToken', 'refreshToken',
        'idToken', 'accessTokenExpiresAt', 'refreshTokenExpiresAt', 'scope',
        'password', 'createdAt', 'updatedAt',
      ],
      userColumnTypes: {
        id: 'uuid',
        name: 'text',
        email: 'text',
        emailVerified: 'boolean',
        image: 'text',
        createdAt: 'timestamp with time zone',
        updatedAt: 'timestamp with time zone',
        role: 'text',
        banned: 'boolean',
        banReason: 'text',
        banExpires: 'timestamp with time zone',
      },
      accountColumnTypes: {
        id: 'uuid',
        accountId: 'text',
        providerId: 'text',
        userId: 'uuid',
        accessToken: 'text',
        refreshToken: 'text',
        idToken: 'text',
        accessTokenExpiresAt: 'timestamp with time zone',
        refreshTokenExpiresAt: 'timestamp with time zone',
        scope: 'text',
        password: 'text',
        createdAt: 'timestamp with time zone',
        updatedAt: 'timestamp with time zone',
      },
      userTimestampColumnsWithoutTz: [],
      accountTimestampColumnsWithoutTz: [],
      missingUserColumns: [],
      missingAccountColumns: [],
      hasBannedColumn: true,
      hasBanReasonColumn: true,
      hasBanExpiresColumn: true,
      hasDisabledColumn: false,
      hasDeletedAtColumn: false,
      hasIsDeletedColumn: false,
      hasTwoFactorEnabledColumn: false,
      hasRoleColumn: true,
      hasLegacyUsersSync: false,
      tableRowCounts: { user: 2, account: 3, session: 4, verification: 1 },
      unexpectedTables: [],
    },
    users: [
      {
        id: '11111111-1111-4111-8111-111111111101',
        name: 'Alice',
        email: 'Alice@Example.Invalid',
        emailVerified: true,
        image: null,
        createdAt: NOW,
        updatedAt: NOW,
        banned: false,
        banReason: null,
        banExpires: null,
        disabled: null,
        deletedAt: null,
        isDeleted: null,
        twoFactorEnabled: null,
        role: 'user',
      },
      {
        id: '22222222-2222-4222-8222-222222222202',
        name: 'Bob',
        email: 'bob@example.invalid',
        emailVerified: false,
        image: null,
        createdAt: NOW,
        updatedAt: NOW,
        banned: false,
        banReason: null,
        banExpires: null,
        disabled: null,
        deletedAt: null,
        isDeleted: null,
        twoFactorEnabled: null,
        role: 'user',
      },
    ],
    accounts: [
      {
        id: 'aaaa1111-1111-4111-8111-111111111101',
        accountId: '11111111-1111-4111-8111-111111111101',
        providerId: 'credential',
        userId: '11111111-1111-4111-8111-111111111101',
        scope: null,
        hasPassword: true,
        password: SAMPLE_SCRYPT_HASH,
        passwordHashClass: 'better_auth_scrypt',
        hasAnyOauthToken: false,
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: 'aaaa1111-1111-4111-8111-111111111102',
        accountId: 'google-sub-1',
        providerId: 'google',
        userId: '11111111-1111-4111-8111-111111111101',
        scope: 'openid email profile',
        hasPassword: false,
        password: null,
        passwordHashClass: 'missing',
        hasAnyOauthToken: true,
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: 'bbbb2222-2222-4222-8222-222222222201',
        accountId: 'google-sub-2',
        providerId: 'google',
        userId: '22222222-2222-4222-8222-222222222202',
        scope: 'openid email profile',
        hasPassword: false,
        password: null,
        passwordHashClass: 'missing',
        hasAnyOauthToken: false,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
  };
}

function cleanCliEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of PG_DRIVER_ENV_OVERRIDES) {
    delete env[key];
  }
  delete env.SOURCE_DATABASE_URL;
  delete env.TARGET_AUTH_DATABASE_URL;
  delete env.APP_DATABASE_URL;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) {
      delete env[k];
    } else {
      env[k] = v;
    }
  }
  return env;
}

function runCliExpectFailure(args: string[], expectedCode: string, envExtra: Record<string, string | undefined> = {}): void {
  assert.throws(
    () =>
      execFileSync(
        './node_modules/.bin/tsx',
        ['scripts/migrateUsersFromNeonAuth.ts', ...args],
        {
          cwd: process.cwd(),
          env: cleanCliEnv(envExtra),
          stdio: 'pipe',
        },
      ),
    (err: unknown) => {
      const stderr = (err as { stderr?: Buffer }).stderr?.toString('utf8') ?? '';
      assert.ok(
        stderr.includes(expectedCode),
        `Expected error code ${expectedCode} for args ${JSON.stringify(args)}, got stderr: ${stderr}`,
      );
      return true;
    },
  );
}

test('write guards block non-local hosts, query overrides, ambiguous names, env overrides, and unsafe schemas', () => {
  const cleanEnv = {};

  // Non-local host
  assert.throws(
    () =>
      assertDisposableLocalTarget(
        'postgresql://user:pass@ep-prod.ap-southeast-1.aws.neon.tech/aura_auth_rehearsal',
        { confirmDisposableLocal: true, env: cleanEnv },
      ),
    (err: unknown) => err instanceof MigrationSafetyError && err.code === 'NON_LOCAL_TARGET_FORBIDDEN',
  );

  // Ambiguous / test-substring DB names
  for (const badDb of [
    'production_db',
    'test_prod',
    'prod_test',
    'neondb_test',
    'production_rehearsal',
    'aura_auth_rehearsal_prod',
    'aura_test_live',
    'tmp_real',
    'contest_db',
    'latest_db',
    'my_disposable_prod',
    'aura_prod_rehearsal',
    'aura_auth_rehearsal_UPPER',
    'aura_auth_rehearsal_xyz',
  ]) {
    assert.throws(
      () =>
        assertDisposableLocalTarget(`postgresql://postgres@127.0.0.1:5432/${badDb}`, {
          confirmDisposableLocal: true,
          env: cleanEnv,
        }),
      (err: unknown) =>
        err instanceof MigrationSafetyError && err.code === 'NON_DISPOSABLE_DB_NAME',
      `Expected DB name "${badDb}" to be rejected`,
    );
  }

  // Strict disposable DB names pass
  for (const goodDb of [
    'aura_auth_rehearsal',
    'aura_app_rehearsal',
    'aura_auth_cli_rehearsal',
    'aura_auth_rehearsal_0123abcd',
    'aura_auth_disposable_deadbeef01',
  ]) {
    const ok = assertDisposableLocalTarget(`postgresql://postgres@127.0.0.1:54329/${goodDb}`, {
      confirmDisposableLocal: true,
      env: cleanEnv,
    });
    assert.equal(ok.isLocal, true);
    assert.equal(ok.isDisposableName, true);
  }

  // URL query overrides rejected on disposable write targets
  for (const badUrl of [
    'postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?host=evil.neon.tech',
    'postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?hostaddr=1.2.3.4',
    'postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?port=9999',
    'postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?dbname=neondb',
    'postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?database=neondb',
    'postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?db=neondb',
    'postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?options=-csearch_path%3Dneon_auth',
    'postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?service=prod',
    'postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?sslrootcert=/etc/passwd',
    'postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?user=admin',
    'postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?password=secret',
    'postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?sslmode=require',
    'postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal?sslmode=disable&sslmode=disable',
  ]) {
    assert.throws(
      () => assertDisposableLocalTarget(badUrl, { confirmDisposableLocal: true, env: cleanEnv }),
      (err: unknown) =>
        err instanceof MigrationSafetyError && err.code === 'FORBIDDEN_URL_QUERY_PARAM',
      `Expected URL "${badUrl}" to be rejected`,
    );
  }

  // Non-canonical IPs, multi-host, sockets, fragments, encoded slashes
  for (const badHostUrl of [
    'postgresql://postgres@0x7f000001:5432/aura_auth_rehearsal',
    'postgresql://postgres@2130706433:5432/aura_auth_rehearsal',
    'postgresql://postgres@127.1:5432/aura_auth_rehearsal',
    'postgresql://postgres@0.0.0.0:5432/aura_auth_rehearsal',
    'postgresql://postgres@127.0.0.1,evil.example:5432/aura_auth_rehearsal',
    'postgresql://postgres@%2fvar%2frun%2fpostgresql/aura_auth_rehearsal',
    '/var/run/postgresql aura_auth_rehearsal',
    'postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal#frag',
    'postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal%2Fprod',
  ]) {
    assert.throws(
      () => assertDisposableLocalTarget(badHostUrl, { confirmDisposableLocal: true, env: cleanEnv }),
      (err: unknown) => err instanceof MigrationSafetyError,
      `Expected malformed/non-canonical URL "${badHostUrl}" to be rejected`,
    );
  }

  // Read-only URLs still reject host/db/options overrides, while allowing Neon sslmode/channel_binding
  const neonRo = parsePostgresConnection(
    'postgresql://ro:pw@ep-example.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require',
  );
  assert.equal(neonRo.isLocal, false);
  assert.throws(
    () => parsePostgresConnection('postgresql://ro:pw@ep-example.neon.tech/neondb?host=other.host'),
    (err: unknown) => err instanceof MigrationSafetyError && err.code === 'FORBIDDEN_URL_QUERY_PARAM',
  );
  assert.throws(
    () => parsePostgresConnection('postgresql://ro:pw@ep-example.neon.tech/neondb?options=-cfoo%3Dbar'),
    (err: unknown) => err instanceof MigrationSafetyError && err.code === 'FORBIDDEN_URL_QUERY_PARAM',
  );

  // PG* driver env overrides fail closed
  for (const key of [
    'PGHOST',
    'PGHOSTADDR',
    'PGPORT',
    'PGDATABASE',
    'PGOPTIONS',
    'PGSERVICE',
    'PGSERVICEFILE',
    'PGSSLMODE',
    'PGSSLROOTCERT',
    'PGUSER',
    'PGPASSWORD',
    'PGPASSFILE',
    'PGTARGETSESSIONATTRS',
    'PGREPLICATION',
    'PGCLIENTENCODING',
  ]) {
    assert.throws(
      () => assertNoPgDriverEnvOverrides({ [key]: 'override-value' }),
      (err: unknown) =>
        err instanceof MigrationSafetyError &&
        err.code === 'PG_ENV_OVERRIDE_FORBIDDEN' &&
        err.message.includes(key) &&
        !err.message.includes('override-value'),
    );
  }

  // Unsafe target schemas and synthetic source schemas
  for (const badSchema of ['neon_auth', 'neon_auth_copy', 'neon_internal', 'pg_catalog', 'pg_temp_1', 'information_schema', 'aura_embedding']) {
    assert.throws(
      () => assertSafeTargetSchema(badSchema),
      (err: unknown) => err instanceof MigrationSafetyError && err.code === 'FORBIDDEN_TARGET_SCHEMA',
    );
  }
  for (const badSrc of ['neon_auth', 'public', 'pg_catalog', 'information_schema', 'users', 'aura_app']) {
    assert.throws(
      () => assertSafeSyntheticSourceSchema(badSrc),
      (err: unknown) => err instanceof MigrationSafetyError && err.code === 'FORBIDDEN_SYNTHETIC_SOURCE_SCHEMA',
    );
  }
  assert.equal(assertSafeSyntheticSourceSchema('synthetic_neon_auth'), 'synthetic_neon_auth');
  assert.equal(assertSafeSyntheticSourceSchema('synthetic_neon_auth_01ab'), 'synthetic_neon_auth_01ab');

  // Confirmation, source==target, and explicit pool config without connectionString
  assert.throws(
    () =>
      assertDisposableLocalTarget('postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal', {
        confirmDisposableLocal: false,
        env: cleanEnv,
      }),
    (err: unknown) => err instanceof MigrationSafetyError && err.code === 'CONFIRMATION_REQUIRED',
  );
  assert.throws(
    () =>
      assertDisposableLocalTarget('postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal', {
        confirmDisposableLocal: true,
        sourceUrl: 'postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal',
        sourceSchema: 'public',
        targetSchema: 'public',
        env: cleanEnv,
      }),
    (err: unknown) => err instanceof MigrationSafetyError && err.code === 'SOURCE_EQUALS_TARGET',
  );
  const poolCfg = buildStrictLocalPoolConfig(
    'postgresql://postgres@127.0.0.1:54329/aura_auth_rehearsal?sslmode=disable',
    { confirmDisposableLocal: true, env: cleanEnv },
  );
  assert.equal('connectionString' in poolCfg, false);
  assert.equal(poolCfg.host, '127.0.0.1');
  assert.equal(poolCfg.port, 54329);
  assert.equal(poolCfg.database, 'aura_auth_rehearsal');
  assert.equal(poolCfg.ssl, false);

  // Production import hard-disabled
  assert.throws(
    () => assertProductionImportDisabled('postgresql://postgres@ep-prod.neon.tech/neondb'),
    (err: unknown) => err instanceof MigrationSafetyError && err.code === 'PRODUCTION_IMPORT_DISABLED',
  );
  assert.throws(
    () => assertProductionImportDisabled('postgresql://postgres@127.0.0.1:5432/aura_auth_rehearsal'),
    (err: unknown) => err instanceof MigrationSafetyError && err.code === 'PRODUCTION_IMPORT_DISABLED',
  );
});

test('applyMigrationPlanToLocalTarget refuses non-synthetic writes and non-.invalid emails before connecting', async () => {
  const plan = buildMigrationPlan(makeBaseSnapshot(), makeBaseTarget(false, false));
  const dummyPool = {
    connect: async () => {
      throw new Error('SHOULD_NOT_CONNECT');
    },
  } as unknown as Pool;

  await assert.rejects(
    () =>
      applyMigrationPlanToLocalTarget(
        dummyPool,
        'postgresql://postgres@127.0.0.1:54329/aura_auth_rehearsal',
        plan,
        { confirmDisposableLocal: true, env: {} },
      ),
    (err: unknown) => err instanceof MigrationSafetyError && err.code === 'NON_SYNTHETIC_WRITE_FORBIDDEN',
  );

  const realEmailSnap = makeBaseSnapshot();
  realEmailSnap.users[0].email = 'real.user@gmail.com';
  const realEmailPlan = buildMigrationPlan(realEmailSnap, makeBaseTarget(false, false));
  await assert.rejects(
    () =>
      applyMigrationPlanToLocalTarget(
        dummyPool,
        'postgresql://postgres@127.0.0.1:54329/aura_auth_rehearsal',
        realEmailPlan,
        { confirmDisposableLocal: true, syntheticRehearsalOnly: true, env: {} },
      ),
    (err: unknown) => err instanceof MigrationSafetyError && err.code === 'NON_SYNTHETIC_EMAIL_FORBIDDEN',
  );
});

test('assertJwksHasNoPrivateKeys accepts public EdDSA JWKS and rejects private fields', () => {
  assertJwksHasNoPrivateKeys({
    keys: [{ kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', x: 'abc', kid: 'k1' }],
  });
  assert.throws(
    () =>
      assertJwksHasNoPrivateKeys({
        keys: [{ kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', x: 'abc', d: 'secret' }],
      }),
    (err: unknown) => err instanceof MigrationSafetyError && err.code === 'JWKS_CONTAINS_PRIVATE_KEY',
  );
});

test('classifyPasswordHash classifies hash formats without exposing raw values', () => {
  assert.equal(classifyPasswordHash(null), 'missing');
  assert.equal(classifyPasswordHash(''), 'missing');
  assert.equal(classifyPasswordHash(SAMPLE_SCRYPT_HASH), 'better_auth_scrypt');
  assert.equal(classifyPasswordHash(SAMPLE_BCRYPT_HASH), 'bcrypt');
  assert.equal(classifyPasswordHash(SAMPLE_ARGON2_HASH), 'argon2');
  assert.equal(classifyPasswordHash('$scrypt$n=16384,r=8,p=1$abc$def'), 'scrypt_mcf');
  assert.equal(classifyPasswordHash('$pbkdf2-sha256$10000$abc$def'), 'pbkdf2');
  assert.equal(classifyPasswordHash('mystery-hash'), 'unknown');
});

test('buildMigrationPlan accepts live-Ohio-shaped UUID/camelCase snapshot including Google-only user and warns on default role', () => {
  const plan = buildMigrationPlan(makeBaseSnapshot(), makeBaseTarget(false, false));
  assert.equal(plan.blockingErrors.length, 0);
  assert.equal(plan.summary.plannedUserCount, 2);
  assert.equal(plan.summary.plannedCredentialAccountCount, 1);
  assert.equal(plan.summary.plannedGoogleAccountCount, 2);
  assert.equal(plan.summary.unverifiedUserCount, 1);
  assert.equal(plan.summary.oauthTokensStrippedCount, 1);
  assert.equal(plan.summary.emailCaseNormalizedCount, 1);
  assert.equal(plan.summary.roleCounts.user, 2);
  assert.equal(plan.plannedUsers[0].id, '11111111-1111-4111-8111-111111111101');
  assert.equal(plan.plannedUsers[0].email, 'alice@example.invalid');
  assert.equal(plan.plannedUsers[0].emailVerified, true);
  assert.equal(plan.plannedUsers[1].emailVerified, false);
  assert.equal(plan.plannedAccounts[1].accountId, 'google-sub-1');
  assert.equal(plan.plannedAccounts[1].password, null);
  // Google-only user Bob migrates cleanly without credential row.
  assert.equal(
    plan.plannedAccounts.filter((a) => a.userId === '22222222-2222-4222-8222-222222222202').length,
    1,
  );
  assert.ok(plan.warnings.some((w) => w.code === 'USER_DEFAULT_ROLE_OMITTED'));
  assert.ok(plan.warnings.some((w) => w.code === 'SESSIONS_EXCLUDED'));
  assert.ok(plan.warnings.some((w) => w.code === 'VERIFICATIONS_EXCLUDED'));
  assert.ok(plan.warnings.some((w) => w.code === 'OAUTH_TOKENS_STRIPPED'));
  assertReportHasNoSecrets(
    { summary: plan.summary, errors: plan.blockingErrors, warnings: plan.warnings },
    [SAMPLE_SCRYPT_HASH, 'Alice@Example.Invalid', 'bob@example.invalid'],
  );
});

test('buildMigrationPlan rejects ambiguous, duplicate, admin role, banned/disabled, naive timestamps warning, __demo__, unsupported, and orphan records', () => {
  const snap = makeBaseSnapshot();
  snap.schema.tableRowCounts.twoFactor = 1;
  snap.schema.presentTables.push('twoFactor', 'users_sync');
  snap.schema.hasLegacyUsersSync = true;
  snap.schema.userTimestampColumnsWithoutTz = ['createdAt'];
  snap.users.push(
    { ...snap.users[0], id: RESERVED_DEMO_OWNER_ID, email: 'demo@example.invalid' },
    { ...snap.users[0], id: 'uid-alice-dup-email', email: 'alice@example.invalid' },
    { ...snap.users[0], id: 'uid-null-verified', email: 'nullver@example.invalid', emailVerified: null },
    { ...snap.users[0], id: 'uid-banned', email: 'banned@example.invalid', banned: true, banReason: 'abuse' },
    { ...snap.users[0], id: 'uid-admin', email: 'admin@example.invalid', role: 'admin' },
    { ...snap.users[0], id: 'uid-disabled', email: 'disabled@example.invalid', disabled: true },
    { ...snap.users[0], id: 'uid-no-accounts', email: 'noacc@example.invalid' },
    { ...snap.users[0], id: ' uid-padded ', email: 'padded@example.invalid' },
    { ...snap.users[0], id: 'uid-bad-hash', email: 'badhash@example.invalid' },
    { ...snap.users[0], id: 'uid-google-pwd', email: 'googlepwd@example.invalid' },
  );
  snap.accounts.push(
    { ...snap.accounts[0], id: 'acc-orphan', userId: 'uid-does-not-exist', accountId: 'uid-does-not-exist' },
    { ...snap.accounts[1], id: 'acc-github', providerId: 'github', accountId: 'gh-1' },
    { ...snap.accounts[1], id: 'acc-dup-google-pa', userId: '22222222-2222-4222-8222-222222222202', accountId: 'google-sub-1' },
    {
      ...snap.accounts[1],
      id: 'acc-google-with-pwd',
      userId: 'uid-google-pwd',
      accountId: 'google-sub-extra',
      hasPassword: true,
      password: SAMPLE_SCRYPT_HASH,
      passwordHashClass: 'better_auth_scrypt',
    },
    {
      ...snap.accounts[0],
      id: 'acc-bcrypt',
      userId: 'uid-bad-hash',
      accountId: 'uid-bad-hash',
      password: SAMPLE_BCRYPT_HASH,
      passwordHashClass: 'bcrypt',
    },
    {
      ...snap.accounts[0],
      id: 'acc-cred-missing-pwd',
      userId: '22222222-2222-4222-8222-222222222202',
      accountId: '22222222-2222-4222-8222-222222222202',
      hasPassword: false,
      password: null,
      passwordHashClass: 'missing',
    },
  );

  const plan = buildMigrationPlan(snap, makeBaseTarget(false, false));
  const codes = new Set(plan.blockingErrors.map((e) => e.code));
  for (const expected of [
    'BLOCKING_FEATURE_TABLE_NONEMPTY',
    'RESERVED_DEMO_SUBJECT',
    'DUPLICATE_EMAIL_NO_MERGE',
    'AMBIGUOUS_EMAIL_VERIFIED',
    'USER_BANNED_UNSUPPORTED_TARGET',
    'USER_ROLE_UNSUPPORTED_TARGET',
    'USER_DISABLED_OR_DELETED',
    'USER_NO_SUPPORTED_ACCOUNTS',
    'MISSING_OR_INVALID_USER_ID',
    'ORPHAN_ACCOUNT',
    'UNSUPPORTED_PROVIDER',
    'DUPLICATE_PROVIDER_ACCOUNT_ID',
    'DUPLICATE_USER_PROVIDER',
    'GOOGLE_ACCOUNT_WITH_PASSWORD',
    'CREDENTIAL_UNSUPPORTED_HASH',
    'CREDENTIAL_MISSING_PASSWORD',
  ]) {
    assert.ok(codes.has(expected), `Expected error code ${expected}, got: ${Array.from(codes).join(', ')}`);
  }
  assert.ok(plan.warnings.some((w) => w.code === 'LEGACY_USERS_SYNC_PRESENT'));
  assert.ok(plan.warnings.some((w) => w.code === 'SOURCE_TIMESTAMP_WITHOUT_TZ'));

  // With admin-plugin banned + role columns present, banned & admin users are accepted.
  const withAdminTarget = buildMigrationPlan(snap, makeBaseTarget(true, true));
  assert.equal(withAdminTarget.blockingErrors.some((e) => e.code === 'USER_BANNED_UNSUPPORTED_TARGET'), false);
  assert.equal(withAdminTarget.blockingErrors.some((e) => e.code === 'USER_ROLE_UNSUPPORTED_TARGET'), false);
  assert.ok(withAdminTarget.blockingErrors.some((e) => e.code === 'USER_DISABLED_OR_DELETED'));

  // Secret scanner blocks leaked hashes/URLs/tokens.
  assert.throws(() => assertReportHasNoSecrets({ x: SAMPLE_SCRYPT_HASH }));
  assert.throws(() => assertReportHasNoSecrets({ x: 'postgresql://u:p@host/db' }));
  assert.throws(() => assertReportHasNoSecrets({ x: 'raw-email' }, ['raw-email']));
});

test('CLI modes fail closed before connecting to any database', () => {
  const localUrl = 'postgresql://postgres@127.0.0.1:54329/aura_auth_rehearsal';

  runCliExpectFailure(['--mode', 'import'], 'PRODUCTION_IMPORT_DISABLED', {
    TARGET_AUTH_DATABASE_URL: localUrl,
  });
  runCliExpectFailure(['--mode', 'rehearse'], 'NON_SYNTHETIC_REHEARSE_FORBIDDEN', {
    SOURCE_DATABASE_URL: localUrl,
    TARGET_AUTH_DATABASE_URL: localUrl,
  });
  runCliExpectFailure(
    ['--mode', 'rehearse', '--confirm-disposable-local'],
    'NON_SYNTHETIC_REHEARSE_FORBIDDEN',
    { TARGET_AUTH_DATABASE_URL: localUrl },
  );
  runCliExpectFailure(['--mode', 'rehearse', '--synthetic'], 'CONFIRMATION_REQUIRED', {
    TARGET_AUTH_DATABASE_URL: localUrl,
  });
  runCliExpectFailure(['--mode', 'audit', '--synthetic'], 'INVALID_FLAG_COMBINATION');
  runCliExpectFailure(['--mode', 'audit', '--confirm-disposable-local'], 'INVALID_FLAG_COMBINATION');
  runCliExpectFailure(['--mode', 'dry-run', '--synthetic'], 'INVALID_FLAG_COMBINATION');
  runCliExpectFailure(
    ['--mode', 'rehearse', '--synthetic', '--confirm-disposable-local', '--source-url-env', 'SOURCE_DATABASE_URL'],
    'INVALID_FLAG_COMBINATION',
    { TARGET_AUTH_DATABASE_URL: localUrl },
  );
  runCliExpectFailure(
    ['--mode', 'audit', '--emit-private-e2e-bundle', '/tmp/should-not-exist.json'],
    'INVALID_FLAG_COMBINATION',
  );
  runCliExpectFailure(
    ['--mode', 'audit', '--mode', 'rehearse'],
    'DUPLICATE_ARGUMENT',
  );
  runCliExpectFailure(
    ['--mode', 'rehearse', '--synthetic', '--confirm-disposable-local'],
    'PG_ENV_OVERRIDE_FORBIDDEN',
    { TARGET_AUTH_DATABASE_URL: localUrl, PGHOST: 'remote.example' },
  );
  runCliExpectFailure(
    ['--mode', 'rehearse', '--synthetic', '--confirm-disposable-local'],
    'FORBIDDEN_URL_QUERY_PARAM',
    { TARGET_AUTH_DATABASE_URL: `${localUrl}?host=remote.example` },
  );
  runCliExpectFailure(
    ['--mode', 'rehearse', '--synthetic', '--confirm-disposable-local', '--target-schema', 'neon_auth'],
    'FORBIDDEN_TARGET_SCHEMA',
    { TARGET_AUTH_DATABASE_URL: localUrl },
  );
  runCliExpectFailure(
    ['--mode', 'rehearse', '--synthetic', '--confirm-disposable-local', '--source-schema', 'neon_auth'],
    'FORBIDDEN_SYNTHETIC_SOURCE_SCHEMA',
    { TARGET_AUTH_DATABASE_URL: localUrl },
  );

  // Reject world/group-readable parent directory for private E2E bundle.
  const publicDir = mkdtempSync(join(tmpdir(), 'aura-pub-dir-test-'));
  try {
    chmodSync(publicDir, 0o755);
    runCliExpectFailure(
      [
        '--mode', 'rehearse', '--synthetic', '--confirm-disposable-local',
        '--emit-private-e2e-bundle', join(publicDir, 'bundle.json'),
      ],
      'PRIVATE_BUNDLE_DIR_INSECURE',
      { TARGET_AUTH_DATABASE_URL: localUrl },
    );
  } finally {
    rmSync(publicDir, { recursive: true, force: true });
  }
});

const PG_URL = process.env.AURA_AUTH_REHEARSAL_PG_URL;

test(
  'PostgreSQL + Better Auth 1.7.31 integration (non-destructive fresh DB, UUID/camelCase live Ohio shape)',
  { skip: !PG_URL },
  async () => {
    const dbUrl = PG_URL!;
    const targetInfo = assertDisposableLocalTarget(dbUrl, {
      confirmDisposableLocal: true,
      env: {},
    });
    const runTag = randomBytes(4).toString('hex');
    const srcSchema = `synthetic_neon_auth_${runTag}`;
    const appAuditSchema = `aura_app_audit_${runTag}`;

    const pool = new Pool(
      buildStrictLocalPoolConfig(dbUrl, { confirmDisposableLocal: true, env: {} }),
    );
    const secret = randomBytes(32).toString('hex');
    const origin = 'http://127.0.0.1:3098';
    const knownPassword = `Rehearsal-${randomBytes(8).toString('hex')}!`;
    const wrongPassword = 'DefinitelyWrongPassword!';
    const scryptHash = await hashPassword(knownPassword);

    const cfgLoaded = loadSelfHostedAuthConfig({
      BETTER_AUTH_SECRET: secret,
      BETTER_AUTH_URL: origin,
      AUTH_DATABASE_URL: dbUrl,
      GOOGLE_CLIENT_ID: 'synth-client.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'synth-secret-not-real',
      AUTH_ENABLE_EMAIL_PASSWORD: 'true',
      AUTH_JWT_ISSUER: origin,
      AUTH_JWT_AUDIENCE: origin,
    });
    assert.equal(cfgLoaded.ok, true);
    if (!cfgLoaded.ok) return;

    try {
      // Verify connected target is fresh loopback disposable DB — NO DROP SCHEMA/TABLE DDL!
      const setup = await pool.connect();
      try {
        await verifyConnectedDisposableLocalTarget(setup, targetInfo, {
          targetSchema: 'public',
          requireTargetSchemaExists: true,
          requireFreshClusterDb: true,
          syntheticSourceSchema: srcSchema,
        });

        // Wrong expected DB/port must fail verification.
        await assert.rejects(
          () =>
            verifyConnectedDisposableLocalTarget(setup, {
              ...targetInfo,
              database: 'aura_auth_rehearsal_000000',
            }),
          (err: unknown) => err instanceof MigrationSafetyError && err.code === 'TARGET_DB_MISMATCH',
        );
        await assert.rejects(
          () =>
            verifyConnectedDisposableLocalTarget(setup, {
              ...targetInfo,
              port: (targetInfo.port ?? 5432) + 1,
            }),
          (err: unknown) => err instanceof MigrationSafetyError && err.code === 'TARGET_PORT_MISMATCH',
        );

        await setup.query(`CREATE SCHEMA "${srcSchema}"`);
        await setup.query(`
          CREATE TABLE "${srcSchema}"."user" (
            "id" uuid PRIMARY KEY,
            "name" text NOT NULL,
            "email" text NOT NULL,
            "emailVerified" boolean NOT NULL,
            "image" text,
            "createdAt" timestamptz NOT NULL,
            "updatedAt" timestamptz NOT NULL,
            "role" text NOT NULL DEFAULT 'user',
            "banned" boolean NOT NULL DEFAULT false,
            "banReason" text,
            "banExpires" timestamptz
          );
          CREATE TABLE "${srcSchema}"."account" (
            "id" uuid PRIMARY KEY,
            "accountId" text NOT NULL,
            "providerId" text NOT NULL,
            "userId" uuid NOT NULL REFERENCES "${srcSchema}"."user"("id"),
            "accessToken" text,
            "refreshToken" text,
            "idToken" text,
            "accessTokenExpiresAt" timestamptz,
            "refreshTokenExpiresAt" timestamptz,
            "scope" text,
            "password" text,
            "createdAt" timestamptz NOT NULL,
            "updatedAt" timestamptz NOT NULL
          );
          CREATE TABLE "${srcSchema}"."session" (
            "id" uuid PRIMARY KEY,
            "token" text NOT NULL,
            "userId" uuid NOT NULL
          );
        `);
        await setup.query(
          `INSERT INTO "${srcSchema}"."user" VALUES
            ('11111111-1111-4111-8111-111111111101'::uuid, 'Alice Synth', 'Alice.Synth@test.invalid', true, NULL, $1, $1, 'user', false, NULL, NULL),
            ('22222222-2222-4222-8222-222222222202'::uuid, 'Bob Synth', 'bob.synth@test.invalid', true, NULL, $1, $1, 'user', false, NULL, NULL),
            ('33333333-3333-4333-8333-333333333303'::uuid, 'Carol Unverified', 'carol.synth@test.invalid', false, NULL, $1, $1, 'user', false, NULL, NULL)`,
          [NOW],
        );
        await setup.query(
          `INSERT INTO "${srcSchema}"."account" VALUES
            ('aaaa1111-1111-4111-8111-111111111101'::uuid, '11111111-1111-4111-8111-111111111101', 'credential', '11111111-1111-4111-8111-111111111101'::uuid, NULL, NULL, NULL, NULL, NULL, NULL, $2, $1, $1),
            ('aaaa1111-1111-4111-8111-111111111102'::uuid, 'google-sub-alice', 'google', '11111111-1111-4111-8111-111111111101'::uuid, 'secret-tok', 'secret-ref', 'secret-id', $1, $1, 'openid email profile', NULL, $1, $1),
            ('bbbb2222-2222-4222-8222-222222222201'::uuid, '22222222-2222-4222-8222-222222222202', 'credential', '22222222-2222-4222-8222-222222222202'::uuid, NULL, NULL, NULL, NULL, NULL, NULL, $2, $1, $1),
            ('bbbb2222-2222-4222-8222-222222222202'::uuid, 'google-sub-bob', 'google', '22222222-2222-4222-8222-222222222202'::uuid, 'secret-tok-b', NULL, NULL, $1, NULL, 'openid email profile', NULL, $1, $1),
            ('cccc3333-3333-4333-8333-333333333301'::uuid, '33333333-3333-4333-8333-333333333303', 'credential', '33333333-3333-4333-8333-333333333303'::uuid, NULL, NULL, NULL, NULL, NULL, NULL, $2, $1, $1)`,
          [NOW, scryptHash],
        );
        await setup.query(
          `INSERT INTO "${srcSchema}"."session" VALUES ('dddd1111-1111-4111-8111-111111111101'::uuid, 'do-not-copy', '11111111-1111-4111-8111-111111111101'::uuid)`,
        );
      } finally {
        setup.release();
      }

      const auth = betterAuth(buildBetterAuthOptions(cfgLoaded.config, pool));
      const mig = await getMigrations(auth.options);
      await mig.runMigrations();

      // Confirm Better Auth created rateLimit table on real Postgres.
      const rlTable = await pool.query<{ exists: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM information_schema.tables
           WHERE table_schema = 'public' AND table_name = 'rateLimit'
         ) AS exists`,
      );
      assert.equal(rlTable.rows[0].exists, true);

      // Verify source reads truly enforce READ ONLY transaction.
      await withReadOnlyTransaction(pool, async (client) => {
        await assert.rejects(
          async () =>
            client.query(
              `DELETE FROM "${srcSchema}"."session" WHERE id = 'dddd1111-1111-4111-8111-111111111101'::uuid`,
            ),
          /read-only/i,
        );
      });

      const snapshot = await withReadOnlyTransaction(pool, (client) =>
        readSourceSnapshot(client, srcSchema),
      );
      assert.equal(snapshot.schema.userColumnTypes.id, 'uuid');
      assert.equal(snapshot.schema.userColumnTypes.role, 'text');
      assert.equal(snapshot.schema.userColumnTypes.banned, 'boolean');
      assert.equal(snapshot.schema.userColumnTypes.banReason, 'text');
      assert.equal(snapshot.schema.userColumnTypes.banExpires, 'timestamp with time zone');
      assert.equal(snapshot.schema.accountColumnTypes.id, 'uuid');
      assert.equal(snapshot.schema.accountColumnTypes.userId, 'uuid');
      assert.equal(snapshot.schema.accountColumnTypes.accountId, 'text');

      const targetSchema = await withReadOnlyTransaction(pool, (client) =>
        introspectTargetSchema(client, 'public'),
      );
      const plan = buildMigrationPlan(snapshot, targetSchema);
      assert.equal(plan.blockingErrors.length, 0);
      assert.equal(plan.summary.oauthTokensStrippedCount, 2);

      // Partial failure hook must roll back ALL inserted user rows atomically.
      const partialFail = await applyMigrationPlanToLocalTarget(pool, dbUrl, plan, {
        confirmDisposableLocal: true,
        syntheticRehearsalOnly: true,
        sourceSchema: srcSchema,
        targetSchema: 'public',
        env: {},
        afterUsersInsertedHook: async () => {
          throw new Error('INJECTED_MID_TRANSACTION_FAILURE');
        },
      });
      assert.equal(partialFail.committed, false);
      assert.equal(partialFail.rolledBack, true);
      const afterRollbackUsers = await pool.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM "user"',
      );
      assert.equal(Number(afterRollbackUsers.rows[0].count), 0);

      // Clean atomic import succeeds.
      const imported = await applyMigrationPlanToLocalTarget(pool, dbUrl, plan, {
        confirmDisposableLocal: true,
        syntheticRehearsalOnly: true,
        sourceSchema: srcSchema,
        targetSchema: 'public',
        env: {},
      });
      assert.equal(imported.committed, true);
      assert.equal(imported.usersInserted, 3);
      assert.equal(imported.accountsInserted, 5);
      assert.equal(imported.sessionsCopied, 0);

      // Idempotent second run inserts zero rows.
      const replay = await applyMigrationPlanToLocalTarget(pool, dbUrl, plan, {
        confirmDisposableLocal: true,
        syntheticRehearsalOnly: true,
        sourceSchema: srcSchema,
        targetSchema: 'public',
        env: {},
      });
      assert.equal(replay.committed, true);
      assert.equal(replay.usersInserted, 0);
      assert.equal(replay.usersUnchanged, 3);
      assert.equal(replay.accountsInserted, 0);
      assert.equal(replay.accountsUnchanged, 5);

      // Sessions & OAuth tokens excluded.
      const counts = await pool.query<{ sessions: string; tokens: string }>(`
        SELECT
          (SELECT count(*)::text FROM "session") AS sessions,
          (SELECT count(*)::text FROM "account" WHERE "accessToken" IS NOT NULL OR "refreshToken" IS NOT NULL OR "idToken" IS NOT NULL) AS tokens
      `);
      assert.equal(Number(counts.rows[0].sessions), 0);
      assert.equal(Number(counts.rows[0].tokens), 0);

      // Target-side email conflict rolls back transaction cleanly.
      const targetConflictPlan = buildMigrationPlan(
        {
          ...snapshot,
          users: [
            {
              ...snapshot.users[0],
              id: '99999999-9999-4999-8999-999999999999',
              email: 'alice.synth@test.invalid',
            },
          ],
          accounts: [
            {
              ...snapshot.accounts[0],
              id: 'eeee9999-9999-4999-8999-999999999999',
              userId: '99999999-9999-4999-8999-999999999999',
              accountId: '99999999-9999-4999-8999-999999999999',
            },
          ],
        },
        targetSchema,
      );
      assert.equal(targetConflictPlan.blockingErrors.length, 0);
      const conflictRes = await applyMigrationPlanToLocalTarget(pool, dbUrl, targetConflictPlan, {
        confirmDisposableLocal: true,
        syntheticRehearsalOnly: true,
        sourceSchema: srcSchema,
        targetSchema: 'public',
        env: {},
      });
      assert.equal(conflictRes.committed, false);
      assert.equal(conflictRes.rolledBack, true);
      assert.equal(conflictRes.errorCode, 'TARGET_CONFLICT');
      assert.ok(conflictRes.conflicts.some((c) => c.code === 'TARGET_EMAIL_CONFLICT_NO_MERGE'));

      // Genuine Better Auth sign-in for BOTH Owner A and Owner B + JWT sub checks.
      for (const [email, expectedId, clientIp] of [
        ['alice.synth@test.invalid', '11111111-1111-4111-8111-111111111101', '192.0.2.20'],
        ['bob.synth@test.invalid', '22222222-2222-4222-8222-222222222202', '192.0.2.21'],
      ] as const) {
        const okRes = await auth.handler(
          new Request(`${origin}/api/auth/sign-in/email`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin,
              'x-forwarded-for': clientIp,
            },
            body: JSON.stringify({ email, password: knownPassword }),
          }),
        );
        assert.equal(okRes.status, 200);
        const okBody = (await okRes.json()) as { user: { id: string; emailVerified: boolean } };
        assert.equal(okBody.user.id, expectedId);
        assert.equal(okBody.user.emailVerified, true);

        const cookies = okRes.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
        const sessRes = await auth.handler(
          new Request(`${origin}/api/auth/get-session`, {
            method: 'GET',
            headers: { cookie: cookies, origin, 'x-forwarded-for': clientIp },
          }),
        );
        assert.equal(sessRes.status, 200);
        const mintedJwt = sessRes.headers.get('set-auth-jwt');
        assert.ok(mintedJwt);
        const claims = JSON.parse(
          Buffer.from(mintedJwt!.split('.')[1], 'base64url').toString('utf8'),
        ) as { sub: string; iss: string; aud: string };
        assert.equal(claims.sub, expectedId);
        assert.equal(claims.iss, origin);
        assert.equal(claims.aud, origin);
      }

      const badRes = await auth.handler(
        new Request(`${origin}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin,
            'x-forwarded-for': '192.0.2.22',
          },
          body: JSON.stringify({ email: 'alice.synth@test.invalid', password: wrongPassword }),
        }),
      );
      assert.equal(badRes.status, 401);

      const unvRes = await auth.handler(
        new Request(`${origin}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin,
            'x-forwarded-for': '192.0.2.23',
          },
          body: JSON.stringify({ email: 'carol.synth@test.invalid', password: knownPassword }),
        }),
      );
      assert.equal(unvRes.status, 403);

      // App owner audit detects orphan owners AND checks owner_id type = text.
      await pool.query(`CREATE SCHEMA "${appAuditSchema}"`);
      await pool.query(`
        CREATE TABLE "${appAuditSchema}".workspaces (id text PRIMARY KEY, owner_id text NOT NULL, is_demo boolean NOT NULL);
        INSERT INTO "${appAuditSchema}".workspaces VALUES
          ('ws-demo', '__demo__', true),
          ('ws-alice', '11111111-1111-4111-8111-111111111101', false),
          ('ws-orphan', 'orphan-owner-id', false);
      `);
      const appAudit = await withReadOnlyTransaction(pool, (client) =>
        auditAppOwners(client, new Set(snapshot.users.map((u) => u.id)), appAuditSchema),
      );
      assert.equal(appAudit.ownerIdColumnTypes.workspaces, 'text');
      assert.equal(appAudit.demoWorkspaceCount, 1);
      assert.equal(appAudit.orphanOwnerFingerprints.length, 1);
      assert.ok(appAudit.issues.some((i) => i.code === 'ORPHAN_APP_OWNER'));
      assertReportHasNoSecrets(appAudit, ['orphan-owner-id']);

      const badTypeSchema = `aura_app_badtype_${runTag}`;
      await pool.query(`CREATE SCHEMA "${badTypeSchema}"`);
      await pool.query(`
        CREATE TABLE "${badTypeSchema}".workspaces (id text PRIMARY KEY, owner_id uuid NOT NULL, is_demo boolean NOT NULL);
      `);
      const badTypeAudit = await withReadOnlyTransaction(pool, (client) =>
        auditAppOwners(client, new Set(snapshot.users.map((u) => u.id)), badTypeSchema),
      );
      assert.equal(badTypeAudit.ownerIdColumnTypes.workspaces, 'uuid');
      assert.ok(badTypeAudit.issues.some((i) => i.code === 'APP_OWNER_ID_TYPE_MISMATCH'));
    } finally {
      await pool.end();
    }
  },
);
