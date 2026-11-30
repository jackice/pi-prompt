import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import { displayWidth } from "@jackice/pi-ui";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { BandEditor } from "../../src/composer/native-editor.ts";
import { createExtension } from "../../src/integration/pi.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => BandEditor;

interface Session {
  ctx: ExtensionContext;
  name: { value: string | undefined };
  factory(): EditorFactory | undefined;
}

function createSession(cwd: string, id: string, name?: string): Session {
  const holder = { value: name };
  let factory: EditorFactory | undefined;
  const ctx = {
    mode: "tui",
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
      notify: () => {},
    },
    sessionManager: {
      getSessionId: () => id,
      getSessionName: () => holder.value,
      getEntries: () => [],
    },
    getContextUsage: () => undefined,
  } as unknown as ExtensionContext;
  return { ctx, name: holder, factory: () => factory };
}

function createApi() {
  const handlers = new Map<string, Handler>();
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    registerCommand: () => {},
    exec: async () => ({ stdout: "", code: 0 }),
    getThinkingLevel: () => "high",
  } as unknown as ExtensionAPI;
  const emit = (event: string, payload: unknown, ctx: ExtensionContext): void => {
    handlers.get(event)?.(payload, ctx);
  };
  return { pi, emit };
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
