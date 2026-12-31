import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createExtension } from "../../src/integration/pi.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); delete process.env.PI_CODING_AGENT_DIR; });
function harness(enabled = true, shape: "band" | "native" = "band", paste = true) {
  const dir = mkdtempSync(join(tmpdir(), "pi-attach-runtime-")); dirs.push(dir); process.env.PI_CODING_AGENT_DIR = dir;
  writeFileSync(join(dir, "pi-prompt.json"), JSON.stringify({ shape, paste: { enabled: paste }, attachments: { enabled } }));
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const notify = vi.fn(); const setWidget = vi.fn();
  let editorFactory: unknown;
  let session = "session-a";
  const ctx = { mode: "tui", cwd: dir, ui: { theme: { fg: (_x: string, s: string) => s }, getEditorComponent: () => editorFactory,
    setEditorComponent: (factory: unknown) => { editorFactory = factory; }, notify, setWidget },
    sessionManager: { getSessionId: () => session, getSessionName: () => undefined, getEntries: () => [] },
    getContextUsage: () => undefined } as unknown as ExtensionContext;
  const pi = { on: (name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(name, fn),
    registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => commands.set(name, command),
    registerMarkdownTransformer: () => {},
    getThinkingLevel: () => undefined } as unknown as ExtensionAPI;
  createExtension(pi);
  handlers.get("session_start")?.({}, ctx);
  return { dir, ctx, notify, setWidget, emit: (name: string) => handlers.get(name)?.({}, ctx),
    command: (args: string) => commands.get("prompt-attach")!.handler(args, ctx), changeSession: () => { session = "session-b"; } };
}

test("native shape 无法安全预检时停用附件并提示原因", async () => {
  const h = harness(true, "native");
  expect(h.notify.mock.calls.some(call => String(call[0]).includes("shape=native"))).toBe(true);
  expect(h.setWidget).not.toHaveBeenCalled();
  await h.command("add a.png");
  expect(h.notify.mock.calls.at(-1)?.[0]).toContain("未启用");
  h.emit("session_shutdown");
});

test("禁用附件且禁用粘贴不会安装widget，管理命令明确不可用", async () => {
  const h = harness(false, "band", false);
  expect(h.setWidget).not.toHaveBeenCalled();
  await h.command("add a.png");
  expect(h.notify.mock.calls.at(-1)?.[0]).toContain("未启用");
  h.emit("session_shutdown");
});

test("禁用附件但启用粘贴时安装独立文本预览widget，管理命令仍不可用", async () => {
  const h = harness(false, "band", true);
  expect(h.setWidget).toHaveBeenCalledWith("pi-prompt:attachments", expect.any(Function), { placement: "aboveEditor" });
  await h.command("add a.png");
  expect(h.notify.mock.calls.at(-1)?.[0]).toContain("未启用");
  h.notify.mockClear();
  await h.command("discard-unconfirmed");
  expect(h.notify).not.toHaveBeenCalled();
  h.emit("session_shutdown");
});

test("tree清空失败草稿，停止卸载组件，旧会话命令拒绝", async () => {
  const h = harness();
  await h.command("add missing.png");
  expect(h.setWidget).toHaveBeenCalled();
  h.emit("session_tree");
  await h.command("list");
  expect(h.notify.mock.calls.at(-1)?.[0]).toContain("没有附件");
  h.changeSession(); await h.command("add other.png");
  expect(h.notify.mock.calls.at(-1)?.[0]).toContain("活动会话");
  await h.emit("session_shutdown");
  expect(h.setWidget.mock.calls.at(-1)?.[1]).toBeUndefined();
});
