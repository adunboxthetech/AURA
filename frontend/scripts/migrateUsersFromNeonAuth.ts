/**
 * Operator CLI for auditing, dry-running, and rehearsing migration from
 * Neon Managed Auth (`neon_auth`) to self-hosted Better Auth.
 *
 * Defaults to read-only `--mode audit`.
 * - Real production cutover import (`--mode import`) is hard-disabled.
 * - Non-synthetic rehearsal writes (`--mode rehearse` without `--synthetic`)
 *   are hard-disabled and fail closed before connecting to any database.
 * - Synthetic rehearsals (`--mode rehearse --synthetic --confirm-disposable-local`)
 *   require a fresh disposable loopback PostgreSQL database with strict naming,
 *   no PG* env overrides, no URL query overrides, and zero destructive DROP DDL.
 *
 * Examples (from frontend/):
 *   # Read-only audit (default; zero writes)
 *   SOURCE_DATABASE_URL="postgresql://..." npx tsx scripts/migrateUsersFromNeonAuth.ts
 *
 *   # Read-only dry run against an optional target & app DB
 *   SOURCE_DATABASE_URL="postgresql://..." TARGET_AUTH_DATABASE_URL="postgresql://..." \
 *     APP_DATABASE_URL="postgresql://..." \
 *     npx tsx scripts/migrateUsersFromNeonAuth.ts --mode dry-run
 *
 *   # Isolated synthetic rehearsal on a FRESH disposable loopback PostgreSQL DB ONLY
 *   TARGET_AUTH_DATABASE_URL="postgresql://postgres@127.0.0.1:54329/aura_auth_rehearsal" \
 *     npx tsx scripts/migrateUsersFromNeonAuth.ts \
 *     --mode rehearse --synthetic --confirm-disposable-local
 *
 * Security:
 * - Reads DB URLs from env vars only (never CLI flags).
 * - Never prints DB URLs, secrets, passwords, hashes, tokens, sessions, raw user IDs, or raw emails.
 */

import { randomBytes } from 'node:crypto';
import { closeSync, constants as fsConstants, lstatSync, openSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { betterAuth } from 'better-auth';
import { hashPassword } from 'better-auth/crypto';
import { getMigrations } from 'better-auth/db/migration';
import { Pool } from 'pg';
import { buildBetterAuthOptions } from '../api/_auth.js';
import { loadSelfHostedAuthConfig } from '../api/_authConfig.js';
import {
  type AppOwnerAudit,
  MigrationSafetyError,
  type MigrationPlan,
  applyMigrationPlanToLocalTarget,
  assertDisposableLocalTarget,
  assertEnvVarName,
  assertIdentifier,
  assertJwksHasNoPrivateKeys,
  assertNoPgDriverEnvOverrides,
  assertProductionImportDisabled,
  assertReportHasNoSecrets,
  assertSafeSyntheticSourceSchema,
  assertSafeTargetSchema,
  auditAppOwners,
  buildMigrationPlan,
  buildStrictLocalPoolConfig,
  inspectTargetConflicts,
  introspectTargetSchema,
  parsePostgresConnection,
  quoteIdent,
  readSourceSnapshot,
  verifyConnectedDisposableLocalTarget,
  withReadOnlyTransaction,
} from './authMigrationCore.js';

type CliMode = 'audit' | 'dry-run' | 'rehearse' | 'import';

interface CliArgs {
  mode: CliMode;
  sourceUrlEnv: string;
  targetUrlEnv: string;
  appUrlEnv: string;
  sourceSchema: string;
  sourceSchemaExplicit: boolean;
  sourceUrlEnvExplicit: boolean;
  appUrlEnvExplicit: boolean;
  targetSchema: string;
  synthetic: boolean;
  confirmDisposableLocal: boolean;
  reportPath: string | null;
  emitPrivateE2eBundlePath: string | null;
}

function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    mode: 'audit',
    sourceUrlEnv: 'SOURCE_DATABASE_URL',
    targetUrlEnv: 'TARGET_AUTH_DATABASE_URL',
    appUrlEnv: 'APP_DATABASE_URL',
    sourceSchema: 'neon_auth',
    sourceSchemaExplicit: false,
    sourceUrlEnvExplicit: false,
    appUrlEnvExplicit: false,
    targetSchema: 'public',
    synthetic: false,
    confirmDisposableLocal: false,
    reportPath: null,
    emitPrivateE2eBundlePath: null,
  };
  const seenFlags = new Set<string>();

  const claimFlag = (flag: string): void => {
    if (seenFlags.has(flag)) {
      throw new MigrationSafetyError('DUPLICATE_ARGUMENT', `Duplicate CLI argument "${flag}".`);
    }
    seenFlags.add(flag);
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '--synthetic') {
      claimFlag(raw);
      args.synthetic = true;
      continue;
    }
    if (raw === '--confirm-disposable-local') {
      claimFlag(raw);
      args.confirmDisposableLocal = true;
      continue;
    }
    if (raw === '--help' || raw === '-h') {
      printUsage();
      process.exit(0);
    }
    let flag = raw;
    let value: string | undefined;
    const eqIdx = raw.indexOf('=');
    if (eqIdx > 0) {
      flag = raw.slice(0, eqIdx);
      value = raw.slice(eqIdx + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      value = argv[i + 1];
      i += 1;
    } else if (
      flag === '--mode' ||
      flag === '--source-url-env' ||
      flag === '--target-url-env' ||
      flag === '--app-url-env' ||
      flag === '--source-schema' ||
      flag === '--target-schema' ||
      flag === '--report-path' ||
      flag === '--emit-private-e2e-bundle'
    ) {
      throw new MigrationSafetyError(
        'MISSING_ARGUMENT_VALUE',
        `Flag "${flag}" requires a value.`,
      );
    }
    if (value !== undefined && value.length === 0) {
      throw new MigrationSafetyError('EMPTY_ARGUMENT_VALUE', `Flag "${flag}" value is empty.`);
    }

    if (flag === '--mode') {
      claimFlag(flag);
      if (value !== 'audit' && value !== 'dry-run' && value !== 'rehearse' && value !== 'import') {
        throw new MigrationSafetyError('INVALID_MODE', `Unsupported --mode "${String(value)}".`);
      }
      args.mode = value;
    } else if (flag === '--source-url-env' && value) {
      claimFlag(flag);
      args.sourceUrlEnv = assertEnvVarName(value);
      args.sourceUrlEnvExplicit = true;
    } else if (flag === '--target-url-env' && value) {
      claimFlag(flag);
      args.targetUrlEnv = assertEnvVarName(value);
    } else if (flag === '--app-url-env' && value) {
      claimFlag(flag);
      args.appUrlEnv = assertEnvVarName(value);
      args.appUrlEnvExplicit = true;
    } else if (flag === '--source-schema' && value) {
      claimFlag(flag);
      args.sourceSchema = assertIdentifier(value);
      args.sourceSchemaExplicit = true;
    } else if (flag === '--target-schema' && value) {
      claimFlag(flag);
      args.targetSchema = assertIdentifier(value);
    } else if (flag === '--report-path' && value) {
      claimFlag(flag);
      args.reportPath = value;
    } else if (flag === '--emit-private-e2e-bundle' && value) {
      claimFlag(flag);
      args.emitPrivateE2eBundlePath = value;
    } else {
      throw new MigrationSafetyError('UNKNOWN_ARGUMENT', `Unrecognized argument "${flag}".`);
    }
  }

  // Fail-closed flag combination checks before touching any env URL or database.
  if (args.mode === 'import') {
    assertProductionImportDisabled();
  }
  if (args.mode === 'rehearse' && !args.synthetic) {
    throw new MigrationSafetyError(
      'NON_SYNTHETIC_REHEARSE_FORBIDDEN',
      'Non-synthetic --mode rehearse is disabled to prevent copying real source data. Pass --synthetic with --confirm-disposable-local on a fresh disposable local DB.',
    );
  }
  if (args.synthetic && args.mode !== 'rehearse') {
    throw new MigrationSafetyError(
      'INVALID_FLAG_COMBINATION',
      '--synthetic is permitted only with --mode rehearse.',
    );
  }
  if (args.confirmDisposableLocal && args.mode !== 'rehearse') {
    throw new MigrationSafetyError(
      'INVALID_FLAG_COMBINATION',
      '--confirm-disposable-local is permitted only with --mode rehearse.',
    );
  }
  if (args.emitPrivateE2eBundlePath && !(args.mode === 'rehearse' && args.synthetic)) {
    throw new MigrationSafetyError(
      'INVALID_FLAG_COMBINATION',
      '--emit-private-e2e-bundle is permitted only with --mode rehearse --synthetic.',
    );
  }
  if (args.mode === 'rehearse' && args.synthetic) {
    if (args.sourceUrlEnvExplicit || args.appUrlEnvExplicit) {
      throw new MigrationSafetyError(
        'INVALID_FLAG_COMBINATION',
        '--source-url-env and --app-url-env cannot be combined with --mode rehearse --synthetic.',
      );
    }
    if (!args.sourceSchemaExplicit) {
      args.sourceSchema = 'synthetic_neon_auth';
    }
    assertSafeSyntheticSourceSchema(args.sourceSchema);
    assertSafeTargetSchema(args.targetSchema);
    if (args.targetSchema !== 'public') {
      throw new MigrationSafetyError(
        'SYNTHETIC_SCHEMA_UNSUPPORTED',
        'Synthetic Better Auth rehearsal runs against target schema "public" of a fresh disposable local DB.',
      );
    }
    if (!args.confirmDisposableLocal) {
      throw new MigrationSafetyError(
        'CONFIRMATION_REQUIRED',
        'Explicit --confirm-disposable-local flag is required for synthetic rehearsal writes.',
      );
    }
  }

  return args;
}

function printUsage(): void {
  console.log(
    [
      'Usage: npx tsx scripts/migrateUsersFromNeonAuth.ts [options]',
      '',
      'Options:',
      '  --mode audit|dry-run|rehearse|import  Default: audit (read-only). import is disabled.',
      '  --source-url-env <ENV_NAME>           Default: SOURCE_DATABASE_URL (audit/dry-run only)',
      '  --target-url-env <ENV_NAME>           Default: TARGET_AUTH_DATABASE_URL',
      '  --app-url-env <ENV_NAME>              Default: APP_DATABASE_URL (optional read-only check)',
      '  --source-schema <NAME>                Default: neon_auth (synthetic rehearse: synthetic_neon_auth)',
      '  --target-schema <NAME>                Default: public',
      '  --synthetic                           Required for --mode rehearse; seeds synthetic fixtures only',
      '  --confirm-disposable-local            Required safety flag for synthetic local rehearsal writes',
      '  --report-path <FILE>                  Optional sanitized JSON report output path (mode 0600)',
      '  --emit-private-e2e-bundle <FILE>      Private E2E handoff bundle inside a 0700 dir (synthetic rehearse only)',
    ].join('\n'),
  );
}

function makeReadOnlyPool(connectionString: string): Pool {
  const info = parsePostgresConnection(connectionString);
  return new Pool({
    connectionString,
    max: 4,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    ssl: info.isLocal ? false : { rejectUnauthorized: true },
  });
}

function assertPrivateDir(filePath: string): string {
  const abs = resolve(filePath);
  const parent = dirname(abs);
  let parentStat;
  try {
    parentStat = lstatSync(parent);
  } catch {
    throw new MigrationSafetyError(
      'PRIVATE_BUNDLE_DIR_INVALID',
      'Parent directory for private E2E bundle does not exist.',
    );
  }
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    throw new MigrationSafetyError(
      'PRIVATE_BUNDLE_DIR_INVALID',
      'Parent directory for private E2E bundle must be a real directory (not a symlink).',
    );
  }
  if (process.platform !== 'win32' && (parentStat.mode & 0o077) !== 0) {
    throw new MigrationSafetyError(
      'PRIVATE_BUNDLE_DIR_INSECURE',
      'Parent directory for private E2E bundle must be owner-only (mode 0700 or stricter).',
    );
  }
  return abs;
}

function writePrivateExclusiveFile(absPath: string, content: string): void {
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(absPath, flags, 0o600);
  try {
    writeFileSync(fd, content, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function writeReportFile(reportPath: string, content: string): void {
  const abs = resolve(reportPath);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_TRUNC |
    (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(abs, flags, 0o600);
  try {
    writeFileSync(fd, content, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function buildPlanReport(
  mode: CliMode,
  sourceInfoFingerprint: string,
  targetInfoFingerprint: string | null,
  plan: MigrationPlan,
  schemaSummary: {
    schemaName: string;
    presentTables: string[];
    userColumns: string[];
    accountColumns: string[];
    userColumnTypes: Record<string, string>;
    accountColumnTypes: Record<string, string>;
    userTimestampColumnsWithoutTz: string[];
    accountTimestampColumnsWithoutTz: string[];
    hasBannedColumn: boolean;
    hasRoleColumn: boolean;
    hasDisabledColumn: boolean;
    hasDeletedAtColumn: boolean;
    hasTwoFactorEnabledColumn: boolean;
    hasLegacyUsersSync: boolean;
    tableRowCounts: Record<string, number>;
    unexpectedTables: string[];
  },
  appAudit: AppOwnerAudit | null,
  extra: Record<string, unknown> = {},
) {
  return {
    generatedAt: new Date().toISOString(),
    mode,
    productionCutoverAuthorized: false,
    sourceDbFingerprint: sourceInfoFingerprint,
    targetDbFingerprint: targetInfoFingerprint,
    sourceSchema: schemaSummary,
    targetCapabilities: {
      supportsBanFields: plan.targetSupportsBanFields,
      supportsRoleField: plan.targetSupportsRoleField,
    },
    summary: plan.summary,
    appOwnerAudit: appAudit
      ? {
          tableRowCounts: appAudit.tableRowCounts,
          ownerIdColumnTypes: appAudit.ownerIdColumnTypes,
          demoWorkspaceCount: appAudit.demoWorkspaceCount,
          invalidDemoWorkspaceCount: appAudit.invalidDemoWorkspaceCount,
          nonDemoReservedSubjectCount: appAudit.nonDemoReservedSubjectCount,
          nonDemoOwnerCount: appAudit.nonDemoOwnerCount,
          orphanOwnerCount: appAudit.orphanOwnerFingerprints.length,
          orphanOwnerFingerprints: appAudit.orphanOwnerFingerprints,
          storedObjectRefCountMismatches: appAudit.storedObjectRefCountMismatches,
        }
      : null,
    blockingErrors: plan.blockingErrors,
    warnings: plan.warnings,
    ...extra,
  };
}

function emitReport(
  report: Record<string, unknown>,
  reportPath: string | null,
  sensitiveValues: string[],
): void {
  assertReportHasNoSecrets(report, sensitiveValues);
  const json = JSON.stringify(report, null, 2);
  if (reportPath) {
    writeReportFile(reportPath, `${json}\n`);
  }
  console.log(json);
}

/**
 * Seeds a non-destructive synthetic UUID/camelCase source schema matching live
 * Ohio Neon Auth column shapes (`id` and `userId` uuid, `accountId` text,
 * `role`, `banned`, `banReason`, `banExpires`, `timestamptz`). Never drops
 * existing schemas or tables.
 */
async function seedSyntheticSourceSchema(
  pool: Pool,
  schemaName: string,
  syntheticPassword: string,
): Promise<{
  userAId: string;
  userBId: string;
  userUnverifiedId: string;
  userAEmail: string;
  userBEmail: string;
  userUnverifiedEmail: string;
  googleProviderAccountIdA: string;
  googleProviderAccountIdB: string;
}> {
  const safeSchema = assertSafeSyntheticSourceSchema(schemaName);
  const qSchema = quoteIdent(safeSchema);
  const userAId = '11111111-1111-4111-8111-111111111101';
  const userBId = '22222222-2222-4222-8222-222222222202';
  const userUnverifiedId = '33333333-3333-4333-8333-333333333303';
  const accACredId = 'aaaa1111-1111-4111-8111-111111111101';
  const accAGoogleId = 'aaaa1111-1111-4111-8111-111111111102';
  const accBCredId = 'bbbb2222-2222-4222-8222-222222222201';
  const accBGoogleId = 'bbbb2222-2222-4222-8222-222222222202';
  const accUCredId = 'cccc3333-3333-4333-8333-333333333301';

  const userAEmail = 'alice.synthetic@rehearsal.invalid';
  const userBEmail = 'bob.synthetic@rehearsal.invalid';
  const userUnverifiedEmail = 'unverified.synthetic@rehearsal.invalid';
  const googleProviderAccountIdA = 'google-sub-synthetic-1001';
  const googleProviderAccountIdB = 'google-sub-synthetic-1002';

  const syntheticHash = await hashPassword(syntheticPassword);
  const now = new Date('2026-12-26T00:00:00.000Z');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Plain CREATE SCHEMA (never DROP SCHEMA ... CASCADE).
    await client.query(`CREATE SCHEMA ${qSchema}`);
    await client.query(`
      CREATE TABLE ${qSchema}."user" (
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
      CREATE TABLE ${qSchema}."account" (
        "id" uuid PRIMARY KEY,
        "accountId" text NOT NULL,
        "providerId" text NOT NULL,
        "userId" uuid NOT NULL REFERENCES ${qSchema}."user"("id"),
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
      CREATE TABLE ${qSchema}."session" (
        "id" uuid PRIMARY KEY,
        "token" text NOT NULL,
        "userId" uuid NOT NULL,
        "expiresAt" timestamptz NOT NULL
      );
      CREATE TABLE ${qSchema}."verification" (
        "id" uuid PRIMARY KEY,
        "identifier" text NOT NULL,
        "value" text NOT NULL,
        "expiresAt" timestamptz NOT NULL
      );
      CREATE TABLE ${qSchema}."jwks" (
        "id" uuid PRIMARY KEY,
        "publicKey" text NOT NULL,
        "privateKey" text NOT NULL,
        "createdAt" timestamptz NOT NULL
      );
    `);

    await client.query(
      `INSERT INTO ${qSchema}."user" (
         "id","name","email","emailVerified","image","createdAt","updatedAt",
         "role","banned","banReason","banExpires"
       ) VALUES
         ($1::uuid, 'Alice Synthetic', $4, true, NULL, $7, $7, 'user', false, NULL, NULL),
         ($2::uuid, 'Bob Synthetic', $5, true, NULL, $7, $7, 'user', false, NULL, NULL),
         ($3::uuid, 'Unverified Synthetic', $6, false, NULL, $7, $7, 'user', false, NULL, NULL)`,
      [
        userAId,
        userBId,
        userUnverifiedId,
        'Alice.Synthetic@rehearsal.invalid',
        userBEmail,
        userUnverifiedEmail,
        now,
      ],
    );

    await client.query(
      `INSERT INTO ${qSchema}."account" (
         "id","accountId","providerId","userId",
         "accessToken","refreshToken","idToken","accessTokenExpiresAt","refreshTokenExpiresAt",
         "scope","password","createdAt","updatedAt"
       ) VALUES
         ($1::uuid, $6::text, 'credential', $6::uuid, NULL, NULL, NULL, NULL, NULL, NULL, $9, $12, $12),
         ($2::uuid, $10::text, 'google', $6::uuid, 'tok-synth-a', 'ref-synth-a', 'id-synth-a', $12, $12, 'openid email profile', NULL, $12, $12),
         ($3::uuid, $7::text, 'credential', $7::uuid, NULL, NULL, NULL, NULL, NULL, NULL, $9, $12, $12),
         ($4::uuid, $11::text, 'google', $7::uuid, 'tok-synth-b', 'ref-synth-b', 'id-synth-b', $12, $12, 'openid email profile', NULL, $12, $12),
         ($5::uuid, $8::text, 'credential', $8::uuid, NULL, NULL, NULL, NULL, NULL, NULL, $9, $12, $12)`,
      [
        accACredId,
        accAGoogleId,
        accBCredId,
        accBGoogleId,
        accUCredId,
        userAId,
        userBId,
        userUnverifiedId,
        syntheticHash,
        googleProviderAccountIdA,
        googleProviderAccountIdB,
        now,
      ],
    );

    await client.query(
      `INSERT INTO ${qSchema}."session" ("id","token","userId","expiresAt")
       VALUES ('dddd1111-1111-4111-8111-111111111101'::uuid, 'opaque-synth-session-token', $1::uuid, $2)`,
      [userAId, new Date('2027-01-01T00:00:00.000Z')],
    );
    await client.query(
      `INSERT INTO ${qSchema}."verification" ("id","identifier","value","expiresAt")
       VALUES ('eeee1111-1111-4111-8111-111111111101'::uuid, $1, 'opaque-synth-ver-value', $2)`,
      [userUnverifiedEmail, new Date('2027-01-01T00:00:00.000Z')],
    );

    await client.query('COMMIT');
    return {
      userAId,
      userBId,
      userUnverifiedId,
      userAEmail,
      userBEmail,
      userUnverifiedEmail,
      googleProviderAccountIdA,
      googleProviderAccountIdB,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function signInAndMintJwt(
  auth: { handler: (request: Request) => Promise<Response> },
  localOrigin: string,
  email: string,
  password: string,
  expectedUserId: string,
  clientIp: string,
): Promise<{
  signInStatus: number;
  getSessionStatus: number;
  userIdMatches: boolean;
  jwt: string;
  jwtSubMatches: boolean;
  jwtIssMatches: boolean;
  jwtAudMatches: boolean;
}> {
  const signInRes = await auth.handler(
    new Request(`${localOrigin}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: localOrigin,
        'x-forwarded-for': clientIp,
      },
      body: JSON.stringify({ email, password }),
    }),
  );
  const signInBody = (await signInRes.json().catch(() => null)) as {
    user?: { id?: string };
  } | null;
  const setCookies =
    typeof signInRes.headers.getSetCookie === 'function' ? signInRes.headers.getSetCookie() : [];
  const cookieHeader = setCookies.map((c) => c.split(';')[0]).join('; ');
  const getSessionRes = await auth.handler(
    new Request(`${localOrigin}/api/auth/get-session`, {
      method: 'GET',
      headers: {
        cookie: cookieHeader,
        origin: localOrigin,
        'x-forwarded-for': clientIp,
      },
    }),
  );
  const jwt = getSessionRes.headers.get('set-auth-jwt') ?? '';
  let jwtSubMatches = false;
  let jwtIssMatches = false;
  let jwtAudMatches = false;
  if (jwt) {
    const parts = jwt.split('.');
    if (parts.length === 3) {
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
        sub?: string;
        iss?: string;
        aud?: string;
      };
      jwtSubMatches = claims.sub === expectedUserId;
      jwtIssMatches = claims.iss === localOrigin;
      jwtAudMatches = claims.aud === localOrigin;
    }
  }
  return {
    signInStatus: signInRes.status,
    getSessionStatus: getSessionRes.status,
    userIdMatches: signInBody?.user?.id === expectedUserId,
    jwt,
    jwtSubMatches,
    jwtIssMatches,
    jwtAudMatches,
  };
}

async function runSyntheticRehearsal(args: CliArgs): Promise<void> {
  assertNoPgDriverEnvOverrides(process.env);
  const targetUrl = process.env[args.targetUrlEnv];
  const targetInfo = assertDisposableLocalTarget(targetUrl, {
    confirmDisposableLocal: args.confirmDisposableLocal,
    targetSchema: args.targetSchema,
  });
  const safeSourceSchema = assertSafeSyntheticSourceSchema(args.sourceSchema);
  const bundleAbsPath = args.emitPrivateE2eBundlePath
    ? assertPrivateDir(args.emitPrivateE2eBundlePath)
    : null;

  const syntheticPassword = `SynthPass-${randomBytes(12).toString('hex')}!`;
  const syntheticSecret = randomBytes(32).toString('hex');
  const localOrigin = 'http://127.0.0.1:3099';
  const sensitiveValues = [
    targetUrl!,
    syntheticPassword,
    syntheticSecret,
    'tok-synth-a',
    'ref-synth-a',
    'id-synth-a',
    'tok-synth-b',
    'ref-synth-b',
    'id-synth-b',
    'opaque-synth-session-token',
    'opaque-synth-ver-value',
    'alice.synthetic@rehearsal.invalid',
    'bob.synthetic@rehearsal.invalid',
    'unverified.synthetic@rehearsal.invalid',
  ];

  const poolConfig = buildStrictLocalPoolConfig(targetUrl!, {
    confirmDisposableLocal: args.confirmDisposableLocal,
    targetSchema: args.targetSchema,
  });
  const sourcePool = new Pool(poolConfig);
  const targetPool = new Pool(poolConfig);

  try {
    // Verify connected server identity AND freshness BEFORE any DDL or write.
    const verifyClient = await targetPool.connect();
    try {
      await verifyConnectedDisposableLocalTarget(verifyClient, targetInfo, {
        targetSchema: args.targetSchema,
        requireTargetSchemaExists: true,
        requireFreshClusterDb: true,
        syntheticSourceSchema: safeSourceSchema,
      });
    } finally {
      verifyClient.release();
    }

    const seeded = await seedSyntheticSourceSchema(
      sourcePool,
      safeSourceSchema,
      syntheticPassword,
    );

    // Provision real Better Auth 1.7.31 schema via actual repo config & getMigrations.
    const cfgLoaded = loadSelfHostedAuthConfig({
      BETTER_AUTH_SECRET: syntheticSecret,
      BETTER_AUTH_URL: localOrigin,
      AUTH_DATABASE_URL: targetUrl!,
      GOOGLE_CLIENT_ID: 'synthetic-client-id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'synthetic-client-secret-not-real',
      AUTH_ENABLE_EMAIL_PASSWORD: 'true',
      AUTH_JWT_ISSUER: localOrigin,
      AUTH_JWT_AUDIENCE: localOrigin,
    });
    if (!cfgLoaded.ok) {
      throw new MigrationSafetyError(cfgLoaded.code, cfgLoaded.message);
    }

    const auth = betterAuth(buildBetterAuthOptions(cfgLoaded.config, targetPool));
    const mig = await getMigrations(auth.options);
    if (mig.toBeCreated.length > 0 || mig.toBeAdded.length > 0) {
      await mig.runMigrations();
    }

    // Verify Better Auth created required tables including rateLimit.
    const createdTablesRes = await withReadOnlyTransaction(targetPool, async (client) =>
      client.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
         ORDER BY table_name`,
      ),
    );
    const createdTables = createdTablesRes.rows.map((r) => r.table_name);

    // 1. Read-only source audit & plan
    const snapshot = await withReadOnlyTransaction(sourcePool, (client) =>
      readSourceSnapshot(client, safeSourceSchema),
    );
    const targetSchema = await withReadOnlyTransaction(targetPool, (client) =>
      introspectTargetSchema(client, args.targetSchema),
    );
    const plan = buildMigrationPlan(snapshot, targetSchema);
    if (plan.blockingErrors.length > 0) {
      throw new MigrationSafetyError(
        'REHEARSAL_PLAN_BLOCKED',
        `Synthetic rehearsal plan unexpectedly had ${plan.blockingErrors.length} blocking error(s).`,
      );
    }

    // 2. First import (atomic, synthetic-only)
    const firstImport = await applyMigrationPlanToLocalTarget(targetPool, targetUrl!, plan, {
      confirmDisposableLocal: true,
      syntheticRehearsalOnly: true,
      targetSchema: args.targetSchema,
      sourceSchema: safeSourceSchema,
    });

    // 3. Idempotent replay
    const replayImport = await applyMigrationPlanToLocalTarget(targetPool, targetUrl!, plan, {
      confirmDisposableLocal: true,
      syntheticRehearsalOnly: true,
      targetSchema: args.targetSchema,
      sourceSchema: safeSourceSchema,
    });

    // 4. Verify sessions & OAuth tokens excluded and Google provider IDs preserved verbatim
    const targetChecks = await withReadOnlyTransaction(targetPool, async (client) => {
      const u = await client.query<{ count: string }>('SELECT count(*)::text AS count FROM "user"');
      const a = await client.query<{ count: string }>('SELECT count(*)::text AS count FROM "account"');
      const s = await client.query<{ count: string }>('SELECT count(*)::text AS count FROM "session"');
      const tok = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM "account"
         WHERE "accessToken" IS NOT NULL OR "refreshToken" IS NOT NULL OR "idToken" IS NOT NULL`,
      );
      const googleRows = await client.query<{
        userId: string;
        accountId: string;
        password: string | null;
      }>(
        `SELECT "userId", "accountId", "password" FROM "account"
         WHERE "providerId" = 'google' ORDER BY "accountId"`,
      );
      return {
        users: Number(u.rows[0]?.count ?? 0),
        accounts: Number(a.rows[0]?.count ?? 0),
        sessionsBeforeSignIn: Number(s.rows[0]?.count ?? 0),
        oauthTokensStored: Number(tok.rows[0]?.count ?? 0),
        googleAIdPreserved: googleRows.rows.some(
          (r) =>
            r.userId === seeded.userAId &&
            r.accountId === seeded.googleProviderAccountIdA &&
            r.password === null,
        ),
        googleBIdPreserved: googleRows.rows.some(
          (r) =>
            r.userId === seeded.userBId &&
            r.accountId === seeded.googleProviderAccountIdB &&
            r.password === null,
        ),
      };
    });

    // 5. Genuine Better Auth sign-in for BOTH Owner A and Owner B (no fake issuer / no createSession shortcut).
    // Use distinct RFC 5737 TEST-NET-1 client IPs so real Postgres rateLimit buckets mirror distinct users.
    const ownerAAuth = await signInAndMintJwt(
      auth,
      localOrigin,
      seeded.userAEmail,
      syntheticPassword,
      seeded.userAId,
      '192.0.2.10',
    );
    const ownerBAuth = await signInAndMintJwt(
      auth,
      localOrigin,
      seeded.userBEmail,
      syntheticPassword,
      seeded.userBId,
      '192.0.2.11',
    );
    if (ownerAAuth.jwt) sensitiveValues.push(ownerAAuth.jwt);
    if (ownerBAuth.jwt) sensitiveValues.push(ownerBAuth.jwt);

    const signInWrongPwd = await auth.handler(
      new Request(`${localOrigin}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: localOrigin,
          'x-forwarded-for': '192.0.2.12',
        },
        body: JSON.stringify({
          email: seeded.userAEmail,
          password: 'wrong-synthetic-password',
        }),
      }),
    );

    const signInUnverified = await auth.handler(
      new Request(`${localOrigin}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: localOrigin,
          'x-forwarded-for': '192.0.2.13',
        },
        body: JSON.stringify({
          email: seeded.userUnverifiedEmail,
          password: syntheticPassword,
        }),
      }),
    );

    // 6. Fetch genuine public JWKS from Better Auth and verify no private key fields.
    const jwksRes = await auth.handler(
      new Request(`${localOrigin}/api/auth/jwks`, {
        method: 'GET',
        headers: { origin: localOrigin },
      }),
    );
    const jwks = (await jwksRes.json()) as {
      keys: Array<{ alg?: string; crv?: string; kty?: string; kid?: string }>;
    };
    assertJwksHasNoPrivateKeys(jwks);
    const primaryKey = jwks.keys[0];

    const passed =
      firstImport.committed &&
      firstImport.usersInserted === 3 &&
      firstImport.accountsInserted === 5 &&
      replayImport.committed &&
      replayImport.usersInserted === 0 &&
      replayImport.usersUnchanged === 3 &&
      replayImport.accountsInserted === 0 &&
      replayImport.accountsUnchanged === 5 &&
      targetChecks.sessionsBeforeSignIn === 0 &&
      targetChecks.oauthTokensStored === 0 &&
      targetChecks.googleAIdPreserved &&
      targetChecks.googleBIdPreserved &&
      ownerAAuth.signInStatus === 200 &&
      ownerAAuth.getSessionStatus === 200 &&
      ownerAAuth.userIdMatches &&
      ownerAAuth.jwtSubMatches &&
      ownerAAuth.jwtIssMatches &&
      ownerAAuth.jwtAudMatches &&
      ownerBAuth.signInStatus === 200 &&
      ownerBAuth.getSessionStatus === 200 &&
      ownerBAuth.userIdMatches &&
      ownerBAuth.jwtSubMatches &&
      ownerBAuth.jwtIssMatches &&
      ownerBAuth.jwtAudMatches &&
      signInWrongPwd.status === 401 &&
      signInUnverified.status === 403 &&
      jwksRes.status === 200 &&
      primaryKey?.alg === 'EdDSA' &&
      primaryKey?.crv === 'Ed25519' &&
      createdTables.includes('rateLimit');

    if (bundleAbsPath && passed) {
      const bundle = {
        schema_version: 1,
        synthetic: true,
        source_schema: safeSourceSchema,
        auth_database_url: targetUrl!,
        owner_a_id: seeded.userAId,
        owner_b_id: seeded.userBId,
        owner_unverified_id: seeded.userUnverifiedId,
        owner_a_google_account_id: seeded.googleProviderAccountIdA,
        owner_b_google_account_id: seeded.googleProviderAccountIdB,
        self_hosted_issuer: localOrigin,
        self_hosted_audience: localOrigin,
        self_hosted_jwks: jwks,
        owner_a_jwt: ownerAAuth.jwt,
        owner_b_jwt: ownerBAuth.jwt,
        report_summary: plan.summary,
      };
      // Double-check no password, BETTER_AUTH_SECRET, or raw emails are inside the bundle.
      const bundleJson = JSON.stringify(bundle);
      for (const forbidden of [
        syntheticPassword,
        syntheticSecret,
        seeded.userAEmail,
        seeded.userBEmail,
        seeded.userUnverifiedEmail,
        'tok-synth-a',
        'ref-synth-a',
        'id-synth-a',
      ]) {
        if (bundleJson.includes(forbidden)) {
          throw new MigrationSafetyError(
            'BUNDLE_SECRET_LEAK_BLOCKED',
            'Refusing to emit private E2E bundle containing forbidden secret or email.',
          );
        }
      }
      writePrivateExclusiveFile(bundleAbsPath, `${bundleJson}\n`);
    }

    const report = buildPlanReport(
      args.mode,
      targetInfo.fingerprint,
      targetInfo.fingerprint,
      plan,
      snapshot.schema,
      null,
      {
        rehearsalChecks: {
          betterAuthTablesCreated: createdTables,
          firstImport,
          replayImport,
          targetChecksBeforeSignIn: targetChecks,
          ownerABetterAuth: {
            signInStatus: ownerAAuth.signInStatus,
            getSessionStatus: ownerAAuth.getSessionStatus,
            userIdMatches: ownerAAuth.userIdMatches,
            jwtMinted: Boolean(ownerAAuth.jwt),
            jwtSubMatches: ownerAAuth.jwtSubMatches,
            jwtIssMatches: ownerAAuth.jwtIssMatches,
            jwtAudMatches: ownerAAuth.jwtAudMatches,
          },
          ownerBBetterAuth: {
            signInStatus: ownerBAuth.signInStatus,
            getSessionStatus: ownerBAuth.getSessionStatus,
            userIdMatches: ownerBAuth.userIdMatches,
            jwtMinted: Boolean(ownerBAuth.jwt),
            jwtSubMatches: ownerBAuth.jwtSubMatches,
            jwtIssMatches: ownerBAuth.jwtIssMatches,
            jwtAudMatches: ownerBAuth.jwtAudMatches,
          },
          betterAuthSignInWrongPasswordStatus: signInWrongPwd.status,
          betterAuthSignInUnverifiedStatus: signInUnverified.status,
          jwksStatus: jwksRes.status,
          jwksKeyCount: jwks.keys.length,
          jwksPrimaryAlg: primaryKey?.alg ?? null,
          jwksPrimaryCrv: primaryKey?.crv ?? null,
          jwksHasPrivateMaterial: false,
          privateBundleWritten: Boolean(bundleAbsPath && passed),
        },
        passwordEvidenceLimit:
          'Verified with synthetic password hashed via installed Better Auth 1.7.31 scrypt (N=16384,r=16,p=1,dkLen=64). Live Neon Managed Auth hash format has NOT been inspected.',
      },
    );

    emitReport(report, args.reportPath, [
      ...sensitiveValues,
      seeded.userAId,
      seeded.userBId,
      seeded.userUnverifiedId,
    ]);

    if (!passed) {
      process.exitCode = 1;
    }
  } finally {
    await sourcePool.end().catch(() => {});
    await targetPool.end().catch(() => {});
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  assertNoPgDriverEnvOverrides(process.env);

  if (args.mode === 'rehearse' && args.synthetic) {
    await runSyntheticRehearsal(args);
    return;
  }

  // Only read-only `audit` and `dry-run` modes can reach here.
  if (args.mode !== 'audit' && args.mode !== 'dry-run') {
    throw new MigrationSafetyError('UNSUPPORTED_MODE', `Refusing unexpected mode "${args.mode}".`);
  }

  const sourceUrl = process.env[args.sourceUrlEnv];
  const sourceInfo = parsePostgresConnection(sourceUrl);
  const targetUrl = process.env[args.targetUrlEnv];
  const appUrl = process.env[args.appUrlEnv];
  const sensitiveValues = [sourceUrl, targetUrl, appUrl].filter(
    (v): v is string => Boolean(v && v.length > 0),
  );

  const targetInfo = targetUrl ? parsePostgresConnection(targetUrl) : null;
  const sourcePool = makeReadOnlyPool(sourceUrl!);
  const targetPool = targetUrl ? makeReadOnlyPool(targetUrl) : null;
  const appPool = appUrl ? makeReadOnlyPool(appUrl) : null;

  try {
    const snapshot = await withReadOnlyTransaction(sourcePool, (client) =>
      readSourceSnapshot(client, args.sourceSchema),
    );
    const targetSchema = targetPool
      ? await withReadOnlyTransaction(targetPool, (client) =>
          introspectTargetSchema(client, args.targetSchema),
        )
      : null;

    let appAudit: AppOwnerAudit | null = null;
    if (appPool) {
      const sourceUserIds = new Set(snapshot.users.map((u) => u.id));
      appAudit = await withReadOnlyTransaction(appPool, (client) =>
        auditAppOwners(client, sourceUserIds, 'public'),
      );
    }

    const plan = buildMigrationPlan(snapshot, targetSchema, { appAudit });

    if (args.mode === 'audit') {
      const report = buildPlanReport(
        args.mode,
        sourceInfo.fingerprint,
        targetInfo?.fingerprint ?? null,
        plan,
        snapshot.schema,
        appAudit,
      );
      emitReport(report, args.reportPath, sensitiveValues);
      if (plan.blockingErrors.length > 0) {
        process.exitCode = 1;
      }
      return;
    }

    // args.mode === 'dry-run' (read-only)
    const diff =
      targetPool && targetSchema?.hasUserTable && targetSchema?.hasAccountTable
        ? await withReadOnlyTransaction(targetPool, (client) =>
            inspectTargetConflicts(client, plan, args.targetSchema),
          )
        : null;
    const report = buildPlanReport(
      args.mode,
      sourceInfo.fingerprint,
      targetInfo?.fingerprint ?? null,
      plan,
      snapshot.schema,
      appAudit,
      {
        dryRunDiff: diff
          ? {
              usersToInsert: diff.usersToInsert.length,
              usersUnchanged: diff.usersUnchanged,
              accountsToInsert: diff.accountsToInsert.length,
              accountsUnchanged: diff.accountsUnchanged,
              conflicts: diff.conflicts,
            }
          : null,
      },
    );
    emitReport(report, args.reportPath, sensitiveValues);
    if (plan.blockingErrors.length > 0 || (diff && diff.conflicts.length > 0)) {
      process.exitCode = 1;
    }
  } finally {
    await sourcePool.end().catch(() => {});
    await targetPool?.end().catch(() => {});
    await appPool?.end().catch(() => {});
  }
}

main().catch((err) => {
  const code = err instanceof MigrationSafetyError ? err.code : 'MIGRATION_CLI_ERROR';
  const message =
    err instanceof MigrationSafetyError
      ? err.message
      : err instanceof Error
        ? err.name
        : 'UnknownError';
  console.error(JSON.stringify({ ok: false, error: { code, message } }));
  process.exit(1);
});
