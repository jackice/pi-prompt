import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";

export default function (pi: ExtensionAPI) {
  const { TIMER_PROBE_LOG: path, TIMER_PROBE_CASE: scenario } = process.env;
  if (!path || !scenario) throw new Error("缺少计时探针配置");
  const log = (event: string, data: object = {}) => {
    appendFileSync(path, JSON.stringify({ ms: performance.now(), event, ...data }) + "\n");
  };
  let queued = false;
  pi.on("session_start", () => pi.setSessionName("计时探针标题"));
  pi.on("agent_start", () => log("agent_start"));
  pi.on("agent_end", () => log("agent_end"));
  pi.on("agent_settled", ({ aborted }) => log("agent_settled", { aborted }));
  pi.on("turn_end", ({ outcome, turnIndex }) => log("turn_end", { outcome, turnIndex }));
  pi.on("ui_prompt_start", ({ kind }) => log("ui_prompt_start", { kind }));
  pi.on("ui_prompt_end", () => log("ui_prompt_end"));
  pi.on("tool_execution_start", ({ toolName }) => log("tool_execution_start", { toolName }));
  pi.on("tool_execution_end", ({ isError }) => log("tool_execution_end", { isError }));
  pi.on("tool_call", async (event, ctx) => {
    if (!scenario.startsWith("approval") || event.toolName !== "bash") return;
    const allowed = await ctx.ui.confirm("TIMER_APPROVAL", "允许执行本地计时夹具？");
    log("approval_answer", { allowed });
    if (!allowed) return { block: true, reason: "TIMER_APPROVAL_DECLINED" };
  });
  pi.on("agent_end", () => {
    if (scenario !== "queue" || queued) return;
    queued = true;
    log("enqueue_follow_up");
    pi.sendUserMessage("TIMER_QUEUED_INPUT", { deliverAs: "followUp" });
  });
  pi.on("session_before_compact", async (event) => {
    log("session_before_compact", { reason: event.reason, willRetry: event.willRetry });
    await delay(1150, undefined, { signal: event.signal });
    return {
      compaction: {
        summary: "Synthetic timer fixture summary.",
        firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
      },
    };
  });
  pi.on("session_compact", ({ reason, willRetry }) => log("session_compact", { reason, willRetry }));
  pi.on("session_compact_failed", ({ reason, errorMessage }) => log("session_compact_failed", { reason, errorMessage }));

  const faux = fauxProvider({ provider: "timer-probe", models: [{ id: "local" }] });
  const shell = (command: string, id: string) => fauxAssistantMessage(fauxToolCall("bash", { command }, { id }), { stopReason: "toolUse" });
  const done = fauxAssistantMessage("TIMER_DONE");
  const responses = {
    tools: [shell("sleep 3; printf TIMER_TOOL_1", "timer-tool-1"), shell("printf TIMER_TOOL_2", "timer-tool-2"), done],
    retry: [fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 Too Many Requests" }), done],
    compaction: [fauxAssistantMessage("TIMER_SEED"), fauxAssistantMessage("", { stopReason: "error", errorMessage: "maximum context length exceeded" }), done],
    queue: [async () => {
      await delay(1150);
      return fauxAssistantMessage("TIMER_FIRST");
    }, done],
    "approval-yes": [shell("sleep 1; touch timer-approved", "timer-approved"), done],
    "approval-no": [shell("touch timer-approved", "timer-declined"), done],
    abort: [async (_context, options) => {
      await delay(15_000, undefined, { signal: options?.signal });
      return done;
    }],
  } satisfies Record<string, Parameters<typeof faux.setResponses>[0]>;
  const steps = responses[scenario as keyof typeof responses];
  if (!steps) throw new Error("未知计时探针场景");
  faux.setResponses(steps.map((step, index) => async (context, options) => {
    log("provider_request", { request: index + 1 });
    return typeof step === "function" ? step(context, options) : step;
  }));
  pi.registerProvider(faux.provider);
}
