import { ChevronDown, Files, Globe, Layers } from 'lucide-react';
import type { SearchMode } from '../types/contracts';

const modes = {
  auto: { label: 'Auto', title: 'Web first and selected PDFs', icon: Layers },
  local: { label: 'PDFs only', title: 'Selected PDFs without web search', icon: Files },
  web: { label: 'Web only', title: 'Web search without your PDFs', icon: Globe },
};

export function SearchModePicker({ mode, onChange }: {
  mode: SearchMode;
  onChange: (mode: SearchMode) => void;
}) {
  const { icon: Icon, label, title } = modes[mode];
  return (
    <label title={title} className="relative inline-flex h-8 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-zinc-700 bg-black/[.045] hover:bg-black/[.08] dark:bg-white/[.08] dark:text-zinc-200 dark:hover:bg-white/[.12] focus-within:ring-2 focus-within:ring-[#D4943A]">
      <Icon className="size-3.5" aria-hidden />
      <span aria-hidden>{label}</span>
      <ChevronDown className="size-3" aria-hidden />
      <select
        aria-label="Answer sources"
        value={mode}
        onChange={event => onChange(event.target.value as SearchMode)}
        className="absolute inset-0 w-full cursor-pointer opacity-0"
      >
        <option value="auto">Auto · Web + selected PDFs</option>
        <option value="local">PDFs only</option>
        <option value="web">Web only</option>
      </select>
    </label>
  );
}
