import { describe, expect, it, vi } from "vitest";

import { AttachmentStore, type PreparedAttachment } from "../../src/attachments/store.ts";

const image: PreparedAttachment = { mimeType: "image/png", imageData: "original-payload", width: 2, height: 3 };
function pending() { return Promise.withResolvers<PreparedAttachment>(); }
async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve(); }

describe("AttachmentStore", () => {
  it("预览只借用当前已准备内容，预留仍可读，释放后不可读且不暴露源路径", async () => {
    const store = new AttachmentStore({ maxCount: 8, prepare: async () => image });
    const id = store.add("/private/source.png");
    expect(store.previewSources()).toEqual([]);
    await settle();
    expect(store.previewSources()).toEqual([{ id, generation: 1, mimeType: "image/png", data: image.imageData }]);
    const snapshot = store.snapshotReady()!;
    expect(store.previewSources()[0]?.data).toBe(snapshot.images[0]?.data);
    store.settle(snapshot, "confirmed");
    expect(store.previewSources()).toEqual([]);
    store.dispose();
  });
  it("视频并发独立限制1，取消实际settle前不启动下一视频，图片并发2不阻塞", async () => {
    const active = new Map<string, PromiseWithResolvers<PreparedAttachment>>();
    const started: string[] = [];
    const store = new AttachmentStore({ maxCount: 8, prepare: path => { const task = pending(); active.set(path, task); started.push(path); return task.promise; } });
    const first = store.add("one.mp4"); store.add("two.mov"); store.add("a.png"); store.add("b.png");
    expect(started).toEqual(["one.mp4", "a.png", "b.png"]);
    store.remove(first); expect(started).not.toContain("two.mov");
    active.get("one.mp4")!.resolve(image); await settle();
    expect(started).toContain("two.mov");
    active.get("two.mov")!.resolve({ ...image, kind: "video-contact-sheet", video: { durationSeconds: 1, frameCount: 6 } });
    await settle();
    expect(store.list().find(item => item.name === "two.mov")).toMatchObject({ kind: "video-contact-sheet", video: { frameCount: 6 } });
    store.dispose(); active.get("a.png")!.resolve(image); active.get("b.png")!.resolve(image); await settle();
  });
  it("保留稳定 UUID 与递增编号，清洗名称且列表不暴露路径或图片", async () => {
    const store = new AttachmentStore({ maxCount: 8, prepare: async () => image });
    const first = store.add("/private/path/图\u001b[31m\n片.png");
    const second = store.add("/private/path/second.png");
    await settle();
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(store.list()[0]).toMatchObject({ id: first, ordinal: 1, name: "图片.png", status: "ready", width: 2, height: 3 });
    expect(JSON.stringify(store.list())).not.toMatch(/private|original-payload|imageData/);
    store.remove(first);
    const third = store.add("/private/path/third.png");
    expect(store.list().map(({ id, ordinal }) => ({ id, ordinal }))).toEqual([{ id: second, ordinal: 2 }, { id: third, ordinal: 3 }]);
    store.clear();
    store.add("/private/fourth.png");
    expect(store.list()[0]?.ordinal).toBe(4);
    store.dispose();
  });

  it("文件名清除完整ESC/DCS/OSC序列以及C0/C1控制符", () => {
    const store = new AttachmentStore({ maxCount: 8, prepare: () => pending().promise });
    store.add("/private/图\u001bPsecret-command\u001b\\\u001b]0;secret-title\u0007\u0090secret-c1\u009c\u009b31m\u0000\u0085片.png");
    expect(store.list()[0]?.name).toBe("图片.png");
    store.dispose();
  });

  it("限制数量与最多八个附件，拒绝无效配置", () => {
    for (const maxCount of [0, 9, 1.2, NaN]) expect(() => new AttachmentStore({ maxCount, prepare: async () => image })).toThrow();
    const store = new AttachmentStore({ maxCount: 1, prepare: () => pending().promise });
    store.add("one.png");
    expect(() => store.add("/secret/two.png")).toThrow(expect.objectContaining({ code: "ATTACHMENT_LIMIT" }));
    expect(store.list().map((entry) => entry.ordinal)).toEqual([1]);
    store.dispose();
  });

  it("取消运行任务后直到实际 settle 才释放并发槽，过期结果不回写", async () => {
    const tasks = Array.from({ length: 4 }, pending);
    const signals: AbortSignal[] = [];
    let started = 0;
    const store = new AttachmentStore({ maxCount: 8, prepare: (_path, signal) => { signals.push(signal); return tasks[started++]!.promise; } });
    const one = store.add("one.png");
    store.add("two.png");
    store.add("three.png");
    expect(started).toBe(2);
    store.remove(one);
    expect(signals[0]?.aborted).toBe(true);
    store.add("four.png");
    expect(started).toBe(2);
    tasks[0]!.resolve(image);
    await settle();
    expect(started).toBe(3);
    expect(store.list().some((entry) => entry.id === one)).toBe(false);
    tasks[1]!.resolve(image);
    await settle();
    expect(started).toBe(4);
    store.dispose();
    tasks[2]!.resolve(image);
    tasks[3]!.resolve(image);
    await settle();
    expect(store.list()).toEqual([]);
  });

  it("clear取消队列且新任务等待旧任务结束，dispose阻止后续操作", async () => {
    const tasks = [pending(), pending(), pending()];
    const signals: AbortSignal[] = [];
    let started = 0;
    const store = new AttachmentStore({ maxCount: 8, prepare: (_path, signal) => { signals.push(signal); return tasks[started++]!.promise; } });
    store.add("one.png"); store.add("two.png"); store.add("queued.png");
    store.clear();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    const next = store.add("new.png");
    expect(started).toBe(2);
    tasks[0]!.resolve(image);
    await settle();
    expect(started).toBe(3);
    expect(store.list()).toEqual([expect.objectContaining({ id: next, status: "preparing" })]);
    store.dispose();
    expect(signals[2]?.aborted).toBe(true);
    tasks[1]!.resolve(image); tasks[2]!.resolve(image);
    await settle();
    expect(store.list()).toEqual([]);
    expect(() => store.add("new.png")).toThrow(expect.objectContaining({ code: "ATTACHMENT_DISPOSED" }));
  });

  it("失败只暴露固定消息，retry保留编号并递增generation，仅failed可重试", async () => {
    const task = pending();
    let attempt = 0;
    const store = new AttachmentStore({ maxCount: 8, prepare: () => attempt++ === 0 ? task.promise : Promise.resolve(image) });
    const id = store.add("/private/image.png");
    expect(store.retry(id)).toBe(false);
    task.reject(new Error("Cannot read /private/image.png payload-secret"));
    await settle();
    const before = store.list()[0]!;
    expect(before.status).toBe("failed");
    expect(before.error).toMatchObject({ code: "ATTACHMENT_PREPARE_FAILED", retryable: true });
    expect(JSON.stringify(before)).not.toMatch(/private|payload-secret|Cannot read/);
    expect(store.retry("unknown")).toBe(false);
    expect(store.retry(id)).toBe(true);
    await settle();
    expect(store.list()[0]).toMatchObject({ id, ordinal: 1, status: "ready", generation: before.generation + 1 });
    expect(store.list()[0]?.error).toBeUndefined();
    store.dispose();
  });

  it.each([
    ["ATTACHMENT_READ_FAILED", "无法读取图片文件。"],
    ["ATTACHMENT_NOT_FILE", "请选择普通图片文件。"],
    ["ATTACHMENT_TOO_LARGE", "图片文件超过字节限制。"],
    ["ATTACHMENT_INVALID_IMAGE", "图片内容损坏或格式不受支持。"],
    ["ATTACHMENT_DIMENSIONS", "图片尺寸超出安全限制。"],
  ])("显示%s的固定安全原因，不信任异常消息", async (code, message) => {
    const store = new AttachmentStore({ maxCount: 8, prepare: async () => { throw Object.assign(new Error("secret /private/image.png"), { code }); } });
    store.add("image.png");
    await settle();
    expect(store.list()[0]?.error).toEqual({ code, message, retryable: true });
    store.dispose();
  });

  it("订阅观察状态变化，退订和dispose后迟到结果不再通知", async () => {
    const task = pending();
    const store = new AttachmentStore({ maxCount: 8, prepare: () => task.promise });
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.add("one.png");
    expect(listener).toHaveBeenCalledTimes(1);
    task.resolve(image);
    await settle();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    store.clear();
    expect(listener).toHaveBeenCalledTimes(2);
    store.dispose();
  });

  it("获取冻结单次ready快照并禁止修改，dispose仍可清理", async () => {
    const task = pending();
    const store = new AttachmentStore({ maxCount: 8, prepare: () => task.promise });
    expect(store.snapshotReady()).toBeUndefined();
    const id = store.add("one.png");
    expect(store.snapshotReady()).toBeUndefined();
    task.resolve(image);
    await settle();
    const snapshot = store.snapshotReady()!;
    expect(snapshot.attachmentIds).toEqual([id]);
    expect(snapshot.images).toEqual([{ type: "image", mimeType: "image/png", data: image.imageData }]);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.attachmentIds)).toBe(true);
    expect(Object.isFrozen(snapshot.images)).toBe(true);
    expect(Object.isFrozen(snapshot.images[0])).toBe(true);
    expect(store.list()[0]?.status).toBe("reserved");
    expect(store.snapshotReady()).toBeUndefined();
    for (const operation of [() => store.add("two.png"), () => store.remove(id), () => store.clear(), () => store.retry(id)]) {
      expect(operation).toThrow(expect.objectContaining({ code: "ATTACHMENT_RESERVED" }));
    }
    store.dispose();
    expect(store.list()).toEqual([]);
  });

  it("提交全部ready但保留failed，列表修改不能改写内部状态", async () => {
    const store = new AttachmentStore({ maxCount: 8, prepare: async (path) => { if (path === "bad") throw new Error("bad"); return image; } });
    store.add("good"); store.add("bad");
    await settle();
    const listed = store.list();
    try { listed[0]!.status = "failed"; } catch { /* 冻结列表也满足隔离要求。 */ }
    expect(store.list()[0]?.status).toBe("ready");
    const snapshot = store.snapshotReady()!;
    expect(snapshot.attachmentIds).toEqual([listed[0]!.id]);
    expect(store.settle({ ...snapshot }, "confirmed")).toBe(false);
    expect(store.list()[0]?.status).toBe("reserved");
    expect(store.settle(snapshot, "confirmed")).toBe(true);
    expect(store.list()).toEqual([expect.objectContaining({ id: listed[1]!.id, status: "failed" })]);
    expect(store.settle(snapshot, "confirmed")).toBe(false);
    store.dispose();
  });

  it("等待期间其他准备任务可完成，但确认和discard只删除预留的ready批次", async () => {
    const task = pending();
    const store = new AttachmentStore({ maxCount: 8, prepare: path => path === "late" ? task.promise : Promise.resolve(image) });
    store.add("first");
    const late = store.add("late");
    await settle();
    const first = store.snapshotReady()!;
    task.resolve(image);
    await settle();
    expect(store.settle(first, "confirmed")).toBe(true);
    expect(store.list()).toEqual([expect.objectContaining({ id: late, status: "ready" })]);
    const next = store.snapshotReady()!;
    expect(store.settle(first, "discarded")).toBe(false);
    expect(store.settle(next, "discarded")).toBe(true);
    expect(store.list()).toEqual([]);
    store.dispose();
  });

  it("未调用发送时只恢复本批ready，reset使旧快照失效并清全部状态", async () => {
    const task = pending();
    const store = new AttachmentStore({ maxCount: 8, prepare: path => path === "waiting" ? task.promise : Promise.resolve(image) });
    const good = store.add("good");
    store.add("waiting");
    await settle();
    const first = store.snapshotReady()!;
    expect(first.attachmentIds).toEqual([good]);
    expect(store.settle(first, "not-delivered")).toBe(true);
    expect(store.list().map(entry => entry.status)).toEqual(["ready", "preparing"]);
    const second = store.snapshotReady()!;
    store.reset();
    const next = store.add("next");
    await settle();
    expect(store.list()).toEqual([expect.objectContaining({ id: next, ordinal: 3, status: "ready" })]);
    expect(store.settle(second, "discarded")).toBe(false);
    task.resolve(image);
    await settle();
    expect(store.list()).toHaveLength(1);
    store.dispose();
  });
});
