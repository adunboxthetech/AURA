import type { AuraApiClient, GoogleSignInPopupPrepareResult } from '../api/client';
import { generateGoogleOAuthAttemptId } from './googleAuth';
import { GOOGLE_POPUP_MAX_WAIT_MS } from './prepareAuthConnection';

// Better Auth has one signed state cookie per origin. Keep the URL and attempt
// ID in this tab only. Other tabs only need to know when preparation is safe.
const BUSY_UNTIL = 'aura:google:busy-until';
const READY_WINDOW_MS = 20_000;
const COOLDOWN_MS = 60_000;

function reserve(duration: number, onlyIfFree: boolean): string | null {
  try {
    const now = Date.now();
    if (onlyIfFree && Number(window.localStorage.getItem(BUSY_UNTIL)) > now) return null;
    const until = String(now + duration);
    window.localStorage.setItem(BUSY_UNTIL, until);
    return until;
  } catch {
    return null;
  }
}

interface Preparation {
  reservation: string;
  attemptId: string;
  started: number;
  controller: AbortController;
  result: Promise<GoogleSignInPopupPrepareResult>;
  ready?: { ok: true; url: string };
}

export class GooglePopupIntent {
  private pending: Preparation | null = null;
  private expiry?: ReturnType<typeof setTimeout>;
  private active: string | null = null;

  prepare(client: AuraApiClient): void {
    if (this.pending || !client.prepareGoogleSignInPopup) return;
    const attemptId = generateGoogleOAuthAttemptId();
    if (!attemptId) return;
    const reservation = reserve(COOLDOWN_MS, true);
    if (!reservation) return;
    const controller = new AbortController();
    const started = Date.now();
    const result = client.prepareGoogleSignInPopup({
      attemptId, signal: controller.signal, background: true,
    }).catch((): GoogleSignInPopupPrepareResult => ({ ok: false }));
    const entry: Preparation = { reservation, attemptId, controller, started, result };
    this.pending = entry;
    this.expiry = setTimeout(() => this.discard(), READY_WINDOW_MS);
    void result.then((value) => {
      if (this.pending !== entry) return;
      if (value.ok) entry.ready = value;
      else this.discard();
    });
  }

  take(): Preparation | null {
    const entry = this.pending;
    if (!entry) return null;
    const age = Date.now() - entry.started;
    try {
      if (age >= 0 && age < READY_WINDOW_MS &&
          window.localStorage.getItem(BUSY_UNTIL) === entry.reservation) {
        clearTimeout(this.expiry);
        this.pending = null;
        return entry;
      }
    } catch { /* Fall back to ordinary sign-in when storage is unavailable. */ }
    this.discard();
    return null;
  }

  discard(): void {
    clearTimeout(this.expiry);
    this.pending?.controller.abort();
    this.pending = null;
  }

  start(): void {
    this.discard();
    this.active = reserve(GOOGLE_POPUP_MAX_WAIT_MS, false);
  }

  finish(): void {
    try {
      if (this.active && window.localStorage.getItem(BUSY_UNTIL) === this.active) {
        window.localStorage.removeItem(BUSY_UNTIL);
      }
    } catch { /* The timestamp expires on its own. */ }
    this.active = null;
  }
}
