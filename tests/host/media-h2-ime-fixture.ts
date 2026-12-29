import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

function log(event: string, data: object = {}): void {
  const path = process.env.MEDIA_H2_IME_LOG;
  if (path) appendFileSync(path, JSON.stringify({ event, ...data }) + "\n");
}

function isTextBlock(value: unknown): value is { type: "text"; text: string } {
  return typeof value === "object" && value !== null && "type" in value && value.type === "text" &&
    "text" in value && typeof value.text === "string";
}

function isImageBlock(value: unknown): boolean {
  return typeof value === "object" && value !== null && "type" in value && value.type === "image";
}

function summarize(content: unknown): { text: string; images: number } {
  const blocks: unknown[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  const text = blocks.filter(isTextBlock).map(block => block.text).join("");
  const images = blocks.filter(isImageBlock).length;
  return { text, images };
}

export default function h2ImeFixture(pi: ExtensionAPI): void {
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  pi.registerProvider("media-h2-ime", {
    api: "media-h2-ime",
    baseUrl: "http://127.0.0.1:1",
    apiKey: "local-only",
    models: [{ id: "local", name: "H2 IME", input: ["text", "image"], reasoning: false, cost, contextWindow: 8192, maxTokens: 32 }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      log("provider-request", {
        users: context.messages.filter(message => message.role === "user").map(message => summarize(message.content)),
      });
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "H2_IME_DONE" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: Date.now(),
        stopReason: "stop" as const,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost },
      };
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
      return stream;
    },
  });
  pi.on("session_start", () => log("ready"));
  pi.on("message_end", ({ message }) => {
    if (message.role === "user") log("user", summarize(message.content));
  });
}
