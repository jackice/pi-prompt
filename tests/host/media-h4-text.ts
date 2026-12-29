import { createHash } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

// 独立前/后置扩展仅注入组合故障、提供本地模型与公开屏障。
// 不导入生产模块，不注册附件命令，不创建 Store，也不实现附件提交/确认。
const image = () => ({ type: "image" as const, mimeType: "image/png", data: process.env.MEDIA_H4_IMAGE! });
const native = () => ({ ...image(), data: process.env.MEDIA_H4_NATIVE! });
const log = (event: string, data: object = {}) => appendFileSync(process.env.MEDIA_H4_LOG!, JSON.stringify({ event, ...data }) + "\n");
function summarize(content: unknown) {
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  return { text: blocks.filter(b => b.type === "text").map(b => b.text).join(""),
    images: blocks.filter(b => b.type === "image").map(b => ({ mime: b.mimeType,
      sha256: createHash("sha256").update(Buffer.from(b.data, "base64")).digest("hex") })) };
}

export function before(pi: ExtensionAPI): void {
  let mutation = "";
  pi.registerCommand("media-h4-pre", { handler: async args => { mutation = args; log("pre_armed", { mutation }); } });
  pi.on("input", async event => {
    // 确实跨异步 input 边界，而不是同步对象重排。
    await delay(1);
    log("before_input", { source: event.source, streamingBehavior: event.streamingBehavior,
      ...summarize([{ type: "text", text: event.text }, ...(event.images ?? [])]) });
    if (event.source === "interactive" && event.text === "H4_NATIVE") {
      return { action: "transform", text: event.text, images: [...(event.images ?? []), native()] };
    }
    if (event.source === "interactive" && event.text === "H4_PRE_HANDLED") {
      pi.sendUserMessage([{ type: "text", text: event.text }, image()], { deliverAs: "followUp" });
      log("preceding_same_content");
    }
    if (event.source === "extension" && !event.text && mutation) {
      const mode = mutation;
      mutation = "";
      if (mode === "interleave") {
        pi.sendUserMessage([image()], { deliverAs: "followUp" });
        log("preceding_image_interleave");
      } else {
        log("preceding_mutation", { mode });
        return { action: "transform", text: mode === "text" ? "前置改写文字" : event.text,
          ...(event.images ? { images: event.images.map(value => ({ ...value })) } : {}) };
      }
    }
    return { action: "transform", text: event.text, ...(event.images ? { images: [...event.images] } : {}) };
  });
}

export default function after(pi: ExtensionAPI): void {
  let editorConflict = false;
  if (process.env.MEDIA_H2_SHORTCUT === "1") {
    pi.registerShortcut("f2", {
      description: "H2 shortcut probe",
      handler: async ctx => {
        log("shortcut_fired", { editor: ctx.ui.getEditorText() });
      },
    });
  }
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  pi.registerProvider("media-h4-fixture", {
    api: "media-h4-fixture", apiKey: process.env.MEDIA_H4_NO_AUTH ? "$MEDIA_H4_ABSENT_KEY" : "local-only",
    baseUrl: "http://127.0.0.1:1",
    models: [{ id: "local", name: "H4 本地验收", input: process.env.MEDIA_H2_MODEL_INPUT === "text" ? ["text"] : ["text", "image"], reasoning: false, cost, contextWindow: 8192, maxTokens: 32 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const users = context.messages.filter(m => m.role === "user").map(m => summarize(m.content));
      const latest = users.at(-1)!;
      log("provider", { users, latest });
      void (async () => {
        if (latest.text.startsWith("HOLD_")) {
          const deadline = Date.now() + 5000;
          while (!existsSync(process.env.MEDIA_H4_RELEASE!) && !options?.signal?.aborted && Date.now() < deadline) await delay(10);
          log("provider_gate", { text: latest.text, released: existsSync(process.env.MEDIA_H4_RELEASE!), aborted: !!options?.signal?.aborted });
        }
        const aborted = !!options?.signal?.aborted;
        const message = { role: "assistant" as const, content: [{ type: "text" as const, text: aborted ? "" : "H4_DONE" }],
          api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: aborted ? "aborted" as const : "stop" as const,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost } };
        if (aborted) stream.push({ type: "error", reason: "aborted", error: message });
        else stream.push({ type: "done", reason: "stop", message });
        stream.end();
      })();
      return stream;
    },
  });
  pi.registerCommand("media-h4-barrier", { handler: async (args, ctx) => {
    log("barrier", { token: args, session: ctx.sessionManager.getSessionId(), leaf: ctx.sessionManager.getLeafId(),
      editor: ctx.ui.getEditorText(), idle: ctx.isIdle() });
  } });
  pi.registerCommand("media-h4-editor-conflict", { handler: async () => { editorConflict = true; log("editor_armed"); } });
  pi.registerCommand("media-h4-tree", { handler: async (_args, ctx) => {
    const target = ctx.sessionManager.getEntries().find(entry => entry.type === "message" && entry.message.role === "user");
    if (!target) throw new Error("tree 验收需要真实历史用户消息");
    const result = await ctx.navigateTree(target.id, { summarize: false });
    log("tree_result", { cancelled: result.cancelled });
  } });
  pi.on("session_start", (_event, ctx) => {
    log("ready", { session: ctx.sessionManager.getSessionId(), model: ctx.model?.id, provider: ctx.model?.provider });
    if (process.env.MEDIA_H2_COMPLETION === "1") {
      ctx.ui.addAutocompleteProvider(current => ({
        getSuggestions: async (lines, line, col, options) => lines[line]?.slice(0, col).endsWith("H2_COMP")
          ? { prefix: "H2_COMP", items: [{ value: "H2_COMPLETED", label: "H2_COMPLETED" }, { value: "H2_ALT", label: "H2_ALT" }] }
          : current.getSuggestions(lines, line, col, options),
        applyCompletion: (lines, line, col, item, prefix) => prefix === "H2_COMP"
          ? { lines: lines.map((text, index) => index === line ? text.slice(0, col - prefix.length) + item.value + text.slice(col) : text),
            cursorLine: line, cursorCol: col - prefix.length + item.value.length }
          : current.applyCompletion(lines, line, col, item, prefix),
      }));
    }
    // 只恢复真实编辑器草稿，不调用附件处理器或宿主私有方法。
    ctx.ui.onTerminalInput(data => {
      if (editorConflict && (data === "\r" || data === "\n") && ctx.ui.getEditorText() === "/prompt-attach send") {
        editorConflict = false;
        queueMicrotask(() => { ctx.ui.setEditorText("未提交草稿"); log("editor_injected"); });
      }
      return undefined;
    });
  });
  pi.on("input", event => {
    log("after_input", { source: event.source, streamingBehavior: event.streamingBehavior,
      ...summarize([{ type: "text", text: event.text }, ...(event.images ?? [])]) });
    if (event.source === "interactive" && ["H4_HANDLED", "H4_PRE_HANDLED", "H4_OLD"].includes(event.text)) {
      log("handled", { text: event.text }); return { action: "handled" };
    }
    if (event.text === "H4_STRIP") { log("stripped"); return { action: "transform", text: event.text, images: [] }; }
    if (event.text === "H4_REPLACE") { log("replaced"); return { action: "transform", text: event.text, images: [native()] }; }
    if (event.source === "interactive" && event.text === "H4_AMBIGUOUS") {
      pi.sendUserMessage([{ type: "text", text: event.text }, image()]);
      log("other_source_same_content"); return { action: "handled" };
    }
  });
  // 用户显式制造已有同内容历史；不是附件路径，也不接触附件草稿。
  pi.registerCommand("media-h4-old", { handler: async () => {
    pi.sendUserMessage([{ type: "text", text: "H4_OLD" }, image()]); log("old_sent");
  } });
  pi.on("message_end", ({ message }) => { if (message.role === "user") log("user", summarize(message.content)); });
  pi.on("agent_settled", () => log("settled"));
  pi.on("session_tree", () => log("tree"));
  pi.on("session_shutdown", () => log("shutdown"));
}
