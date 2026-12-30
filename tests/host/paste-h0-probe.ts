import { appendFileSync } from "node:fs";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";

export default function pasteH0Probe(pi: ExtensionAPI): void {
  const logPath = process.env.PASTE_H0_LOG!;
  const log = (event: string, data: object = {}) => {
    appendFileSync(logPath, JSON.stringify({ event, ...data }) + "\n");
  };
  const provider = fauxProvider({
    provider: "paste-h0",
    models: [{ id: "local", input: ["text", "image"] }],
  });
  pi.registerProvider(provider.provider);

  const summarize = (content: unknown) => {
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    return {
      text: blocks
        .filter((block): block is { type: "text"; text: string } => typeof block === "object" && block !== null && "type" in block && block.type === "text")
        .map((block) => block.text)
        .join(""),
      imageCount: blocks.filter((block) => typeof block === "object" && block !== null && "type" in block && block.type === "image").length,
    };
  };

  pi.on("session_start", (_event, ctx) => {
    provider.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage("H0_DONE")));
    log("ready", {
      mode: ctx.mode,
      agentDir: getAgentDir(),
      sessionId: ctx.sessionManager.getSessionId(),
      hasEditor: ctx.ui.getEditorComponent() !== undefined,
    });
  });
  pi.registerShortcut("f8", {
    description: "Log current editor text",
    handler: (ctx) => {
      log("editor-observed", { text: ctx.ui.getEditorText() });
    },
  });
  pi.on("input", (event) => {
    log("input", { source: event.source, text: event.text, images: event.images?.length ?? 0 });
  });
  pi.on("message_start", (event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    log("message_start", {
      role: event.message.role,
      userIds: branch
        .filter((entry) => entry.type === "message" && entry.message.role === "user")
        .map((entry) => entry.id),
      assistantIds: branch
        .filter((entry) => entry.type === "message" && entry.message.role === "assistant")
        .map((entry) => entry.id),
    });
  });
  pi.on("agent_settled", () => {
    log("settled");
  });
  pi.on("message_end", (event, ctx) => {
    if (event.message.role === "user") {
      log("user_end", { content: summarize(event.message.content), branchLeaf: ctx.sessionManager.getLeafId() });
    }
  });
  pi.on("tool_execution_end", (event) => {
    const result = event.result;
    let content: unknown = result;
    if (result && typeof result === "object" && "content" in result) content = result.content;
    log("tool_end", {
      toolName: event.toolName,
      isError: event.isError,
      result: summarize(content),
    });
  });

  pi.registerCommand("h0-overlay", {
    description: "H0 overlay focus probe",
    handler: async (_args, ctx) => {
      log("overlay-open");
      const result = await ctx.ui.custom<string>((tui, _theme, _keys, done) => {
        log("overlay-component", { overlay: tui.hasOverlay(), rows: tui.terminal.rows, columns: tui.terminal.columns });
        return {
          render: () => ["H0_OVERLAY_VISIBLE"],
          invalidate() {},
          handleInput(data: string) {
            log("overlay-key", { data, overlay: tui.hasOverlay() });
            if (data === "\r") done("entered");
            else if (data === "\x1b") done("esc");
          },
          dispose() { log("overlay-dispose"); },
        };
      }, { overlay: true, blocked: { kind: "question", message: "H0 overlay" } });
      log("overlay-result", { result });
    },
  });

  pi.registerCommand("h0-paste", {
    description: "H0 pasteToEditor probe",
    handler: async (args, ctx) => {
      const count = Number(args || "60");
      const text = Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n");
      log("paste-before", { editor: ctx.ui.getEditorText() });
      ctx.ui.pasteToEditor(text);
      log("paste-after", { editorLength: ctx.ui.getEditorText().length, expectedLength: text.length });
    },
  });

  pi.registerCommand("h0-state", {
    description: "H0 editor state probe",
    handler: async (_args, ctx) => {
      log("state", { editor: ctx.ui.getEditorText(), editorLength: ctx.ui.getEditorText().length });
    },
  });

  pi.registerCommand("h0-text", {
    description: "H0 pure text persistence probe",
    handler: async () => {
      provider.setResponses([fauxAssistantMessage("H0_TEXT_DONE")]);
      pi.sendUserMessage("H0_PLAIN_TEXT");
    },
  });

  pi.registerCommand("h0-read", {
    description: "H0 read outside cwd probe",
    handler: async (args) => {
      const requested = args.trim() || process.env.PASTE_H0_READ!;
      provider.setResponses([
        fauxAssistantMessage(fauxToolCall("read", { path: requested }, { id: "h0-read" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("H0_READ_DONE"),
      ]);
      pi.sendUserMessage("H0_READ_REQUEST");
    },
  });

}
