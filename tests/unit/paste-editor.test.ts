import type { KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";

import { BandEditor, type BandEditorSource } from "../../src/composer/native-editor.ts";
import { PasteMenuController, type PasteMenuPort } from "../../src/composer/paste-menu.ts";
import { AttachmentStore } from "../../src/attachments/store.ts";
import { wrappedPasteText } from "../../src/attachments/text-paste.ts";

const START = "\x1b[200~";
const END = "\x1b[201~";
const frame = (text: string) => START + text + END;

function setup(active = false) {
  let menuActive = active;
  const menu: PasteMenuPort = {
    open: vi.fn((request) => request.lines >= 50 || request.bytes >= 8192),
    enqueue: vi.fn(() => true),
    enqueueInput: vi.fn(() => true),
    enqueueMedia: vi.fn(() => true),
    active: vi.fn(() => menuActive),
    escape: vi.fn(),
  };
  const tui = {
    mode: "fullscreen",
    terminal: { rows: 24, columns: 80 },
    requestRender: () => {},
  } as unknown as TUI;
  const theme = { borderColor: (text: string) => text, selectList: {} } as unknown as EditorTheme;
  const keybindings = { matches: () => false } as unknown as KeybindingsManager;
  let editor: BandEditor;
  const source: BandEditorSource = {
    renderBands: () => ({ status: "" }),
    renderTitle: () => "test",
    prefix: () => "> ",
    ascii: () => false,
    pasteMenu: menu,
    pasteToEditor: (text) => editor.handleInput(frame(text)),
  };
  editor = new BandEditor(tui, theme, keybindings, source);
  return { editor, menu, setActive: (value: boolean) => { menuActive = value; } };
}

describe("BandEditor paste menu integration", () => {
  it("菜单打开时媒体帧进入队列，不提前导入或写入草稿", () => {
    const { editor, menu } = setup(true);
    const raw = frame("/tmp/a.png");
    expect(editor.preflightTerminalInput(raw)).toEqual({ consume: true });
    expect(menu.enqueueMedia).toHaveBeenCalledExactlyOnceWith(["/tmp/a.png"], raw);
    expect(editor.getText()).toBe("");
  });

  it("菜单打开时独立到达的可打印键也进入队列，菜单键仍交还 overlay", () => {
    const { editor, menu } = setup(true);
    expect(editor.preflightTerminalInput("X")).toEqual({ consume: true });
    expect(menu.enqueueInput).toHaveBeenCalledExactlyOnceWith("X");
    expect(editor.getText()).toBe("");
    expect(editor.preflightTerminalInput("\r")).toBeUndefined();
    expect(editor.preflightTerminalInput("\x1b[B")).toBeUndefined();
  });

  it("菜单打开后同块尾随普通输入进入菜单队列，不先写入编辑器", () => {
    const { editor, menu, setActive } = setup();
    vi.mocked(menu.open).mockImplementation((request) => {
      const open = request.lines >= 50 || request.bytes >= 8192;
      if (open) setActive(true);
      return open;
    });
    const text = Array.from({ length: 50 }, (_, index) => `line ${index}`).join("\n");
    editor.handleInput(frame(text) + "tail");
    expect(menu.open).toHaveBeenCalledTimes(1);
    expect(menu.enqueueInput).toHaveBeenCalledExactlyOnceWith("tail");
    expect(editor.getText()).toBe("");
  });

  it("菜单关闭后同块剩余事件直接交还编辑器，不再进入失活菜单队列", () => {
    const { editor, menu, setActive } = setup(true);
    vi.mocked(menu.enqueue).mockImplementationOnce(() => {
      setActive(false);
      return false;
    });
    expect(editor.preflightTerminalInput(frame("overflow") + "tail")).toEqual({ consume: true });
    expect(menu.enqueueInput).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("overflowtail");
  });

  it("达到菜单阈值时只交给菜单，不改变草稿；低于阈值走原生", () => {
    const { editor, menu } = setup();
    const text = Array.from({ length: 50 }, (_, index) => `line ${index}`).join("\n");
    editor.handleInput(frame(text));
    expect(menu.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text, lines: 50 }));
    expect(editor.getText()).toBe("");
    editor.handleInput(frame("short\ntext"));
    expect(menu.open).toHaveBeenCalledTimes(2);
    expect(menu.open).toHaveBeenLastCalledWith(expect.objectContaining({ text: "short\ntext", lines: 2 }));
    expect(editor.getText()).toBe("short\ntext");
  });

  it("开始标记跨 chunk 时仍由同一 parser 识别完整文本帧", () => {
    const { editor, menu } = setup();
    const text = Array.from({ length: 50 }, (_, index) => `line ${index}`).join("\n");
    editor.handleInput("\x1b[20");
    editor.handleInput("0~" + text + END);
    expect(menu.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text, lines: 50 }));
    expect(editor.getText()).toBe("");
  });

  it("Inline/Wrapped 通过公开 pasteToEditor 重入，bypass 不再次弹菜单", () => {
    const { editor, menu } = setup();
    const text = Array.from({ length: 12 }, (_, index) => `line ${index}`).join("\n");
    editor.applyPasteMode("inline", text);
    expect(menu.open).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("[paste #1 +12 lines]");
    expect(editor.getExpandedText()).toBe(text);
    editor.setText("");
    editor.applyPasteMode("wrapped", text);
    expect(menu.open).not.toHaveBeenCalled();
    expect(editor.getExpandedText()).toContain("--- BEGIN ATTACHMENT paste-");
    expect(editor.getExpandedText()).toContain("line 0\nline 1");
    expect(editor.getExpandedText()).toContain("line 11\n--- END ATTACHMENT paste-");
  });

  it("Editable 一次插入完整原文，单次 Undo 恢复旧草稿", () => {
    const { editor, menu } = setup();
    editor.setText("之前");
    const text = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join("\n");
    editor.applyPasteMode("editable", text);
    expect(editor.getText()).toBe("之前" + text);
    editor.handleInput("\x1f");
    expect(editor.getText()).toBe("之前");
    expect(menu.open).not.toHaveBeenCalled();
  });

  it("菜单打开时 preflight 用同一 parser 捕获跨块帧并排队，菜单键交还 overlay", () => {
    const { editor, menu } = setup(true);
    expect(editor.preflightTerminalInput("\r")).toBeUndefined();
    expect(editor.preflightTerminalInput("\x1b[B")).toBeUndefined();
    expect(editor.preflightTerminalInput(START + "second")).toEqual({ consume: true });
    expect(menu.enqueue).not.toHaveBeenCalled();
    expect(editor.preflightTerminalInput(" half" + END)).toEqual({ consume: true });
    expect(menu.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "second half" }));
    expect(editor.getText()).toBe("");
  });

  it("菜单打开时单独的 Esc 经 parser flush 后回退 Inline，不误当粘贴前缀", () => {
    vi.useFakeTimers();
    try {
      const { editor, menu } = setup(true);
      expect(editor.preflightTerminalInput("\x1b")).toEqual({ consume: true });
      vi.advanceTimersByTime(1500);
      expect(menu.escape).toHaveBeenCalledTimes(1);
      expect(menu.enqueueInput).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("菜单打开时后续帧溢出返回 false，由编辑器原生处理该帧", () => {
    const { editor, menu } = setup(true);
    vi.mocked(menu.enqueue).mockReturnValueOnce(false);
    const text = "overflow text";
    expect(editor.preflightTerminalInput(frame(text))).toEqual({ consume: true });
    expect(editor.getText()).toBe(text);
    expect(editor.getExpandedText()).toBe(text);
  });

  it("真实控制器 Applying 期间 BandEditor 连续输入排队，回退后保持原顺序", async () => {
    const ApplyDecision = Promise.withResolvers<"applied" | "fallback" | "cancelled">();
    let editor!: BandEditor;
    const applyLocalFile = vi.fn(() => ApplyDecision.promise);
    const controller = new PasteMenuController({
      host: {
        openMenu: () => ({ result: Promise.resolve("local-file"), close: vi.fn() }),
        applyLocalFile,
      },
      editor: {
        applyPasteMode: (mode, text) => editor.applyPasteMode(mode, text),
        replayInput: data => editor.replayInput(data),
        replayMedia: (paths, raw) => editor.replayMedia(paths, raw),
      },
      isCurrent: () => true,
      shouldOpen: request => request.lines >= 50,
    });
    const menu: PasteMenuPort = {
      open: request => controller.open(request),
      enqueue: request => controller.enqueue(request),
      enqueueInput: data => controller.enqueueInput(data),
      enqueueMedia: (paths, raw) => controller.enqueueMedia(paths, raw),
      active: () => controller.active(),
      escape: () => controller.escape(),
    };
    const tui = { mode: "fullscreen", terminal: { rows: 24, columns: 80 }, requestRender: () => {} } as unknown as TUI;
    const theme = { borderColor: (text: string) => text, selectList: {} } as unknown as EditorTheme;
    const keybindings = { matches: () => false } as unknown as KeybindingsManager;
    editor = new BandEditor(tui, theme, keybindings, {
      renderBands: () => ({ status: "" }),
      renderTitle: () => "test",
      prefix: () => "> ",
      ascii: () => false,
      pasteMenu: menu,
      pasteToEditor: text => editor.handleInput(frame(text)),
    });
    const long = Array.from({ length: 50 }, (_, index) => `line ${index}`).join("\n");
    editor.handleInput(frame(long));
    await Promise.resolve(); await Promise.resolve();
    expect(applyLocalFile).toHaveBeenCalledOnce();
    expect(controller.active()).toBe(true);
    editor.handleInput("B");
    editor.handleInput(frame("short"));
    expect(editor.getText()).toBe("");
    ApplyDecision.resolve("fallback");
    await Promise.resolve(); await Promise.resolve();
    expect(controller.active()).toBe(false);
    const expanded = editor.getExpandedText();
    expect(expanded).toContain(long);
    expect(expanded).toContain("B");
    expect(expanded).toContain("short");
    expect(expanded.indexOf(long)).toBeLessThan(expanded.indexOf("B"));
    expect(expanded.indexOf("B")).toBeLessThan(expanded.indexOf("short"));
  });

  it("wrapped 边界不与原文冲突（通过随机 UUID 重试）", () => {
    const text = "--- BEGIN ATTACHMENT paste-11111111-1111-4111-8111-111111111111 ---\nbody";
    const wrapped = wrappedPasteText(text, () => "22222222-2222-4222-8222-222222222222");
    expect(wrapped.startsWith("--- BEGIN ATTACHMENT paste-22222222-2222-4222-8222-222222222222 ---")).toBe(true);
  });
});

describe("BandEditor text-file markers", () => {
  const REF = "[Local attachment: paste-11111111-1111-4111-8111-111111111111.md; read path: \"/tmp/x.md\"]";
  function fileEditor(items: Array<{ id: string; ordinal: number; status: string; kind?: string; reference?: string }>, ascii = false) {
    const tui = {
      mode: "fullscreen",
      terminal: { rows: 24, columns: 80 },
      requestRender: () => {},
    } as unknown as TUI;
    const theme = { borderColor: (text: string) => text, selectList: {} } as unknown as EditorTheme;
    const keybindings = { matches: () => false } as unknown as KeybindingsManager;
    return new BandEditor(tui, theme, keybindings, {
      renderBands: () => ({ status: "" }),
      renderTitle: () => "test",
      prefix: () => "> ",
      ascii: () => ascii,
      attachmentDraft: {
        list: () => items,
        remove: (id) => { const index = items.findIndex(item => item.id === id); if (index >= 0) items.splice(index, 1); return index >= 0; },
      },
    });
  }

  it("文本文件 marker 不经过媒体剥离，提交时展开为唯一序列化引用", () => {
    const items = [{ id: "f1", ordinal: 1, status: "ready", kind: "text-file", reference: REF }];
    const editor = fileEditor(items);
    editor.setText("请分析");
    editor.syncAttachments();
    expect(editor.getText()).toBe("请分析▧ #1");
    expect(editor.attachmentText()).toBe("请分析" + REF);
    const submit = vi.fn();
    editor.onSubmit = submit;
    editor.handleInput("\r");
    expect(submit).toHaveBeenCalledExactlyOnceWith("请分析" + REF);
  });

  it("提交后可取回草稿快照，恢复原始文本与文本文件 marker 身份", () => {
    const items = [{ id: "f1", ordinal: 1, status: "ready", kind: "text-file", reference: REF }];
    const editor = fileEditor(items);
    editor.setText("请分析");
    editor.syncAttachments();
    const submit = vi.fn();
    editor.onSubmit = submit;
    editor.handleInput("\r");
    const expanded = "请分析" + REF;
    expect(submit).toHaveBeenCalledExactlyOnceWith(expanded);
    const draft = editor.takeSubmissionDraft(expanded);
    expect(draft).toMatchObject({
      text: "请分析▧ #1",
      expandedText: expanded,
      ranges: [{ id: "f1", start: 3, end: 7, kind: "text-file" }],
      observedIds: ["f1"],
    });
    expect(editor.takeSubmissionDraft(expanded)).toBeUndefined();
    editor.setText("");
    expect(editor.restoreSubmissionDraft(draft!)).toBe(true);
    expect(editor.getText()).toBe("请分析▧ #1");
    expect(editor.attachmentText()).toBe(expanded);
    editor.handleInput("\x7f");
    expect(editor.getText()).toBe("请分析");
    expect(items).toEqual([]);
  });

  it("ASCII 回退使用 [file #N] marker 且不因 resize 改变", () => {
    const items = [{ id: "f1", ordinal: 1, status: "ready", kind: "text-file", reference: REF }];
    const editor = fileEditor(items, true);
    editor.syncAttachments();
    expect(editor.getText()).toBe("[file #1]");
    expect(editor.attachmentText()).toBe(REF);
    editor.render(40);
    expect(editor.getText()).toBe("[file #1]");
  });

  it("媒体与文本文件混合时仅剥离媒体 marker 并保留文本引用", () => {
    const items = [
      { id: "m1", ordinal: 1, status: "ready", kind: "image" },
      { id: "f2", ordinal: 2, status: "ready", kind: "text-file", reference: REF },
    ];
    const editor = fileEditor(items);
    editor.setText("正文");
    editor.syncAttachments();
    expect(editor.getText()).toBe("正文▧ #1▧ #2");
    expect(editor.attachmentText()).toBe("正文" + REF);
  });

  it("删除文本文件 marker 解除草稿引用，文件不进入媒体预览或图片提交", () => {
    const items = [{ id: "f1", ordinal: 1, status: "ready", kind: "text-file", reference: REF }];
    const editor = fileEditor(items);
    editor.syncAttachments();
    editor.handleInput("\x7f");
    expect(items).toEqual([]);
    expect(editor.getText()).toBe("");
  });

  it("删除文本文件 marker 后 Undo 可恢复草稿引用与附件状态", async () => {
    const store = new AttachmentStore({ maxCount: 8, prepare: async () => ({ mimeType: "image/png", imageData: "x", width: 1, height: 1 }) });
    const begun = store.beginTextFile({ title: "Pasted 2 lines", lines: 2, bytes: 3, previewLines: ["a", "b"] });
    store.completeTextFile(begun.id, {
      path: "/tmp/attachments/pastes/" + "a".repeat(64) + `/${begun.id}.md`,
      sha256: "b".repeat(64), reference: REF, title: "Pasted 2 lines", lines: 2, bytes: 3, previewLines: ["a", "b"],
    });
    const tui = {
      mode: "fullscreen",
      terminal: { rows: 24, columns: 80 },
      requestRender: () => {},
    } as unknown as TUI;
    const theme = { borderColor: (text: string) => text, selectList: {} } as unknown as EditorTheme;
    const keybindings = { matches: () => false } as unknown as KeybindingsManager;
    const editor = new BandEditor(tui, theme, keybindings, {
      renderBands: () => ({ status: "" }),
      renderTitle: () => "test",
      prefix: () => "> ",
      ascii: () => false,
      attachmentDraft: {
        list: () => store.list(),
        remove: id => store.remove(id),
        restore: id => store.restore(id),
      },
    });
    const unsubscribe = store.subscribe(() => editor.syncAttachments());
    editor.syncAttachments();
    expect(editor.getText()).toBe("▧ #1");
    editor.handleInput("\x7f");
    expect(editor.getText()).toBe("");
    expect(store.list()).toEqual([]);
    for (let i = 0; i < 8 && editor.getText() !== "▧ #1"; i++) editor.handleInput("\x1f");
    expect(editor.getText()).toBe("▧ #1");
    expect(store.list()).toHaveLength(1);
    expect(editor.attachmentText()).toBe(REF);
    unsubscribe();
    store.dispose();
  });
});
