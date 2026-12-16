import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

// 仅本地 provider 与公开屏障；不导入生产模块、不实现视频或附件提交。
const log = (event: string, data: object = {}) => appendFileSync(process.env.MEDIA_H5_LOG!, JSON.stringify({ event, ...data }) + "\n");
function summarize(content: unknown) {
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  return {
    text: blocks.filter(b => b.type === "text").map(b => b.text).join(""),
    blockTypes: blocks.map(b => b.type),
    images: blocks.filter(b => b.type === "image").map(b => {
      const bytes = Buffer.from(b.data, "base64");
      const png = bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
      return { mime: b.mimeType, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length,
        ...(png ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) } : {}) };
    }),
  };
}

export default function fixture(pi: ExtensionAPI): void {
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  pi.registerProvider("media-h5-fixture", {
    api: "media-h5-fixture", apiKey: "local-only", baseUrl: "http://127.0.0.1:1",
    models: [{ id: "local", name: "H5 本地验收", input: ["text", "image"], reasoning: false, cost, contextWindow: 8192, maxTokens: 32 }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const users = context.messages.filter(m => m.role === "user").map(m => summarize(m.content));
      log("provider", { users, latest: users.at(-1) });
      const message = { role: "assistant" as const, content: [{ type: "text" as const, text: "H5_DONE" }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: "stop" as const,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost } };
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
      return stream;
    },
  });
  pi.registerCommand("media-h5-barrier", { handler: async (args, ctx) => {
    log("barrier", { token: args, session: ctx.sessionManager.getSessionId(), idle: ctx.isIdle(), editor: ctx.ui.getEditorText() });
  } });
  pi.on("session_start", (_event, ctx) => log("ready", { session: ctx.sessionManager.getSessionId(), model: ctx.model?.id, provider: ctx.model?.provider }));
  pi.on("input", event => log("input", { source: event.source, ...summarize([{ type: "text", text: event.text }, ...(event.images ?? [])]) }));
  pi.on("message_end", ({ message }) => { if (message.role === "user") log("user", summarize(message.content)); });
  pi.on("agent_settled", () => log("settled"));
  pi.on("session_shutdown", () => log("shutdown"));
}
