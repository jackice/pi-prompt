import { displayWidth } from "@jackice/pi-ui";
import { CURSOR_MARKER, stripTerminalSequences } from "@earendil-works/pi-tui";
import type { EditorTheme, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import type { KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import { BandEditor } from "../../src/composer/native-editor.ts";

function createEditor(
  status = "φ > GPT high   2% ───────── 500K",
  rows = 24,
  prefix = "╰─ ",
  title: string | (() => string) = "~/dev/pi-prompt",
  detail?: string,
  prediction?: { candidate(): string | null; isCurrent(): boolean },
  importMedia?: (paths: readonly string[]) => boolean,
  attachmentInput?: (data: string, empty: boolean) => boolean,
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
  const keybindings = { matches: () => false } as unknown as KeybindingsManager;
  return new BandEditor(tui, theme, keybindings, {
    renderBands: () => ({ status, detail }),
    renderTitle: typeof title === "function" ? title : () => title,
    prefix: () => prefix,
    ascii: () => false,
    ...(prediction ? { prediction } : {}),
    ...(importMedia ? { importMedia } : {}),
    ...(attachmentInput ? { attachmentInput } : {}),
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
  it("附件键盘处理消费选择删除而普通中文草稿仍原生编辑", () => {
    const handler = vi.fn((data: string, empty: boolean) => empty && data === "\x7f");
    const editor = createEditor(undefined, undefined, undefined, undefined, undefined, undefined, undefined, handler);
    editor.handleInput("\x7f");
    expect(handler).toHaveBeenLastCalledWith("\x7f", true);
    editor.handleInput("中文");
    editor.handleInput("\x7f");
    expect(handler).toHaveBeenLastCalledWith("\x7f", false);
    expect(editor.getText()).toBe("中");
  });
  it("bracketed paste会先取消附件选择再原样处理粘贴内容", () => {
    const attachmentInput = vi.fn(() => false);
    const editor = createEditor(undefined, undefined, undefined, undefined, undefined, undefined, undefined, attachmentInput);
    editor.handleInput("\x1b[200~plain words\x1b[201~");
    expect(attachmentInput).toHaveBeenCalledWith("\x1b[200~plain words\x1b[201~", true);
    expect(editor.getText()).toContain("plain words");
    expect(attachmentInput).toHaveBeenLastCalledWith("\x1b[200~plain words\x1b[201~", true);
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
