import { createHash } from "node:crypto";

import type { AttachmentSnapshot, DraftAttachment } from "./store.ts";

export type MediaMimeType = "image/png" | "image/jpeg" | "image/webp";

export interface MediaAttachmentVideoV1 {
  durationSeconds: number;
  frameCount: number;
}

export interface MediaAttachmentItemV1 {
  imageIndex: number;
  kind: "image" | "video";
  title: string;
  mimeType: MediaMimeType;
  imageSha256: string;
  width: number;
  height: number;
  video?: MediaAttachmentVideoV1;
}

export interface MediaAttachmentEntryV1 {
  version: 1;
  userEntryId: string;
  attachments: MediaAttachmentItemV1[];
}

const SHA256 = /^[0-9a-f]{64}$/;

export function isMediaAttachmentEntry(value: unknown): value is MediaAttachmentEntryV1 {
  if (!isPlainRecord(value)) return false;
  if (value.version !== 1) return false;
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_ENTRY_BYTES) return false;
  if (typeof value.userEntryId !== "string" || !SAFE_USER_ENTRY_ID.test(value.userEntryId)) return false;
  if (!Array.isArray(value.attachments) || value.attachments.length === 0 || value.attachments.length > MAX_ATTACHMENTS) {
    return false;
  }
  const indexes = new Set<number>();
  for (const item of value.attachments) {
    if (!isPlainRecord(item)) return false;
    const imageIndex = item.imageIndex;
    if (typeof imageIndex !== "number" || !Number.isSafeInteger(imageIndex) || imageIndex < 0) return false;
    if (indexes.has(imageIndex)) return false;
    indexes.add(imageIndex);
    if (item.kind !== "image" && item.kind !== "video") return false;
    if (!validTitle(item.title)) return false;
    if (!validMime(item.mimeType)) return false;
    if (typeof item.imageSha256 !== "string" || !SHA256.test(item.imageSha256)) return false;
    if (!validDimensions(item.width, item.height)) return false;
    if (item.kind === "video") {
      if (!validVideo(item.video)) return false;
    } else if (item.video !== undefined) {
      return false;
    }
  }
  return true;
}

export interface BuildMediaAttachmentInput {
  userEntryId: string;
  snapshot: AttachmentSnapshot;
  drafts: readonly DraftAttachment[];
  finalContent: unknown;
}

const SAFE_USER_ENTRY_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const MIME_TYPES: Readonly<Record<string, true>> = {
  "image/png": true,
  "image/jpeg": true,
  "image/webp": true,
};
const MAX_ENTRY_BYTES = 16 * 1024;
const MAX_ATTACHMENTS = 8;
const MAX_TITLE_BYTES = 256;
const MAX_EDGE = 8192;
const MAX_PIXELS = 16 * 1024 * 1024;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validMime(value: unknown): value is MediaMimeType {
  return typeof value === "string" && MIME_TYPES[value] === true;
}

function validTitle(value: unknown): value is string {
  if (typeof value !== "string" || value.trim().length === 0) return false;
  if (Buffer.byteLength(value, "utf8") > MAX_TITLE_BYTES) return false;
  return !CONTROL.test(value) && !BIDI.test(value);
}

function validDimensions(width: unknown, height: unknown): boolean {
  if (typeof width !== "number" || typeof height !== "number") return false;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)) return false;
  if (width < 1 || height < 1 || width > MAX_EDGE || height > MAX_EDGE) return false;
  return width * height <= MAX_PIXELS;
}

function validVideo(value: unknown): value is MediaAttachmentVideoV1 {
  if (!isPlainRecord(value)) return false;
  const duration = value.durationSeconds;
  const frames = value.frameCount;
  if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) return false;
  return typeof frames === "number" && Number.isSafeInteger(frames) && frames >= 1 && frames <= 12;
}

function imageDigest(data: string): string | undefined {
  if (data.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 !== 0) return undefined;
  const bytes = Buffer.from(data, "base64");
  if (bytes.length === 0) return undefined;
  return createHash("sha256").update(bytes).digest("hex");
}

function finalImages(content: unknown): Array<{ mimeType: MediaMimeType; imageSha256: string }> | undefined {
  if (!Array.isArray(content)) return undefined;
  const images: Array<{ mimeType: MediaMimeType; imageSha256: string }> = [];
  for (const block of content) {
    if (!isPlainRecord(block) || block.type !== "image") continue;
    if (!validMime(block.mimeType) || typeof block.data !== "string") return undefined;
    const imageSha256 = imageDigest(block.data);
    if (!imageSha256) return undefined;
    images.push({ mimeType: block.mimeType, imageSha256 });
  }
  return images;
}

/**
 * 从不可变提交快照与最终确认的用户内容构造来源证据。
 * 只有扩展快照图片能可靠对应到最终 image block 后缀时才生成记录；否则返回 undefined，由 Sources 保持匿名 fallback。
 */
export function buildMediaAttachmentEntry(input: BuildMediaAttachmentInput): MediaAttachmentEntryV1 | undefined {
  const { userEntryId, snapshot, drafts, finalContent } = input;
  if (!SAFE_USER_ENTRY_ID.test(userEntryId)) return undefined;
  const mediaIds = snapshot.mediaIds ?? snapshot.attachmentIds;
  if (mediaIds.length === 0 || mediaIds.length > MAX_ATTACHMENTS) return undefined;
  if (mediaIds.length !== snapshot.images.length) return undefined;
  const confirmedImages = finalImages(finalContent);
  if (!confirmedImages || confirmedImages.length < snapshot.images.length) return undefined;
  const suffixStart = confirmedImages.length - snapshot.images.length;
  const draftById = new Map(drafts.map((item) => [item.id, item] as const));
  const seen = new Set<string>();
  const attachments: MediaAttachmentItemV1[] = [];

  for (let index = 0; index < snapshot.images.length; index += 1) {
    const image = snapshot.images[index];
    const id = mediaIds[index];
    if (!image || !id || seen.has(id)) return undefined;
    seen.add(id);
    const draft = draftById.get(id);
    if (!draft || (draft.status !== "ready" && draft.status !== "reserved")) return undefined;
    if (!validMime(image.mimeType)) return undefined;
    if (draft.mimeType !== undefined && draft.mimeType !== image.mimeType) return undefined;
    const imageSha256 = imageDigest(image.data);
    if (!imageSha256) return undefined;
    const confirmed = confirmedImages[suffixStart + index];
    if (!confirmed || confirmed.mimeType !== image.mimeType || confirmed.imageSha256 !== imageSha256) return undefined;
    if (!validTitle(draft.name)) return undefined;
    if (!validDimensions(draft.width, draft.height)) return undefined;

    if (draft.kind === "video-contact-sheet") {
      if (!validVideo(draft.video)) return undefined;
      attachments.push({
        imageIndex: suffixStart + index,
        kind: "video",
        title: draft.name,
        mimeType: image.mimeType,
        imageSha256,
        width: draft.width as number,
        height: draft.height as number,
        video: { durationSeconds: draft.video.durationSeconds, frameCount: draft.video.frameCount },
      });
    } else {
      attachments.push({
        imageIndex: suffixStart + index,
        kind: "image",
        title: draft.name,
        mimeType: image.mimeType,
        imageSha256,
        width: draft.width as number,
        height: draft.height as number,
      });
    }
  }

  const entry: MediaAttachmentEntryV1 = { version: 1, userEntryId, attachments };
  if (Buffer.byteLength(JSON.stringify(entry), "utf8") > MAX_ENTRY_BYTES) return undefined;
  return entry;
}
