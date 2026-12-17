import { afterEach, expect, test, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AttachmentCommands } from "../../src/attachments/commands.ts";
import { AttachmentStore } from "../../src/attachments/store.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
function harness(submission?: { send: (ctx: ExtensionContext) => void; discard: (ctx: ExtensionContext) => Promise<void>; reconcile: (ctx: ExtensionContext) => Promise<void>; status: () => string }) {
  const paths: string[] = [];
  const store = new AttachmentStore({ maxCount: 8, prepare: async path => {
    paths.push(path);
    if (path.includes("missing")) throw new Error("秘密路径不能显示");
    return { mimeType: "image/png", imageData: "SECRET_PAYLOAD", width: 2, height: 3 };
  } });
  const notify = vi.fn();
  let widget: { render(width: number): string[]; invalidate(): void } | undefined;
  const request = vi.fn();
  const ctx = { cwd: "/private/work", ui: { notify, setWidget: (_key: string, factory: unknown) => {
    widget = typeof factory === "function" ? factory({ requestRender: request }) : undefined;
  } } } as unknown as ExtensionContext;
  const runtime = new AttachmentCommands(store, ctx, request, undefined, submission);
  cleanups.push(() => runtime.dispose());
  return { store, paths, notify, runtime, request, widget: () => widget };
}
const settled = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

test("编码删除键支持且keyup及长按不会连续误删", async () => {
  const h = harness();
  h.store.add("/tmp/a.png");
  h.store.add("/tmp/b.png");
  await settled();
  expect(h.runtime.handleAttachmentInput("\x1b[127;1:3u", true)).toBe(false);
  expect(h.runtime.selectedId()).toBeUndefined();
  expect(h.runtime.handleAttachmentInput("\x1b[127u", true)).toBe(true);
  expect(h.runtime.handleAttachmentInput("\x1b[127;1:2u", true)).toBe(true);
  expect(h.store.list()).toHaveLength(2);
  expect(h.runtime.handleAttachmentInput("\x7f", true)).toBe(true);
  expect(h.store.list()).toHaveLength(1);
});

test("同一legacy删除键连续重复时只删除一次，其他操作后才允许重新选择", async () => {
  const h = harness();
  h.store.add("/tmp/a.png");
  h.store.add("/tmp/b.png");
  await settled();
  h.runtime.handleAttachmentInput("\x7f", true);
  expect(h.runtime.handleAttachmentInput("\x7f", true)).toBe(true);
  expect(h.store.list()).toHaveLength(1);
  expect(h.runtime.selectedId()).toBeUndefined();
  expect(h.runtime.handleAttachmentInput("\x7f", true)).toBe(true);
  expect(h.store.list()).toHaveLength(1);
  expect(h.runtime.selectedId()).toBeUndefined();
  expect(h.runtime.handleAttachmentInput("x", true)).toBe(false);
  expect(h.runtime.handleAttachmentInput("\x7f", true)).toBe(true);
  expect(h.runtime.selectedId()).toBe(h.store.list()[0]!.id);
});

test("超出文本卡片可见行数时Backspace不选择隐藏附件", async () => {
  const h = harness();
  for (let index = 0; index < 8; index++) h.store.add(`/tmp/${index}.png`);
  await settled();
  h.runtime.setVisibleAttachmentIds(h.store.list().slice(0, 3).map(item => item.id));
  expect(h.runtime.handleAttachmentInput("\x7f", true)).toBe(true);
  expect(h.runtime.selectedId()).toBe(h.store.list()[2]!.id);
  expect(h.runtime.selectedId()).not.toBe(h.store.list()[7]!.id);
});

test("文本降级左右导航只在当前可见附件内移动", async () => {
  const h = harness();
  for (let index = 0; index < 8; index++) h.store.add(`/tmp/${index}.png`);
  await settled();
  h.runtime.setVisibleAttachmentIds(h.store.list().slice(0, 3).map(item => item.id));
  h.runtime.handleAttachmentInput("\x7f", true);
  expect(h.runtime.selectedId()).toBe(h.store.list()[2]!.id);
  expect(h.runtime.handleAttachmentInput("\x1b[C", true)).toBe(true);
  expect(h.runtime.selectedId()).toBe(h.store.list()[2]!.id);
  expect(h.runtime.handleAttachmentInput("\x1b[D", true)).toBe(true);
  expect(h.runtime.selectedId()).toBe(h.store.list()[1]!.id);
});

test("空输入先选择再删除，左右切换与Escape不破坏附件", async () => {
  const h = harness();
  const first = h.store.add("/tmp/first.png");
  const second = h.store.add("/tmp/second.png");
  await settled();
  expect(h.runtime.handleAttachmentInput("\x7f", true)).toBe(true);
  expect(h.runtime.selectedId()).toBe(second);
  expect(h.store.list()).toHaveLength(2);
  expect(h.runtime.handleAttachmentInput("\x1b[D", true)).toBe(true);
  expect(h.runtime.selectedId()).toBe(first);
  expect(h.runtime.handleAttachmentInput("\x1b[3~", true)).toBe(true);
  expect(h.store.list().map(item => item.id)).toEqual([second]);
  expect(h.runtime.selectedId()).toBeUndefined();
  expect(h.runtime.handleAttachmentInput("\x1b", true)).toBe(false);
  expect(h.runtime.selectedId()).toBeUndefined();
  expect(h.runtime.handleAttachmentInput("\x7f", false)).toBe(false);
  expect(h.store.list()).toHaveLength(1);
});

test("普通输入取消选择而原样继续，reserved和已关闭批次不能键盘移除", async () => {
  const h = harness();
  h.store.add("/tmp/first.png");
  await settled();
  h.runtime.handleAttachmentInput("\x7f", true);
  expect(h.runtime.handleAttachmentInput("中文", true)).toBe(false);
  expect(h.runtime.selectedId()).toBeUndefined();
  h.runtime.handleAttachmentInput("\x7f", true);
  h.store.snapshotReady();
  expect(h.runtime.handleAttachmentInput("\x7f", true)).toBe(false);
  expect(h.runtime.selectedId()).toBeUndefined();
  expect(h.store.list()).toHaveLength(1);
  await h.runtime.dispose();
  expect(h.runtime.handleAttachmentInput("\x7f", true)).toBe(false);
});

test("自然媒体批次接纳后准备，超出容量完整拒绝而不残留部分附件", async () => {
  const h = harness();
  const dir = mkdtempSync(join(tmpdir(), "media-paste-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const sources = [join(dir, "图片 一.png"), join(dir, "图片 二.png")];
  for (const path of sources) writeFileSync(path, "fixture");
  expect(h.runtime.importPaths(sources)).toBe(true);
  await settled();
  expect(h.paths).toEqual(sources);
  const overflow = Array.from({ length: 7 }, (_, i) => join(dir, `${i}.png`));
  for (const path of overflow) writeFileSync(path, "fixture");
  expect(h.runtime.importPaths(overflow)).toBe(false);
  expect(h.store.list().map(item => item.name)).toEqual(["图片 一.png", "图片 二.png"]);
  await h.runtime.dispose();
  expect(h.runtime.importPaths(["/tmp/later.png"])).toBe(false);
});

test("关闭附件界面时将quit语义交给图形清理且只关闭一次", async () => {
  const store = new AttachmentStore({ maxCount: 8, prepare: async () => ({ mimeType: "image/png", imageData: "", width: 1, height: 1 }) });
  const close = vi.fn();
  const graphics = { factory: vi.fn(() => ({ render: () => [], invalidate() {} })), refresh: vi.fn(async () => {}), flush: vi.fn(), retire: vi.fn(), close };
  const ctx = { ui: { setWidget: vi.fn(), notify: vi.fn() } } as unknown as ExtensionContext;
  const commands = new AttachmentCommands(store, ctx, () => {}, undefined, undefined, graphics);
  await commands.dispose(true); await commands.dispose(true);
  expect(close).toHaveBeenCalledExactlyOnceWith(true);
});

test("附件列表永不超过十行，窄窗口保留摘要并提示剩余数量", async () => {
  const h = harness();
  for (let i = 0; i < 8; i++) h.store.add(`image-${i}.png`);
  await settled();
  for (const width of [18, 30, 60, 80, 100, 120]) {
    expect(h.widget()!.render(width).length).toBeLessThanOrEqual(10);
  }
});

test("视频附件列表明确拼图和均匀采样，不把本地路径当模型内容", async () => {
  const store = new AttachmentStore({ maxCount: 8, prepare: async () => ({ mimeType: "image/png", imageData: "VIDEO_PAYLOAD", width: 960, height: 360,
    kind: "video-contact-sheet", video: { durationSeconds: 1.5, frameCount: 6 } }) });
  const notify = vi.fn();
  const ctx = { cwd: "/private", ui: { notify, setWidget() {} } } as unknown as ExtensionContext;
  const commands = new AttachmentCommands(store, ctx, () => {});
  cleanups.push(() => commands.dispose());
  store.add("/private/视频.mov"); await settled();
  await commands.command("list");
  const text = notify.mock.calls.at(-1)?.[0];
  expect(text).toContain("video-contact-sheet"); expect(text).toContain("6帧均匀采样"); expect(text).toContain("960×360");
  expect(text).not.toContain("/private"); expect(text).not.toContain("VIDEO_PAYLOAD");
});

test("提交命令交给桥处理，先核查回执并公开未确认状态", async () => {
  const submission = { send: vi.fn(), discard: vi.fn(async () => {}), reconcile: vi.fn(async () => {}), status: () => "提交状态未确认：保留附件，禁止重发" };
  const h = harness(submission);
  await h.runtime.command("send");
  await h.runtime.command("discard-unconfirmed");
  await h.runtime.command("status");
  expect(submission.send).toHaveBeenCalledTimes(1);
  expect(submission.discard).toHaveBeenCalledTimes(1);
  expect(submission.reconcile).toHaveBeenCalledTimes(3);
  expect(h.notify.mock.calls.at(-1)?.[0]).toContain("提交状态未确认");
});

test("真实命令解析引号中文路径，列表不含路径或payload，窄行无控制字节", async () => {
  const h = harness();
  await h.runtime.command('add "截图 空格.png"'); await settled();
  expect(h.paths).toEqual(["/private/work/截图 空格.png"]);
  expect(h.store.list()[0]?.status).toBe("ready");
  await h.runtime.command("list");
  const message = h.notify.mock.calls.at(-1)?.[0];
  expect(message).toContain("#1"); expect(message).toContain("2×3");
  expect(message).not.toContain("/private"); expect(message).not.toContain("SECRET_PAYLOAD");
  const lines = h.widget()?.render(18) ?? [];
  expect(lines.join(" ")).not.toMatch(/[\x1b\x00-\x08]/);
  expect(lines.join(" ")).not.toContain("SECRET_PAYLOAD");
  expect(h.request).toHaveBeenCalled();
});

test("删除按稳定编号或UUID，clear清空并保留新编号", async () => {
  const h = harness();
  await h.runtime.command("add a.png"); await h.runtime.command("add b.png"); await settled();
  await h.runtime.command("remove #1");
  expect(h.store.list().map(x => x.ordinal)).toEqual([2]);
  await h.runtime.command(`remove ${h.store.list()[0]!.id}`);
  expect(h.store.list()).toEqual([]);
  await h.runtime.command("add c.png"); await h.runtime.command("clear");
  expect(h.store.list()).toEqual([]);
});

test("错误、failed重试与未实现发送均明确提示，不泄露异常", async () => {
  const h = harness();
  await h.runtime.command("add missing.png"); await settled();
  expect(h.store.list()[0]?.status).toBe("failed");
  await h.runtime.command("retry #1"); await settled();
  expect(h.paths).toHaveLength(2);
  for (const command of ['add "unterminated', "remove #99", "retry #99", "send", "discard-unconfirmed", "unknown"]) await h.runtime.command(command);
  const text = h.notify.mock.calls.map(x => x[0]).join("\n");
  expect(text).toContain("提交桥未启用"); expect(text).not.toContain("秘密路径"); expect(text).not.toContain("/private");
});

test("status明确纯文本、无待确认提交，dispose取消监听并卸载", async () => {
  const h = harness();
  await h.runtime.command("status");
  expect(h.notify.mock.calls.at(-1)?.[0]).toContain("无待确认提交");
  h.runtime.dispose(); expect(h.widget()).toBeUndefined();
  h.request.mockClear(); await settled(); expect(h.request).not.toHaveBeenCalled();
});
