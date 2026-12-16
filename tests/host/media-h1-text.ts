import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

// H1 宿主夹具只提供离线模型与公开事件屏障，不注册或替代任何附件行为。
export default function (pi: ExtensionAPI): void {
  const log = (event: string, value: object = {}) => {
    appendFileSync(process.env.MEDIA_H1_LOG!, JSON.stringify({ event, ...value }) + "\n");
  };
  const summarize = (content: unknown) => {
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    return {
      text: blocks.filter(block => block.type === "text").map(block => block.text).join(""),
      imageCount: blocks.filter(block => block.type === "image").length,
    };
  };
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  pi.registerProvider("media-h1-fixture", {
    api: "media-h1-fixture", apiKey: "local-fixture-only", baseUrl: "http://127.0.0.1:1",
    models: [{ id: "local", name: "H1 本地验收", input: ["text", "image"], reasoning: false, cost, contextWindow: 8192, maxTokens: 64 }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      log("provider", { users: context.messages.filter(message => message.role === "user").map(message => summarize(message.content)) });
      const message = {
        role: "assistant" as const, content: [{ type: "text" as const, text: "H1_FIXTURE_DONE" }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: "stop" as const,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost },
      };
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
      return stream;
    },
  });
  pi.registerCommand("media-h1-barrier", {
    description: "H1 离线验收公开命令屏障",
    handler: async (args, ctx) => {
      log("barrier", { token: args, session: ctx.sessionManager.getSessionId() });
    },
  });
  pi.on("session_start", (_event, ctx) => log("ready", { session: ctx.sessionManager.getSessionId(), model: ctx.model?.id, provider: ctx.model?.provider }));
  pi.on("session_shutdown", () => log("shutdown"));
  pi.on("input", event => {
    log("input", { source: event.source, text: event.text, imageCount: event.images?.length ?? 0 });
  });
  pi.on("message_end", ({ message }) => {
    if (message.role === "user") log("user", summarize(message.content));
  });
  pi.on("agent_settled", () => log("settled"));
}
