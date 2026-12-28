/**
 * Opt-in standalone verifier for Neon Managed Auth -> self-hosted Better Auth 1.7.31
 * password hash compatibility.
 *
 * Usage (from frontend/):
 *   ./node_modules/.bin/tsx scripts/verifyNeonPasswordCompat.ts \
 *     --run-disposable-neon-pw-compat \
 *     --confirm-free-disposable-project \
 *     [--profile aura-staging] [--neonctl /path/to/neonctl]
 *
 * Safety invariants:
 * - Strictly opt-in: fails closed without both explicit confirmation flags.
 * - Verifies $0 Free plan (`me.plan === 'free'`, no billing account, org `plan === 'free'`)
 *   and project-count headroom before creating anything.
 * - Creates ONE new empty disposable Neon Free project in the same org and region
 *   as `my-first-project` (`aws-us-east-2`, PG18, minimal 0.25 CU, `--no-secrets`).
 * - Never branches from, reads, or modifies any existing Neon project or database.
 * - Disables verification emails on sign-up/sign-in BEFORE signing up ONE synthetic
 *   RFC 2606 `.invalid` identity via the supported managed auth `/sign-up/email` route.
 * - Reads the disposable project's `neon_auth` schema strictly inside `BEGIN READ ONLY`.
 * - Verifies password compatibility using the repo's real `loadSelfHostedAuthConfig`,
 *   `buildBetterAuthOptions`, `buildMigrationPlan`, and `applyMigrationPlanToLocalTarget`
 *   against a fresh ephemeral loopback-only local PG18 cluster (`scram-sha-256`).
 * - Distinguishes unverified-email `403` from bad-password `401` before verifying
 *   post-verification `200` sign-in and `EdDSA` JWT `sub` preservation.
 * - Never prints credentials, URLs, emails, passwords, hashes, salts, raw IDs, tokens, or cookies.
 * - Stops/deletes the local PG18 cluster and deletes ONLY the disposable Neon project
 *   created by this run in `finally`, then confirms cleanup.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { betterAuth } from 'better-auth';
import { verifyPassword } from 'better-auth/crypto';
import { getMigrations } from 'better-auth/db/migration';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { Pool } from 'pg';
import { buildBetterAuthOptions } from '../api/_auth.js';
import { loadSelfHostedAuthConfig } from '../api/_authConfig.js';
import {
  applyMigrationPlanToLocalTarget,
  assertJwksHasNoPrivateKeys,
  assertNoPgDriverEnvOverrides,
  buildMigrationPlan,
  buildStrictLocalPoolConfig,
  classifyPasswordHash,
  introspectTargetSchema,
  readSourceSnapshot,
  withReadOnlyTransaction,
} from './authMigrationCore.js';

const DISPOSABLE_PROJECT_NAME_RE = /^aura-pw-compat-disposable-[0-9a-f]{10}$/;
const PROFILE_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_RE = /^[0-9a-f]+$/i;
const LOCAL_BASE_ORIGIN = 'http://127.0.0.1:3000';
const TARGET_REGION = 'aws-us-east-2';
const TARGET_PG_VERSION = 18;
const TARGET_MIN_CU = '0.25';
const MAX_ALLOWED_EXISTING_PROJECTS = 95;
const SYNTHETIC_DOMAIN = 'pwcompat.aura.invalid';

interface CliOptions {
  run: boolean;
  confirmFreeDisposable: boolean;
  profile: string;
  neonctlPath: string | null;
}

interface LocalPgCluster {
  pgBin: string;
  tmpDir: string;
  dataDir: string;
  socketDir: string;
  host: '127.0.0.1';
  port: number;
  database: string;
  user: 'postgres';
  password: string;
  databaseUrl: string;
  stopAndCleanup(): boolean;
}

interface SafeReport {
  ok: boolean;
  errorCode: string | null;
  errorStage: string | null;
  errorMessage: string | null;
  planCheck: {
    mePlan: string | null;
    hasBillingAccount: boolean | null;
    orgPlan: string | null;
    preExistingProjectCount: number | null;
    referenceProjectRegion: string | null;
    referenceProjectPgVersion: number | null;
    authorizedFreeDisposable: boolean;
  };
  disposableProject: {
    created: boolean;
    regionId: string | null;
    pgVersion: number | null;
    minCu: number | null;
    maxCu: number | null;
    neonAuthEnabled: boolean;
    emailPasswordConfigVerified: {
      enabled: boolean | null;
      requireEmailVerification: boolean | null;
      sendVerificationOnSignUp: boolean | null;
      sendVerificationOnSignIn: boolean | null;
      revokeSessionsOnPasswordReset: boolean | null;
    } | null;
  };
  managedSignup: {
    originMode: 'auth_base_origin' | 'synthetic_trusted_domain' | null;
    httpStatus: number | null;
    errorCode: string | null;
    userReturned: boolean;
    userEmailVerified: boolean | null;
    sessionTokenReturned: boolean;
  };
  sourceSnapshot: {
    presentTables: string[];
    userCount: number;
    accountCount: number;
    userIdIsUuid: boolean;
    userEmailVerified: boolean | null;
    userRoleValueKind: 'none' | 'user' | 'other';
    userBanned: boolean | null;
    userColumnTypes: Record<string, string>;
    accountColumnTypes: Record<string, string>;
    passwordHashMetadata: {
      classification: string;
      length: number;
      colonParts: number;
      partLengths: number[];
      allPartsHex: boolean;
      matchesBetterAuthScryptRegex: boolean;
    };
  } | null;
  migrationPlan: {
    blockingErrorCount: number;
    blockingErrorCodes: string[];
    warningCodes: string[];
    committed: boolean;
    usersInserted: number;
    accountsInserted: number;
    sessionsCopied: number;
  } | null;
  betterAuthVerification: {
    betterAuthVersion: string;
    directVerifyCorrect: boolean | null;
    directVerifyWrong: boolean | null;
    directVerifyError: string | null;
    unverifiedCorrectPassword: { status: number; code: string | null; sessionTokenReturned: boolean } | null;
    unverifiedWrongPassword: { status: number; code: string | null; sessionTokenReturned: boolean } | null;
    verifiedWrongPassword: { status: number; code: string | null; sessionTokenReturned: boolean } | null;
    verifiedCorrectPassword: { status: number; code: string | null; hasSessionCookie: boolean } | null;
    getSessionStatus: number | null;
    sessionUserIdMatchesOriginal: boolean | null;
    sessionEmailVerified: boolean | null;
    jwksPublicOnly: boolean | null;
    jwksAlg: string | null;
    jwksCrv: string | null;
    jwtSignatureVerified: boolean | null;
    jwtSubMatchesOriginal: boolean | null;
    jwtEmailVerified: boolean | null;
    targetHashUnchangedVerbatim: boolean | null;
    finalTargetCounts: { users: number; accounts: number; sessions: number } | null;
  };
  cleanup: {
    localClusterStopped: boolean;
    localTempDirRemoved: boolean;
    disposableProjectDeleted: boolean;
    disposableProjectConfirmedAbsent: boolean;
    remainingProjectCountMatchesBaseline: boolean;
    allPreExistingProjectsPreserved: boolean;
    cleanupError: string | null;
  };
}

function parseArgs(argv: string[]): CliOptions {
  let run = false;
  let confirmFreeDisposable = false;
  let profile = 'aura-staging';
  let neonctlPath: string | null = null;
  const seen = new Set<string>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--run-disposable-neon-pw-compat') {
      if (seen.has(token)) throw new Error(`Duplicate flag: ${token}`);
      seen.add(token);
      run = true;
    } else if (token === '--confirm-free-disposable-project') {
      if (seen.has(token)) throw new Error(`Duplicate flag: ${token}`);
      seen.add(token);
      confirmFreeDisposable = true;
    } else if (token === '--profile') {
      if (seen.has(token)) throw new Error(`Duplicate flag: ${token}`);
      seen.add(token);
      const val = argv[i + 1];
      if (!val || val.startsWith('--') || !PROFILE_NAME_RE.test(val)) {
        throw new Error('Invalid or missing value for --profile.');
      }
      profile = val;
      i += 1;
    } else if (token === '--neonctl') {
      if (seen.has(token)) throw new Error(`Duplicate flag: ${token}`);
      seen.add(token);
      const val = argv[i + 1];
      if (!val || val.startsWith('--')) {
        throw new Error('Missing value for --neonctl.');
      }
      neonctlPath = val;
      i += 1;
    } else {
      throw new Error(`Unknown flag: ${token}`);
    }
  }

  return { run, confirmFreeDisposable, profile, neonctlPath };
}

function resolveNeonctl(explicitPath: string | null): string {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      throw new Error('Provided --neonctl binary path does not exist.');
    }
    return explicitPath;
  }
  const which = spawnSync('which', ['neonctl'], { encoding: 'utf8' });
  const resolved = which.stdout?.trim();
  if (which.status === 0 && resolved && fs.existsSync(resolved)) {
    return resolved;
  }
  throw new Error('neonctl binary not found on PATH. Supply a trusted binary with --neonctl.');
}

function findPostgres18Bin(): string {
  const candidates = [
    process.env.PG_BIN,
    '/opt/homebrew/opt/postgresql@18/bin',
    '/usr/local/opt/postgresql@18/bin',
  ].filter((v): v is string => Boolean(v));

  try {
    const brewPrefix = execFileSync('brew', ['--prefix', 'postgresql@18'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (brewPrefix) candidates.push(path.join(brewPrefix, 'bin'));
  } catch {
    // Optional lookup.
  }

  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, 'initdb')) &&
      fs.existsSync(path.join(dir, 'pg_ctl')) &&
      fs.existsSync(path.join(dir, 'postgres'))
    ) {
      return dir;
    }
  }
  throw new Error('Homebrew postgresql@18 binaries not found.');
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr !== 'object') {
        srv.close(() => reject(new Error('Could not allocate loopback port.')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function runNeonctlRaw(neonctl: string, profile: string, args: string[]): string {
  return execFileSync(neonctl, [...args, '--profile', profile], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
  });
}

function runNeonctlJson<T = Record<string, unknown>>(
  neonctl: string,
  profile: string,
  args: string[],
): T {
  const raw = runNeonctlRaw(neonctl, profile, [...args, '-o', 'json']);
  return JSON.parse(raw) as T;
}

function waitForPgReady(pgBin: string, host: string, port: number, user: string): void {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const res = spawnSync(
      path.join(pgBin, 'pg_isready'),
      ['-h', host, '-p', String(port), '-U', user],
      { stdio: 'ignore' },
    );
    if (res.status === 0) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  throw new Error('Disposable local PostgreSQL 18 cluster failed readiness check.');
}

async function startDisposablePg18Cluster(): Promise<LocalPgCluster> {
  const pgBin = findPostgres18Bin();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-pw-compat-pg-'));
  fs.chmodSync(tmpDir, 0o700);
  const dataDir = path.join(tmpDir, 'data');
  const socketDir = path.join(tmpDir, 'sock');
  const pwFile = path.join(tmpDir, 'pg.pw');
  const logFile = path.join(tmpDir, 'postgres.log');
  fs.mkdirSync(socketDir, { mode: 0o700 });

  const port = await allocateLoopbackPort();
  const password = randomBytes(18).toString('base64url');
  const database = `aura_auth_disposable_${randomBytes(6).toString('hex')}`;
  let started = false;
  let cleaned = false;

  const stopAndCleanup = (): boolean => {
    if (cleaned) return true;
    cleaned = true;
    let stoppedOk = !started;
    try {
      if (started) {
        const res = spawnSync(path.join(pgBin, 'pg_ctl'), ['-D', dataDir, '-m', 'fast', '-w', 'stop'], {
          stdio: 'ignore',
        });
        stoppedOk = res.status === 0;
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    return stoppedOk;
  };

  try {
    fs.writeFileSync(pwFile, `${password}\n`, { mode: 0o600 });
    execFileSync(
      path.join(pgBin, 'initdb'),
      [
        '-D',
        dataDir,
        '-U',
        'postgres',
        `--pwfile=${pwFile}`,
        '--auth-local=scram-sha-256',
        '--auth-host=scram-sha-256',
        '--encoding=UTF8',
        '--locale=C',
        '--no-sync',
      ],
      { stdio: 'pipe' },
    );
    fs.rmSync(pwFile, { force: true });

    const opts = [
      '-h 127.0.0.1',
      `-p ${port}`,
      `-k ${socketDir}`,
      '-c listen_addresses=127.0.0.1',
      `-c unix_socket_directories=${socketDir}`,
      '-c max_connections=40',
      '-c fsync=off',
      '-c synchronous_commit=off',
      '-c full_page_writes=off',
    ].join(' ');

    execFileSync(
      path.join(pgBin, 'pg_ctl'),
      ['-D', dataDir, '-l', logFile, '-o', opts, '-w', 'start'],
      { stdio: 'pipe' },
    );
    started = true;
    waitForPgReady(pgBin, '127.0.0.1', port, 'postgres');

    const adminPool = new Pool({
      host: '127.0.0.1',
      port,
      database: 'postgres',
      user: 'postgres',
      password,
      ssl: false,
      max: 1,
    });
    try {
      await adminPool.query(`CREATE DATABASE "${database}"`);
    } finally {
      await adminPool.end();
    }

    const databaseUrl = `postgresql://postgres:${encodeURIComponent(password)}@127.0.0.1:${port}/${database}?sslmode=disable`;
    return {
      pgBin,
      tmpDir,
      dataDir,
      socketDir,
      host: '127.0.0.1',
      port,
      database,
      user: 'postgres',
      password,
      databaseUrl,
      stopAndCleanup,
    };
  } catch (err) {
    fs.rmSync(pwFile, { force: true });
    stopAndCleanup();
    throw err;
  }
}

function readInstalledBetterAuthVersion(): string {
  try {
    const pkgPath = path.resolve(process.cwd(), 'node_modules', 'better-auth', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

function extractSetCookies(headers: Headers): string[] {
  const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof withGetSetCookie.getSetCookie === 'function') {
    return withGetSetCookie.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

function buildCookieHeader(setCookies: string[]): string {
  return setCookies
    .map((entry) => entry.split(';', 1)[0]?.trim() ?? '')
    .filter((pair) => pair.includes('='))
    .join('; ');
}

function safeJsonErrorCode(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const obj = body as { code?: unknown; error?: { code?: unknown } };
  if (typeof obj.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(obj.code)) {
    return obj.code;
  }
  if (
    obj.error &&
    typeof obj.error === 'object' &&
    typeof obj.error.code === 'string' &&
    /^[A-Z0-9_]{1,80}$/.test(obj.error.code)
  ) {
    return obj.error.code;
  }
  return null;
}

function sanitizeErrorMessage(err: unknown, secrets: string[]): string {
  let msg = err instanceof Error ? err.message : String(err);
  for (const s of secrets) {
    if (s && s.length >= 6) {
      msg = msg.split(s).join('[REDACTED]');
    }
  }
  msg = msg.replace(/postgres(?:ql)?:\/\/\S+/gi, '[REDACTED_DB_URL]');
  msg = msg.replace(/https?:\/\/\S+/gi, '[REDACTED_URL]');
  msg = msg.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]');
  msg = msg.replace(/[0-9a-f]{32}:[0-9a-f]{128}/gi, '[REDACTED_HASH]');
  return msg.slice(0, 260);
}

function assertOutputHasNoSecrets(jsonText: string, secrets: string[]): void {
  for (const s of secrets) {
    if (s && s.length >= 6 && jsonText.includes(s)) {
      throw new Error('SECRET_LEAK_GUARD_TRIGGERED');
    }
  }
  if (/postgres(?:ql)?:\/\//i.test(jsonText)) {
    throw new Error('URL_LEAK_GUARD_TRIGGERED');
  }
  if (/https?:\/\//i.test(jsonText)) {
    throw new Error('HTTP_URL_LEAK_GUARD_TRIGGERED');
  }
  if (/[0-9a-f]{32}:[0-9a-f]{128}/i.test(jsonText)) {
    throw new Error('HASH_LEAK_GUARD_TRIGGERED');
  }
  if (/@pwcompat\.aura\.invalid/i.test(jsonText)) {
    throw new Error('EMAIL_LEAK_GUARD_TRIGGERED');
  }
  if (/eyJ[A-Za-z0-9_-]{10,}\./.test(jsonText)) {
    throw new Error('JWT_LEAK_GUARD_TRIGGERED');
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.run || !opts.confirmFreeDisposable) {
    console.error(
      'Refusing to run without both --run-disposable-neon-pw-compat and --confirm-free-disposable-project.',
    );
    process.exitCode = 2;
    return;
  }

  assertNoPgDriverEnvOverrides(process.env);
  const neonctl = resolveNeonctl(opts.neonctlPath);

  const report: SafeReport = {
    ok: false,
    errorCode: null,
    errorStage: null,
    errorMessage: null,
    planCheck: {
      mePlan: null,
      hasBillingAccount: null,
      orgPlan: null,
      preExistingProjectCount: null,
      referenceProjectRegion: null,
      referenceProjectPgVersion: null,
      authorizedFreeDisposable: false,
    },
    disposableProject: {
      created: false,
      regionId: null,
      pgVersion: null,
      minCu: null,
      maxCu: null,
      neonAuthEnabled: false,
      emailPasswordConfigVerified: null,
    },
    managedSignup: {
      originMode: null,
      httpStatus: null,
      errorCode: null,
      userReturned: false,
      userEmailVerified: null,
      sessionTokenReturned: false,
    },
    sourceSnapshot: null,
    migrationPlan: null,
    betterAuthVerification: {
      betterAuthVersion: readInstalledBetterAuthVersion(),
      directVerifyCorrect: null,
      directVerifyWrong: null,
      directVerifyError: null,
      unverifiedCorrectPassword: null,
      unverifiedWrongPassword: null,
      verifiedWrongPassword: null,
      verifiedCorrectPassword: null,
      getSessionStatus: null,
      sessionUserIdMatchesOriginal: null,
      sessionEmailVerified: null,
      jwksPublicOnly: null,
      jwksAlg: null,
      jwksCrv: null,
      jwtSignatureVerified: null,
      jwtSubMatchesOriginal: null,
      jwtEmailVerified: null,
      targetHashUnchangedVerbatim: null,
      finalTargetCounts: null,
    },
    cleanup: {
      localClusterStopped: false,
      localTempDirRemoved: false,
      disposableProjectDeleted: false,
      disposableProjectConfirmedAbsent: false,
      remainingProjectCountMatchesBaseline: false,
      allPreExistingProjectsPreserved: false,
      cleanupError: null,
    },
  };

  const sensitiveValues: string[] = [];
  const preExistingProjectIds = new Set<string>();
  let targetOrgId: string | null = null;
  let disposableProjectId: string | null = null;
  let disposableProjectName: string | null = null;
  let remotePool: Pool | null = null;
  let localCluster: LocalPgCluster | null = null;
  let localPool: Pool | null = null;
  let stage = 'preflight';

  try {
    // 1. Verify $0 Free plan and org quota headroom.
    const me = runNeonctlJson<{ plan?: string; billing_account?: unknown }>(neonctl, opts.profile, [
      'me',
    ]);
    report.planCheck.mePlan = typeof me.plan === 'string' ? me.plan : null;
    report.planCheck.hasBillingAccount = me.billing_account != null;
    assert.equal(report.planCheck.mePlan, 'free', 'Account plan is not free.');
    assert.equal(report.planCheck.hasBillingAccount, false, 'Billing account detected; refusing.');

    const orgsResp = runNeonctlJson<
      Array<{ id: string; plan?: string }> | { organizations?: Array<{ id: string; plan?: string }>; orgs?: Array<{ id: string; plan?: string }> }
    >(neonctl, opts.profile, ['orgs', 'list']);
    const orgList = Array.isArray(orgsResp)
      ? orgsResp
      : (orgsResp.organizations ?? orgsResp.orgs ?? []);

    const matches: Array<{
      orgId: string;
      orgPlan: string | null;
      projects: Array<{ id: string; name?: string; region_id?: string; pg_version?: number }>;
      refRegion: string | null;
      refPgVersion: number | null;
    }> = [];

    for (const org of orgList) {
      const projsResp = runNeonctlJson<
        Array<{ id: string; name?: string; region_id?: string; pg_version?: number }> | { projects?: Array<{ id: string; name?: string; region_id?: string; pg_version?: number }> }
      >(neonctl, opts.profile, ['projects', 'list', '--org-id', org.id]);
      const projects = Array.isArray(projsResp) ? projsResp : (projsResp.projects ?? []);
      const refProj = projects.find(
        (p) => p.name === 'my-first-project' && p.region_id === TARGET_REGION,
      );
      if (refProj) {
        const orgDetail = runNeonctlJson<{ id: string; plan?: string }>(neonctl, opts.profile, [
          'orgs',
          'get',
          org.id,
        ]);
        matches.push({
          orgId: org.id,
          orgPlan: typeof orgDetail.plan === 'string' ? orgDetail.plan : (org.plan ?? null),
          projects,
          refRegion: refProj.region_id ?? null,
          refPgVersion: refProj.pg_version ?? null,
        });
      }
    }

    assert.equal(matches.length, 1, 'Expected exactly one org containing my-first-project in Ohio.');
    const chosen = matches[0]!;
    targetOrgId = chosen.orgId;
    report.planCheck.orgPlan = chosen.orgPlan;
    report.planCheck.preExistingProjectCount = chosen.projects.length;
    report.planCheck.referenceProjectRegion = chosen.refRegion;
    report.planCheck.referenceProjectPgVersion = chosen.refPgVersion;
    for (const p of chosen.projects) {
      preExistingProjectIds.add(p.id);
    }

    assert.equal(chosen.orgPlan, 'free', 'Target organization plan is not free.');
    assert.ok(
      chosen.projects.length < MAX_ALLOWED_EXISTING_PROJECTS,
      'Project count headroom exhausted.',
    );
    report.planCheck.authorizedFreeDisposable = true;

    // 2. Create ONE empty disposable Neon Free project (Ohio, PG18, minimal compute, no secrets).
    stage = 'create_project';
    disposableProjectName = `aura-pw-compat-disposable-${randomBytes(5).toString('hex')}`;
    assert.match(disposableProjectName, DISPOSABLE_PROJECT_NAME_RE);

    const createResp = runNeonctlJson<{
      project?: {
        id: string;
        name?: string;
        org_id?: string;
        region_id?: string;
        pg_version?: number;
        default_endpoint_settings?: {
          autoscaling_limit_min_cu?: number;
          autoscaling_limit_max_cu?: number;
        };
      };
      id?: string;
      name?: string;
      org_id?: string;
      region_id?: string;
      pg_version?: number;
      default_endpoint_settings?: {
        autoscaling_limit_min_cu?: number;
        autoscaling_limit_max_cu?: number;
      };
    }>(neonctl, opts.profile, [
      'projects',
      'create',
      '--org-id',
      targetOrgId,
      '--region-id',
      TARGET_REGION,
      '--pg-version',
      String(TARGET_PG_VERSION),
      '--cu',
      TARGET_MIN_CU,
      '--name',
      disposableProjectName,
      '--no-secrets',
    ]);

    const proj = createResp.project ?? createResp;
    assert.ok(typeof proj.id === 'string' && proj.id.length > 0, 'Missing created project id.');
    assert.ok(!preExistingProjectIds.has(proj.id), 'Refusing collision with pre-existing project.');
    assert.equal(proj.org_id, targetOrgId, 'Disposable project org mismatch.');
    assert.equal(proj.name, disposableProjectName, 'Disposable project name mismatch.');
    disposableProjectId = proj.id;
    sensitiveValues.push(disposableProjectId);

    report.disposableProject.created = true;
    report.disposableProject.regionId = proj.region_id ?? null;
    report.disposableProject.pgVersion = proj.pg_version ?? null;
    report.disposableProject.minCu = proj.default_endpoint_settings?.autoscaling_limit_min_cu ?? null;
    report.disposableProject.maxCu = proj.default_endpoint_settings?.autoscaling_limit_max_cu ?? null;

    assert.equal(proj.region_id, TARGET_REGION, 'Disposable project region mismatch.');
    assert.equal(proj.pg_version, TARGET_PG_VERSION, 'Disposable project PG version mismatch.');
    assert.equal(report.disposableProject.minCu, 0.25, 'Disposable project min CU is not 0.25.');
    assert.equal(report.disposableProject.maxCu, 0.25, 'Disposable project max CU is not 0.25.');

    // 3. Enable Managed Neon Auth on the disposable project ONLY.
    stage = 'enable_neon_auth';
    runNeonctlJson(neonctl, opts.profile, [
      'neon-auth',
      'enable',
      '--project-id',
      disposableProjectId,
    ]);
    report.disposableProject.neonAuthEnabled = true;

    const statusResp = runNeonctlJson<Record<string, unknown>>(neonctl, opts.profile, [
      'neon-auth',
      'status',
      '--project-id',
      disposableProjectId,
    ]);
    const findAuthUrl = (obj: Record<string, unknown>): string => {
      for (const key of ['base_url', 'auth_url', 'url']) {
        const val = obj[key];
        if (typeof val === 'string' && val.startsWith('https://')) return val;
      }
      for (const val of Object.values(obj)) {
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          const found = findAuthUrl(val as Record<string, unknown>);
          if (found) return found;
        }
      }
      return '';
    };
    const authBaseUrlRaw = findAuthUrl(statusResp);
    assert.ok(
      authBaseUrlRaw.startsWith('https://'),
      `Managed Neon Auth base_url missing or non-HTTPS (top keys: ${Object.keys(statusResp).join(',')}).`,
    );
    const authBaseUrl = authBaseUrlRaw.replace(/\/+$/, '');
    const authOrigin = new URL(authBaseUrl).origin;
    sensitiveValues.push(authBaseUrl, authOrigin, new URL(authBaseUrl).hostname);
    if (typeof statusResp.jwks_url === 'string') sensitiveValues.push(statusResp.jwks_url);

    // Disable outbound verification emails on sign-up and sign-in BEFORE creating any user.
    stage = 'configure_neon_auth';
    runNeonctlJson(neonctl, opts.profile, [
      'neon-auth',
      'config',
      'email-password',
      'update',
      '--project-id',
      disposableProjectId,
      '--enabled=true',
      '--require-email-verification=true',
      '--send-verification-email-on-sign-up=false',
      '--send-verification-email-on-sign-in=false',
      '--auto-sign-in-after-verification=false',
      '--revoke-sessions-on-password-reset=true',
    ]);
    const epCfg = runNeonctlJson<Record<string, unknown>>(neonctl, opts.profile, [
      'neon-auth',
      'config',
      'email-password',
      'get',
      '--project-id',
      disposableProjectId,
    ]);
    const pickBool = (obj: Record<string, unknown>, camel: string, snake: string): boolean | null => {
      if (typeof obj[camel] === 'boolean') return obj[camel] as boolean;
      if (typeof obj[snake] === 'boolean') return obj[snake] as boolean;
      return null;
    };
    const verifiedCfg = {
      enabled: pickBool(epCfg, 'enabled', 'enabled'),
      requireEmailVerification: pickBool(epCfg, 'requireEmailVerification', 'require_email_verification'),
      sendVerificationOnSignUp: pickBool(
        epCfg,
        'sendVerificationEmailOnSignUp',
        'send_verification_email_on_sign_up',
      ),
      sendVerificationOnSignIn: pickBool(
        epCfg,
        'sendVerificationEmailOnSignIn',
        'send_verification_email_on_sign_in',
      ),
      revokeSessionsOnPasswordReset: pickBool(
        epCfg,
        'revokeSessionsOnPasswordReset',
        'revoke_sessions_on_password_reset',
      ),
    };
    report.disposableProject.emailPasswordConfigVerified = verifiedCfg;
    assert.equal(verifiedCfg.enabled, true, 'Email/password auth was not enabled.');
    assert.equal(
      verifiedCfg.sendVerificationOnSignUp,
      false,
      'Refusing signup while send_verification_email_on_sign_up is not false.',
    );
    assert.equal(
      verifiedCfg.sendVerificationOnSignIn,
      false,
      'Refusing signup while send_verification_email_on_sign_in is not false.',
    );

    // 4. Synthetic RFC 2606 .invalid signup via supported Managed Neon Auth signup route.
    stage = 'managed_signup';
    const syntheticEmail = `aura-pw-${randomBytes(6).toString('hex')}@${SYNTHETIC_DOMAIN}`;
    const syntheticPassword = `Aa1!${randomBytes(18).toString('base64url')}`;
    const wrongPassword = `Bb2@${randomBytes(18).toString('base64url')}`;
    assert.notEqual(syntheticPassword, wrongPassword);
    sensitiveValues.push(syntheticEmail, syntheticPassword, wrongPassword);

    const attemptSignup = async (originHeader: string) => {
      const resp = await fetch(`${authBaseUrl}/sign-up/email`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: originHeader,
        },
        body: JSON.stringify({
          email: syntheticEmail,
          password: syntheticPassword,
          name: 'Synthetic PW Compat',
        }),
      });
      let body: Record<string, unknown> = {};
      try {
        body = (await resp.json()) as Record<string, unknown>;
      } catch {
        // Leave empty.
      }
      return { status: resp.status, ok: resp.ok, body };
    };

    let signupRes = await attemptSignup(authOrigin);
    let originMode: 'auth_base_origin' | 'synthetic_trusted_domain' = 'auth_base_origin';
    if (!signupRes.ok && signupRes.status === 403 && safeJsonErrorCode(signupRes.body) === 'INVALID_ORIGIN') {
      const syntheticOrigin = `https://${SYNTHETIC_DOMAIN}`;
      runNeonctlJson(neonctl, opts.profile, [
        'neon-auth',
        'domain',
        'add',
        syntheticOrigin,
        '--project-id',
        disposableProjectId,
      ]);
      originMode = 'synthetic_trusted_domain';
      signupRes = await attemptSignup(syntheticOrigin);
    }

    const signupUser =
      signupRes.body.user && typeof signupRes.body.user === 'object'
        ? (signupRes.body.user as Record<string, unknown>)
        : null;
    report.managedSignup = {
      originMode,
      httpStatus: signupRes.status,
      errorCode: safeJsonErrorCode(signupRes.body),
      userReturned: Boolean(signupUser),
      userEmailVerified:
        signupUser && typeof signupUser.emailVerified === 'boolean'
          ? signupUser.emailVerified
          : null,
      sessionTokenReturned:
        typeof signupRes.body.token === 'string' && signupRes.body.token.length > 0,
    };
    if (signupUser && typeof signupUser.id === 'string') {
      sensitiveValues.push(signupUser.id);
    }
    if (typeof signupRes.body.token === 'string') {
      sensitiveValues.push(signupRes.body.token);
    }
    assert.ok(signupRes.ok, `Managed Neon Auth sign-up failed with status ${signupRes.status}.`);

    // 5. Read ONLY the disposable project's neon_auth schema inside BEGIN READ ONLY.
    stage = 'read_disposable_source';
    const remoteConnStr = runNeonctlRaw(neonctl, opts.profile, [
      'connection-string',
      '--project-id',
      disposableProjectId,
      '--ssl',
      'require',
    ]).trim();
    const remoteParsed = new URL(remoteConnStr);
    assert.ok(
      remoteParsed.protocol === 'postgres:' || remoteParsed.protocol === 'postgresql:',
      'Unexpected remote connection protocol.',
    );
    sensitiveValues.push(remoteConnStr, remoteParsed.hostname);
    if (remoteParsed.password) sensitiveValues.push(decodeURIComponent(remoteParsed.password));

    remotePool = new Pool({
      connectionString: remoteConnStr,
      max: 2,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 15_000,
      ssl: { rejectUnauthorized: true },
    });
    remotePool.on('error', () => {});

    const snapshot = await withReadOnlyTransaction(remotePool, async (client) =>
      readSourceSnapshot(client, 'neon_auth'),
    );
    await remotePool.end();
    remotePool = null;

    assert.equal(snapshot.users.length, 1, 'Expected exactly 1 synthetic user in disposable neon_auth.');
    assert.equal(snapshot.accounts.length, 1, 'Expected exactly 1 synthetic account in disposable neon_auth.');
    const srcUser = snapshot.users[0]!;
    const srcAcc = snapshot.accounts[0]!;
    sensitiveValues.push(srcUser.id, srcAcc.id, srcAcc.accountId);
    assert.equal(
      srcUser.email.toLowerCase(),
      syntheticEmail.toLowerCase(),
      'Disposable user email mismatch.',
    );
    assert.equal(srcAcc.providerId, 'credential', 'Expected credential account.');
    assert.ok(srcAcc.password && srcAcc.password.length > 0, 'Credential account has empty password hash.');

    const neonHash = srcAcc.password;
    sensitiveValues.push(neonHash);
    const hashParts = neonHash.split(':');
    for (const part of hashParts) {
      if (part.length >= 6) sensitiveValues.push(part);
    }

    report.sourceSnapshot = {
      presentTables: snapshot.schema.presentTables,
      userCount: snapshot.users.length,
      accountCount: snapshot.accounts.length,
      userIdIsUuid: UUID_RE.test(srcUser.id),
      userEmailVerified: srcUser.emailVerified,
      userRoleValueKind:
        srcUser.role == null || srcUser.role.trim() === ''
          ? 'none'
          : srcUser.role.trim().toLowerCase() === 'user'
            ? 'user'
            : 'other',
      userBanned: srcUser.banned,
      userColumnTypes: snapshot.schema.userColumnTypes,
      accountColumnTypes: snapshot.schema.accountColumnTypes,
      passwordHashMetadata: {
        classification: srcAcc.passwordHashClass,
        length: neonHash.length,
        colonParts: hashParts.length,
        partLengths: hashParts.map((p) => p.length),
        allPartsHex: hashParts.every((p) => p.length > 0 && HEX_RE.test(p)),
        matchesBetterAuthScryptRegex: classifyPasswordHash(neonHash) === 'better_auth_scrypt',
      },
    };

    // 6. Spin up disposable loopback-only local PG18 and verify with real Better Auth 1.7.31.
    stage = 'local_pg18_better_auth';
    localCluster = await startDisposablePg18Cluster();
    sensitiveValues.push(localCluster.password, localCluster.databaseUrl);

    const localPoolConfig = buildStrictLocalPoolConfig(localCluster.databaseUrl, {
      confirmDisposableLocal: true,
      targetSchema: 'public',
    });
    localPool = new Pool(localPoolConfig);
    localPool.on('error', () => {});

    const betterAuthSecret = randomBytes(32).toString('base64url');
    sensitiveValues.push(betterAuthSecret);
    const loadedConfig = loadSelfHostedAuthConfig({
      BETTER_AUTH_SECRET: betterAuthSecret,
      BETTER_AUTH_URL: LOCAL_BASE_ORIGIN,
      AUTH_DATABASE_URL: localCluster.databaseUrl,
      GOOGLE_CLIENT_ID: 'synthetic-disabled-google-client-id',
      GOOGLE_CLIENT_SECRET: 'synthetic-disabled-google-client-secret',
      AUTH_ENABLE_EMAIL_PASSWORD: 'true',
      AUTH_EMAIL_TRANSPORT_ENABLED: 'false',
    });
    assert.ok(loadedConfig.ok, 'Failed to load self-hosted Better Auth config.');

    const authOptions = buildBetterAuthOptions(loadedConfig.config, localPool, { mailSender: null });
    const auth = betterAuth(authOptions);
    const migrations = await getMigrations(auth.options);
    await migrations.runMigrations();

    const targetSchema = await withReadOnlyTransaction(localPool, async (client) =>
      introspectTargetSchema(client, 'public'),
    );

    // Direct Better Auth verifyPassword() check on the raw hash from Managed Neon Auth.
    try {
      report.betterAuthVerification.directVerifyCorrect = await verifyPassword({
        hash: neonHash,
        password: syntheticPassword,
      });
      report.betterAuthVerification.directVerifyWrong = await verifyPassword({
        hash: neonHash,
        password: wrongPassword,
      });
    } catch (err) {
      report.betterAuthVerification.directVerifyError = sanitizeErrorMessage(err, sensitiveValues);
    }

    const plan = buildMigrationPlan(snapshot, targetSchema);
    report.migrationPlan = {
      blockingErrorCount: plan.blockingErrors.length,
      blockingErrorCodes: plan.blockingErrors.map((i) => i.code),
      warningCodes: plan.warnings.map((i) => i.code),
      committed: false,
      usersInserted: 0,
      accountsInserted: 0,
      sessionsCopied: 0,
    };

    assert.equal(
      plan.blockingErrors.length,
      0,
      `Migration plan blocked with: ${plan.blockingErrors.map((i) => i.code).join(', ')}`,
    );

    const applyRes = await applyMigrationPlanToLocalTarget(
      localPool,
      localCluster.databaseUrl,
      plan,
      {
        confirmDisposableLocal: true,
        syntheticRehearsalOnly: true,
        targetSchema: 'public',
      },
    );
    report.migrationPlan.committed = applyRes.committed;
    report.migrationPlan.usersInserted = applyRes.usersInserted;
    report.migrationPlan.accountsInserted = applyRes.accountsInserted;
    report.migrationPlan.sessionsCopied = applyRes.sessionsCopied;
    assert.equal(applyRes.committed, true, `Local apply failed: ${applyRes.errorCode}`);
    assert.equal(applyRes.usersInserted, 1);
    assert.equal(applyRes.accountsInserted, 1);
    assert.equal(applyRes.sessionsCopied, 0);

    const callSignIn = async (passwordAttempt: string, clientIp: string) => {
      const req = new Request(`${LOCAL_BASE_ORIGIN}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: LOCAL_BASE_ORIGIN,
          'x-forwarded-for': clientIp,
        },
        body: JSON.stringify({
          email: syntheticEmail,
          password: passwordAttempt,
        }),
      });
      const res = await auth.handler(req);
      let body: Record<string, unknown> = {};
      try {
        body = (await res.json()) as Record<string, unknown>;
      } catch {
        // Empty body.
      }
      const cookies = extractSetCookies(res.headers);
      if (typeof body.token === 'string') sensitiveValues.push(body.token);
      for (const c of cookies) {
        const pair = c.split(';', 1)[0];
        if (pair && pair.length >= 12) sensitiveValues.push(pair);
      }
      return {
        status: res.status,
        code: safeJsonErrorCode(body),
        sessionTokenReturned: typeof body.token === 'string' && body.token.length > 0,
        cookies,
      };
    };

    // (a) Unverified user semantics: correct password -> 403, wrong password -> 401.
    assert.equal(
      srcUser.emailVerified,
      false,
      'Expected newly signed-up Neon Auth synthetic user to start unverified.',
    );
    const unverifiedOk = await callSignIn(syntheticPassword, '192.0.2.10');
    report.betterAuthVerification.unverifiedCorrectPassword = {
      status: unverifiedOk.status,
      code: unverifiedOk.code,
      sessionTokenReturned: unverifiedOk.sessionTokenReturned,
    };
    const unverifiedBad = await callSignIn(wrongPassword, '192.0.2.11');
    report.betterAuthVerification.unverifiedWrongPassword = {
      status: unverifiedBad.status,
      code: unverifiedBad.code,
      sessionTokenReturned: unverifiedBad.sessionTokenReturned,
    };

    assert.equal(unverifiedOk.status, 403, 'Expected 403 for unverified user with correct password.');
    assert.equal(unverifiedOk.sessionTokenReturned, false);
    assert.equal(unverifiedBad.status, 401, 'Expected 401 for unverified user with wrong password.');
    assert.equal(unverifiedBad.sessionTokenReturned, false);

    // (b) Flip emailVerified=true ONLY inside the disposable local PG18 DB.
    const upd = await localPool.query(
      `UPDATE public."user" SET "emailVerified" = true WHERE "id" = $1`,
      [srcUser.id],
    );
    assert.equal(upd.rowCount, 1);

    const verifiedBad = await callSignIn(wrongPassword, '192.0.2.12');
    report.betterAuthVerification.verifiedWrongPassword = {
      status: verifiedBad.status,
      code: verifiedBad.code,
      sessionTokenReturned: verifiedBad.sessionTokenReturned,
    };
    assert.equal(verifiedBad.status, 401, 'Expected 401 for verified user with wrong password.');
    assert.equal(verifiedBad.sessionTokenReturned, false);

    const verifiedOk = await callSignIn(syntheticPassword, '192.0.2.13');
    report.betterAuthVerification.verifiedCorrectPassword = {
      status: verifiedOk.status,
      code: verifiedOk.code,
      hasSessionCookie: verifiedOk.cookies.length > 0,
    };
    assert.equal(verifiedOk.status, 200, 'Expected 200 for verified user with correct password.');
    assert.ok(verifiedOk.cookies.length > 0, 'Expected session cookie on 200 sign-in.');

    // (c) Verify /get-session and EdDSA JWT sub preservation via public-only /jwks.
    const cookieHeader = buildCookieHeader(verifiedOk.cookies);
    const sessionRes = await auth.handler(
      new Request(`${LOCAL_BASE_ORIGIN}/api/auth/get-session`, {
        method: 'GET',
        headers: {
          cookie: cookieHeader,
          origin: LOCAL_BASE_ORIGIN,
          'x-forwarded-for': '192.0.2.14',
        },
      }),
    );
    report.betterAuthVerification.getSessionStatus = sessionRes.status;
    assert.equal(sessionRes.status, 200);
    const sessionJson = (await sessionRes.json()) as {
      user?: { id?: string; emailVerified?: boolean };
    } | null;
    const jwtToken = sessionRes.headers.get('set-auth-jwt');
    assert.ok(jwtToken, 'Expected set-auth-jwt header on /get-session.');
    sensitiveValues.push(jwtToken);

    report.betterAuthVerification.sessionUserIdMatchesOriginal =
      sessionJson?.user?.id === srcUser.id;
    report.betterAuthVerification.sessionEmailVerified =
      sessionJson?.user?.emailVerified ?? null;

    const jwksRes = await auth.handler(
      new Request(`${LOCAL_BASE_ORIGIN}/api/auth/jwks`, { method: 'GET' }),
    );
    assert.equal(jwksRes.status, 200);
    const jwks = (await jwksRes.json()) as {
      keys: Array<{ alg?: string; crv?: string }>;
    };
    assertJwksHasNoPrivateKeys(jwks);
    report.betterAuthVerification.jwksPublicOnly = true;
    report.betterAuthVerification.jwksAlg = jwks.keys[0]?.alg ?? null;
    report.betterAuthVerification.jwksCrv = jwks.keys[0]?.crv ?? null;

    const localJwks = createLocalJWKSet(jwks);
    const verifiedJwt = await jwtVerify(jwtToken, localJwks, {
      issuer: LOCAL_BASE_ORIGIN,
      audience: LOCAL_BASE_ORIGIN,
    });
    report.betterAuthVerification.jwtSignatureVerified = true;
    report.betterAuthVerification.jwtSubMatchesOriginal = verifiedJwt.payload.sub === srcUser.id;
    report.betterAuthVerification.jwtEmailVerified =
      typeof verifiedJwt.payload.email_verified === 'boolean'
        ? verifiedJwt.payload.email_verified
        : null;

    assert.equal(report.betterAuthVerification.sessionUserIdMatchesOriginal, true);
    assert.equal(report.betterAuthVerification.jwtSubMatchesOriginal, true);
    assert.equal(report.betterAuthVerification.jwtEmailVerified, true);

    const storedAccRes = await localPool.query<{ password: string | null }>(
      `SELECT "password" FROM public."account" WHERE "userId" = $1 AND "providerId" = 'credential'`,
      [srcUser.id],
    );
    report.betterAuthVerification.targetHashUnchangedVerbatim =
      storedAccRes.rows[0]?.password === neonHash;
    assert.equal(report.betterAuthVerification.targetHashUnchangedVerbatim, true);

    const countsRes = await localPool.query<{ users: string; accounts: string; sessions: string }>(
      `SELECT
         (SELECT count(*)::text FROM public."user") AS users,
         (SELECT count(*)::text FROM public."account") AS accounts,
         (SELECT count(*)::text FROM public."session") AS sessions`,
    );
    report.betterAuthVerification.finalTargetCounts = {
      users: Number(countsRes.rows[0]?.users ?? -1),
      accounts: Number(countsRes.rows[0]?.accounts ?? -1),
      sessions: Number(countsRes.rows[0]?.sessions ?? -1),
    };

    report.ok = true;
  } catch (err) {
    report.ok = false;
    report.errorStage = stage;
    report.errorCode =
      err instanceof Error && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
        ? ((err as { code: string }).code)
        : 'VERIFICATION_FAILED';
    report.errorMessage = sanitizeErrorMessage(err, sensitiveValues);
  } finally {
    const cleanupErrors: string[] = [];

    if (remotePool) {
      try {
        await remotePool.end();
      } catch (err) {
        cleanupErrors.push(`remotePool: ${sanitizeErrorMessage(err, sensitiveValues)}`);
      }
      remotePool = null;
    }

    if (localPool) {
      try {
        await localPool.end();
      } catch (err) {
        cleanupErrors.push(`localPool: ${sanitizeErrorMessage(err, sensitiveValues)}`);
      }
      localPool = null;
    }

    if (localCluster) {
      try {
        const stoppedOk = localCluster.stopAndCleanup();
        report.cleanup.localClusterStopped = stoppedOk;
        report.cleanup.localTempDirRemoved = !fs.existsSync(localCluster.tmpDir);
        if (!report.cleanup.localTempDirRemoved) {
          cleanupErrors.push('localCluster: temporary directory still present');
        }
        if (!stoppedOk) {
          cleanupErrors.push('localCluster: pg_ctl stop exited non-zero');
        }
      } catch (err) {
        cleanupErrors.push(`localCluster: ${sanitizeErrorMessage(err, sensitiveValues)}`);
      }
    } else {
      report.cleanup.localClusterStopped = true;
      report.cleanup.localTempDirRemoved = true;
    }

    if (
      disposableProjectId &&
      disposableProjectName &&
      DISPOSABLE_PROJECT_NAME_RE.test(disposableProjectName) &&
      !preExistingProjectIds.has(disposableProjectId)
    ) {
      try {
        runNeonctlRaw(neonctl, opts.profile, [
          'projects',
          'delete',
          disposableProjectId,
          '-o',
          'json',
        ]);
        report.cleanup.disposableProjectDeleted = true;
      } catch (err) {
        cleanupErrors.push(`deleteProject: ${sanitizeErrorMessage(err, sensitiveValues)}`);
      }

      if (targetOrgId) {
        try {
          const afterResp = runNeonctlJson<
            Array<{ id: string }> | { projects?: Array<{ id: string }> }
          >(neonctl, opts.profile, ['projects', 'list', '--org-id', targetOrgId]);
          const afterProjects = Array.isArray(afterResp) ? afterResp : (afterResp.projects ?? []);
          const afterIds = new Set(afterProjects.map((p) => p.id));
          report.cleanup.disposableProjectConfirmedAbsent = !afterIds.has(disposableProjectId);
          report.cleanup.remainingProjectCountMatchesBaseline =
            afterIds.size === preExistingProjectIds.size;
          report.cleanup.allPreExistingProjectsPreserved = Array.from(preExistingProjectIds).every(
            (id) => afterIds.has(id),
          );
          if (!report.cleanup.disposableProjectConfirmedAbsent || !report.cleanup.allPreExistingProjectsPreserved) {
            cleanupErrors.push('Project cleanup could not be verified.');
          }
        } catch (err) {
          cleanupErrors.push(`verifyCleanup: ${sanitizeErrorMessage(err, sensitiveValues)}`);
        }
      }
    }

    if (cleanupErrors.length > 0) {
      report.cleanup.cleanupError = cleanupErrors.join(' | ');
      report.ok = false;
    }
  }

  const serialized = JSON.stringify(report, null, 2);
  assertOutputHasNoSecrets(serialized, sensitiveValues);
  console.log(serialized);
  if (!report.ok) {
    process.exitCode = 1;
  }
}

void main().catch((err) => {
  console.error(sanitizeErrorMessage(err, []));
  process.exitCode = 1;
});
