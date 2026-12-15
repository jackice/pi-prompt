import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";

const png = { type: "image" as const, mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII=" };

function images(content: unknown) {
  return Array.isArray(content) ? content.flatMap(block => block.type === "image" ? [{
    mime: block.mimeType, sha256: createHash("sha256").update(Buffer.from(block.data, "base64")).digest("hex"),
  }] : []) : [];
}

export default function (pi: ExtensionAPI) {
  const path = process.env.MEDIA_PROBE_LOG;
  if (!path) throw new Error("缺少 MEDIA_PROBE_LOG");
  const log = (event: string, data: object = {}) => appendFileSync(path, JSON.stringify({ event, ...data }) + "\n");
  const faux = fauxProvider({ provider: "media-probe", models: [{ id: "local", input: ["text", "image"] }] });
  faux.setResponses(Array.from({ length: 2 }, () => context => {
    const user = context.messages.findLast(message => message.role === "user");
    log("provider", { images: images(user?.content) });
    return fauxAssistantMessage("MEDIA_DONE");
  }));
  pi.registerProvider(faux.provider);
  pi.on("session_start", () => { log("ready"); });
  pi.on("input", (event, ctx) => {
    if (event.source !== "interactive" || !event.text.startsWith("MEDIA_")) return;
    log("transform", { entries: ctx.sessionManager.getEntries().length, images: images([png]) });
    return { action: "transform", text: event.text, images: [...(event.images ?? []), png] };
  });
  pi.on("input", event => {
    if (event.text === "MEDIA_HANDLED") {
      log("handled");
      return { action: "handled" };
    }
  });
  pi.registerCommand("prompt-attach", { handler: async (args, ctx) => {
    if (args !== "send" || !ctx.isIdle() || ctx.ui.getEditorText().trim()) return;
    log("explicit", { images: images([png]) });
    pi.sendUserMessage([png]);
  } });
  pi.registerCommand("media-barrier", { handler: async (_args, ctx) => {
    log("barrier", { entries: ctx.sessionManager.getEntries().length });
  } });
  pi.on("message_end", ({ message }, ctx) => {
    if (message.role === "user") log("user_end", { images: images(message.content), entries: ctx.sessionManager.getEntries().length });
  });
  pi.on("agent_settled", (_event, ctx) => {
    const users = ctx.sessionManager.getEntries().flatMap(entry => entry.type === "message" && entry.message.role === "user"
      ? [{ id: entry.id, images: images(entry.message.content) }] : []);
    log("settled", { users });
  });
}
