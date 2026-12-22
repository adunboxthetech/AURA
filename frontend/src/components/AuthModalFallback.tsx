import { X } from 'lucide-react';
import { Squircle } from './Squircle';

export function AuthModalFallback({ onClose }: { onClose: () => void }) {
  return (
    <div
      className="fixed inset-0 z-50 bg-black/45 dark:bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Welcome to AURA"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="relative w-full max-w-md">
        <Squircle
          radius={22}
          surface="modal"
          className="w-full bg-white dark:bg-[#09090B] p-6 space-y-4"
        >
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-2">
              <h2 className="font-serif text-2xl font-medium tracking-tight text-[#141518] dark:text-[#FAFAFA]">
                Welcome to AURA
              </h2>
              <p className="text-xs text-[#71717A] dark:text-[#9CA3AF]">
                Loading account form…
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close account dialog"
              className="p-1.5 text-[#71717A] hover:text-[#141518] dark:hover:text-white rounded-lg transition-colors"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
          <div className="h-10 rounded-xl bg-black/[0.04] dark:bg-white/[0.06] animate-pulse" />
          <div className="h-10 rounded-xl bg-black/[0.04] dark:bg-white/[0.06] animate-pulse" />
          <div className="h-10 rounded-xl bg-black/[0.06] dark:bg-white/[0.08] animate-pulse" />
        </Squircle>
      </div>
    </div>
  );
}
