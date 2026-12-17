import { displayWidth } from "@jackice/pi-ui";
import { CURSOR_MARKER, stripTerminalSequences } from "@earendil-works/pi-tui";
import type { EditorTheme, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import type { KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import { BandEditor, type BandEditorSource } from "../../src/composer/native-editor.ts";

function createEditor(
  status = "φ > GPT high   2% ───────── 500K",
  rows = 24,
  prefix = "╰─ ",
  title: string | (() => string) = "~/dev/pi-prompt",
  detail?: string,
  prediction?: { candidate(): string | null; isCurrent(): boolean },
  importMedia?: (paths: readonly string[]) => boolean,
  attachmentDraft?: BandEditorSource["attachmentDraft"],
  submitAttachments?: () => boolean,
  attachmentWarning?: (message: string) => void,
) {
  const tui = {
    mode: "fullscreen",
    terminal: { rows, columns: 80 },
    requestRender: () => {},
  } as unknown as TUI;
  const theme = {
    borderColor: (text: string) => text,
    selectList: {},
  } as unknown as EditorTheme;
  const keybindings = { matches: (data: string, action: string) => data === "\x1b\r" && action === "app.message.followUp" } as unknown as KeybindingsManager;
  return new BandEditor(tui, theme, keybindings, {
    renderBands: () => ({ status, detail }),
    renderTitle: typeof title === "function" ? title : () => title,
    prefix: () => prefix,
    ascii: () => false,
    ...(prediction ? { prediction } : {}),
    ...(importMedia ? { importMedia } : {}),
    ...(attachmentDraft ? { attachmentDraft } : {}),
    ...(submitAttachments ? { submitAttachments } : {}),
    ...(attachmentWarning ? { attachmentWarning } : {}),
  });
}

function event(patch: Partial<TuiMouseEvent>): TuiMouseEvent {
  return {
    type: "click",
    button: "left",
    x: 0,
    y: 0,
    screenX: 0,
    screenY: 0,
    width: 40,
    height: 10,
    shift: false,
    alt: false,
    ctrl: false,
    ...patch,
  };
}

describe("BandEditor", () => {
  function attached(submitAttachments?: () => boolean) {
    const items: { id: string; ordinal: number; status: string }[] = [];
    const remove = vi.fn((id: string) => {
      const index = items.findIndex(item => item.id === id);
      if (index < 0) return false;
      items.splice(index, 1);
      return true;
    });
    const editor = createEditor(undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { list: () => items, remove }, submitAttachments);
    const add = (id = "image-a", ordinal = 1) => {
      items.push({ id, ordinal, status: "ready" });
      editor.syncAttachments();
    };
    return { editor, items, remove, add };
  }

  it("在真实中文光标插入身份标记，手写编号保留为正文", () => {
    const { editor, add } = attached();
    editor.setText("手写#1 中文尾");
    editor.handleInput("\x1b[D");
    add();
    expect(editor.getText()).toBe("手写#1 中文▧ #1尾");
    expect(editor.attachmentText()).toBe("手写#1 中文尾");
  });

  it.each(["\x7f", "\x1b[3~"])("标记内部光标一次整体删除且只移除对应ID：%j", key => {
    const { editor, add, remove } = attached();
    editor.setText("中文尾");
    editor.handleInput("\x1b[D");
    add();
    editor.handleInput("\x1b[D");
    editor.handleInput(key);
    expect(editor.getText()).toBe("中文尾");
    expect(editor.getCursor()).toEqual({ line: 0, col: 2 });
    expect(remove).toHaveBeenCalledExactlyOnceWith("image-a");
  });

  it("公开鼠标定位编号后退格整体删除", () => {
    const { editor, add, remove } = attached();
    editor.setText("中文");
    add();
    editor.insertTextAtCursor("尾");
    editor.render(40);
    editor.handleMouse(event({ x: 10, y: 2 }));
    editor.handleInput("\x7f");
    expect(editor.getText()).toBe("中文尾");
    expect(remove).toHaveBeenCalledWith("image-a");
  });

  it("多行emoji插入和分块粘贴更新range且复制标记不绑定", () => {
    const { editor, add, items } = attached();
    editor.setText("尾");
    editor.handleInput("\x1b[H");
    add();
    editor.handleInput("\x1b[H");
    editor.insertTextAtCursor("中文😀\n");
    editor.handleInput("\x1b[200~复制▧ #1\n");
    editor.handleInput("粘贴\x1b[201~");
    expect(editor.attachmentText()).toBe("中文😀\n复制▧ #1\n粘贴尾");
    items.splice(0);
    editor.syncAttachments();
    expect(editor.getText()).toBe("中文😀\n复制▧ #1\n粘贴尾");
  });

  it("在编号内部输入移到其右侧而不破坏身份", () => {
    const { editor, add } = attached();
    add();
    editor.handleInput("\x1b[D");
    editor.handleInput("字");
    expect(editor.getText()).toBe("▧ #1字");
    expect(editor.attachmentText()).toBe("字");
  });

  it("删除后连续undo不恢复附件或有效孤标记，普通正文undo仍有效", () => {
    const { editor, add, items } = attached();
    editor.setText("正文");
    add();
    editor.handleInput("\x7f");
    for (let i = 0; i < 7; i++) {
      editor.handleInput("\x1f");
      expect(editor.getText()).not.toContain("▧");
      expect(items).toEqual([]);
    }
    editor.insertTextAtCursor("新正文");
    editor.handleInput("\x1f");
    expect(editor.getText()).not.toContain("新正文");
  });

  it("多个原生大paste与手写编号正文完整剥离真实附件range", () => {
    const { editor, add } = attached();
    const first = "甲".repeat(1100);
    const second = "乙".repeat(1200);
    editor.handleInput(`\x1b[200~${first}\x1b[201~`);
    add();
    editor.handleInput(`\x1b[200~${second}\x1b[201~`);
    editor.insertTextAtCursor("手写▧ #1");
    expect(editor.attachmentText()).toBe(first + second + "手写▧ #1");
    const submit = vi.fn();
    editor.onSubmit = submit;
    editor.handleInput("\r");
    expect(submit).toHaveBeenCalledExactlyOnceWith(first + second + "手写▧ #1");
  });

  it("标记中间开始paste时不拆散身份，分块控制字节不删除附件", () => {
    const { editor, add, items } = attached();
    add();
    editor.handleInput("\x1b[D");
    editor.handleInput("\x1b[200~");
    editor.handleInput("\x7f");
    editor.handleInput("粘贴\x1b[201~");
    expect(editor.getText()).toBe("▧ #1\x7f粘贴");
    expect(items).toHaveLength(1);
  });

  it("正文Enter只提交剥离标记后的原文一次", () => {
    const { editor, add } = attached();
    editor.setText("请分析");
    add();
    const submit = vi.fn();
    editor.onSubmit = submit;
    editor.handleInput("\r");
    expect(submit).toHaveBeenCalledExactlyOnceWith("请分析");
    expect(editor.getText()).toBe("");
  });

  it("纯标记Enter只走显式附件提交，拒绝时保留草稿", () => {
    const send = vi.fn(() => false);
    const { editor, add } = attached(send);
    add();
    const submit = vi.fn();
    editor.onSubmit = submit;
    editor.handleInput("\r");
    expect(send).toHaveBeenCalledTimes(1);
    expect(editor.getText()).toBe("▧ #1");
    send.mockReturnValue(true);
    editor.handleInput("\r");
    expect(editor.getText()).toBe("");
    expect(submit).not.toHaveBeenCalled();
  });

  it("同步Store通知不会重复删除两侧正文且reserved更新不重插已提交标记", () => {
    const items: { id: string; ordinal: number; status: string }[] = [];
    let editor: BandEditor;
    editor = createEditor(undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      list: () => items,
      remove: () => { items.splice(0); editor.syncAttachments(); return true; },
    });
    editor.setText("前后");
    editor.handleInput("\x1b[D");
    items.push({ id: "image", ordinal: 1, status: "ready" });
    editor.syncAttachments();
    editor.handleInput("\x7f");
    expect(editor.getText()).toBe("前后");
    items.push({ id: "next", ordinal: 2, status: "ready" });
    editor.syncAttachments();
    editor.onSubmit = () => {};
    editor.handleInput("\r");
    items[0]!.status = "reserved";
    editor.syncAttachments();
    expect(editor.getText()).toBe("");
  });

  it("冻结附件拒绝原生整行删除并保留正文与身份", () => {
    const { editor, add, items, remove } = attached();
    editor.setText("正文");
    add();
    items[0]!.status = "reserved";
    editor.handleInput("\x15");
    expect(editor.getText()).toBe("正文▧ #1");
    expect(editor.attachmentText()).toBe("正文");
    expect(remove).not.toHaveBeenCalled();
  });

  it("撤销附件插入时同步通知不得删除撤销后的正文", () => {
    const items: { id: string; ordinal: number; status: string }[] = [];
    let editor: BandEditor;
    editor = createEditor(undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      list: () => items,
      remove: () => { items.splice(0); editor.syncAttachments(); return true; },
    });
    editor.handleInput("甲");
    editor.handleInput(" ");
    items.push({ id: "image", ordinal: 1, status: "ready" });
    editor.syncAttachments();
    editor.handleInput("\x1f");
    expect(editor.getText()).toBe("甲 ");
  });

  it("删除附件后的连续撤销可以到达原有正文编辑", () => {
    const { editor, add } = attached();
    editor.handleInput("前文");
    editor.handleInput(" ");
    add();
    editor.handleInput("\x7f");
    for (let i = 0; i < 12 && editor.getText().length; i++) editor.handleInput("\x1f");
    expect(editor.getText()).toBe("");
  });

  it("原生大paste删除重编号后剥标记不删正文", () => {
    const { editor, add } = attached();
    editor.handleInput(`\x1b[200~${"甲".repeat(1100)}\x1b[201~`);
    editor.handleInput(`\x1b[200~${"乙".repeat(1200)}\x1b[201~`);
    add();
    editor.handleInput("\x1b[H");
    editor.handleInput("\x1b[C");
    editor.handleInput("\x7f");
    expect(editor.attachmentText()).toBe("乙".repeat(1200));
    expect(editor.getExpandedText()).toBe("乙".repeat(1200));
  });

  it("附件位于两个大paste之间时删除前方paste不误删附件", () => {
    const { editor, add, remove, items } = attached();
    editor.handleInput(`\x1b[200~${"甲".repeat(1100)}\x1b[201~`);
    add();
    editor.handleInput(`\x1b[200~${"乙".repeat(1200)}\x1b[201~`);
    editor.handleInput("\x1b[H");
    editor.handleInput("\x1b[C");
    editor.handleInput("\x7f");
    expect(remove).not.toHaveBeenCalled();
    expect(items).toHaveLength(1);
    expect(editor.getText()).toBe("▧ #1[paste #1 1200 chars]");
    expect(editor.attachmentText()).toBe("乙".repeat(1200));
    const submit = vi.fn();
    editor.onSubmit = submit;
    editor.handleInput("\r");
    expect(submit).toHaveBeenCalledExactlyOnceWith("乙".repeat(1200));
  });

  it("多行大paste重新编号后仍完整展开", () => {
    const { editor, add } = attached();
    const first = "甲\n".repeat(11);
    const second = "乙乙\n".repeat(12);
    editor.handleInput(`\x1b[200~${first}\x1b[201~`);
    editor.handleInput(`\x1b[200~${second}\x1b[201~`);
    add();
    editor.handleInput("\x1b[H");
    editor.handleInput("\x1b[C");
    editor.handleInput("\x7f");
    expect(editor.attachmentText()).toBe(second);
  });

  it("纯标记AltEnter只调用显式附件发送且不调用followup", () => {
    const send = vi.fn(() => true);
    const { editor, add } = attached(send);
    add();
    const followUp = vi.fn();
    editor.onAction("app.message.followUp", followUp);
    editor.handleInput("\x1b\r");
    expect(send).toHaveBeenCalledExactlyOnceWith();
    expect(followUp).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("");
  });

  it("followup公开expanded出口和原生应用提交均只提供正文", () => {
    const { editor, add, items } = attached();
    editor.setText("followup");
    add();
    const submit = vi.fn();
    editor.onSubmit = submit;
    editor.onExtensionShortcut = data => {
      if (data !== "\x1b\r") return false;
      const text = editor.getExpandedText();
      editor.setText("");
      editor.onSubmit?.(text);
      return true;
    };
    editor.handleInput("\x1b\r");
    expect(submit).toHaveBeenCalledExactlyOnceWith("followup");
    expect(items).toHaveLength(1);
  });

  it("autocomplete确认直接提交也剥标记且不删Store", async () => {
    vi.useFakeTimers();
    try {
      const { editor, add, items } = attached();
      editor.setText("/re");
      add();
      editor.handleInput("\x1b[H");
      editor.handleInput("\x1b[C");
      editor.handleInput("\x1b[C");
      editor.handleInput("\x1b[C");
      editor.setAutocompleteProvider({
        getSuggestions: async () => ({ prefix: "/re", items: [{ value: "/reload", label: "/reload" }] }),
        applyCompletion: () => ({ lines: ["/reload▧ #1"], cursorLine: 0, cursorCol: 7 }),
      });
      editor.handleInput("\t");
      await vi.runAllTimersAsync();
      const submit = vi.fn();
      editor.onSubmit = submit;
      editor.handleInput("\r");
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit.mock.calls[0]?.[0]).not.toContain("▧");
      expect(items).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it("来源窗口溢出后无附件普通正文仍可全部撤销", () => {
    const { editor } = attached();
    for (let i = 0; i < 280; i++) editor.insertTextAtCursor("字");
    for (let i = 0; i < 281; i++) editor.handleInput("\x1f");
    expect(editor.getText()).toBe("");
  });

  it("手写原生paste形状文本不被误认成未知展开", () => {
    const { editor, add } = attached();
    editor.setText("手写[paste #9 1200 chars]以及[paste #8 +12 lines]");
    add();
    expect(editor.attachmentText()).toBe("手写[paste #9 1200 chars]以及[paste #8 +12 lines]");
    const submit = vi.fn();
    editor.onSubmit = submit;
    editor.handleInput("\r");
    expect(submit).toHaveBeenCalledExactlyOnceWith("手写[paste #9 1200 chars]以及[paste #8 +12 lines]");
  });

  it("未知多行paste映射与真实marker同时存在时明确拒绝发送且保留草稿", () => {
    const items: { id: string; ordinal: number; status: string }[] = [];
    const warning = vi.fn();
    const editor = createEditor(undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { list: () => items, remove: () => false }, undefined, warning);
    editor.handleInput(`\x1b[200~${"未知多行\n".repeat(12)}\x1b[201~`);
    editor.setText("");
    editor.handleInput("\x1f");
    items.push({ id: "image", ordinal: 1, status: "ready" });
    editor.syncAttachments();
    const draft = editor.getText();
    expect(() => editor.attachmentText()).toThrow("附件标记位置无法安全映射");
    expect(editor.getExpandedText()).toContain("未知多行\n".repeat(12));
    expect(editor.getExpandedText()).toContain("▧ #1");
    const externalRead = vi.fn();
    editor.onExtensionShortcut = data => {
      if (data !== "\x07") return false;
      externalRead(editor.getExpandedText());
      return true;
    };
    expect(() => editor.handleInput("\x07")).not.toThrow();
    expect(externalRead).toHaveBeenCalledExactlyOnceWith(editor.getExpandedText());
    const submit = vi.fn();
    editor.onSubmit = submit;
    editor.handleInput("\r");
    editor.handleInput("\x1b\r");
    expect(submit).not.toHaveBeenCalled();
    expect(editor.getText()).toBe(draft);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("附件标记位置无法安全映射"));
  });

  it("host清空不删除Store且不重新插入旧快照", () => {
    const { editor, add, remove } = attached();
    add();
    editor.setText("");
    editor.syncAttachments();
    expect(remove).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("");
  });

  it("明确粘贴的媒体成为附件且保留原草稿，不提交路径", () => {
    const imported = vi.fn(() => true);
    const editor = createEditor(undefined, undefined, undefined, undefined, undefined, undefined, imported);
    editor.setText("请分析 ");
    editor.handleInput("\x1b[200~/tmp/中文\\ 图片.png\x1b[201~");
    expect(imported).toHaveBeenCalledWith(["/tmp/中文 图片.png"]);
    expect(editor.getText()).toBe("请分析 ");
  });

  it("仅实际剪贴板回调后的一次公开插入可以接纳图片", () => {
    const imported = vi.fn(() => true);
    const editor = createEditor(undefined, undefined, undefined, undefined, undefined, undefined, imported);
    editor.insertTextAtCursor("/tmp/ordinary.png");
    expect(imported).not.toHaveBeenCalled();
    editor.setText("原草稿");
    editor.onExtensionShortcut = () => { editor.onPasteImage?.(); return true; };
    editor.onPasteImage = () => { editor.insertTextAtCursor("/tmp/剪贴板 图片.png"); };
    editor.handleInput("\x16");
    expect(imported).toHaveBeenCalledWith(["/tmp/剪贴板 图片.png"]);
    expect(editor.getText()).toBe("原草稿");
    editor.insertTextAtCursor("/tmp/next.png");
    expect(imported).toHaveBeenCalledTimes(1);
  });

  it("普通Escape立即交给宿主且不吞随后文字", () => {
    const editor = createEditor(undefined, undefined, undefined, undefined, undefined, undefined, () => true);
    const escape = vi.fn();
    editor.onExtensionShortcut = data => { if (data === "\x1b") escape(); return false; };
    editor.handleInput("\x1b");
    expect(escape).toHaveBeenCalledTimes(1);
    editor.handleInput("a");
    expect(editor.getText()).toBe("a");
  });

  it("bash草稿中的路径保持文本，不转为模型附件", () => {
    const imported = vi.fn(() => true);
    const editor = createEditor(undefined, undefined, undefined, undefined, undefined, undefined, imported);
    editor.setText("!cat ");
    editor.handleInput("\x1b[200~/tmp/image.png\x1b[201~");
    expect(imported).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("!cat /tmp/image.png");
  });

  it("分块paste等待完整路径，截断超时回退宿主", () => {
    vi.useFakeTimers();
    try {
      const imported = vi.fn(() => true);
      const editor = createEditor(undefined, undefined, undefined, undefined, undefined, undefined, imported);
      editor.handleInput("\x1b[200~/tmp/image");
      expect(editor.getText()).toBe("");
      editor.handleInput(".png\x1b[201~");
      expect(imported).toHaveBeenCalledWith(["/tmp/image.png"]);
      editor.handleInput("\x1b[200~truncated");
      vi.advanceTimersByTime(1600);
      editor.handleInput("\x1b[201~");
      expect(editor.getText()).toBe("truncated");
    } finally { vi.useRealTimers(); }
  });

  it("接纳失败或混合文字paste仍完整保留原输入", () => {
    const imported = vi.fn(() => false);
    const editor = createEditor(undefined, undefined, undefined, undefined, undefined, undefined, imported);
    editor.handleInput("\x1b[200~/tmp/image.png\x1b[201~");
    expect(editor.getText()).toBe("/tmp/image.png");
    editor.setText("");
    editor.handleInput("\x1b[200~请分析 /tmp/image.png\x1b[201~");
    expect(editor.getText()).toBe("请分析 /tmp/image.png");
    expect(imported).toHaveBeenCalledTimes(1);
  });
  it("用状态行替换顶边、移除底边并保留输入文本", () => {
    const editor = createEditor();
    editor.setText("hello");
    const rows = editor.render(40);
    expect(rows[0]).toBe(`${" ".repeat(25)}~/dev/pi-prompt`);
    expect(rows[1]).toBe("φ > GPT high   2% ───────── 500K");
    expect(rows[2]?.startsWith("╰─ ")).toBe(true);
    expect(rows.join("\n")).toContain("hello");
    expect(rows.some((row) => row === "─".repeat(40))).toBe(false);
    expect(rows.some((row) => row.includes("\u0000pi-prompt"))).toBe(false);
    expect(editor.getText()).toBe("hello");
  });

  it("保留 CURSOR_MARKER 供宿主定位 IME 候选框", () => {
    const editor = createEditor();
    editor.focused = true;
    editor.setText("abc");
    const rows = editor.render(40);
    expect(rows.join("")).toContain(CURSOR_MARKER);
  });

  it("所有输出行不超过宿主宽度", () => {
    for (const width of [10, 20, 40, 80, 120]) {
      for (const padding of [0, 1, 2, 3]) {
        const editor = createEditor();
        editor.setPaddingX(padding);
        editor.setText("line one\nline two");
        const rows = editor.render(width);
        for (const row of rows) {
          expect(displayWidth(row)).toBeLessThanOrEqual(width);
        }
      }
    }
  });

  it("详情仅在有内容时额外占一行，输入仍是最后一行", () => {
    const editor = createEditor("status", 24, "╰─ ", "Session title", "↑1K ↓500");
    editor.setText("draft");
    expect(editor.render(60).map((row) => stripTerminalSequences(row).trimEnd())).toEqual([
      `${" ".repeat(47)}Session title`, "status", "↑1K ↓500", "╰─ draft",
    ]);
    const result = editor.handleMouse(event({ x: 3, y: 2 }));
    expect(result).toEqual({ handled: true, focus: true });
    expect(editor.getCursor()).toEqual({ line: 0, col: 5 });
  });

  it("标题渲染异常或换行时回退原生 render", () => {
    const throwing = createEditor("status", 24, "╰─ ", () => {
      throw new Error("boom");
    });
    throwing.setText("x");
    expect(throwing.render(40)[0]).toBe("─".repeat(40));
    expect(throwing.getFrame()).toBeUndefined();

    const newline = createEditor("status", 24, "╰─ ", "line1\nline2");
    newline.setText("x");
    expect(newline.render(40)[0]).toBe("─".repeat(40));
  });

  it("标题和详情都不超出宿主宽度", () => {
    const editor = createEditor("status", 24, "╰─ ", "x".repeat(100), "y".repeat(100));
    editor.setText("x");
    const rows = editor.render(30);
    for (const row of rows) {
      expect(displayWidth(row)).toBeLessThanOrEqual(30);
    }
  });

  it("空详情不占行，输入下方没有固定空白", () => {
    const editor = createEditor("status", 24, "╰─ ", "~/dev/pi-prompt", "");
    editor.setText("hello");
    const rows = editor.render(40);
    expect(rows).toHaveLength(3);
    expect(stripTerminalSequences(rows[2] ?? "").trimEnd()).toBe("╰─ hello");
  });

  it("长草稿滚动时显示一行合并隐藏计数", () => {
    const editor = createEditor("status", 10);
    editor.setText(Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n"));
    const rows = editor.render(40);
    expect(rows.some((row) => /↑\d+ ↓\d+/.test(row))).toBe(true);
    expect(editor.getFrame()?.mapping.some((entry) => entry.kind === "scroll")).toBe(true);
  });

  it("鼠标输入行映射扣除前缀并转发原生坐标", () => {
    const editor = createEditor();
    editor.setText("hello world");
    editor.render(40);
    const result = editor.handleMouse(event({ x: 6, y: 2 }));
    expect(result).toEqual({ handled: true, focus: true });
    expect(editor.getCursor()).toEqual({ line: 0, col: 3 });
  });

  it.each([
    { height: 3, screenY: 2 },
    { height: 4, screenY: 3 },
  ])("全屏裁剪顶部后可点击输入（height=$height）", ({ height, screenY }) => {
    const editor = createEditor("status", 4, "╰─ ", "Session title", "↑1K ↓500");
    editor.focused = true;
    editor.setText("hello world");
    editor.render(40);
    editor.handleMouse(event({ x: 6, y: 2, height, screenY }));
    expect(editor.getCursor()).toEqual({ line: 0, col: 3 });
  });

  it("点击前缀只聚焦，不移动正文光标", () => {
    const editor = createEditor();
    editor.setText("hello");
    editor.render(40);
    const result = editor.handleMouse(event({ x: 0, y: 2 }));
    expect(result).toEqual({ handled: true, focus: true });
    expect(editor.getCursor()).toEqual({ line: 0, col: 5 });
  });

  it("点击状态行或 scroll 行不伪造输入事件", () => {
    const editor = createEditor("status", 10);
    editor.setText(Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n"));
    editor.render(40);
    expect(editor.handleMouse(event({ x: 3, y: 0 }))).toEqual({ handled: true, focus: true });
    const frame = editor.getFrame();
    const scrollIndex = frame?.mapping.findIndex((entry) => entry.kind === "scroll") ?? -1;
    expect(scrollIndex).toBeGreaterThan(0);
    expect(editor.handleMouse(event({ x: 3, y: scrollIndex }))).toEqual({ handled: true, focus: true });
  });

  it("无有效前缀或非整数宽度时回退原生 render", () => {
    const widthTwo = createEditor();
    widthTwo.setText("x");
    const rows = widthTwo.render(2);
    expect(rows[0]).toBe("──");
    expect(widthTwo.getFrame()).toBeUndefined();

    const fractional = createEditor();
    fractional.setText("x");
    const fallback = fractional.render(40.5);
    expect(fallback[0]).toBe("─".repeat(40));
  });

  it("状态行超宽时被安全截断", () => {
    const editor = createEditor("x".repeat(200));
    editor.setText("a");
    const rows = editor.render(40);
    expect(displayWidth(rows[1] ?? "")).toBeLessThanOrEqual(40);
  });

  function predicted(candidate = "继续检查测试结果") {
    const binding = { candidate: () => candidate, isCurrent: () => true };
    const editor = createEditor("", 24, "> ", "", undefined, binding);
    editor.focused = true;
    return { editor, binding };
  }

  it("尚无候选时绘制与接受不读取来源，候选到达后每次仍即时复核", () => {
    const binding = { candidate: vi.fn<() => string | null>(() => null), isCurrent: vi.fn(() => true) };
    const editor = createEditor("", 24, "> ", "", undefined, binding);
    editor.focused = true;
    editor.render(40);
    editor.handleInput("\x1b[C");
    expect(editor.getText()).toBe("");
    expect(binding.isCurrent).not.toHaveBeenCalled();
    binding.candidate.mockReturnValue("继续检查");
    expect(stripTerminalSequences(editor.render(40).join(""))).toContain("继续检查");
    binding.isCurrent.mockReturnValue(false);
    editor.handleInput("\x1b[C");
    expect(editor.getText()).toBe("");
    expect(binding.isCurrent).toHaveBeenCalledTimes(2);
  });

  it("前缀灰字仅占余宽且不改变草稿与行数", () => {
    const { editor } = predicted("继续检查👨‍👩‍👧‍👦测试");
    editor.setText("继续");
    const rows = editor.render(11);
    expect(stripTerminalSequences(rows[2] ?? "")).toContain("继续 检查");
    expect(rows).toHaveLength(3);
    expect(rows.every(row => displayWidth(row) <= 11)).toBe(true);
    expect(editor.getText()).toBe("继续");
    expect(rows.join("")).not.toContain("👨");
  });

  it.each(["\t", "\x1b[C"])("普通接受键补完整后缀且一次 undo 保留前缀：%j", key => {
    const { editor } = predicted();
    editor.setText("继续");
    const insert = vi.spyOn(editor, "insertTextAtCursor");
    const replace = vi.spyOn(editor, "setText");
    const submit = vi.fn();
    editor.onSubmit = submit;
    editor.render(40);
    editor.handleInput(key);
    expect(editor.getText()).toBe("继续检查测试结果");
    expect(insert).toHaveBeenCalledExactlyOnceWith("检查测试结果");
    expect(replace).not.toHaveBeenCalled();
    editor.handleInput(key);
    expect(insert).toHaveBeenCalledTimes(1);
    editor.handleInput("\x1f");
    expect(editor.getText()).toBe("继续");
    expect(stripTerminalSequences(editor.render(40).join(""))).toContain("继续 检查测试结果");
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([undefined, 5, 11])("只有当前帧可见时才接受：%j", width => {
    const { editor } = predicted();
    editor.setText("继续");
    const painted = width === undefined ? "" : editor.render(width).join("");
    expect(painted.includes("检查")).toBe(width === 11);
    editor.handleInput("\x1b[C");
    expect(editor.getText()).toBe(width === 11 ? "继续检查测试结果" : "继续");
  });

  it("普通偏离、host setText、清空后候选仍可复显", () => {
    const { editor } = predicted();
    editor.setText("不匹配");
    expect(stripTerminalSequences(editor.render(40).join(""))).not.toContain("检查");
    editor.setText("继续");
    expect(stripTerminalSequences(editor.render(40).join(""))).toContain("检查测试结果");
    editor.setText("");
    editor.handleInput("\t");
    expect(editor.getText()).toBe("");
    editor.render(40);
    editor.handleInput("\t");
    expect(editor.getText()).toBe("继续检查测试结果");
  });

  it("来源和焦点失效、光标非末尾时不接受", () => {
    const { editor, binding } = predicted();
    editor.setText("继续");
    editor.render(40);
    binding.isCurrent = () => false;
    editor.handleInput("\t");
    expect(editor.getText()).toBe("继续");
    binding.isCurrent = () => true;
    editor.focused = false;
    editor.handleInput("\x1b[C");
    expect(editor.getText()).toBe("继续");
    editor.focused = true;
    editor.handleInput("\x1b[D");
    editor.handleInput("\t");
    expect(editor.getText()).toBe("继续");
  });

  it("扩展和应用快捷键先于预测且只处理一次", () => {
    const { editor } = predicted();
    const extension = vi.fn(() => true);
    editor.onExtensionShortcut = extension;
    editor.render(40);
    editor.handleInput("\t");
    expect(extension).toHaveBeenCalledTimes(1);
    expect(editor.getText()).toBe("");
    delete editor.onExtensionShortcut;
    const action = vi.fn();
    editor.onAction("app.model.select", action);
    const keys = { matches: (data: string, name: string) => data === "\t" && name === "app.model.select" } as unknown as KeybindingsManager;
    const app = new BandEditor({ mode: "fullscreen", terminal: { rows: 24, columns: 40 }, requestRender() {} } as unknown as TUI, { borderColor: (s: string) => s } as EditorTheme, keys, {
      renderTitle: () => "", renderBands: () => ({ status: "" }), prefix: () => "> ", ascii: () => true,
      prediction: { candidate: () => "继续", isCurrent: () => true },
    });
    app.focused = true;
    app.onAction("app.model.select", action);
    app.render(40);
    app.handleInput("\t");
    expect(action).toHaveBeenCalledTimes(1);
    expect(app.getText()).toBe("");
  });

  it("分块 paste 的 Tab 和 Right 字节只走一次原生正文", () => {
    const { editor } = predicted();
    const insert = vi.spyOn(editor, "insertTextAtCursor");
    editor.handleInput("\x1b[200~");
    editor.handleInput("\t");
    editor.handleInput("\x1b[C");
    editor.handleInput("\x1b[201~");
    expect(editor.getText()).toBe("    [C");
    expect(insert).not.toHaveBeenCalled();
  });

  it("paste 结束标记跨块后恢复预测接受", () => {
    const { editor } = predicted();
    editor.handleInput("\x1b[200~");
    editor.handleInput("\x1b[20");
    editor.handleInput("1~");
    editor.render(40);
    editor.handleInput("\t");
    expect(editor.getText()).toBe("继续检查测试结果");
  });

  it("同块 paste 的接受键字节不是接受操作", () => {
    const { editor } = predicted();
    editor.handleInput("\x1b[200~\t\x1b[C\x1b[201~");
    expect(editor.getText()).toBe("    [C");
  });

  it("Enter 仅提交真实草稿，未绑定预测不改变普通输入", () => {
    const { editor } = predicted();
    editor.setText("继续");
    const submit = vi.fn();
    editor.onSubmit = submit;
    editor.handleInput("\r");
    expect(submit).toHaveBeenCalledExactlyOnceWith("继续");
    const native = createEditor();
    native.handleInput("原生");
    native.handleInput("\t");
    native.handleInput("\x1b[C");
    expect(native.getText()).toBe("原生");
  });

  it("公开插入失败沿原错误路径传播且不重试", () => {
    const { editor } = predicted();
    const insert = vi.spyOn(editor, "insertTextAtCursor").mockImplementationOnce(() => { throw new Error("插入失败"); });
    editor.render(40);
    expect(() => editor.handleInput("\t")).toThrow("插入失败");
    expect(insert).toHaveBeenCalledTimes(1);
    expect(editor.getText()).toBe("");
    editor.handleInput("\t");
    expect(insert).toHaveBeenCalledTimes(1);
    editor.render(40);
    editor.handleInput("\t");
    expect(editor.getText()).toBe("继续检查测试结果");
  });

  it.each(["\x1b[1;2C", "\x1b[1;1:2C", "\x1b[1;1:3C"])("修饰、重复与释放键不触发预测：%j", key => {
    const { editor } = predicted();
    editor.render(40);
    editor.handleInput(key);
    expect(editor.getText()).toBe("");
  });

  it("原生补全菜单优先于预测", async () => {
    vi.useFakeTimers();
    try {
      const { editor, binding } = predicted();
      editor.setText("继续");
      const candidate = vi.spyOn(binding, "candidate").mockReturnValue("");
      editor.setAutocompleteProvider({
        getSuggestions: async () => ({ prefix: "继续", items: [{ value: "native", label: "native" }, { value: "other", label: "other" }] }),
        applyCompletion: (_lines, _line, _col, item) => ({ lines: [item.value], cursorLine: 0, cursorCol: item.value.length }),
      });
      editor.handleInput("\t");
      await vi.runAllTimersAsync();
      expect(editor.isShowingAutocomplete()).toBe(true);
      candidate.mockRestore();
      editor.handleInput("\t");
      expect(editor.getText()).toBe("native");
    } finally {
      vi.useRealTimers();
    }
  });
});
