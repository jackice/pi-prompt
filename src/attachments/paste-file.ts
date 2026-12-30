import { constants } from "node:fs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, open, realpath, unlink, type FileHandle } from "node:fs/promises";
import { basename, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

import { countPasteLines, formatPasteTitle, normalizePasteNewlines } from "./text-paste.ts";

export const PASTE_FILE_MAX_BYTES = 8 * 1024 * 1024;
export const PASTE_FILE_MAX_COUNT = 32;
export const PASTE_SEARCH_MAX_BYTES = 4096;

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REFERENCE = /^\[Local attachment: paste-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.md; read path: ("(?:\\.|[^"\\])*")\]$/;
const UNSAFE_PATH = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const MAX_PATH_BYTES = 2048;
const MAX_REFERENCE_BYTES = 4096;
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export type PasteFileErrorCode =
  | "PASTE_INVALID_SESSION"
  | "PASTE_INVALID_ID"
  | "PASTE_TOO_LARGE"
  | "PASTE_UNSAFE_ROOT"
  | "PASTE_WRITE_FAILED"
  | "PASTE_VERIFY_FAILED";

export class PasteFileError extends Error {
  constructor(readonly code: PasteFileErrorCode, message: string) {
    super(message);
    this.name = "PasteFileError";
  }
}

export interface SavedPasteFile {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly lines: number;
  readonly reference: string;
  readonly previewLines: readonly string[];
}

export interface SavePasteFileInput {
  readonly sessionId: string;
  readonly text: string;
  readonly agentDir?: string;
  readonly id?: string;
  readonly now?: () => number;
}

export function validPasteId(value: unknown): value is string {
  return typeof value === "string" && UUID_V4.test(value);
}

export function isSafePastePath(path: unknown): path is string {
  return typeof path === "string" &&
    path.length > 0 &&
    isAbsolute(path) &&
    normalize(path) === path &&
    !UNSAFE_PATH.test(path) &&
    Buffer.byteLength(path, "utf8") <= MAX_PATH_BYTES;
}

export function sessionPasteRoot(agentDir: string, sessionId: string): string {
  const hash = createHash("sha256").update(sessionId).digest("hex");
  return join(agentDir, "attachments", "pastes", hash);
}

export function pasteRootBase(agentDir: string): string {
  return join(agentDir, "attachments", "pastes");
}

export function resolvePasteFilePath(id: string, root: string): string {
  if (!validPasteId(id)) throw new PasteFileError("PASTE_INVALID_ID", "粘贴文件 ID 无效。");
  return join(root, `${id}.md`);
}

export function serializePasteReference(id: string, path: string): string {
  if (!validPasteId(id)) throw new PasteFileError("PASTE_INVALID_ID", "粘贴文件 ID 无效。");
  if (!isSafePastePath(path)) throw new PasteFileError("PASTE_VERIFY_FAILED", "粘贴文件路径无效。");
  return `[Local attachment: paste-${id}.md; read path: ${JSON.stringify(path)}]`;
}

export interface ParsedPasteReference {
  readonly id: string;
  readonly path: string;
}

export function parsePasteReference(value: unknown): ParsedPasteReference | undefined {
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > MAX_REFERENCE_BYTES) return undefined;
  const match = REFERENCE.exec(value);
  if (!match) return undefined;
  const id = match[1]!;
  let path: unknown;
  try {
    path = JSON.parse(match[2]!);
  } catch {
    return undefined;
  }
  if (!isSafePastePath(path) || basename(path) !== `${id}.md`) return undefined;
  try {
    if (serializePasteReference(id, path) !== value) return undefined;
  } catch {
    return undefined;
  }
  return { id, path };
}

export function pastePreviewLines(text: string, maxLines = 3): readonly string[] {
  const normalized = normalizePasteNewlines(text);
  const content = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (content.length === 0) return [];
  let prefix = "";
  let bytes = 0;
  let truncated = false;
  for (const { segment } of GRAPHEMES.segment(content)) {
    const size = Buffer.byteLength(segment, "utf8");
    if (bytes + size > PASTE_SEARCH_MAX_BYTES) {
      truncated = true;
      break;
    }
    prefix += segment;
    bytes += size;
  }
  const raw = prefix.split("\n");
  const limit = Math.max(1, Math.floor(maxLines));
  if (!truncated && raw.length <= limit) return raw;
  return [...raw.slice(0, limit - 1), "…"];
}

function isStrictChild(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function ensureSecureRoot(agentDir: string, sessionId: string): Promise<string> {
  if (typeof sessionId !== "string" || sessionId.length === 0 || UNSAFE_PATH.test(sessionId)) {
    throw new PasteFileError("PASTE_INVALID_SESSION", "会话 ID 无效。");
  }
  const attachments = join(agentDir, "attachments");
  const pastes = join(attachments, "pastes");
  try {
    await mkdir(agentDir, { recursive: true, mode: 0o700 });
    await mkdir(attachments, { recursive: true, mode: 0o700 });
    const attachmentsStat = await lstat(attachments);
    if (attachmentsStat.isSymbolicLink() || !attachmentsStat.isDirectory()) {
      throw new PasteFileError("PASTE_UNSAFE_ROOT", "粘贴目录不是安全的普通目录。");
    }
    await mkdir(pastes, { recursive: true, mode: 0o700 });
    const pastesStat = await lstat(pastes);
    if (pastesStat.isSymbolicLink() || !pastesStat.isDirectory()) {
      throw new PasteFileError("PASTE_UNSAFE_ROOT", "粘贴根目录不是安全的普通目录。");
    }
    const root = sessionPasteRoot(agentDir, sessionId);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const rootStat = await lstat(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new PasteFileError("PASTE_UNSAFE_ROOT", "会话粘贴目录不是安全的普通目录。");
    }
    const realPastes = await realpath(pastes);
    const realRoot = await realpath(root);
    if (!isStrictChild(realPastes, realRoot)) {
      throw new PasteFileError("PASTE_UNSAFE_ROOT", "会话粘贴目录越界。");
    }
    await chmod(pastes, 0o700);
    await chmod(root, 0o700);
    return root;
  } catch (error) {
    if (error instanceof PasteFileError) throw error;
    throw new PasteFileError("PASTE_UNSAFE_ROOT", "无法建立安全的粘贴目录。");
  }
}

export async function savePasteFile(input: SavePasteFileInput): Promise<SavedPasteFile> {
  const { text } = input;
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > PASTE_FILE_MAX_BYTES) {
    throw new PasteFileError("PASTE_TOO_LARGE", "粘贴文本超过 8 MiB 限制。");
  }
  const id = input.id ?? randomUUID();
  if (!validPasteId(id)) throw new PasteFileError("PASTE_INVALID_ID", "粘贴文件 ID 无效。");
  const agentDir = input.agentDir ?? getAgentDir();
  const root = await ensureSecureRoot(agentDir, input.sessionId);
  const finalPath = resolvePasteFilePath(id, root);
  const reference = serializePasteReference(id, finalPath);
  const tempPath = join(root, `.${id}.${randomBytes(6).toString("hex")}.tmp`);
  let handle: FileHandle | undefined;
  let published = false;
  try {
    handle = await open(tempPath, "wx", 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await link(tempPath, finalPath);
    published = true;
    await chmod(finalPath, 0o600);
    const info = await lstat(finalPath);
    if (info.isSymbolicLink() || !info.isFile() || info.size !== bytes.length) {
      throw new PasteFileError("PASTE_VERIFY_FAILED", "粘贴文件发布后校验失败。");
    }
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined);
    if (published) await unlink(finalPath).catch(() => undefined);
    if (error instanceof PasteFileError) throw error;
    throw new PasteFileError("PASTE_WRITE_FAILED", "粘贴文件写入失败。");
  } finally {
    await unlink(tempPath).catch(() => undefined);
  }
  const lines = countPasteLines(text);
  return {
    id,
    path: finalPath,
    title: formatPasteTitle({ text, raw: text, lines, bytes: bytes.length }),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
    lines,
    reference,
    previewLines: pastePreviewLines(text),
  };
}

export interface VerifyPasteFileInput {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly agentDir?: string;
}

async function verifyControlledPastePath(agentDir: string, path: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
  const root = resolve(agentDir);
  const rel = relative(root, path);
  if (rel.length === 0 || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  const segments = rel.split(sep);
  if (segments.length !== 4 || segments[0] !== "attachments" || segments[1] !== "pastes") return undefined;
  if (!/^[0-9a-f]{64}$/.test(segments[2] ?? "")) return undefined;
  const filename = segments[3] ?? "";
  if (!filename.endsWith(".md") || !validPasteId(filename.slice(0, -3))) return undefined;
  try {
    let cursor = await realpath(root);
    let info = await lstat(cursor);
    if (info.isSymbolicLink() || !info.isDirectory()) return undefined;
    for (let index = 0; index < segments.length; index += 1) {
      cursor = join(cursor, segments[index]!);
      info = await lstat(cursor);
      if (info.isSymbolicLink()) return undefined;
      if (index === segments.length - 1 ? !info.isFile() : !info.isDirectory()) return undefined;
    }
    if (await realpath(path) !== cursor) return undefined;
    return info;
  } catch {
    return undefined;
  }
}

/** 有界异步读取并核对受控路径、普通文件、大小与 sha256；不将内容放入内存或日志。 */
export async function verifyPasteFile(input: VerifyPasteFileInput): Promise<boolean> {
  if (!isSafePastePath(input.path) || !/^[0-9a-f]{64}$/.test(input.sha256) ||
      !Number.isSafeInteger(input.bytes) || input.bytes < 0 || input.bytes > PASTE_FILE_MAX_BYTES) {
    return false;
  }
  const agentDir = input.agentDir ?? getAgentDir();
  const before = await verifyControlledPastePath(agentDir, input.path);
  if (!before || before.size !== input.bytes) return false;
  let handle: FileHandle | undefined;
  try {
    handle = await open(input.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const info = await handle.stat();
    if (!info.isFile() || info.size !== input.bytes ||
        info.dev !== before.dev || info.ino !== before.ino ||
        info.mtimeMs !== before.mtimeMs) return false;
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    while (position < info.size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, info.size - position), position);
      if (bytesRead === 0) return false;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    const after = await handle.stat();
    if (after.dev !== info.dev || after.ino !== info.ino || after.size !== info.size || after.mtimeMs !== info.mtimeMs) {
      return false;
    }
    if (hash.digest("hex") !== input.sha256) return false;
    const latest = await verifyControlledPastePath(agentDir, input.path);
    return latest !== undefined && latest.dev === after.dev && latest.ino === after.ino &&
      latest.size === after.size && latest.mtimeMs === after.mtimeMs;
  } catch {
    return false;
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
}
