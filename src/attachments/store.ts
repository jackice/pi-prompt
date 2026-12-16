import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { isVideoPath } from "./video.ts";

export interface VideoMetadata { durationSeconds: number; frameCount: number }

export interface AttachmentPreviewSource {
  readonly id: string;
  readonly generation: number;
  readonly mimeType: string;
  readonly data: string;
}

export interface PreparedAttachment {
  kind?: "image" | "video-contact-sheet";
  video?: VideoMetadata;
  mimeType: string;
  imageData: string;
  width: number;
  height: number;
}

export interface DraftAttachment {
  readonly id: string;
  ordinal: number;
  kind: "image" | "video-contact-sheet";
  video?: VideoMetadata;
  status: "preparing" | "ready" | "failed" | "reserved";
  name: string;
  generation: number;
  width?: number;
  height?: number;
  mimeType?: string;
  error?: { code: string; message: string; retryable: boolean };
}

export type AttachmentPreparer = (path: string, signal: AbortSignal) => Promise<PreparedAttachment>;

export interface AttachmentSnapshot {
  readonly attachmentIds: readonly string[];
  readonly images: readonly { readonly type: "image"; readonly mimeType: string; readonly data: string }[];
}

const PREPARATION_MESSAGES: Readonly<Record<string, string>> = {
  ATTACHMENT_READ_FAILED: "无法读取图片文件。",
  ATTACHMENT_NOT_FILE: "请选择普通图片文件。",
  ATTACHMENT_TOO_LARGE: "图片文件超过字节限制。",
  ATTACHMENT_INVALID_IMAGE: "图片内容损坏或格式不受支持。",
  ATTACHMENT_DIMENSIONS: "图片尺寸超出安全限制。",
  VIDEO_DISABLED: "视频功能未启用，请显式开启attachments.video.enabled。",
  VIDEO_TOOL_MISSING: "视频工具不可用，请检查FFmpeg和ffprobe。",
  VIDEO_INVALID: "视频无有效视频流或时长，或内容损坏。",
  VIDEO_INSUFFICIENT_FRAMES: "视频可用帧不足，无法生成指定帧数的拼图。",
  VIDEO_LIMIT: "视频大小、时长或尺寸超出安全限制。",
  VIDEO_TIMEOUT: "视频准备超时，请检查文件或调整超时。",
  VIDEO_FAILED: "视频拼图准备失败，请检查文件后重试。",
};

interface Entry {
  draft: DraftAttachment;
  path: string;
  controller: AbortController;
  prepared?: PreparedAttachment;
}

export class AttachmentStore {
  readonly #maxCount: number;
  readonly #prepare: AttachmentPreparer;
  readonly #entries = new Map<string, Entry>();
  readonly #listeners = new Set<() => void>();
  #queue: Entry[] = [];
  #active = 0;
  #activeVideos = 0;
  #ordinal = 0;
  #disposed = false;
  #reserved: AttachmentSnapshot | undefined;

  constructor(options: { maxCount: number; prepare: AttachmentPreparer }) {
    if (!Number.isInteger(options.maxCount) || options.maxCount < 1 || options.maxCount > 8) {
      throw Object.assign(new Error("附件数量限制必须为1至8的整数。"), { code: "ATTACHMENT_LIMIT" });
    }
    this.#maxCount = options.maxCount;
    this.#prepare = options.prepare;
  }

  list(): readonly DraftAttachment[] {
    // 仅复制显示元数据，路径与唯一图片引用从不进入公开列表。
    return Object.freeze(Array.from(this.#entries.values(), ({ draft }) => Object.freeze({
      ...draft,
      ...(draft.error ? { error: Object.freeze({ ...draft.error }) } : {}),
      ...(draft.video ? { video: Object.freeze({ ...draft.video }) } : {}),
    })));
  }

  previewSources(): readonly AttachmentPreviewSource[] {
    return Array.from(this.#entries.values()).flatMap(({ draft, prepared }) =>
      prepared && (draft.status === "ready" || draft.status === "reserved")
        ? [{ id: draft.id, generation: draft.generation, mimeType: prepared.mimeType, data: prepared.imageData }]
        : []);
  }

  add(path: string): string {
    this.#assertMutable();
    if (this.#entries.size >= this.#maxCount) {
      throw Object.assign(new Error("附件数量已达上限。"), { code: "ATTACHMENT_LIMIT" });
    }
    const id = randomUUID();
    const entry: Entry = {
      draft: {
        id, ordinal: ++this.#ordinal, kind: isVideoPath(path) ? "video-contact-sheet" : "image", status: "preparing", generation: 1,
        name: basename(path)
          .replace(/(?:\u001b[P_X^]|[\u0090\u0098\u009e\u009f])[\s\S]*?(?:\u001b\\|\u009c|$)/g, "")
          .replace(/(?:\u001b\]|\u009d)[\s\S]*?(?:\u0007|\u001b\\|\u009c|$)/g, "")
          .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, "")
          .replace(/\u001b[ -/]*[0-~]/g, "")
          .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").slice(0, 160) || "图片",
      },
      path,
      controller: new AbortController(),
    };
    this.#entries.set(id, entry);
    this.#queue.push(entry);
    this.#pump();
    this.#emit();
    return id;
  }

  remove(id: string): boolean {
    this.#assertMutable();
    const entry = this.#entries.get(id);
    if (!entry) return false;
    entry.controller.abort();
    this.#entries.delete(id);
    this.#queue = this.#queue.filter((queued) => queued !== entry);
    delete entry.prepared;
    entry.path = "";
    this.#emit();
    return true;
  }

  clear(): void {
    this.#assertMutable();
    if (this.#entries.size === 0) return;
    this.#release();
    this.#emit();
  }

  retry(id: string): boolean {
    this.#assertMutable();
    const entry = this.#entries.get(id);
    if (!entry || entry.draft.status !== "failed") return false;
    entry.draft.generation++;
    entry.draft.status = "preparing";
    delete entry.draft.error;
    entry.controller = new AbortController();
    this.#queue.push(entry);
    this.#pump();
    this.#emit();
    return true;
  }

  subscribe(fn: () => void): () => void {
    if (!this.#disposed) this.#listeners.add(fn);
    return () => { this.#listeners.delete(fn); };
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#release();
    this.#reserved = undefined;
    this.#emit();
    this.#listeners.clear();
  }

  snapshotReady(): AttachmentSnapshot | undefined {
    if (this.#disposed || this.#reserved || this.#entries.size === 0) return undefined;
    const entries = Array.from(this.#entries.values()).filter(({ draft }) => draft.status === "ready");
    if (entries.length === 0) return undefined;
    const images = entries.map((entry) => Object.freeze({
      type: "image" as const, mimeType: entry.prepared!.mimeType, data: entry.prepared!.imageData,
    }));
    for (const { draft } of entries) draft.status = "reserved";
    const snapshot = Object.freeze({
      attachmentIds: Object.freeze(entries.map(({ draft }) => draft.id)),
      images: Object.freeze(images),
    });
    this.#reserved = snapshot;
    this.#emit();
    return snapshot;
  }

  settle(snapshot: AttachmentSnapshot, outcome: "confirmed" | "discarded" | "not-delivered"): boolean {
    if (this.#disposed || this.#reserved !== snapshot) return false;
    for (const id of snapshot.attachmentIds) {
      const entry = this.#entries.get(id)!;
      if (outcome === "not-delivered") entry.draft.status = "ready";
      else {
        entry.controller.abort();
        entry.path = "";
        delete entry.prepared;
        this.#entries.delete(id);
      }
    }
    this.#reserved = undefined;
    this.#emit();
    return true;
  }

  reset(): void {
    if (this.#disposed) return;
    this.#release();
    this.#reserved = undefined;
    this.#emit();
  }

  #assertMutable(): void {
    if (this.#disposed) throw Object.assign(new Error("附件管理已关闭。"), { code: "ATTACHMENT_DISPOSED" });
    if (this.#reserved) throw Object.assign(new Error("附件正等待提交确认，暂不可修改。"), { code: "ATTACHMENT_RESERVED" });
  }

  #release(): void {
    for (const entry of this.#entries.values()) {
      entry.controller.abort();
      entry.path = "";
      delete entry.prepared;
    }
    this.#entries.clear();
    this.#queue.length = 0;
  }

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }

  #pump(): void {
    while (!this.#disposed && this.#queue.length > 0) {
      const index = this.#queue.findIndex(entry => entry.draft.kind === "video-contact-sheet" ? this.#activeVideos < 1 : this.#active < 2);
      if (index < 0) break;
      const entry = this.#queue.splice(index, 1)[0]!;
      if (entry.draft.kind === "video-contact-sheet") this.#activeVideos++;
      else this.#active++;
      void this.#run(entry);
    }
  }

  async #run(entry: Entry): Promise<void> {
    const generation = entry.draft.generation;
    const controller = entry.controller;
    const video = entry.draft.kind === "video-contact-sheet";
    try {
      const prepared = await this.#prepare(entry.path, controller.signal);
      if (this.#disposed || controller.signal.aborted || this.#entries.get(entry.draft.id) !== entry || generation !== entry.draft.generation) return;
      entry.prepared = prepared;
      Object.assign(entry.draft, { status: "ready", width: prepared.width, height: prepared.height, mimeType: prepared.mimeType,
        ...(prepared.kind ? { kind: prepared.kind } : {}), ...(prepared.video ? { video: prepared.video } : {}) });
      this.#emit();
    } catch (error) {
      if (this.#disposed || controller.signal.aborted || this.#entries.get(entry.draft.id) !== entry || generation !== entry.draft.generation) return;
      entry.draft.status = "failed";
      // 仅将已知代码映射为固定消息；绝不传播异常message或任意外部代码。
      const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";
      const message = Object.hasOwn(PREPARATION_MESSAGES, code) ? PREPARATION_MESSAGES[code] : undefined;
      entry.draft.error = message
        ? { code, message, retryable: true }
        : { code: "ATTACHMENT_PREPARE_FAILED", message: "图片准备失败，请检查文件后重试。", retryable: true };
      this.#emit();
    } finally {
      // abort不代表底层任务已结束，槽位只能在真正settle之后释放。
      if (video) this.#activeVideos--;
      else this.#active--;
      this.#pump();
    }
  }
}
