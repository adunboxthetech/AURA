import type { QuestionRequestBody, SearchMode, PreferredProvider } from '../types/contracts';

/** The API treats [] as all documents. Never widen an explicit empty selection. */
export function questionBody(
  question: string, mode: SearchMode, selected: string[] | null,
  demo: boolean, conversationId: string | null, preferred: PreferredProvider,
): QuestionRequestBody | null {
  if (mode === 'local' && selected?.length === 0) return null;
  const webOnly = mode === 'web' || selected?.length === 0;
  return {
    question,
    conversation_id: demo ? null : conversationId,
    search_mode: webOnly ? 'web' : mode,
    ...(!webOnly && selected && { selected_source_ids: selected }),
    ...(!demo && { preferred_provider: preferred }),
  };
}
