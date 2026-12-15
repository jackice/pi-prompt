export interface PredictionDraft {
  candidate: string | null;
  draft: string;
  cursorAtEnd: boolean;
  hasSelection: boolean;
  autocompleteOpen: boolean;
}

export function matchPredictionDraft(input: PredictionDraft): string | undefined {
  const { candidate, draft } = input;
  if (!candidate || !input.cursorAtEnd || input.hasSelection || input.autocompleteOpen ||
      draft.includes("\n") || draft.length >= candidate.length || !candidate.startsWith(draft)) return undefined;
  const next = candidate.charCodeAt(draft.length);
  if (next >= 0xdc00 && next <= 0xdfff) return undefined;
  return candidate.slice(draft.length);
}
