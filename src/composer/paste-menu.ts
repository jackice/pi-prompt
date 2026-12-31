import { ChoiceListView, fromPiTheme, type ChoiceListItem, type ThemeLike, type UiTheme } from "@jackice/pi-ui";
import type { Component } from "@earendil-works/pi-tui";

import {
  formatPasteByteSize,
  formatPasteTitle,
  type TextPasteRequest,
} from "../attachments/text-paste.ts";

export type PasteMode = "wrapped" | "local-file" | "inline" | "editable";

export const PASTE_MODES: readonly PasteMode[] = ["wrapped", "local-file", "inline", "editable"];

export const PASTE_LABELS: Readonly<Record<PasteMode, string>> = {
  wrapped: "Attach as a wrapped block",
  "local-file": "Attach as local file",
  inline: "Paste inline",
  editable: "Insert as editable text",
};

export const PASTE_DESCRIPTIONS: Readonly<Record<PasteMode, string>> = {
  wrapped: "Wrap text with boundaries, collapsed",
  "local-file": "Save as a file; agent reads on demand",
  inline: "Use native collapsed paste",
  editable: "Insert full text into editor",
};

export const PASTE_COMPACT_LABELS: Readonly<Record<PasteMode, string>> = {
  wrapped: "Wrapped block",
  "local-file": "Local file",
  inline: "Paste inline",
  editable: "Editable text",
};

const PASTE_HELP = "↑↓ Select · Enter Confirm · Esc Paste inline";
const PASTE_COMPACT_HELP = "↑↓ Select · Enter · Esc Inline";

export interface PasteEditor {
  applyPasteMode(mode: PasteMode, text: string): void;
  replayInput(data: string): void;
  replayMedia?(paths: readonly string[], raw: string): void;
}

export interface PasteMenuPort {
  open(request: TextPasteRequest): boolean;
  enqueue(request: TextPasteRequest): boolean;
  enqueueInput(data: string): boolean;
  enqueueMedia(paths: readonly string[], raw: string): boolean;
  active(): boolean;
  visible(): boolean;
  escape(): void;
}

export interface PasteMenuFailure {
  readonly failed: true;
}

export type PasteMenuResult = PasteMode | undefined | PasteMenuFailure;

export interface PasteMenuHandle {
  readonly result: Promise<PasteMenuResult>;
  close(result: PasteMode | undefined): void;
}

export interface PasteMenuHost {
  openMenu(request: TextPasteRequest): PasteMenuHandle;
  applyLocalFile?(request: TextPasteRequest, stillCurrent: () => boolean): Promise<"applied" | "fallback" | "cancelled">;
}

export interface PasteMenuDependencies {
  readonly host: PasteMenuHost;
  readonly editor: PasteEditor;
  readonly isCurrent: () => boolean;
  readonly shouldOpen?: (request: TextPasteRequest) => boolean;
  readonly notify?: (message: string) => void;
  readonly maxPendingFrames?: number;
  readonly maxPendingBytes?: number;
}

type QueueItem =
  | { readonly kind: "text"; readonly request: TextPasteRequest }
  | { readonly kind: "input"; readonly data: string }
  | { readonly kind: "media"; readonly paths: readonly string[]; readonly raw: string };

const DEFAULT_MAX_PENDING_FRAMES = 4;
const DEFAULT_MAX_PENDING_BYTES = 8 * 1024 * 1024;
const PASTE_MENU_BOTTOM_MARGIN = 4;

export function pasteMenuBottomMargin(terminalRows: number): number {
  if (!Number.isFinite(terminalRows) || terminalRows <= 0) return 0;
  return Math.min(PASTE_MENU_BOTTOM_MARGIN, Math.max(0, Math.floor(terminalRows) - 1));
}

export function pasteMenuAvailableRows(terminalRows: number): number {
  if (!Number.isFinite(terminalRows) || terminalRows <= 0) return 0;
  const rows = Math.floor(terminalRows);
  return Math.max(1, rows - pasteMenuBottomMargin(rows));
}

export class PasteMenuController {
  private readonly host: PasteMenuHost;
  private readonly editor: PasteEditor;
  private readonly isCurrent: () => boolean;
  private readonly shouldOpen: ((request: TextPasteRequest) => boolean) | undefined;
  private readonly notify: ((message: string) => void) | undefined;
  private readonly maxPendingFrames: number;
  private readonly maxPendingBytes: number;
  private queue: QueueItem[] = [];
  private activeHandle: PasteMenuHandle | undefined;
  private currentRequest: TextPasteRequest | undefined;
  private applyingRequest: TextPasteRequest | undefined;
  private applying = false;
  private token = 0;
  private applyToken = 0;

  constructor(dependencies: PasteMenuDependencies) {
    this.host = dependencies.host;
    this.editor = dependencies.editor;
    this.isCurrent = dependencies.isCurrent;
    this.shouldOpen = dependencies.shouldOpen;
    this.notify = dependencies.notify;
    this.maxPendingFrames = dependencies.maxPendingFrames ?? DEFAULT_MAX_PENDING_FRAMES;
    this.maxPendingBytes = dependencies.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES;
  }

  /** 菜单是否实际可见；Applying 期间 overlay 已关闭，但粘贴事务仍占用输入顺序。 */
  visible(): boolean {
    return this.currentRequest !== undefined || this.activeHandle !== undefined;
  }

  active(): boolean {
    return this.visible() || this.applying || this.applyingRequest !== undefined;
  }

  /** 菜单打开前的唯一入口；返回 false 时调用方按原生粘贴处理。 */
  open(request: TextPasteRequest): boolean {
    if (!this.isCurrent()) return false;
    if (this.currentRequest !== undefined || this.activeHandle !== undefined) {
      return this.enqueue(request);
    }
    if (this.applying) {
      return this.enqueue(request);
    }
    if (this.shouldOpen && !this.shouldOpen(request)) return false;
    this.start(request);
    return true;
  }

  /** 菜单已打开时的后续帧；溢出时先关闭并以 Inline 结算当前与排队帧，再返回 false 由宿主原生处理本帧。 */
  enqueue(request: TextPasteRequest): boolean {
    if (!this.isCurrent()) return false;
    if (this.wouldExceed(request)) {
      this.overflowInline();
      return false;
    }
    const wantsMenu = this.shouldOpen?.(request) ?? true;
    this.queue.push(wantsMenu ? { kind: "text", request } : { kind: "input", data: request.raw });
    return true;
  }

  enqueueInput(data: string): boolean {
    if (!this.isCurrent()) return false;
    if (this.wouldExceedItem(Buffer.byteLength(data, "utf8"))) {
      this.overflowInline();
      return false;
    }
    this.queue.push({ kind: "input", data });
    return true;
  }

  enqueueMedia(paths: readonly string[], raw: string): boolean {
    if (!this.isCurrent()) return false;
    if (this.wouldExceedItem(Buffer.byteLength(raw, "utf8"))) {
      this.overflowInline();
      return false;
    }
    this.queue.push({ kind: "media", paths: [...paths], raw });
    return true;
  }

  /** 仅用于输入解析器把单个 Esc flush 时；与组件 Esc 行为一致，固定回退 Inline。 */
  escape(): void {
    const handle = this.activeHandle;
    if (handle) handle.close("inline");
  }

  cancel(): void {
    this.token++;
    this.applyToken++;
    this.activeHandle?.close(undefined);
    this.activeHandle = undefined;
    this.currentRequest = undefined;
    this.applyingRequest = undefined;
    this.queue = [];
    this.applying = false;
  }

  dispose(): void {
    this.cancel();
  }

  private start(request: TextPasteRequest): void {
    const token = ++this.token;
    this.currentRequest = request;
    let handle: PasteMenuHandle;
    try {
      handle = this.host.openMenu(request);
    } catch (error) {
      if (token !== this.token) return;
      this.currentRequest = undefined;
      this.fallbackInline(request);
      return;
    }
    this.activeHandle = handle;
    handle.result.then(
      (result) => this.complete(token, handle, result),
      () => this.complete(token, handle, { failed: true }),
    );
  }

  private complete(token: number, handle: PasteMenuHandle, result: PasteMenuResult): void {
    if (token !== this.token || this.activeHandle !== handle) return;
    const request = this.currentRequest;
    this.activeHandle = undefined;
    this.currentRequest = undefined;
    if (isMenuFailure(result)) {
      if (request) this.fallbackInline(request);
      else this.processQueue();
      return;
    }
    const mode = result;
    if (mode === undefined || request === undefined || !this.isCurrent()) {
      this.processQueue();
      return;
    }
    if (mode === "local-file" && this.host.applyLocalFile !== undefined) {
      this.applying = true;
      this.applyingRequest = request;
      const applyToken = ++this.applyToken;
      void this.host.applyLocalFile(request, () => applyToken === this.applyToken && this.isCurrent()).then(
        (outcome) => {
          if (applyToken !== this.applyToken) return;
          this.applying = false;
          this.applyingRequest = undefined;
          if (outcome === "fallback" && this.isCurrent()) this.editor.applyPasteMode("inline", request.text);
          if (outcome !== "cancelled") this.processQueue();
        },
        () => {
          if (applyToken !== this.applyToken) return;
          this.applying = false;
          this.applyingRequest = undefined;
          if (this.isCurrent()) {
            this.editor.applyPasteMode("inline", request.text);
            this.processQueue();
          }
        },
      );
      return;
    }
    this.editor.applyPasteMode(mode, request.text);
    this.processQueue();
  }

  private fallbackInline(request: TextPasteRequest): void {
    if (!this.isCurrent()) {
      this.processQueue();
      return;
    }
    this.notify?.("粘贴菜单不可用，已回退为 Inline。");
    this.editor.applyPasteMode("inline", request.text);
    this.processQueue();
  }

  private processQueue(): void {
    if (this.applying || this.activeHandle !== undefined || this.currentRequest !== undefined) return;
    if (!this.isCurrent()) {
      this.queue = [];
      return;
    }
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.kind === "input") {
        this.editor.replayInput(next.data);
        continue;
      }
      if (next.kind === "media") {
        this.replayMedia(next.paths, next.raw);
        continue;
      }
      this.start(next.request);
      return;
    }
  }

  private overflowInline(): void {
    const current = this.currentRequest;
    const applying = this.applyingRequest;
    const queued = this.queue;
    this.token++;
    this.applyToken++;
    const handle = this.activeHandle;
    this.activeHandle = undefined;
    this.currentRequest = undefined;
    this.applyingRequest = undefined;
    this.queue = [];
    this.applying = false;
    handle?.close(undefined);
    if (!this.isCurrent()) return;
    if (applying) this.editor.applyPasteMode("inline", applying.text);
    if (current) this.editor.applyPasteMode("inline", current.text);
    for (const item of queued) {
      if (item.kind === "text") this.editor.applyPasteMode("inline", item.request.text);
      else if (item.kind === "media") this.replayMedia(item.paths, item.raw);
      else this.editor.replayInput(item.data);
    }
  }

  private replayMedia(paths: readonly string[], raw: string): void {
    if (this.editor.replayMedia) this.editor.replayMedia(paths, raw);
    else this.editor.replayInput(raw);
  }

  private frameCount(): number {
    let count = this.currentRequest ? 1 : 0;
    if (this.applyingRequest) count++;
    count += this.queue.length;
    return count;
  }

  private queuedBytes(): number {
    let bytes = (this.currentRequest?.bytes ?? 0) + (this.applyingRequest?.bytes ?? 0);
    for (const item of this.queue) {
      bytes += item.kind === "text" ? item.request.bytes : Buffer.byteLength(item.kind === "media" ? item.raw : item.data, "utf8");
    }
    return bytes;
  }

  private wouldExceed(request: TextPasteRequest): boolean {
    return this.frameCount() + 1 > this.maxPendingFrames ||
      this.queuedBytes() + request.bytes > this.maxPendingBytes;
  }

  private wouldExceedItem(bytes: number): boolean {
    return this.frameCount() + 1 > this.maxPendingFrames ||
      this.queuedBytes() + bytes > this.maxPendingBytes;
  }
}

function isMenuFailure(result: PasteMenuResult): result is PasteMenuFailure {
  return typeof result === "object" && result !== null && "failed" in result && result.failed === true;
}

export interface PasteMenuKeybindings {
  matches(data: string, action: string): boolean;
}

export interface PasteMenuComponentOptions {
  readonly request: TextPasteRequest;
  readonly ascii: boolean;
  readonly rows: () => number;
  readonly done: (mode: PasteMode | undefined) => void;
}

export class PasteMenuComponent implements Component {
  private readonly theme: UiTheme;
  private readonly request: TextPasteRequest;
  private readonly keybindings: PasteMenuKeybindings;
  private readonly ascii: boolean;
  private readonly rows: () => number;
  private readonly done: (mode: PasteMode | undefined) => void;
  private selected = 0;
  private view: ChoiceListView | undefined;
  private modeKey = "";
  private disposed = false;
  private closeScheduled = false;

  constructor(
    theme: ThemeLike,
    keybindings: PasteMenuKeybindings,
    options: PasteMenuComponentOptions,
  ) {
    this.theme = fromPiTheme(theme);
    this.keybindings = keybindings;
    this.request = options.request;
    this.ascii = options.ascii;
    this.rows = options.rows;
    this.done = options.done;
  }

  handleInput(data: string): void {
    if (this.disposed) return;
    if (this.keybindings.matches(data, "tui.select.up")) {
      this.selected = (this.selected + PASTE_MODES.length - 1) % PASTE_MODES.length;
      this.view?.setProps({ selectedId: PASTE_MODES[this.selected]! });
      return;
    }
    if (this.keybindings.matches(data, "tui.select.down")) {
      this.selected = (this.selected + 1) % PASTE_MODES.length;
      this.view?.setProps({ selectedId: PASTE_MODES[this.selected]! });
      return;
    }
    if (this.keybindings.matches(data, "tui.select.confirm")) {
      this.done(PASTE_MODES[this.selected]!);
      return;
    }
    if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.done("inline");
    }
  }

  render(width: number): readonly string[] {
    if (this.disposed) return [];
    const columns = Math.max(0, Math.floor(width));
    const rows = Math.max(0, Math.floor(this.rows()));
    if (columns === 0 || rows === 0) {
      if (!this.closeScheduled) {
        this.closeScheduled = true;
        queueMicrotask(() => {
          if (!this.disposed) this.done("inline");
        });
      }
      return [];
    }
    const compact = columns < 40 || rows < 11;
    const viewportRows = rows < 11 ? rows : undefined;
    const key = `${compact ? "compact" : "full"}:${viewportRows ?? "standard"}:${this.ascii ? "ascii" : "unicode"}`;
    if (this.view === undefined || key !== this.modeKey) {
      this.modeKey = key;
      this.view = new ChoiceListView(this.theme, this.buildProps(compact, viewportRows));
    } else {
      this.view.setProps({
        selectedId: PASTE_MODES[this.selected]!,
        items: this.items(compact),
        title: formatPasteTitle(this.request),
        metadata: formatPasteByteSize(this.request.bytes),
      });
    }
    return this.view.render(columns);
  }

  invalidate(): void {
    this.view?.invalidate();
  }

  dispose(): void {
    this.disposed = true;
  }

  private buildProps(compact: boolean, viewportRows: number | undefined) {
    return {
      title: formatPasteTitle(this.request),
      metadata: formatPasteByteSize(this.request.bytes),
      items: this.items(compact),
      selectedId: PASTE_MODES[this.selected]!,
      help: PASTE_HELP,
      compactHelp: PASTE_COMPACT_HELP,
      ascii: this.ascii,
      ...(viewportRows === undefined ? {} : { viewportRows }),
    };
  }

  private items(compact: boolean): readonly ChoiceListItem[] {
    return PASTE_MODES.map((mode) => ({
      id: mode,
      label: compact ? PASTE_COMPACT_LABELS[mode] : PASTE_LABELS[mode],
      ...(compact ? {} : { description: PASTE_DESCRIPTIONS[mode] }),
    }));
  }
}
