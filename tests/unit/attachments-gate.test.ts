import { describe, expect, it, vi } from "vitest";

import { decideAttachmentGate, type AttachmentGateDecision, type AttachmentGateMode } from "../../src/attachments/gate.ts";

function input(overrides: Partial<Parameters<typeof decideAttachmentGate>[0]> = {}) {
  return {
    items: [{ status: "ready" }],
    attempt: false,
    modelSupportsImages: true,
    idle: true,
    mode: "text" as const,
    hasText: true,
    hasMarkers: true,
    ...overrides,
  };
}

describe("H2 共享附件提交门禁", () => {
  it("无扩展附件始终原生放行", () => {
    for (const mode of ["text", "inline", "followUp"] as const) {
      expect(decideAttachmentGate(input({ items: [], mode, hasText: false, hasMarkers: false }))).toEqual({
        allow: true,
        mode: "native",
      });
    }
  });

  it("ready 正文放行；纯标记走 inline；空正文无标记拒绝", () => {
    expect(decideAttachmentGate(input())).toEqual({ allow: true, mode: "text" });
    expect(decideAttachmentGate(input({ mode: "inline", hasText: false }))).toEqual({ allow: true, mode: "inline" });
    expect(decideAttachmentGate(input({ hasText: false, hasMarkers: false }))).toMatchObject({
      allow: false,
      reason: "empty",
    });
  });

  it("preparing、failed、reserved、非视觉、忙碌、followUp 均拒绝", () => {
    expect(decideAttachmentGate(input({ items: [{ status: "preparing" }] }))).toMatchObject({
      allow: false,
      reason: "not_ready",
    });
    expect(decideAttachmentGate(input({ items: [{ status: "ready" }, { status: "failed" }] }))).toMatchObject({
      allow: false,
      reason: "failed",
    });
    expect(decideAttachmentGate(input({ attempt: true }))).toMatchObject({ allow: false, reason: "reserved" });
    expect(decideAttachmentGate(input({ modelSupportsImages: false }))).toMatchObject({
      allow: false,
      reason: "no_vision",
    });
    expect(decideAttachmentGate(input({ idle: false }))).toMatchObject({ allow: false, reason: "busy" });
    expect(decideAttachmentGate(input({ mode: "followUp" }))).toMatchObject({
      allow: false,
      reason: "follow_up",
    });
  });

  it("inline 模式普通正文拒绝", () => {
    expect(decideAttachmentGate(input({ mode: "inline", hasText: true }))).toMatchObject({
      allow: false,
      reason: "inline_text",
    });
  });
});

describe("BandEditor 前置终端输入预检", () => {
  async function editorWith(
    gate: (input: { mode: AttachmentGateMode; hasText: boolean; hasMarkers: boolean }) => AttachmentGateDecision =
      vi.fn(() => ({ allow: true as const, mode: "text" as const })),
    options: {
      pasteMenu?: unknown;
      items?: Array<{ id: string; ordinal: number; status: string; kind?: string; reference?: string }>;
    } = {},
  ) {
    const { BandEditor } = await import("../../src/composer/native-editor.ts");
    const keybindings = {
      matches: (data: string, action: string) =>
        (action === "app.message.followUp" && data === "\x1b\r") ||
        (action === "tui.input.submit" && data === "\r") ||
        (action === "tui.input.newLine" && data === "\n"),
      getKeys: (action: string) => (action === "tui.input.submit" ? ["enter"] : []),
    };
    const tui = { mode: "fullscreen", terminal: { rows: 24, columns: 80 }, requestRender: () => {} };
    const theme = { borderColor: (text: string) => text, selectList: {} };
    const warning = vi.fn();
    const items = options.items ?? [{ id: "a1", ordinal: 1, status: "ready" }];
    const editor = new BandEditor(tui as never, theme as never, keybindings as never, {
      renderTitle: () => "",
      renderBands: () => ({ status: "" }),
      prefix: () => "> ",
      ascii: () => true,
      attachmentDraft: { list: () => items, remove: () => true },
      attachmentGate: gate,
      attachmentWarning: warning,
      ...(options.pasteMenu ? { pasteMenu: options.pasteMenu as never } : {}),
    });
    (editor as unknown as { focused: boolean }).focused = true;
    return { editor, gate, warning };
  }

  it("Applying 阶段拦截 Enter/Alt+Enter，保留正文、marker 与附件身份", async () => {
    const REF = "[Local attachment: paste-11111111-1111-4111-8111-111111111111.md; read path: \"/tmp/x.md\"]";
    const menu = {
      open: () => false, enqueue: () => true, enqueueInput: () => true, enqueueMedia: () => true,
      active: () => true, visible: () => false, escape: () => {},
    };
    const gate = vi.fn(() => ({ allow: false as const, reason: "not_ready" as const, message: "preparing" }));
    const items = [{ id: "f1", ordinal: 1, status: "preparing", kind: "text-file", reference: REF }];
    const { editor, warning } = await editorWith(gate, { pasteMenu: menu, items });
    editor.setText("正文");
    editor.syncAttachments();
    expect(editor.getText()).toBe("正文[file #1]");
    expect(editor.preflightTerminalInput("\r")).toEqual({ consume: true });
    expect(editor.preflightTerminalInput("\x1b\r")).toEqual({ consume: true });
    expect(editor.getText()).toBe("正文[file #1]");
    expect(editor.attachmentText()).toBe("正文" + REF);
    expect(gate).toHaveBeenCalledWith(expect.objectContaining({ mode: "text", hasText: true, hasMarkers: true }));
    expect(gate).toHaveBeenCalledWith(expect.objectContaining({ mode: "followUp" }));
    expect(warning).toHaveBeenCalledWith("preparing");
  });

  it("Applying 阶段即使附件门禁放行也拦截提交并保留草稿", async () => {
    const menu = {
      open: () => false, enqueue: () => true, enqueueInput: () => true, enqueueMedia: () => true,
      active: () => true, visible: () => false, escape: () => {},
    };
    const gate = vi.fn(() => ({ allow: true as const, mode: "text" as const }));
    const { editor, warning } = await editorWith(gate, { pasteMenu: menu });
    editor.setText("草稿正文");
    expect(editor.preflightTerminalInput("\r")).toEqual({ consume: true });
    expect(editor.getText()).toBe("草稿正文");
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("准备中"));
  });

  it("菜单可见（MenuPending）期间 Enter 交还 overlay，不误触附件门禁", async () => {
    const menu = {
      open: () => false, enqueue: () => true, enqueueInput: () => true, enqueueMedia: () => true,
      active: () => true, visible: () => true, escape: () => {},
    };
    const gate = vi.fn(() => ({ allow: false as const, reason: "not_ready" as const, message: "preparing" }));
    const { editor } = await editorWith(gate, { pasteMenu: menu });
    editor.setText("正文");
    expect(editor.preflightTerminalInput("\r")).toBeUndefined();
    expect(gate).not.toHaveBeenCalled();
  });

  it("阻断提交时消费输入并保留草稿/标记，允许时交还宿主", async () => {
    const { editor, gate, warning } = await editorWith(
      vi.fn(() => ({ allow: false as const, reason: "failed" as const, message: "failed attachment" })),
    );
    editor.setText("hello");
    expect(editor.preflightTerminalInput("\r")).toEqual({ consume: true });
    expect(editor.getText()).toBe("hello");
    expect(gate).toHaveBeenCalledWith(expect.objectContaining({ mode: "text", hasText: true, hasMarkers: false }));
    expect(warning).toHaveBeenCalledWith("failed attachment");

    const allow = await editorWith();
    allow.editor.setText("hello");
    expect(allow.editor.preflightTerminalInput("\r")).toBeUndefined();
  });

  it("slash 命令与 Shift+Enter 换行不进入附件门禁", async () => {
    const { editor, gate } = await editorWith();
    editor.setText("/sources status");
    expect(editor.preflightTerminalInput("\r")).toBeUndefined();
    editor.setText("hello");
    expect(editor.preflightTerminalInput("\x1b[13;2~")).toBeUndefined();
    expect(gate).not.toHaveBeenCalled();
  });

  it("原扩展快捷键优先且只调用一次", async () => {
    const { editor, gate } = await editorWith();
    const shortcut = vi.fn(() => true);
    editor.onExtensionShortcut = shortcut;
    editor.setText("hello");
    expect(editor.preflightTerminalInput("\r")).toEqual({ consume: true });
    expect(shortcut).toHaveBeenCalledTimes(1);
    expect(gate).not.toHaveBeenCalled();
  });

  it("Kitty 键盘释放事件不触发扩展快捷键或提交门禁", async () => {
    const { editor, gate } = await editorWith();
    const shortcut = vi.fn(() => true);
    editor.onExtensionShortcut = shortcut;
    editor.setText("hello");
    expect(editor.preflightTerminalInput("\x1b[1;1:3P")).toBeUndefined();
    expect(editor.preflightTerminalInput("\x1b[13;1:3u")).toBeUndefined();
    expect(shortcut).not.toHaveBeenCalled();
    expect(gate).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("hello");
  });

  it("autocomplete 打开时先完成补全，不触发门禁", async () => {
    const { editor, gate } = await editorWith();
    editor.setText("H2_COMP");
    const confirm = vi.fn(() => "applied" as const);
    (editor as unknown as { isShowingAutocomplete: () => boolean; confirmAutocomplete: () => "applied" }).isShowingAutocomplete = () => true;
    (editor as unknown as { confirmAutocomplete: () => "applied" }).confirmAutocomplete = confirm;
    expect(editor.preflightTerminalInput("\r")).toEqual({ consume: true });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(gate).not.toHaveBeenCalled();
  });
});
