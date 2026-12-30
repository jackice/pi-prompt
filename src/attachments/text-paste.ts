import { randomUUID } from "node:crypto";

export interface PasteThresholds {
  readonly menuThresholdLines: number;
  readonly menuThresholdBytes: number;
}

export interface TextPasteRequest {
  /** 原始粘贴文本；文件模式按原样保存，不实体转义。 */
  readonly text: string;
  readonly raw: string;
  readonly lines: number;
  readonly bytes: number;
}

const MAX_BOUNDARY_ATTEMPTS = 8;
const WRAPPED_PASTE_BLOCK = /^--- BEGIN ATTACHMENT paste-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}) ---\r?\n([\s\S]*?)^--- END ATTACHMENT paste-\1 ---$/gm;

export function normalizePasteNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function countPasteLines(text: string): number {
  const normalized = normalizePasteNewlines(text);
  if (normalized.length === 0) return 0;
  const withoutTrailing = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return withoutTrailing.split("\n").length;
}

export function pasteUtf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function makeTextPasteRequest(text: string, raw = text): TextPasteRequest {
  return {
    text,
    raw,
    lines: countPasteLines(text),
    bytes: pasteUtf8Bytes(text),
  };
}

export function shouldShowPasteMenu(request: TextPasteRequest, thresholds: PasteThresholds): boolean {
  return request.lines >= thresholds.menuThresholdLines || request.bytes >= thresholds.menuThresholdBytes;
}

export function formatPasteByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.trunc(bytes))} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export function formatPasteTitle(request: TextPasteRequest): string {
  return `Pasted ${request.lines} lines`;
}

function boundaryLines(id: string): { begin: string; end: string } {
  return {
    begin: `--- BEGIN ATTACHMENT paste-${id} ---`,
    end: `--- END ATTACHMENT paste-${id} ---`,
  };
}

/** 仅用于 Pi interactive 展示；不修改持久化消息和模型输入。 */
export function collapseWrappedPasteMarkdown(markdown: string): string {
  return markdown.replace(WRAPPED_PASTE_BLOCK, (_match, _id: string, body: string) => {
    const text = body.endsWith("\r\n") ? body.slice(0, -2) : body.endsWith("\n") ? body.slice(0, -1) : body;
    const request = makeTextPasteRequest(text);
    return `\`[wrapped paste · ${request.lines} lines · ${formatPasteByteSize(request.bytes)}]\``;
  });
}

export function wrappedPasteText(text: string, generateId: () => string = randomUUID): string {
  for (let attempt = 0; attempt < MAX_BOUNDARY_ATTEMPTS; attempt += 1) {
    const { begin, end } = boundaryLines(generateId());
    if (text.includes(begin) || text.includes(end)) continue;
    const separator = text.endsWith("\n") ? "" : "\n";
    return `${begin}\n${text}${separator}${end}`;
  }
  // randomUUID 连续冲突几乎不可能；仍保留上一轮无转义边界，避免无限循环或修改原文。
  const { begin, end } = boundaryLines(generateId());
  const separator = text.endsWith("\n") ? "" : "\n";
  return `${begin}\n${text}${separator}${end}`;
}
