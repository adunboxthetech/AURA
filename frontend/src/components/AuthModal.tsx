import { useRetryDelay } from '../utils/useRetryDelay';
import { DISPLAY_NAME_MAX_LENGTH, validateDisplayNameInput } from '../utils/displayName';
import { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, MailCheck, X } from 'lucide-react';
import { motion } from 'motion/react';
import type {
  AccountErrorState,
  GooglePopupNoticeState,
  GooglePopupUiState,
  SubmitCredentialsResult,
  VerificationNoticeState,
} from '../utils/authCoordinator';
import { Squircle } from './Squircle';
import {
  AUTH_CONNECTION_IDLE_MS,
  AUTH_INTENT_WARM_INTERVAL_MS,
  AUTH_MODAL_WARM_MAX_DURATION_MS,
  AUTH_MODAL_WARM_MAX_PINGS,
  prepareAuthConnection,
  startAuthConnectionKeepalive,
} from '../utils/prepareAuthConnection';

export interface AuthModalProps {
  isOpen: boolean;
  mode: 'signin' | 'signup';
  onModeChange: (mode: 'signin' | 'signup') => void;
  isOfflineDemo: boolean;
  authMode?: 'managed' | 'self_hosted';
  emailPasswordEnabled?: boolean;
  googleSignInEnabled?: boolean;
  emailVerificationEnabled?: boolean;
  verificationMode?: boolean;
  verificationSending?: boolean;
  verificationVerifying?: boolean;
  verificationNotice?: VerificationNoticeState | null;
  passwordResetEnabled?: boolean;
  passwordResetMode?: boolean;
  passwordResetSending?: boolean;
  passwordResetSubmitting?: boolean;
  passwordResetNotice?: VerificationNoticeState | null;
  preferEmailSignIn?: boolean;
  verificationMessage?: string | null;
  onClose: () => void;
  onSubmit: (
    email: string,
    password: string,
    mode: 'signin' | 'signup',
    name?: string,
  ) => Promise<SubmitCredentialsResult>;
  onGoogleIntent?: () => void;
  onGoogleSignIn?: (options?: { replacePopup?: boolean }) => Promise<SubmitCredentialsResult>;
  onCancelGoogleSignIn?: () => void;
  googlePopupState?: GooglePopupUiState;
  googlePopupNotice?: GooglePopupNoticeState | null;
  onToggleVerificationMode?: (enabled: boolean) => void;
  onSendVerificationCode?: (email: string) => Promise<{ ok: boolean; retryAfterSeconds?: number }>;
  onVerifyEmailCode?: (email: string, otp: string) => Promise<{ ok: boolean; retryAfterSeconds?: number }>;
  onTogglePasswordResetMode?: (enabled: boolean) => void;
  onRequestPasswordResetCode?: (email: string) => Promise<{ ok: boolean; retryAfterSeconds?: number }>;
  onResetPasswordWithCode?: (
    email: string,
    otp: string,
    newPassword: string,
  ) => Promise<{ ok: boolean; retryAfterSeconds?: number }>;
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
  authMode = 'managed',
  emailPasswordEnabled = true,
  googleSignInEnabled = false,
  emailVerificationEnabled = false,
  verificationMode = false,
  verificationSending = false,
  verificationVerifying = false,
  verificationNotice = null,
  passwordResetEnabled = false,
  passwordResetMode = false,
  passwordResetSending = false,
  passwordResetSubmitting = false,
  passwordResetNotice = null,
  preferEmailSignIn = false,
  verificationMessage,
  onClose,
  onSubmit,
  onGoogleIntent,
  onGoogleSignIn,
  onCancelGoogleSignIn,
  googlePopupState = { status: 'idle' },
  googlePopupNotice = null,
  onToggleVerificationMode,
  onSendVerificationCode,
  onVerifyEmailCode,
  onTogglePasswordResetMode,
  onRequestPasswordResetCode,
  onResetPasswordWithCode,
  onRetryAccountCheck,
}: AuthModalProps) {
  const [name, setName] = useState(isOfflineDemo ? 'Demo Student' : '');
  const [email, setEmail] = useState(isOfflineDemo ? 'student@example.com' : '');
  const [password, setPassword] = useState(isOfflineDemo ? 'demo-password' : '');
  const [otp, setOtp] = useState('');
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [localVerificationMode, setLocalVerificationMode] = useState(verificationMode);
  const [localResetMode, setLocalResetMode] = useState(passwordResetMode);
  const [resendCooldownUntil, setResendCooldownUntil] = useState(0);
  const [cooldownNow, setCooldownNow] = useState(() => Date.now());
  const [hasSentCode, setHasSentCode] = useState(false);
  const [hasSentResetCode, setHasSentResetCode] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<(AccountErrorState & { fromGoogle?: boolean }) | null>(null);
  const [localVerification, setLocalVerification] = useState<string | null>(
    verificationMessage ?? null,
  );
  const retryDelayed = useRetryDelay(error);
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const submittingRef = useRef(false);
  const googlePendingRef = useRef(false);
  const googleRequest = useRef(0);
  const [slowStart, setSlowStart] = useState(false);

  const dialogRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const emailInputRef = useRef<HTMLInputElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const popupWaiting = googlePopupState.status === 'waiting';
  const popupVerifying = googlePopupState.status === 'verifying';
  const popupActive = popupWaiting || popupVerifying;
  useEffect(() => {
    if (!popupWaiting || !googleLoading) {
      setSlowStart(false);
      return;
    }
    if (slowStart) return;
    const timer = window.setTimeout(() => setSlowStart(true), 3_000);
    return () => window.clearTimeout(timer);
  }, [popupWaiting, googleLoading, slowStart]);

  useEffect(() => {
    if (!isOpen || isOfflineDemo || authMode !== 'self_hosted' || popupActive) {
      return;
    }
    prepareAuthConnection();
    const stopWarm = startAuthConnectionKeepalive({
      intervalMs: AUTH_INTENT_WARM_INTERVAL_MS,
      maxDurationMs: AUTH_MODAL_WARM_MAX_DURATION_MS,
      maxPings: AUTH_MODAL_WARM_MAX_PINGS,
      requireVisible: true,
      respectRecentActivityMs: AUTH_CONNECTION_IDLE_MS - 500,
      skipOnSaveData: true,
    });
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        prepareAuthConnection();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      stopWarm();
    };
  }, [isOpen, isOfflineDemo, authMode, popupActive]);

  useEffect(() => {
    setLocalVerification(verificationMessage ?? null);
  }, [verificationMessage]);

  useEffect(() => {
    setLocalVerificationMode(verificationMode);
  }, [verificationMode]);

  useEffect(() => {
    setLocalResetMode(passwordResetMode);
  }, [passwordResetMode]);

  useEffect(() => {
    if (resendCooldownUntil <= Date.now()) return;
    setCooldownNow(Date.now());
    const timer = window.setInterval(() => {
      const now = Date.now();
      setCooldownNow(now);
      if (now >= resendCooldownUntil) {
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendCooldownUntil]);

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
      setName(isOfflineDemo ? 'Demo Student' : '');
      setPassword(isOfflineDemo ? 'demo-password' : '');
      setOtp('');
      setResetNewPassword('');
      setShowResetPassword(false);
      setHasSentCode(false);
      setHasSentResetCode(false);
      setResendCooldownUntil(0);
      setLocalVerificationMode(false);
      setLocalResetMode(false);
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
    if (mode === 'signup') {
      nameInputRef.current?.focus();
    } else {
      emailInputRef.current?.focus();
    }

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
  const canVerifyEmail = Boolean(
    emailVerificationEnabled && !isOfflineDemo && onSendVerificationCode && onVerifyEmailCode,
  );
  const canResetPassword = Boolean(
    authMode === 'self_hosted' &&
      passwordResetEnabled &&
      !isOfflineDemo &&
      onRequestPasswordResetCode &&
      onResetPasswordWithCode,
  );
  const inVerificationView = canVerifyEmail && localVerificationMode;
  const inResetView = canResetPassword && localResetMode && !inVerificationView;
  const isBusy =
    loading ||
    googleLoading ||
    popupActive ||
    verificationSending ||
    verificationVerifying ||
    passwordResetSending ||
    passwordResetSubmitting;
  const resendCooldownSec = Math.max(0, Math.ceil((resendCooldownUntil - cooldownNow) / 1000));
  const showEmailPassword = emailPasswordEnabled || isOfflineDemo;
  const showGoogleButton = Boolean(
    googleSignInEnabled &&
      !isOfflineDemo &&
      onGoogleSignIn &&
      !preferEmailSignIn &&
      !inVerificationView &&
      !inResetView,
  );

  const setVerifyView = (enabled: boolean) => {
    setLocalVerificationMode(enabled);
    if (enabled) {
      setLocalResetMode(false);
      setResetNewPassword('');
      onTogglePasswordResetMode?.(false);
    }
    setError(null);
    setOtp('');
    onToggleVerificationMode?.(enabled);
  };

  const setResetView = (enabled: boolean) => {
    setLocalResetMode(enabled);
    if (enabled) {
      setLocalVerificationMode(false);
      onToggleVerificationMode?.(false);
    }
    setError(null);
    setOtp('');
    setResetNewPassword('');
    setShowResetPassword(false);
    onTogglePasswordResetMode?.(enabled);
  };

  const switchMode = (nextMode: 'signin' | 'signup') => {
    if (isBusy || nextMode === mode) return;
    onModeChange(nextMode);
    setPassword(isOfflineDemo ? 'demo-password' : '');
    setOtp('');
    setResetNewPassword('');
    setShowPassword(false);
    setShowResetPassword(false);
    setError(null);
    setLocalVerification(null);
    if (localVerificationMode) {
      setLocalVerificationMode(false);
      onToggleVerificationMode?.(false);
    }
    if (localResetMode) {
      setLocalResetMode(false);
      onTogglePasswordResetMode?.(false);
    }
  };

  const handleRequestResetCode = async () => {
    if (!canResetPassword || !onRequestPasswordResetCode || isBusy || resendCooldownSec > 0) return;
    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setError({
        code: 'MISSING_EMAIL',
        message: 'Enter your email address to receive a password reset code.',
        retryable: false,
      });
      return;
    }
    setError(null);
    const res = await onRequestPasswordResetCode(trimmedEmail);
    if (res.ok) {
      setHasSentResetCode(true);
      setResendCooldownUntil(Date.now() + 60_000);
    } else if (res.retryAfterSeconds && res.retryAfterSeconds > 0) {
      setResendCooldownUntil(Date.now() + res.retryAfterSeconds * 1000);
    }
  };

  const handleResetPassword = async () => {
    if (!canResetPassword || !onResetPasswordWithCode || isBusy) return;
    const trimmedEmail = email.trim();
    const trimmedOtp = otp.trim();
    if (!trimmedEmail) {
      setError({
        code: 'MISSING_EMAIL',
        message: 'Enter your email address.',
        retryable: false,
      });
      return;
    }
    if (!/^[0-9]{4,12}$/.test(trimmedOtp)) {
      setError({
        code: 'INVALID_OTP',
        message: 'Enter the numeric reset code from your email.',
        retryable: false,
      });
      return;
    }
    if (resetNewPassword.length < 8) {
      setError({
        code: 'PASSWORD_TOO_SHORT',
        message: 'Use at least 8 characters for your new password.',
        retryable: false,
      });
      return;
    }
    setError(null);
    const res = await onResetPasswordWithCode(trimmedEmail, trimmedOtp, resetNewPassword);
    if (res.ok) {
      setOtp('');
      setResetNewPassword('');
      setShowResetPassword(false);
      setLocalResetMode(false);
    } else if (res.retryAfterSeconds && res.retryAfterSeconds > 0) {
      setResendCooldownUntil(Date.now() + res.retryAfterSeconds * 1000);
    }
  };

  const handleSendCode = async () => {
    if (!canVerifyEmail || !onSendVerificationCode || isBusy || resendCooldownSec > 0) return;
    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setError({
        code: 'MISSING_EMAIL',
        message: 'Enter your email address to receive a verification code.',
        retryable: false,
      });
      return;
    }
    setError(null);
    const res = await onSendVerificationCode(trimmedEmail);
    if (res.ok) {
      setHasSentCode(true);
      setResendCooldownUntil(Date.now() + 60_000);
    } else if (res.retryAfterSeconds && res.retryAfterSeconds > 0) {
      setResendCooldownUntil(Date.now() + res.retryAfterSeconds * 1000);
    }
  };

  const handleVerifyCode = async () => {
    if (!canVerifyEmail || !onVerifyEmailCode || isBusy) return;
    const trimmedEmail = email.trim();
    const trimmedOtp = otp.trim();
    if (!trimmedEmail) {
      setError({
        code: 'MISSING_EMAIL',
        message: 'Enter your email address.',
        retryable: false,
      });
      return;
    }
    if (!/^[0-9]{4,12}$/.test(trimmedOtp)) {
      setError({
        code: 'INVALID_OTP',
        message: 'Enter the numeric verification code from your email.',
        retryable: false,
      });
      return;
    }
    setError(null);
    const res = await onVerifyEmailCode(trimmedEmail, trimmedOtp);
    if (res.ok) {
      setOtp('');
      setLocalVerificationMode(false);
      setLocalVerification(null);
    } else if (res.retryAfterSeconds && res.retryAfterSeconds > 0) {
      setResendCooldownUntil(Date.now() + res.retryAfterSeconds * 1000);
    }
  };

  const handleGoogleClick = async (replacePopup = false) => {
    if (!showGoogleButton || !onGoogleSignIn) return;
    const restartPending = replacePopup && popupWaiting && slowStart;
    const blockedByOtherWork =
      loading ||
      (googleLoading && !restartPending) ||
      popupVerifying ||
      (popupWaiting && !replacePopup) ||
      verificationSending ||
      verificationVerifying ||
      passwordResetSending ||
      passwordResetSubmitting ||
      submittingRef.current ||
      (googlePendingRef.current && !restartPending) ||
      retryDelayed ||
      Boolean(error?.credentialsAccepted);
    if (blockedByOtherWork) {
      return;
    }
    setError(null);
    setLocalVerification(null);
    const currentRequest = ++googleRequest.current;
    setSlowStart(false);
    googlePendingRef.current = true;
    setGoogleLoading(true);
    try {
      const result = await onGoogleSignIn(replacePopup ? { replacePopup: true } : undefined);
      if (currentRequest !== googleRequest.current) return;
      if (result.ok && result.redirecting) {
        return;
      }
      googlePendingRef.current = false;
      setGoogleLoading(false);
      if (result.error) {
        setError({ ...result.error, fromGoogle: true });
      }
    } catch {
      if (currentRequest !== googleRequest.current) return;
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
    let validatedName: string | undefined;
    if (isSignup) {
      const checkedName = validateDisplayNameInput(name);
      if (!checkedName.ok) {
        setError({
          code: 'INVALID_NAME',
          message: checkedName.message,
          retryable: false,
        });
        nameInputRef.current?.focus();
        return;
      }
      validatedName = checkedName.value;
    }

    submittingRef.current = true;
    setLoading(true);
    try {
      const result = await onSubmit(trimmedEmail, password, mode, validatedName);
      if (result.ok) {
        return;
      }
      if (result.verificationMessage) {
        setLocalVerification(result.verificationMessage);
        setPassword('');
        if (canVerifyEmail) {
          setLocalVerificationMode(true);
        }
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
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() => void handleGoogleClick()}
                  onPointerEnter={(event) => {
                    if (event.isTrusted && event.pointerType === 'mouse' && !isBusy && !retryDelayed && !error) {
                      onGoogleIntent?.();
                    }
                  }}
                  onFocus={(event) => {
                    if (event.isTrusted && event.currentTarget.matches(':focus-visible') && !isBusy && !retryDelayed && !error) {
                      onGoogleIntent?.();
                    }
                  }}
                  disabled={isBusy || retryDelayed || Boolean(error?.credentialsAccepted)}
                  aria-busy={googleLoading || popupActive}
                  className="w-full h-10 px-4 inline-flex items-center justify-center gap-2.5 rounded-full text-sm font-medium bg-white text-[#1F1F1F] border border-[#747775] hover:bg-[#F8F9FA] active:bg-[#EEEEEE] dark:bg-[#131314] dark:text-[#FFFFFF] dark:border-[#8E918F] dark:hover:bg-[#303134] dark:active:bg-[#3C4043] transition-colors disabled:opacity-60 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
                >
                  <GoogleLogo />
                  <span>
                    {popupWaiting
                      ? 'Waiting for Google sign-in…'
                      : popupVerifying
                        ? 'Completing sign-in…'
                        : googleLoading
                          ? 'Redirecting to Google…'
                          : 'Continue with Google'}
                  </span>
                </button>
                {popupWaiting && (
                  <div className="relative">
                    <Squircle
                      radius={13}
                      surface="accent"
                      role="status"
                      aria-live="polite"
                      className="px-3.5 py-2.5 text-xs text-[#5F3C0B] dark:text-[#F6DFB7] bg-[#E2A44D]/12 leading-relaxed space-y-2"
                    >
                      <p>
                        {googleLoading
                          ? slowStart
                            ? 'Still connecting. You can wait or restart Google sign-in.'
                            : 'Connecting to Google…'
                          : googlePopupState.connectionSlow
                            ? 'AURA is slow to respond. Check your connection and leave the Google window open while sign-in finishes.'
                            : googlePopupState.popupClosedHint
                              ? 'Closed the Google window? Try again, or cancel to use your email and password.'
                              : 'Complete sign-in in the Google window to continue.'}
                      </p>
                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          hidden={googleLoading && !slowStart}
                          onClick={() => void handleGoogleClick(true)}
                          className="font-semibold underline underline-offset-2 hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
                        >
                          Try again
                        </button>
                        {onCancelGoogleSignIn && (
                          <button
                            type="button"
                            onClick={onCancelGoogleSignIn}
                            className="font-medium underline underline-offset-2 hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
                          >
                            Cancel
                          </button>
                        )}
                      </div>
                    </Squircle>
                  </div>
                )}
                {popupVerifying && (
                  <p
                    role="status"
                    aria-live="polite"
                    className="px-1 text-xs text-[#52525B] dark:text-[#A1A1AA]"
                  >
                    Verifying your account…
                  </p>
                )}
                {googlePopupNotice && !popupActive && (
                  <div className="relative">
                    <Squircle
                      radius={13}
                      surface={googlePopupNotice.kind === 'error' ? 'danger' : 'accent'}
                      role={googlePopupNotice.kind === 'error' ? 'alert' : 'status'}
                      aria-live="polite"
                      className={`px-3.5 py-2.5 text-xs leading-relaxed ${
                        googlePopupNotice.kind === 'error'
                          ? 'text-red-700 dark:text-red-300 bg-red-500/10'
                          : 'text-[#7C4D0E] dark:text-[#F6C87E] bg-[#E2A44D]/12'
                      }`}
                    >
                      <p>{googlePopupNotice.message}</p>
                    </Squircle>
                  </div>
                )}
                <details className="group text-[11px] text-[#52525B] dark:text-[#9CA3AF]">
                  <summary className="cursor-pointer list-none inline-flex items-center gap-1 font-medium text-[#71717A] dark:text-[#9CA3AF] hover:text-[#141518] dark:hover:text-[#F4F4F5] transition-colors select-none rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A] [&::-webkit-details-marker]:hidden">
                    <span className="underline underline-offset-2">Use another Google account</span>
                  </summary>
                  <p className="mt-1.5 px-3 py-2 rounded-lg bg-[#F4F3EF] dark:bg-[#121215] border border-black/[0.06] dark:border-white/[0.08] leading-relaxed">
                    {authMode === 'self_hosted'
                      ? 'Google will open its account chooser so you can select or switch accounts directly.'
                      : 'Google may automatically reuse the account currently signed in to this browser. To sign in with a different Google account, open AURA in a private window or another browser profile.'}
                  </p>
                </details>
                {showEmailPassword && (
                  <div className="relative flex items-center py-0.5" aria-hidden="true">
                    <div className="flex-1 border-t border-black/[0.08] dark:border-white/[0.1]" />
                    <span className="px-3 text-[11px] uppercase tracking-wider text-[#71717A] dark:text-[#9CA3AF]">
                      or
                    </span>
                    <div className="flex-1 border-t border-black/[0.08] dark:border-white/[0.1]" />
                  </div>
                )}
              </div>
            )}

            {!showEmailPassword && (
              <p className="text-xs text-[#71717A] dark:text-[#9CA3AF] leading-relaxed px-1">
                This preview environment uses Google sign-in only because no email verification sender is configured.
              </p>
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
                    Once signed in, we’ll guide you through setting up Google sign-in right away. To choose a different Google account, open AURA in a private window or another browser profile.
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

            {verificationNotice && (
              <div className="relative">
                <Squircle
                  radius={13}
                  surface={
                    verificationNotice.kind === 'error'
                      ? 'danger'
                      : verificationNotice.kind === 'verified'
                        ? 'card'
                        : 'accent'
                  }
                  role={verificationNotice.kind === 'error' ? 'alert' : 'status'}
                  aria-live="polite"
                  className={`px-3.5 py-2.5 text-xs leading-relaxed ${
                    verificationNotice.kind === 'error'
                      ? 'text-red-700 dark:text-red-300 bg-red-500/10'
                      : verificationNotice.kind === 'verified'
                        ? 'text-emerald-800 dark:text-emerald-200 bg-emerald-500/10'
                        : 'text-[#7C4D0E] dark:text-[#F6C87E] bg-[#E2A44D]/12'
                  }`}
                >
                  <p>{verificationNotice.message}</p>
                </Squircle>
              </div>
            )}

            {passwordResetNotice && (
              <div className="relative">
                <Squircle
                  radius={13}
                  surface={
                    passwordResetNotice.kind === 'error'
                      ? 'danger'
                      : passwordResetNotice.kind === 'verified'
                        ? 'card'
                        : 'accent'
                  }
                  role={passwordResetNotice.kind === 'error' ? 'alert' : 'status'}
                  aria-live="polite"
                  className={`px-3.5 py-2.5 text-xs leading-relaxed ${
                    passwordResetNotice.kind === 'error'
                      ? 'text-red-700 dark:text-red-300 bg-red-500/10'
                      : passwordResetNotice.kind === 'verified'
                        ? 'text-emerald-800 dark:text-emerald-200 bg-emerald-500/10'
                        : 'text-[#7C4D0E] dark:text-[#F6C87E] bg-[#E2A44D]/12'
                  }`}
                >
                  <p>{passwordResetNotice.message}</p>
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
                  {showEmailPassword && !inVerificationView && !inResetView && (
                    <button
                      type="button"
                      onClick={() => switchMode('signin')}
                      className="font-semibold underline underline-offset-2 hover:opacity-80"
                    >
                      Sign in
                    </button>
                  )}
                </Squircle>
              </div>
            )}

            {showEmailPassword && isSignup && !inVerificationView && !inResetView && (
            <div className="space-y-1.5">
              <label
                htmlFor="aura-auth-name"
                className="block text-xs font-medium text-[#3F3F46] dark:text-[#D4D4D8]"
              >
                Your name
              </label>
              <input
                ref={nameInputRef}
                id="aura-auth-name"
                name="name"
                type="text"
                autoComplete="name"
                required
                maxLength={DISPLAY_NAME_MAX_LENGTH}
                disabled={googleLoading || popupActive || verificationVerifying}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Ananya Sen"
                className="w-full px-3.5 py-2.5 text-sm bg-[#F8F7F4] dark:bg-black text-[#141518] dark:text-[#F4F4F5] border border-black/10 dark:border-white/12 rounded-xl focus:outline-none focus:border-[#D4943A] focus:ring-2 focus:ring-[#D4943A]/20 transition-all"
              />
            </div>
            )}

            {showEmailPassword && (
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
                disabled={googleLoading || popupActive || verificationVerifying}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@university.edu"
                className="w-full px-3.5 py-2.5 text-sm bg-[#F8F7F4] dark:bg-black text-[#141518] dark:text-[#F4F4F5] border border-black/10 dark:border-white/12 rounded-xl focus:outline-none focus:border-[#D4943A] focus:ring-2 focus:ring-[#D4943A]/20 transition-all"
              />
            </div>
            )}

            {showEmailPassword && (inVerificationView ? (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[#3F3F46] dark:text-[#D4D4D8]">
                    <MailCheck className="w-3.5 h-3.5 text-[#D4943A]" aria-hidden="true" />
                    Email verification code
                  </span>
                  <button
                    type="button"
                    disabled={isBusy || resendCooldownSec > 0}
                    onClick={() => void handleSendCode()}
                    className="font-semibold text-[#A66A14] dark:text-[#E2A44D] hover:underline disabled:opacity-50"
                  >
                    {verificationSending
                      ? 'Sending…'
                      : resendCooldownSec > 0
                        ? `Resend in ${resendCooldownSec}s`
                        : hasSentCode
                          ? 'Resend code'
                          : 'Send verification code'}
                  </button>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="aura-auth-otp" className="sr-only">
                    Verification code
                  </label>
                  <input
                    id="aura-auth-otp"
                    name="otp"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={12}
                    disabled={verificationVerifying}
                    value={otp}
                    onChange={(e) => setOtp(e.target.value.replace(/[^0-9]/g, ''))}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleVerifyCode();
                      }
                    }}
                    placeholder="Enter 6-digit code"
                    className="w-full px-3.5 py-2.5 text-sm font-mono tracking-widest bg-[#F8F7F4] dark:bg-black text-[#141518] dark:text-[#F4F4F5] border border-black/10 dark:border-white/12 rounded-xl focus:outline-none focus:border-[#D4943A] focus:ring-2 focus:ring-[#D4943A]/20 transition-all"
                  />
                  <p className="text-[11px] text-[#71717A] dark:text-[#9CA3AF]">
                    Codes expire after 5 minutes. Check your spam folder if you don’t see it.
                  </p>
                </div>

                <div className="relative pt-1">
                  <Squircle
                    as="button"
                    radius={12}
                    surface="solid"
                    type="button"
                    onClick={() => void handleVerifyCode()}
                    disabled={isBusy}
                    className="w-full py-2.5 px-4 text-sm font-semibold text-white dark:text-[#111215] bg-[#141518] dark:bg-[#E2A44D] hover:bg-[#27272A] dark:hover:bg-[#EBB364] transition-colors disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
                  >
                    {verificationVerifying ? 'Verifying…' : 'Verify email'}
                  </Squircle>
                </div>

                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => setVerifyView(false)}
                  className="w-full text-center text-xs font-medium text-[#52525B] dark:text-[#A1A1AA] hover:text-[#141518] dark:hover:text-white transition-colors"
                >
                  Back to sign in
                </button>
              </div>
            ) : inResetView ? (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[#3F3F46] dark:text-[#D4D4D8]">
                    <MailCheck className="w-3.5 h-3.5 text-[#D4943A]" aria-hidden="true" />
                    Reset password code
                  </span>
                  <button
                    type="button"
                    disabled={isBusy || resendCooldownSec > 0}
                    onClick={() => void handleRequestResetCode()}
                    className="font-semibold text-[#A66A14] dark:text-[#E2A44D] hover:underline disabled:opacity-50"
                  >
                    {passwordResetSending
                      ? 'Sending…'
                      : resendCooldownSec > 0
                        ? `Resend in ${resendCooldownSec}s`
                        : hasSentResetCode
                          ? 'Resend reset code'
                          : 'Send reset code'}
                  </button>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="aura-auth-reset-otp" className="sr-only">
                    Password reset code
                  </label>
                  <input
                    id="aura-auth-reset-otp"
                    name="otp"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={12}
                    disabled={passwordResetSubmitting}
                    value={otp}
                    onChange={(e) => setOtp(e.target.value.replace(/[^0-9]/g, ''))}
                    placeholder="Enter 6-digit reset code"
                    className="w-full px-3.5 py-2.5 text-sm font-mono tracking-widest bg-[#F8F7F4] dark:bg-black text-[#141518] dark:text-[#F4F4F5] border border-black/10 dark:border-white/12 rounded-xl focus:outline-none focus:border-[#D4943A] focus:ring-2 focus:ring-[#D4943A]/20 transition-all"
                  />
                  <p className="text-[11px] text-[#71717A] dark:text-[#9CA3AF]">
                    Codes expire after 5 minutes. Resetting signs out existing sessions.
                  </p>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="aura-auth-reset-password"
                      className="block text-xs font-medium text-[#3F3F46] dark:text-[#D4D4D8]"
                    >
                      New password
                    </label>
                    <span className="text-[11px] text-[#71717A] dark:text-[#9CA3AF]">
                      At least 8 characters
                    </span>
                  </div>
                  <div className="relative">
                    <input
                      id="aura-auth-reset-password"
                      name="newPassword"
                      type={showResetPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      minLength={8}
                      maxLength={128}
                      disabled={passwordResetSubmitting}
                      value={resetNewPassword}
                      onChange={(e) => setResetNewPassword(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void handleResetPassword();
                        }
                      }}
                      className="w-full pl-3.5 pr-10 py-2.5 text-sm bg-[#F8F7F4] dark:bg-black text-[#141518] dark:text-[#F4F4F5] border border-black/10 dark:border-white/12 rounded-xl focus:outline-none focus:border-[#D4943A] focus:ring-2 focus:ring-[#D4943A]/20 transition-all"
                    />
                    <button
                      type="button"
                      onClick={() => setShowResetPassword((prev) => !prev)}
                      aria-label={showResetPassword ? 'Hide password' : 'Show password'}
                      aria-pressed={showResetPassword}
                      className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-[#71717A] hover:text-[#141518] dark:hover:text-white transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
                    >
                      {showResetPassword ? (
                        <EyeOff className="w-4 h-4" aria-hidden="true" />
                      ) : (
                        <Eye className="w-4 h-4" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>

                <div className="relative pt-1">
                  <Squircle
                    as="button"
                    radius={12}
                    surface="solid"
                    type="button"
                    onClick={() => void handleResetPassword()}
                    disabled={isBusy}
                    className="w-full py-2.5 px-4 text-sm font-semibold text-white dark:text-[#111215] bg-[#141518] dark:bg-[#E2A44D] hover:bg-[#27272A] dark:hover:bg-[#EBB364] transition-colors disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
                  >
                    {passwordResetSubmitting ? 'Resetting…' : 'Reset password'}
                  </Squircle>
                </div>

                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => setResetView(false)}
                  className="w-full text-center text-xs font-medium text-[#52525B] dark:text-[#A1A1AA] hover:text-[#141518] dark:hover:text-white transition-colors"
                >
                  Back to sign in
                </button>
              </div>
            ) : (
            <>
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
                  disabled={googleLoading || popupActive}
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
              {(canVerifyEmail || canResetPassword) && !isSignup && (
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  {canResetPassword ? (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => setResetView(true)}
                      className="text-[11px] font-medium text-[#71717A] dark:text-[#9CA3AF] hover:text-[#A66A14] dark:hover:text-[#E2A44D] transition-colors"
                    >
                      Forgot password?
                    </button>
                  ) : (
                    <span />
                  )}
                  {canVerifyEmail && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => setVerifyView(true)}
                      className="text-[11px] font-medium text-[#71717A] dark:text-[#9CA3AF] hover:text-[#A66A14] dark:hover:text-[#E2A44D] transition-colors"
                    >
                      Need to verify your email?
                    </button>
                  )}
                </div>
              )}
            </div>
            </>
            ))}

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
                  {showGoogleButton &&
                    error.fromGoogle &&
                    error.retryable &&
                    (error.code === 'AUTH_TIMEOUT' || error.code === 'POPUP_CLOSED') &&
                    !isBusy &&
                    !retryDelayed && (
                      <button
                        type="button"
                        onClick={() => void handleGoogleClick()}
                        className="font-semibold underline underline-offset-2 text-red-800 dark:text-red-200 hover:opacity-80"
                      >
                        Try Google again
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

            {showEmailPassword && !inVerificationView && !inResetView && (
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
            )}
          </form>
        </Squircle>
      </motion.div>
    </div>
  );
}
