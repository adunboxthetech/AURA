import { ShieldCheck, X } from 'lucide-react';
import { Squircle } from './Squircle';

interface PrivacyBannerProps {
  onDismiss: () => void;
}

export function PrivacyBanner({ onDismiss }: PrivacyBannerProps) {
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
        <p className="leading-snug">
          <span className="font-medium text-[#18181B] dark:text-[#E4E4E7]">
            Privacy
          </span>{' '}
          Uploaded PDFs are stored in private cloud object storage, embeddings use a
          hosted provider, and Q&amp;A sends only your question plus selected excerpts
          to the LLM. Optional Web Search sends only your standalone question to the
          search provider. Uploaded PDFs stay private.
        </p>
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
