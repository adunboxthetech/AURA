/**
 * Core library for auditing, validating, planning, and rehearsing migration
 * from Neon Managed Auth (`neon_auth` schema) into self-hosted Better Auth.
 *
 * Security invariants:
 * - Source reads ALWAYS run inside `BEGIN READ ONLY` transactions and roll back.
 * - Never selects or copies `session`, `verification`, `jwks`, or raw OAuth
 *   token values (`accessToken`, `refreshToken`, `idToken`).
 * - Never prints, logs, or returns raw secrets, DB URLs, passwords, password
 *   hashes, salts, tokens, session IDs, or raw emails in audit/migration reports.
 * - Write operations are strictly guarded to disposable loopback local Postgres
 *   databases and explicitly refuse `neon_auth` or non-local targets.
 * - Real production cutover import is hard-disabled until separate authorization.
 */

import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export const RESERVED_DEMO_OWNER_ID = '__demo__';
export const SUPPORTED_PROVIDERS = new Set(['credential', 'google']);
export const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const STRICT_DISPOSABLE_DB_NAME_RE =
  /^aura_(?:auth|app)(?:_cli)?_(?:rehearsal|disposable)(?:_[0-9a-f]{6,32})?$/;
const SYNTHETIC_SOURCE_SCHEMA_RE = /^synthetic_neon_auth(?:_[a-z0-9]{1,24})?$/;
const SYNTHETIC_EMAIL_DOMAIN_RE = /\.invalid$/i;
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
const EMAIL_BASIC_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BETTER_AUTH_SCRYPT_RE = /^[0-9a-f]{32}:[0-9a-f]{128}$/i;
const BCRYPT_RE = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
const ARGON2_RE = /^\$argon2(?:id|i|d)\$/;
const SCRYPT_MCF_RE = /^\$scrypt\$/;
const PBKDF2_RE = /^\$pbkdf2/i;

const FORBIDDEN_TARGET_SCHEMA_EXACT = new Set([
  'neon_auth',
  'information_schema',
  'aura_embedding',
]);

export const PG_DRIVER_ENV_OVERRIDES = [
  'PGHOST',
  'PGHOSTADDR',
  'PGPORT',
  'PGDATABASE',
  'PGUSER',
  'PGPASSWORD',
  'PGPASSFILE',
  'PGSERVICE',
  'PGSERVICEFILE',
  'PGOPTIONS',
  'PGSSLMODE',
  'PGSSLCERT',
  'PGSSLKEY',
  'PGSSLROOTCERT',
  'PGSSLCRL',
  'PGSSLNEGOTIATION',
  'PGREPLICATION',
  'PGCLIENTENCODING',
  'PGTARGETSESSIONATTRS',
  'PGSYSCONFDIR',
  'PGREALM',
  'PGLOCALEDIR',
  'PGLOADBALANCEHOSTS',
] as const;

const READ_ONLY_ALLOWED_QUERY_PARAMS = new Set([
  'sslmode',
  'channel_binding',
  'connect_timeout',
]);

const ALLOWED_ID_COLUMN_TYPES = new Set(['uuid', 'text', 'character varying']);
const ALLOWED_TIMESTAMP_TYPES = new Set([
  'timestamp with time zone',
  'timestamp without time zone',
]);
const PRIVATE_JWK_FIELDS = new Set(['d', 'p', 'q', 'dp', 'dq', 'qi', 'k', 'oth']);

export const OPTIONAL_NEON_AUTH_TABLES = [
  'session',
  'verification',
  'jwks',
  'users_sync',
  'twoFactor',
  'passkey',
  'ssoProvider',
  'apikey',
  'organization',
  'member',
  'invitation',
] as const;

export const BLOCKING_FEATURE_TABLES = new Set([
  'twoFactor',
  'passkey',
  'ssoProvider',
  'apikey',
]);

export const REQUIRED_USER_COLUMNS = [
  'id',
  'name',
  'email',
  'emailVerified',
  'image',
  'createdAt',
  'updatedAt',
] as const;

export const REQUIRED_ACCOUNT_COLUMNS = [
  'id',
  'accountId',
  'providerId',
  'userId',
  'scope',
  'password',
  'createdAt',
  'updatedAt',
] as const;

export const OPTIONAL_BAN_COLUMNS = ['banned', 'banReason', 'banExpires'] as const;
export const OPTIONAL_DISABLE_COLUMNS = ['disabled', 'deletedAt', 'isDeleted'] as const;
export const OPTIONAL_MFA_COLUMNS = ['twoFactorEnabled'] as const;
export const OPTIONAL_ROLE_COLUMNS = ['role'] as const;
export const OAUTH_TOKEN_COLUMNS = [
  'accessToken',
  'refreshToken',
  'idToken',
  'accessTokenExpiresAt',
  'refreshTokenExpiresAt',
] as const;

export const APP_OWNER_TABLES = [
  'workspaces',
  'source_documents',
  'chunks',
  'conversations',
  'messages',
  'curriculum_audits',
] as const;

export type PasswordHashClass =
  | 'missing'
  | 'better_auth_scrypt'
  | 'bcrypt'
  | 'argon2'
  | 'scrypt_mcf'
  | 'pbkdf2'
  | 'unknown';

export type IssueSeverity = 'error' | 'warning';

export interface MigrationIssue {
  code: string;
  severity: IssueSeverity;
  entity: 'schema' | 'table' | 'user' | 'account' | 'app_owner' | 'target';
  fingerprint: string | null;
  detail: string;
}

export interface ParsedConnectionInfo {
  host: string;
  port: number | null;
  database: string;
  isLocal: boolean;
  isDisposableName: boolean;
  fingerprint: string;
}

export interface SchemaInspection {
  schemaName: string;
  presentTables: string[];
  userColumns: string[];
  accountColumns: string[];
  userColumnTypes: Record<string, string>;
  accountColumnTypes: Record<string, string>;
  userTimestampColumnsWithoutTz: string[];
  accountTimestampColumnsWithoutTz: string[];
  missingUserColumns: string[];
  missingAccountColumns: string[];
  hasBannedColumn: boolean;
  hasBanReasonColumn: boolean;
  hasBanExpiresColumn: boolean;
  hasDisabledColumn: boolean;
  hasDeletedAtColumn: boolean;
  hasIsDeletedColumn: boolean;
  hasTwoFactorEnabledColumn: boolean;
  hasRoleColumn: boolean;
  hasLegacyUsersSync: boolean;
  tableRowCounts: Record<string, number>;
  unexpectedTables: string[];
}

export interface SourceUserRow {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean | null;
  image: string | null;
  createdAt: Date;
  updatedAt: Date;
  banned: boolean | null;
  banReason: string | null;
  banExpires: Date | null;
  disabled: boolean | null;
  deletedAt: Date | null;
  isDeleted: boolean | null;
  twoFactorEnabled: boolean | null;
  role: string | null;
}

export interface SourceAccountRow {
  id: string;
  accountId: string;
  providerId: string;
  userId: string;
  scope: string | null;
  hasPassword: boolean;
  password: string | null;
  passwordHashClass: PasswordHashClass;
  hasAnyOauthToken: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface SourceSnapshot {
  schema: SchemaInspection;
  users: SourceUserRow[];
  accounts: SourceAccountRow[];
}

export interface AppOwnerAudit {
  tableRowCounts: Record<string, number>;
  ownerIdColumnTypes: Record<string, string>;
  demoWorkspaceCount: number;
  invalidDemoWorkspaceCount: number;
  nonDemoReservedSubjectCount: number;
  nonDemoOwnerCount: number;
  orphanOwnerFingerprints: string[];
  storedObjectRefCountMismatches: number;
  issues: MigrationIssue[];
}

export interface PlannedUser {
  id: string;
  name: string;
  email: string;
  originalEmailDiffersInCase: boolean;
  emailVerified: boolean;
  image: string | null;
  createdAt: Date;
  updatedAt: Date;
  banned: boolean;
  banReason: string | null;
  banExpires: Date | null;
  role: string | null;
}

export interface PlannedAccount {
  id: string;
  accountId: string;
  providerId: 'credential' | 'google';
  userId: string;
  scope: string | null;
  password: string | null;
  passwordHashClass: PasswordHashClass;
  createdAt: Date;
  updatedAt: Date;
}

export interface MigrationPlanSummary {
  sourceUserCount: number;
  sourceAccountCount: number;
  plannedUserCount: number;
  plannedCredentialAccountCount: number;
  plannedGoogleAccountCount: number;
  unverifiedUserCount: number;
  bannedUserCount: number;
  disabledOrDeletedUserCount: number;
  oauthTokensStrippedCount: number;
  passwordHashClasses: Record<string, number>;
  providerCounts: Record<string, number>;
  roleCounts: Record<string, number>;
  emailCaseNormalizedCount: number;
  blockingErrorCount: number;
  warningCount: number;
}

export interface MigrationPlan {
  summary: MigrationPlanSummary;
  plannedUsers: PlannedUser[];
  plannedAccounts: PlannedAccount[];
  issues: MigrationIssue[];
  blockingErrors: MigrationIssue[];
  warnings: MigrationIssue[];
  targetSupportsBanFields: boolean;
  targetSupportsRoleField: boolean;
}

export interface TargetSchemaInspection {
  schemaName: string;
  hasUserTable: boolean;
  hasAccountTable: boolean;
  hasSessionTable: boolean;
  hasVerificationTable: boolean;
  hasJwksTable: boolean;
  userColumns: string[];
  accountColumns: string[];
  missingUserColumns: string[];
  missingAccountColumns: string[];
  supportsBanFields: boolean;
  supportsRoleField: boolean;
}

export interface TargetDiffResult {
  usersToInsert: PlannedUser[];
  usersUnchanged: number;
  accountsToInsert: PlannedAccount[];
  accountsUnchanged: number;
  conflicts: MigrationIssue[];
}

export interface ApplyMigrationResult {
  committed: boolean;
  rolledBack: boolean;
  usersInserted: number;
  usersUnchanged: number;
  accountsInserted: number;
  accountsUnchanged: number;
  oauthTokensStripped: number;
  sessionsCopied: 0;
  conflicts: MigrationIssue[];
  errorCode: string | null;
  errorDetail: string | null;
}

export class MigrationSafetyError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MigrationSafetyError';
    this.code = code;
  }
}

export function redactFingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

export function assertIdentifier(name: string): string {
  if (!IDENTIFIER_RE.test(name)) {
    throw new MigrationSafetyError(
      'INVALID_SQL_IDENTIFIER',
      `Invalid SQL identifier: "${name}".`,
    );
  }
  return name;
}

export function quoteIdent(name: string): string {
  return `"${assertIdentifier(name)}"`;
}

export function assertEnvVarName(name: string): string {
  if (!ENV_VAR_NAME_RE.test(name)) {
    throw new MigrationSafetyError(
      'INVALID_ENV_VAR_NAME',
      `Invalid environment variable name: "${name}".`,
    );
  }
  return name;
}

export function assertNoPgDriverEnvOverrides(
  env: Record<string, string | undefined> = process.env,
): void {
  const offending = PG_DRIVER_ENV_OVERRIDES.filter((key) => {
    const val = env[key];
    return typeof val === 'string' && val.length > 0;
  });
  if (offending.length > 0) {
    throw new MigrationSafetyError(
      'PG_ENV_OVERRIDE_FORBIDDEN',
      `Refusing to run with PostgreSQL driver override env var(s) set: ${offending.join(', ')}.`,
    );
  }
}

export function isUnsafeTargetSchema(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    FORBIDDEN_TARGET_SCHEMA_EXACT.has(lower) ||
    lower.startsWith('neon_') ||
    lower.startsWith('pg_')
  );
}

export function assertSafeTargetSchema(name: string): string {
  const safe = assertIdentifier(name);
  if (isUnsafeTargetSchema(safe)) {
    throw new MigrationSafetyError(
      'FORBIDDEN_TARGET_SCHEMA',
      `Refusing to write into protected or system schema "${safe}".`,
    );
  }
  return safe;
}

export function assertSafeSyntheticSourceSchema(name: string): string {
  const safe = assertIdentifier(name);
  if (!SYNTHETIC_SOURCE_SCHEMA_RE.test(safe)) {
    throw new MigrationSafetyError(
      'FORBIDDEN_SYNTHETIC_SOURCE_SCHEMA',
      `Synthetic source schema "${safe}" must match ${SYNTHETIC_SOURCE_SCHEMA_RE.source}.`,
    );
  }
  return safe;
}

export function parsePostgresConnection(
  rawUrl: string | undefined,
  options: { strictWriteTarget?: boolean } = {},
): ParsedConnectionInfo {
  if (!rawUrl || !rawUrl.trim()) {
    throw new MigrationSafetyError(
      'MISSING_DATABASE_URL',
      'Required PostgreSQL connection URL environment variable is empty or unset.',
    );
  }
  const trimmed = rawUrl.trim();
  if (/[\s\u0000-\u001f\u007f\\]/.test(trimmed)) {
    throw new MigrationSafetyError(
      'INVALID_DATABASE_URL',
      'PostgreSQL connection URL contains forbidden whitespace, control characters, or backslashes.',
    );
  }
  if (trimmed.startsWith('/')) {
    throw new MigrationSafetyError(
      'INVALID_DATABASE_URL',
      'Unix socket connection paths are not permitted.',
    );
  }
  const schemeMatch = /^(postgres(?:ql)?):\/\/([^/?#]*)/i.exec(trimmed);
  if (!schemeMatch) {
    throw new MigrationSafetyError(
      'INVALID_DATABASE_URL',
      'Connection URL must use postgres:// or postgresql:// scheme with explicit authority.',
    );
  }
  const rawAuthority = schemeMatch[2];
  const atIdx = rawAuthority.lastIndexOf('@');
  const rawHostPort = atIdx >= 0 ? rawAuthority.slice(atIdx + 1) : rawAuthority;
  if (!rawHostPort || /[,;%]/.test(rawHostPort)) {
    throw new MigrationSafetyError(
      'INVALID_DATABASE_URL',
      'Connection URL authority must contain a single plain hostname (no multi-host or percent-encoding).',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new MigrationSafetyError(
      'INVALID_DATABASE_URL',
      'PostgreSQL connection URL could not be parsed.',
    );
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new MigrationSafetyError(
      'INVALID_DATABASE_URL',
      'Connection URL must use postgres:// or postgresql:// scheme.',
    );
  }
  if (parsed.hash) {
    throw new MigrationSafetyError(
      'INVALID_DATABASE_URL',
      'Connection URL fragments are not permitted.',
    );
  }

  // Extract raw hostname before WHATWG URL normalization (blocks octal/hex/decimal IP aliases).
  let rawHost = '';
  let rawPort = '';
  if (rawHostPort.startsWith('[')) {
    const closeIdx = rawHostPort.indexOf(']');
    if (closeIdx < 0) {
      throw new MigrationSafetyError(
        'INVALID_DATABASE_URL',
        'Malformed IPv6 literal in connection URL.',
      );
    }
    rawHost = rawHostPort.slice(1, closeIdx);
    const rest = rawHostPort.slice(closeIdx + 1);
    if (rest.startsWith(':')) {
      rawPort = rest.slice(1);
    } else if (rest.length > 0) {
      throw new MigrationSafetyError(
        'INVALID_DATABASE_URL',
        'Malformed port after IPv6 literal in connection URL.',
      );
    }
  } else {
    const colonIdx = rawHostPort.lastIndexOf(':');
    if (colonIdx >= 0) {
      rawHost = rawHostPort.slice(0, colonIdx);
      rawPort = rawHostPort.slice(colonIdx + 1);
    } else {
      rawHost = rawHostPort;
    }
  }
  if (rawPort && (!/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535)) {
    throw new MigrationSafetyError(
      'INVALID_DATABASE_URL',
      'Connection URL port must be an integer between 1 and 65535.',
    );
  }

  const host = parsed.hostname.toLowerCase();
  const normalizedRawHost = rawHost.toLowerCase();
  const canonicalLoopback =
    normalizedRawHost === 'localhost' ||
    normalizedRawHost === '127.0.0.1' ||
    normalizedRawHost === '::1';
  if (options.strictWriteTarget && !canonicalLoopback) {
    throw new MigrationSafetyError(
      'NON_LOCAL_TARGET_FORBIDDEN',
      'Write target host must be canonical loopback ("127.0.0.1", "localhost", or "::1").',
    );
  }

  if (
    !parsed.pathname.startsWith('/') ||
    parsed.pathname.startsWith('//') ||
    /%2f/i.test(parsed.pathname)
  ) {
    throw new MigrationSafetyError(
      'INVALID_DATABASE_URL',
      'Connection URL database path must contain a single plain segment.',
    );
  }
  const rawDbSegment = parsed.pathname.slice(1);
  let database: string;
  try {
    database = decodeURIComponent(rawDbSegment);
  } catch {
    throw new MigrationSafetyError(
      'INVALID_DATABASE_URL',
      'Connection URL database name contains invalid percent-encoding.',
    );
  }
  if (
    !host ||
    !database ||
    database.includes('/') ||
    database.includes('..') ||
    /[\s\u0000-\u001f\u007f]/.test(database)
  ) {
    throw new MigrationSafetyError(
      'INVALID_DATABASE_URL',
      'Connection URL must specify a valid single hostname and database name.',
    );
  }

  const seenParams = new Set<string>();
  for (const [key, value] of parsed.searchParams.entries()) {
    const lowerKey = key.toLowerCase();
    if (seenParams.has(lowerKey)) {
      throw new MigrationSafetyError(
        'FORBIDDEN_URL_QUERY_PARAM',
        `Duplicate connection URL query parameter "${lowerKey}" is forbidden.`,
      );
    }
    seenParams.add(lowerKey);
    if (options.strictWriteTarget) {
      if (lowerKey !== 'sslmode' || value.toLowerCase() !== 'disable') {
        throw new MigrationSafetyError(
          'FORBIDDEN_URL_QUERY_PARAM',
          `Query parameter "${lowerKey}" is forbidden on disposable local write target URLs.`,
        );
      }
    } else if (!READ_ONLY_ALLOWED_QUERY_PARAMS.has(lowerKey)) {
      throw new MigrationSafetyError(
        'FORBIDDEN_URL_QUERY_PARAM',
        `Query parameter "${lowerKey}" is forbidden in PostgreSQL connection URLs.`,
      );
    }
  }

  const port = rawPort ? Number(rawPort) : parsed.port ? Number(parsed.port) : null;
  const isLocal = LOCAL_HOSTS.has(host) && canonicalLoopback;
  const isDisposableName = STRICT_DISPOSABLE_DB_NAME_RE.test(database);
  const fingerprint = redactFingerprint(`${host}:${port ?? 5432}/${database}`);
  return { host, port, database, isLocal, isDisposableName, fingerprint };
}

export function assertDisposableLocalTarget(
  targetUrl: string | undefined,
  options: {
    confirmDisposableLocal: boolean;
    targetSchema?: string;
    sourceUrl?: string;
    sourceSchema?: string;
    env?: Record<string, string | undefined>;
  },
): ParsedConnectionInfo {
  assertNoPgDriverEnvOverrides(options.env ?? process.env);
  const target = parsePostgresConnection(targetUrl, { strictWriteTarget: true });
  const targetSchema = assertSafeTargetSchema(options.targetSchema ?? 'public');
  if (!target.isLocal) {
    throw new MigrationSafetyError(
      'NON_LOCAL_TARGET_FORBIDDEN',
      `Write operations are strictly restricted to loopback local PostgreSQL hosts (got non-local host fingerprint ${target.fingerprint}).`,
    );
  }
  if (!target.isDisposableName) {
    throw new MigrationSafetyError(
      'NON_DISPOSABLE_DB_NAME',
      `Target database "${target.database}" does not match strict disposable rehearsal naming (${STRICT_DISPOSABLE_DB_NAME_RE.source}).`,
    );
  }
  if (!options.confirmDisposableLocal) {
    throw new MigrationSafetyError(
      'CONFIRMATION_REQUIRED',
      'Explicit --confirm-disposable-local flag is required for any write operation.',
    );
  }
  if (options.sourceUrl) {
    const source = parsePostgresConnection(options.sourceUrl);
    const sourceSchema = assertIdentifier(options.sourceSchema ?? 'neon_auth');
    if (
      source.host === target.host &&
      (source.port ?? 5432) === (target.port ?? 5432) &&
      source.database === target.database &&
      sourceSchema.toLowerCase() === targetSchema.toLowerCase()
    ) {
      throw new MigrationSafetyError(
        'SOURCE_EQUALS_TARGET',
        'Refusing to write when target database and schema match source.',
      );
    }
  }
  return target;
}

/**
 * Builds an explicit node-pg config with no `connectionString` so pg cannot
 * re-parse URL query overrides or fall back to PG* host/port/db/ssl env vars.
 */
export function buildStrictLocalPoolConfig(
  targetUrl: string,
  options: {
    confirmDisposableLocal: boolean;
    targetSchema?: string;
    env?: Record<string, string | undefined>;
  },
): {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string | undefined;
  ssl: false;
  max: number;
  idleTimeoutMillis: number;
  connectionTimeoutMillis: number;
  client_encoding: 'UTF8';
} {
  const info = assertDisposableLocalTarget(targetUrl, options);
  const parsed = new URL(targetUrl.trim());
  const rawHost = info.host.replace(/^\[|\]$/g, '');
  const user = parsed.username ? decodeURIComponent(parsed.username) : 'postgres';
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  return {
    host: rawHost,
    port: info.port ?? 5432,
    database: info.database,
    user,
    password,
    ssl: false,
    max: 4,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    client_encoding: 'UTF8',
  };
}

export async function verifyConnectedDisposableLocalTarget(
  client: PoolClient,
  expectedTarget: ParsedConnectionInfo,
  options: {
    targetSchema?: string;
    requireTargetSchemaExists?: boolean;
    requireFreshClusterDb?: boolean;
    syntheticSourceSchema?: string;
  } = {},
): Promise<{
  database: string;
  serverAddr: string;
  serverPort: number;
}> {
  const targetSchema = assertSafeTargetSchema(options.targetSchema ?? 'public');
  const res = await client.query<{
    db: string;
    server_addr: string | null;
    server_port: number | null;
    in_recovery: boolean;
  }>(
    `SELECT
       current_database() AS db,
       host(inet_server_addr()) AS server_addr,
       inet_server_port() AS server_port,
       pg_is_in_recovery() AS in_recovery`,
  );
  const row = res.rows[0];
  if (!row) {
    throw new MigrationSafetyError(
      'TARGET_VERIFICATION_FAILED',
      'Could not verify connected PostgreSQL target metadata.',
    );
  }
  if (row.db !== expectedTarget.database || !STRICT_DISPOSABLE_DB_NAME_RE.test(row.db)) {
    throw new MigrationSafetyError(
      'TARGET_DB_MISMATCH',
      `Connected database "${row.db}" does not match expected disposable target "${expectedTarget.database}".`,
    );
  }
  if (row.server_addr !== '127.0.0.1' && row.server_addr !== '::1') {
    throw new MigrationSafetyError(
      'NON_LOCAL_CONNECTED_SERVER',
      'Connected PostgreSQL server address is not loopback TCP (127.0.0.1 or ::1).',
    );
  }
  const expectedPort = expectedTarget.port ?? 5432;
  if (Number(row.server_port) !== expectedPort) {
    throw new MigrationSafetyError(
      'TARGET_PORT_MISMATCH',
      `Connected PostgreSQL server port (${String(row.server_port)}) does not match expected port (${expectedPort}).`,
    );
  }
  if (row.in_recovery) {
    throw new MigrationSafetyError(
      'TARGET_IN_RECOVERY',
      'Connected PostgreSQL server is in recovery (read-only replica).',
    );
  }

  const schemaCheck = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS exists`,
    [targetSchema],
  );
  if (options.requireTargetSchemaExists && !schemaCheck.rows[0]?.exists) {
    throw new MigrationSafetyError(
      'TARGET_SCHEMA_MISSING',
      `Target schema "${targetSchema}" does not exist in connected disposable database.`,
    );
  }

  if (options.requireFreshClusterDb) {
    const publicObjs = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM information_schema.tables
       WHERE table_schema = 'public'`,
    );
    if (Number(publicObjs.rows[0]?.count ?? 0) > 0) {
      throw new MigrationSafetyError(
        'TARGET_DB_NOT_FRESH',
        'Synthetic rehearsal requires a fresh disposable database with zero tables in schema "public".',
      );
    }
    const protectedSchemas = await client.query<{ nspname: string }>(
      `SELECT nspname FROM pg_namespace
       WHERE nspname = 'neon_auth' OR nspname LIKE 'neon_%'`,
    );
    if (protectedSchemas.rows.length > 0) {
      throw new MigrationSafetyError(
        'TARGET_DB_NOT_FRESH',
        'Refusing synthetic rehearsal in a database that already contains a neon_* schema.',
      );
    }
    if (options.syntheticSourceSchema) {
      const safeSrc = assertSafeSyntheticSourceSchema(options.syntheticSourceSchema);
      const srcExists = await client.query<{ exists: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS exists`,
        [safeSrc],
      );
      if (srcExists.rows[0]?.exists) {
        throw new MigrationSafetyError(
          'TARGET_DB_NOT_FRESH',
          `Synthetic source schema "${safeSrc}" already exists; refusing destructive overwrite.`,
        );
      }
    }
  }

  return {
    database: row.db,
    serverAddr: row.server_addr,
    serverPort: Number(row.server_port),
  };
}

export function assertJwksHasNoPrivateKeys(jwks: unknown): void {
  if (!jwks || typeof jwks !== 'object' || !Array.isArray((jwks as { keys?: unknown }).keys)) {
    throw new MigrationSafetyError('INVALID_JWKS', 'JWKS payload is missing a keys array.');
  }
  const keys = (jwks as { keys: unknown[] }).keys;
  if (keys.length === 0) {
    throw new MigrationSafetyError('INVALID_JWKS', 'JWKS payload contains zero public keys.');
  }
  for (const key of keys) {
    if (!key || typeof key !== 'object') {
      throw new MigrationSafetyError('INVALID_JWKS', 'JWKS contains a non-object key entry.');
    }
    for (const field of Object.keys(key as Record<string, unknown>)) {
      if (PRIVATE_JWK_FIELDS.has(field)) {
        throw new MigrationSafetyError(
          'JWKS_CONTAINS_PRIVATE_KEY',
          `Refusing to export JWKS containing private key field "${field}".`,
        );
      }
    }
  }
}

export function assertProductionImportDisabled(targetUrl?: string): never {
  void targetUrl;
  throw new MigrationSafetyError(
    'PRODUCTION_IMPORT_DISABLED',
    'Direct --mode=import is hard-disabled pending separate authorization. Use --mode=rehearse --synthetic --confirm-disposable-local on a fresh disposable local database.',
  );
}

export function classifyPasswordHash(hash: string | null | undefined): PasswordHashClass {
  if (!hash || !hash.trim()) return 'missing';
  if (BETTER_AUTH_SCRYPT_RE.test(hash)) return 'better_auth_scrypt';
  if (BCRYPT_RE.test(hash)) return 'bcrypt';
  if (ARGON2_RE.test(hash)) return 'argon2';
  if (SCRYPT_MCF_RE.test(hash)) return 'scrypt_mcf';
  if (PBKDF2_RE.test(hash)) return 'pbkdf2';
  return 'unknown';
}

export async function withReadOnlyTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    return await fn(client);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

async function listSchemaTables(client: PoolClient, schemaName: string): Promise<string[]> {
  const res = await client.query<{ table_name: string }>(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = $1 AND table_type = 'BASE TABLE'
     ORDER BY table_name`,
    [schemaName],
  );
  return res.rows.map((r) => r.table_name);
}

async function listTableColumnsWithTypes(
  client: PoolClient,
  schemaName: string,
  tableName: string,
): Promise<Array<{ columnName: string; dataType: string }>> {
  const res = await client.query<{ column_name: string; data_type: string }>(
    `SELECT column_name, data_type
     FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2
     ORDER BY ordinal_position`,
    [schemaName, tableName],
  );
  return res.rows.map((r) => ({ columnName: r.column_name, dataType: r.data_type }));
}

async function listTableColumns(
  client: PoolClient,
  schemaName: string,
  tableName: string,
): Promise<string[]> {
  const cols = await listTableColumnsWithTypes(client, schemaName, tableName);
  return cols.map((c) => c.columnName);
}

export async function introspectSourceSchema(
  client: PoolClient,
  schemaName = 'neon_auth',
): Promise<SchemaInspection> {
  const safeSchema = assertIdentifier(schemaName);
  const presentTables = await listSchemaTables(client, safeSchema);
  const tableSet = new Set(presentTables);

  const userColMeta = tableSet.has('user')
    ? await listTableColumnsWithTypes(client, safeSchema, 'user')
    : [];
  const accountColMeta = tableSet.has('account')
    ? await listTableColumnsWithTypes(client, safeSchema, 'account')
    : [];

  const userColumns = userColMeta.map((c) => c.columnName);
  const accountColumns = accountColMeta.map((c) => c.columnName);
  const userColumnTypes = Object.fromEntries(userColMeta.map((c) => [c.columnName, c.dataType]));
  const accountColumnTypes = Object.fromEntries(
    accountColMeta.map((c) => [c.columnName, c.dataType]),
  );
  const userTimestampColumnsWithoutTz = userColMeta
    .filter((c) => c.dataType === 'timestamp without time zone')
    .map((c) => c.columnName);
  const accountTimestampColumnsWithoutTz = accountColMeta
    .filter((c) => c.dataType === 'timestamp without time zone')
    .map((c) => c.columnName);

  const userColSet = new Set(userColumns);
  const accountColSet = new Set(accountColumns);

  const missingUserColumns = REQUIRED_USER_COLUMNS.filter((c) => !userColSet.has(c));
  const missingAccountColumns = REQUIRED_ACCOUNT_COLUMNS.filter((c) => !accountColSet.has(c));

  const tableRowCounts: Record<string, number> = {};
  for (const tbl of presentTables) {
    if (!IDENTIFIER_RE.test(tbl)) continue;
    const countRes = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${quoteIdent(safeSchema)}.${quoteIdent(tbl)}`,
    );
    tableRowCounts[tbl] = Number(countRes.rows[0]?.count ?? 0);
  }

  const knownTables = new Set<string>(['user', 'account', ...OPTIONAL_NEON_AUTH_TABLES]);
  const unexpectedTables = presentTables.filter((t) => !knownTables.has(t));

  return {
    schemaName: safeSchema,
    presentTables,
    userColumns,
    accountColumns,
    userColumnTypes,
    accountColumnTypes,
    userTimestampColumnsWithoutTz,
    accountTimestampColumnsWithoutTz,
    missingUserColumns,
    missingAccountColumns,
    hasBannedColumn: userColSet.has('banned'),
    hasBanReasonColumn: userColSet.has('banReason'),
    hasBanExpiresColumn: userColSet.has('banExpires'),
    hasDisabledColumn: userColSet.has('disabled'),
    hasDeletedAtColumn: userColSet.has('deletedAt'),
    hasIsDeletedColumn: userColSet.has('isDeleted'),
    hasTwoFactorEnabledColumn: userColSet.has('twoFactorEnabled'),
    hasRoleColumn: userColSet.has('role'),
    hasLegacyUsersSync: tableSet.has('users_sync'),
    tableRowCounts,
    unexpectedTables,
  };
}

export async function introspectTargetSchema(
  client: PoolClient,
  schemaName = 'public',
): Promise<TargetSchemaInspection> {
  const safeSchema = assertIdentifier(schemaName);
  const presentTables = await listSchemaTables(client, safeSchema);
  const tableSet = new Set(presentTables);

  const userColumns = tableSet.has('user')
    ? await listTableColumns(client, safeSchema, 'user')
    : [];
  const accountColumns = tableSet.has('account')
    ? await listTableColumns(client, safeSchema, 'account')
    : [];
  const userColSet = new Set(userColumns);
  const accountColSet = new Set(accountColumns);

  const missingUserColumns = REQUIRED_USER_COLUMNS.filter((c) => !userColSet.has(c));
  const missingAccountColumns = REQUIRED_ACCOUNT_COLUMNS.filter((c) => !accountColSet.has(c));

  return {
    schemaName: safeSchema,
    hasUserTable: tableSet.has('user'),
    hasAccountTable: tableSet.has('account'),
    hasSessionTable: tableSet.has('session'),
    hasVerificationTable: tableSet.has('verification'),
    hasJwksTable: tableSet.has('jwks'),
    userColumns,
    accountColumns,
    missingUserColumns,
    missingAccountColumns,
    supportsBanFields:
      userColSet.has('banned') && userColSet.has('banReason') && userColSet.has('banExpires'),
    supportsRoleField: userColSet.has('role'),
  };
}

/**
 * Reads source users and accounts inside a caller-managed READ ONLY transaction.
 * Never selects `session`, `verification`, `jwks`, or raw OAuth token strings.
 */
export async function readSourceSnapshot(
  client: PoolClient,
  schemaName = 'neon_auth',
): Promise<SourceSnapshot> {
  const schema = await introspectSourceSchema(client, schemaName);
  if (
    !schema.presentTables.includes('user') ||
    !schema.presentTables.includes('account') ||
    schema.missingUserColumns.length > 0 ||
    schema.missingAccountColumns.length > 0
  ) {
    return { schema, users: [], accounts: [] };
  }

  const qSchema = quoteIdent(schema.schemaName);
  const userSelectParts = [
    '"id"::text AS "id"',
    '"name"',
    '"email"',
    '"emailVerified"',
    '"image"',
    '"createdAt"',
    '"updatedAt"',
    schema.hasBannedColumn ? '"banned"' : 'NULL::boolean AS "banned"',
    schema.hasBanReasonColumn ? '"banReason"' : 'NULL::text AS "banReason"',
    schema.hasBanExpiresColumn ? '"banExpires"' : 'NULL::timestamptz AS "banExpires"',
    schema.hasDisabledColumn ? '"disabled"' : 'NULL::boolean AS "disabled"',
    schema.hasDeletedAtColumn ? '"deletedAt"' : 'NULL::timestamptz AS "deletedAt"',
    schema.hasIsDeletedColumn ? '"isDeleted"' : 'NULL::boolean AS "isDeleted"',
    schema.hasTwoFactorEnabledColumn
      ? '"twoFactorEnabled"'
      : 'NULL::boolean AS "twoFactorEnabled"',
    schema.hasRoleColumn ? '"role"' : 'NULL::text AS "role"',
  ];

  const usersRes = await client.query<{
    id: string;
    name: string;
    email: string;
    emailVerified: boolean | null;
    image: string | null;
    createdAt: Date;
    updatedAt: Date;
    banned: boolean | null;
    banReason: string | null;
    banExpires: Date | null;
    disabled: boolean | null;
    deletedAt: Date | null;
    isDeleted: boolean | null;
    twoFactorEnabled: boolean | null;
    role: string | null;
  }>(`SELECT ${userSelectParts.join(', ')} FROM ${qSchema}."user" ORDER BY "createdAt", "id"`);

  const accountColSet = new Set(schema.accountColumns);
  const tokenChecks = OAUTH_TOKEN_COLUMNS.filter((col) => accountColSet.has(col)).map(
    (col) => `${quoteIdent(col)} IS NOT NULL`,
  );
  const hasTokenExpr = tokenChecks.length > 0 ? `(${tokenChecks.join(' OR ')})` : 'false';

  const accountsRes = await client.query<{
    id: string;
    accountId: string;
    providerId: string;
    userId: string;
    scope: string | null;
    password: string | null;
    hasAnyOauthToken: boolean;
    createdAt: Date;
    updatedAt: Date;
  }>(
    `SELECT
       "id"::text AS "id",
       "accountId"::text AS "accountId",
       "providerId"::text AS "providerId",
       "userId"::text AS "userId",
       "scope",
       "password",
       ${hasTokenExpr} AS "hasAnyOauthToken",
       "createdAt",
       "updatedAt"
     FROM ${qSchema}."account"
     ORDER BY "createdAt", "id"`,
  );

  const users: SourceUserRow[] = usersRes.rows.map((r) => ({
    ...r,
    createdAt: new Date(r.createdAt),
    updatedAt: new Date(r.updatedAt),
    banExpires: r.banExpires ? new Date(r.banExpires) : null,
    deletedAt: r.deletedAt ? new Date(r.deletedAt) : null,
  }));

  const accounts: SourceAccountRow[] = accountsRes.rows.map((r) => {
    const hasPassword = typeof r.password === 'string' && r.password.length > 0;
    return {
      id: r.id,
      accountId: r.accountId,
      providerId: r.providerId,
      userId: r.userId,
      scope: r.scope,
      hasPassword,
      password: r.password,
      passwordHashClass: classifyPasswordHash(r.password),
      hasAnyOauthToken: Boolean(r.hasAnyOauthToken),
      createdAt: new Date(r.createdAt),
      updatedAt: new Date(r.updatedAt),
    };
  });

  return { schema, users, accounts };
}

export async function auditAppOwners(
  client: PoolClient,
  sourceUserIds: ReadonlySet<string>,
  schemaName = 'public',
): Promise<AppOwnerAudit> {
  const safeSchema = assertIdentifier(schemaName);
  const qSchema = quoteIdent(safeSchema);
  const presentTables = new Set(await listSchemaTables(client, safeSchema));
  const issues: MigrationIssue[] = [];
  const tableRowCounts: Record<string, number> = {};
  const ownerIdColumnTypes: Record<string, string> = {};

  for (const table of [...APP_OWNER_TABLES, 'stored_objects']) {
    if (!presentTables.has(table)) {
      tableRowCounts[table] = 0;
      issues.push({
        code: 'APP_TABLE_MISSING',
        severity: 'warning',
        entity: 'app_owner',
        fingerprint: null,
        detail: `Application table "${table}" not present in schema "${safeSchema}".`,
      });
      continue;
    }
    if (table !== 'stored_objects') {
      const colMeta = await listTableColumnsWithTypes(client, safeSchema, table);
      const ownerCol = colMeta.find((c) => c.columnName === 'owner_id');
      if (ownerCol) {
        ownerIdColumnTypes[table] = ownerCol.dataType;
        if (ownerCol.dataType !== 'text') {
          issues.push({
            code: 'APP_OWNER_ID_TYPE_MISMATCH',
            severity: 'error',
            entity: 'app_owner',
            fingerprint: null,
            detail: `Application table "${table}.owner_id" has type "${ownerCol.dataType}" (expected "text" per CONTRACTS.md).`,
          });
        }
      }
    }
    const res = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${qSchema}.${quoteIdent(table)}`,
    );
    tableRowCounts[table] = Number(res.rows[0]?.count ?? 0);
  }

  let demoWorkspaceCount = 0;
  let invalidDemoWorkspaceCount = 0;
  let nonDemoReservedSubjectCount = 0;
  const nonDemoOwners = new Set<string>();
  let storedObjectRefCountMismatches = 0;

  if (presentTables.has('workspaces')) {
    const wsDemoRes = await client.query<{
      demo_count: string;
      invalid_demo: string;
      non_demo_reserved: string;
    }>(
      `SELECT
         count(*) FILTER (WHERE is_demo = true AND owner_id::text = $1)::text AS demo_count,
         count(*) FILTER (WHERE is_demo = true AND owner_id::text <> $1)::text AS invalid_demo,
         count(*) FILTER (WHERE is_demo = false AND owner_id::text = $1)::text AS non_demo_reserved
       FROM ${qSchema}.workspaces`,
      [RESERVED_DEMO_OWNER_ID],
    );
    demoWorkspaceCount = Number(wsDemoRes.rows[0]?.demo_count ?? 0);
    invalidDemoWorkspaceCount = Number(wsDemoRes.rows[0]?.invalid_demo ?? 0);
    nonDemoReservedSubjectCount = Number(wsDemoRes.rows[0]?.non_demo_reserved ?? 0);

    if (invalidDemoWorkspaceCount > 0) {
      issues.push({
        code: 'DEMO_INVARIANT_VIOLATION',
        severity: 'error',
        entity: 'app_owner',
        fingerprint: null,
        detail: `Found ${invalidDemoWorkspaceCount} demo workspace(s) with owner_id != '__demo__'.`,
      });
    }
    if (nonDemoReservedSubjectCount > 0) {
      issues.push({
        code: 'RESERVED_DEMO_SUBJECT_IN_APP',
        severity: 'error',
        entity: 'app_owner',
        fingerprint: null,
        detail: `Found ${nonDemoReservedSubjectCount} non-demo workspace(s) using reserved owner_id '__demo__'.`,
      });
    }
  }

  for (const table of APP_OWNER_TABLES) {
    if (!presentTables.has(table)) continue;
    const ownerRes = await client.query<{ owner_id: string }>(
      table === 'workspaces'
        ? `SELECT DISTINCT owner_id::text AS owner_id FROM ${qSchema}.workspaces WHERE is_demo = false`
        : `SELECT DISTINCT owner_id::text AS owner_id FROM ${qSchema}.${quoteIdent(table)} WHERE owner_id::text <> $1`,
      table === 'workspaces' ? [] : [RESERVED_DEMO_OWNER_ID],
    );
    for (const row of ownerRes.rows) {
      if (row.owner_id === RESERVED_DEMO_OWNER_ID) {
        nonDemoReservedSubjectCount += 1;
        issues.push({
          code: 'RESERVED_DEMO_SUBJECT_IN_APP',
          severity: 'error',
          entity: 'app_owner',
          fingerprint: null,
          detail: `Non-demo row in "${table}" uses reserved owner_id '__demo__'.`,
        });
        continue;
      }
      nonDemoOwners.add(row.owner_id);
    }
  }

  const orphanOwnerFingerprints: string[] = [];
  for (const ownerId of Array.from(nonDemoOwners).sort()) {
    if (!sourceUserIds.has(ownerId)) {
      const fp = redactFingerprint(ownerId);
      orphanOwnerFingerprints.push(fp);
      issues.push({
        code: 'ORPHAN_APP_OWNER',
        severity: 'error',
        entity: 'app_owner',
        fingerprint: fp,
        detail: `Application owner_id (fp=${fp}) has no matching user.id in source auth schema.`,
      });
    }
  }

  if (presentTables.has('stored_objects') && presentTables.has('source_documents')) {
    const mismatchRes = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM ${qSchema}.stored_objects o
       LEFT JOIN (
         SELECT stored_object_id, count(*)::int AS actual_refs
         FROM ${qSchema}.source_documents
         GROUP BY stored_object_id
       ) s ON s.stored_object_id = o.id
       WHERE o.ref_count <> COALESCE(s.actual_refs, 0)`,
    );
    storedObjectRefCountMismatches = Number(mismatchRes.rows[0]?.count ?? 0);
    if (storedObjectRefCountMismatches > 0) {
      issues.push({
        code: 'STORED_OBJECT_REF_COUNT_MISMATCH',
        severity: 'error',
        entity: 'app_owner',
        fingerprint: null,
        detail: `Found ${storedObjectRefCountMismatches} stored_objects row(s) with ref_count mismatch.`,
      });
    }
  }

  return {
    tableRowCounts,
    ownerIdColumnTypes,
    demoWorkspaceCount,
    invalidDemoWorkspaceCount,
    nonDemoReservedSubjectCount,
    nonDemoOwnerCount: nonDemoOwners.size,
    orphanOwnerFingerprints,
    storedObjectRefCountMismatches,
    issues,
  };
}

export function buildMigrationPlan(
  snapshot: SourceSnapshot,
  targetSchema: TargetSchemaInspection | null,
  options: { appAudit?: AppOwnerAudit | null } = {},
): MigrationPlan {
  const issues: MigrationIssue[] = [];
  const { schema } = snapshot;

  // 1. Source schema validation
  if (!schema.presentTables.includes('user')) {
    issues.push({
      code: 'SOURCE_SCHEMA_MISSING',
      severity: 'error',
      entity: 'schema',
      fingerprint: null,
      detail: `Source table "${schema.schemaName}.user" does not exist.`,
    });
  }
  if (!schema.presentTables.includes('account')) {
    issues.push({
      code: 'SOURCE_SCHEMA_MISSING',
      severity: 'error',
      entity: 'schema',
      fingerprint: null,
      detail: `Source table "${schema.schemaName}.account" does not exist.`,
    });
  }
  if (schema.missingUserColumns.length > 0) {
    issues.push({
      code: 'SOURCE_SCHEMA_MISMATCH',
      severity: 'error',
      entity: 'schema',
      fingerprint: null,
      detail: `Source user table missing required columns: ${schema.missingUserColumns.join(', ')}.`,
    });
  }
  if (schema.missingAccountColumns.length > 0) {
    issues.push({
      code: 'SOURCE_SCHEMA_MISMATCH',
      severity: 'error',
      entity: 'schema',
      fingerprint: null,
      detail: `Source account table missing required columns: ${schema.missingAccountColumns.join(', ')}.`,
    });
  }
  for (const [col, dtype] of Object.entries(schema.userColumnTypes)) {
    if (col === 'id' && !ALLOWED_ID_COLUMN_TYPES.has(dtype)) {
      issues.push({
        code: 'SOURCE_SCHEMA_MISMATCH',
        severity: 'error',
        entity: 'schema',
        fingerprint: null,
        detail: `Source user.id has unsupported type "${dtype}" (expected uuid or text).`,
      });
    }
    if ((col === 'createdAt' || col === 'updatedAt' || col === 'banExpires') && !ALLOWED_TIMESTAMP_TYPES.has(dtype)) {
      issues.push({
        code: 'SOURCE_SCHEMA_MISMATCH',
        severity: 'error',
        entity: 'schema',
        fingerprint: null,
        detail: `Source user.${col} has unsupported timestamp type "${dtype}".`,
      });
    }
  }
  for (const [col, dtype] of Object.entries(schema.accountColumnTypes)) {
    if ((col === 'id' || col === 'userId' || col === 'accountId') && !ALLOWED_ID_COLUMN_TYPES.has(dtype)) {
      issues.push({
        code: 'SOURCE_SCHEMA_MISMATCH',
        severity: 'error',
        entity: 'schema',
        fingerprint: null,
        detail: `Source account.${col} has unsupported type "${dtype}" (expected uuid or text).`,
      });
    }
  }
  if (
    schema.userTimestampColumnsWithoutTz.length > 0 ||
    schema.accountTimestampColumnsWithoutTz.length > 0
  ) {
    issues.push({
      code: 'SOURCE_TIMESTAMP_WITHOUT_TZ',
      severity: 'warning',
      entity: 'schema',
      fingerprint: null,
      detail: `Source has timestamp without time zone column(s); verify UTC interpretation before any future cutover.`,
    });
  }
  if (schema.hasLegacyUsersSync) {
    issues.push({
      code: 'LEGACY_USERS_SYNC_PRESENT',
      severity: 'warning',
      entity: 'table',
      fingerprint: null,
      detail:
        'Legacy users_sync table detected; migration reads only canonical user/account tables.',
    });
  }
  for (const tbl of schema.presentTables) {
    const count = schema.tableRowCounts[tbl] ?? 0;
    if (BLOCKING_FEATURE_TABLES.has(tbl) && count > 0) {
      issues.push({
        code: 'BLOCKING_FEATURE_TABLE_NONEMPTY',
        severity: 'error',
        entity: 'table',
        fingerprint: null,
        detail: `Unsupported auth feature table "${tbl}" has ${count} row(s); refusing to strip security factors.`,
      });
    } else if (tbl === 'session' && count > 0) {
      issues.push({
        code: 'SESSIONS_EXCLUDED',
        severity: 'warning',
        entity: 'table',
        fingerprint: null,
        detail: `${count} source session row(s) intentionally excluded (users re-authenticate post-cutover).`,
      });
    } else if (tbl === 'verification' && count > 0) {
      issues.push({
        code: 'VERIFICATIONS_EXCLUDED',
        severity: 'warning',
        entity: 'table',
        fingerprint: null,
        detail: `${count} source verification token row(s) intentionally excluded.`,
      });
    } else if (tbl === 'jwks' && count > 0) {
      issues.push({
        code: 'JWKS_EXCLUDED',
        severity: 'warning',
        entity: 'table',
        fingerprint: null,
        detail: `${count} source JWKS row(s) intentionally excluded (target generates fresh keys).`,
      });
    } else if (
      (tbl === 'organization' || tbl === 'member' || tbl === 'invitation') &&
      count > 0
    ) {
      issues.push({
        code: 'UNSUPPORTED_ORG_DATA_PRESENT',
        severity: 'error',
        entity: 'table',
        fingerprint: null,
        detail: `Organization plugin table "${tbl}" has ${count} row(s); review before migrating.`,
      });
    }
  }

  // 2. Target schema validation (when provided)
  const targetSupportsBanFields = Boolean(targetSchema?.supportsBanFields);
  const targetSupportsRoleField = Boolean(targetSchema?.supportsRoleField);
  if (targetSchema) {
    if (!targetSchema.hasUserTable || !targetSchema.hasAccountTable) {
      issues.push({
        code: 'TARGET_SCHEMA_MISSING_TABLE',
        severity: 'error',
        entity: 'target',
        fingerprint: null,
        detail: 'Target schema is missing required Better Auth "user" or "account" table.',
      });
    }
    if (targetSchema.missingUserColumns.length > 0) {
      issues.push({
        code: 'TARGET_SCHEMA_MISSING_COLUMN',
        severity: 'error',
        entity: 'target',
        fingerprint: null,
        detail: `Target user table missing columns: ${targetSchema.missingUserColumns.join(', ')}.`,
      });
    }
    if (targetSchema.missingAccountColumns.length > 0) {
      issues.push({
        code: 'TARGET_SCHEMA_MISSING_COLUMN',
        severity: 'error',
        entity: 'target',
        fingerprint: null,
        detail: `Target account table missing columns: ${targetSchema.missingAccountColumns.join(', ')}.`,
      });
    }
  }

  // 3. User-level checks (duplicates, email merges, __demo__, verification, ban/disable/MFA)
  const userIdsSeen = new Set<string>();
  const duplicateUserIds = new Set<string>();
  const emailToUserIds = new Map<string, Set<string>>();

  for (const user of snapshot.users) {
    if (typeof user.id === 'string' && user.id.length > 0) {
      if (userIdsSeen.has(user.id)) {
        duplicateUserIds.add(user.id);
      }
      userIdsSeen.add(user.id);
    }
    if (typeof user.email === 'string' && user.email.trim().length > 0) {
      const normalized = user.email.trim().toLowerCase();
      const set = emailToUserIds.get(normalized) ?? new Set<string>();
      set.add(user.id);
      emailToUserIds.set(normalized, set);
    }
  }

  const invalidUserIds = new Set<string>();
  let unverifiedUserCount = 0;
  let bannedUserCount = 0;
  let disabledOrDeletedUserCount = 0;
  let emailCaseNormalizedCount = 0;
  let defaultRoleOmittedCount = 0;
  const roleCounts: Record<string, number> = {};
  const plannedUsers: PlannedUser[] = [];

  for (const user of snapshot.users) {
    const fp = redactFingerprint(String(user.id ?? 'empty'));
    if (typeof user.id !== 'string' || user.id.length === 0 || user.id.trim() !== user.id) {
      invalidUserIds.add(user.id);
      issues.push({
        code: 'MISSING_OR_INVALID_USER_ID',
        severity: 'error',
        entity: 'user',
        fingerprint: fp,
        detail: 'User has empty or whitespace-padded id; refusing silent trim.',
      });
      continue;
    }
    if (user.id === RESERVED_DEMO_OWNER_ID) {
      invalidUserIds.add(user.id);
      issues.push({
        code: 'RESERVED_DEMO_SUBJECT',
        severity: 'error',
        entity: 'user',
        fingerprint: fp,
        detail: "User id equals reserved sentinel '__demo__'.",
      });
      continue;
    }
    if (duplicateUserIds.has(user.id)) {
      invalidUserIds.add(user.id);
      issues.push({
        code: 'DUPLICATE_USER_ID',
        severity: 'error',
        entity: 'user',
        fingerprint: fp,
        detail: `Duplicate user.id detected (fp=${fp}).`,
      });
      continue;
    }
    if (
      typeof user.email !== 'string' ||
      user.email.trim() !== user.email ||
      !EMAIL_BASIC_RE.test(user.email)
    ) {
      invalidUserIds.add(user.id);
      issues.push({
        code: 'MISSING_OR_INVALID_EMAIL',
        severity: 'error',
        entity: 'user',
        fingerprint: fp,
        detail: `User (fp=${fp}) has missing, whitespace-padded, or malformed email.`,
      });
      continue;
    }
    const normalizedEmail = user.email.toLowerCase();
    const emailOwners = emailToUserIds.get(normalizedEmail);
    if (emailOwners && emailOwners.size > 1) {
      invalidUserIds.add(user.id);
      issues.push({
        code: 'DUPLICATE_EMAIL_NO_MERGE',
        severity: 'error',
        entity: 'user',
        fingerprint: fp,
        detail: `Case-insensitive email collision across ${emailOwners.size} distinct user IDs; automatic merging is forbidden.`,
      });
      continue;
    }
    if (typeof user.emailVerified !== 'boolean') {
      invalidUserIds.add(user.id);
      issues.push({
        code: 'AMBIGUOUS_EMAIL_VERIFIED',
        severity: 'error',
        entity: 'user',
        fingerprint: fp,
        detail: `User (fp=${fp}) has NULL/ambiguous emailVerified value.`,
      });
      continue;
    }
    if (!user.emailVerified) {
      unverifiedUserCount += 1;
    }

    const isBanned = Boolean(user.banned) || Boolean(user.banReason);
    if (isBanned) {
      bannedUserCount += 1;
      if (!targetSupportsBanFields) {
        invalidUserIds.add(user.id);
        issues.push({
          code: 'USER_BANNED_UNSUPPORTED_TARGET',
          severity: 'error',
          entity: 'user',
          fingerprint: fp,
          detail: `Banned user (fp=${fp}) cannot be imported because target schema lacks admin plugin banned/banReason/banExpires columns.`,
        });
        continue;
      }
    }

    const isDisabledOrDeleted =
      Boolean(user.disabled) || user.deletedAt !== null || Boolean(user.isDeleted);
    if (isDisabledOrDeleted) {
      disabledOrDeletedUserCount += 1;
      invalidUserIds.add(user.id);
      issues.push({
        code: 'USER_DISABLED_OR_DELETED',
        severity: 'error',
        entity: 'user',
        fingerprint: fp,
        detail: `Disabled or soft-deleted user (fp=${fp}) is quarantined and cannot be imported.`,
      });
      continue;
    }

    if (user.twoFactorEnabled) {
      invalidUserIds.add(user.id);
      issues.push({
        code: 'USER_TWO_FACTOR_ENABLED',
        severity: 'error',
        entity: 'user',
        fingerprint: fp,
        detail: `User (fp=${fp}) has twoFactorEnabled=true; refusing to strip MFA.`,
      });
      continue;
    }

    const normalizedRole =
      typeof user.role === 'string' && user.role.trim().length > 0
        ? user.role.trim().toLowerCase()
        : 'none';
    roleCounts[normalizedRole] = (roleCounts[normalizedRole] ?? 0) + 1;
    if (normalizedRole !== 'none' && !targetSupportsRoleField) {
      if (normalizedRole === 'user') {
        defaultRoleOmittedCount += 1;
      } else {
        invalidUserIds.add(user.id);
        issues.push({
          code: 'USER_ROLE_UNSUPPORTED_TARGET',
          severity: 'error',
          entity: 'user',
          fingerprint: fp,
          detail: `User (fp=${fp}) has non-default role "${normalizedRole}" but target schema lacks admin plugin "role" column.`,
        });
        continue;
      }
    }

    const originalEmailDiffersInCase = user.email !== normalizedEmail;
    if (originalEmailDiffersInCase) {
      emailCaseNormalizedCount += 1;
      issues.push({
        code: 'EMAIL_CASE_NORMALIZED',
        severity: 'warning',
        entity: 'user',
        fingerprint: fp,
        detail: `User (fp=${fp}) email will be lowercased for Better Auth lookup parity; user.id unchanged.`,
      });
    }

    plannedUsers.push({
      id: user.id,
      name: user.name,
      email: normalizedEmail,
      originalEmailDiffersInCase,
      emailVerified: user.emailVerified,
      image: user.image,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      banned: Boolean(user.banned),
      banReason: user.banReason,
      banExpires: user.banExpires,
      role: user.role,
    });
  }

  if (defaultRoleOmittedCount > 0) {
    issues.push({
      code: 'USER_DEFAULT_ROLE_OMITTED',
      severity: 'warning',
      entity: 'schema',
      fingerprint: null,
      detail: `${defaultRoleOmittedCount} user(s) carry default role "user"; target schema lacks admin plugin "role" column so role metadata is omitted.`,
    });
  }

  // 4. Account-level checks
  const validUserIdSet = new Set(snapshot.users.map((u) => u.id));
  const accountIdsSeen = new Set<string>();
  const providerAccountKeysSeen = new Map<string, number>();
  const userProviderKeysSeen = new Map<string, number>();
  const providerCounts: Record<string, number> = {};
  const passwordHashClasses: Record<string, number> = {};
  let oauthTokensStrippedCount = 0;

  for (const acc of snapshot.accounts) {
    providerCounts[acc.providerId] = (providerCounts[acc.providerId] ?? 0) + 1;
    if (acc.providerId === 'credential') {
      passwordHashClasses[acc.passwordHashClass] =
        (passwordHashClasses[acc.passwordHashClass] ?? 0) + 1;
    }
    if (acc.hasAnyOauthToken) {
      oauthTokensStrippedCount += 1;
    }
    const paKey = `${acc.providerId}\u0000${acc.accountId}`;
    providerAccountKeysSeen.set(paKey, (providerAccountKeysSeen.get(paKey) ?? 0) + 1);
    const upKey = `${acc.userId}\u0000${acc.providerId}`;
    userProviderKeysSeen.set(upKey, (userProviderKeysSeen.get(upKey) ?? 0) + 1);
  }

  if (oauthTokensStrippedCount > 0) {
    issues.push({
      code: 'OAUTH_TOKENS_STRIPPED',
      severity: 'warning',
      entity: 'account',
      fingerprint: null,
      detail: `${oauthTokensStrippedCount} account(s) hold OAuth token values; tokens are excluded from migration and reports.`,
    });
  }

  const plannedAccounts: PlannedAccount[] = [];
  const supportedAccountsPerUser = new Map<string, number>();

  for (const acc of snapshot.accounts) {
    const fp = redactFingerprint(String(acc.id ?? 'empty'));
    if (typeof acc.id !== 'string' || acc.id.length === 0 || acc.id.trim() !== acc.id) {
      issues.push({
        code: 'MISSING_OR_INVALID_ACCOUNT_ID',
        severity: 'error',
        entity: 'account',
        fingerprint: fp,
        detail: 'Account has empty or whitespace-padded id.',
      });
      continue;
    }
    if (accountIdsSeen.has(acc.id)) {
      issues.push({
        code: 'DUPLICATE_ACCOUNT_PK',
        severity: 'error',
        entity: 'account',
        fingerprint: fp,
        detail: `Duplicate account.id detected (fp=${fp}).`,
      });
      continue;
    }
    accountIdsSeen.add(acc.id);

    if (acc.userId === RESERVED_DEMO_OWNER_ID) {
      issues.push({
        code: 'RESERVED_DEMO_SUBJECT',
        severity: 'error',
        entity: 'account',
        fingerprint: fp,
        detail: "Account userId equals reserved sentinel '__demo__'.",
      });
      continue;
    }
    if (!validUserIdSet.has(acc.userId)) {
      issues.push({
        code: 'ORPHAN_ACCOUNT',
        severity: 'error',
        entity: 'account',
        fingerprint: fp,
        detail: `Account (fp=${fp}) references missing source userId.`,
      });
      continue;
    }
    if (!SUPPORTED_PROVIDERS.has(acc.providerId)) {
      issues.push({
        code: 'UNSUPPORTED_PROVIDER',
        severity: 'error',
        entity: 'account',
        fingerprint: fp,
        detail: `Account (fp=${fp}) uses unsupported providerId "${acc.providerId}".`,
      });
      continue;
    }
    if (
      typeof acc.accountId !== 'string' ||
      acc.accountId.length === 0 ||
      acc.accountId.trim() !== acc.accountId
    ) {
      issues.push({
        code: 'MISSING_PROVIDER_ACCOUNT_ID',
        severity: 'error',
        entity: 'account',
        fingerprint: fp,
        detail: `Account (fp=${fp}) has empty or whitespace-padded provider accountId.`,
      });
      continue;
    }
    const paKey = `${acc.providerId}\u0000${acc.accountId}`;
    if ((providerAccountKeysSeen.get(paKey) ?? 0) > 1) {
      issues.push({
        code: 'DUPLICATE_PROVIDER_ACCOUNT_ID',
        severity: 'error',
        entity: 'account',
        fingerprint: fp,
        detail: `Duplicate (providerId="${acc.providerId}", accountId) detected across accounts.`,
      });
      continue;
    }
    const upKey = `${acc.userId}\u0000${acc.providerId}`;
    if ((userProviderKeysSeen.get(upKey) ?? 0) > 1) {
      issues.push({
        code: 'DUPLICATE_USER_PROVIDER',
        severity: 'error',
        entity: 'account',
        fingerprint: fp,
        detail: `User has multiple "${acc.providerId}" account rows; refusing ambiguous link.`,
      });
      continue;
    }

    if (acc.providerId === 'google') {
      if (acc.hasPassword) {
        issues.push({
          code: 'GOOGLE_ACCOUNT_WITH_PASSWORD',
          severity: 'error',
          entity: 'account',
          fingerprint: fp,
          detail: `Google account (fp=${fp}) unexpectedly carries a non-empty password field.`,
        });
        continue;
      }
    } else if (acc.providerId === 'credential') {
      if (!acc.hasPassword) {
        issues.push({
          code: 'CREDENTIAL_MISSING_PASSWORD',
          severity: 'error',
          entity: 'account',
          fingerprint: fp,
          detail: `Credential account (fp=${fp}) is missing password hash.`,
        });
        continue;
      }
      if (acc.passwordHashClass !== 'better_auth_scrypt') {
        issues.push({
          code: 'CREDENTIAL_UNSUPPORTED_HASH',
          severity: 'error',
          entity: 'account',
          fingerprint: fp,
          detail: `Credential account (fp=${fp}) uses unsupported password hash format "${acc.passwordHashClass}" (expected better_auth_scrypt 32-hex:128-hex).`,
        });
        continue;
      }
    }

    supportedAccountsPerUser.set(acc.userId, (supportedAccountsPerUser.get(acc.userId) ?? 0) + 1);
    if (!invalidUserIds.has(acc.userId)) {
      plannedAccounts.push({
        id: acc.id,
        accountId: acc.accountId,
        providerId: acc.providerId as 'credential' | 'google',
        userId: acc.userId,
        scope: acc.scope,
        password: acc.providerId === 'credential' ? acc.password : null,
        passwordHashClass: acc.passwordHashClass,
        createdAt: acc.createdAt,
        updatedAt: acc.updatedAt,
      });
    }
  }

  // Ensure every planned user has at least one valid supported login method
  const finalPlannedUsers = plannedUsers.filter((u) => {
    const count = supportedAccountsPerUser.get(u.id) ?? 0;
    if (count === 0) {
      issues.push({
        code: 'USER_NO_SUPPORTED_ACCOUNTS',
        severity: 'error',
        entity: 'user',
        fingerprint: redactFingerprint(u.id),
        detail: `User (fp=${redactFingerprint(u.id)}) has zero valid supported accounts.`,
      });
      return false;
    }
    return true;
  });

  if (options.appAudit) {
    issues.push(...options.appAudit.issues);
  }

  const blockingErrors = issues.filter((i) => i.severity === 'error');
  const warnings = issues.filter((i) => i.severity === 'warning');

  return {
    summary: {
      sourceUserCount: snapshot.users.length,
      sourceAccountCount: snapshot.accounts.length,
      plannedUserCount: finalPlannedUsers.length,
      plannedCredentialAccountCount: plannedAccounts.filter((a) => a.providerId === 'credential')
        .length,
      plannedGoogleAccountCount: plannedAccounts.filter((a) => a.providerId === 'google').length,
      unverifiedUserCount,
      bannedUserCount,
      disabledOrDeletedUserCount,
      oauthTokensStrippedCount,
      passwordHashClasses,
      providerCounts,
      roleCounts,
      emailCaseNormalizedCount,
      blockingErrorCount: blockingErrors.length,
      warningCount: warnings.length,
    },
    plannedUsers: finalPlannedUsers,
    plannedAccounts,
    issues,
    blockingErrors,
    warnings,
    targetSupportsBanFields,
    targetSupportsRoleField,
  };
}

export async function inspectTargetConflicts(
  client: PoolClient,
  plan: MigrationPlan,
  schemaName = 'public',
): Promise<TargetDiffResult> {
  const safeSchema = assertIdentifier(schemaName);
  const qSchema = quoteIdent(safeSchema);
  const conflicts: MigrationIssue[] = [];
  const usersToInsert: PlannedUser[] = [];
  let usersUnchanged = 0;

  const userSelectCols = [
    '"id"::text AS "id"',
    '"email"',
    '"emailVerified"',
    plan.targetSupportsBanFields ? '"banned"' : 'NULL::boolean AS "banned"',
  ];

  const existingUsersRes = await client.query<{
    id: string;
    email: string;
    emailVerified: boolean;
    banned: boolean | null;
  }>(`SELECT ${userSelectCols.join(', ')} FROM ${qSchema}."user"`);

  const byId = new Map(existingUsersRes.rows.map((r) => [r.id, r]));
  const byEmail = new Map(existingUsersRes.rows.map((r) => [r.email.toLowerCase(), r]));

  for (const user of plan.plannedUsers) {
    const fp = redactFingerprint(user.id);
    const sameId = byId.get(user.id);
    const sameEmail = byEmail.get(user.email.toLowerCase());

    if (sameEmail && sameEmail.id !== user.id) {
      conflicts.push({
        code: 'TARGET_EMAIL_CONFLICT_NO_MERGE',
        severity: 'error',
        entity: 'target',
        fingerprint: fp,
        detail: `Target already has a different user.id with the same normalized email (fp=${fp}); automatic merging is forbidden.`,
      });
      continue;
    }
    if (sameId) {
      const banMatches =
        !plan.targetSupportsBanFields || Boolean(sameId.banned) === Boolean(user.banned);
      if (
        sameId.email.toLowerCase() === user.email.toLowerCase() &&
        Boolean(sameId.emailVerified) === Boolean(user.emailVerified) &&
        banMatches
      ) {
        usersUnchanged += 1;
      } else {
        conflicts.push({
          code: 'TARGET_USER_CONFLICT',
          severity: 'error',
          entity: 'target',
          fingerprint: fp,
          detail: `Target user (fp=${fp}) exists with conflicting email, verification, or ban status.`,
        });
      }
      continue;
    }
    usersToInsert.push(user);
  }

  const existingAccRes = await client.query<{
    id: string;
    accountId: string;
    providerId: string;
    userId: string;
    password: string | null;
  }>(
    `SELECT "id"::text AS "id", "accountId"::text AS "accountId", "providerId"::text AS "providerId", "userId"::text AS "userId", "password"
     FROM ${qSchema}."account"`,
  );

  const accById = new Map(existingAccRes.rows.map((r) => [r.id, r]));
  const accByProviderAccount = new Map(
    existingAccRes.rows.map((r) => [`${r.providerId}\u0000${r.accountId}`, r]),
  );
  const accByUserProvider = new Map(
    existingAccRes.rows.map((r) => [`${r.userId}\u0000${r.providerId}`, r]),
  );

  const accountsToInsert: PlannedAccount[] = [];
  let accountsUnchanged = 0;

  for (const acc of plan.plannedAccounts) {
    const fp = redactFingerprint(acc.id);
    const sameId = accById.get(acc.id);
    const samePA = accByProviderAccount.get(`${acc.providerId}\u0000${acc.accountId}`);
    const sameUP = accByUserProvider.get(`${acc.userId}\u0000${acc.providerId}`);

    if (sameId) {
      const exactMatch =
        sameId.accountId === acc.accountId &&
        sameId.providerId === acc.providerId &&
        sameId.userId === acc.userId &&
        (sameId.password ?? null) === (acc.password ?? null);
      if (exactMatch) {
        accountsUnchanged += 1;
      } else {
        conflicts.push({
          code: 'TARGET_ACCOUNT_CONFLICT',
          severity: 'error',
          entity: 'target',
          fingerprint: fp,
          detail: `Target account (fp=${fp}) exists with conflicting linkage or credential state.`,
        });
      }
      continue;
    }
    if (samePA) {
      conflicts.push({
        code: 'TARGET_ACCOUNT_CONFLICT',
        severity: 'error',
        entity: 'target',
        fingerprint: fp,
        detail: `Target already has provider="${acc.providerId}" accountId linked to a different record or user.`,
      });
      continue;
    }
    if (sameUP) {
      conflicts.push({
        code: 'TARGET_ACCOUNT_CONFLICT',
        severity: 'error',
        entity: 'target',
        fingerprint: fp,
        detail: `Target user already has a different "${acc.providerId}" account row.`,
      });
      continue;
    }
    accountsToInsert.push(acc);
  }

  return {
    usersToInsert,
    usersUnchanged,
    accountsToInsert,
    accountsUnchanged,
    conflicts,
  };
}

export async function applyMigrationPlanToLocalTarget(
  pool: Pool,
  targetUrl: string,
  plan: MigrationPlan,
  options: {
    confirmDisposableLocal: boolean;
    syntheticRehearsalOnly?: boolean;
    sourceUrl?: string;
    sourceSchema?: string;
    targetSchema?: string;
    env?: Record<string, string | undefined>;
    /** Test-only hook executed after user inserts and before account inserts. */
    afterUsersInsertedHook?: (client: PoolClient) => Promise<void>;
  },
): Promise<ApplyMigrationResult> {
  if (!options.syntheticRehearsalOnly) {
    throw new MigrationSafetyError(
      'NON_SYNTHETIC_WRITE_FORBIDDEN',
      'Refusing to write non-synthetic migration data; set syntheticRehearsalOnly=true for isolated synthetic rehearsals only.',
    );
  }
  const targetSchema = assertSafeTargetSchema(options.targetSchema ?? 'public');
  const expectedTarget = assertDisposableLocalTarget(targetUrl, {
    confirmDisposableLocal: options.confirmDisposableLocal,
    targetSchema,
    sourceUrl: options.sourceUrl,
    sourceSchema: options.sourceSchema,
    env: options.env,
  });

  for (const user of plan.plannedUsers) {
    if (!SYNTHETIC_EMAIL_DOMAIN_RE.test(user.email)) {
      throw new MigrationSafetyError(
        'NON_SYNTHETIC_EMAIL_FORBIDDEN',
        'Refusing to write user whose email does not use RFC 2606 .invalid synthetic domain.',
      );
    }
  }

  if (plan.blockingErrors.length > 0) {
    return {
      committed: false,
      rolledBack: false,
      usersInserted: 0,
      usersUnchanged: 0,
      accountsInserted: 0,
      accountsUnchanged: 0,
      oauthTokensStripped: plan.summary.oauthTokensStrippedCount,
      sessionsCopied: 0,
      conflicts: [],
      errorCode: 'PLAN_HAS_BLOCKING_ERRORS',
      errorDetail: `Refusing to import: ${plan.blockingErrors.length} blocking validation error(s).`,
    };
  }

  const client = await pool.connect();
  const qSchema = quoteIdent(targetSchema);
  try {
    await verifyConnectedDisposableLocalTarget(client, expectedTarget, {
      targetSchema,
      requireTargetSchemaExists: true,
    });
    await client.query('BEGIN');
    await client.query(`SELECT set_config('search_path', $1, true)`, [
      `${qSchema}, pg_catalog`,
    ]);
    const schVerify = await client.query<{ sch: string }>('SELECT current_schema() AS sch');
    if (schVerify.rows[0]?.sch !== targetSchema) {
      throw new MigrationSafetyError(
        'TARGET_SCHEMA_MISMATCH',
        `Effective search_path schema (${String(schVerify.rows[0]?.sch)}) does not match "${targetSchema}".`,
      );
    }
    // Serialize concurrent runs against the same target schema.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      `aura_auth_migration:${targetSchema}`,
    ]);

    const diff = await inspectTargetConflicts(client, plan, targetSchema);
    if (diff.conflicts.length > 0) {
      await client.query('ROLLBACK');
      return {
        committed: false,
        rolledBack: true,
        usersInserted: 0,
        usersUnchanged: diff.usersUnchanged,
        accountsInserted: 0,
        accountsUnchanged: diff.accountsUnchanged,
        oauthTokensStripped: plan.summary.oauthTokensStrippedCount,
        sessionsCopied: 0,
        conflicts: diff.conflicts,
        errorCode: 'TARGET_CONFLICT',
        errorDetail: `Transaction rolled back due to ${diff.conflicts.length} conflict(s) in target.`,
      };
    }

    for (const user of diff.usersToInsert) {
      const cols = ['"id"', '"name"', '"email"', '"emailVerified"', '"image"', '"createdAt"', '"updatedAt"'];
      const vals: unknown[] = [
        user.id,
        user.name,
        user.email,
        user.emailVerified,
        user.image,
        user.createdAt,
        user.updatedAt,
      ];
      if (plan.targetSupportsBanFields) {
        cols.push('"banned"', '"banReason"', '"banExpires"');
        vals.push(user.banned, user.banReason, user.banExpires);
      }
      if (plan.targetSupportsRoleField) {
        cols.push('"role"');
        vals.push(user.role);
      }
      const placeholders = vals.map((_, i) => `$${i + 1}`).join(', ');
      await client.query(
        `INSERT INTO ${qSchema}."user" (${cols.join(', ')}) VALUES (${placeholders})`,
        vals,
      );
    }

    if (options.afterUsersInsertedHook) {
      await options.afterUsersInsertedHook(client);
    }

    for (const acc of diff.accountsToInsert) {
      await client.query(
        `INSERT INTO ${qSchema}."account" (
           "id", "accountId", "providerId", "userId",
           "accessToken", "refreshToken", "idToken",
           "accessTokenExpiresAt", "refreshTokenExpiresAt",
           "scope", "password", "createdAt", "updatedAt"
         ) VALUES (
           $1, $2, $3, $4,
           NULL, NULL, NULL,
           NULL, NULL,
           $5, $6, $7, $8
         )`,
        [
          acc.id,
          acc.accountId,
          acc.providerId,
          acc.userId,
          acc.scope,
          acc.providerId === 'credential' ? acc.password : null,
          acc.createdAt,
          acc.updatedAt,
        ],
      );
    }

    // Verify exact post-insert row invariants before committing.
    const postUserCheck = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${qSchema}."user" WHERE "id" = ANY($1::text[])`,
      [plan.plannedUsers.map((u) => u.id)],
    );
    const postAccCheck = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${qSchema}."account" WHERE "id" = ANY($1::text[])`,
      [plan.plannedAccounts.map((a) => a.id)],
    );
    if (
      Number(postUserCheck.rows[0]?.count ?? 0) !== plan.plannedUsers.length ||
      Number(postAccCheck.rows[0]?.count ?? 0) !== plan.plannedAccounts.length
    ) {
      throw new MigrationSafetyError(
        'POST_INSERT_VERIFICATION_FAILED',
        'Post-insert row count verification failed; rolling back.',
      );
    }

    await client.query('COMMIT');
    return {
      committed: true,
      rolledBack: false,
      usersInserted: diff.usersToInsert.length,
      usersUnchanged: diff.usersUnchanged,
      accountsInserted: diff.accountsToInsert.length,
      accountsUnchanged: diff.accountsUnchanged,
      oauthTokensStripped: plan.summary.oauthTokensStrippedCount,
      sessionsCopied: 0,
      conflicts: [],
      errorCode: null,
      errorDetail: null,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    const code =
      err instanceof MigrationSafetyError
        ? err.code
        : err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
          ? `PG_${err.code}`
          : 'IMPORT_FAILED';
    const detail =
      err instanceof MigrationSafetyError
        ? err.message
        : err instanceof Error
          ? err.name
          : 'UnknownError';
    return {
      committed: false,
      rolledBack: true,
      usersInserted: 0,
      usersUnchanged: 0,
      accountsInserted: 0,
      accountsUnchanged: 0,
      oauthTokensStripped: plan.summary.oauthTokensStrippedCount,
      sessionsCopied: 0,
      conflicts: [],
      errorCode: code,
      errorDetail: detail,
    };
  } finally {
    client.release();
  }
}

/**
 * Defense-in-depth check ensuring reports never leak connection strings,
 * password hashes, secrets, tokens, or caller-supplied sensitive values.
 */
export function assertReportHasNoSecrets(
  report: unknown,
  sensitiveValues: readonly string[] = [],
): void {
  const serialized = JSON.stringify(report);
  const forbiddenPatterns = [
    /postgres(?:ql)?:\/\//i,
    /\$2[aby]\$\d{2}\$/,
    /\$argon2(?:id|i|d)\$/i,
    /[0-9a-f]{32}:[0-9a-f]{128}/i,
    /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
    /GOCSPX-[A-Za-z0-9_-]+/,
    /ya29\.[A-Za-z0-9._-]+/,
  ];
  for (const pat of forbiddenPatterns) {
    if (pat.test(serialized)) {
      throw new MigrationSafetyError(
        'REPORT_SECRET_LEAK_BLOCKED',
        `Refusing to emit report matching sensitive pattern ${pat.source}.`,
      );
    }
  }
  for (const secret of sensitiveValues) {
    if (secret && secret.length >= 4 && serialized.includes(secret)) {
      throw new MigrationSafetyError(
        'REPORT_SECRET_LEAK_BLOCKED',
        'Refusing to emit report containing a sensitive input value.',
      );
    }
  }
}
