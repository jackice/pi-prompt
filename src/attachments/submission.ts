import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import type { ExtensionAPI, ExtensionContext, InputEvent, InputEventResult } from "@earendil-works/pi-coding-agent";
import { decideAttachmentGate, type AttachmentGateDecision, type AttachmentGateMode } from "./gate.ts";
import { buildMediaAttachmentEntry } from "./source-record.ts";
import { writeAttachmentEvidence, writePasteAttachmentEvidence } from "./source-writer.ts";
import { PASTE_ENTRY_MAX_BYTES, buildPasteAttachmentEntry, pasteAttachmentEntryBytes, type PasteFileItemV1 } from "./paste-record.ts";
import { parsePasteReference, verifyPasteFile } from "./paste-file.ts";
import { AttachmentStore, type AttachmentSnapshot, type DraftAttachment, type TextFileSnapshot } from "./store.ts";

type Image = InputEvent["images"] extends (infer T)[] | undefined ? T : never;

export interface SubmissionDraftRange {
  readonly id: string;
  readonly start: number;
  readonly end: number;
  readonly kind?: "media" | "text-file";
}

export interface SubmissionDraftSnapshot {
  readonly text: string;
  readonly expandedText: string;
  readonly ranges: readonly SubmissionDraftRange[];
  readonly observedIds: readonly string[];
  readonly cursor: number;
  /** 提交完成时的编辑器文本；用于区分同会话内校验期间产生的新输入。 */
  readonly baseText?: string;
}

export interface SubmissionDraftPort {
  take(expandedText: string): SubmissionDraftSnapshot | undefined;
  restore(snapshot: SubmissionDraftSnapshot): boolean;
}

export interface AttachmentSubmissionOptions {
  readonly agentDir?: string;
  readonly draft?: SubmissionDraftPort;
  readonly verifyFile?: (file: TextFileSnapshot) => Promise<boolean>;
}
interface Attempt {
  readonly epoch: number;
  readonly session: string;
  readonly leaf: string | null;
  readonly cursor: Set<string>;
  readonly snapshot: AttachmentSnapshot;
  readonly digest: string;
  readonly dispatch: Image[] | undefined;
  readonly drafts: readonly DraftAttachment[];
  ownObserved: boolean;
  observed: object | undefined;
  observationCount: number;
  ambiguous: boolean;
  state: "reserved" | "unconfirmed";
  evidenceState?: "written" | "failed" | "skipped";
}

// 为八个已准备附件及原生图片设置读取上限；超限保持未确认，不无界读取历史。
const MAX_SESSION_BYTES = 64 * 1024 * 1024;
const MAX_LINE_BYTES = 48 * 1024 * 1024;
const MAX_FOREIGN_DIGESTS = 1024;
const READ_BYTES = 64 * 1024;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

// 仅保留固定大小摘要，不保存会话文本、路径或编码图片。
function digest(content: unknown): string | undefined {
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  if (!Array.isArray(blocks)) return undefined;
  let text = "";
  const images: [string, string][] = [];
  for (const block of blocks) {
    if (!record(block)) return undefined;
    if (block.type === "text" && typeof block.text === "string") text += block.text;
    else if (block.type === "image" && typeof block.mimeType === "string" && typeof block.data === "string") {
      images.push([block.mimeType, createHash("sha256").update(Buffer.from(block.data, "base64")).digest("hex")]);
    } else return undefined;
  }
  return createHash("sha256").update(JSON.stringify([text, images])).digest("hex");
}

function inputDigest(text: string, images: readonly Image[]): string {
  return digest([{ type: "text", text }, ...images])!;
}

function mergeFallbackText(original: string, current: string): string {
  if (current.length === 0 || current === original) return original;
  const separator = original.length === 0 || original.endsWith("\n") || current.startsWith("\n") ? "" : "\n";
  return original + separator + current;
}

// 按有界块和行读取，不将整份会话历史加载到内存。
async function persisted(file: string, id: string, expected: string): Promise<"yes" | "missing" | "size" | "unavailable"> {
  try {
    const handle = await open(file, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return "unavailable";
      if (stat.size > MAX_SESSION_BYTES) return "size";
      const buffer = Buffer.allocUnsafe(READ_BYTES);
      let position = 0;
      let parts: Buffer[] = [];
      let lineBytes = 0;
      let matches = 0;
      while (position < stat.size) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, stat.size - position), position);
        if (bytesRead === 0) return "unavailable";
        position += bytesRead;
        let start = 0;
        for (let end = 0; end < bytesRead; end++) {
          if (buffer[end] !== 10) continue;
          lineBytes += end - start;
          if (lineBytes > MAX_LINE_BYTES) return "size";
          const tail = buffer.subarray(start, end);
          const line = parts.length === 0 ? tail.toString("utf8") : Buffer.concat([...parts, tail], lineBytes).toString("utf8");
          if (line.trim()) {
            const row: unknown = JSON.parse(line);
            if (record(row) && row.id === id && row.type === "message") {
              if (!record(row.message) || row.message.role !== "user" || digest(row.message.content) !== expected) return "missing";
              matches++;
            }
          }
          parts = [];
          lineBytes = 0;
          start = end + 1;
        }
        if (start < bytesRead) {
          lineBytes += bytesRead - start;
          if (lineBytes > MAX_LINE_BYTES) return "size";
          // 读取缓冲区会复用，仅复制尚未完成的行片段。
          parts.push(Buffer.from(buffer.subarray(start, bytesRead)));
        }
      }
      // 未完成的末行不能作为已持久化的 JSONL 条目。
      return matches === 1 ? "yes" : "missing";
    } finally {
      await handle.close();
    }
  } catch {
    return "unavailable";
  }
}

export class AttachmentSubmission {
  #attempt: Attempt | undefined;
  #epoch = 0;
  #disposed = false;
  #foreign = new Set<string>();
  #foreignOverflow = false;
  #foreignSession: string | undefined;
  #agentDir: string | undefined;
  #draft: SubmissionDraftPort | undefined;
  #verifyFile: ((file: TextFileSnapshot) => Promise<boolean>) | undefined;

  constructor(
    private readonly store: AttachmentStore,
    private readonly pi: ExtensionAPI,
    private readonly onChange: () => void,
    options: AttachmentSubmissionOptions = {},
  ) {
    this.#agentDir = options.agentDir;
    this.#draft = options.draft;
    this.#verifyFile = options.verifyFile;
  }

  checkGate(ctx: ExtensionContext, input: { mode: AttachmentGateMode; hasText: boolean; hasMarkers: boolean }): AttachmentGateDecision {
    const items = this.store.list();
    if (items.length === 0) return { allow: true, mode: "native" };
    const inputs = ctx.model?.input;
    return decideAttachmentGate({
      items,
      attempt: this.#attempt !== undefined,
      modelSupportsImages: Array.isArray(inputs) && inputs.includes("image"),
      idle: typeof ctx.isIdle === "function" ? ctx.isIdle() : true,
      ...input,
    });
  }

  input(event: InputEvent, ctx: ExtensionContext): InputEventResult | void | Promise<InputEventResult | void> {
    if (this.#disposed) return;
    if (event.source !== "interactive") {
      this.#observeInput(event, ctx);
      return;
    }
    const trimmedStart = event.text.trimStart();
    if (!event.text.trim() || trimmedStart.startsWith("/") || trimmedStart.startsWith("!")) return;
    const decision = this.checkGate(ctx, {
      mode: "text",
      hasText: event.text.trim().length > 0,
      hasMarkers: false,
    });
    if (!decision.allow) {
      this.#notify(ctx, decision.message);
      return { action: "handled" };
    }
    const snapshot = this.store.snapshotReady();
    if (!snapshot) return;
    const images = [...(event.images ?? []), ...snapshot.images];
    if ((snapshot.fileIds?.length ?? 0) > 0) {
      const draft = this.#draft?.take(event.text);
      return this.#inputWithFiles(snapshot, event, ctx, images, draft);
    }
    this.#reserve(snapshot, event.text, images, ctx);
    return { action: "transform", text: event.text, images };
  }

  async #inputWithFiles(
    snapshot: AttachmentSnapshot,
    event: InputEvent,
    ctx: ExtensionContext,
    images: Image[],
    draft: SubmissionDraftSnapshot | undefined,
  ): Promise<InputEventResult | void> {
    const epoch = this.#epoch;
    const session = ctx.sessionManager.getSessionId();
    const files = snapshot.files ?? [];
    let ok = files.length === (snapshot.fileIds?.length ?? 0);
    let failureMessage: string | undefined;
    for (const file of files) {
      if (!ok) break;
      if (!this.#validationCurrent(snapshot, epoch, session, ctx)) return { action: "handled" };
      const parsed = parsePasteReference(file.reference);
      if (!parsed || parsed.id !== file.id || parsed.path !== file.path || !event.text.includes(file.reference)) {
        ok = false;
        break;
      }
      const verified = this.#verifyFile
        ? await this.#verifyFile(file)
        : await verifyPasteFile(this.#agentDir === undefined ? file : { ...file, agentDir: this.#agentDir });
      if (!this.#validationCurrent(snapshot, epoch, session, ctx)) return { action: "handled" };
      if (!verified) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const items: PasteFileItemV1[] = files.map(({ id, path, title, sha256, bytes, lines, reference }) => ({
        id, path, title, sha256, bytes, lines, reference,
      }));
      if (pasteAttachmentEntryBytes(items) > PASTE_ENTRY_MAX_BYTES) {
        ok = false;
        failureMessage = "粘贴附件来源记录超过 64 KiB 协议预算，本次提交已阻止；请减少或缩短路径后重试。";
      }
    }
    if (!this.#validationCurrent(snapshot, epoch, session, ctx)) return { action: "handled" };
    if (!ok) {
      this.store.settle(snapshot, "not-delivered");
      this.#notify(ctx, failureMessage ?? "粘贴文件缺失或已变化，本次提交已阻止；请恢复文件或移除引用后重试。");
      if (!(draft && this.#draft?.restore(draft)) && typeof ctx.ui.setEditorText === "function") {
        const current = typeof ctx.ui.getEditorText === "function" ? ctx.ui.getEditorText() : "";
        ctx.ui.setEditorText(mergeFallbackText(event.text, current));
      }
      this.onChange();
      return { action: "handled" };
    }
    this.#reserve(snapshot, event.text, images, ctx);
    return { action: "transform", text: event.text, images };
  }

  #validationCurrent(
    snapshot: AttachmentSnapshot,
    epoch: number,
    session: string,
    ctx: ExtensionContext,
  ): boolean {
    return !this.#disposed && this.#epoch === epoch && this.store.isReserved(snapshot) &&
      ctx.sessionManager.getSessionId() === session;
  }

  /**
   * 用户消息已落盘且助手锚点尚未建立的公开时点：仅在 H2 候选唯一匹配时写入附件证据。
   * 写入失败只诊断，不重发用户消息；映射不确定时跳过，由 Sources 保持匿名 fallback。
   */
  onAssistantMessageStart(ctx: ExtensionContext): void {
    const attempt = this.#attempt;
    if (!attempt || this.#disposed || attempt.evidenceState !== undefined) return;
    const candidate = this.#candidate(attempt, ctx);
    if (!candidate || !record(candidate.message)) return;
    const mediaEntry = buildMediaAttachmentEntry({
      userEntryId: candidate.id,
      snapshot: attempt.snapshot,
      drafts: attempt.drafts,
      finalContent: candidate.message.content,
    });
    const pasteEntry = buildPasteAttachmentEntry({
      userEntryId: candidate.id,
      snapshot: attempt.snapshot,
      drafts: attempt.drafts,
      finalContent: candidate.message.content,
    });
    const missingPaste = (attempt.snapshot.fileIds?.length ?? 0) > 0 && !pasteEntry;
    if (!mediaEntry && !pasteEntry) {
      attempt.evidenceState = "skipped";
      if (missingPaste) {
        this.#notify(ctx, "粘贴附件来源记录未写入（校验或 64 KiB 预算限制）；消息已提交，不会重发。");
      }
      return;
    }
    let failure: string | undefined;
    if (mediaEntry) {
      const result = writeAttachmentEvidence(this.pi, ctx.sessionManager, mediaEntry, attempt.session);
      if (!result.ok) failure = result.reason;
    }
    if (pasteEntry && failure === undefined) {
      const result = writePasteAttachmentEvidence(this.pi, ctx.sessionManager, pasteEntry, attempt.session);
      if (!result.ok) failure = result.reason;
    }
    if (failure !== undefined) {
      attempt.evidenceState = "failed";
      this.#notify(ctx, `附件来源记录写入失败（${failure}）；消息已提交，不会重发。`);
      return;
    }
    if (missingPaste) {
      this.#notify(ctx, "粘贴附件来源记录未写入（校验或 64 KiB 预算限制）；消息已提交，不会重发。");
    }
    attempt.evidenceState = "written";
  }

  observeMessage(message: unknown, ctx: ExtensionContext): void {
    const attempt = this.#attempt;
    if (!attempt || !this.#current(attempt, ctx) || !record(message) || message.role !== "user") return;
    if (digest(message.content) !== attempt.digest) return;
    attempt.observationCount++;
    if (attempt.observationCount === 1) attempt.observed = message;
  }

  async reconcile(ctx: ExtensionContext): Promise<void> {
    const attempt = this.#attempt;
    if (!attempt || this.#disposed) return;
    const candidate = this.#candidate(attempt, ctx);
    const file = ctx.sessionManager.getSessionFile();
    if (!candidate || !file) {
      this.#unconfirmed(attempt);
      return;
    }
    const result = await persisted(file, candidate.id, attempt.digest);
    // 每次异步返回都可能已发生重置、丢弃或会话与分支切换。
    if (!this.#current(attempt, ctx)) return;
    const current = this.#candidate(attempt, ctx);
    if (result === "yes" && current?.id === candidate.id && current.message === candidate.message && ctx.sessionManager.getSessionFile() === file) {
      this.#attempt = undefined;
      this.store.settle(attempt.snapshot, "confirmed");
      this.onChange();
    } else {
      const changed = attempt.state !== "unconfirmed";
      this.#unconfirmed(attempt);
      if (result === "size" && changed) this.#notify(ctx, "提交状态未确认：会话记录大小超过安全读取限制，附件仍保留，不会自动重发。 ");
    }
  }

  send(ctx: ExtensionContext): void {
    if (this.#rejectInlineTextFile(ctx)) return;
    if (ctx.ui.getEditorText() !== "") {
      this.#notify(ctx, "纯图发送需要空编辑器和空闲互动会话；原文字与附件草稿已保留。 ");
      return;
    }
    this.sendInline(ctx);
  }

  sendInline(ctx: ExtensionContext): boolean {
    if (this.#disposed) return false;
    if (this.#attempt) {
      this.#notify(ctx, "该批附件仍待确认，禁止再次发送；请核对历史或人工 discard。 ");
      return false;
    }
    if (this.#rejectInlineTextFile(ctx)) return false;
    const decision = this.checkGate(ctx, { mode: "inline", hasText: false, hasMarkers: true });
    if (!decision.allow) {
      this.#notify(ctx, decision.message);
      return false;
    }
    const snapshot = this.store.snapshotReady();
    if (!snapshot) {
      this.#notify(ctx, "没有准备完成的图片附件。 ");
      return false;
    }
    // 独立图片对象用于跨异步处理器一次性关联自身的 extension 输入。
    const images = snapshot.images.map(image => ({ ...image }));
    const attempt = this.#reserve(snapshot, "", images, ctx, images);
    try {
      this.pi.sendUserMessage(images);
    } catch {
      // 发送接口一经调用，即使抛错也不能证明未送达。
      this.#unconfirmed(attempt);
      this.#notify(ctx, "提交状态未确认，附件仍保留；不会自动重发。 ");
    }
    return true;
  }

  #rejectInlineTextFile(ctx: ExtensionContext): boolean {
    if (!this.store.list().some((item) => item.kind === "text-file")) return false;
    this.#notify(ctx, "存在 Local file 附件：不能使用纯图发送；请按 Enter 通过正文引用提交，草稿与附件已保留。");
    return true;
  }

  async discard(ctx: ExtensionContext): Promise<void> {
    const attempt = this.#attempt;
    if (!attempt || !this.#current(attempt, ctx) || !ctx.hasUI) return;
    const confirmed = await ctx.ui.confirm("丢弃待确认附件？", "该批可能已送达；人工放弃跟踪并丢弃本地副本，不会重发。是否继续？");
    if (!confirmed || !this.#current(attempt, ctx)) return;
    this.#attempt = undefined;
    this.store.settle(attempt.snapshot, "discarded");
    this.onChange();
  }

  status(): string {
    if (!this.#attempt) return "附件提交空闲";
    return this.#attempt.state === "reserved" ? "附件提交已预留，等待历史确认" : "附件提交状态未确认；保留本地副本，禁止重发";
  }

  reset(): void {
    this.#epoch++;
    this.#attempt = undefined;
    // 释放、丢弃或树变化不清除外来源摘要，因为其排队中的输入可能仍存在。
    this.store.reset();
    if (!this.#disposed) this.onChange();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.reset();
    this.#foreign.clear();
  }

  #reserve(snapshot: AttachmentSnapshot, text: string, images: Image[], ctx: ExtensionContext, dispatch?: Image[]): Attempt {
    this.#scopeForeign(ctx);
    const expected = inputDigest(text, images);
    const items = new Map(this.store.list().map(item => [item.id, item] as const));
    const drafts = snapshot.attachmentIds.flatMap(id => {
      const item = items.get(id);
      return item ? [item] : [];
    });
    const attempt: Attempt = {
      epoch: this.#epoch, session: ctx.sessionManager.getSessionId(), leaf: ctx.sessionManager.getLeafId(),
      cursor: new Set(ctx.sessionManager.getEntries().map(entry => entry.id)), snapshot, digest: expected,
      drafts, dispatch, ownObserved: false, observed: undefined, observationCount: 0,
      ambiguous: this.#foreignOverflow || this.#foreign.has(expected), state: "reserved",
    };
    this.#attempt = attempt;
    this.onChange();
    return attempt;
  }

  #observeInput(event: InputEvent, ctx: ExtensionContext): void {
    this.#scopeForeign(ctx);
    const value = inputDigest(event.text, event.images ?? []);
    const attempt = this.#attempt;
    const own = event.source === "extension" && attempt && this.#current(attempt, ctx) && !attempt.ownObserved
      && attempt.dispatch && value === attempt.digest && event.images?.length === attempt.dispatch.length
      && event.images.every((image, index) => image === attempt.dispatch![index]);
    if (own) {
      attempt.ownObserved = true;
      return;
    }
    if (this.#foreign.size < MAX_FOREIGN_DIGESTS) this.#foreign.add(value);
    else this.#foreignOverflow = true;
    if (attempt && (value === attempt.digest || this.#foreignOverflow)) attempt.ambiguous = true;
  }

  #scopeForeign(ctx: ExtensionContext): void {
    const session = ctx.sessionManager.getSessionId();
    if (session === this.#foreignSession) return;
    this.#foreignSession = session;
    this.#foreign.clear();
    this.#foreignOverflow = false;
  }

  #current(attempt: Attempt, ctx: ExtensionContext): boolean {
    return !this.#disposed && this.#attempt === attempt && attempt.epoch === this.#epoch
      && attempt.session === ctx.sessionManager.getSessionId();
  }

  #candidate(attempt: Attempt, ctx: ExtensionContext) {
    if (!this.#current(attempt, ctx) || attempt.ambiguous || attempt.observationCount !== 1 || (attempt.dispatch && !attempt.ownObserved)) return;
    const branch = ctx.sessionManager.getBranch();
    if (attempt.leaf !== null && !branch.some(entry => entry.id === attempt.leaf)) return;
    const candidates = branch.filter(entry => !attempt.cursor.has(entry.id) && entry.type === "message"
      && entry.message.role === "user" && digest(entry.message.content) === attempt.digest);
    if (candidates.length !== 1) return;
    const candidate = candidates[0]!;
    if (candidate.type === "message" && candidate.message === attempt.observed) return candidate;
  }

  #unconfirmed(attempt: Attempt): void {
    if (this.#attempt !== attempt || attempt.state === "unconfirmed") return;
    attempt.state = "unconfirmed";
    this.onChange();
  }

  #notify(ctx: ExtensionContext, message: string): void {
    ctx.ui.notify(message.trim(), "warning");
  }
}
