interface PredictionAnchorEntry {
  id: string;
  parentId: string | null;
  type: string;
  customType?: unknown;
  data?: unknown;
}

interface PredictionAnchorInput {
  leafId: string | null;
  assistantEntryId: string;
  getEntry: (id: string) => PredictionAnchorEntry | undefined;
}

interface PredictionAnchor {
  leafId: string;
  assistantEntryId: string;
  metadataVisits: 0 | 1;
}

export function resolvePredictionAnchor(
  { leafId, assistantEntryId, getEntry }: PredictionAnchorInput,
): PredictionAnchor | undefined {
  if (!leafId || !assistantEntryId) return undefined;
  if (leafId === assistantEntryId) {
    return { leafId, assistantEntryId, metadataVisits: 0 };
  }

  const entry = getEntry(leafId);
  if (
    !entry ||
    entry.id !== leafId ||
    entry.type !== "custom" ||
    entry.customType !== "jackice.message-metrics.v1" ||
    entry.parentId !== assistantEntryId
  ) return undefined;

  const data = entry.data;
  if (
    typeof data !== "object" ||
    data === null ||
    Array.isArray(data) ||
    !("version" in data) ||
    data.version !== 1 ||
    !("messageEntryId" in data) ||
    data.messageEntryId !== assistantEntryId
  ) return undefined;

  return { leafId, assistantEntryId, metadataVisits: 1 };
}
