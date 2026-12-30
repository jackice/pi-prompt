import { createHash } from "node:crypto";

export type AttachmentMarkerKind = "media" | "text-file";
export interface AttachmentRange { id: string; start: number; end: number; kind?: AttachmentMarkerKind }
interface TextRange { start: number; end: number }
const historyLimit = 256;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** 身份绑定到 UTF16 编辑区间，显示编号从不作为附件查找键。 */
export class AttachmentMarkers {
  private current: AttachmentRange[] = [];
  private readonly history: { digest: string; ranges: AttachmentRange[] }[] = [];

  get ranges(): readonly AttachmentRange[] { return this.current; }
  add(id: string, ordinal: number, start: number, kind: AttachmentMarkerKind = "media", token = `▧ #${ordinal}`): void {
    this.current.push({ id, start, end: start + token.length, ...(kind === "text-file" ? { kind } : {}) });
    this.current.sort((a, b) => a.start - b.start);
  }
  clear(): void { this.current = []; }
  forget(id: string): void { this.current = this.current.filter(range => range.id !== id); }
  restore(ranges: readonly AttachmentRange[]): void { this.current = ranges.map(range => ({ ...range })); }
  remember(text: string, extra?: AttachmentRange): void {
    const ranges = extra ? [...this.current, extra].sort((a, b) => a.start - b.start) : this.current;
    const hash = digest(text);
    const last = this.history.at(-1);
    if (last?.digest === hash && last.ranges.length === ranges.length && last.ranges.every((range, index) => {
      const next = ranges[index]!;
      return range.id === next.id && range.start === next.start && range.end === next.end;
    })) return;
    this.history.push({ digest: hash, ranges: ranges.map(range => ({ ...range })) });
    if (this.history.length > historyLimit) this.history.shift();
  }
  historical(text: string): readonly AttachmentRange[] | undefined {
    const hash = digest(text);
    for (let i = this.history.length - 1; i >= 0; i--) {
      if (this.history[i]!.digest === hash) {
        const ranges = this.history[i]!.ranges;
        this.history.splice(i + 1);
        return ranges;
      }
    }
    return undefined;
  }
  strip(text: string, references?: ReadonlyMap<string, string>): string {
    let clean = text;
    for (let i = this.current.length - 1; i >= 0; i--) {
      const range = this.current[i]!;
      const replacement = range.kind === "text-file" ? references?.get(range.id) ?? "" : "";
      clean = clean.slice(0, range.start) + replacement + clean.slice(range.end);
    }
    return clean;
  }

  /** 原生删除 paste 会同时重编号后续占位符，按独立编辑计算区间而非扁平 diff。 */
  observePasteDeletion(before: string, after: string, start: number, end: number, id: number): boolean {
    const withoutPaste = before.slice(0, start) + before.slice(end);
    const pattern = /\[paste #(\d+)((?: (?:\+\d+ lines|\d+ chars))?)\]/g;
    const expected = withoutPaste.replace(pattern, (token, number: string, suffix: string) =>
      Number(number) > id ? `[paste #${Number(number) - 1}${suffix}]` : token);
    if (expected !== after || this.current.some(range => range.start < end && range.end > start)) return false;
    this.observe(before, withoutPaste, end, start);
    let text = withoutPaste;
    let offset = 0;
    for (const token of withoutPaste.matchAll(pattern)) {
      if (Number(token[1]) <= id) continue;
      const replacement = `[paste #${Number(token[1]) - 1}${token[2]}]`;
      const at = token.index + offset;
      const next = text.slice(0, at) + replacement + text.slice(at + token[0].length);
      this.observe(text, next, at, at + replacement.length);
      offset += replacement.length - token[0].length;
      text = next;
    }
    return true;
  }

  observe(before: string, after: string, cursorBefore: number, cursorAfter: number): { removed: string[]; fragments: TextRange[] } {
    if (before === after) return { removed: [], fragments: [] };
    let start = 0;
    let endBefore = before.length;
    let endAfter = after.length;
    const delta = after.length - before.length;
    // 用实际光标消除相同字符两侧插入时的歧义。
    const insertion = delta >= 0 && after.slice(0, cursorBefore) === before.slice(0, cursorBefore) &&
      after.slice(cursorBefore + delta) === before.slice(cursorBefore);
    if (insertion) { start = cursorBefore; endBefore = start; endAfter = start + delta; }
    else if (delta < 0 && cursorAfter <= cursorBefore && before.slice(0, cursorAfter) === after.slice(0, cursorAfter) &&
      before.slice(cursorAfter - delta) === after.slice(cursorAfter)) {
      start = cursorAfter; endBefore = start - delta; endAfter = start;
    } else {
      while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++;
      while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) { endBefore--; endAfter--; }
    }
    const removed: string[] = [];
    const fragments: TextRange[] = [];
    this.current = this.current.flatMap(range => {
      if (range.end <= start) return [range];
      if (range.start >= endBefore) return [{ ...range, start: range.start + delta, end: range.end + delta }];
      removed.push(range.id);
      if (range.start < start) fragments.push({ start: range.start, end: start });
      if (range.end > endBefore) fragments.push({ start: endAfter, end: range.end + delta });
      return [];
    });
    return { removed, fragments };
  }
}
