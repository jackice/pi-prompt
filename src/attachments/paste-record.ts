import { basename } from "node:path";

import {
  PASTE_FILE_MAX_BYTES,
  isSafePastePath,
  parsePasteReference,
  serializePasteReference,
  validPasteId,
} from "./paste-file.ts";
import type { AttachmentSnapshot, DraftAttachment } from "./store.ts";

export const PASTE_CUSTOM_TYPE = "pi-prompt.pastes";

export interface PasteFileItemV1 {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly lines: number;
  readonly reference: string;
}

export interface PasteAttachmentEntryV1 {
  readonly version: 1;
  readonly userEntryId: string;
  readonly files: readonly PasteFileItemV1[];
}

export interface BuildPasteAttachmentInput {
  readonly userEntryId: string;
  readonly snapshot: AttachmentSnapshot;
  readonly drafts: readonly DraftAttachment[];
  readonly finalContent: unknown;
}

const SAFE_USER_ENTRY_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
export const PASTE_ENTRY_MAX_BYTES = 64 * 1024;
const MAX_ENTRY_BYTES = PASTE_ENTRY_MAX_BYTES;
const MAX_FILES = 32;
const MAX_USER_ENTRY_ID_BYTES = 128;
const MAX_TITLE_BYTES = 256;
const MAX_LINES = 16 * 1024 * 1024;
const PASTE_STORE_PATH = /(?:^|[\\/])attachments[\\/]pastes[\\/][0-9a-f]{64}[\\/][0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.md$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function validTitle(value: unknown): value is string {
  if (typeof value !== "string" || value.trim().length === 0) return false;
  if (Buffer.byteLength(value, "utf8") > MAX_TITLE_BYTES) return false;
  return !CONTROL.test(value) && !BIDI.test(value);
}

function validItem(value: unknown): PasteFileItemV1 | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (!hasOnlyKeys(value, ["id", "path", "title", "sha256", "bytes", "lines", "reference"])) return undefined;
  if (!validPasteId(value.id)) return undefined;
  if (!isSafePastePath(value.path) || basename(value.path) !== `${value.id}.md`) return undefined;
  if (!PASTE_STORE_PATH.test(value.path)) return undefined;
  if (!validTitle(value.title)) return undefined;
  if (typeof value.sha256 !== "string" || !SHA256.test(value.sha256)) return undefined;
  if (typeof value.bytes !== "number" || !Number.isSafeInteger(value.bytes) ||
      value.bytes < 1 || value.bytes > PASTE_FILE_MAX_BYTES) return undefined;
  if (typeof value.lines !== "number" || !Number.isSafeInteger(value.lines) ||
      value.lines < 1 || value.lines > MAX_LINES) return undefined;
  if (typeof value.reference !== "string") return undefined;
  const parsed = parsePasteReference(value.reference);
  if (!parsed || parsed.id !== value.id || parsed.path !== value.path) return undefined;
  try {
    if (serializePasteReference(value.id, value.path) !== value.reference) return undefined;
  } catch {
    return undefined;
  }
  return {
    id: value.id,
    path: value.path,
    title: value.title,
    sha256: value.sha256,
    bytes: value.bytes,
    lines: value.lines,
    reference: value.reference,
  };
}

export function isPasteAttachmentEntry(value: unknown): value is PasteAttachmentEntryV1 {
  if (!isPlainRecord(value)) return false;
  if (!hasOnlyKeys(value, ["version", "userEntryId", "files"])) return false;
  if (value.version !== 1) return false;
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_ENTRY_BYTES) return false;
  if (typeof value.userEntryId !== "string" || !SAFE_USER_ENTRY_ID.test(value.userEntryId)) return false;
  if (!Array.isArray(value.files) || value.files.length === 0 || value.files.length > MAX_FILES) return false;
  const ids = new Set<string>();
  const paths = new Set<string>();
  for (const raw of value.files) {
    const item = validItem(raw);
    if (!item) return false;
    if (ids.has(item.id) || paths.has(item.path)) return false;
    ids.add(item.id);
    paths.add(item.path);
  }
  return true;
}

function finalTextBlocks(content: unknown): readonly string[] | undefined {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return undefined;
  const blocks: string[] = [];
  for (const block of content) {
    if (!isPlainRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") blocks.push(block.text);
  }
  return blocks;
}

export function pasteAttachmentEntryBytes(
  files: readonly PasteFileItemV1[],
  userEntryId = "x".repeat(MAX_USER_ENTRY_ID_BYTES),
): number {
  return Buffer.byteLength(JSON.stringify({ version: 1, userEntryId, files }), "utf8");
}

export function buildPasteAttachmentEntry(input: BuildPasteAttachmentInput): PasteAttachmentEntryV1 | undefined {
  if (!SAFE_USER_ENTRY_ID.test(input.userEntryId)) return undefined;
  const fileIds = input.snapshot.fileIds ?? [];
  if (fileIds.length === 0 || fileIds.length > MAX_FILES) return undefined;
  const blocks = finalTextBlocks(input.finalContent);
  if (blocks === undefined) return undefined;
  const draftById = new Map(input.drafts.map((item) => [item.id, item] as const));
  const seen = new Set<string>();
  const files: PasteFileItemV1[] = [];
  for (const id of fileIds) {
    if (seen.has(id)) return undefined;
    seen.add(id);
    const draft = draftById.get(id);
    if (!draft || draft.kind !== "text-file" || (draft.status !== "ready" && draft.status !== "reserved")) return undefined;
    if (!draft.path || !draft.sha256 || !draft.title || !draft.reference) return undefined;
    if (!Number.isSafeInteger(draft.bytes) || !Number.isSafeInteger(draft.lines)) return undefined;
    const item = validItem({
      id: draft.id,
      path: draft.path,
      title: draft.title,
      sha256: draft.sha256,
      bytes: draft.bytes,
      lines: draft.lines,
      reference: draft.reference,
    });
    if (!item) return undefined;
    if (!blocks.some((block) => block.includes(item.reference))) return undefined;
    files.push(item);
  }
  const entry: PasteAttachmentEntryV1 = { version: 1, userEntryId: input.userEntryId, files };
  if (Buffer.byteLength(JSON.stringify(entry), "utf8") > MAX_ENTRY_BYTES) return undefined;
  return entry;
}
