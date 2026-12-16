import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { setImmediate as immediate } from "node:timers/promises";
import type * as CodingAgent from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import { it, vi } from "vitest";
import type { BandEditor } from "../../src/composer/native-editor.ts";
import { createExtension } from "../../src/integration/pi.ts";

interface OriginalPerformance {
  status: string;
  summaries: unknown[];
  samples: ({ id: string } & Record<`${"running" | "offered"}${"Visible" | "Input"}Ms`, number[]>)[];
}

// 显式运行 COMPOSER_HOT_PATH=1；不是发布门禁，也不替代官方宿主 PTY 原测。
// 只令集成层进入已知版本分支；实际 CustomEditor 仍来自项目安装依赖。
vi.mock("@earendil-works/pi-coding-agent", async importOriginal => ({
  ...await importOriginal<typeof CodingAgent>(), VERSION: "1.9.1",
}));

it.skipIf(process.env.COMPOSER_HOT_PATH !== "1")("离线 running/offered handler、来源复核与 render 有界微测", async () => {
  const warmup = 2;
  const samples = 12;
  const base = resolve("docs/evidence/conversation-ux/release-runtime-2026-12-14");
  const originals = ["performance-final", "performance-retest"].map(name => {
    const path = join(base, name, "result.json");
    const raw = readFileSync(path);
    const report: OriginalPerformance = JSON.parse(raw.toString());
    return { name, sha256: createHash("sha256").update(raw).digest("hex"), status: report.status,
      summaries: report.summaries, tails: report.samples.flatMap(row =>
        (["running", "offered"] as const).map(phase => ({ id: row.id, phase, samples: row[`${phase}VisibleMs`].map((wallMs: number, index: number) => ({
          index, wallMs, handlerMs: row[`${phase}InputMs`][index], outsideHandlerMs: wallMs - row[`${phase}InputMs`][index]!,
        })).sort((a: { wallMs: number }, b: { wallMs: number }) => b.wallMs - a.wallMs).slice(0, 2) }))) };
  });
  assert.equal(originals[0]!.status, "FAIL");
  const directory = mkdtempSync(join(tmpdir(), "composer-hot-path-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const result: Record<string, unknown> = { scope: "offline real controller + BandEditor; fixture facade, VERSION gate 1.9.1 only, installed editor dependencies unchanged",
    realProviderRequests: 0, originalEvidence: originals, warmup, samplesPerCell: samples, sourceFiles: Object.fromEntries(
      ["src/composer/native-editor.ts", "src/integration/pi.ts"].map(path => [path, createHash("sha256").update(readFileSync(path)).digest("hex")])) };
  const rows: object[] = [];
  let worker: Worker | undefined;
  try {
    const scheduling: object[] = [];
    worker = new Worker("const {parentPort}=require('node:worker_threads'); parentPort.on('message', value=>parentPort.postMessage(value));", { eval: true });
    await once(worker, "online");
    for (let index = 0; index < warmup + samples; index++) {
      let start = performance.now();
      await immediate();
      const immediateMs = performance.now() - start;
      const reply = once(worker, "message");
      start = performance.now(); worker.postMessage(index); await reply;
      const workerRoundTripMs = performance.now() - start;
      if (index >= warmup) scheduling.push({ immediateMs, workerRoundTripMs });
    }
    result.schedulingControls = scheduling;
    for (const enabled of [false, true]) {
      const agentDir = join(directory, enabled ? "on" : "off");
      // 独立配置目录；不读账户、不注册真实 provider、不执行外部命令。
      mkdirSync(agentDir);
      process.env.PI_CODING_AGENT_DIR = agentDir;
      writeFileSync(join(agentDir, "pi-prompt.json"), JSON.stringify({ composerPredictions: { enabled }, git: { enabled: false }, conversationTimer: { enabled: false }, sessionTitle: { autoName: false } }));
      const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
      let factory: ((tui: TUI, theme: EditorTheme, keys: KeybindingsManager) => BandEditor) | undefined;
      let editor: BandEditor;
      const user = { role: "user", content: "请审阅修改", timestamp: 1 };
      const assistant = { role: "assistant", content: [{ type: "text", text: "需要复核" }], stopReason: "stop", timestamp: 2 };
      const entries: Record<string, unknown> = { u: { id: "u", parentId: null, type: "message", message: user }, a: { id: "a", parentId: "u", type: "message", message: assistant } };
      const outcome = Promise.withResolvers<{ text: string }>();
      let calls = 0;
      const ctx = { mode: "tui", cwd: directory, isIdle: () => true, hasPendingMessages: () => false,
        model: { id: "local", provider: "fixture", api: "fixture-api", name: "local" },
        modelRegistry: { streamSimple() { throw new Error("禁止真实供应商"); } },
        sessionManager: { getSessionId: () => agentDir, getSessionFile: () => join(agentDir, "session.jsonl"), getSessionName: () => undefined,
          getLeafId: () => "a", getEntry: (id: string) => entries[id], getEntries: () => [] },
        getContextUsage: () => undefined,
        ui: { theme: { fg: (_token: string, text: string) => text, bold: (text: string) => text }, notify() {}, setFooter() {}, setWidget() {},
          getEditorComponent: () => factory, setEditorComponent: (next: typeof factory) => { factory = next; } },
      } as unknown as ExtensionContext;
      const pi = { on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(event, handler), registerCommand() {},
        getThinkingLevel: () => "high", getSessionName: () => undefined, exec: async () => { throw new Error("禁止外部命令"); } } as unknown as ExtensionAPI;
      const extension = createExtension(pi, { provider: { supports: () => true, run: () => { calls++; return outcome.promise; } },
        ledger: { started: async () => {}, finished: async () => {} } });
      const emit = (event: string, payload: object = {}) => handlers.get(event)?.(payload, ctx);
      let sourceCalls = 0;
      let sourceWallMs = 0;
      // 只在离线对象上计时并原样转发，官方宿主和生产方法均未替换。
      const check = Reflect.get(extension, "predictionSourceCurrent").bind(extension);
      Reflect.set(extension, "predictionSourceCurrent", (...args: unknown[]) => {
        sourceCalls++; const start = performance.now();
        try { return check(...args); } finally { sourceWallMs += performance.now() - start; }
      });
      try {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        emit("session_start");
        editor = factory!({ mode: "fullscreen", terminal: { rows: 24, columns: 120 }, requestRender() {}, hasOverlay: () => false } as unknown as TUI,
          { borderColor: (text: string) => text, selectList: {} } as unknown as EditorTheme, { matches: () => false } as unknown as KeybindingsManager);
        editor.focused = true;
        emit("input", { source: "interactive", text: user.content }); emit("before_agent_start", { messageType: "user", prompt: user.content }); emit("agent_start");
        emit("message_start", { message: user }); emit("message_end", { message: user }); emit("message_end", { message: assistant });
        emit("turn_end", { message: assistant, messageEntryId: "a", outcome: "completed" }); emit("agent_settled", { aborted: false });
        await vi.advanceTimersByTimeAsync(150);
        vi.useRealTimers();
        assert.equal(calls, Number(enabled));
        for (const phase of ["running", "offered"] as const) {
          if (phase === "offered") { outcome.resolve({ text: "x".repeat(36) + " continue deterministic checks" }); await immediate(); }
          for (const matching of phase === "running" ? [true] : [false, true]) {
            for (let index = 0; index < warmup + samples; index++) {
              editor.setText("x".repeat(35)); editor.render(120);
              sourceCalls = 0; sourceWallMs = 0;
              let cpu = process.cpuUsage(); let start = performance.now();
              editor.handleInput(matching ? "x" : "a");
              const handlerWallMs = performance.now() - start;
              const handlerCpu = process.cpuUsage(cpu);
              const handlerSourceCalls = sourceCalls; const handlerSourceWallMs = sourceWallMs;
              sourceCalls = 0; sourceWallMs = 0; cpu = process.cpuUsage(); start = performance.now();
              const rendered = editor.render(120);
              const renderWallMs = performance.now() - start;
              const renderCpu = process.cpuUsage(cpu);
              assert.equal(editor.getText(), "x".repeat(35) + (matching ? "x" : "a"));
              assert.ok(rendered.length > 0);
              assert.equal(sourceCalls, enabled && phase === "offered" ? 1 : 0);
              if (index >= warmup) rows.push({ enabled, phase, matching, index: index - warmup, handlerWallMs, handlerCpuUs: handlerCpu.user + handlerCpu.system,
                handlerSourceCalls, handlerSourceWallMs, renderWallMs, renderCpuUs: renderCpu.user + renderCpu.system, renderSourceCalls: sourceCalls, renderSourceWallMs: sourceWallMs });
            }
          }
        }
        assert.equal(calls, Number(enabled));
      } finally { vi.useRealTimers(); emit("session_shutdown"); outcome.resolve({ text: "" }); await immediate(); }
    }
    result.rows = rows;
    result.limitations = ["秒级12样本定位，不签P95稳定性；不替代原准确FAIL。", "CPU为进程累计值，包含计时开销；wall-CPU差不是OS抢占的证明。", "setImmediate与worker回声只隔离事件循环/跨线程调度控制，不能归因原PTY长尾。", "未测PTY、ANSI传输、终端绘制或官方1.9.1内部renderer，版本门仅由离线fixture声明。", "来源复核计时仅在隔离对象转发包装；handler/render原逻辑没有改动。"];
    const output = process.env.COMPOSER_HOT_PATH_OUTPUT;
    if (output) writeFileSync(output, JSON.stringify(result, null, 2) + "\n");
    console.log(JSON.stringify({ samples: rows.length, originalStatuses: originals.map(row => row.status), output: output ?? "not persisted" }));
  } finally {
    await worker?.terminate();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(directory, { recursive: true, force: true });
  }
}, 5000);
