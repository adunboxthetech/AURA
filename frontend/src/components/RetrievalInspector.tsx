import { useState } from 'react';
import { ChevronDown, ChevronRight, Layers } from 'lucide-react';
import type { RetrievalTraceItem } from '../types/contracts';
import { Squircle } from './Squircle';

interface RetrievalInspectorProps {
  items: RetrievalTraceItem[];
  onInspectChunk?: (item: RetrievalTraceItem) => void;
}

export function RetrievalInspector({
  items,
  onInspectChunk,
}: RetrievalInspectorProps) {
  const [open, setOpen] = useState(false);

  if (!items || items.length === 0) return null;

  return (
    <div className="mt-3 pt-2.5 border-t border-black/[0.06] dark:border-white/[0.06]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="inline-flex items-center gap-1.5 text-xs font-medium text-[#71717A] dark:text-[#9CA3AF] hover:text-[#141518] dark:hover:text-[#F4F4F5] transition-colors"
      >
        {open ? (
          <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
        )}
        <Layers className="w-3.5 h-3.5" aria-hidden="true" />
        <span>Retrieval Inspector</span>
        <span className="font-mono text-[11px] opacity-75 tabular-nums">
          ({items.length} {items.length === 1 ? 'chunk' : 'chunks'})
        </span>
      </button>

      {open && (
        <div className="relative mt-2.5">
          <Squircle
            radius={13}
            surface="card"
            className="overflow-hidden bg-[#F8F7F4] dark:bg-[#050505]"
          >
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-[10.5px] tabular-nums">
              <thead>
                <tr className="border-b border-black/[0.07] dark:border-white/[0.08] text-[#71717A] dark:text-[#8E92A4] bg-black/[0.025] dark:bg-white/[0.02]">
                  <th className="py-1.5 px-2 font-medium whitespace-nowrap">Chunk</th>
                  <th className="py-1.5 px-1.5 font-medium whitespace-nowrap">Source</th>
                  <th className="py-1.5 px-1.5 font-medium text-right whitespace-nowrap">Pg</th>
                  <th className="py-1.5 px-1.5 font-medium text-right whitespace-nowrap">Dense</th>
                  <th className="py-1.5 px-1.5 font-medium text-right whitespace-nowrap">Lex</th>
                  <th className="py-1.5 px-1.5 font-medium text-right whitespace-nowrap">RRF</th>
                  <th className="py-1.5 px-2 font-medium whitespace-nowrap">Method</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-black/[0.05] dark:divide-white/[0.05]">
                {items.map((row) => (
                  <tr
                    key={`${row.chunk_id}-${row.page_start}`}
                    className="hover:bg-black/[0.025] dark:hover:bg-white/[0.03] transition-colors"
                  >
                    <td
                      className="py-1.5 px-2 font-mono text-[#52525B] dark:text-[#9CA3AF] max-w-[74px] truncate"
                      title={row.chunk_id}
                    >
                      {row.chunk_id}
                    </td>
                    <td className="py-1.5 px-1.5 text-[#18181B] dark:text-[#E4E4E7] max-w-[100px] truncate">
                      {onInspectChunk ? (
                        <button
                          type="button"
                          onClick={() => onInspectChunk(row)}
                          className="text-left hover:text-[#A66A14] dark:hover:text-[#E2A44D] hover:underline truncate max-w-full"
                          title={`Jump to ${row.source_name}, page ${row.page_start}`}
                        >
                          {row.source_name}
                        </button>
                      ) : (
                        row.source_name
                      )}
                    </td>
                    <td className="py-1.5 px-1.5 text-right font-mono text-[#52525B] dark:text-[#A1A1AA] whitespace-nowrap">
                      p.{row.page_start}
                    </td>
                    <td className="py-1.5 px-1.5 text-right font-mono text-[#52525B] dark:text-[#A1A1AA] whitespace-nowrap">
                      {row.dense_rank !== null ? `#${row.dense_rank}` : '—'}
                    </td>
                    <td className="py-1.5 px-1.5 text-right font-mono text-[#52525B] dark:text-[#A1A1AA] whitespace-nowrap">
                      {row.lexical_rank !== null ? `#${row.lexical_rank}` : '—'}
                    </td>
                    <td className="py-1.5 px-1.5 text-right font-mono font-medium text-[#141518] dark:text-[#FAFAFA] whitespace-nowrap">
                      {row.rrf_score.toFixed(4)}
                    </td>
                    <td className="py-1.5 px-2 whitespace-nowrap">
                      <span
                        className={`inline-block font-mono text-[10px] px-1.5 py-0.5 rounded-md border ${
                          row.extraction_method === 'ocr'
                            ? 'text-[#8F5B12] dark:text-[#F6C87E] bg-[#E2A44D]/12 border-[#D4943A]/30'
                            : 'text-[#52525B] dark:text-[#9CA3AF] bg-black/[0.04] dark:bg-white/[0.05] border-black/[0.07] dark:border-white/[0.08]'
                        }`}
                      >
                        {row.extraction_method}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </Squircle>
        </div>
      )}
    </div>
  );
}
