import { isMediaAttachmentEntry, type MediaAttachmentEntryV1 } from "./source-record.ts";
import {
  PASTE_CUSTOM_TYPE,
  isPasteAttachmentEntry,
  type PasteAttachmentEntryV1,
} from "./paste-record.ts";

export const ATTACHMENT_CUSTOM_TYPE = "pi-prompt.attachments";

export { PASTE_CUSTOM_TYPE };

export interface EvidenceBranchEntry {
  type: string;
  id: string;
  parentId: string | null;
  customType?: unknown;
  data?: unknown;
  message?: unknown;
}

export interface EvidenceSession {
  getSessionId(): string;
  getBranch(): readonly EvidenceBranchEntry[];
}

export interface EvidencePi {
  appendEntry(customType: string, data: unknown): unknown;
}

export type EvidenceWriteResult =
  | { ok: true }
  | { ok: false; reason: "invalid_entry" | "session_changed" | "user_not_on_branch" | "append_failed" | "postcheck_failed" };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function userEntryOnBranch(branch: readonly EvidenceBranchEntry[], userEntryId: string): boolean {
  return branch.some(
    (entry) =>
      entry.id === userEntryId &&
      entry.type === "message" &&
      isPlainRecord(entry.message) &&
      entry.message.role === "user",
  );
}

function customEntryDescendsFrom(
  branch: readonly EvidenceBranchEntry[],
  customId: string,
  userEntryId: string,
): boolean {
  const byId = new Map(branch.map((entry) => [entry.id, entry] as const));
  const seen = new Set<string>();
  let cursor: string | null | undefined = customId;
  while (cursor && !seen.has(cursor)) {
    if (cursor === userEntryId) return true;
    seen.add(cursor);
    cursor = byId.get(cursor)?.parentId ?? null;
  }
  return false;
}

/**
 * 写入附件证据 custom entry。写入前后均核对 session 与用户消息祖先；任何失败只返回诊断，
 * 不抛出、不重试、不涉及用户消息重发。
 */
function writeEvidenceEntry<T extends { readonly userEntryId: string }>(
  pi: EvidencePi,
  session: EvidenceSession,
  entry: T,
  expectedSessionId: string,
  customType: string,
  validate: (value: unknown) => value is T,
): EvidenceWriteResult {
  if (!validate(entry)) return { ok: false, reason: "invalid_entry" };
  if (session.getSessionId() !== expectedSessionId) return { ok: false, reason: "session_changed" };
  const before = session.getBranch();
  if (!userEntryOnBranch(before, entry.userEntryId)) return { ok: false, reason: "user_not_on_branch" };
  const beforeIds = new Set(before.map((item) => item.id));
  try {
    pi.appendEntry(customType, entry);
  } catch {
    return { ok: false, reason: "append_failed" };
  }
  if (session.getSessionId() !== expectedSessionId) return { ok: false, reason: "session_changed" };
  const after = session.getBranch();
  if (!userEntryOnBranch(after, entry.userEntryId)) return { ok: false, reason: "postcheck_failed" };
  const added = after.filter(
    (item) =>
      !beforeIds.has(item.id) &&
      item.type === "custom" &&
      item.customType === customType &&
      isPlainRecord(item.data) &&
      item.data.userEntryId === entry.userEntryId,
  );
  const matches = added.some((item) => {
    if (!validate(item.data)) return false;
    if (JSON.stringify(item.data) !== JSON.stringify(entry)) return false;
    return customEntryDescendsFrom(after, item.id, entry.userEntryId);
  });
  return matches ? { ok: true } : { ok: false, reason: "postcheck_failed" };
}

export function writeAttachmentEvidence(
  pi: EvidencePi,
  session: EvidenceSession,
  entry: MediaAttachmentEntryV1,
  expectedSessionId: string,
): EvidenceWriteResult {
  return writeEvidenceEntry(pi, session, entry, expectedSessionId, ATTACHMENT_CUSTOM_TYPE, isMediaAttachmentEntry);
}

export function writePasteAttachmentEvidence(
  pi: EvidencePi,
  session: EvidenceSession,
  entry: PasteAttachmentEntryV1,
  expectedSessionId: string,
): EvidenceWriteResult {
  return writeEvidenceEntry(pi, session, entry, expectedSessionId, PASTE_CUSTOM_TYPE, isPasteAttachmentEntry);
}
