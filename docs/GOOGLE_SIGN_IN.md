# Google sign-in for AURA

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

## Account linking rejection and recovery (`#26`)

[Better Auth returns `account_not_linked`](https://www.better-auth.com/docs/reference/errors/account_not_linked) when it cannot safely associate a social login with an existing account. The exact policy that triggered the live rejection is unknown. AURA never merges owners by email or changes verification status. Although the underlying SDK includes `linkSocial()`, we could not confirm support for explicit linking in [Neon's managed service](https://neon.com/docs/auth/guides/user-management), so AURA offers password sign-in without linking accounts.

AURA recognizes the exact error code case-insensitively in callback URLs and SDK errors. Rate limiting and server errors retain their existing handling. Only a recent same-tab Google attempt qualifies for the recovery banner. Callback parameters and pending drafts are cleared. An existing authenticated session keeps its spaces.

**Sign in with email** opens the dialog with the email field focused and Google hidden for this attempt. Closing and reopening ordinary sign-in restores the Google button. [Neon ignores `prompt=select_account`](https://neon.com/docs/auth/guides/setup-oauth), so the UI suggests a private window or another browser profile for a different Google account. Never modify a signed redirect URL.

## Live acceptance

Keep production `VITE_GOOGLE_SIGN_IN=false` until these checks pass with disposable test accounts on a trusted origin.

1. **New Google signup:** register a fresh disposable Google account, confirm a new owner ID and isolated empty My Spaces view.
2. **Repeat Google sign-in:** sign out and sign back in with the same disposable Google account; confirm the same owner ID and spaces persist.
3. **Cancellation:** cancel Google consent; confirm URL params are stripped, pending draft is discarded, generic cancelled copy appears, and guest demo stays usable.
4. **Existing verified password account (`account_not_linked`):** start Google sign-in using a Google address matching an existing verified email/password account with an existing space and an optional pending draft. Confirm:
   - contextual recovery banner appears with **Sign in with email** and private-window/profile instructions (no raw error code, email, or token),
   - URL query parameters and pending draft marker are removed,
   - hard refresh shows a clean guest state with no error loop. Repeat the Google attempt to bring back the recovery banner, then confirm the next step.
   - choose **Sign in with email**. Check email focus and the absence of a Google retry button. After password sign-in, verify the original owner ID and spaces and that the abandoned draft was never created.
5. **Existing unverified password account:** repeat with an unverified same-email password account; confirm no silent linking, no manual verification bypass, and unchanged ownership.
6. **Account isolation:** sign in with an unrelated disposable account and confirm none of the first user's spaces are visible.
7. **Storage/cookies and guest demo:** verify blocked storage prevents redirect with email fallback, blocked cookies discard drafts cleanly, and guest demo access works throughout.
