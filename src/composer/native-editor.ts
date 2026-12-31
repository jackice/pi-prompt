import { isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { CustomEditor, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Editor, getKeybindings, isKeyRelease, isKeyRepeat, matchesKey, renderFakeCursor, type EditorTheme, type TuiMouseEvent, type TuiMouseEventResult, type TUI } from "@earendil-works/pi-tui";
import { displayWidth } from "@jackice/pi-ui";

import { matchPredictionDraft } from "../prediction/draft.ts";
import { MediaPasteParser, parseMediaPaths, type MediaPasteEvent } from "../attachments/paste.ts";
import type { AttachmentGateDecision, AttachmentGateMode } from "../attachments/gate.ts";
import { makeTextPasteRequest, wrappedPasteText } from "../attachments/text-paste.ts";

import { alignHeading, choosePrefix, composeFrame, type FrameResult } from "./frame.ts";
import { AttachmentMarkers, type AttachmentRange } from "./attachment-markers.ts";
import type { PasteMenuPort, PasteMode } from "./paste-menu.ts";
import type { SubmissionDraftRange, SubmissionDraftSnapshot } from "../attachments/submission.ts";

export interface BandEditorSource {
  renderTitle(columns: number): string;
  renderBands(width: number): { status: string; detail?: string | undefined };
  prefix(): string;
  ascii(): boolean;
  prediction?: { candidate(): string | null; isCurrent(): boolean };
  importMedia?: (paths: readonly string[]) => boolean;
  attachmentDraft?: {
    list(): readonly {
      id: string;
      ordinal: number;
      status: string;
      kind?: string;
      reference?: string;
    }[];
    remove(id: string): boolean;
    restore?(id: string): boolean;
  };
  submitAttachments?: () => boolean;
  attachmentWarning?: (message: string) => void;
  attachmentGate?: (input: {
    mode: AttachmentGateMode;
    hasText: boolean;
    hasMarkers: boolean;
  }) => AttachmentGateDecision;
  pasteMenu?: PasteMenuPort;
  pasteToEditor?: (text: string) => void;
}

interface CaptureState {
  topToken: string;
  bottomToken: string;
  topHidden: number;
  bottomHidden: number;
}

type WorkingStatus = Parameters<CustomEditor["setWorkingStatusIndicator"]>[0];

let tokenCounter = 0;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const emptyCursor = CURSOR_MARKER + renderFakeCursor(" ");
const attachmentMappingWarning = "附件标记位置无法安全映射，请先移除附件后重试；草稿未发送。";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const PASTE_MAX_PAYLOAD = 8 * 1024 * 1024;
const PASTE_FLUSH_MS = 1500;
const PASTE_PREFIX_FLUSH_MS = 30;
const PASTE_TOKEN_SENTINEL = "\u2060";
const PASTE_TOKEN_PATTERN = /\[paste #(\d+)(?= |\])/g;
const PASTE_TOKEN_RESTORE = /(\[paste #\d+)\u2060(?=[ \]])/g;
const ATTACHMENT_MARKER_TOKEN = /^(?:▧ #\d+|\[file #\d+\])$/;

function protectNativePasteTokens(text: string): string {
  return text.replace(PASTE_TOKEN_PATTERN, (_match, number: string) => `[paste #${number}${PASTE_TOKEN_SENTINEL}`);
}

function restoreNativePasteTokens(text: string): string {
  return text.replace(PASTE_TOKEN_RESTORE, "$1");
}

function endsWithPasteStartPrefix(data: string): boolean {
  for (let length = Math.min(PASTE_START.length - 1, data.length); length > 0; length--) {
    if (data.endsWith(PASTE_START.slice(0, length))) return true;
  }
  return false;
}

function mayContainPasteStart(data: string): boolean {
  return data.includes(PASTE_START) || PASTE_START.startsWith(data) || endsWithPasteStartPrefix(data);
}

class AttachmentMappingError extends Error {}

function nextToken(kind: string): string {
  tokenCounter++;
  return `\u0000pi-prompt:${kind}:${tokenCounter}:${Math.random().toString(36).slice(2, 10)}\u0000`;
}

export class BandEditor extends CustomEditor {
  private capture: CaptureState | undefined;
  private lastFrame: FrameResult | undefined;
  private paintedPrediction: { suffix: string; draft: string; columns: number; padding: number } | undefined;
  private workingStatus: WorkingStatus;
  private readonly source: BandEditorSource;
  private readonly nativeKeys: KeybindingsManager;
  private predictionPaste = false;
  private predictionPasteTail = "";
  private insertingPrediction = false;
  private readonly mediaPaste: MediaPasteParser;
  private mediaPasteTimer: NodeJS.Timeout | undefined;
  private menuPasteTimer: NodeJS.Timeout | undefined;
  private menuPasteCollecting = false;
  private bypassPasteMenu = 0;
  private clipboardImportUntil = 0;
  private readonly markers = new AttachmentMarkers();
  private readonly observedAttachments = new Set<string>();
  private editingAttachments = false;
  private attachmentPaste = false;
  private attachmentPasteTail = "";
  private readonly nativePasteLengths = new Map<string, number>();
  private readonly cleanupUndoDigests: string[] = [];
  private readonly pasteLengthHistory = new Map<string, Map<string, number>>();
  private externalTextVersion = 0;
  private pendingSubmissionDraft: SubmissionDraftSnapshot | undefined;

  constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, source: BandEditorSource) {
    super(tui, theme, keybindings, { embedWorkingStatus: true });
    this.source = source;
    this.nativeKeys = keybindings;
    this.mediaPaste = new MediaPasteParser(source.pasteMenu === undefined
      ? {}
      : { textPaste: true, maxPayloadLength: PASTE_MAX_PAYLOAD, maxPayloadBytes: PASTE_MAX_PAYLOAD });
  }

  getFrame(): FrameResult | undefined {
    return this.lastFrame;
  }

  /** 外部替换只解除编辑区间绑定，不修改宿主保留的提交快照。 */
  override setText(text: string): void {
    if (!this.markers) { super.setText(text); return; }
    this.externalTextVersion++;
    this.markers.remember(this.getText());
    this.markers.clear();
    this.nativePasteLengths.clear();
    const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\t/g, "    ");
    let result = protectNativePasteTokens(normalized);
    const ranges: SubmissionDraftRange[] = [];
    const observed: string[] = [];
    for (const item of this.source.attachmentDraft?.list() ?? []) {
      if (item.kind !== "text-file" || !item.reference) continue;
      const position = result.indexOf(item.reference);
      if (position < 0) continue;
      const token = this.source.ascii() ? `[file #${item.ordinal}]` : `▧ #${item.ordinal}`;
      result = result.slice(0, position) + token + result.slice(position + item.reference.length);
      ranges.push({ id: item.id, start: position, end: position + token.length, kind: "text-file" });
      observed.push(item.id);
    }
    super.setText(result);
    this.markers.restore(ranges.sort((left, right) => left.start - right.start));
    for (const id of observed) this.observedAttachments.add(id);
    this.markers.remember(this.getText());
  }

  syncAttachments(): void {
    const draft = this.source.attachmentDraft;
    if (!draft || this.editingAttachments || this.attachmentPaste) return;
    const items = draft.list();
    const ids = new Set(items.map(item => item.id));
    for (const range of [...this.markers.ranges].reverse()) {
      if (!ids.has(range.id)) {
        this.markers.forget(range.id);
        this.deleteAttachmentRange(range);
      }
    }
    for (const id of this.observedAttachments) {
      if (!ids.has(id)) this.observedAttachments.delete(id);
    }
    for (const item of items) {
      if (this.observedAttachments.has(item.id)) continue;
      this.observedAttachments.add(item.id);
      this.moveOutsideMarker();
      const before = this.getText();
      const start = this.cursorOffset();
      const textFile = item.kind === "text-file";
      const token = textFile && this.source.ascii() ? `[file #${item.ordinal}]` : `▧ #${item.ordinal}`;
      this.markers.remember(before);
      this.editingAttachments = true;
      try { super.insertTextAtCursor(token); }
      finally { this.editingAttachments = false; }
      this.observeAttachmentEdit(before, start);
      this.markers.add(item.id, item.ordinal, start, textFile ? "text-file" : "media", token);
      this.markers.remember(this.getText());
    }
  }

  private attachmentReferences(): ReadonlyMap<string, string> {
    const references = new Map<string, string>();
    for (const item of this.source.attachmentDraft?.list() ?? []) {
      if (item.kind === "text-file" && item.reference) references.set(item.id, item.reference);
    }
    return references;
  }

  attachmentText(): string {
    const raw = this.getText();
    let clean = super.getExpandedText();
    const references = this.attachmentReferences();
    const ranges = this.expandedAttachmentRanges(raw);
    for (const range of ranges.reverse()) {
      const replacement = range.kind === "text-file" ? references.get(range.id) ?? "" : "";
      clean = clean.slice(0, range.start) + replacement + clean.slice(range.end);
    }
    return restoreNativePasteTokens(clean);
  }

  override getExpandedText(): string {
    try { return this.attachmentText(); }
    catch (error) {
      if (!(error instanceof AttachmentMappingError)) throw error;
      return super.getExpandedText();
    }
  }

  private expandedAttachmentRanges(raw: string): AttachmentRange[] {
    const ranges = this.markers.ranges.map(range => ({ ...range }));
    let knownDelta = 0;
    for (const paste of raw.matchAll(/\[paste #\d+(?: (?:\+\d+ lines|\d+ chars))?\]/g)) {
      const length = this.nativePasteLengths.get(paste[0]);
      if (length === undefined) continue;
      const delta = length - paste[0].length;
      knownDelta += delta;
      for (let i = 0; i < ranges.length; i++) {
        const original = this.markers.ranges[i]!;
        if (original.start >= paste.index + paste[0].length) {
          ranges[i]!.start += delta;
          ranges[i]!.end += delta;
        }
      }
    }
    if (ranges.length && super.getExpandedText().length - raw.length !== knownDelta) {
      throw new AttachmentMappingError(attachmentMappingWarning);
    }
    return ranges;
  }

  private cursorOffset(): number {
    const cursor = this.getCursor();
    const lines = this.getLines();
    let offset = cursor.col;
    for (let i = 0; i < cursor.line; i++) offset += lines[i]!.length + 1;
    return offset;
  }

  private expandedDraftCursor(raw: string, offset: number): number {
    let mapped = offset;
    for (const token of raw.matchAll(/\[paste #\d+(?: (?:\+\d+ lines|\d+ chars))?\]/g)) {
      const length = this.nativePasteLengths.get(token[0]);
      if (length === undefined) continue;
      if (token.index + token[0].length <= offset) mapped += length - token[0].length;
    }
    return mapped;
  }

  private moveAttachmentCursor(offset: number): void {
    let current = this.cursorOffset();
    while (current !== offset) {
      Editor.prototype.handleInput.call(this, current > offset ? "\x1b[D" : "\x1b[C");
      const next = this.cursorOffset();
      if (next === current || (next > offset && current < offset) || (next < offset && current > offset)) break;
      current = next;
    }
  }

  private moveOutsideMarker(): void {
    const cursor = this.cursorOffset();
    const range = this.markers.ranges.find(range => cursor > range.start && cursor < range.end);
    if (range) this.moveAttachmentCursor(range.end);
  }

  private deleteAttachmentRange(range: { start: number; end: number; id?: string; kind?: AttachmentRange["kind"] }, undoCleanup = false): void {
    const cursor = this.cursorOffset();
    this.editingAttachments = true;
    try {
      this.moveAttachmentCursor(range.end);
      let remaining = range.end - range.start;
      while (remaining > 0) {
        const before = this.getText();
        const end = this.cursorOffset();
        const extra = range.id
          ? { id: range.id, start: range.start, end, ...(range.kind ? { kind: range.kind } : {}) }
          : undefined;
        this.markers.remember(before, extra);
        if (undoCleanup) {
          this.cleanupUndoDigests.push(createHash("sha256").update(before).digest("hex"));
          if (this.cleanupUndoDigests.length > 256) this.cleanupUndoDigests.shift();
        }
        Editor.prototype.handleInput.call(this, "\x7f");
        const after = this.getText();
        if (after === before) break;
        this.markers.observe(before, after, end, this.cursorOffset());
        remaining -= before.length - after.length;
      }
      this.moveAttachmentCursor(cursor <= range.start ? cursor : Math.max(range.start, cursor - (range.end - range.start)));
      this.markers.remember(this.getText());
    } finally { this.editingAttachments = false; }
  }

  private observeAttachmentEdit(before: string, cursor: number): void {
    const change = this.markers.observe(before, this.getText(), cursor, this.cursorOffset());
    this.editingAttachments = true;
    try { for (const id of change.removed) this.source.attachmentDraft?.remove(id); }
    finally { this.editingAttachments = false; }
    for (const range of change.fragments.sort((a, b) => b.start - a.start)) this.deleteAttachmentRange(range);
    this.markers.remember(this.getText());
  }

  private completeMarkerRange(text: string, range: AttachmentRange): boolean {
    if (range.start < 0 || range.end > text.length || range.end <= range.start) return false;
    return ATTACHMENT_MARKER_TOKEN.test(text.slice(range.start, range.end));
  }

  private restoreAttachmentProvenance(): void {
    const text = this.getText();
    const history = this.markers.historical(text);
    const old = [...this.markers.ranges];
    const currentIds = new Set(old.map(range => range.id));
    const valid = history?.filter(range => currentIds.has(range.id) && this.completeMarkerRange(text, range)) ?? [];
    const restored: AttachmentRange[] = [];
    const missing: AttachmentRange[] = [];
    const seen = new Set<string>();
    this.editingAttachments = true;
    try {
      for (const range of history ?? []) {
        if (currentIds.has(range.id) || seen.has(range.id) || range.kind !== "text-file" || !this.completeMarkerRange(text, range)) continue;
        seen.add(range.id);
        if (this.source.attachmentDraft?.restore?.(range.id)) {
          restored.push({ ...range });
          this.observedAttachments.add(range.id);
        } else {
          missing.push({ ...range });
        }
      }
      this.markers.restore([...valid, ...restored]);
      for (const range of old) {
        if (!valid.some(previous => previous.id === range.id)) this.source.attachmentDraft?.remove(range.id);
      }
    } finally {
      this.editingAttachments = false;
    }
    for (const range of [...missing].sort((left, right) => right.start - left.start)) {
      this.deleteAttachmentRange(range, true);
    }
    for (const range of [...(history ?? [])].reverse()) {
      if (!currentIds.has(range.id) && range.kind !== "text-file") this.deleteAttachmentRange(range, true);
    }
  }

  override setWorkingStatusIndicator(indicator: WorkingStatus): void {
    super.setWorkingStatusIndicator(indicator);
    this.workingStatus = indicator;
  }

  private predictionSuffix(): string | undefined {
    const prediction = this.source.prediction;
    if (!prediction || !this.focused) return undefined;
    const candidate = prediction.candidate();
    if (candidate === null || !prediction.isCurrent()) return undefined;
    const draft = this.getText();
    const cursor = this.getCursor();
    return matchPredictionDraft({
      candidate,
      draft,
      cursorAtEnd: cursor.line === 0 && cursor.col === draft.length,
      hasSelection: false, // Pi 公开编辑器没有原生草稿选区 API。
      autocompleteOpen: this.isShowingAutocomplete(),
    });
  }

  private classifySubmitIntent(data: string): "submit" | "followUp" | undefined {
    if (this.nativeKeys.matches(data, "app.message.followUp")) return "followUp";
    if (this.disableSubmit) return undefined;
    const submitKeys = this.nativeKeys.getKeys("tui.input.submit");
    const newLine = this.nativeKeys.matches(data, "tui.input.newLine") ||
      (data.charCodeAt(0) === 10 && data.length > 1) ||
      data === "\x1b\r" ||
      data === "\x1b[13;2~" ||
      (data.length > 1 && data.includes("\x1b") && data.includes("\r")) ||
      (data === "\n" && data.length === 1);
    const cursor = this.getCursor();
    const line = this.getText().split("\n")[cursor.line] ?? "";
    const backslash = cursor.col > 0 && line[cursor.col - 1] === "\\";
    if (newLine) {
      const hasShiftEnter = submitKeys.includes("shift+enter") || submitKeys.includes("shift+return");
      return matchesKey(data, "enter") && hasShiftEnter && backslash ? "submit" : undefined;
    }
    if (this.nativeKeys.matches(data, "tui.input.submit")) {
      return backslash ? undefined : "submit";
    }
    return undefined;
  }

  /** 宿主清空正文前由公开 onTerminalInput 调用；只在可证明拒绝时消费，允许输入交还宿主。 */
  preflightTerminalInput(data: string): { consume: true } | undefined {
    if (isKeyRelease(data)) return undefined;
    const menu = this.source.pasteMenu;
    if (menu?.active()) {
      if (this.menuPasteCollecting || mayContainPasteStart(data)) {
        return this.handleMenuTerminalInput(data, menu);
      }
      if (menu.visible()) {
        if (!/[\x00-\x1f\x7f]/.test(data) && !data.includes("\x1b")) {
          if (!menu.enqueueInput(data)) this.handleObservedInput(data);
          return { consume: true };
        }
        return undefined;
      }
      // Applying 期间菜单已关闭但粘贴事务仍占用队列；普通键入队，提交键继续走下方附件门禁。
      if (!/[\x00-\x1f\x7f]/.test(data) && !data.includes("\x1b")) {
        if (!menu.enqueueInput(data)) this.handleObservedInput(data);
        return { consume: true };
      }
    }
    const applying = menu?.active() === true && menu?.visible() === false;
    if (!this.source.attachmentDraft || !this.source.attachmentGate) {
      if (applying && this.classifySubmitIntent(data) !== undefined) {
        this.source.attachmentWarning?.("粘贴文件仍在准备中：本次不提交任何部分；草稿与附件已保留。");
        this.tui.requestRender();
        return { consume: true };
      }
      return undefined;
    }
    if (this.focused === false) return undefined;
    if (this.onExtensionShortcut?.(data)) return { consume: true };
    const intent = this.classifySubmitIntent(data);
    if (intent === undefined) return undefined;
    if (this.mediaPaste.pending || this.attachmentPaste || data.includes("\x1b[200~") || data.includes("\x1b[201~")) {
      return undefined;
    }
    let expanded: string;
    let text: string;
    try {
      expanded = this.getExpandedText();
      text = this.attachmentText();
    } catch (error) {
      if (!(error instanceof AttachmentMappingError)) throw error;
      this.source.attachmentWarning?.(error.message);
      this.tui.requestRender();
      return { consume: true };
    }
    const trimmed = expanded.trimStart();
    if (trimmed.startsWith("/") || trimmed.startsWith("!")) return undefined;
    if (this.isShowingAutocomplete()) {
      const result = this.confirmAutocomplete();
      if (result === "applied") {
        this.tui.requestRender();
        return { consume: true };
      }
      if (result === "submit") return undefined;
    }
    const hasMarkers = this.markers.ranges.length > 0;
    const hasText = text.trim().length > 0;
    const mode: AttachmentGateMode = intent === "followUp" ? "followUp" : (!hasText && hasMarkers ? "inline" : "text");
    const decision = this.source.attachmentGate({ mode, hasText, hasMarkers });
    if (decision.allow) {
      if (applying) {
        this.source.attachmentWarning?.("粘贴文件仍在准备中：本次不提交任何部分；草稿与附件已保留。");
        this.tui.requestRender();
        return { consume: true };
      }
      return undefined;
    }
    this.source.attachmentWarning?.(decision.message);
    this.tui.requestRender();
    return { consume: true };
  }

  override handleInput(data: string): void {
    this.clipboardImportUntil = 0;
    this.pendingSubmissionDraft = undefined;
    if (this.bypassPasteMenu > 0) {
      this.handleObservedInput(data);
      return;
    }
    if ((!this.source.importMedia && !this.source.pasteMenu) || this.getText().trimStart().startsWith("!")) {
      this.handleNativeInput(data);
      return;
    }
    if (this.source.pasteMenu?.active() && !this.mediaPaste.pending && !data.includes(PASTE_START) &&
        !/[\x00-\x1f\x7f]/.test(data) && !data.includes("\x1b")) {
      if (!this.source.pasteMenu.enqueueInput(data)) this.handleObservedInput(data);
      return;
    }
    if (!this.mediaPaste.pending && data === "\x1b" && !this.source.pasteMenu?.active()) {
      this.handleObservedInput(data);
      return;
    }
    if (!this.mediaPaste.pending && !mayContainPasteStart(data)) {
      this.handleObservedInput(data);
      return;
    }
    clearTimeout(this.mediaPasteTimer);
    const menu = this.source.pasteMenu;
    for (const event of this.mediaPaste.feed(data)) {
      if (event.type === "text-paste" && menu) {
        const request = makeTextPasteRequest(event.text, event.raw);
        if (menu.active()) {
          if (menu.enqueue(request)) continue;
          this.handleObservedInput(event.raw);
          continue;
        }
        if (menu.open(request)) continue;
        this.handleObservedInput(event.raw);
        continue;
      }
      if (menu?.active()) {
        this.routeMenuEvent(event, menu);
        continue;
      }
      if (event.type === "media" && this.source.importMedia?.(event.paths)) {
        this.syncAttachments();
        continue;
      }
      this.handleObservedInput(event.type === "input" ? event.data : event.raw);
    }
    if (this.mediaPaste.pending) {
      this.mediaPasteTimer = setTimeout(() => {
        const activeMenu = this.source.pasteMenu;
        for (const event of this.mediaPaste.flush()) {
          if (activeMenu?.active()) this.routeMenuEvent(event, activeMenu);
          else this.handleNativeInput(event.type === "input" ? event.data : event.raw);
        }
        this.tui.requestRender();
      }, this.mediaPaste.inPaste ? PASTE_FLUSH_MS : PASTE_PREFIX_FLUSH_MS);
      this.mediaPasteTimer.unref();
    }
  }

  private routeMenuEvent(event: MediaPasteEvent, menu: PasteMenuPort): void {
    if (event.type === "text-paste") {
      const request = makeTextPasteRequest(event.text, event.raw);
      if (!menu.enqueue(request)) this.handleObservedInput(event.raw);
      return;
    }
    if (event.type === "media") {
      if (!menu.enqueueMedia(event.paths, event.raw)) {
        if (this.source.importMedia?.(event.paths)) this.syncAttachments();
        else this.handleObservedInput(event.raw);
      }
      return;
    }
    if (event.data === "\x1b") {
      menu.escape();
      return;
    }
    if (this.isMenuKey(event.data)) return;
    if (!menu.enqueueInput(event.data)) this.handleObservedInput(event.data);
  }

  private isMenuKey(data: string): boolean {
    if (data === "\r" || data === "\n" || data === "\r\n") return true;
    if (this.nativeKeys.matches(data, "tui.input.submit") ||
        this.nativeKeys.matches(data, "app.message.followUp")) return true;
    return this.nativeKeys.matches(data, "tui.select.up") ||
      this.nativeKeys.matches(data, "tui.select.down") ||
      this.nativeKeys.matches(data, "tui.select.confirm") ||
      this.nativeKeys.matches(data, "tui.select.cancel");
  }

  cancelMediaInput(): void {
    clearTimeout(this.mediaPasteTimer);
    clearTimeout(this.menuPasteTimer);
    this.menuPasteCollecting = false;
    this.mediaPaste.flush();
    this.clipboardImportUntil = 0;
  }

  /** 菜单选择后的文本应用；Wrapped/Inline 经公开 pasteToEditor 重入，Editable 一次插入。 */
  applyPasteMode(mode: PasteMode, text: string): void {
    if (mode === "editable") {
      this.insertTextAtCursor(protectNativePasteTokens(text));
      return;
    }
    const protectedText = protectNativePasteTokens(text);
    const value = mode === "wrapped" ? this.wrappedInsertion(protectedText) : protectedText;
    const host = this.source.pasteToEditor;
    this.bypassPasteMenu++;
    try {
      if (host) host(value);
      else this.handleObservedInput(PASTE_START + value + PASTE_END);
    } finally {
      this.bypassPasteMenu--;
    }
  }

  private wrappedInsertion(text: string): string {
    const raw = this.getText();
    const expandedPrefix = super.getExpandedText().slice(0, this.expandedDraftCursor(raw, this.cursorOffset()));
    const leading = expandedPrefix.length > 0 && !expandedPrefix.endsWith("\n") ? "\n" : "";
    return `${leading}${wrappedPasteText(text)}\n`;
  }

  /** 菜单排队帧中的普通输入按原顺序交还原生编辑器。 */
  replayInput(data: string): void {
    this.bypassPasteMenu++;
    try {
      this.handleObservedInput(data);
    } finally {
      this.bypassPasteMenu--;
    }
  }

  replayMedia(paths: readonly string[], raw: string): void {
    if (this.source.importMedia?.(paths)) {
      this.syncAttachments();
      return;
    }
    this.replayInput(raw);
  }

  takeSubmissionDraft(expandedText: string): SubmissionDraftSnapshot | undefined {
    const draft = this.pendingSubmissionDraft;
    this.pendingSubmissionDraft = undefined;
    return draft?.expandedText === expandedText ? draft : undefined;
  }

  restoreSubmissionDraft(draft: SubmissionDraftSnapshot): boolean {
    const currentRaw = this.getText();
    const currentExpanded = super.getExpandedText();
    const base = draft.baseText ?? "";
    const conflict = currentRaw.length > 0 && currentRaw !== base &&
      currentRaw !== draft.text && currentRaw !== draft.expandedText;
    if (!conflict) {
      this.applyRestoredDraft(draft.text, draft.ranges.map(range => ({ ...range })), draft.observedIds, draft.cursor);
      return true;
    }
    const currentObserved = [...this.observedAttachments];
    let currentRanges: SubmissionDraftRange[] = [];
    try {
      currentRanges = this.expandedAttachmentRanges(currentRaw);
    } catch {
      currentRanges = [];
    }
    let currentCursor = this.cursorOffset();
    try {
      currentCursor = this.expandedDraftCursor(currentRaw, currentCursor);
    } catch {
      currentCursor = this.cursorOffset();
    }
    const separator = draft.text.length === 0 || currentExpanded.length === 0 ||
      draft.text.endsWith("\n") || currentExpanded.startsWith("\n") ? "" : "\n";
    const offset = draft.text.length + separator.length;
    const merged = draft.text + separator + currentExpanded;
    this.applyRestoredDraft(
      merged,
      [
        ...draft.ranges.map(range => ({ ...range })),
        ...currentRanges.map(range => ({ ...range, start: range.start + offset, end: range.end + offset })),
      ],
      [...draft.observedIds, ...currentObserved],
      offset + currentCursor,
    );
    return true;
  }

  private applyRestoredDraft(
    text: string,
    ranges: readonly SubmissionDraftRange[],
    observedIds: readonly string[],
    cursor: number,
  ): void {
    const currentRaw = this.getText();
    this.externalTextVersion++;
    this.markers.remember(currentRaw);
    this.markers.clear();
    this.nativePasteLengths.clear();
    super.setText(text);
    const restored = this.getText();
    this.markers.restore(ranges);
    this.observedAttachments.clear();
    for (const id of observedIds) this.observedAttachments.add(id);
    this.markers.remember(restored);
    this.moveAttachmentCursor(Math.max(0, Math.min(cursor, restored.length)));
    this.tui.requestRender();
  }

  private handleMenuTerminalInput(
    data: string,
    menu: PasteMenuPort,
  ): { consume: true } {
    clearTimeout(this.menuPasteTimer);
    for (const event of this.mediaPaste.feed(data)) {
      if (!menu.active()) {
        if (event.type === "media") {
          if (this.source.importMedia?.(event.paths)) this.syncAttachments();
          else this.handleObservedInput(event.raw);
        } else {
          this.handleObservedInput(event.type === "input" ? event.data : event.raw);
        }
        continue;
      }
      this.routeMenuEvent(event, menu);
    }
    if (!menu.active()) {
      for (const event of this.mediaPaste.flush()) {
        if (event.type === "media" && this.source.importMedia?.(event.paths)) this.syncAttachments();
        else this.handleObservedInput(event.type === "input" ? event.data : event.raw);
      }
      this.menuPasteCollecting = false;
      clearTimeout(this.menuPasteTimer);
      this.tui.requestRender();
      return { consume: true };
    }
    if (this.mediaPaste.pending) {
      this.menuPasteCollecting = true;
      this.menuPasteTimer = setTimeout(() => {
        this.menuPasteCollecting = false;
        for (const event of this.mediaPaste.flush()) {
          if (!menu.active()) {
            if (event.type === "media") {
              if (this.source.importMedia?.(event.paths)) this.syncAttachments();
              else this.handleObservedInput(event.raw);
            } else {
              this.handleObservedInput(event.type === "input" ? event.data : event.raw);
            }
            continue;
          }
          this.routeMenuEvent(event, menu);
        }
        this.tui.requestRender();
      }, 30);
      this.menuPasteTimer.unref();
    } else {
      this.menuPasteCollecting = false;
    }
    return { consume: true };
  }

  override insertTextAtCursor(text: string): void {
    const clipboard = this.clipboardImportUntil > Date.now();
    this.clipboardImportUntil = 0;
    if (clipboard && !this.insertingPrediction && this.source.importMedia && !this.getText().trimStart().startsWith("!")) {
      const rawPaths = text.trim().split(/\r?\n/);
      const paths = parseMediaPaths(text.trim()) ?? (
        rawPaths.length <= 8 && text.length <= 65536 && rawPaths.every(path =>
          isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path) && /\.(?:png|jpe?g|webp|mp4|mov|m4v|webm|mkv|avi|mpeg|mpg|wmv)$/i.test(path))
          ? rawPaths : undefined);
      if (paths && this.source.importMedia(paths)) {
        this.syncAttachments();
        return;
      }
    }
    if (this.editingAttachments || !this.source.attachmentDraft) {
      super.insertTextAtCursor(text);
      return;
    }
    this.moveOutsideMarker();
    const before = this.getText();
    const cursor = this.cursorOffset();
    this.markers.remember(before);
    super.insertTextAtCursor(text);
    this.observeAttachmentEdit(before, cursor);
  }

  private handleObservedInput(data: string): void {
    const pasteImage = this.onPasteImage;
    if (!pasteImage) { this.handleNativeInput(data); return; }
    this.onPasteImage = () => {
      this.clipboardImportUntil = Date.now() + 5000;
      pasteImage();
    };
    try { this.handleNativeInput(data); }
    finally { this.onPasteImage = pasteImage; }
  }

  private handleNativeInput(data: string): void {
    if (!this.source.attachmentDraft || this.editingAttachments) {
      this.handlePredictionInput(data);
      return;
    }
    this.syncAttachments();
    const externalVersion = this.externalTextVersion;
    const before = this.getText();
    if (this.nativePasteLengths.size) {
      const hash = createHash("sha256").update(before).digest("hex");
      this.pasteLengthHistory.set(hash, new Map(this.nativePasteLengths));
      if (this.pasteLengthHistory.size > 256) this.pasteLengthHistory.delete(this.pasteLengthHistory.keys().next().value!);
    }
    const expandedDraft = super.getExpandedText();
    const expandedBefore = expandedDraft.length;
    const oldRanges = this.markers.ranges.map(range => ({ ...range }));
    const cursor = this.cursorOffset();
    const keys = getKeybindings();
    let expandedRanges: AttachmentRange[] = [];
    let mappingSafe = true;
    try { expandedRanges = this.expandedAttachmentRanges(before); }
    catch (error) {
      if (!(error instanceof AttachmentMappingError)) throw error;
      mappingSafe = false;
      if (!this.attachmentPaste && (keys.matches(data, "tui.input.submit") ||
          this.nativeKeys.matches(data, "app.message.followUp") ||
          (this.isShowingAutocomplete() && keys.matches(data, "tui.select.confirm")))) {
        this.source.attachmentWarning?.(error.message);
        this.tui.requestRender();
        return;
      }
    }
    const paste = this.attachmentPaste || data.includes("\x1b[200~");
    if (!this.attachmentPaste && data.includes("\x1b[200~")) this.moveOutsideMarker();
    if (paste) {
      const endBoundary = this.attachmentPasteTail + data.slice(0, 5);
      this.attachmentPaste = !data.includes("\x1b[201~") && !endBoundary.includes("\x1b[201~");
      this.attachmentPasteTail = this.attachmentPaste ? (this.attachmentPasteTail + data.slice(-5)).slice(-5) : "";
    }
    const backspace = !paste && keys.matches(data, "tui.editor.deleteCharBackward");
    const forward = !paste && keys.matches(data, "tui.editor.deleteCharForward");
    const marker = this.markers.ranges.find(range => backspace
      ? cursor > range.start && cursor <= range.end
      : forward && cursor >= range.start && cursor < range.end);
    if (marker) {
      this.editingAttachments = true;
      let removed: boolean;
      try { removed = this.source.attachmentDraft.remove(marker.id); }
      finally { this.editingAttachments = false; }
      if (!removed) return;
      this.markers.forget(marker.id);
      this.deleteAttachmentRange(marker);
      this.tui.requestRender();
      return;
    }
    const submitKey = !paste && !this.disableSubmit &&
      (keys.matches(data, "tui.input.submit") || this.nativeKeys.matches(data, "app.message.followUp")) &&
      before[cursor - 1] !== "\\";
    const submit = submitKey && this.markers.ranges.length > 0;
    if (submit && this.attachmentText().trim().length === 0) {
      if (this.source.submitAttachments?.()) this.setText("");
      this.tui.requestRender();
      return;
    }
    if (!paste && !data.startsWith("\x1b") && !/[\x00-\x1f\x7f]/.test(data)) this.moveOutsideMarker();
    const actualCursor = this.cursorOffset();
    const clean = mappingSafe ? this.attachmentText().trim() : undefined;
    const onSubmit = this.onSubmit;
    const protectedTokens = before.includes(PASTE_TOKEN_SENTINEL) || expandedDraft.includes(PASTE_TOKEN_SENTINEL);
    let submitted = false;
    if (submitKey && (submit || protectedTokens)) {
      this.onSubmit = value => {
        submitted = true;
        if (!submit) {
          onSubmit?.(restoreNativePasteTokens(value));
          return;
        }
        if (!mappingSafe) throw new AttachmentMappingError(attachmentMappingWarning);
        let text = value === expandedDraft.trim() ? clean! : restoreNativePasteTokens(value);
        if (oldRanges.length && value !== clean && value !== expandedDraft.trim()) {
          const probe = new AttachmentMarkers();
          probe.restore(expandedRanges);
          probe.observe(expandedDraft, value, actualCursor, actualCursor);
          text = restoreNativePasteTokens(probe.strip(value, this.attachmentReferences())).trim();
        }
        this.pendingSubmissionDraft = {
          text: expandedDraft,
          expandedText: text,
          ranges: expandedRanges.map(range => ({ ...range })),
          observedIds: [...this.observedAttachments],
          cursor: this.expandedDraftCursor(before, actualCursor),
          baseText: this.getText(),
        };
        this.markers.clear();
        this.cleanupUndoDigests.length = 0;
        onSubmit?.(text);
      };
    }
    this.markers.remember(before);
    try {
      this.handlePredictionInput(data);
      if (submitted || this.externalTextVersion !== externalVersion) return;
      if (!paste && keys.matches(data, "tui.editor.undo")) {
        for (let i = 0; i < 256 && this.cleanupUndoDigests.length; i++) {
          const hash = createHash("sha256").update(this.getText()).digest("hex");
          if (hash !== this.cleanupUndoDigests.at(-1)) break;
          this.cleanupUndoDigests.pop();
          const previous = this.getText();
          Editor.prototype.handleInput.call(this, data);
          if (previous === this.getText()) break;
        }
      }
      const after = this.getText();
      let reconciledPasteDeletion = false;
      if (!paste && keys.matches(data, "tui.editor.undo")) {
        const hash = createHash("sha256").update(after).digest("hex");
        const lengths = this.pasteLengthHistory.get(hash);
        if (lengths) {
          this.nativePasteLengths.clear();
          for (const [token, length] of lengths) this.nativePasteLengths.set(token, length);
        }
      } else if (backspace && after !== before) {
        const removed = [...before.matchAll(/\[paste #(\d+)(?: (?:\+\d+ lines|\d+ chars))?\]/g)]
          .find(token => token.index + token[0].length === actualCursor);
        if (removed && !after.includes(removed[0])) {
          reconciledPasteDeletion = this.markers.observePasteDeletion(before, after, removed.index,
            removed.index + removed[0].length, Number(removed[1]));
          const old = [...this.nativePasteLengths];
          this.nativePasteLengths.clear();
          for (const [token, length] of old) {
            const id = Number(/\[paste #(\d+)/.exec(token)?.[1]);
            if (id === Number(removed[1])) continue;
            this.nativePasteLengths.set(id > Number(removed[1]) ? token.replace(/#\d+/, `#${id - 1}`) : token, length);
          }
        }
      }
      if (paste && after !== before) {
        const added = [...after.matchAll(/\[paste #\d+(?: (?:\+\d+ lines|\d+ chars))?\]/g)]
          .filter(match => !before.includes(match[0]));
        if (added.length === 1) {
          const marker = added[0]![0];
          this.nativePasteLengths.set(marker, super.getExpandedText().length - expandedBefore - (after.length - before.length) + marker.length);
        }
      }
      if (!reconciledPasteDeletion && mappingSafe && oldRanges.length && before !== after) {
        const frozen = new Set(this.source.attachmentDraft.list().filter(item => item.status === "reserved").map(item => item.id));
        if (frozen.size) {
          const probe = new AttachmentMarkers();
          probe.restore(oldRanges);
          const change = probe.observe(before, after, actualCursor, this.cursorOffset());
          if (change.removed.some(id => frozen.has(id))) {
            const expandedCursor = this.expandedDraftCursor(before, actualCursor);
            super.setText(expandedDraft);
            this.nativePasteLengths.clear();
            this.markers.restore(expandedRanges);
            this.moveAttachmentCursor(expandedCursor);
            return;
          }
        }
      }
      const undo = !paste && (keys.matches(data, "tui.editor.undo") ||
        keys.matches(data, "tui.editor.historyPrevious") || keys.matches(data, "tui.editor.historyNext"));
      if (undo && before !== this.getText()) this.restoreAttachmentProvenance();
      else if (!reconciledPasteDeletion) this.observeAttachmentEdit(before, actualCursor);
      else this.markers.remember(after);
      if (paste && !this.attachmentPaste) this.syncAttachments();
    } finally {
      if (onSubmit) this.onSubmit = onSubmit;
      else delete this.onSubmit;
    }
  }

  private handlePredictionInput(data: string): void {
    if (!this.source.prediction || this.insertingPrediction) {
      super.handleInput(data);
      return;
    }
    // 只跟踪公开 bracketed-paste 边界；正文及分块原样交给宿主，不读私有 buffer。
    const paste = this.predictionPaste || data.includes("\x1b[200~");
    if (paste) {
      const endBoundary = this.predictionPasteTail + data.slice(0, 5);
      this.predictionPaste = !data.includes("\x1b[201~") && !endBoundary.includes("\x1b[201~");
      this.predictionPasteTail = this.predictionPaste ? (this.predictionPasteTail + data.slice(-5)).slice(-5) : "";
    }
    const shortcut = this.onExtensionShortcut;
    const acceptKey = !paste && !isKeyRepeat(data) && !isKeyRelease(data) &&
      (matchesKey(data, "tab") || matchesKey(data, "right"));
    if (!acceptKey) {
      super.handleInput(data);
      return;
    }
    // 借用公开扩展快捷键入口，确保宿主先调用原 handler，且每个输入只调用一次。
    this.onExtensionShortcut = (input) => {
      if (shortcut?.(input)) return true;
      if (this.nativeKeys.matches(input, "app.clipboard.pasteImage") ||
        this.nativeKeys.matches(input, "app.interrupt") ||
        this.nativeKeys.matches(input, "app.exit") ||
        this.nativeKeys.matches(input, "tui.editor.historyPrevious") ||
        this.nativeKeys.matches(input, "tui.editor.historyNext")) return false;
      for (const action of this.actionHandlers.keys()) {
        if (this.nativeKeys.matches(input, action)) return false;
      }
      const painted = this.paintedPrediction;
      // The previous frame is not evidence of visibility after a resize or a draft edit.
      if (!painted || painted.columns !== this.tui.terminal.columns ||
          painted.padding !== this.getPaddingX() || painted.draft !== this.getText()) return false;
      const suffix = this.predictionSuffix();
      if (suffix === undefined || suffix !== painted.suffix) return false;
      this.paintedPrediction = undefined;
      this.insertingPrediction = true;
      try {
        this.insertTextAtCursor(suffix);
        this.tui.requestRender();
      } finally {
        this.insertingPrediction = false;
      }
      return true;
    };
    try {
      super.handleInput(data);
    } finally {
      if (shortcut) this.onExtensionShortcut = shortcut;
      else delete this.onExtensionShortcut;
    }
  }

  private paintPrediction(frame: FrameResult, rows: string[]): void {
    const suffix = this.predictionSuffix();
    if (suffix === undefined) return;
    const index = frame.rows.findIndex((row, i) => frame.mapping[i]?.kind === "input" && row.includes(emptyCursor));
    const row = frame.rows[index];
    if (row === undefined) return;
    const start = row.indexOf(emptyCursor) + emptyCursor.length;
    const tail = row.slice(start);
    if (!/^ *$/.test(tail)) return;
    const available = Math.max(0, tail.length - this.getPaddingX());
    let text = "";
    let cells = 0;
    for (const { segment } of graphemes.segment(suffix)) {
      const width = displayWidth(segment);
      if (cells + width > available) break;
      text += segment;
      cells += width;
    }
    if (!text || cells === 0) return;
    rows[index] = row.slice(0, start) + "\x1b[2m" + text + "\x1b[22m" + tail.slice(cells);
    this.paintedPrediction = {
      suffix, draft: this.getText(), columns: this.tui.terminal.columns, padding: this.getPaddingX(),
    };
  }

  private renderHeading(width: number): string {
    const status = this.workingStatus?.renderInBorder(width) ?? "";
    return alignHeading(status, (columns) => this.source.renderTitle?.(columns) ?? "", width);
  }

  protected override renderTopBorder(width: number, hiddenLineCount: number): string {
    if (this.capture) {
      this.capture.topHidden = hiddenLineCount;
      return this.capture.topToken;
    }
    return super.renderTopBorder(width, hiddenLineCount);
  }

  protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
    if (this.capture) {
      this.capture.bottomHidden = hiddenLineCount;
      return this.capture.bottomToken;
    }
    return super.renderBottomBorder(width, hiddenLineCount);
  }

  override render(width: number): string[] {
    this.lastFrame = undefined;
    this.paintedPrediction = undefined;
    const choice = choosePrefix(width, this.getPaddingX(), [this.source.prefix(), ">", ""]);
    if (!choice) {
      return super.render(width);
    }

    const capture: CaptureState = {
      topToken: nextToken("top"),
      bottomToken: nextToken("bottom"),
      topHidden: 0,
      bottomHidden: 0,
    };
    this.capture = capture;
    let lines: string[];
    try {
      lines = super.render(choice.nativeWidth);
    } finally {
      this.capture = undefined;
    }

    const topIndex = lines.findIndex((line) => line === capture.topToken);
    const bottomIndex = lines.findIndex((line) => line === capture.bottomToken);
    const topCount = lines.filter((line) => line === capture.topToken).length;
    const bottomCount = lines.filter((line) => line === capture.bottomToken).length;
    if (topIndex !== 0 || bottomIndex <= 1 || topCount !== 1 || bottomCount !== 1) {
      return super.render(width);
    }

    const inputs = lines.slice(1, bottomIndex);
    const completions = lines.slice(bottomIndex + 1);
    if (inputs.length === 0) return super.render(width);

    let heading: string;
    let status: string;
    let detail: string | undefined;
    try {
      heading = this.renderHeading(width);
      ({ status, detail } = this.source.renderBands(width));
    } catch {
      return super.render(width);
    }
    if (/[\r\n]/.test(heading) || /[\r\n]/.test(status) || (detail !== undefined && /[\r\n]/.test(detail))) {
      return super.render(width);
    }

    const frame = composeFrame({
      width,
      prefix: choice.prefix,
      prefixWidth: choice.width,
      heading,
      status,
      detail,
      capture: {
        inputs,
        completions,
        topHidden: capture.topHidden,
        bottomHidden: capture.bottomHidden,
        height: lines.length,
      },
      ascii: this.source.ascii(),
    });
    if (!frame) {
      return super.render(width);
    }

    const rows = [...frame.rows];
    if (this.source.prediction) {
      this.paintPrediction(frame, rows);
      this.lastFrame = { ...frame, rows };
    } else {
      this.lastFrame = frame;
    }
    return rows;
  }

  override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const frame = this.lastFrame;
    if (!frame) return super.handleMouse(event);

    // Pi 全屏容器可能转发裁剪前的高度；触底时按实际可见行重建光标偏移。
    const height = this.tui.mode === "fullscreen"
      ? Math.min(event.height, this.tui.terminal.rows - event.screenY + event.y)
      : event.height;
    const cursorRow = height > 0 && height < frame.rows.length
      ? frame.rows.findIndex((row) => row.includes(CURSOR_MARKER))
      : -1;
    const offset = height > 0 ? Math.max(0, cursorRow - height + 1) : 0;
    const mapping = frame.mapping[event.y + offset];
    if (!mapping) return undefined;

    if (mapping.kind !== "input" && mapping.kind !== "completion") {
      return event.type === "click" ? { handled: true, focus: true } : undefined;
    }
    if (mapping.kind === "input" && event.x < frame.prefixWidth) {
      return event.type === "click" ? { handled: true, focus: true } : undefined;
    }
    return super.handleMouse({
      ...event,
      x: Math.max(0, event.x - (mapping.xOffset ?? 0)),
      y: mapping.nativeY ?? 0,
      width: frame.nativeWidth,
      height: frame.nativeHeight,
    });
  }
}
