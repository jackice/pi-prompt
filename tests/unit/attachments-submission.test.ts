import { appendFile, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, InputEvent, InputEventResult } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttachmentStore } from "../../src/attachments/store.ts";
import { AttachmentSubmission } from "../../src/attachments/submission.ts";

const image = { type: "image" as const, mimeType: "image/png", data: "aGVsbG8=" };
const native = { ...image, data: "bmF0aXZl" };
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0)) await fn(); });
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "attachment-submission-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "session.jsonl");
  await writeFile(file, "");
  const branch: { type: "message"; id: string; parentId: string | null; message: { role: "user"; content: unknown } }[] = [];
  let session = "session-1";
  const notify = vi.fn();
  const confirm = vi.fn(async () => true);
  const ctx = {
    hasUI: true, isIdle: vi.fn(() => true), model: { input: ["text", "image"] },
    ui: { notify, confirm, getEditorText: vi.fn(() => ""), setEditorText: vi.fn() },
    sessionManager: { getSessionId: () => session, getLeafId: () => branch.at(-1)?.id ?? null,
      getEntries: () => [...branch], getBranch: () => [...branch], getSessionFile: () => file },
  } as unknown as ExtensionContext;
  const pi = { sendUserMessage: vi.fn() } as unknown as ExtensionAPI;
  const store = new AttachmentStore({ maxCount: 8, prepare: async () => ({ mimeType: image.mimeType, imageData: image.data, width: 2, height: 3 }) });
  store.add("image.png");
  for (let i = 0; i < 8; i++) await Promise.resolve();
  const changed = vi.fn();
  const submission = new AttachmentSubmission(store, pi, changed);
  cleanups.push(() => { submission.dispose(); store.dispose(); });
  const input = (text = "analyze", images?: typeof image[], source: InputEvent["source"] = "interactive") => submission.input({ type: "input", source, text, ...(images ? { images } : {}) }, ctx);
  async function persist(content: unknown, options: { observe?: boolean; disk?: boolean; copy?: boolean } = {}) {
    const message = { role: "user" as const, content };
    if (options.observe !== false) submission.observeMessage(message, ctx);
    const entry = { type: "message" as const, id: String(branch.length + 1), parentId: branch.at(-1)?.id ?? null, message: options.copy ? { ...message } : message };
    branch.push(entry);
    if (options.disk !== false) await appendFile(file, JSON.stringify(entry) + "\n");
    return entry;
  }
  return { ctx, pi, store, submission, input, persist, branch, notify, confirm, file, changed, changeSession: () => { session = "session-2"; } };
}
function content(result: InputEventResult | void) {
  if (result?.action !== "transform") throw new Error("Expected transform");
  return [{ type: "text", text: result.text }, ...(result.images ?? [])];
}

describe("AttachmentSubmission", () => {
  it("仅标记Enter走唯一纯图提交，未确认时禁止重复", async () => {
    const f = await fixture();
    expect(f.submission.sendInline(f.ctx)).toBe(true);
    expect(f.pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(f.pi.sendUserMessage).toHaveBeenCalledWith([image]);
    expect(f.submission.sendInline(f.ctx)).toBe(false);
    expect(f.pi.sendUserMessage).toHaveBeenCalledTimes(1);
  });
  it("原生文字只transform一次，保留native顺序，事件/新branch/真实JSONL共同确认后释放", async () => {
    const f = await fixture();
    const result = await f.input("analyze", [native]);
    expect(result).toEqual({ action: "transform", text: "analyze", images: [native, image] });
    expect(f.pi.sendUserMessage).not.toHaveBeenCalled();
    expect(f.store.list()[0]?.status).toBe("reserved");
    expect(await f.input("second draft")).toEqual({ action: "handled" });
    expect(f.notify).toHaveBeenLastCalledWith(expect.stringContaining("待确认"), "warning");
    expect(f.ctx.ui.setEditorText).not.toHaveBeenCalled();
    await f.persist(content(result));
    await f.submission.reconcile(f.ctx);
    expect(f.store.list()).toEqual([]);
    expect(f.submission.status()).toContain("空闲");
  });

  it.each(["rpc", "extension"] as const)("%s不附加互动草稿，空输入也不提交", async source => {
    const f = await fixture();
    expect(await f.input("analyze", [native], source)).toBeUndefined();
    expect(await f.input("  ")).toBeUndefined();
    expect(f.store.list()[0]?.status).toBe("ready");
  });

  it("非视觉模型拒绝带附件提交并保留原附件，不追加扩展二进制", async () => {
    const f = await fixture();
    Object.assign(f.ctx, { model: { input: ["text"] } });
    expect(await f.input()).toEqual({ action: "handled" });
    expect(f.notify).toHaveBeenLastCalledWith(expect.stringContaining("图片"), "warning");
    expect(f.ctx.ui.setEditorText).not.toHaveBeenCalled();
    f.submission.send(f.ctx);
    expect(f.pi.sendUserMessage).not.toHaveBeenCalled();
    expect(f.store.list()[0]?.status).toBe("ready");
    expect(f.notify).toHaveBeenLastCalledWith(expect.stringContaining("图片"), "warning");
  });

  it("预留期间再次交互提交被门禁拒绝，不覆盖新编辑器，不复用附件", async () => {
    const f = await fixture();
    await f.input();
    vi.mocked(f.ctx.ui.getEditorText).mockReturnValue("new editor draft");
    const incoming = { type: "input" as const, source: "interactive" as const, text: "second", images: [native] };
    expect(f.submission.input(incoming, f.ctx)).toEqual({ action: "handled" });
    expect(incoming).toEqual({ type: "input", source: "interactive", text: "second", images: [native] });
    expect(f.store.list()[0]?.status).toBe("reserved");
    expect(f.ctx.ui.setEditorText).not.toHaveBeenCalled();
    expect(f.pi.sendUserMessage).not.toHaveBeenCalled();
    expect(f.notify).toHaveBeenLastCalledWith(expect.stringContaining("待确认"), "warning");
  });

  it("预留期间另一同内容交互提交被门禁拒绝，不影响原批次确认", async () => {
    const f = await fixture();
    await f.input();
    expect(await f.input("analyze", [{ ...image }])).toEqual({ action: "handled" });
    await f.persist([{ type: "text", text: "analyze" }, image]);
    await f.submission.reconcile(f.ctx);
    expect(f.submission.status()).toContain("空闲");
    expect(f.store.list()).toEqual([]);
  });

  it.each(["editor", "busy"])("纯图%s冲突不调用发送且保留原状态", async reason => {
    const f = await fixture();
    if (reason === "editor") vi.mocked(f.ctx.ui.getEditorText).mockReturnValue("  unsent  ");
    else vi.mocked(f.ctx.isIdle).mockReturnValue(false);
    f.submission.send(f.ctx);
    expect(f.pi.sendUserMessage).not.toHaveBeenCalled();
    expect(f.store.list()[0]?.status).toBe("ready");
  });

  it("send void只预留，自身extension input在异步链后用逐项对象及完整摘要关联一次", async () => {
    const f = await fixture();
    f.submission.send(f.ctx);
    const sent = vi.mocked(f.pi.sendUserMessage).mock.calls[0]![0] as typeof image[];
    expect(sent).toEqual([image]);
    expect(f.submission.status()).toContain("预留");
    await Promise.resolve();
    expect(await f.input("", [...sent], "extension")).toBeUndefined();
    await f.persist(sent);
    await f.submission.reconcile(f.ctx);
    expect(f.store.list()).toEqual([]);
    expect(f.pi.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it.each(["foreign-before", "foreign-after", "deep-copy", "changed-text", "own-twice"])("同内容来源%s保守未确认且禁止再次send", async reason => {
    const f = await fixture();
    if (reason === "foreign-before") await f.input("", [{ ...image }], "extension");
    f.submission.send(f.ctx);
    const sent = vi.mocked(f.pi.sendUserMessage).mock.calls[0]![0] as typeof image[];
    await f.input(reason === "changed-text" ? "changed" : "", reason === "deep-copy" ? sent.map(value => ({ ...value })) : [...sent], "extension");
    if (reason === "foreign-after") await f.input("", [{ ...image }], "extension");
    if (reason === "own-twice") await f.input("", [...sent], "extension");
    await f.persist(sent);
    await f.submission.reconcile(f.ctx);
    expect(f.store.list()[0]?.status).toBe("reserved");
    expect(f.submission.status()).toContain("未确认");
    f.submission.send(f.ctx);
    expect(f.pi.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it.each(["no-event", "copy", "no-disk", "duplicate", "session", "wrong-content"])("缺少可靠证据%s不释放也不自动重发", async reason => {
    const f = await fixture();
    const result = await f.input();
    const submitted = content(result);
    await f.persist(reason === "wrong-content" ? "analyze" : submitted, { observe: reason !== "no-event", copy: reason === "copy", disk: reason !== "no-disk" });
    if (reason === "duplicate") await f.persist(submitted);
    if (reason === "session") f.changeSession();
    await f.submission.reconcile(f.ctx);
    await f.submission.reconcile(f.ctx);
    expect(f.submission.status()).toContain("未确认");
    expect(f.store.list()[0]?.status).toBe("reserved");
    expect(f.pi.sendUserMessage).not.toHaveBeenCalled();
  });

  it("排除旧同内容记录，且按解码字节摘要匹配换行base64", async () => {
    const f = await fixture();
    await f.persist([{ type: "text", text: "analyze" }, image]);
    const result = await f.input();
    const transformed = content(result);
    transformed[1] = { ...image, data: "aGVs\nbG8=" };
    await f.persist(transformed);
    await f.submission.reconcile(f.ctx);
    expect(f.store.list()).toEqual([]);
  });

  it("JSONL过大不可确证时说明原因并保留，不读取无界会话", async () => {
    const f = await fixture();
    const result = await f.input();
    await f.persist(content(result));
    await truncate(f.file, 65 * 1024 * 1024);
    await f.submission.reconcile(f.ctx);
    expect(f.store.list()[0]?.status).toBe("reserved");
    expect(f.submission.status()).toContain("未确认");
    expect(f.notify).toHaveBeenLastCalledWith(expect.stringContaining("大小"), "warning");
  });

  it("discard必须真实确认，取消保留；确认期间reset后不得误删新批次", async () => {
    const f = await fixture();
    await f.input();
    f.confirm.mockResolvedValueOnce(false);
    await f.submission.discard(f.ctx);
    expect(f.store.list()[0]?.status).toBe("reserved");
    const decision = Promise.withResolvers<boolean>();
    f.confirm.mockImplementationOnce(() => decision.promise);
    const discarding = f.submission.discard(f.ctx);
    expect(f.confirm).toHaveBeenLastCalledWith(expect.any(String), expect.stringContaining("可能已送达"));
    f.submission.reset();
    f.store.add("new.png");
    for (let i = 0; i < 8; i++) await Promise.resolve();
    await f.input("new");
    decision.resolve(true);
    await discarding;
    expect(f.store.list()).toEqual([expect.objectContaining({ ordinal: 2, status: "reserved" })]);
    await f.submission.discard(f.ctx);
    expect(f.store.list()).toEqual([]);
  });

  it("discard不清同会话外来源歧义", async () => {
    const f = await fixture();
    await f.input("analyze", [image], "extension");
    await f.input();
    await f.submission.discard(f.ctx);
    f.store.add("second.png");
    for (let i = 0; i < 8; i++) await Promise.resolve();
    const result = await f.input();
    await f.persist(content(result));
    await f.submission.reconcile(f.ctx);
    expect(f.submission.status()).toContain("未确认");
    expect(f.store.list()[0]?.status).toBe("reserved");
  });

  it.each(["reset", "dispose", "session", "branch", "foreign"])("真实JSONL异步读取后重新检查%s，不释放新的或已失去归因的批次", async reason => {
    const f = await fixture();
    const result = await f.input();
    await f.persist(content(result));
    const reconciling = f.submission.reconcile(f.ctx);
    if (reason === "session") f.changeSession();
    else if (reason === "branch") f.branch.length = 0;
    else if (reason === "foreign") await f.input("analyze", [{ ...image }], "extension");
    else {
      f.submission.reset();
      f.store.add("new.png");
      for (let i = 0; i < 8; i++) await Promise.resolve();
      if (reason === "dispose") f.submission.dispose();
      else await f.input("new");
    }
    await reconciling;
    if (reason === "dispose") {
      expect(f.store.list()).toEqual([]);
      expect(await f.input()).toBeUndefined();
    } else expect(f.store.list()[0]?.status).toBe("reserved");
  });
});
