import { beforeEach, describe, expect, it, vi } from "vitest";
import { calculateCellSize, createImageBudget } from "@jackice/pi-ui/image";
import type * as PiPublic from "@earendil-works/pi-coding-agent";
import { deflateSync } from "node:zlib";

function rectanglePng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const contents = Buffer.concat([Buffer.from(type), data]);
    let crc = 0xffffffff;
    for (const byte of contents) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    const result = Buffer.alloc(data.length + 12);
    result.writeUInt32BE(data.length); contents.copy(result, 4); result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4);
    return result;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
  const rows = Buffer.alloc((width * 4 + 1) * height, 255);
  for (let row = 0; row < height; row++) rows[row * (width * 4 + 1)] = 0;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const pi = vi.hoisted(() => ({ resizeImage: vi.fn(), convertToPng: vi.fn() }));
vi.mock("@earendil-works/pi-coding-agent", () => pi);
import * as previewModule from "../../src/attachments/preview.ts";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAHUlEQVR4AQESAO3/AP8AAP8A/wD/AAAA////////ScgJ962rVhsAAAAASUVORK5CYII=";
const facts = { enabled: true, attachment: "server/pane/client", cellSize: { widthPx: 9, heightPx: 18 } };
const entry = (id = "a", generation = 1) => ({ id, generation, mimeType: "image/png", data: png });
function runtime(onChange = vi.fn()) {
  expect(previewModule.AttachmentPreview, "必须提供独立预览运行时").toBeTypeOf("function");
  return new previewModule.AttachmentPreview({ onChange });
}
function frame(preview: InstanceType<typeof previewModule.AttachmentPreview>, id = "a", width = 40, height = 4) {
  preview.beginFrame();
  const lines = preview.render(id, width, height);
  preview.endFrame();
  return lines.join("");
}
const uploads = (lines: readonly string[]) => lines.join("").match(/_Ga=t,/g)?.length ?? 0;
const deletes = (lines: readonly string[]) => lines.join("").match(/_Ga=d,/g)?.length ?? 0;

beforeEach(() => {
  vi.clearAllMocks();
  pi.resizeImage.mockImplementation(async () => ({ data: png, mimeType: "image/png", width: 2, height: 2 }));
  pi.convertToPng.mockImplementation(async (data: string) => ({ data, mimeType: "image/png" }));
});

describe("AttachmentPreview", () => {
  it("禁用和不安全终端不访问payload或解码，并允许同generation在恢复后制备", async () => {
    const preview = runtime();
    const inaccessible = { id: "a", generation: 1, mimeType: "image/png", get data(): string { throw new Error("不应访问payload"); } };
    await preview.reconcile([inaccessible], { enabled: false, attachment: undefined });
    preview.configure({ enabled: false });
    await preview.reconcile([inaccessible], facts);
    expect(pi.resizeImage).not.toHaveBeenCalled();
    expect(frame(preview)).toBe("");
    preview.configure({ enabled: true });
    await preview.reconcile([entry()], facts);
    expect(frame(preview)).toContain("_Ga=t,");
    preview.dispose();
  });

  it("每generation只制备一次有界PNG并通知，无重复decode或render时解码", async () => {
    const changed = vi.fn();
    const preview = runtime(changed);
    await Promise.all([preview.reconcile([entry()], facts), preview.reconcile([entry()], facts)]);
    await preview.reconcile([entry()], facts);
    expect(pi.resizeImage).toHaveBeenCalledTimes(1);
    expect(pi.resizeImage).toHaveBeenCalledWith(Buffer.from(png, "base64"), "image/png", { maxWidth: 384, maxHeight: 160, maxBytes: 1024 * 1024 });
    expect(pi.convertToPng).toHaveBeenCalledWith(png, "image/png");
    expect(changed).toHaveBeenCalledTimes(1);
    const output = frame(preview);
    expect(output).toContain("_Ga=t,");
    expect(frame(preview)).not.toContain("_Ga=t,");
    expect(pi.resizeImage).toHaveBeenCalledTimes(1);
    preview.dispose();
  });

  it("同帧同宽及不同宽高重复测量均保留首次上传，后续帧不重传且遵守高度", async () => {
    const preview = runtime();
    await preview.reconcile([entry()], facts);
    expect(preview.render("a", 40, 3)).toEqual([]);
    preview.beginFrame();
    const wide = preview.render("a", 40, 3);
    const narrow = preview.render("a", 1, 1);
    expect(preview.render("a", 40, 3)).toBe(wide);
    expect(uploads(wide)).toBe(1);
    expect(uploads(narrow)).toBe(1);
    expect(narrow.length).toBeLessThanOrEqual(1);
    expect(preview.render("a", 0, 3)).toEqual([]);
    expect(preview.render("a", 40, 0)).toEqual([]);
    preview.endFrame();
    expect(frame(preview)).not.toContain("_Ga=t,");
    preview.dispose();
  });

  it("公开布局列数与view使用相同PNG几何和cellSize且遵守宽高上限", async () => {
    const preview = runtime();
    expect(preview.renderedColumns("a", 40, 4)).toBe(0);
    await preview.reconcile([entry()], facts);
    expect(preview.renderedColumns("a", 40, 4)).toBe(1);
    expect(preview.renderedColumns("a", 0, 4)).toBe(0);
    expect(preview.renderedColumns("a", 40, 0)).toBe(0);
    preview.beginFrame();
    const lines = preview.render("a", 40, 4);
    expect(lines.join("")).toContain(`c=${preview.renderedColumns("a", 40, 4)}`);
    preview.endFrame();
    preview.dispose();
  });

  it("20次宿主静态重绘仅产生placement，首次及新高度等待合法帧", async () => {
    const preview = runtime();
    await preview.reconcile([entry()], facts);
    expect(preview.renderStatic("a", 40, 4)).toEqual([]);
    expect(frame(preview)).toContain("_Ga=t,");
    for (let index = 0; index < 20; index++) {
      const lines = preview.renderStatic("a", index + 1, 4);
      expect(uploads(lines)).toBe(0);
      expect(lines.join("")).toContain("_Ga=p,");
    }
    expect(preview.renderStatic("a", 40, 2)).toEqual([]);
    expect(frame(preview, "a", 40, 2)).not.toBe("");
    expect(preview.renderStatic("a", 40, 2).join("")).toContain("_Ga=p,");
    preview.dispose();
    expect(preview.renderStatic("a", 40, 2)).toEqual([]);
    expect(deletes(preview.drainDeletes())).toBe(1);
  });

  it("删除在release前收集，测量可重读；仅endFrame消费活动帧中的删除", async () => {
    const preview = runtime();
    await preview.reconcile([entry()], facts);
    const rendered = frame(preview);
    await preview.reconcile([], facts);
    preview.beginFrame();
    const first = preview.renderDeletes();
    expect(deletes(first)).toBe(1);
    expect(preview.renderDeletes()).toBe(first);
    expect(first.join("")).not.toContain("_Ga=t,");
    const id = /_Ga=t,[^;]*i=(\d+)/.exec(rendered)?.[1];
    expect(id).toBeDefined();
    expect(first.join("")).toContain(`i=${id}`);
    preview.endFrame();
    expect(preview.drainDeletes()).toEqual([]);
    preview.dispose();
  });

  it("未排出的删除跨帧保留，dispose后quit仅拿本预算定向delete且幂等", async () => {
    const preview = runtime();
    await preview.reconcile([entry()], facts);
    frame(preview);
    await preview.reconcile([], facts);
    preview.beginFrame(); preview.endFrame();
    await preview.reconcile([entry("b")], facts);
    frame(preview, "b");
    preview.dispose();
    const pending = preview.drainDeletes();
    expect(deletes(pending)).toBe(2);
    expect(pending.join("")).not.toMatch(/_Ga=t,|d=A/);
    expect(preview.drainDeletes()).toEqual([]);
    preview.dispose();
  });

  it("旧generation晚到和dispose后的异步完成不能回写或通知", async () => {
    const deferred = Promise.withResolvers<{ data: string; mimeType: string; width: number; height: number }>();
    pi.resizeImage.mockReturnValueOnce(deferred.promise);
    const changed = vi.fn();
    const preview = runtime(changed);
    const old = preview.reconcile([entry()], facts);
    await preview.reconcile([entry("a", 2)], facts);
    deferred.resolve({ data: png, mimeType: "image/png", width: 2, height: 2 });
    await old;
    expect(changed).toHaveBeenCalledTimes(1);
    expect(pi.convertToPng).toHaveBeenCalledTimes(1);
    expect(frame(preview)).toContain("_Ga=t,");
    const late = Promise.withResolvers<{ data: string; mimeType: string; width: number; height: number }>();
    pi.resizeImage.mockReturnValueOnce(late.promise);
    const pending = preview.reconcile([entry("b")], facts);
    preview.dispose();
    late.resolve({ data: png, mimeType: "image/png", width: 2, height: 2 });
    await pending;
    expect(changed).toHaveBeenCalledTimes(1);
    expect(frame(preview, "b")).toBe("");
  });

  it("epoch变化淘汰旧资源和晚到任务，同generation在新epoch分配新ID", async () => {
    const preview = runtime();
    await preview.reconcile([entry()], facts);
    const first = frame(preview);
    await preview.reconcile([entry()], { ...facts, attachment: "another-client" });
    const second = frame(preview);
    expect(pi.resizeImage).toHaveBeenCalledTimes(2);
    expect(/_Ga=t,[^;]*i=(\d+)/.exec(first)?.[1]).not.toBe(/_Ga=t,[^;]*i=(\d+)/.exec(second)?.[1]);
    preview.dispose();
  });

  it("拒绝转码后超过1MiB的PNG及无效结果，同generation失败不反复解码", async () => {
    pi.convertToPng.mockResolvedValueOnce({ data: "A".repeat(Math.ceil((1024 * 1024 + 1) / 3) * 4), mimeType: "image/png" });
    const preview = runtime();
    await preview.reconcile([entry()], facts);
    await preview.reconcile([entry()], facts);
    expect(frame(preview)).toBe("");
    expect(pi.resizeImage).toHaveBeenCalledTimes(1);
    pi.resizeImage.mockResolvedValueOnce(null);
    await preview.reconcile([entry("a", 2)], facts);
    expect(frame(preview)).toBe("");
    preview.dispose();
  });

  it("退休可在旧安全帧清理，换epoch或unsafe后未排出的删除不能补发", async () => {
    const preview = runtime();
    await preview.reconcile([entry()], facts);
    frame(preview);
    preview.retire();
    preview.beginFrame();
    expect(deletes(preview.renderDeletes())).toBe(1);
    preview.endFrame();
    await preview.reconcile([entry()], facts);
    frame(preview);
    await preview.reconcile([], { ...facts, attachment: "new-client" });
    expect(preview.drainDeletes()).toEqual([]);
    await preview.reconcile([entry()], { ...facts, attachment: "new-client" });
    frame(preview);
    await preview.reconcile([], { enabled: false, attachment: undefined });
    preview.beginFrame();
    expect(preview.renderDeletes()).toEqual([]);
    preview.endFrame();
    expect(preview.drainDeletes()).toEqual([]);
    preview.dispose();
  });

  it("同安全客户端cell变化保留旧图定向删除，不因几何变化丢失清理", async () => {
    const preview = runtime();
    await preview.reconcile([entry()], facts);
    frame(preview);
    await preview.reconcile([entry()], { ...facts, cellSize: { widthPx: 10, heightPx: 20 } });
    preview.beginFrame();
    expect(deletes(preview.renderDeletes())).toBe(1);
    expect(uploads(preview.render("a", 40, 4))).toBe(1);
    preview.endFrame();
    preview.dispose();
  });

  it("同安全epoch禁用后仍可清理，切换像素上限重新制备，失败不反复重试", async () => {
    const preview = runtime();
    await preview.reconcile([entry()], facts);
    frame(preview);
    preview.configure({ enabled: false });
    preview.beginFrame();
    expect(preview.render("a", 40, 4)).toEqual([]);
    expect(deletes(preview.renderDeletes())).toBe(1);
    preview.endFrame();
    preview.configure({ enabled: true, maxWidth: 200, maxHeight: 100 });
    await preview.reconcile([entry()], facts);
    expect(pi.resizeImage).toHaveBeenLastCalledWith(Buffer.from(png, "base64"), "image/png", { maxWidth: 200, maxHeight: 100, maxBytes: 1024 * 1024 });
    pi.resizeImage.mockRejectedValueOnce(new Error("不应泄露原载荷"));
    await preview.reconcile([entry("a", 2)], facts);
    await preview.reconcile([entry("a", 2)], facts);
    expect(pi.resizeImage).toHaveBeenCalledTimes(3);
    expect(frame(preview)).toBe("");
    preview.dispose();
  });

  it("多高度view在跨帧复访仍可渲染且dispose总能定向删除当前所有者", async () => {
    const preview = runtime();
    await preview.reconcile([entry()], facts);
    preview.beginFrame();
    expect(uploads(preview.render("a", 40, 4))).toBe(1);
    expect(uploads(preview.render("a", 20, 2))).toBe(1);
    expect(uploads(preview.render("a", 40, 4))).toBe(1);
    preview.endFrame();
    expect(frame(preview, "a", 40, 4)).not.toBe("");
    expect(frame(preview, "a", 20, 2)).not.toBe("");
    preview.dispose();
    expect(deletes(preview.drainDeletes())).toBe(1);
  });

  it.each([[320, 4], [4, 120]])("真实%ix%i长宽比例的布局列数与公开view完全一致", async (width, height) => {
    const actual = await vi.importActual<typeof PiPublic>("@earendil-works/pi-coding-agent");
    const source = rectanglePng(width, height);
    pi.resizeImage.mockImplementationOnce(() => actual.resizeImage(source, "image/png", { maxWidth: 384, maxHeight: 160, maxBytes: 1024 * 1024 }));
    pi.convertToPng.mockImplementationOnce(actual.convertToPng);
    const preview = runtime();
    await preview.reconcile([entry()], facts);
    const expected = calculateCellSize(width, height, 20, 3, facts.cellSize).columns;
    expect(preview.renderedColumns("a", 20, 3)).toBe(expected);
    preview.beginFrame();
    const lines = preview.render("a", 20, 3);
    expect(lines.length).toBeLessThanOrEqual(3);
    expect(lines.join("")).toContain(`c=${expected}`);
    preview.endFrame();
    preview.dispose();
  });

  it("真实公开Pi缩放与PNG转换输出可交给真实ImageBudget渲染", async () => {
    const actual = await vi.importActual<typeof PiPublic>("@earendil-works/pi-coding-agent");
    pi.resizeImage.mockImplementationOnce(actual.resizeImage);
    pi.convertToPng.mockImplementationOnce(actual.convertToPng);
    const preview = runtime();
    await preview.reconcile([entry()], facts);
    const output = frame(preview);
    expect(output).toContain("_Ga=t,");
    expect(output).toContain("_Ga=p,");
    preview.dispose();
    expect(deletes(preview.drainDeletes())).toBe(1);
  });

  it("8图全部可用，额外图不占预算且默认ID与其它预算不冲突", async () => {
    const preview = runtime();
    const entries = Array.from({ length: 9 }, (_, index) => entry(String(index)));
    await preview.reconcile(entries, facts);
    expect(pi.resizeImage).toHaveBeenCalledTimes(8);
    preview.beginFrame();
    const images = entries.map(item => preview.render(item.id, 40, 1));
    expect(images.slice(0, 8).every(image => uploads(image) === 1)).toBe(true);
    expect(images[8]).toEqual([]);
    preview.endFrame();
    const budget = createImageBudget();
    await budget.prepare("other", { mimeType: "image/png", data: png });
    const other = budget.view("other", { maxWidthCells: 40 }).imageId;
    expect(images.map(image => Number(/_Ga=t,[^;]*i=(\d+)/.exec(image.join(""))?.[1]))).not.toContain(other);
    preview.dispose(); budget.dispose();
  });
});
