import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

import { createExtension } from "../../src/integration/pi.ts";
import { createPredictionLedger } from "../../src/prediction/usage.ts";

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

function log(event: string, fields: object = {}): void {
  const path = process.env.MEDIA_H3_F3_LOG;
  if (path) appendFileSync(path, JSON.stringify({ event, ...fields }) + "\n");
}

function summarize(content: unknown): Array<{ text: string; imageCount: number }> {
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  const text = blocks.filter((block: any) => block?.type === "text").map((block: any) => block.text).join("");
  const imageCount = blocks.filter((block: any) => block?.type === "image").length;
  return [{ text, imageCount }];
}

export default function h3F3Fixture(pi: ExtensionAPI): void {
  let turn = 0;
  createExtension(pi, {
    provider: {
      supports: () => true,
      async run(request) {
        log("prediction-request", { turn, assistant: request.source.assistantEntryId });
        return { text: "继续检查本地合成结果", usage: { input: 1, output: 1 } };
      },
    },
    ledger: createPredictionLedger({ agentDir: process.env.PI_CODING_AGENT_DIR! }),
  });
  pi.registerProvider("media-h3-f3", {
    api: "media-h3-f3",
    baseUrl: "http://127.0.0.1:1",
    apiKey: "local-only",
    models: [{ id: "local", name: "H3 F3", input: ["text", "image"], reasoning: false, cost, contextWindow: 8192, maxTokens: 64 }],
    streamSimple(model, context) {
      turn += 1;
      log("main-request", {
        turn,
        users: context.messages.filter(message => message.role === "user").flatMap(message => summarize(message.content)),
      });
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "本地合成检查完成，请继续复核" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: Date.now(),
        stopReason: "stop" as const,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost },
      };
      setTimeout(() => {
        stream.push({ type: "done", reason: "stop", message });
        stream.end();
      }, 900);
      return stream;
    },
  });
  pi.on("agent_settled", (_event, ctx) => {
    log("settled", {
      turn,
      leaf: ctx.sessionManager.getLeafId(),
      branch: ctx.sessionManager.getBranch().map(entry => ({
        id: entry.id,
        type: entry.type,
        parent: entry.parentId,
        ...(entry.type === "custom" ? { customType: entry.customType } : {}),
      })),
    });
  });
  pi.on("session_start", (_event, ctx) => {
    log("ready");
    ctx.ui.onTerminalInput(data => {
      queueMicrotask(() => log("handleInput", { data, text: ctx.ui.getEditorText() }));
      return undefined;
    });
  });
}
