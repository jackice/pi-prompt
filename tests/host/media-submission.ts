import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type ImageContent } from "@earendil-works/pi-ai";

// H0 专用：只用公开扩展 API；图片为确定性 2×2 PNG，不加载生产扩展。
const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII=";
const image = { type: "image" as const, mimeType: "image/png", data: png };
// 不同内容的已有图片，用摘要及顺序验证前置 transform 不被覆盖。
const native = { ...image, data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGNgYPgPhCAEJAAa8wP9N/j2EgAAAABJRU5ErkJggg==" };
interface ContentSummary { text: string; images: { mime: string; sha256: string }[] }
function summarize(content: unknown) {
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  return { text: blocks.filter(b => b.type === "text").map(b => b.text).join(""), images: blocks.filter(b => b.type === "image").map(b => ({ mime: b.mimeType, sha256: createHash("sha256").update(Buffer.from(b.data, "base64")).digest("hex") })) };
}
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export default function (pi: ExtensionAPI) {
  const logPath = process.env.MEDIA_PROBE_LOG!;
  const log = (event: string, data: object = {}) => appendFileSync(logPath, JSON.stringify({ event, ...data }) + "\n");
  let sequence = 0;
  let epoch = 0;
  let attempt: { id: number; session: string; epoch: number; leaf: string | null; cursor: Set<string>; expected: ContentSummary; images: ImageContent[]; state: string; ambiguous: boolean; observed: object[] } | undefined;
  // 对象身份跨异步 input 链关联本次显式发送，不以调用栈时间窗或测试文字归因。
  let dispatchImages: ImageContent[] | undefined;
  let dispatchObserved = false;
  const foreignInputs: ContentSummary[] = [];
  const users = (ctx: ExtensionContext) => ctx.sessionManager.getBranch().flatMap(e => e.type === "message" && e.message.role === "user" ? [{ id: e.id, parentId: e.parentId, message: e.message, ...summarize(e.message.content) }] : []);
  const snapshot = (ctx: ExtensionContext) => ({ session: ctx.sessionManager.getSessionId(), leaf: ctx.sessionManager.getLeafId(), entries: ctx.sessionManager.getEntries().length });
  function reserve(ctx: ExtensionContext, text: string, images: ImageContent[] = [image]) {
    if (attempt) throw new Error("探针只允许一个待确认批次");
    const expected = summarize([{ type: "text", text }, ...images]);
    attempt = { id: ++sequence, epoch, session: ctx.sessionManager.getSessionId(), leaf: ctx.sessionManager.getLeafId(), cursor: new Set(ctx.sessionManager.getEntries().map(e => e.id)), images, expected, state: "reserved", ambiguous: foreignInputs.some(value => equal(value, expected)), observed: [] };
    log("reserved", { id: attempt.id, ...snapshot(ctx), expected: attempt.expected });
  }
  function inspect(ctx: ExtensionContext, reason: string) {
    const branch = users(ctx);
    const disk = ctx.sessionManager.getSessionFile();
    const diskRows = disk && existsSync(disk) ? readFileSync(disk, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    const diskUsers = diskRows.filter(e => e.type === "message" && e.message.role === "user").map(e => ({ id: e.id, ...summarize(e.message.content) }));
    if (attempt) {
      const candidates = branch.filter(e => !attempt!.cursor.has(e.id) && equal({ text: e.text, images: e.images }, attempt!.expected));
      const sameSession = attempt.session === ctx.sessionManager.getSessionId();
      const branchRetained = attempt.leaf === null || ctx.sessionManager.getBranch().some(e => e.id === attempt!.leaf);
      const candidate = candidates.length === 1 ? candidates[0] : undefined;
      const unique = sameSession && branchRetained && attempt.epoch === epoch && !attempt.ambiguous && candidate !== undefined && attempt.observed.length === 1 && attempt.observed[0] === candidate.message;
      const persisted = unique && candidate !== undefined && diskUsers.some(e => e.id === candidate.id && equal({ text: e.text, images: e.images }, attempt!.expected));
      // ready 只由本地未调用发送 API 的拒绝路径产生；无事件/超时不能证明未送达。
      if (attempt.state !== "ready") attempt.state = persisted ? "persisted" : "unconfirmed";
      log("reconcile", { id: attempt.id, reason, state: attempt.state, retained: !persisted, retainedImageCount: attempt.images.length, ambiguous: attempt.ambiguous, sameSession, branchRetained, sameEpoch: attempt.epoch === epoch, candidates: candidates.map(e => e.id), eventIdentity: unique, diskConfirmed: persisted });
    }
    log("inspection", { reason, ...snapshot(ctx), users: branch.map(({ message: _message, ...rest }) => rest), diskUsers });
  }
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  pi.registerProvider("media-probe", {
    api: "media-probe", apiKey: process.env.MEDIA_PROBE_NO_AUTH ? "$MEDIA_FIXTURE_ABSENT_KEY" : "local-fixture-only", baseUrl: "http://127.0.0.1:1",
    models: [{ id: "local", name: "媒体本地探针", input: ["text", "image"], reasoning: false, cost, contextWindow: 8192, maxTokens: 256 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const received = context.messages.filter(m => m.role === "user").map(m => summarize(m.content));
      const last = received.at(-1)!;
      log("provider", { received, latest: last });
      void (async () => {
        let aborted = !!options?.signal?.aborted;
        if (last.text.startsWith("HOLD_")) {
          const deadline = Date.now() + 8000;
          while (!existsSync(process.env.MEDIA_PROBE_RELEASE!) && !options?.signal?.aborted && Date.now() < deadline) await delay(10);
          aborted = !!options?.signal?.aborted;
          log("provider_gate", { text: last.text, aborted, released: existsSync(process.env.MEDIA_PROBE_RELEASE!) });
        }
        const failed = last.text === "MEDIA_PROVIDER_ERROR";
        const message = { role: "assistant" as const, content: [{ type: "text" as const, text: aborted ? "" : "MEDIA_DONE" }], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: aborted ? "aborted" as const : failed ? "error" as const : "stop" as const, ...(failed ? { errorMessage: "本地夹具故障，无网络请求" } : {}), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost } };
        if (aborted || failed) stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: message });
        else stream.push({ type: "done", reason: "stop", message });
        stream.end();
      })();
      return stream;
    },
  });
  // 第一扩展模拟原生已有图片，下一扩展必须保持其顺序。RPC 原生 images 另由 runner 验证。
  pi.on("input", event => {
    log("input", { source: event.source, text: event.text, streamingBehavior: event.streamingBehavior, incoming: summarize(event.images) });
    if (event.text === "MEDIA_NATIVE") return { action: "transform", text: event.text, images: [...(event.images ?? []), native] };
    if (event.source === "extension") {
      const value = summarize([{ type: "text", text: event.text }, ...(event.images ?? [])]);
      const own = !dispatchObserved && dispatchImages !== undefined && attempt !== undefined && equal(value, attempt.expected) && event.images?.length === dispatchImages.length && event.images.every((value, index) => value === dispatchImages![index]);
      if (own) dispatchObserved = true;
      log("extension_association", { own: !!own, value });
      if (!own) {
        foreignInputs.push(value);
        if (attempt && equal(value, attempt.expected)) attempt.ambiguous = true;
      }
    }
  });
  pi.on("input", (event, ctx) => {
    if (event.source !== "interactive" || !event.text.startsWith("MEDIA_")) return;
    const attached = [...(event.images ?? []), image];
    reserve(ctx, event.text, attached);
    log("transform", { id: attempt!.id, source: event.source, streamingBehavior: event.streamingBehavior, before: summarize(event.images), after: summarize(attached) });
    return { action: "transform", text: event.text, images: attached };
  });
  function explicit(ctx: ExtensionContext) {
    const editor = ctx.ui.getEditorText();
    if (!ctx.isIdle()) { log("explicit_rejected", { idle: false, editor }); return; }
    if (attempt && attempt.state !== "ready") { log("explicit_rejected", { state: attempt.state, proof: "未确认批次禁止再次发送" }); return; }
    if (!attempt) reserve(ctx, "", [{ ...image }]);
    if (editor.trim()) {
      attempt!.state = "ready";
      log("explicit_rejected", { idle: true, editor, proof: "未调用sendUserMessage，本地预检拒绝", state: "ready" });
      return;
    }
    dispatchImages = attempt!.images;
    dispatchObserved = false;
    attempt!.state = "reserved";
    const returned = pi.sendUserMessage(dispatchImages);
    log("explicit", { returned: typeof returned, state: attempt!.state });
  }
  pi.registerCommand("prompt-attach", { handler: async (args, ctx) => {
    if (args === "send") explicit(ctx);
    if (args === "retry") {
      if (attempt?.state !== "ready") { log("retry_rejected", { state: attempt?.state }); return; }
      log("user_retry", { id: attempt.id });
      explicit(ctx);
    }
    if (args === "discard-unconfirmed") {
      const warning = "该批可能已送达；人工放弃跟踪并丢弃本地副本，不会重发";
      log("discard_prompt", { id: attempt?.id, warning });
      const confirmed = await ctx.ui.confirm("人工放弃附件跟踪？", warning);
      if (!confirmed) { log("discard_cancelled", { id: attempt?.id, retained: !!attempt }); return; }
      log("discard", { id: attempt?.id, state: attempt?.state, warning, confirmed });
      // 放弃当前批次不证明外来队列已耗尽；保留本会话外来摘要，宁可后续保守未确认。
      attempt = undefined; dispatchImages = undefined;
    }
  } });
  pi.registerCommand("media-barrier", { handler: async (_args, ctx) => { inspect(ctx, "command"); log("barrier"); } });
  pi.registerCommand("media-release-confirmed", { handler: async (_args, ctx) => {
    inspect(ctx, "release");
    if (attempt?.state !== "persisted") throw new Error("不能释放未确认附件");
    log("released", { id: attempt.id }); attempt = undefined; dispatchImages = undefined;
  } });
  pi.registerCommand("media-editor-conflict", { handler: async (_args, ctx) => { ctx.ui.setEditorText("未提交文字"); explicit(ctx); log("editor_preserved", { text: ctx.ui.getEditorText() }); ctx.ui.setEditorText(""); } });
  pi.registerCommand("media-reserve-old", { handler: async (_args, ctx) => { reserve(ctx, "MEDIA_TEXT"); log("old_reserved"); } });
  pi.registerCommand("media-change-branch", { handler: async (_args, ctx) => {
    const target = users(ctx)[0];
    if (!target) throw new Error("分支探针需要已有用户条目");
    const result = await ctx.navigateTree(target.id, { summarize: false });
    log("branch_changed", { cancelled: result.cancelled, epoch });
  } });
  pi.registerCommand("media-change-session", { handler: async (_args, ctx) => { const result = await ctx.newSession(); log("session_changed", { cancelled: result.cancelled }); } });
  pi.on("session_tree", () => { epoch++; log("branch_epoch", { epoch }); });
  pi.on("message_start", ({ message }) => { if (message.role === "user") log("user_start", summarize(message.content)); });
  pi.on("message_end", ({ message }, ctx) => {
    if (message.role !== "user") return;
    const value = summarize(message.content);
    if (attempt && equal(value, attempt.expected)) attempt.observed.push(message);
    log("user_end", { ...value, ...snapshot(ctx), visibleUserIds: users(ctx).map(u => u.id) });
  });
  pi.on("agent_settled", (_event, ctx) => { inspect(ctx, "settled"); log("settled"); });
  pi.on("session_start", (_event, ctx) => { epoch++; log("ready", { model: ctx.model?.id, provider: ctx.model?.provider, epoch }); });
}
