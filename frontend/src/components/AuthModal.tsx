import { useRetryDelay } from '../utils/useRetryDelay';
import { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, X } from 'lucide-react';
import { motion } from 'motion/react';
import type { AccountErrorState, SubmitCredentialsResult } from '../utils/authCoordinator';
import { Squircle } from './Squircle';

export interface AuthModalProps {
  isOpen: boolean;
  mode: 'signin' | 'signup';
  onModeChange: (mode: 'signin' | 'signup') => void;
  isOfflineDemo: boolean;
  googleSignInEnabled?: boolean;
  preferEmailSignIn?: boolean;
  verificationMessage?: string | null;
  onClose: () => void;
  onSubmit: (
    email: string,
    password: string,
    mode: 'signin' | 'signup',
  ) => Promise<SubmitCredentialsResult>;
  onGoogleSignIn?: () => Promise<SubmitCredentialsResult>;
  onRetryAccountCheck?: () => void;
}

function GoogleLogo() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 48 48"
      width="18"
      height="18"
      className="w-[18px] h-[18px] shrink-0"
      aria-hidden="true"
      focusable="false"
    >
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.7 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.46-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
      <path fill="none" d="M0 0h48v48H0z" />
    </svg>
  );
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function AuthModal({
  isOpen,
  mode,
  onModeChange,
  isOfflineDemo,
  googleSignInEnabled = false,
  preferEmailSignIn = false,
  verificationMessage,
  onClose,
  onSubmit,
  onGoogleSignIn,
  onRetryAccountCheck,
}: AuthModalProps) {
  const [email, setEmail] = useState(isOfflineDemo ? 'student@example.com' : '');
  const [password, setPassword] = useState(isOfflineDemo ? 'demo-password' : '');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<AccountErrorState | null>(null);
  const [localVerification, setLocalVerification] = useState<string | null>(
    verificationMessage ?? null,
  );
  const retryDelayed = useRetryDelay(error);
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const submittingRef = useRef(false);
  const googlePendingRef = useRef(false);

  const dialogRef = useRef<HTMLDivElement>(null);
  const emailInputRef = useRef<HTMLInputElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    setLocalVerification(verificationMessage ?? null);
  }, [verificationMessage]);

  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        googlePendingRef.current = false;
        setGoogleLoading(false);
        submittingRef.current = false;
        setLoading(false);
      }
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  useEffect(() => {
    if (!isOpen) {
      setPassword(isOfflineDemo ? 'demo-password' : '');
      setShowPassword(false);
      setError(null);
      setLoading(false);
      setGoogleLoading(false);
      submittingRef.current = false;
      googlePendingRef.current = false;
      if (openerRef.current && document.contains(openerRef.current)) {
        openerRef.current.focus();
      }
      openerRef.current = null;
      return;
    }

    openerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    emailInputRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey) {
          if (
            document.activeElement === first ||
            !dialogRef.current.contains(document.activeElement)
          ) {
            e.preventDefault();
            last.focus();
          }
        } else if (
          document.activeElement === last ||
          !dialogRef.current.contains(document.activeElement)
        ) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      openerRef.current?.focus();
    };
  }, [isOpen, onClose, isOfflineDemo]);

  if (!isOpen) return null;

  const isSignup = mode === 'signup';
  const isBusy = loading || googleLoading;
  const showGoogleButton = Boolean(
    googleSignInEnabled && !isOfflineDemo && onGoogleSignIn && !preferEmailSignIn,
  );

  const switchMode = (nextMode: 'signin' | 'signup') => {
    if (isBusy || nextMode === mode) return;
    onModeChange(nextMode);
    setPassword(isOfflineDemo ? 'demo-password' : '');
    setShowPassword(false);
    setError(null);
    setLocalVerification(null);
  };

  const handleGoogleClick = async () => {
    if (!showGoogleButton || !onGoogleSignIn) return;
    if (isBusy || submittingRef.current || googlePendingRef.current || retryDelayed || error?.credentialsAccepted) {
      return;
    }
    setError(null);
    setLocalVerification(null);
    googlePendingRef.current = true;
    setGoogleLoading(true);
    try {
      const result = await onGoogleSignIn();
      if (result.ok && result.redirecting) {
        return;
      }
      googlePendingRef.current = false;
      setGoogleLoading(false);
      if (result.error) {
        setError(result.error);
      }
    } catch {
      googlePendingRef.current = false;
      setGoogleLoading(false);
      setError({
        code: 'AUTH_FAILED',
        message: 'Could not start Google sign-in. Please try again or use your email and password.',
        retryable: true,
      });
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isBusy || submittingRef.current || googlePendingRef.current || retryDelayed || error?.credentialsAccepted) return;
    setError(null);
    setLocalVerification(null);
    const trimmedEmail = email.trim();
    if (!trimmedEmail || !password) {
      setError({
        code: 'MISSING_FIELDS',
        message: 'Enter both email and password to continue.',
        retryable: false,
      });
      return;
    }
    if (isSignup && password.length < 8) {
      setError({
        code: 'PASSWORD_TOO_SHORT',
        message: 'Use at least 8 characters for your password.',
        retryable: false,
      });
      return;
    }

    submittingRef.current = true;
    setLoading(true);
    try {
      const result = await onSubmit(trimmedEmail, password, mode);
      if (result.ok) {
        return;
      }
      if (result.verificationMessage) {
        setLocalVerification(result.verificationMessage);
        setPassword('');
        return;
      }
      if (result.error) {
        setError(result.error);
      }
    } catch {
      setError({
        code: 'AUTH_FAILED',
        message: 'Unable to continue right now. Please try again.',
        retryable: true,
      });
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/45 dark:bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <motion.div
        ref={dialogRef}
        initial={{ opacity: 0, scale: 0.97, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
        className="relative w-full max-w-md max-h-[90dvh] overflow-y-auto"
      >
        <Squircle
          radius={22}
          surface="modal"
          className="w-full bg-white dark:bg-[#09090B] overflow-hidden"
        >
          <div className="px-6 pt-6 pb-4 border-b border-black/[0.06] dark:border-white/[0.06] flex items-start justify-between gap-4">
            <div>
              <h2
                id="auth-modal-title"
                className="font-serif text-2xl font-medium tracking-tight text-[#141518] dark:text-[#FAFAFA]"
              >
                Welcome to AURA
              </h2>
              <p className="text-xs text-[#71717A] dark:text-[#9CA3AF] mt-1">
                {isOfflineDemo
                  ? 'Local simulation · Use sample credentials only'
                  : 'Private study spaces and saved conversations'}
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close account dialog"
              className="p-1.5 text-[#71717A] hover:text-[#141518] dark:hover:text-white rounded-lg transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <form onSubmit={handleSubmit} className="p-6 space-y-4">
            {/* Equal-width mode toggle above credentials */}
            <div
              role="group"
              aria-label="Account mode"
              className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-[#F0EFEA] dark:bg-[#141418] border border-black/[0.06] dark:border-white/[0.08]"
            >
              <button
                type="button"
                disabled={isBusy}
                aria-pressed={!isSignup}
                onClick={() => switchMode('signin')}
                className={`py-2 px-3 rounded-lg text-xs font-semibold transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A] ${
                  !isSignup
                    ? 'bg-white dark:bg-[#232329] text-[#141518] dark:text-[#FAFAFA] shadow-sm'
                    : 'text-[#52525B] dark:text-[#9CA3AF] hover:text-[#141518] dark:hover:text-white'
                }`}
              >
                Sign in
              </button>
              <button
                type="button"
                disabled={isBusy}
                aria-pressed={isSignup}
                onClick={() => switchMode('signup')}
                className={`py-2 px-3 rounded-lg text-xs font-semibold transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A] ${
                  isSignup
                    ? 'bg-white dark:bg-[#232329] text-[#141518] dark:text-[#FAFAFA] shadow-sm'
                    : 'text-[#52525B] dark:text-[#9CA3AF] hover:text-[#141518] dark:hover:text-white'
                }`}
              >
                Create account
              </button>
            </div>

            {showGoogleButton && (
              <>
                <button
                  type="button"
                  onClick={() => void handleGoogleClick()}
                  disabled={isBusy || retryDelayed || Boolean(error?.credentialsAccepted)}
                  aria-busy={googleLoading}
                  className="w-full h-10 px-4 inline-flex items-center justify-center gap-2.5 rounded-full text-sm font-medium bg-white text-[#1F1F1F] border border-[#747775] hover:bg-[#F8F9FA] active:bg-[#EEEEEE] dark:bg-[#131314] dark:text-[#FFFFFF] dark:border-[#8E918F] dark:hover:bg-[#303134] dark:active:bg-[#3C4043] transition-colors disabled:opacity-60 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
                >
                  <GoogleLogo />
                  <span>{googleLoading ? 'Redirecting to Google…' : 'Continue with Google'}</span>
                </button>
                <div className="relative flex items-center py-0.5" aria-hidden="true">
                  <div className="flex-1 border-t border-black/[0.08] dark:border-white/[0.1]" />
                  <span className="px-3 text-[11px] uppercase tracking-wider text-[#71717A] dark:text-[#9CA3AF]">
                    or
                  </span>
                  <div className="flex-1 border-t border-black/[0.08] dark:border-white/[0.1]" />
                </div>
              </>
            )}

            {preferEmailSignIn && !isSignup && (
              <div className="relative">
                <Squircle
                  radius={13}
                  surface="accent"
                  role="status"
                  aria-live="polite"
                  className="px-3.5 py-2.5 text-xs text-[#5F3C0B] dark:text-[#F6DFB7] bg-[#E2A44D]/12 leading-relaxed space-y-1"
                >
                  <p className="font-medium">
                    Use your email and password to sign in to your existing spaces.
                  </p>
                  <p className="text-[11px] opacity-90">
                    To choose a different Google account, open AURA in a private window or another browser profile.
                  </p>
                </Squircle>
              </div>
            )}

            {isOfflineDemo && (
              <div className="relative">
                <Squircle
                  radius={13}
                  surface="card"
                  className="px-3.5 py-2.5 bg-[#F4F3EF] dark:bg-[#121215] text-xs text-[#52525B] dark:text-[#A1A1AA] leading-relaxed"
                >
                  <span className="font-mono text-[11px] font-medium text-[#A66A14] dark:text-[#E2A44D]">
                    OFFLINE_DEMO_MODE
                  </span>{' '}
                  simulates accounts, uploads, processing, chat, and audits in memory. Do not enter a real password.
                </Squircle>
              </div>
            )}

            {localVerification && (
              <div className="relative">
                <Squircle
                  radius={13}
                  surface="accent"
                  role="status"
                  aria-live="polite"
                  className="px-3.5 py-3 text-xs text-[#7C4D0E] dark:text-[#F6C87E] bg-[#E2A44D]/12 space-y-2"
                >
                  <p className="leading-relaxed">{localVerification}</p>
                  <button
                    type="button"
                    onClick={() => switchMode('signin')}
                    className="font-semibold underline underline-offset-2 hover:opacity-80"
                  >
                    Sign in
                  </button>
                </Squircle>
              </div>
            )}

            <div className="space-y-1.5">
              <label
                htmlFor="aura-auth-email"
                className="block text-xs font-medium text-[#3F3F46] dark:text-[#D4D4D8]"
              >
                Email address
              </label>
              <input
                ref={emailInputRef}
                id="aura-auth-email"
                name="email"
                type="email"
                autoComplete="username"
                required
                disabled={googleLoading}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@university.edu"
                className="w-full px-3.5 py-2.5 text-sm bg-[#F8F7F4] dark:bg-black text-[#141518] dark:text-[#F4F4F5] border border-black/10 dark:border-white/12 rounded-xl focus:outline-none focus:border-[#D4943A] focus:ring-2 focus:ring-[#D4943A]/20 transition-all"
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="aura-auth-password"
                  className="block text-xs font-medium text-[#3F3F46] dark:text-[#D4D4D8]"
                >
                  Password
                </label>
                {isSignup && (
                  <span className="text-[11px] text-[#71717A] dark:text-[#9CA3AF]">
                    At least 8 characters
                  </span>
                )}
              </div>
              <div className="relative">
                <input
                  id="aura-auth-password"
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete={isSignup ? 'new-password' : 'current-password'}
                  required
                  disabled={googleLoading}
                  minLength={isSignup ? 8 : 1}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full pl-3.5 pr-10 py-2.5 text-sm bg-[#F8F7F4] dark:bg-black text-[#141518] dark:text-[#F4F4F5] border border-black/10 dark:border-white/12 rounded-xl focus:outline-none focus:border-[#D4943A] focus:ring-2 focus:ring-[#D4943A]/20 transition-all"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  aria-pressed={showPassword}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-[#71717A] hover:text-[#141518] dark:hover:text-white transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
                >
                  {showPassword ? (
                    <EyeOff className="w-4 h-4" aria-hidden="true" />
                  ) : (
                    <Eye className="w-4 h-4" aria-hidden="true" />
                  )}
                </button>
              </div>
            </div>

            {error && (
              <div className="relative">
                <Squircle
                  radius={13}
                  surface="danger"
                  role="alert"
                  className="px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300 bg-red-500/10 space-y-2"
                >
                  <p className="leading-relaxed">{error.message}</p>
                  {error.code === 'INVALID_CREDENTIALS' && !isSignup && (
                    <button
                      type="button"
                      onClick={() => switchMode('signup')}
                      className="font-semibold underline underline-offset-2 text-red-800 dark:text-red-200 hover:opacity-80"
                    >
                      Create account
                    </button>
                  )}
                  {error.credentialsAccepted && error.retryable && onRetryAccountCheck && (
                    <button
                      type="button"
                      disabled={retryDelayed}
                      onClick={() => {
                        setError(null);
                        onRetryAccountCheck();
                      }}
                      className="font-semibold underline underline-offset-2 text-red-800 dark:text-red-200 hover:opacity-80"
                    >
                      Retry account check
                    </button>
                  )}
                </Squircle>
              </div>
            )}

            <div className="relative pt-1">
              <Squircle
                as="button"
                radius={12}
                surface="solid"
                type="submit"
                disabled={isBusy || retryDelayed || error?.credentialsAccepted}
                className="w-full py-2.5 px-4 text-sm font-semibold text-white dark:text-[#111215] bg-[#141518] dark:bg-[#E2A44D] hover:bg-[#27272A] dark:hover:bg-[#EBB364] transition-colors disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
              >
                {retryDelayed ? 'Please wait before retrying…' : loading
                  ? isSignup
                    ? 'Creating account…'
                    : 'Signing in…'
                  : isSignup
                    ? 'Create account'
                    : 'Sign in'}
              </Squircle>
            </div>
          </form>
        </Squircle>
      </motion.div>
    </div>
  );
}
