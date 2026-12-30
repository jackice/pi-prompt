import { describe, expect, it, vi } from "vitest";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

import { makeTextPasteRequest, type TextPasteRequest } from "../../src/attachments/text-paste.ts";
import {
  PasteMenuComponent,
  PasteMenuController,
  pasteMenuAvailableRows,
  pasteMenuBottomMargin,
  type PasteMenuHandle,
  type PasteMenuHost,
  type PasteMode,
} from "../../src/composer/paste-menu.ts";

function fakeHost() {
  const pending: Array<{ request: ReturnType<typeof makeTextPasteRequest>; done: (mode: PasteMode | undefined) => void; close: (mode: PasteMode | undefined) => void; resolve: (mode: PasteMode | undefined) => void }> = [];
  const host: PasteMenuHost = {
    openMenu(request) {
      let resolved = false;
      const promise = Promise.withResolvers<PasteMode | undefined>();
      const finish = (mode: PasteMode | undefined) => {
        if (resolved) return;
        resolved = true;
        promise.resolve(mode);
      };
      const entry = { request, done: finish, close: finish, resolve: finish };
      pending.push(entry);
      return { result: promise.promise, close: finish } satisfies PasteMenuHandle;
    },
  };
  return { host, pending };
}

function setup(options: {
  applyLocalFile?: PasteMenuHost["applyLocalFile"];
  isCurrent?: () => boolean;
  shouldOpen?: (request: TextPasteRequest) => boolean;
  openMenu?: PasteMenuHost["openMenu"];
  notify?: (message: string) => void;
} = {}) {
  const host = fakeHost();
  const editor = { applyPasteMode: vi.fn(), replayInput: vi.fn(), replayMedia: vi.fn() };
  const controller = new PasteMenuController({
    host: { ...host.host, ...(options.applyLocalFile ? { applyLocalFile: options.applyLocalFile } : {}),
      ...(options.openMenu ? { openMenu: options.openMenu } : {}) },
    editor,
    isCurrent: options.isCurrent ?? (() => true),
    ...(options.shouldOpen ? { shouldOpen: options.shouldOpen } : {}),
    ...(options.notify ? { notify: options.notify } : {}),
  });
  return { controller, editor, pending: host.pending };
}

const request = (text: string) => makeTextPasteRequest(text, `\x1b[200~${text}\x1b[201~`);

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

describe("PasteMenuController", () => {
  it("四种模式与 Esc 固定语义：默认 wrapped，undefined 取消，local 异步应用", async () => {
    const local = vi.fn(async () => "applied" as const);
    const f = setup({ applyLocalFile: local });
    for (const mode of ["wrapped", "local-file", "inline", "editable"] as const) {
      expect(f.controller.open(request(`paste ${mode}`))).toBe(true);
      const handle = f.pending.shift()!;
      expect(handle.request.text).toBe(`paste ${mode}`);
      handle.resolve(mode);
      await flush();
      if (mode === "local-file") expect(local).toHaveBeenCalledTimes(1);
      else expect(f.editor.applyPasteMode).toHaveBeenLastCalledWith(mode, `paste ${mode}`);
    }
    expect(f.controller.open(request("cancel"))).toBe(true);
    f.pending.shift()!.resolve(undefined);
    await flush();
    expect(f.editor.applyPasteMode).toHaveBeenCalledTimes(3);
  });

  it("菜单打开期间的短文本按阈值不弹菜单，按到达顺序原生回放", async () => {
    const f = setup({ shouldOpen: request => request.lines >= 50 });
    const long = request(Array.from({ length: 50 }, (_, index) => `line ${index}`).join("\n"));
    const short = request("short text");
    expect(f.controller.open(long)).toBe(true);
    expect(f.controller.open(short)).toBe(true);
    expect(f.pending).toHaveLength(1);
    f.pending[0]!.resolve("wrapped");
    await flush();
    expect(f.editor.applyPasteMode).toHaveBeenCalledExactlyOnceWith("wrapped", long.text);
    expect(f.editor.replayInput).toHaveBeenCalledExactlyOnceWith(short.raw);
    expect(f.pending).toHaveLength(1);
  });

  it("媒体事件进入 FIFO，在菜单结束后按到达顺序回放；输入与媒体项也受 4 帧上限约束", async () => {
    const f = setup({ shouldOpen: request => request.lines >= 50 });
    const long = request(Array.from({ length: 50 }, (_, index) => `line ${index}`).join("\n"));
    expect(f.controller.open(long)).toBe(true);
    expect(f.controller.enqueueMedia(["/tmp/a.png"], "MEDIA")).toBe(true);
    expect(f.controller.enqueueInput("key")).toBe(true);
    expect(f.controller.open(request("short"))).toBe(true);
    expect(f.controller.enqueueMedia(["/tmp/b.png"], "MEDIA2")).toBe(false);
    expect(f.editor.applyPasteMode.mock.calls).toEqual([["inline", long.text]]);
    expect(f.editor.replayMedia).toHaveBeenCalledExactlyOnceWith(["/tmp/a.png"], "MEDIA");
    expect(f.editor.replayInput.mock.calls).toEqual([["key"], [request("short").raw]]);
  });

  it("同一 editor 仅一个菜单，后续帧按到达顺序在结束后逐个弹出", async () => {
    const f = setup();
    expect(f.controller.open(request("one"))).toBe(true);
    expect(f.controller.open(request("two"))).toBe(true);
    expect(f.controller.open(request("three"))).toBe(true);
    expect(f.pending).toHaveLength(1);
    f.pending[0]!.resolve("wrapped");
    await flush();
    expect(f.editor.applyPasteMode).toHaveBeenLastCalledWith("wrapped", "one");
    expect(f.pending).toHaveLength(2);
    expect(f.pending[1]!.request.text).toBe("two");
    f.pending[1]!.resolve("inline");
    await flush();
    expect(f.pending).toHaveLength(3);
    expect(f.pending[2]!.request.text).toBe("three");
    f.pending[2]!.resolve("editable");
    await flush();
    expect(f.editor.applyPasteMode.mock.calls.map(call => call[1])).toEqual(["one", "two", "three"]);
  });

  it("总帧数超过 4 或总字节超过 8 MiB 时关闭菜单并以 Inline 结算当前与排队帧，后续帧交还宿主", async () => {
    const f = setup();
    expect(f.controller.open(request("a"))).toBe(true);
    for (const text of ["b", "c", "d"]) expect(f.controller.open(request(text))).toBe(true);
    expect(f.pending).toHaveLength(1);
    expect(f.controller.open(request("e"))).toBe(false);
    expect(f.editor.applyPasteMode.mock.calls).toEqual([
      ["inline", "a"], ["inline", "b"], ["inline", "c"], ["inline", "d"],
    ]);
    expect(f.pending[0]!.request.text).toBe("a");
    f.pending[0]!.resolve("wrapped");
    await flush();
    expect(f.editor.applyPasteMode).toHaveBeenCalledTimes(4);
  });

  it("8 MiB 字节上限同样触发 Inline 结算", async () => {
    const f = setup();
    const big = "x".repeat(5 * 1024 * 1024);
    expect(f.controller.open(request(big))).toBe(true);
    expect(f.controller.open(request(big))).toBe(false);
    expect(f.editor.applyPasteMode).toHaveBeenCalledExactlyOnceWith("inline", big);
  });

  it("取消/切换会话关闭旧菜单且不向新会话注入文本", async () => {
    let current = true;
    const f = setup({ isCurrent: () => current });
    expect(f.controller.open(request("old"))).toBe(true);
    current = false;
    f.controller.cancel();
    f.pending[0]!.resolve("wrapped");
    await flush();
    expect(f.editor.applyPasteMode).not.toHaveBeenCalled();
    expect(f.controller.open(request("new"))).toBe(false);
  });

  it("Local file 异步 Applying 期间队列溢出会按序 Inline 结算在途文本与排队帧", async () => {
    const decision = Promise.withResolvers<"applied" | "fallback" | "cancelled">();
    const f = setup({ applyLocalFile: () => decision.promise });
    expect(f.controller.open(request("A"))).toBe(true);
    f.pending.shift()!.resolve("local-file");
    await flush();
    expect(f.controller.open(request("B"))).toBe(true);
    expect(f.controller.open(request("C"))).toBe(true);
    expect(f.controller.open(request("D"))).toBe(true);
    expect(f.controller.open(request("E"))).toBe(false);
    expect(f.editor.applyPasteMode.mock.calls).toEqual([
      ["inline", "A"], ["inline", "B"], ["inline", "C"], ["inline", "D"],
    ]);
    decision.resolve("applied");
    await flush();
    expect(f.editor.applyPasteMode).toHaveBeenCalledTimes(4);
  });

  it("Local file Applying 期间 active 仍为 true，短文本/普通输入排队并先于后续输入回放", async () => {
    const decision = Promise.withResolvers<"applied" | "fallback" | "cancelled">();
    const f = setup({ shouldOpen: request => request.lines >= 50, applyLocalFile: () => decision.promise });
    const long = request(Array.from({ length: 50 }, (_, index) => `A${index}`).join("\n"));
    expect(f.controller.open(long)).toBe(true);
    f.pending.shift()!.resolve("local-file");
    await flush();
    expect(f.controller.active()).toBe(true);
    expect(f.controller.visible()).toBe(false);
    const short = request("short");
    expect(f.controller.open(short)).toBe(true);
    expect(f.controller.enqueueInput("typed")).toBe(true);
    expect(f.pending).toHaveLength(0);
    expect(f.editor.replayInput).not.toHaveBeenCalled();
    decision.resolve("fallback");
    await flush();
    expect(f.controller.active()).toBe(false);
    expect(f.editor.applyPasteMode).toHaveBeenCalledExactlyOnceWith("inline", long.text);
    expect(f.editor.replayInput.mock.calls).toEqual([[short.raw], ["typed"]]);
    expect(vi.mocked(f.editor.applyPasteMode).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(f.editor.replayInput).mock.invocationCallOrder[0]!);
  });

  it("openMenu 同步异常在仍属当前会话时通知并回退 Inline，随后继续队列", async () => {
    const notify = vi.fn();
    const f = setup({
      notify,
      openMenu: () => { throw new Error("overlay unavailable"); },
    });
    expect(f.controller.open(request("lost"))).toBe(true);
    expect(notify).toHaveBeenCalledOnce();
    expect(f.editor.applyPasteMode).toHaveBeenCalledExactlyOnceWith("inline", "lost");
    expect(f.controller.active()).toBe(false);
  });

  it("openMenu 异步失败通知并回退 Inline；会话已切换时仅取消不注入", async () => {
    const notify = vi.fn();
    const rejectHost: PasteMenuHost["openMenu"] = () => ({
      result: Promise.reject(new Error("overlay failed")),
      close: vi.fn(),
    });
    const f = setup({ notify, openMenu: rejectHost });
    expect(f.controller.open(request("lost"))).toBe(true);
    await flush();
    expect(notify).toHaveBeenCalledOnce();
    expect(f.editor.applyPasteMode).toHaveBeenCalledExactlyOnceWith("inline", "lost");

    let current = true;
    const g = setup({ notify: vi.fn(), openMenu: rejectHost, isCurrent: () => current });
    expect(g.controller.open(request("old"))).toBe(true);
    current = false;
    await flush();
    expect(g.editor.applyPasteMode).not.toHaveBeenCalled();
  });

  it("local-file 异步失败回退 Inline，等待期间新帧不会越过队首", async () => {
    const decision = Promise.withResolvers<"applied" | "fallback" | "cancelled">();
    const f = setup({ applyLocalFile: () => decision.promise });
    expect(f.controller.open(request("file"))).toBe(true);
    f.pending.shift()!.resolve("local-file");
    await flush();
    expect(f.editor.applyPasteMode).not.toHaveBeenCalled();
    expect(f.controller.open(request("next"))).toBe(true);
    expect(f.pending).toHaveLength(0);
    decision.resolve("fallback");
    await flush();
    expect(f.editor.applyPasteMode).toHaveBeenNthCalledWith(1, "inline", "file");
    expect(f.pending).toHaveLength(1);
    expect(f.pending[0]!.request.text).toBe("next");
  });
});

describe("PasteMenu layout bounds", () => {
  it("按终端高度扣除底部边距，极低高度缩减边距保证当前选项可见", () => {
    expect([30, 12, 8, 5].map(rows => [pasteMenuBottomMargin(rows), pasteMenuAvailableRows(rows)])).toEqual([
      [4, 26],
      [4, 8],
      [4, 4],
      [4, 1],
    ]);
    expect([4, 3, 2, 1, 0].map(rows => [pasteMenuBottomMargin(rows), pasteMenuAvailableRows(rows)])).toEqual([
      [3, 1],
      [2, 1],
      [1, 1],
      [0, 1],
      [0, 0],
    ]);
  });
});

describe("PasteMenuComponent", () => {
  const keys = {
    matches(data: string, action: string) {
      return (data === "\x1b[A" && action === "tui.select.up") ||
        (data === "\x1b[B" && action === "tui.select.down") ||
        (data === "\r" && action === "tui.select.confirm") ||
        (data === "\x1b" && action === "tui.select.cancel");
    },
  };
  const theme = {
    fg: (_token: string, text: string) => text,
    bold: (text: string) => text,
  };
  const frame = (lines: readonly string[]) => stripTerminalSequences(lines.join("\n"));

  it("V01/V02: 标准 80 列菜单固定文案、默认 wrapped，上下循环，Enter 只确认不回显", () => {
    const done = vi.fn();
    const component = new PasteMenuComponent(theme, keys, {
      request: makeTextPasteRequest("x".repeat(8192)),
      ascii: false,
      rows: () => 30,
      done,
    });
    const lines = component.render(80);
    expect(lines).toHaveLength(11);
    expect(frame(lines)).toContain("Pasted 1 lines · 8.0 KiB");
    expect(frame(lines)).toContain("› Attach as a wrapped block");
    component.handleInput("\x1b[A");
    expect(frame(component.render(80))).toContain("› Insert as editable text");
    component.handleInput("\x1b[B");
    expect(frame(component.render(80))).toContain("› Attach as a wrapped block");
    component.handleInput("\r");
    expect(done).toHaveBeenCalledExactlyOnceWith("wrapped");
  });

  it("V09: 40 列标准、24 列紧凑、高度 6 无框、高度 2 单行，过滤不泄漏按键", () => {
    const done = vi.fn();
    const rows = { value: 30 };
    const component = new PasteMenuComponent(theme, keys, {
      request: makeTextPasteRequest("x".repeat(50 * 3)),
      ascii: true,
      rows: () => rows.value,
      done,
    });
    expect(component.render(40)).toHaveLength(11);
    expect(component.render(24)).toHaveLength(7);
    rows.value = 6;
    expect(component.render(80)).toHaveLength(6);
    rows.value = 2;
    expect(component.render(80)).toHaveLength(2);
    rows.value = 30;
    component.handleInput("\x1b");
    expect(done).toHaveBeenCalledExactlyOnceWith("inline");
    expect(done).not.toHaveBeenCalledWith("text");
  });

  it("V08/V09: 0 宽或 0 行不打开菜单，异步回退 Inline", async () => {
    const done = vi.fn();
    const rows = { value: 0 };
    const component = new PasteMenuComponent(theme, keys, {
      request: makeTextPasteRequest("x"),
      ascii: false,
      rows: () => rows.value,
      done,
    });
    expect(component.render(80)).toEqual([]);
    await Promise.resolve();
    expect(done).toHaveBeenCalledExactlyOnceWith("inline");
  });
});
