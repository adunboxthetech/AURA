# Faster account access and clearer sign-up

**Implementation handoff · 22 December 2026 · baseline `966439f` · [implementation results and remaining checks](PERFORMANCE.md)**

Prioritize the time from opening AURA to seeing usable personal spaces, then the time from submitting credentials to the same result. A returning user should never briefly see a guest prompt or an incorrect zero count. A new user should see **Create account** before entering a password.

Keep [the authentication and API contracts](../CONTRACTS.md) intact. This is a focused change to existing accounts and home UI. No new endpoint, provider, database, environment setting, persistent session cache or paid infrastructure is needed.

## What the investigation established

- On reload, [WorkspacePage](../frontend/src/pages/WorkspacePage.tsx) starts demo metadata and session restoration together, waits for both, then waits for the full demo workspace before publishing the user and requesting personal spaces. Selecting the demo automatically also starts source and audit reads on Home.
- In an isolated Node check of that effect with the real [HTTP client](../frontend/src/api/client.ts) and mocked fetch, holding the demo detail response held back both the verified user and the list request. Returning 503 for demo detail skipped both entirely. A 503 from the provider session check looked like a guest. A simulated 200 with a JSON null body triggered an additional token request. These are control-flow observations. Production latency and actual provider response shapes are unmeasured.
- On submission, the client validates a session before the page starts the list. [AuthModal](../frontend/src/components/AuthModal.tsx) stays open through the list and any pending creation. Either failure can look like a failed login. The modal always opens on sign-in and puts registration below the submit button beside token terminology.
- [Session](../backend/app/api/routes/auth.py) returns verified identity and the web search flag without a workspace query. [Workspace listing](../backend/app/api/routes/workspaces.py) independently authenticates and uses [one owner-filtered query](../backend/app/repositories/postgres.py). They can overlap once a bearer is available. [Signing keys are already cached](../backend/app/core/auth.py). [Deployment notes](DEPLOYMENT.md) identify cold starts as a possible additional delay.

## Delivery order and ownership

Implement one step at a time. Each owner adds tests for their change and passes the results to the next. The page owner handles all integration edits to `WorkspacePage.tsx`. Keep the baseline harness through the last step.

### 1. P0 · Performance owner — capture a baseline first

1. Add a repeatable, mocked startup scenario and local [User Timing](https://developer.mozilla.org/en-US/docs/Web/API/Performance_API/User_timing) marks. Record navigation start or form submit, auth request start, bearer available, both protected requests' start/end, verified account shown, modal closed, first usable personal card or confirmed empty state. Use a browser paint check after React commits. Track demo availability separately. Never log credentials, tokens, headers, identities, workspace names or response bodies.
2. Compare the same production build settings, device, network profile, region, account size and browser cache conditions before and after. Separate returning reload, interactive sign-in, first signup and guest. Distinguish warm runs from sleeping services. Record request counts including OPTIONS, retries, failures and sample size. Report medians for repeated runs and individual cold timings when samples are sparse. Use only approved synthetic accounts for staging, within throttles.
3. The local Vite build produced a 2,142.86 kB entry script (802.46 kB gzip). Measure time **before** the first auth request as well as network time. Bundle size alone cannot establish the cause.

**Handoff** — save the baseline timeline and mocked scenarios with the test commands. Use the same checks in step 5.

### 2. P0 · Client owner — start both protected reads as soon as a token exists

Work in [client.ts](../frontend/src/api/client.ts), [mockAdapter.ts](../frontend/src/api/mockAdapter.ts) and [client.test.ts](../frontend/src/api/client.test.ts).

1. Factor token acquisition out of `getAuthSession` and `authenticateEmail`. Expose one typed client operation for restore, sign-in and signup. Suggested result is a union of guest, verification required, recoverable failure, or verified session with an already-running `Promise<SpacesResult>`. Keep the bearer private. Settle list failures into a typed result immediately so an early rejection cannot go unhandled. Adapt the offline client in the same change. Keep existing session-only methods working for step 2 without prefetching a list for their callers. Switch the page to the new operation in step 3, then remove unused wrappers and migrate their tests.
2. Retain the existing valid JWT fast path after email submission. For cookie restore or an opaque token, use the credentialed, uncached [Neon session exchange](https://neon.com/docs/data-api/get-started). Prefer the exposed `set-auth-jwt` header. Keep the [token fallback](https://better-auth.com/docs/plugins/jwt) for an ambiguous success without a usable header. Skip it for an explicit no-session response only after confirming its shape on the configured origin. Check header visibility and blocked-cookie behavior in a real browser. Never forward an opaque session token to FastAPI.
3. With one bearer and account generation, dispatch `GET /api/auth/session` and `GET /api/workspaces` together. Return the verified session immediately when ready. Hold early list data privately until verification succeeds for that attempt. Discard it on failure or supersession. Do not run a second list request in the page. Without a bearer, send neither protected request. If the list returns a terminal auth failure, invalidate that attempt even if session validation succeeds later.
4. Preserve shared refresh, same-subject checks and at most one replay per protected request. For concurrent 401s, test both simultaneous and staggered arrivals. A changed subject or reserved subject must invalidate the attempt. Distinguish confirmed absence/expiry from network errors, timeout, malformed responses, misconfiguration, 429 and 5xx, including failures during refresh. Preserve retryable state, honor `Retry-After` and offer a bounded retry of the failed read. Never automatically resubmit passwords or signup.
5. Keep credentials between browser and provider, JWTs in memory and FastAPI validation unchanged. Avoid adding JSON content type to bodyless public GETs. Verify actual [CORS preflights](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS) separately because protected calls still use Authorization.

**Exit** — hold either protected response and assert the other request already started. Verify zero extra calls on the header path, the opaque fallback, transient failures and no cross-account replay. Existing upload, file, stream and sign-out tests still pass.

### 3. P0 · Page owner — make demo, identity and spaces independent

Extract a small tested coordinator from [WorkspacePage](../frontend/src/pages/WorkspacePage.tsx). Pass explicit state to [TopBar](../frontend/src/components/TopBar.tsx) and [SpacesHome](../frontend/src/components/SpacesHome.tsx).

| State | Required behavior |
| --- | --- |
| Checking | Render Home immediately. Reserve the account slot, show loading cards and announce “Checking your account…” once. Hide guest prompts and the numeric My Spaces count. Allow drafting a name and opening the demo. Hold any submitted intent until resolved. |
| Guest confirmed | Show both account actions. Keep the read-only demo available. |
| Verified, list pending | Show the user immediately and close the credential dialog. Keep personal cards loading. Use the session's web flag, defaulting to false. |
| List ready | Show cards and real count, or a clear first-space action for a confirmed empty list. Derive quota from these items. |
| Auth temporarily unavailable | Offer “Retry account check” and demo access. Never imply wrong credentials. After a successful credential POST retry only session recovery. |
| List or demo failed | Show a scoped retry in the affected section. Keep the other section usable. A list failure after verification keeps the account signed in unless auth has definitively expired. |

- Run demo metadata and detail independently of account work. Use the returned demo ID and public reads without a stale bearer. Scope the public request option to known demo reads. Keep bearer handling for every private request. Never assign the active workspace on a late demo response. Start live demo sources and audits on explicit open. Preserve offline fixture behavior and existing in-progress private uploads when returning Home.
- Use a monotonically increasing attempt ID and cancellation for superseded reads. Guard both client token writes and UI updates. Invalidate stale work on sign-in, sign-out, account change and unmount. Failed sign-out keeps the current account and a retry. Successful sign-out or confirmed account change clears private state, pending actions, streams, previews, PDF caches and upload state using existing cleanup. Avoid stale list writes after a create or delete.
- Replace the bare pending name with an in-memory intent distinguishing template from new space. After verification and list success, consume it once, reuse an existing matching template or create the requested space and open upload onboarding. Preserve through mode switches and recoverable failures. Separate successful modal closure from cancellation because the current close handler clears the draft. Cancel on dismissal or account change. A failed create gets its own recovery. Reconcile an uncertain POST outcome before retrying. Keep intentional sign-in from the demo distinct from background restore so late results cannot hijack navigation.
- Start restoration once as early as practical with the same client instance. If traces show substantial pre-request delay, isolate the live client factory from the heavy mock module, overlap restore with app loading and defer studio-only imports. Keep the existing offline selection rule. Restrict generated sample PDF work to offline mode. Verify emitted chunks and first studio open before keeping a split.

**Exit** — a stalled or failed demo cannot delay personal cards. A stalled account check cannot prevent opening a ready demo. A stalled list cannot keep the login dialog open. No sign-in flash, false zero, duplicate creation or stale private data.

### 4. P1 · UI owner — put both choices before the fields

[GitHub](https://github.com/) exposes both choices in navigation. [Vercel login](https://vercel.com/login) and [signup](https://vercel.com/signup) also offer the alternate path at the top. For AURA use two explicit actions and one shared dialog, preserving the existing visual style.

| Entry | Initial choice |
| --- | --- |
| Header and guest My Spaces | Show **Sign in** and a prominent **Create account** side by side. Each opens its matching mode. On narrow screens give them a dedicated row if needed. |
| New space or discipline template | Use **Continue** with “Sign in or create an account to save this space.” Open **Create account** with the draft intact. |
| Explicit sign-in action in the demo | Open **Sign in**. For an already verified user, direct them to personal spaces instead of another login. |

- In [AuthModal](../frontend/src/components/AuthModal.tsx), use “Welcome to AURA” and two equal-width mode buttons with a clear selected state above email and password. Use a labeled group with native buttons and `aria-pressed`. Match submit labels to the mode. Remove the footer switch and technical copy. Keep email when switching, clear password and stale errors, prevent double submit, and invalidate a dismissed attempt so it cannot trigger navigation or creation. Recheck the session if a dismissed provider request may have set a cookie.
- Follow [form guidance](https://web.dev/articles/sign-in-form-best-practices) and [modal keyboard behavior](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/). Use labeled fields, username and current/new-password autofill, password visibility toggle, visible signup requirements, focus containment and restoration, Escape, announced errors and a usable mobile keyboard layout. Preload on intent and replace the empty lazy fallback with immediate feedback.
- Map errors to safe AURA copy. For invalid credentials use “Check your email and password, or create an account if you’re new.” Make **Create account** actionable. Follow [OWASP guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html) on generic responses. Never probe whether an email exists, infer signup from failure or silently create an account. Distinguish invalid origin, throttling and connectivity. Show verification instructions only on a confirmed verification outcome. Check [the configured verification method](https://neon.com/docs/auth/production-checklist) before promising a link or code.
- Audit visible text and accessible labels in the modal, header, gallery, SourcesPanel, CurriculumAuditPanel, ChatPanel, offline adapter and session/sign-out errors. Remove provider names, token jargon, raw errors and environment keys from account UI. Keep technical configuration in developer docs, privacy disclosures intact, and the explicit `OFFLINE_DEMO_MODE` sample-only warning.

### 5. Release owner — prove the change

- Run deferred-response tests for both arrival orders, demo failure, slow list, denied credentials, blocked cookies, verification, expiry, refresh races, logout during restore, account switch, cancellation, list retry and template reuse. Offline mode must issue zero external requests. Exercise desktop and 360 px mobile layouts in both themes with keyboard and password manager. Ask a first-time tester to create a space without guidance and record whether they find registration before attempting sign-in.
- **Performance gate** — on a valid header restore, expect one provider read then two overlapping protected reads. Inject a five-second demo delay and require personal cards to render before releasing it. Reverse the delay for guest demo access. Delay the list and require verified identity and dialog dismissal before releasing it. Require faster matched warm medians for both reload-to-spaces and submit-to-spaces, with no higher failure rate. Report cold starts separately. If either misses, isolate provider, preflight, app startup, signing-key fetch and database time before proposing backend work.
- From `frontend/` run `node --import tsx --test src/api/client.test.ts` plus the new coordinator and UI checks, `npm run lint` and `npm run build`. From `backend/` run `pytest`. Record exact commands, counts, limitations and before/after timings in [PERFORMANCE.md](PERFORMANCE.md). Recheck local links and environment parity. Do not claim speedups from mocked timing alone.
- If private data crosses sessions, disable the changed flow by reverting the affected frontend release immediately. For performance regressions, revert the offending optimization independently and retain verified UI improvements where possible.
