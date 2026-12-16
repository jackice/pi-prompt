import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { resizeImage } from "@earendil-works/pi-coding-agent";

import type { PreparedAttachment } from "./store.ts";

const MAX_EDGE = 8192;
const MAX_PIXELS = 16 * 1024 * 1024;
const MODEL_MAX_EDGE = 2000;
const MODEL_MAX_BASE64_BYTES = 4.5 * 1024 * 1024;

class AttachmentInputError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function checkDimensions(width: number, height: number): void {
  if (width < 1 || height < 1 || width > MAX_EDGE || height > MAX_EDGE || width * height > MAX_PIXELS) {
    throw new AttachmentInputError("ATTACHMENT_DIMENSIONS", "图片尺寸超出安全限制（边长8192，像素16777216）。");
  }
}

function inspectImage(bytes: Buffer): { mimeType: string; width: number; height: number } {
  let mimeType = "";
  let width = 0;
  let height = 0;
  if (bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) && bytes.toString("ascii", 12, 16) === "IHDR" && bytes.readUInt32BE(8) === 13) {
    mimeType = "image/png";
    width = bytes.readUInt32BE(16);
    height = bytes.readUInt32BE(20);
  } else if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    mimeType = "image/jpeg";
    let offset = 2;
    while (offset < bytes.length) {
      if (bytes[offset++] !== 0xff) break;
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker === undefined || marker === 0xda || marker === 0xd9) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > bytes.length) break;
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || offset + length > bytes.length) break;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && length >= 8) {
        height = bytes.readUInt16BE(offset + 3);
        width = bytes.readUInt16BE(offset + 5);
        checkDimensions(width, height);
      }
      offset += length;
    }
  } else if (bytes.length >= 20 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP" && bytes.readUInt32LE(4) + 8 === bytes.length) {
    mimeType = "image/webp";
    // 同时检查扩展画布和压缩帧尺寸，避免伪造小画布绕过解码前预算。
    for (let offset = 12; offset + 8 <= bytes.length;) {
      const kind = bytes.toString("ascii", offset, offset + 4);
      const size = bytes.readUInt32LE(offset + 4);
      const start = offset + 8;
      if (start + size > bytes.length) break;
      if (kind === "VP8X" && size >= 10) {
        if ((bytes[start]! & 0x02) !== 0) throw new AttachmentInputError("ATTACHMENT_INVALID_IMAGE", "暂不支持动画图片。");
        width = bytes.readUIntLE(start + 4, 3) + 1;
        height = bytes.readUIntLE(start + 7, 3) + 1;
        checkDimensions(width, height);
      } else if (kind === "VP8L" && size >= 5 && bytes[start] === 0x2f) {
        const packed = bytes.readUInt32LE(start + 1);
        width = (packed & 0x3fff) + 1;
        height = ((packed >>> 14) & 0x3fff) + 1;
        checkDimensions(width, height);
      } else if (kind === "VP8 " && size >= 10 && bytes.toString("hex", start + 3, start + 6) === "9d012a") {
        width = bytes.readUInt16LE(start + 6) & 0x3fff;
        height = bytes.readUInt16LE(start + 8) & 0x3fff;
        checkDimensions(width, height);
      }
      offset = start + size + (size & 1);
    }
  }
  if (!mimeType) throw new AttachmentInputError("ATTACHMENT_INVALID_IMAGE", "仅支持有效的PNG、JPEG和WebP图片。");
  if (width === 0 && height === 0) throw new AttachmentInputError("ATTACHMENT_INVALID_IMAGE", "图片内容损坏或无法解码。");
  checkDimensions(width, height);
  return { mimeType, width, height };
}

export async function prepareLocalAttachment(path: string, signal: AbortSignal, maxBytes: number): Promise<PreparedAttachment> {
  const checkAbort = () => {
    if (signal.aborted) throw new AttachmentInputError("ATTACHMENT_ABORTED", "图片准备已取消。");
  };
  try {
    checkAbort();
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new AttachmentInputError("ATTACHMENT_TOO_LARGE", "图片字节限制无效。");
    // 非阻塞打开防止FIFO等非普通文件挂起；跟随软链接后按真实句柄核验。
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    let bytes: Buffer;
    try {
      checkAbort();
      const stat = await handle.stat();
      if (!stat.isFile()) throw new AttachmentInputError("ATTACHMENT_NOT_FILE", "请选择普通图片文件。");
      if (stat.size > maxBytes) throw new AttachmentInputError("ATTACHMENT_TOO_LARGE", "图片文件超过字节限制。");
      const buffer = Buffer.allocUnsafe(stat.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        checkAbort();
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      checkAbort();
      if (offset > stat.size || offset > maxBytes) throw new AttachmentInputError("ATTACHMENT_TOO_LARGE", "图片文件已变化或超过字节限制。");
      bytes = buffer.subarray(0, offset);
    } finally {
      await handle.close();
    }
    const { mimeType, width, height } = inspectImage(bytes);
    checkAbort();
    // 公开API按模型预算在worker内解码/规范化；没有signal参数，取消只丢弃结果并等待实际settle。
    const decoded = await resizeImage(bytes, mimeType, {
      maxWidth: MODEL_MAX_EDGE,
      maxHeight: MODEL_MAX_EDGE,
      maxBytes: MODEL_MAX_BASE64_BYTES,
    });
    checkAbort();
    if (!decoded || !Number.isInteger(decoded.width) || !Number.isInteger(decoded.height) ||
        decoded.width < 1 || decoded.height < 1 || decoded.width > MODEL_MAX_EDGE || decoded.height > MODEL_MAX_EDGE ||
        decoded.data.length === 0 || decoded.data.length >= MODEL_MAX_BASE64_BYTES || decoded.data.length % 4 !== 0) {
      throw new AttachmentInputError("ATTACHMENT_INVALID_IMAGE", "图片无法满足模型输入预算。");
    }
    // 原始尺寸允许EXIF方向互换；缩放后的MIME/尺寸必须与实际编码头一致。
    if (!((decoded.originalWidth === width && decoded.originalHeight === height) ||
        (decoded.originalWidth === height && decoded.originalHeight === width))) {
      throw new AttachmentInputError("ATTACHMENT_INVALID_IMAGE", "图片尺寸与实际解码不一致。");
    }
    const outputBytes = Buffer.from(decoded.data, "base64");
    if (outputBytes.toString("base64") !== decoded.data) throw new AttachmentInputError("ATTACHMENT_INVALID_IMAGE", "规范化图片编码无效。");
    const output = inspectImage(outputBytes);
    if (output.mimeType !== decoded.mimeType || !((output.width === decoded.width && output.height === decoded.height) ||
        (!decoded.wasResized && output.width === decoded.height && output.height === decoded.width))) {
      throw new AttachmentInputError("ATTACHMENT_INVALID_IMAGE", "规范化图片格式或尺寸不一致。");
    }
    return { mimeType: decoded.mimeType, imageData: decoded.data, width: decoded.width, height: decoded.height };
  } catch (error) {
    if (error instanceof AttachmentInputError) throw error;
    if (signal.aborted) throw new AttachmentInputError("ATTACHMENT_ABORTED", "图片准备已取消。");
    throw new AttachmentInputError("ATTACHMENT_READ_FAILED", "无法读取图片文件。");
  }
}
