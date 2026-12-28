/**
 * Idempotent schema migration runner for self-hosted Better Auth.
 *
 * Usage (from frontend/):
 *   AUTH_DATABASE_URL="postgresql://..." BETTER_AUTH_SECRET="..." \
 *   BETTER_AUTH_URL="https://..." GOOGLE_CLIENT_ID="..." GOOGLE_CLIENT_SECRET="..." \
 *   npx tsx scripts/migrateAuth.ts
 *
 * Prints only table/column names — never connection strings, secrets, or keys.
 */

import { getMigrations } from 'better-auth/db/migration';
import { getSelfHostedAuth } from '../api/_auth.js';

async function main(): Promise<void> {
  const result = getSelfHostedAuth();
  if (!result.ok) {
    console.error('Auth migration aborted:', result.code, result.message);
    process.exit(1);
  }

  const { auth, pool } = result;
  try {
    const plan = await getMigrations(auth.options);
    console.log(
      JSON.stringify({
        toBeCreated: plan.toBeCreated.map((t) => t.table),
        toBeAdded: plan.toBeAdded.map((t) => ({
          table: t.table,
          fields: Object.keys(t.fields),
        })),
        unsafeChanges: plan.unsafeChanges.length,
        schemaProblems: plan.schemaProblems.length,
      }),
    );

    if (plan.toBeCreated.length === 0 && plan.toBeAdded.length === 0) {
      console.log('Better Auth schema is already up to date.');
      return;
    }

    await plan.runMigrations();
    console.log('Better Auth schema migration complete.');
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(
    'Auth migration failed:',
    err instanceof Error ? err.name : 'UnknownError',
  );
  process.exit(1);
});
