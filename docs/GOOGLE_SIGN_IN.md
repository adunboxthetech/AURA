# Google sign-in for AURA

> [!IMPORTANT]
> **Production since 27 December 2026.** `https://studywithaura.vercel.app` uses same-origin self-hosted Better Auth (`/api/auth`, Vercel root `frontend/`, region `sin1`) with `VITE_AUTH_MODE=self_hosted`, `VITE_NEON_AUTH_URL=/api/auth`, `VITE_GOOGLE_SIGN_IN=true`, and `VITE_EMAIL_PASSWORD_SIGN_IN=true`, backed by a dedicated Singapore Neon Postgres auth database and unchanged separate Singapore app DB + Azure Southeast Asia `aura-api-sg` (`NEON_AUTH_ISSUER` and `NEON_AUTH_AUDIENCE` = `https://studywithaura.vercel.app`, `NEON_AUTH_URL` ending `/api/auth`, `NEON_AUTH_JWKS_URL` ending `/api/auth/jwks`). Under self-hosted Better Auth:
> - Store `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in Vercel server-only env (never `VITE_*`) with exact redirect URI `https://studywithaura.vercel.app/api/auth/callback/google`.
> - Desktop sign-in opens the chooser in a popup when supported. AURA stays open and checks its own session when the popup returns. Mobile browsers and browsers that block the popup continue in the same tab. **Connect Google** also continues in the same tab.
> - Existing linked Google accounts use `prompt=select_account` (Google account chooser). Unlinked password accounts require explicit linking (`disableImplicitLinking: true`, `requireLocalEmailVerified: true`: verify email via Brevo Free Gmail SMTP `587` STARTTLS `80`/day OTP if unverified, sign in with password, then click **Connect Google**).
> - `user.id` / `owner_id` values are preserved verbatim; old sessions are excluded so fresh sign-in is required.
> - See [SELF_HOSTED_AUTH.md](SELF_HOSTED_AUTH.md), [DEPLOYMENT.md](DEPLOYMENT.md), and [AUTH_MIGRATION.md](AUTH_MIGRATION.md) for operating details, post-cutover tool disablement, and rollback.

## Self-hosted sign-in checks

### Time the wait before the chooser

Start on a signed-out page. Try opening the dialog after eight seconds and clicking **Continue with Google** around ten seconds after navigation. Repeat with a longer idle period and a fresh tab. Opening the dialog alone must never start OAuth. On desktop, point at the Google button or focus it by keyboard before clicking. Confirm one `POST /api/auth/sign-in/social` prepares the URL and the click consumes it without a duplicate request. Repeat with an immediate click and a cancelled dialog. Check that preparation alone never opens Google or changes the session.

Measure the interval between the initiating tab’s `aura:auth:google_click` and `aura:auth:google_navigate` marks separately from Google's first paint. A `provider_ready` mark before `google_click` indicates a prepared URL. Use the initiating tab's Resource Timing entry for the POST. Record durations only. Keep OAuth URLs, request bodies, cookies and account details out of logs.

- `requestStart - startTime` measures the wait before the browser sends the request, including any socket setup.
- `responseStart - requestStart` includes network transit and server work up to the first byte.
- Time the Google chooser separately from the return to AURA. A placeholder popup can remain visible throughout the first two intervals.

On 29 December 2026, a production Ardia trace showed 10,106 ms before the POST went out and 140 ms to the first byte after that. The delay preceded connection setup. The delay was intermittent. A fast run alone cannot verify a fix. Check the timing of the static connection warm-up and confirm that it stops after sign-in or dismissal.

### Check the return to AURA

Use an existing linked test account. Confirm **Sign out** removes personal spaces, then open **Sign in → Continue with Google**. Verify the chooser offers account selection. Close it once without selecting an account and check that the sign-in dialog allows another attempt.

Repeat the successful flow after leaving the chooser open for 30 seconds, 60 seconds and five minutes. Measure from selection to usable spaces. Check that the popup closes, the original page stays in place, the correct account and spaces appear once, and the temporary connection checks stop. Repeat with popups blocked and confirm a full-page sign-in still works. Record only durations and outcomes. Keep OAuth URLs and credentials out of test reports.

> The sections below preserve the **historical Neon Managed Auth** rollout plan, limitations (ignored `prompt=select_account` / `idToken`), and 24 December 2026 Ohio Console inspection.

Implementation plan and rollout checklist · 23 December 2026

## Scope and decisions

Use one **Continue with Google** action in both modes of the existing account dialog. Keep email/password, the public demo, and the [current parallel account startup](AUTHENTICATION_PLAN.md). Use the existing free Neon project. Do not enable billing, trials, additional Google APIs, or new infrastructure. No backend migration or new FastAPI endpoint is needed.

## Implementation order

1. **Configuration and isolation.** Add a public build flag `VITE_GOOGLE_SIGN_IN=false` to the [contract](../CONTRACTS.md) and root and frontend examples. Require explicit opt-in, live mode and a configured auth endpoint. Offline and disabled builds must never initiate OAuth. Keep the client secret in the Neon provider settings only.
2. **Start only on click.** Follow [Neon's OAuth flow](https://neon.com/docs/auth/guides/setup-oauth). Load the official browser auth client on demand. Use `signIn.social` for Google with fixed success and error destinations on the current app origin at the root path. Let the provider handle state, authorization codes and account linking. Prevent duplicate submits and competing credential requests. Use a [Google-compliant button](https://developers.google.com/identity/branding-guidelines) above the email fields with keyboard access, clear progress and safe failure messages.
3. **Return to AURA.** Handle the provider callback once, including the managed client's session verifier when present. Remove callback data from browser history. Never log or persist tokens, raw errors, verifier values or user identities. Obtain a Neon JWT and reuse the existing verification and parallel space requests. Never pass a Google token to FastAPI or infer identity from client input. Do not gate demo loading or ordinary email sessions on the Google client.
4. **Preserve intent.** Carry only the minimum short-lived tab-local draft context needed across navigation. Validate and consume it once. A cancelled, stale, failed or unsolicited callback must not create a workspace or redirect to untrusted destinations. Handle blocked storage, Back, repeat visits and retry safely. Keep provider failure separate from an empty account. Never merge owners by email.
5. **Verify.** Mock both the redirect and the callback. Cover success, cancellation, stale context, blocked cookies, disabled mode, offline isolation, duplicate clicks, an existing account, and personal spaces loading independently of the demo. Run frontend tests, type checking and production builds, and backend `pytest`. Review the generated changes, auth boundaries and load behavior. Report local evidence separately from the live checks below.

## Account owner setup

1. In the Neon Console select the branch used by AURA, open Settings → Better Auth (Neon Auth), and copy its **Auth URL** including the database and auth path. Trust the exact frontend origin `https://studywithaura.vercel.app`. Use a separate branch and localhost origin for development where possible. Never trust arbitrary previews.
2. In [Google Auth Platform](https://console.cloud.google.com/auth/overview) select a project without billing. Set the app name to AURA and configure support and developer contact emails. Use External for personal Google accounts. While testing, add only your test accounts. Request only basic identity (openid, email, profile). Stop if asked to add payment details.
3. Under Clients create a **Web application** OAuth client. The authorized redirect URI is the full Neon Auth URL without a trailing slash, followed by `/callback/google`. Copy the exact URI shown by Neon if available. Google returns to Neon, then Neon returns to AURA. If Google asks for JavaScript origins, add the exact frontend origin and, if required, the Neon Auth origin (scheme and host only).
4. In Neon Console, open the branch’s Auth settings → OAuth providers → Google → Configure. Replace shared credentials with that client ID and secret. Keep the secret out of chat, git, Vercel, and every `VITE_*` variable. [Neon's production checklist](https://neon.com/docs/auth/production-checklist) limits shared credentials to development.
5. After provider setup, set `VITE_GOOGLE_SIGN_IN=true` for the intended live frontend environment and rebuild. Keep `VITE_OFFLINE_DEMO_MODE=false` and the existing API and Neon Auth URLs. Check exact trusted origins. For a public launch, complete Google's applicable publishing and verification requirements first. To roll back, disable the flag and rebuild. Email login remains available.

## Local verification

The OAuth SDK loads on click or a recognized verifier return. The production build produced a separate 46.64 kB gzipped SDK chunk. A mocked Chrome run observed no SDK fetch when opening the email dialog and no API or auth requests in offline mode. On the happy path the callback made one session exchange followed by parallel account and spaces requests. A cookie-only fallback can require an additional token exchange.

Chrome checks covered both dialog modes, cancellation, blocked cookies, a draft created once across reload, a discarded draft on ordinary session restore, dismissal before the provider responded, disabled mode and offline mode. All used synthetic responses. These checks do not measure live provider latency or establish linking behavior.

The sign-in marker and optional space name expire after ten minutes in tab storage. If storage is blocked, use email sign-in. After cancellation or a return without a verifier, recreate the draft manually. AURA never creates a space from an abandoned draft on reload.

## Account linking rejection and explicit connection (`#26`)

[Better Auth returns `account_not_linked`](https://www.better-auth.com/docs/reference/errors/account_not_linked) when it cannot safely associate a social sign-in with an existing account. In the installed `@neon/auth@0.9.0` / `better-auth@1.7.x` runtime (`node_modules/better-auth/dist/oauth2/link-account.mjs`), implicit `signIn.social` rejects with `account_not_linked` when:

- the existing password user has `emailVerified = false` while `requireLocalEmailVerified` is enabled (its default in Better Auth 1.7.x is `true`),
- `accountLinking.disableImplicitLinking` is `true` or `accountLinking.enabled` is `false`, or
- the social provider is untrusted and does not report a verified email.

AURA never merges owners by email, never bypasses email verification, and never modifies `neon_auth` tables directly.

### Verified managed explicit linking path (`linkSocial` + `listAccounts`)

The installed `@neon/auth@0.9.0` package wraps `better-auth/client` directly through `BetterAuthVanillaAdapter`, exposing `listAccounts()` (`GET /list-accounts`), `accountInfo()` (`GET /account-info`), and `linkSocial()` (`POST /link-social`). Neon's Managed Better Auth docs reference these capabilities in the [Better Auth 1.7 client guide](https://neon.com/docs/auth/guides/user-management) and provider linking notes ([Microsoft OAuth guide](https://neon.com/docs/auth/guides/microsoft)). In `better-auth@1.7.x`:

- `POST /link-social` is guarded by `sensitiveSessionMiddleware` (authoritative server session check, bypassing cookie cache) and binds the OAuth state to the active `session.user.id`, `session.user.email`, and encrypted session token. Live testing on `br-lingering-wildflower-bdjiqvts` confirmed it returns `403 EMAIL_NOT_VERIFIED` while the signed-in account is unverified.
- In production, `HttpAuraApiClient` calls Neon Auth's managed HTTP endpoints directly via `fetchWithTimeout` (`credentials: 'include'`, `cache: 'no-store'`) matching the password sign-in and session-restore path: `POST /email-otp/send-verification-otp`, `POST /email-otp/verify-email`, `GET /list-accounts`, `POST /link-social`, `POST /sign-in/social`, and callback `GET /get-session` (forwarding `neon_auth_session_verifier` when present). This avoids loading the 155 kB `@neon/auth` dynamic chunk on the live request path (which previously stalled/failed on preview deployments and misreported chunk errors as account-service reachability errors) and preserves exact HTTP status, provider error code, and `Retry-After` headers. Custom injected drivers remain supported for unit tests, and chunk-load failures report `AUTH_CLIENT_LOAD_FAILED` distinctly.
- At callback time, `linkOAuthAccount()` verifies the initiating session is still live, verifies the provider is trusted or returned `emailVerified: true`, verifies `accountLinking.enabled !== false`, verifies the Google email matches the signed-in account email (`email_does_not_match` otherwise), and rejects if that Google identity is already linked to another user (`account_already_linked_to_different_user`).
- Because ownership of the local password account was already proven by signing in, explicit linking does not fail solely because `disableImplicitLinking` or `requireLocalEmailVerified` blocked implicit sign-in.

### Frontend flow and security invariants

1. **Account switching before redirect.** [Neon Managed Better Auth ignores `prompt=select_account`](https://neon.com/docs/auth/guides/setup-oauth), so Google may silently reuse an active browser session. AURA keeps the one-click **Continue with Google** button intact and places a compact, keyboard-accessible **Use another Google account** disclosure directly below it in both sign-in and create-account modes with accurate guidance to open AURA in a private window or another browser profile. AURA never mutates signed OAuth URLs, uses undocumented Google URL wrappers, or implies it can force an account picker.
   - On 24 December 2026, a live check of the managed OAuth redirect showed that Google received neither `prompt` nor `login_hint`. See [Neon issue #272](https://github.com/neondatabase/neon-js/issues/272).
   - We also evaluated Google Identity Services. The managed API schema includes `idToken`, but synthetic invalid tokens produced the usual redirect initiation URL instead of a token validation error. This matches [Neon issue #292](https://github.com/neondatabase/neon-js/issues/292). We did not exchange a real Google credential or test the popup end to end.
   - AURA needs a Neon session bound to the existing owner. Keep the current redirect flow until the managed service supports account selection or a verified token exchange. Before adopting either, test two distinct accounts and confirm each sees only its own spaces.
2. **Recovery banner on `account_not_linked`.** AURA recognizes the exact error code case-insensitively on a recent same-tab OAuth return, strips callback parameters, drops any pending draft, and offers **Sign in with email** (plus private-window/profile guidance). Unsolicited or expired returns show only a generic error.
3. **One-time guided setup after password sign-in.** Signing in with email/password from recovery restores the original owner ID and existing spaces and checks `listAccounts()` and `/get-session` (`cache: 'no-store'`) once for that recovery flow only:
   - If Google is **already connected**, AURA shows a green confirmation with zero **Connect Google** button and zero OTP step.
   - If the email is **already verified** and Google is unlinked, AURA goes straight to the active **Connect Google** button (zero OTP).
   - If the email is **unverified** and Google is unlinked, AURA renders one unified **Set up Google sign-in** card right in place (also reflected inside the account menu when opened): **Step 1 of 2 — Verify your email once** (reusing the user-initiated OTP flow with 60-second cooldown and `Retry-After` handling, zero auto-send) → **Step 2 of 2 — Connect Google** (listed cleanly as upcoming, never a confusing disabled button before verification). After verification succeeds, stale link errors clear and the card advances directly to **Connect Google**.
   - Normal startup, guest demo, offline mode, and ordinary email/password sign-in never load `@neon/auth`, call `listAccounts()`, or call `/get-session` for verification status.
4. **Initiation protections.** `startGoogleAccountLink()` keeps the active session intact, checks a non-`__demo__` JWT, stores only a SHA-256 hash of the initiating subject in tab-local `sessionStorage` (`action: 'link'`, no raw user ID, email, token, or draft), uses fixed root callbacks, and validates the redirect URL against `https://accounts.google.com` or the exact configured Neon Auth origin's `/sign-in/social/init` or `/link-social/init` path. Cancelled/timed-out requests never navigate on late responses.
5. **Callback verification.** On return from linking, AURA strips callback parameters, discards drafts, checks the SHA-256 hash of the active session subject against the initiating subject (clearing the session with `ACCOUNT_CHANGED` on mismatch), and calls `listAccounts()` to confirm `google` is actually attached before showing **Google is now connected**. If linking returns `email_does_not_match`, `account_already_linked_to_different_user`, `unable_to_link_account`, cancellation, or an unconfirmed return, AURA keeps the user signed in to their original password account and shows safe copy with no raw codes, emails, or tokens.
6. **Unsupported server fallback.** If `linkSocial` or `listAccounts` returns `404`/`405`/`501`, `PROVIDER_NOT_FOUND`, or `ENDPOINT_NOT_FOUND`, AURA honestly reports that connecting Google is unsupported on this account service and keeps email/password sign-in available.

> [!NOTE]
> Live Neon Console inspection of `my-first-project` (`production`, `br-lingering-wildflower-bdjiqvts`, `us-east-2`) on 24 December 2026 confirmed:
> - **Verify at Sign-up** is **`false`** (left OFF intentionally to prevent locking out existing production users — see safe rollout sequence below).
> - **Email provider** is **Shared** (`auth@mail.myneon.app`), which supports **numeric OTP verification codes only** (5-minute expiry, rate-limited, intended for development/testing); verification links require a custom SMTP provider.
> - **Existing accounts:** 6 total users, **0 verified / 6 unverified** (`emailVerified = false`).
> - **Trusted origins:** `https://studywithaura.vercel.app` and `https://aura-coursework-git-feat-g-91fd7d-anindya-das-projects-28414e77.vercel.app` (Allow Localhost: `true`).
> - **Live unauthenticated/malformed endpoint probes** confirmed all routes exist on the managed branch: `POST /email-otp/send-verification-otp` (`400 INVALID_EMAIL`), `POST /email-otp/verify-email` (`400 INVALID_EMAIL`), `POST /send-verification-email` (`400 VALIDATION_ERROR`), `GET /verify-email` (`400 VALIDATION_ERROR`), `GET /list-accounts` (`401 UNAUTHORIZED`), and `POST /link-social` (`401 UNAUTHORIZED`).

## Email verification for existing and new users

AURA calls Neon Auth's managed `emailOTP` endpoints (`POST /email-otp/send-verification-otp` with `type: 'email-verification'` and `POST /email-otp/verify-email`) directly via `fetchWithTimeout` in **any** live deployment (`VITE_OFFLINE_DEMO_MODE=false`), even when `VITE_GOOGLE_SIGN_IN=false`.

- **No auto-send, no enumeration:** Signing in with an unverified account (`403 EMAIL_NOT_VERIFIED`) or signing up when verification is required (`200 { token: null, user: { emailVerified: false } }`) opens the code verification step without automatically sending email. Sending or resending is always user-initiated with a 60-second cooldown (honoring `Retry-After` on `429`) and neutral copy that does not disclose whether an email exists.
- **Signed-in Account menu:** Opening the Account menu reads `/get-session` directly with `cache: 'no-store'` (bypassing `@neon/auth`'s in-memory `getSession()` cache so changes take effect immediately) and checks subject binding against the active bearer JWT. Unverified users can send/resend an OTP and verify inline without leaving their spaces, including before clicking **Connect Google**.
- **Verification link error callbacks:** If a custom-SMTP verification link ever returns `?error=TOKEN_EXPIRED`, `?error=INVALID_TOKEN`, or `?error=EMAIL_NOT_VERIFIED` (or a stray `?token=...`), AURA strips those query parameters from browser history even when `VITE_GOOGLE_SIGN_IN=false` and shows safe recovery guidance without leaking tokens.
- **Offline and lazy isolation:** `OFFLINE_DEMO_MODE` disables all email verification and Google linking calls with zero network requests. Ordinary page startup loads zero `@neon/auth` SDK code.

### Why `Verify at Sign-up` was NOT turned ON live yet (and safe rollout sequence)

Because `my-first-project` (`production`, `us-east-2`) is **shared** by both production (`https://studywithaura.vercel.app`) and the preview branch, turning **Verify at Sign-up** ON today would immediately return `403 EMAIL_NOT_VERIFIED` to all 6 existing unverified production users. The current production frontend (`5150d1c`) only renders a static message with no OTP input or resend flow, so existing users would be locked out. Additionally, Neon's **Shared** email server (`auth@mail.myneon.app`) is rate-limited for development/testing and does not support verification links.

Safe rollout sequence (zero lockout):
1. **Ship the verification + Connect Google UI to production first** (`https://studywithaura.vercel.app`) while **Verify at Sign-up** remains `false` (keep `VITE_GOOGLE_SIGN_IN=false` on production until OAuth acceptance passes if desired; email verification works independently).
2. **Test live OTP delivery and completion** on a disposable test account (or configure a zero-card/custom SMTP provider first if production reliability beyond Neon's rate-limited Shared sender is required).
3. **Give existing unverified users a window to verify** from the Account menu (all 6 existing accounts are currently `emailVerified = false`).
4. **Only after production serves the OTP/resend UI and delivery is verified**, enable **Verify at Sign-up** in Neon Console (`Settings → Better Auth`) on `my-first-project` (`production`) and reload to confirm it persisted. Never manually mark real users verified or disable security checks to work around missing UI.

## Live acceptance

Keep production `VITE_GOOGLE_SIGN_IN=false` until these checks pass with disposable test accounts on a trusted origin.

1. **New Google signup:** register a fresh disposable Google account, confirm a new owner ID and isolated empty My Spaces view.
2. **Repeat Google sign-in:** sign out and sign back in with the same disposable Google account; confirm the same owner ID and spaces persist.
3. **Cancellation:** cancel Google consent; confirm URL params are stripped, pending draft is discarded, generic cancelled copy appears, and guest demo stays usable.
4. **Existing password account (`account_not_linked` → explicit link → Google sign-in):** start Google sign-in using a Google address matching an existing email/password account with an existing space and an optional pending draft. Confirm:
   - contextual recovery banner appears with **Sign in with email** and private-window/profile instructions (no raw error code, email, or token),
   - URL query parameters and pending draft marker are removed,
   - hard refresh shows a clean guest state with no error loop,
   - after **Sign in with email** with the existing password, the original owner ID and spaces load, the abandoned draft is never created, and the **Connect Google** prompt appears (also available in the account menu),
   - clicking **Connect Google** redirects through managed OAuth and returns to the same original owner ID with **Google is now connected** confirmed via `listAccounts()`,
   - signing out and clicking **Continue with Google** signs straight into the **exact same original owner ID and spaces**.
5. **Link mismatch and cancellation:** while signed in, attempt **Connect Google** and either cancel consent or choose a different-email Google account (or one already linked to another user); confirm safe error copy, stripped URL params, no draft replay, and unchanged signed-in password session.
6. **Existing unverified password account:** confirm no silent email-based linking, no manual verification bypass, and unchanged ownership; verify email via Neon's email verification flow if the managed branch requires `emailVerified` for linking or login.
7. **Account isolation:** sign in with an unrelated disposable account and confirm none of the first user's spaces are visible.
8. **Storage/cookies and guest demo:** verify blocked storage prevents redirect with email fallback, blocked cookies discard drafts cleanly, and guest demo access works throughout.
