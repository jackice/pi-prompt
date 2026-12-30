import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, InputEvent, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type * as CodingAgent from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import { displayWidth } from "@jackice/pi-ui";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BandEditor } from "../../src/composer/native-editor.ts";
import { wrappedPasteText } from "../../src/attachments/text-paste.ts";
import { createExtension } from "../../src/integration/pi.ts";


vi.mock("@earendil-works/pi-coding-agent", async importOriginal => ({
  ...await importOriginal<typeof CodingAgent>(), VERSION: "1.9.1",
}));
type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => BandEditor;

interface Session {
  ctx: ExtensionContext;
  name: { value: string | undefined };
  factory(): EditorFactory | undefined;
}

function createSession(cwd: string, id: string, name?: string, options: { mode?: string; persist?: boolean; idle?: boolean } = {}): Session {
  const holder = { value: name };
  let factory: EditorFactory | undefined;
  const ctx = {
    mode: options.mode ?? "tui",
    isIdle: () => options.idle ?? true,
    cwd,
    model: undefined,
    ui: {
      theme: {
        fg: (_token: string, text: string) => `\u001b[90m${text}\u001b[39m`,
        bold: (text: string) => text,
      },
      getEditorComponent: () => factory,
      setEditorComponent: (next: EditorFactory | undefined) => {
        factory = next;
      },
      setFooter: () => {},
      setWidget: () => {},
      notify: () => {},
    },
    sessionManager: {
      getSessionId: () => id,
      getSessionFile: () => options.persist === false ? undefined : join(cwd, `${id}.jsonl`),
      getSessionName: () => holder.value,
      getEntries: () => [],
    },
    getContextUsage: () => undefined,
  } as unknown as ExtensionContext;
  return { ctx, name: holder, factory: () => factory };
}

function createApi() {
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>();
  let active: ExtensionContext | undefined;
  const writes: Array<{ id: string; title: string }> = [];
  const transformers: Array<{ transformer: Parameters<ExtensionAPI["registerMarkdownTransformer"]>[0]; options: Parameters<ExtensionAPI["registerMarkdownTransformer"]>[1] }> = [];
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    registerCommand: (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
      commands.set(name, command.handler);
    },
    registerMarkdownTransformer: (transformer: Parameters<ExtensionAPI["registerMarkdownTransformer"]>[0], options: Parameters<ExtensionAPI["registerMarkdownTransformer"]>[1]) => {
      transformers.push({ transformer, options });
    },
    exec: async () => ({ stdout: "", code: 0 }),
    getThinkingLevel: () => "high",
    getSessionName: () => active?.sessionManager.getSessionName(),
    setSessionName: vi.fn((title: string) => {
      if (active) writes.push({ id: active.sessionManager.getSessionId(), title });
    }),
  } as unknown as ExtensionAPI;
  const emit = (event: string, payload: unknown, ctx: ExtensionContext): unknown => {
    if (event === "session_start") active = ctx;
    if (event === "session_shutdown") active = undefined;
    return handlers.get(event)?.(payload, ctx);
  };
  return { pi, emit, writes, commands, transformers };
}

const tui = {
  mode: "fullscreen",
  terminal: { rows: 24, columns: 80 },
  requestRender: () => {},
} as unknown as TUI;
const editorTheme = { borderColor: (text: string) => text, selectList: {} } as unknown as EditorTheme;
const keybindings = { matches: () => false } as unknown as KeybindingsManager;

let agentDir: string;
let cwd: string;

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "pi-prompt-agent-"));
  cwd = mkdtempSync(join(tmpdir(), "pi-prompt-cwd-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
  delete process.env.PI_CODING_AGENT_DIR;
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

function start(session: Session) {
  const { pi, emit } = createApi();
  createExtension(pi);
  emit("session_start", { type: "session_start", reason: "startup" }, session.ctx);
  return emit;
}

function rows(session: Session, width = 40): string[] {
  const factory = session.factory();
  if (!factory) throw new Error("编辑器未安装");
  const editor = factory(tui, editorTheme, keybindings);
  editor.setText("draft");
  return editor.render(width);
}

describe("整轮对话计时", () => {
  let mono: number;

  beforeEach(() => {
    mono = 0;
    vi.useFakeTimers();
    vi.spyOn(performance, "now").mockImplementation(() => mono);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function capture(session: Session, requestRender = vi.fn()) {
    const factory = session.factory();
    if (!factory) throw new Error("编辑器未安装");
    const editor = factory({ ...tui, requestRender } as unknown as TUI, editorTheme, keybindings);
    editor.setText("中文草稿");
    return {
      editor,
      requestRender,
      heading: (width = 80) => stripTerminalSequences(editor.render(width)[0] ?? ""),
      band: (width = 80) => stripTerminalSequences(editor.render(width)[1] ?? ""),
    };
  }

  it("计时器在运行中替换品牌图标，结算后恢复图标", () => {
    const session = createSession(cwd, "placement");
    const emit = start(session);
    const { editor, heading, band } = capture(session);
    emit("agent_start", {}, session.ctx);
    mono = 2000;
    const running = band();
    expect(running).toMatch(/^◷ 2s(?: |$)/);
    expect(running).not.toContain("φ");
    expect(stripTerminalSequences(editor.render(80)[1] ?? "")).toBe(running);
    expect(heading()).not.toContain("◷");
    emit("agent_settled", {}, session.ctx);
    const idle = band();
    expect(idle).not.toContain("◷");
    expect(idle).toContain("φ");
  });

  it("按单调秒边界走时，系统时间回拨不影响计时，结算后恢复图标", () => {
    const session = createSession(cwd, "timer", "计时标题");
    const emit = start(session);
    const { editor, heading, band } = capture(session);
    expect(heading().trim()).toBe("计时标题");
    expect(band()).not.toContain("◷");
    expect(band()).toContain("φ");
    emit("agent_start", {}, session.ctx);

    const samples = [
      [0, "0s"], [999, "0s"], [1000, "1s"], [59000, "59s"], [60000, "1m0s"],
      [3599000, "59m59s"], [3600000, "1h0m0s"], [86400000, "24h0m0s"],
    ] as const;
    for (const [offset, text] of samples) {
      mono = offset;
      vi.setSystemTime(new Date(2026, 11, offset === 1000 ? 4 : 5));
      expect(band()).toMatch(new RegExp(`^◷ ${text}(?: |$)`));
      expect(heading()).not.toContain("◷");
    }
    emit("agent_settled", { aborted: true }, session.ctx);
    mono += 60_000;
    for (const width of [20, 40, 80, 120, 200]) {
      const lines = editor.render(width);
      expect(lines).toHaveLength(3);
      expect(lines.every((line) => displayWidth(line) <= width)).toBe(true);
      expect(stripTerminalSequences(lines[0] ?? "")).not.toContain("◷");
      expect(stripTerminalSequences(lines[1] ?? "")).not.toContain("◷");
      expect(stripTerminalSequences(lines[1] ?? "")).toContain("φ");
    }
    expect(band()).not.toContain("◷");
    expect(band()).toContain("φ");
    expect(editor.getText()).toBe("中文草稿");
    emit("session_tree", {}, session.ctx);
    expect(band()).not.toContain("◷");
    expect(heading().trim()).toBe("计时标题");
    emit("agent_start", {}, session.ctx);
    expect(band()).toMatch(/^◷ 0s(?: |$)/);
  });

  it("重试、压缩和排队续跑的 agent_start 不覆盖本轮开始时间", () => {
    const session = createSession(cwd, "retry");
    const emit = start(session);
    const { band } = capture(session);
    emit("agent_start", {}, session.ctx);
    mono = 1100;
    emit("agent_start", {}, session.ctx);
    expect(band()).toMatch(/^◷ 1s(?: |$)/);
    emit("session_before_compact", {}, session.ctx);
    mono = 2400;
    emit("session_compact", {}, session.ctx);
    emit("agent_start", {}, session.ctx);
    expect(band()).toMatch(/^◷ 2s(?: |$)/);
    mono = 3100;
    emit("agent_start", {}, session.ctx);
    emit("agent_settled", {}, session.ctx);
    expect(band()).not.toContain("◷");
    expect(band()).toContain("φ");
  });

  it("仅活动轮每秒请求一次重绘，结束后 60 秒不再请求", () => {
    const session = createSession(cwd, "tick");
    const emit = start(session);
    const { requestRender } = capture(session);
    emit("agent_start", {}, session.ctx);
    requestRender.mockClear();
    vi.advanceTimersByTime(999);
    expect(requestRender).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(requestRender).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2000);
    expect(requestRender).toHaveBeenCalledTimes(3);
    emit("agent_settled", {}, session.ctx);
    requestRender.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(requestRender).not.toHaveBeenCalled();
  });

  it("原生预设停止计时重绘，重新接管后仍以本轮首次开始计时", async () => {
    writeFileSync(join(agentDir, "pi-prompt.json"), JSON.stringify({ attachments: { enabled: false } }));
    const session = createSession(cwd, "preset");
    const { pi, emit, commands } = createApi();
    createExtension(pi);
    emit("session_start", {}, session.ctx);
    const first = capture(session);
    const command = commands.get("prompt-ui");
    if (!command) throw new Error("命令未注册");
    const ctx = session.ctx as Parameters<typeof command>[1];
    emit("agent_start", {}, ctx);
    await command("preset native", ctx);
    expect(session.factory()).toBeUndefined();
    first.requestRender.mockClear();
    vi.advanceTimersByTime(2000);
    expect(first.requestRender).not.toHaveBeenCalled();

    mono = 2000;
    await command("preset band", ctx);
    const second = capture(session);
    expect(second.band()).toMatch(/^◷ 2s(?: |$)/);
    second.requestRender.mockClear();
    vi.advanceTimersByTime(1000);
    expect(second.requestRender).toHaveBeenCalledTimes(1);
  });

  it("attachments.enabled 开启时运行期拒绝切换 native 并保留编辑器", async () => {
    const session = createSession(cwd, "preset-blocked");
    const { pi, emit, commands } = createApi();
    createExtension(pi);
    emit("session_start", {}, session.ctx);
    const before = session.factory();
    expect(before).toBeDefined();
    const command = commands.get("prompt-ui");
    if (!command) throw new Error("命令未注册");
    const ctx = session.ctx as Parameters<typeof command>[1];
    await command("preset native", ctx);
    expect(session.factory()).toBe(before);
  });

  it("启用响应耗时分段也不改变计时的起点或响应耗时口径", () => {
    writeFileSync(join(agentDir, "pi-prompt.json"), JSON.stringify({ segments: { right: ["elapsed"] } }));
    const session = createSession(cwd, "elapsed");
    const emit = start(session);
    const { editor, band } = capture(session);
    emit("agent_start", {}, session.ctx);
    vi.advanceTimersByTime(2500);
    mono = 2500;
    emit("agent_start", {}, session.ctx);
    vi.advanceTimersByTime(500);
    mono = 3000;
    emit("message_update", { message: { role: "assistant", usage: { output: 0 } } }, session.ctx);
    expect(band()).toMatch(/^◷ 3s(?: |$)/);
    expect(stripTerminalSequences(editor.render(80)[1] ?? "")).toContain("0.5s");
  });

  it("已排队的回调不会在切换编辑器或会话后请求重绘", () => {
    const schedule = vi.spyOn(globalThis, "setInterval");
    const previous = createSession(cwd, "old");
    const emit = start(previous);
    const first = capture(previous);
    emit("agent_start", {}, previous.ctx);
    const earlier = schedule.mock.lastCall?.[0] as (() => void) | undefined;
    expect(earlier).toBeTypeOf("function");
    first.requestRender.mockClear();
    previous.ctx.ui.setEditorComponent(undefined);
    earlier?.();
    expect(first.requestRender).not.toHaveBeenCalled();

    emit("session_shutdown", {}, previous.ctx);
    const current = createSession(cwd, "next");
    emit("session_start", {}, current.ctx);
    const second = capture(current);
    mono = 4100;
    emit("agent_start", {}, current.ctx);
    mono = 5300;
    second.requestRender.mockClear();
    earlier?.();
    emit("agent_settled", {}, previous.ctx);
    expect(second.requestRender).not.toHaveBeenCalled();
    expect(second.band()).toMatch(/^◷ 1s(?: |$)/);
  });

  it("禁用后不显示或调度计时器；ASCII 和 borderless 仍可计时", () => {
    const schedule = vi.spyOn(globalThis, "setInterval");
    const config = join(agentDir, "pi-prompt.json");
    writeFileSync(config, JSON.stringify({ conversationTimer: { enabled: false } }));
    const off = createSession(cwd, "off", "标题");
    const emitOff = start(off);
    const disabled = capture(off);
    emitOff("agent_start", {}, off.ctx);
    expect(disabled.heading().trim()).toBe("标题");
    expect(disabled.band()).not.toContain("◷");
    expect(schedule).not.toHaveBeenCalled();
    emitOff("session_shutdown", {}, off.ctx);

    writeFileSync(config, JSON.stringify({ shape: "borderless", icons: "ascii", brand: { text: "pi" } }));
    const on = createSession(cwd, "on");
    const emitOn = start(on);
    const enabled = capture(on);
    emitOn("agent_start", {}, on.ctx);
    mono = 1000;
    expect(enabled.band()).toMatch(/^1s(?: |$)/);
    expect(enabled.heading()).not.toContain("1s");
    expect(enabled.editor.render(20).at(-1)).toContain("> 中文草稿");
  });
});

describe("PromptExtension Wrapped 展示", () => {
  it("仅注册 user Markdown transformer，发送后折叠边界块而不改变原输入", () => {
    const api = createApi();
    createExtension(api.pi);
    const entry = api.transformers.find(item => item.options?.messageTypes?.includes("user"));
    expect(entry).toBeDefined();
    expect(entry?.options?.messageTypes).toEqual(["user"]);
    const id = "11111111-1111-4111-8111-111111111111";
    const wrapped = wrappedPasteText("line1\nline2", () => id);
    const original = `前文\n${wrapped}\n后文`;
    expect(entry?.transformer(original, { messageType: "user", isStreaming: false, availableWidth: 80 }))
      .toBe("前文\n`[wrapped paste · 2 lines · 11 B]`\n后文");
    expect(original).toContain("--- BEGIN ATTACHMENT paste-11111111-1111-4111-8111-111111111111 ---");
  });
});

describe("PromptExtension 标题", () => {
  it("无名称时右侧为空，不含目录、品牌或占位文本", () => {
    const session = createSession(cwd, "s1");
    start(session);
    const output = rows(session);
    expect(output[0]).toBe("");
    expect(output).toHaveLength(3);
    expect(displayWidth(stripTerminalSequences(output[1] ?? ""))).toBe(40);
    expect(stripTerminalSequences(output[2] ?? "").trimEnd()).toBe("╰─ draft");
    expect(output.join("\n")).not.toContain(cwd);
  });

  it("空白名与仅含控制字符的名称同为右侧为空", () => {
    for (const name of ["   ", "\u001b[31m\u001b[0m", "\u0000\u0007\u202e"]) {
      const session = createSession(cwd, "s2", name);
      start(session);
      const output = rows(session);
      expect(output[0]).toBe("");
      expect(output).toHaveLength(3);
    }
  });

  it("原生名称按 muted 着色并右对齐，行宽不超限", () => {
    const session = createSession(cwd, "s3", "任务甲");
    start(session);
    const [heading] = rows(session);
    expect(heading).toBe(`${" ".repeat(34)}\u001b[90m任务甲\u001b[39m`);
    expect(displayWidth(stripTerminalSequences(heading ?? ""))).toBe(40);
  });

  it("窄宽度按字素簇裁剪并保留省略号", () => {
    const session = createSession(cwd, "s4", "👩\u200D💻 修复登录接口的会话标题");
    start(session);
    const [heading] = rows(session, 12);
    const visible = stripTerminalSequences(heading ?? "");
    expect(displayWidth(visible)).toBeLessThanOrEqual(12);
    expect(visible.trimEnd().endsWith("…")).toBe(true);
    expect(visible).not.toContain("\u200B");
  });

  it("切换会话后延迟到达的旧上下文事件不更新标题", () => {
    const previous = createSession(cwd, "old", "任务甲");
    const current = createSession(cwd, "new", "任务乙");
    const emit = start(current);
    emit("session_info_changed", { type: "session_info_changed", name: "任务甲" }, previous.ctx);
    expect(stripTerminalSequences(rows(current)[0] ?? "").trim()).toBe("任务乙");
  });

  it("重新打开同一会话后，旧 manager 的消息刷新不覆盖当前标题", () => {
    const previous = createSession(cwd, "reopened", "先前名称");
    const current = createSession(cwd, "reopened", "当前名称");
    const emit = start(previous);
    emit("session_shutdown", { type: "session_shutdown" }, previous.ctx);
    emit("session_start", { type: "session_start", reason: "resume" }, current.ctx);
    emit("message_end", { type: "message_end" }, previous.ctx);
    expect(stripTerminalSequences(rows(current)[0] ?? "").trim()).toBe("当前名称");

    current.name.value = "当前会话的新名称";
    emit("message_end", { type: "message_end" }, current.ctx);
    expect(stripTerminalSequences(rows(current)[0] ?? "").trim()).toBe("当前会话的新名称");
  });

  it("会话内改名为当前 manager 的值，不采用事件载荷", () => {
    const session = createSession(cwd, "s5", "任务甲");
    const emit = start(session);
    session.name.value = "任务丙";
    emit("session_info_changed", { type: "session_info_changed", name: "伪造名" }, session.ctx);
    expect(stripTerminalSequences(rows(session)[0] ?? "").trim()).toBe("任务丙");
  });

  it("清空名称后本次会话保持为空", () => {
    const session = createSession(cwd, "s6", "任务甲");
    const emit = start(session);
    session.name.value = undefined;
    emit("session_info_changed", { type: "session_info_changed", name: undefined }, session.ctx);
    expect(rows(session)[0]).toBe("");
  });
});

describe("自动命名", () => {
  const task = "请帮我修复登录接口";
  const input = (text = task, overrides: Partial<InputEvent> = {}): InputEvent => ({ type: "input", text, source: "interactive", ...overrides });
  const config = (value: unknown) => writeFileSync(join(agentDir, "pi-prompt.json"), JSON.stringify(value));

  function launch(session: Session) {
    const host = createApi();
    createExtension(host.pi);
    host.emit("session_start", {}, session.ctx);
    return host;
  }

  it("首个有效任务只写目标会话一次，即使 setter 同步重入且名称尚不可读", () => {
    const session = createSession(cwd, "s1");
    const { pi, emit, writes } = launch(session);
    const event = input();
    const setter = pi.setSessionName;
    vi.mocked(setter).mockImplementationOnce((title) => {
      emit("input", event, session.ctx);
      writes.push({ id: session.ctx.sessionManager.getSessionId(), title });
    });
    expect(emit("input", input("hello"), session.ctx)).toBeUndefined();
    expect(emit("input", event, session.ctx)).toBeUndefined();
    expect(event.text).toBe(task);
    emit("input", input("Review the follow-up task"), session.ctx);
    expect(setter).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([{ id: "s1", title: "修复登录接口" }]);
  });

  it("跳过注入、RPC、排队、命令和无说明的图片", () => {
    const session = createSession(cwd, "s2");
    const { pi, emit } = launch(session);
    for (const event of [input(task, { source: "extension" }), input(task, { source: "rpc" }),
      input(task, { streamingBehavior: "steer" }), input(task, { streamingBehavior: "followUp" }),
      input(" /model"), input("!ls"), input("", { images: [{ type: "image", mimeType: "image/png", data: "" }] })]) {
      expect(emit("input", event, session.ctx)).toBeUndefined();
    }
    expect(pi.setSessionName).not.toHaveBeenCalled();
    emit("input", input(), session.ctx);
    expect(pi.setSessionName).toHaveBeenCalledTimes(1);
  });

  it.each([{ mode: "rpc" }, { persist: false }, { idle: false }])("跳过不符合资格的会话 %j", (options) => {
    const session = createSession(cwd, "s3", undefined, options);
    const { pi, emit } = launch(session);
    emit("input", input(), session.ctx);
    expect(pi.setSessionName).not.toHaveBeenCalled();
  });

  it("保护原生手动名称，观察到清空后仍抑制当前运行实例", () => {
    const session = createSession(cwd, "s4", "手动名称");
    const { pi, emit } = launch(session);
    emit("input", input(), session.ctx);
    session.name.value = undefined;
    emit("session_info_changed", { name: undefined }, session.ctx);
    emit("input", input(), session.ctx);
    expect(pi.setSessionName).not.toHaveBeenCalled();
    expect(rows(session)[0]).toBe("");
  });

  it("切换及重新打开同 ID 时隔离旧输入和名称通知", () => {
    const previous = createSession(cwd, "same");
    const current = createSession(cwd, "same");
    const { emit, writes } = launch(previous);
    emit("input", input("Review the previous task"), previous.ctx);
    emit("session_shutdown", {}, previous.ctx);
    emit("input", input(), previous.ctx);
    emit("session_start", {}, current.ctx);
    emit("session_info_changed", { name: undefined }, previous.ctx);
    emit("input", input("Ignore stale input"), previous.ctx);
    emit("input", input(), current.ctx);
    expect(writes).toEqual([{ id: "same", title: "Review the previous task" }, { id: "same", title: "修复登录接口" }]);
  });

  it("setter 失败后继续传递输入并且本次打开不重试", () => {
    const session = createSession(cwd, "s5");
    const { pi, emit } = launch(session);
    vi.mocked(pi.setSessionName).mockImplementationOnce(() => { throw new Error("write failed"); });
    expect(emit("input", input(), session.ctx)).toBeUndefined();
    emit("input", input("Another task"), session.ctx);
    expect(pi.setSessionName).toHaveBeenCalledTimes(1);
  });

  it("禁用插件时不命名", () => {
    config({ enabled: false });
    const session = createSession(cwd, "s6");
    const { pi, emit } = launch(session);
    emit("input", input(), session.ctx);
    expect(pi.setSessionName).not.toHaveBeenCalled();
  });

  it.each([true, false])("非法配置保留上次有效的 autoName=%s", (autoName) => {
    config({ sessionTitle: { autoName }, shape: "native" });
    const previous = createSession(cwd, "s7");
    const current = createSession(cwd, "s8");
    const { pi, emit } = launch(previous);
    config({ sessionTitle: { autoName: "invalid" } });
    emit("session_shutdown", {}, previous.ctx);
    emit("session_start", {}, current.ctx);
    emit("input", input(), current.ctx);
    expect(pi.setSessionName).toHaveBeenCalledTimes(autoName ? 1 : 0);
    expect(current.factory()).toBeUndefined();
  });
});

describe("预测配置重载安全", () => {
  it.each([
    '{"shape":"invalid","composerPredictions":{"enabled":false}}',
    '{"shape":"invalid","composerPredictions":{"enabled":true}}',
    '{"shape":"invalid"}',
    '{"composerPredictions":{"enabled":"true"}}',
    'null',
    '{',
    '{}',
  ])("曾启用后加载 %s 不得保留旧 opt-in", async (nextConfig) => {
    const path = join(agentDir, "pi-prompt.json");
    writeFileSync(path, JSON.stringify({ shape: "native", sessionTitle: { autoName: false }, composerPredictions: { enabled: true } }));
    const { pi, emit, commands } = createApi();
    createExtension(pi);
    const session = createSession(cwd, "prediction-reload");
    const notify = vi.spyOn(session.ctx.ui, "notify");
    emit("session_start", {}, session.ctx);
    const command = commands.get("prompt-ui");
    if (!command) throw new Error("未注册状态命令");
    await command("status", session.ctx as ExtensionCommandContext);
    expect(notify.mock.calls.at(-1)?.[0]).toContain("predictions=unsupported");
    writeFileSync(path, nextConfig);
    emit("session_shutdown", {}, session.ctx);
    emit("session_start", {}, session.ctx);
    await command("status", session.ctx as ExtensionCommandContext);
    expect(notify.mock.calls.at(-1)?.[0]).toContain("predictions=off");
    if (nextConfig.includes('"shape":"invalid"') || nextConfig === "null" || nextConfig === "{") {
      expect(notify.mock.calls.at(-1)?.[0]).toContain("shape=native");
      emit("input", { type: "input", text: "请修复登录接口", source: "interactive" }, session.ctx);
      expect(pi.setSessionName).not.toHaveBeenCalled();
    }
  });
});

describe("预测热路径来源读取", () => {
  it("running 不读取来源，offered 绘制与接受各复核一次且拒绝无事件的模型替换", async () => {
    vi.useFakeTimers();
    const session = createSession(cwd, "prediction-hot-path");
    const { pi, emit } = createApi();
    const outcome = Promise.withResolvers<{ text: string }>();
    const run = vi.fn(() => outcome.promise);
    const user = { role: "user", content: "请审阅修改", timestamp: 1 };
    const assistant = { role: "assistant", content: [{ type: "text", text: "需要复核" }], stopReason: "stop", timestamp: 2 };
    const entries: Record<string, unknown> = {
      u: { id: "u", parentId: null, type: "message", message: user },
      a: { id: "a", parentId: "u", type: "message", message: assistant },
    };
    const leaf = vi.fn(() => "a");
    const entry = vi.fn((id: string) => entries[id]);
    Object.assign(session.ctx.sessionManager, { getLeafId: leaf, getEntry: entry });
    Object.assign(session.ctx, {
      model: { id: "local", provider: "fixture", api: "fixture-api", name: "local" },
      modelRegistry: { streamSimple() { throw new Error("禁止真实供应商"); } },
      hasPendingMessages: () => false,
    });
    writeFileSync(join(agentDir, "pi-prompt.json"), JSON.stringify({ composerPredictions: { enabled: true }, conversationTimer: { enabled: false } }));
    createExtension(pi, { provider: { supports: () => true, run }, ledger: { started: async () => {}, finished: async () => {} } });
    try {
      emit("session_start", {}, session.ctx);
      const editor = session.factory()!({ ...tui, hasOverlay: () => false } as TUI, editorTheme, keybindings);
      editor.focused = true;
      emit("input", { source: "interactive", text: user.content }, session.ctx);
      emit("before_agent_start", { messageType: "user", prompt: user.content }, session.ctx);
      emit("agent_start", {}, session.ctx);
      emit("message_start", { message: user }, session.ctx);
      emit("message_end", { message: user }, session.ctx);
      emit("message_end", { message: assistant }, session.ctx);
      emit("turn_end", { message: assistant, messageEntryId: "a", outcome: "completed" }, session.ctx);
      emit("agent_settled", { aborted: false }, session.ctx);
      await vi.advanceTimersByTimeAsync(150);
      expect(run).toHaveBeenCalledTimes(1);
      leaf.mockClear(); entry.mockClear();
      editor.render(80);
      expect(leaf).not.toHaveBeenCalled();
      outcome.resolve({ text: "继续复核结果" });
      await vi.advanceTimersByTimeAsync(0);
      leaf.mockClear(); entry.mockClear();
      expect(stripTerminalSequences(editor.render(80).join(""))).toContain("继续复核结果");
      expect(leaf).toHaveBeenCalledTimes(1);
      expect(entry).toHaveBeenCalledExactlyOnceWith("a");
      Object.assign(session.ctx, { model: { ...session.ctx.model } });
      leaf.mockClear();
      editor.handleInput("\x1b[C");
      expect(editor.getText()).toBe("");
      expect(leaf).toHaveBeenCalledTimes(1);
    } finally {
      emit("session_shutdown", {}, session.ctx);
      outcome.resolve({ text: "" });
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });
});
