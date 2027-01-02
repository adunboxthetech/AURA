import { ShieldCheck, X } from 'lucide-react';
import { Squircle } from './Squircle';

interface PrivacyBannerProps {
  offline: boolean;
  onDismiss: () => void;
}

export function PrivacyBanner({ onDismiss, offline }: PrivacyBannerProps) {
  return (
    <div className="mx-3 sm:mx-5 mb-2 shrink-0 relative z-30">
      <Squircle
        as="div"
        radius={14}
        surface="card"
        role="region"
        aria-label="Data handling and privacy disclosure"
        className="bg-white/75 dark:bg-[#050505] px-3.5 py-2 flex items-center justify-between gap-3 text-xs text-[#52525B] dark:text-[#9CA3AF]"
      >
      <div className="flex items-center gap-2.5 min-w-0">
        <ShieldCheck
          className="w-3.5 h-3.5 text-[#A66A14] dark:text-[#E2A44D] shrink-0"
          aria-hidden="true"
        />
        {offline ? (
          <p>Offline demo. Simulated accounts, documents and answers stay in this browser. Use sample data only.</p>
        ) : (
          <details className="leading-snug">
            <summary className="cursor-pointer font-medium text-zinc-800 dark:text-zinc-200">
              Your PDFs stay private. Auto can send your question to web search.
            </summary>
            <p className="mt-1 max-w-3xl">
              Uploaded files use private cloud storage. Google may process extracted text and queries for search.
              Groq or Gemini receives your question and selected excerpts. When review is enabled, Gemini checks
              answers against cited passages. Follow-ups can include recent questions. Auto and Web only
              can send the current question to Tavily, never your PDF excerpts or conversation history.
              Choose PDFs only to turn off web search. Keep secrets out of questions.
            </p>
          </details>
        )}
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss privacy disclosure"
        className="p-1 text-[#71717A] hover:text-[#18181B] dark:hover:text-white rounded-lg transition-colors shrink-0"
      >
        <X className="w-3.5 h-3.5" aria-hidden="true" />
      </button>
      </Squircle>
    </div>
  );
}
