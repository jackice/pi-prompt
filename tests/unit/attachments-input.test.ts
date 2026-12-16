import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { resizeImage } from "@earendil-works/pi-coding-agent";

import { prepareLocalAttachment } from "../../src/attachments/input.ts";
import { AttachmentStore } from "../../src/attachments/store.ts";

const fixtures = {
  png: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAHUlEQVR4AQESAO3/AP8AAP8A/wD/AAAA////////ScgJ962rVhsAAAAASUVORK5CYII=",
  jpeg: "/9j/4AAQSkZJRgABAgAAAQABAAD/wAARCAACAAIDAREAAhEBAxEB/9sAQwAGBAUGBQQGBgUGBwcGCAoQCgoJCQoUDg8MEBcUGBgXFBYWGh0lHxobIxwWFiAsICMmJykqKRkfLTAtKDAlKCko/9sAQwEHBwcKCAoTCgoTKBoWGigoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgo/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3X4b6Ppk/w78LTT6dZySyaVau7vApZmMKkkkjk1pm+WYKGPrxjRikpy+yv5n5HDLAYXEN1q1KMpS1baTbb1bbau23q2z/2Q==",
  webp: "UklGRpgAAABXRUJQVlA4TIwAAAAvAUAAEM1VICICHkgAAAAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAA9EAgAAAADg/D0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA5IFIAAAAAACc/wMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAIukLAA==",
};

// 构造CRC正确但解压内容损坏的PNG，避免只测签名或头字段。
function pngChunk(type: string, data: Buffer): Buffer {
  const bytes = Buffer.concat([Buffer.from(type), data]);
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length); bytes.copy(chunk, 4); chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, chunk.length - 4);
  return chunk;
}
function craftedPng(width: number, height: number, pixels: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), pngChunk("IHDR", header), pngChunk("IDAT", pixels), pngChunk("IEND", Buffer.alloc(0))]);
}

describe("prepareLocalAttachment", () => {
  let directory: string;
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "pi-attachment-input-")); });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it.each(["png", "jpeg", "webp"] as const)("真实解码%s且保留原始字节，不依赖文件扩展名", async (format) => {
    const path = join(directory, "中文 图片.bin");
    await writeFile(path, Buffer.from(fixtures[format], "base64"));
    const result = await prepareLocalAttachment(path, new AbortController().signal, 1024 * 1024);
    expect(result).toEqual({ mimeType: `image/${format}`, imageData: fixtures[format], width: 2, height: 2 });
  });

  it("接受指向普通文件的软链接", async () => {
    const path = join(directory, "image.png");
    const link = join(directory, "alias.png");
    await writeFile(path, Buffer.from(fixtures.png, "base64")); await symlink(path, link);
    expect((await prepareLocalAttachment(link, new AbortController().signal, 1024)).imageData).toBe(fixtures.png);
  });

  it("拒绝目录、缺失文件和字节超限，错误中不泄露路径", async () => {
    const folder = join(directory, "secret-folder"); await mkdir(folder);
    const large = join(directory, "secret-large.png"); await writeFile(large, Buffer.from(fixtures.png, "base64"));
    for (const [path, maxBytes, code] of [[folder, 1024, "ATTACHMENT_NOT_FILE"], [join(directory, "secret-missing"), 1024, "ATTACHMENT_READ_FAILED"], [large, 8, "ATTACHMENT_TOO_LARGE"]] as const) {
      await expect(prepareLocalAttachment(path, new AbortController().signal, maxBytes)).rejects.toMatchObject({ code });
      try { await prepareLocalAttachment(path, new AbortController().signal, maxBytes); } catch (error) { expect(String(error)).not.toMatch(/secret-|pi-attachment-input/); }
    }
  });

  it.each([Buffer.from("not an image"), Buffer.from(fixtures.png, "base64").subarray(0, 33), craftedPng(2, 2, Buffer.from("invalid zlib")), craftedPng(2, 2, deflateSync(Buffer.alloc(1)))])("拒绝无效签名或不能真实解码的图片 %#", async (data) => {
    const path = join(directory, "bad.png"); await writeFile(path, data);
    await expect(prepareLocalAttachment(path, new AbortController().signal, 1024)).rejects.toMatchObject({ code: "ATTACHMENT_INVALID_IMAGE" });
  });

  it.each([[8193, 1], [5000, 5000], [0, 1]])("解码之前硬限制尺寸 %ix%i", async (width, height) => {
    const path = join(directory, "oversized.png"); await writeFile(path, craftedPng(width, height, deflateSync(Buffer.alloc(1))));
    await expect(prepareLocalAttachment(path, new AbortController().signal, 1024)).rejects.toMatchObject({ code: "ATTACHMENT_DIMENSIONS" });
  });

  it("真实文件失败进入Store仍保留安全可见原因", async () => {
    const store = new AttachmentStore({ maxCount: 8, prepare: (path, signal) => prepareLocalAttachment(path, signal, 1024) });
    const { promise, resolve } = Promise.withResolvers<void>();
    store.subscribe(() => { if (store.list()[0]?.status === "failed") resolve(); });
    store.add(join(directory, "missing-secret.png"));
    await promise;
    expect(store.list()[0]?.error).toEqual({ code: "ATTACHMENT_READ_FAILED", message: "无法读取图片文件。", retryable: true });
    store.dispose();
  });

  it("模型输入超过2000边长时真实缩放，保持比例并返回有效图片", async () => {
    const path = join(directory, "wide.png");
    const width = 2400, height = 8;
    const rows = Buffer.alloc((width * 4 + 1) * height, 255);
    for (let row = 0; row < height; row++) rows[row * (width * 4 + 1)] = 0;
    await writeFile(path, craftedPng(width, height, deflateSync(rows)));
    const result = await prepareLocalAttachment(path, new AbortController().signal, 20 * 1024 * 1024);
    expect(result.width).toBeLessThanOrEqual(2000);
    expect(result.height).toBeGreaterThan(0);
    expect(result.imageData.length).toBeLessThan(4.5 * 1024 * 1024);
    expect(["image/png", "image/jpeg"]).toContain(result.mimeType);
    const decoded = await resizeImage(Buffer.from(result.imageData, "base64"), result.mimeType);
    expect(decoded?.width).toBe(result.width); expect(decoded?.height).toBe(result.height);
  });

  it.each([[8192, 1], [1, 8192]])("官方转换器无法规范化的极薄图%i×%i安全失败", async (width, height) => {
    const pixels = Buffer.alloc((width * 4 + 1) * height, 255);
    for (let row = 0; row < height; row++) pixels[row * (width * 4 + 1)] = 0;
    const path = join(directory, "thin.png");
    await writeFile(path, craftedPng(width, height, deflateSync(pixels)));
    await expect(prepareLocalAttachment(path, new AbortController().signal, 20 * 1024 * 1024))
      .rejects.toMatchObject({ code: "ATTACHMENT_INVALID_IMAGE" });
  });

  it("编码预算超限的有效PNG按模型限制规范化而非保留超大Base64", async () => {
    const original = Buffer.from(fixtures.png, "base64");
    const inflated = Buffer.concat([original.subarray(0, -12), pngChunk("tEXt", Buffer.alloc(3600000, 65)), original.subarray(-12)]);
    const path = join(directory, "metadata-heavy.png"); await writeFile(path, inflated);
    const result = await prepareLocalAttachment(path, new AbortController().signal, 20 * 1024 * 1024);
    expect(result.imageData.length).toBeLessThan(4.5 * 1024 * 1024);
    expect(result.width).toBe(2); expect(result.height).toBe(2);
  });

  it.each([1, 2, 8])("%i张真实图片按顺序准备与释放，列表不复制图片payload", async count => {
    const path = join(directory, "small.png"); await writeFile(path, Buffer.from(fixtures.png, "base64"));
    const store = new AttachmentStore({ maxCount: 8, prepare: (source, signal) => prepareLocalAttachment(source, signal, 1024) });
    const ready = Promise.withResolvers<void>();
    store.subscribe(() => { const items = store.list(); if (items.length === count && items.every(item => item.status === "ready")) ready.resolve(); });
    const ids = Array.from({ length: count }, () => store.add(path));
    await ready.promise;
    const snapshot = store.snapshotReady()!;
    expect(snapshot.attachmentIds).toEqual(ids);
    expect(snapshot.images.map(item => item.data)).toEqual(Array(count).fill(fixtures.png));
    expect(JSON.stringify(store.list())).not.toContain(fixtures.png);
    store.dispose(); expect(store.list()).toEqual([]);
  });

  it("取消读取不返回ready数据", async () => {
    const path = join(directory, "image.png"); await writeFile(path, Buffer.from(fixtures.png, "base64"));
    const controller = new AbortController(); controller.abort();
    await expect(prepareLocalAttachment(path, controller.signal, 1024)).rejects.toMatchObject({ code: "ATTACHMENT_ABORTED" });
  });
});
