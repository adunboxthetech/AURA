import { useEffect, useState } from 'react';
import type { VerificationNoticeState } from '../utils/authCoordinator';

export interface EmailVerificationOtpSectionProps {
  id: string;
  email: string | null | undefined;
  verificationSending?: boolean;
  verificationVerifying?: boolean;
  verificationNotice?: VerificationNoticeState | null;
  onSendVerificationCode: (email: string) => Promise<{ ok: boolean; retryAfterSeconds?: number }>;
  onVerifyEmailCode: (email: string, otp: string) => Promise<{ ok: boolean; retryAfterSeconds?: number }>;
  description?: string;
  compact?: boolean;
}

export function EmailVerificationOtpSection({
  id,
  email,
  verificationSending = false,
  verificationVerifying = false,
  verificationNotice = null,
  onSendVerificationCode,
  onVerifyEmailCode,
  description = 'Send a one-time code to confirm your email address.',
  compact = false,
}: EmailVerificationOtpSectionProps) {
  const [otp, setOtp] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [inputError, setInputError] = useState<string | null>(null);

  useEffect(() => {
    if (!email) {
      setOtp('');
      setCodeSent(false);
      setCooldownUntil(0);
      setInputError(null);
    }
  }, [email]);

  useEffect(() => {
    if (cooldownUntil <= Date.now()) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= cooldownUntil) {
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownUntil]);

  const cooldownSec = Math.max(0, Math.ceil((cooldownUntil - now) / 1000));
  const isBusy = verificationSending || verificationVerifying;

  const handleSend = () => {
    if (!email || isBusy || cooldownSec > 0) return;
    setInputError(null);
    void onSendVerificationCode(email).then((res) => {
      if (res.ok) {
        setCodeSent(true);
        setCooldownUntil(Date.now() + 60_000);
      } else if (res.retryAfterSeconds && res.retryAfterSeconds > 0) {
        setCooldownUntil(Date.now() + res.retryAfterSeconds * 1000);
      }
    });
  };

  const handleVerify = () => {
    if (!email || isBusy) return;
    const cleaned = otp.trim();
    if (!/^[0-9]{4,12}$/.test(cleaned)) {
      setInputError('Enter the numeric code from your email.');
      return;
    }
    setInputError(null);
    void onVerifyEmailCode(email, cleaned).then((res) => {
      if (res.ok) {
        setOtp('');
      } else if (res.retryAfterSeconds && res.retryAfterSeconds > 0) {
        setCooldownUntil(Date.now() + res.retryAfterSeconds * 1000);
      }
    });
  };

  return (
    <div className="space-y-2">
      <p className="text-[11px] text-[#7C4D0E] dark:text-[#F6C87E] leading-relaxed">
        {description}
      </p>
      {verificationNotice && (
        <p
          role={verificationNotice.kind === 'error' ? 'alert' : 'status'}
          className={`text-[11px] leading-relaxed ${
            verificationNotice.kind === 'error'
              ? 'text-red-700 dark:text-red-300'
              : verificationNotice.kind === 'verified'
                ? 'text-emerald-700 dark:text-emerald-300'
                : 'text-[#7C4D0E] dark:text-[#F6C87E]'
          }`}
        >
          {verificationNotice.message}
        </p>
      )}
      {inputError && (
        <p role="alert" className="text-[11px] text-red-700 dark:text-red-300">
          {inputError}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={!email || isBusy || cooldownSec > 0}
          onClick={handleSend}
          className="text-xs font-semibold text-[#A66A14] dark:text-[#E2A44D] hover:underline disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
        >
          {verificationSending
            ? 'Sending code…'
            : cooldownSec > 0
              ? `Resend in ${cooldownSec}s`
              : codeSent
                ? 'Resend code'
                : 'Send verification code'}
        </button>
        <span className="text-[10px] text-[#71717A] dark:text-[#9CA3AF]">
          Expires in 5 minutes
        </span>
      </div>
      <div className={`flex items-center gap-1.5 ${compact ? '' : 'max-w-[260px]'}`}>
        <label htmlFor={id} className="sr-only">
          Verification code
        </label>
        <input
          id={id}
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
              handleVerify();
            }
          }}
          placeholder="6-digit code"
          className="flex-1 min-w-0 h-8 px-2.5 text-xs font-mono tracking-wider bg-[#F8F7F4] dark:bg-black text-[#141518] dark:text-[#F4F4F5] border border-black/10 dark:border-white/12 rounded-lg focus:outline-none focus:border-[#D4943A]"
        />
        <button
          type="button"
          disabled={!email || isBusy}
          onClick={handleVerify}
          className="h-8 px-3 rounded-lg text-xs font-semibold text-white dark:text-[#111215] bg-[#141518] dark:bg-[#E2A44D] hover:opacity-90 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
        >
          {verificationVerifying ? '…' : 'Verify'}
        </button>
      </div>
    </div>
  );
}
