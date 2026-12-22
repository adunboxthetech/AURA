/**
 * Repeatable mocked startup & sign-in timing benchmark for AURA authentication flows.
 * Runs completely offline against mocked fetch with configurable delays.
 * Never logs credentials, tokens, headers, identities, workspace names, or bodies.
 *
 * Usage (from frontend/):
 *   node --import tsx scripts/benchmarkAuth.ts --mode before --runs 5
 *   node --import tsx scripts/benchmarkAuth.ts --mode after --runs 5
 */

import { performance } from 'node:perf_hooks';
import { HttpAuraApiClient } from '../src/api/client';
import { AuthCoordinator } from '../src/utils/authCoordinator';

const API = 'https://api.example.test/api';
const NEON = 'https://auth.example.test/auth';
const DEMO_ID = '00000000-0000-4000-8000-000000000001';

function makeJwt(sub: string, jti = 'bench'): string {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ sub, jti, exp: 4102444800 })}.sig`;
}

const VALID_JWT = makeJwt('user-bench');
const SESSION_BODY = { user: { id: 'user-bench', email: 'bench@example.test' }, web_search_available: false };
const WORKSPACES_BODY = {
  items: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Personal Space',
      is_demo: false,
      source_count: 2,
      storage_used_bytes: 2048,
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    },
  ],
};
const DEMO_SESSION_BODY = {
  demo: true,
  workspace: { id: DEMO_ID, name: 'Demo Space' },
  read_only: true,
  persistent_chat: false,
};
const DEMO_WORKSPACE_BODY = {
  id: DEMO_ID,
  name: 'Demo Space',
  is_demo: true,
  source_count: 2,
  storage_used_bytes: 1024,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
};

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

interface ScenarioConfig {
  name: string;
  neonMs: number;
  sessionMs: number;
  listMs: number;
  demoMetaMs: number;
  demoDetailMs: number;
  demoStatus?: number;
  neonStatus?: number;
  neonNullBody?: boolean;
  opaqueLogin?: boolean;
  kind: 'reload' | 'signin' | 'signup' | 'guest';
}

interface RunResult {
  bearerMs: number | null;
  verifiedMs: number | null;
  modalClosedMs: number | null;
  spacesUsableMs: number | null;
  demoReadyMs: number | null;
  requestCount: number;
  tokenCalls: number;
  demoSourcesCalls: number;
  demoAuditsCalls: number;
  failed: boolean;
}

const SCENARIOS: ScenarioConfig[] = [
  {
    name: 'reload_warm_header',
    kind: 'reload',
    neonMs: 40,
    sessionMs: 35,
    listMs: 45,
    demoMetaMs: 50,
    demoDetailMs: 80,
  },
  {
    name: 'reload_demo_delayed_400ms',
    kind: 'reload',
    neonMs: 40,
    sessionMs: 35,
    listMs: 45,
    demoMetaMs: 50,
    demoDetailMs: 400,
  },
  {
    name: 'reload_demo_503',
    kind: 'reload',
    neonMs: 40,
    sessionMs: 35,
    listMs: 45,
    demoMetaMs: 30,
    demoDetailMs: 30,
    demoStatus: 503,
  },
  {
    name: 'signin_header_fast_path',
    kind: 'signin',
    neonMs: 60,
    sessionMs: 35,
    listMs: 80,
    demoMetaMs: 0,
    demoDetailMs: 0,
  },
  {
    name: 'signin_opaque_fallback',
    kind: 'signin',
    neonMs: 40,
    sessionMs: 35,
    listMs: 45,
    demoMetaMs: 0,
    demoDetailMs: 0,
    opaqueLogin: true,
  },
  {
    name: 'signup_header_fast_path',
    kind: 'signup',
    neonMs: 60,
    sessionMs: 35,
    listMs: 80,
    demoMetaMs: 0,
    demoDetailMs: 0,
  },
  {
    name: 'guest_null_session_stalled',
    kind: 'guest',
    neonMs: 250,
    sessionMs: 0,
    listMs: 0,
    demoMetaMs: 30,
    demoDetailMs: 30,
    neonNullBody: true,
  },
];

async function run(cfg: ScenarioConfig, before: boolean): Promise<RunResult> {
  const originalFetch = globalThis.fetch;
  let requestCount = 0;
  let tokenCalls = 0;
  let demoSourcesCalls = 0;
  let demoAuditsCalls = 0;
  const t0 = performance.now();
  let bearerMs: number | null = null;
  let verifiedMs: number | null = null;
  let modalClosedMs: number | null = null;
  let spacesUsableMs: number | null = null;
  let demoReadyMs: number | null = null;
  let failed = false;

  globalThis.fetch = (async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    requestCount += 1;
    if (url === `${NEON}/get-session`) {
      await sleep(cfg.neonMs);
      if (cfg.neonStatus && cfg.neonStatus >= 400) return new Response(null, { status: cfg.neonStatus });
      // The old client always tried /token for a successful response lacking the header.
      if (before && cfg.neonNullBody) return Response.json({});
      if (cfg.neonNullBody) return new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (cfg.opaqueLogin) return Response.json({ session: { id: 's1' } });
      bearerMs ??= performance.now() - t0;
      return Response.json({}, { headers: { 'set-auth-jwt': VALID_JWT } });
    }
    if (url === `${NEON}/token`) {
      tokenCalls += 1;
      await sleep(cfg.neonMs);
      if (cfg.neonNullBody) return new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } });
      bearerMs ??= performance.now() - t0;
      return Response.json({ token: VALID_JWT });
    }
    if (url === `${NEON}/sign-in/email` || url === `${NEON}/sign-up/email`) {
      await sleep(cfg.neonMs);
      if (cfg.opaqueLogin) return Response.json({ token: 'opaque-token' });
      bearerMs ??= performance.now() - t0;
      return Response.json({}, { headers: { 'set-auth-jwt': VALID_JWT } });
    }
    if (url === `${API}/auth/session`) {
      await sleep(cfg.sessionMs);
      return Response.json(SESSION_BODY);
    }
    if (url === `${API}/workspaces`) {
      await sleep(cfg.listMs);
      return Response.json(cfg.kind === 'signup' ? { items: [] } : WORKSPACES_BODY);
    }
    if (url === `${API}/demo/session`) {
      await sleep(cfg.demoMetaMs);
      return Response.json(DEMO_SESSION_BODY);
    }
    if (url === `${API}/workspaces/${DEMO_ID}`) {
      await sleep(cfg.demoDetailMs);
      if (cfg.demoStatus && cfg.demoStatus >= 400) return new Response(null, { status: cfg.demoStatus });
      return Response.json(DEMO_WORKSPACE_BODY);
    }
    if (url.endsWith('/sources')) {
      demoSourcesCalls += 1;
      return Response.json({ items: [] });
    }
    if (url.endsWith('/curriculum-audits')) {
      demoAuditsCalls += 1;
      return Response.json({ items: [] });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  try {
    const client = new HttpAuraApiClient(API, NEON);
    if (!before) {
      const coordinator = new AuthCoordinator(client);
      coordinator.subscribe(() => {
        const { auth, demo, authModalOpen } = coordinator.getSnapshot();
        const elapsed = performance.now() - t0;
        if (demo.status === 'ready') demoReadyMs ??= elapsed;
        if (auth.status === 'verified_list_pending' || auth.status === 'verified_ready') {
          verifiedMs ??= elapsed;
          if (!authModalOpen && (cfg.kind === 'signin' || cfg.kind === 'signup')) modalClosedMs ??= elapsed;
        }
        if (auth.status === 'verified_ready') spacesUsableMs ??= elapsed;
      });
      if (cfg.kind === 'reload' || cfg.kind === 'guest') {
        await Promise.all([coordinator.restoreSession(), coordinator.loadDemo()]);
      } else {
        coordinator.openAuthModal(cfg.kind);
        const finished = new Promise<void>(resolve => {
          const unsubscribe = coordinator.subscribe(() => {
            if (coordinator.getSnapshot().auth.status !== 'verified_list_pending') {
              unsubscribe();
              resolve();
            }
          });
        });
        const result = await coordinator.submitCredentials(cfg.kind, 'bench@example.test', 'password123');
        if (result.ok) await finished;
      }
      failed = cfg.kind === 'guest'
        ? coordinator.getSnapshot().auth.status !== 'guest' || demoReadyMs === null
        : spacesUsableMs === null;
      coordinator.dispose();
    } else if (cfg.kind === 'reload' || cfg.kind === 'guest') {
      const [demoSession, authSession] = await Promise.all([
        client.getDemoSession(),
        client.getAuthSession().catch(() => null),
      ]);
      await client.getWorkspace(demoSession.workspace.id);
      demoReadyMs = performance.now() - t0;
      // Old WorkspacePage auto-selected demo workspace and loaded sources + audits on Home
      void client.listSources(demoSession.workspace.id);
      void client.listCurriculumAudits(demoSession.workspace.id);
      if (authSession?.user) {
        verifiedMs = performance.now() - t0;
        await client.listWorkspaces();
        spacesUsableMs = performance.now() - t0;
      }
    } else {
      await (cfg.kind === 'signin'
        ? client.signInWithEmail('bench@example.test', 'password123')
        : client.signUpWithEmail('bench@example.test', 'password123'));
      verifiedMs = performance.now() - t0;
      await client.listWorkspaces();
      spacesUsableMs = performance.now() - t0;
      // Old AuthModal stayed open through listWorkspaces()
      modalClosedMs = performance.now() - t0;
    }
  } catch {
    failed = true;
  } finally {
    globalThis.fetch = originalFetch;
  }

  return {
    bearerMs,
    verifiedMs,
    modalClosedMs,
    spacesUsableMs,
    demoReadyMs,
    requestCount,
    tokenCalls,
    demoSourcesCalls,
    demoAuditsCalls,
    failed,
  };
}

function fmt(val: number | null): string {
  return val === null ? '—' : `${val.toFixed(1)} ms`;
}

async function main() {
  const args = process.argv.slice(2);
  const modeIdx = args.indexOf('--mode');
  const mode = modeIdx >= 0 ? args[modeIdx + 1] : 'before';
  const runsIdx = args.indexOf('--runs');
  const runs = runsIdx >= 0 ? Math.max(1, Number.parseInt(args[runsIdx + 1], 10) || 5) : 5;

  if (mode !== 'before' && mode !== 'after') throw new Error('Choose --mode before or --mode after');

  for (const cfg of SCENARIOS) {
    const samples: RunResult[] = [];
    for (let i = 0; i < runs; i += 1) {
      samples.push(await run(cfg, mode === 'before'));
    }
    const nums = (fn: (r: RunResult) => number | null) =>
      samples.map(fn).filter((v): v is number => v !== null);
    const med = (fn: (r: RunResult) => number | null) => {
      const arr = nums(fn);
      return arr.length ? Number(median(arr).toFixed(1)) : null;
    };
    const failures = samples.filter((s) => s.failed).length;
    console.log(
      `${mode.toUpperCase()} | ${cfg.name} | bearer=${fmt(med((r) => r.bearerMs))} | verified=${fmt(med((r) => r.verifiedMs))} | modal=${fmt(med((r) => r.modalClosedMs))} | spaces=${fmt(med((r) => r.spacesUsableMs))} | demo=${fmt(med((r) => r.demoReadyMs))} | req=${samples[0].requestCount} token=${samples[0].tokenCalls} fail=${failures}`,
    );
  }
}

void main();
