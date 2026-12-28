import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, CheckCircle2, Loader2, Mail, RefreshCw, ShieldAlert, X } from 'lucide-react';
import { motion } from 'motion/react';
import { Squircle } from './Squircle';

export const ACCOUNT_DELETION_REQUEST_PATH = '/api/auth/account-deletion/request';
export const ACCOUNT_DELETION_CONFIRM_PATH = '/api/auth/account-deletion/confirm';
export const CODE_LENGTH = 6;
export const CODE_TTL_SECONDS = 600;
export const RESEND_COOLDOWN_SECONDS = 60;
const CONFIRM_WORD = 'DELETE' as const;
const MAX_RETRY_AFTER_SECONDS = 86_400;
const REQUEST_TIMEOUT_MS = 25_000;
const CONFIRM_TIMEOUT_MS = 50_000; // Above server 45s cleanup budget
const JSON_CT_RE = /\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/i;
const FOCUSABLE = 'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

const BTN_SECONDARY = 'h-10 px-4 rounded-xl text-sm font-medium bg-[#F4F3EF] hover:bg-[#E9E7E0] dark:bg-[#1A1A1F] dark:hover:bg-[#23232A] border border-black/[0.1] dark:border-white/[0.12] disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]';
const BTN_PRIMARY = 'h-10 px-4 rounded-xl inline-flex items-center justify-center gap-2 text-sm font-semibold text-white dark:text-[#111215] bg-[#141518] hover:bg-[#27272A] dark:bg-[#E2A44D] dark:hover:bg-[#EBB364] disabled:opacity-50 disabled:cursor-not-allowed tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]';
const BTN_DANGER = 'h-10 px-4 rounded-xl inline-flex items-center justify-center gap-2 text-sm font-semibold text-white bg-red-700 hover:bg-red-800 dark:bg-red-600 dark:hover:bg-red-500 disabled:opacity-50 disabled:cursor-not-allowed tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]';

export interface DeleteAccountDialogProps {
  open: boolean;
  onClose: () => void;
  onDeleted: () => void;
  email: string;
}

export type DeletionOutcome =
  | { ok: true }
  | {
      ok: false;
      kind: 'aborted' | 'interrupted' | 'stale_session' | 'rate_limited' | 'error';
      code: string;
      message: string;
      field?: 'code' | 'confirmation';
      codeExpired?: boolean;
      retryAfterSeconds?: number;
    };

export interface DeletionRequestOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  expectedOrigin?: string;
  nowMs?: number;
}

type Step = 'warning' | 'verify' | 'interrupted' | 'stale_session' | 'deleted';

export function normalizeAccountEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isUsableAccountEmail(email: string): boolean {
  const n = normalizeAccountEmail(email);
  if (!n || n.length > 320 || /\s/.test(n)) return false;
  const at = n.indexOf('@');
  if (at <= 0 || at !== n.lastIndexOf('@')) return false;
  const domain = n.slice(at + 1);
  return domain.length >= 3 && domain.includes('.') && !domain.startsWith('.') && !domain.endsWith('.');
}

export function sanitizeVerificationCode(value: string): string {
  return value.replace(/[^0-9]/g, '').slice(0, CODE_LENGTH);
}

export function isValidVerificationCode(code: string): boolean {
  return /^[0-9]{6}$/.test(code);
}

export function parseRetryAfterSeconds(header: string | null | undefined, nowMs = Date.now()): number | undefined {
  const raw = header?.trim();
  if (!raw) return undefined;
  const sec = /^[0-9]+$/.test(raw)
    ? Number.parseInt(raw, 10)
    : Number.isFinite(Date.parse(raw))
      ? Math.ceil((Date.parse(raw) - nowMs) / 1000)
      : 0;
  return sec > 0 ? Math.min(MAX_RETRY_AFTER_SECONDS, sec) : undefined;
}

export function formatCountdown(totalSeconds: number): string {
  const safe = Math.max(0, Math.ceil(totalSeconds));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function getErrorCode(body: unknown, status: number): string {
  if (!isRecord(body)) return `HTTP_${status}`;
  const nested = isRecord(body.error) ? body.error : null;
  const raw = typeof body.code === 'string' ? body.code : nested && typeof nested.code === 'string' ? nested.code : '';
  return raw.trim().toUpperCase() || `HTTP_${status}`;
}

function mapFailure(
  op: 'request' | 'confirm',
  status: number,
  code: string,
  retryAfterSeconds?: number,
): Exclude<DeletionOutcome, { ok: true }> {
  if (status === 409 || code === 'DELETION_IN_PROGRESS' || code === 'WORKSPACE_CLEANUP_INCOMPLETE') {
    return {
      ok: false, kind: 'interrupted', code,
      message: 'Account deletion is already in progress. Reload the page to check your account status.',
    };
  }
  if (code === 'EMAIL_NOT_VERIFIED') {
    return {
      ok: false, kind: 'stale_session', code,
      message: 'Verify your email address before deleting your account, then try again.',
    };
  }
  if (
    status === 401 || status === 403 ||
    code === 'AUTH_REQUIRED' || code === 'INVALID_AUTH_SUBJECT' || code === 'EMAIL_MISMATCH' || code === 'INVALID_ORIGIN'
  ) {
    return {
      ok: false, kind: 'stale_session', code,
      message: 'Your session could not be confirmed for this account. Close this dialog and reload the page.',
    };
  }
  if (code === 'TOO_MANY_ATTEMPTS') {
    const wait = retryAfterSeconds ?? 30;
    return {
      ok: false, kind: 'rate_limited', code, codeExpired: true, field: 'code', retryAfterSeconds: wait,
      message: `Too many incorrect codes. Wait ${wait}s and resend a new code.`,
    };
  }
  if (status === 429 || code === 'EMAIL_RATE_LIMITED' || code === 'AUTH_RATE_LIMITED' || code === 'EMAIL_DAILY_LIMIT_REACHED') {
    const wait = retryAfterSeconds ?? (op === 'request' ? RESEND_COOLDOWN_SECONDS : 30);
    return {
      ok: false, kind: 'rate_limited', code, retryAfterSeconds: wait,
      message: code === 'EMAIL_DAILY_LIMIT_REACHED'
        ? 'Daily verification email limit reached. Please try again later.'
        : `Too many requests. Wait ${wait}s before trying again.`,
    };
  }
  if (op === 'request') {
    const unavailable = code === 'EMAIL_SENDER_NOT_CONFIGURED' || code === 'EMAIL_SEND_FAILED' || code === 'WORKSPACE_CLEANUP_NOT_CONFIGURED';
    return {
      ok: false, kind: 'error', code, retryAfterSeconds,
      message: unavailable
        ? 'Account deletion is unavailable right now. Please try again later.'
        : 'Could not send a verification code. Please try again.',
    };
  }
  if (code === 'INVALID_DELETION_CODE') {
    return { ok: false, kind: 'error', code, field: 'code', message: 'That 6-digit code did not match. Check your latest email and try again.' };
  }
  if (code === 'DELETION_CODE_EXPIRED') {
    return { ok: false, kind: 'error', code, field: 'code', codeExpired: true, message: 'This code has expired. Resend a new code to continue.' };
  }
  if (code === 'INVALID_CONFIRMATION') {
    return { ok: false, kind: 'error', code, field: 'confirmation', message: 'Type DELETE in capital letters to confirm.' };
  }
  if (status === 410 || status >= 500) {
    return {
      ok: false, kind: 'interrupted', code,
      message: 'Account deletion may have started, but completion was not confirmed. Reload the page to check.',
    };
  }
  return {
    ok: false, kind: 'error', code, retryAfterSeconds,
    message: 'Could not confirm deletion. Check your 6-digit code and DELETE confirmation, or resend a new code.',
  };
}

export async function postAccountDeletion(
  op: 'request' | 'confirm',
  payload: { email: string } | { email: string; code: string; confirmation: typeof CONFIRM_WORD },
  options: DeletionRequestOptions = {},
): Promise<DeletionOutcome> {
  if (!isUsableAccountEmail(payload.email)) return mapFailure(op, 401, 'INVALID_EMAIL');
  if ('code' in payload) {
    if (!isValidVerificationCode(payload.code)) return mapFailure(op, 400, 'INVALID_DELETION_CODE');
    if (payload.confirmation !== CONFIRM_WORD) return mapFailure(op, 400, 'INVALID_CONFIRMATION');
  }
  if (options.signal?.aborted) return { ok: false, kind: 'aborted', code: 'ABORTED', message: '' };

  const email = normalizeAccountEmail(payload.email);
  const body = 'code' in payload ? { email, code: payload.code, confirmation: CONFIRM_WORD } : { email };
  const path = op === 'request' ? ACCOUNT_DELETION_REQUEST_PATH : ACCOUNT_DELETION_CONFIRM_PATH;
  const expectedOrigin =
    options.expectedOrigin ?? (typeof window !== 'undefined' && window.location?.origin !== 'null' ? window.location.origin : null);

  const ctrl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctrl.abort();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, options.timeoutMs ?? (op === 'confirm' ? CONFIRM_TIMEOUT_MS : REQUEST_TIMEOUT_MS));

  const unclear = (code: string): Exclude<DeletionOutcome, { ok: true }> =>
    op === 'confirm'
      ? { ok: false, kind: 'interrupted', code, message: 'Deletion was interrupted before confirmation. Reload the page to check your account status.' }
      : { ok: false, kind: 'error', code, message: 'Could not confirm that a verification code was sent. Please try again.' };

  try {
    const res = await (options.fetchImpl ?? globalThis.fetch)(path, {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (options.signal?.aborted && !timedOut) return { ok: false, kind: 'aborted', code: 'ABORTED', message: '' };

    let wrongOrigin = false;
    if (res.url && expectedOrigin) {
      try { wrongOrigin = new URL(res.url, expectedOrigin).origin !== new URL(expectedOrigin).origin; } catch { wrongOrigin = true; }
    }
    if (res.redirected || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400) || wrongOrigin) {
      return unclear('REDIRECT_REJECTED');
    }

    let parsed: unknown = null;
    if (JSON_CT_RE.test(res.headers.get('content-type') ?? '')) {
      try {
        const text = await res.text();
        parsed = text && text.length <= 64_000 ? JSON.parse(text) : null;
      } catch { parsed = null; }
    }

    if (res.status === 200) {
      if (!isRecord(parsed) || parsed.ok !== true) return unclear('INVALID_RESPONSE');
      if (parsed.email !== undefined && (typeof parsed.email !== 'string' || normalizeAccountEmail(parsed.email) !== email)) {
        return mapFailure(op, 401, 'EMAIL_MISMATCH');
      }
      return { ok: true };
    }
    if (res.status >= 200 && res.status < 300) return unclear('INVALID_RESPONSE');

    const retryAfter = parseRetryAfterSeconds(res.headers.get('retry-after'), options.nowMs);
    return mapFailure(op, res.status, getErrorCode(parsed, res.status), retryAfter);
  } catch {
    if (options.signal?.aborted && !timedOut) return { ok: false, kind: 'aborted', code: 'ABORTED', message: '' };
    return unclear(timedOut ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR');
  } finally {
    globalThis.clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

export function DeleteAccountDialog({ open, onClose, onDeleted, email }: DeleteAccountDialogProps) {
  const uid = useId();
  const titleId = `${uid}-title`;
  const descId = `${uid}-desc`;
  const codeId = `${uid}-code`;
  const confirmId = `${uid}-confirm`;

  const displayEmail = email.trim();
  const normalizedEmail = normalizeAccountEmail(email);
  const emailValid = isUsableAccountEmail(email);

  const [step, setStep] = useState<Step>('warning');
  const [busyOp, setBusyOp] = useState<'idle' | 'request' | 'confirm'>('idle');
  const [code, setCode] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [codeExpiresAt, setCodeExpiresAt] = useState(0);
  const [resendUntil, setResendUntil] = useState(0);
  const [confirmUntil, setConfirmUntil] = useState(0);
  const [codeExpiredFlag, setCodeExpiredFlag] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<'code' | 'confirmation' | null>(null);

  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const backdropDownRef = useRef(false);
  const onCloseRef = useRef(onClose);
  const onDeletedRef = useRef(onDeleted);
  onCloseRef.current = onClose;
  onDeletedRef.current = onDeleted;

  const genRef = useRef(0);
  const emailRef = useRef(normalizedEmail);
  const abortRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef<'idle' | 'request' | 'confirm'>('idle');
  const lockedRef = useRef(false);
  const wasOpenRef = useRef(false);
  const busyRef = useRef(false);
  const focusRef = useRef<'cancel' | 'code' | 'confirmation' | 'done' | null>(null);
  const isBusy = busyOp !== 'idle';
  busyRef.current = isBusy;

  const reset = (nextStep: Step = 'warning', nextError: string | null = null) => {
    abortRef.current?.abort();
    abortRef.current = null;
    inFlightRef.current = 'idle';
    lockedRef.current = false;
    setStep(nextStep);
    setBusyOp('idle');
    setCode('');
    setConfirmation('');
    setCodeExpiresAt(0);
    setResendUntil(0);
    setConfirmUntil(0);
    setCodeExpiredFlag(false);
    setNotice(null);
    setError(nextError);
    setFieldError(null);
  };

  useEffect(() => {
    const emailChanged = emailRef.current !== normalizedEmail;
    const prevOpen = wasOpenRef.current;
    if (!open) {
      if (prevOpen || emailChanged) { genRef.current += 1; reset(); }
      wasOpenRef.current = false;
      emailRef.current = normalizedEmail;
      return;
    }
    if (!prevOpen) {
      genRef.current += 1;
      wasOpenRef.current = true;
      emailRef.current = normalizedEmail;
      reset();
      setNowMs(Date.now());
      focusRef.current = 'cancel';
      return;
    }
    if (emailChanged) {
      const midConfirm = inFlightRef.current === 'confirm' || (lockedRef.current && step === 'interrupted');
      genRef.current += 1;
      emailRef.current = normalizedEmail;
      if (step === 'deleted') return;
      if (midConfirm) {
        abortRef.current?.abort();
        abortRef.current = null;
        inFlightRef.current = 'idle';
        lockedRef.current = true;
        setBusyOp('idle'); setCode(''); setConfirmation(''); setNotice(null);
        setError('Your active account changed during deletion. Reload the page to check which account is signed in.');
        setStep('interrupted');
        focusRef.current = 'done';
        return;
      }
      reset('warning', 'Your active account changed. Review the email above before continuing.');
      focusRef.current = 'cancel';
    }
  }, [open, normalizedEmail, step]);

  useEffect(() => () => { genRef.current += 1; abortRef.current?.abort(); }, []);

  useEffect(() => {
    if (!open || busyOp !== 'confirm') return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [open, busyOp]);

  useEffect(() => {
    if (!open) return;
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!busyRef.current) onCloseRef.current();
      } else if (e.key === 'Tab' && dialogRef.current) {
        const els = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.getClientRects().length > 0);
        if (!els.length) { e.preventDefault(); dialogRef.current.focus(); return; }
        const [first, last] = [els[0], els[els.length - 1]];
        const active = document.activeElement;
        if (e.shiftKey && (active === first || !dialogRef.current.contains(active))) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (active === last || !dialogRef.current.contains(active))) { e.preventDefault(); first.focus(); }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      if (openerRef.current && document.contains(openerRef.current)) openerRef.current.focus();
      openerRef.current = null;
    };
  }, [open]);

  useEffect(() => {
    if (!open || !focusRef.current) return;
    const t = focusRef.current;
    focusRef.current = null;
    (t === 'cancel' ? cancelRef : t === 'code' ? codeRef : t === 'confirmation' ? confirmRef : doneRef).current?.focus();
  }, [open, step, error, busyOp]);

  const timerActive = open && (resendUntil > nowMs || confirmUntil > nowMs || (step === 'verify' && codeExpiresAt > nowMs && !codeExpiredFlag));
  useEffect(() => {
    if (!timerActive) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [timerActive]);

  if (!open) return null;

  const resendSec = Math.max(0, Math.ceil((resendUntil - nowMs) / 1000));
  const confirmSec = Math.max(0, Math.ceil((confirmUntil - nowMs) / 1000));
  const codeLeftSec = codeExpiresAt > 0 ? Math.max(0, Math.ceil((codeExpiresAt - nowMs) / 1000)) : 0;
  const codeExpired = codeExpiredFlag || (step === 'verify' && codeExpiresAt > 0 && codeLeftSec <= 0);
  const canSend = emailValid && !isBusy && resendSec === 0 && !lockedRef.current && (step === 'warning' || step === 'verify');
  const canDelete = emailValid && step === 'verify' && !isBusy && !codeExpired && confirmSec === 0 && isValidVerificationCode(code) && confirmation === CONFIRM_WORD && !lockedRef.current;

  const close = () => { if (!busyRef.current) onCloseRef.current(); };
  const finishLocked = (next: 'interrupted' | 'stale_session', msg: string) => {
    lockedRef.current = true;
    setCode(''); setConfirmation(''); setNotice(null); setFieldError(null); setError(msg); setStep(next);
    focusRef.current = 'done';
  };

  const handleSendCode = async () => {
    if (!canSend || inFlightRef.current !== 'idle' || Date.now() < resendUntil) return;
    const gen = genRef.current;
    const targetEmail = normalizedEmail;
    const ctrl = new AbortController();
    abortRef.current = ctrl; inFlightRef.current = 'request';
    setBusyOp('request'); setError(null); setNotice(null); setFieldError(null);
    try {
      const res = await postAccountDeletion('request', { email: targetEmail }, { signal: ctrl.signal });
      if (genRef.current !== gen || emailRef.current !== targetEmail || (!res.ok && res.kind === 'aborted')) return;
      if (res.ok) {
        const now = Date.now();
        setNowMs(now); setCode(''); setCodeExpiredFlag(false);
        setCodeExpiresAt(now + CODE_TTL_SECONDS * 1000);
        setResendUntil(now + RESEND_COOLDOWN_SECONDS * 1000);
        setConfirmUntil(0);
        setNotice(step === 'verify' ? 'A new 6-digit code was requested. Use the latest email.' : 'A 6-digit code was requested. Check your inbox and spam folder.');
        setStep('verify');
        focusRef.current = 'code';
        return;
      }
      if (res.kind === 'interrupted' || res.kind === 'stale_session') { finishLocked(res.kind, res.message); return; }
      if (res.retryAfterSeconds) { setNowMs(Date.now()); setResendUntil(Date.now() + res.retryAfterSeconds * 1000); }
      setError(res.message);
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      if (genRef.current === gen && inFlightRef.current === 'request') { inFlightRef.current = 'idle'; setBusyOp('idle'); }
    }
  };

  const handleConfirm = async () => {
    if (step !== 'verify' || !emailValid || inFlightRef.current !== 'idle' || lockedRef.current || Date.now() < confirmUntil) return;
    if (codeExpiredFlag || (codeExpiresAt > 0 && Date.now() >= codeExpiresAt)) {
      setNowMs(Date.now()); setCodeExpiredFlag(true); setFieldError('code');
      setError('This code has expired. Resend a new code to continue.'); return;
    }
    if (!isValidVerificationCode(code)) {
      setFieldError('code'); setError('Enter the 6-digit code from your email.'); focusRef.current = 'code'; return;
    }
    if (confirmation !== CONFIRM_WORD) {
      setFieldError('confirmation'); setError('Type DELETE in capital letters to confirm.'); focusRef.current = 'confirmation'; return;
    }
    const gen = genRef.current;
    const targetEmail = normalizedEmail;
    const ctrl = new AbortController();
    abortRef.current = ctrl; inFlightRef.current = 'confirm';
    setBusyOp('confirm'); setError(null); setFieldError(null); setNotice('Permanently deleting your AURA account…');
    try {
      const res = await postAccountDeletion('confirm', { email: targetEmail, code, confirmation: CONFIRM_WORD }, { signal: ctrl.signal });
      if (genRef.current !== gen || emailRef.current !== targetEmail || (!res.ok && res.kind === 'aborted')) return;
      if (res.ok) {
        lockedRef.current = true;
        setCode(''); setConfirmation(''); setCodeExpiresAt(0); setResendUntil(0); setConfirmUntil(0);
        setNotice('Your AURA account and study data have been deleted.');
        setStep('deleted'); focusRef.current = 'done';
        onDeletedRef.current();
        return;
      }
      setNotice(null);
      if (res.kind === 'interrupted' || res.kind === 'stale_session') { finishLocked(res.kind, res.message); return; }
      if (res.codeExpired) { setCode(''); setCodeExpiredFlag(true); }
      if (res.kind === 'rate_limited' && res.retryAfterSeconds) {
        const now = Date.now();
        setNowMs(now);
        if (res.codeExpired) setResendUntil(now + res.retryAfterSeconds * 1000);
        else setConfirmUntil(now + res.retryAfterSeconds * 1000);
      }
      setFieldError(res.field ?? null);
      setError(res.message);
      if (res.field && !res.codeExpired) focusRef.current = res.field;
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      if (genRef.current === gen && inFlightRef.current === 'confirm') { inFlightRef.current = 'idle'; setBusyOp('idle'); }
    }
  };

  const isTerminal = step === 'interrupted' || step === 'stale_session';
  const title = step === 'deleted' ? 'Account deleted' : step === 'interrupted' ? 'Deletion status uncertain' : step === 'stale_session' ? 'Session check required' : 'Delete AURA account';
  const desc = step === 'deleted'
    ? 'Your AURA account and study data have been removed.'
    : step === 'interrupted'
      ? 'Do not repeat immediately. Reload to check whether deletion finished.'
      : step === 'stale_session'
        ? 'Deletion was paused because your session could not be confirmed.'
        : 'Account deletion is permanent and cannot be undone.';

  const content = (
    <div
      className="fixed inset-0 z-[100] bg-black/50 dark:bg-black/75 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4"
      onPointerDown={(e) => { backdropDownRef.current = e.target === e.currentTarget; }}
      onClick={(e) => { const ok = backdropDownRef.current; backdropDownRef.current = false; if (ok && e.target === e.currentTarget) close(); }}
    >
      <motion.div
        ref={dialogRef} role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descId} aria-busy={isBusy} tabIndex={-1}
        initial={{ opacity: 0, scale: 0.97, y: 8 }} animate={{ opacity: 1, scale: 1, y: 0 }} transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
        className="w-full max-w-[28rem] max-h-[92dvh] overflow-y-auto rounded-[22px] focus:outline-none"
      >
        <Squircle radius={22} surface="modal" className="w-full bg-white dark:bg-[#09090B] text-[#141518] dark:text-[#FAFAFA] overflow-hidden">
          <div className="px-5 pt-5 pb-4 border-b border-black/[0.06] dark:border-white/[0.06] flex items-start justify-between gap-3">
            <div className="flex items-start gap-3 min-w-0">
              <div aria-hidden="true" className={`mt-0.5 w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${step === 'deleted' ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300' : isTerminal ? 'bg-[#E2A44D]/15 text-[#8F5B12] dark:text-[#F6C87E]' : 'bg-red-500/12 text-red-700 dark:text-red-300'}`}>
                {step === 'deleted' ? <CheckCircle2 className="w-[18px] h-[18px]" /> : isTerminal ? <ShieldAlert className="w-[18px] h-[18px]" /> : <AlertTriangle className="w-[18px] h-[18px]" />}
              </div>
              <div className="min-w-0">
                <h2 id={titleId} className="font-serif text-xl sm:text-2xl font-medium tracking-tight">{title}</h2>
                <p id={descId} className="text-xs text-[#52525B] dark:text-[#A1A1AA] mt-1 leading-relaxed">{desc}</p>
              </div>
            </div>
            <button type="button" disabled={isBusy} onClick={close} aria-label="Close delete account dialog" className="p-1.5 -mr-1 text-[#71717A] hover:text-[#141518] dark:hover:text-white rounded-lg disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]">
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <div className="p-4 space-y-3 sm:p-5 sm:space-y-3.5">
            {(step === 'warning' || step === 'verify') && (
              <>
                <ol aria-label="Account deletion steps" className="grid grid-cols-2 gap-2 text-[11px] font-medium">
                  <li aria-current={step === 'warning' ? 'step' : undefined} className={`px-3 py-1.5 rounded-xl border ${step === 'warning' ? 'bg-[#F4F3EF] dark:bg-[#141418] border-black/[0.1] dark:border-white/[0.12]' : 'border-black/[0.06] dark:border-white/[0.06] text-[#71717A] dark:text-[#9CA3AF]'}`}>1. Send code</li>
                  <li aria-current={step === 'verify' ? 'step' : undefined} className={`px-3 py-1.5 rounded-xl border ${step === 'verify' ? 'bg-red-500/[0.08] border-red-500/25 text-red-800 dark:text-red-200' : 'border-black/[0.06] dark:border-white/[0.06] text-[#71717A] dark:text-[#9CA3AF]'}`}>2. Confirm</li>
                </ol>
                {emailValid && (
                  <div className="px-3.5 py-2 rounded-xl bg-[#F4F3EF] dark:bg-[#121215] border border-black/[0.07] dark:border-white/[0.09]">
                    <div className="text-[11px] text-[#71717A] dark:text-[#9CA3AF]">Account to remove</div>
                    <div className="text-sm font-medium break-all select-all">{displayEmail}</div>
                  </div>
                )}
                <div className="space-y-2">
                  <Squircle radius={14} surface="danger" className="px-3.5 py-3 bg-red-500/[0.07] dark:bg-red-500/[0.09] space-y-1.5 text-xs text-red-800 dark:text-red-200">
                    <p className="leading-relaxed">Your AURA account and all your study spaces, PDFs, chats, and curriculum audits will be deleted.</p>
                  </Squircle>
                  <p className="text-xs text-[#52525B] dark:text-[#A1A1AA]">Your Google account itself is unaffected.</p>
                </div>
              </>
            )}

            {isTerminal && emailValid && (
              <div className="px-3.5 py-2 rounded-xl bg-[#F4F3EF] dark:bg-[#121215] border border-black/[0.07] dark:border-white/[0.09]">
                <div className="text-[11px] text-[#71717A] dark:text-[#9CA3AF]">Account</div>
                <div className="text-sm font-medium break-all select-all">{displayEmail}</div>
              </div>
            )}

            {!emailValid && step !== 'deleted' && !error && (
              <p role="alert" className="px-3.5 py-2.5 rounded-xl text-xs bg-red-500/10 text-red-700 dark:text-red-300">
                Could not verify your current account email. Close this dialog and reload the page.
              </p>
            )}

            {notice && (
              <p role="status" aria-live="polite" className={`px-3.5 py-2.5 rounded-xl text-xs leading-relaxed flex items-start gap-2 ${step === 'deleted' ? 'bg-emerald-500/10 text-emerald-800 dark:text-emerald-200' : 'bg-[#E2A44D]/12 text-[#5F3C0B] dark:text-[#F6DFB7]'}`}>
                {busyOp === 'confirm' ? <Loader2 className="w-3.5 h-3.5 shrink-0 mt-0.5 animate-spin" aria-hidden="true" /> : step === 'deleted' ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" /> : <Mail className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />}
                <span>{notice}</span>
              </p>
            )}

            {error && (
              <p role="alert" className={`px-3.5 py-2.5 rounded-xl text-xs leading-relaxed ${isTerminal ? 'bg-[#E2A44D]/12 text-[#7C4D0E] dark:text-[#F6C87E]' : 'bg-red-500/10 text-red-700 dark:text-red-300'}`}>
                {error}
              </p>
            )}

            {step === 'warning' && (
              <div className="space-y-3.5">
                <p className="text-xs text-[#52525B] dark:text-[#A1A1AA] leading-relaxed">
                  We’ll email you a 6-digit code. It expires in 10 minutes.
                </p>
                <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
                  <button ref={cancelRef} type="button" disabled={isBusy} onClick={close} className={BTN_SECONDARY}>Cancel</button>
                  <button type="button" disabled={!canSend} aria-busy={busyOp === 'request'} onClick={() => void handleSendCode()} className={BTN_PRIMARY}>
                    {busyOp === 'request' ? <><Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /><span>Sending…</span></> : resendSec > 0 ? <span>Try again in {resendSec}s</span> : <><Mail className="w-4 h-4" aria-hidden="true" /><span>Send verification code</span></>}
                  </button>
                </div>
              </div>
            )}

            {step === 'verify' && (
              <div className="space-y-3.5">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor={codeId} className="text-xs font-medium text-[#3F3F46] dark:text-[#D4D4D8]">6-digit code</label>
                    <button type="button" disabled={!canSend} onClick={() => void handleSendCode()} className="text-[11px] font-semibold text-[#A66A14] dark:text-[#E2A44D] hover:underline disabled:opacity-50 disabled:no-underline tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]">
                      {busyOp === 'request' ? 'Sending…' : resendSec > 0 ? `Resend in ${resendSec}s` : 'Resend code'}
                    </button>
                  </div>
                  <input
                    ref={codeRef} id={codeId} name="deletionCode" type="text" inputMode="numeric" autoComplete="one-time-code" spellCheck={false}
                    maxLength={CODE_LENGTH} disabled={isBusy || codeExpired} value={code} aria-invalid={fieldError === 'code' || codeExpired}
                    onChange={(e) => { setCode(sanitizeVerificationCode(e.target.value)); if (fieldError === 'code') { setFieldError(null); setError(null); } }}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void handleConfirm(); } }}
                    placeholder="000000"
                    className="w-full h-11 px-3 text-base font-mono tracking-[0.28em] text-center bg-[#F8F7F4] dark:bg-black border border-black/12 dark:border-white/14 rounded-xl focus:outline-none focus:border-[#D4943A] focus:ring-2 focus:ring-[#D4943A]/20 disabled:opacity-55"
                  />
                  <p className={`text-[11px] tabular-nums ${codeExpired ? 'text-red-700 dark:text-red-300 font-medium' : 'text-[#71717A] dark:text-[#9CA3AF]'}`}>
                    {codeExpired ? 'Code expired. Select Resend code for a new one.' : `Expires in ${formatCountdown(codeLeftSec)} (10-minute validity).`}
                  </p>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor={confirmId} className="block text-xs font-medium text-[#3F3F46] dark:text-[#D4D4D8]">
                    Type <span className="font-mono font-semibold text-red-700 dark:text-red-300">{CONFIRM_WORD}</span> to confirm
                  </label>
                  <input
                    ref={confirmRef} id={confirmId} name="deleteConfirmation" type="text" autoComplete="off" autoCorrect="off" autoCapitalize="characters" spellCheck={false}
                    maxLength={24} disabled={isBusy} value={confirmation} aria-invalid={fieldError === 'confirmation'}
                    onChange={(e) => { setConfirmation(e.target.value); if (fieldError === 'confirmation') { setFieldError(null); setError(null); } }}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void handleConfirm(); } }}
                    placeholder={CONFIRM_WORD}
                    className="w-full h-10 px-3 text-sm font-mono tracking-wider bg-[#F8F7F4] dark:bg-black border border-black/12 dark:border-white/14 rounded-xl focus:outline-none focus:border-red-600 dark:focus:border-red-400 focus:ring-2 focus:ring-red-500/20 disabled:opacity-55"
                  />
                </div>

                <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 pt-1">
                  <button ref={cancelRef} type="button" disabled={isBusy} onClick={close} className={BTN_SECONDARY}>Cancel</button>
                  <button type="button" disabled={!canDelete} aria-busy={busyOp === 'confirm'} onClick={() => void handleConfirm()} className={BTN_DANGER}>
                    {busyOp === 'confirm' ? <><Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /><span>Deleting…</span></> : confirmSec > 0 ? <span>Wait {confirmSec}s</span> : <span>Delete account permanently</span>}
                  </button>
                </div>
              </div>
            )}

            {isTerminal && (
              <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 pt-1">
                <button ref={doneRef} type="button" onClick={close} className={BTN_SECONDARY}>Close</button>
                <button type="button" onClick={() => typeof window !== 'undefined' && window.location.reload()} className={BTN_PRIMARY}>
                  <RefreshCw className="w-4 h-4" aria-hidden="true" /><span>Reload page</span>
                </button>
              </div>
            )}

            {step === 'deleted' && (
              <div className="flex justify-end pt-1">
                <button ref={doneRef} type="button" onClick={close} className={BTN_PRIMARY}>Done</button>
              </div>
            )}
          </div>
        </Squircle>
      </motion.div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content;
}
