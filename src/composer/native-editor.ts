import { isAbsolute } from "node:path";
import { CustomEditor, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, isKeyRelease, isKeyRepeat, matchesKey, renderFakeCursor, type EditorTheme, type TuiMouseEvent, type TuiMouseEventResult, type TUI } from "@earendil-works/pi-tui";
import { displayWidth } from "@jackice/pi-ui";

import { matchPredictionDraft } from "../prediction/draft.ts";
import { MediaPasteParser, parseMediaPaths } from "../attachments/paste.ts";

import { alignHeading, choosePrefix, composeFrame, type FrameResult } from "./frame.ts";

export interface BandEditorSource {
  renderTitle(columns: number): string;
  renderBands(width: number): { status: string; detail?: string | undefined };
  prefix(): string;
  ascii(): boolean;
  prediction?: { candidate(): string | null; isCurrent(): boolean };
  importMedia?: (paths: readonly string[]) => boolean;
  attachmentInput?: (data: string, empty: boolean) => boolean;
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
  private readonly mediaPaste = new MediaPasteParser();
  private mediaPasteTimer: NodeJS.Timeout | undefined;
  private clipboardImportUntil = 0;

  constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, source: BandEditorSource) {
    super(tui, theme, keybindings, { embedWorkingStatus: true });
    this.source = source;
    this.nativeKeys = keybindings;
  }

  getFrame(): FrameResult | undefined {
    return this.lastFrame;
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

  override handleInput(data: string): void {
    this.clipboardImportUntil = 0;
    const attachmentHandled = this.source.attachmentInput?.(data, this.getText().length === 0) ?? false;
    if (attachmentHandled && !this.mediaPaste.pending && !data.includes("\x1b[200~")) {
      this.tui.requestRender();
      return;
    }
    if (!this.source.importMedia || this.getText().trimStart().startsWith("!")) {
      this.handleNativeInput(data);
      return;
    }
    if (!this.mediaPaste.pending && !data.includes("\x1b[200~")) {
      this.handleObservedInput(data);
      return;
    }
    clearTimeout(this.mediaPasteTimer);
    for (const event of this.mediaPaste.feed(data)) {
      if (event.type === "media" && this.source.importMedia(event.paths)) continue;
      this.handleObservedInput(event.type === "input" ? event.data : event.raw);
    }
    if (this.mediaPaste.pending) {
      this.mediaPasteTimer = setTimeout(() => {
        for (const event of this.mediaPaste.flush()) {
          this.handleNativeInput(event.type === "input" ? event.data : event.raw);
        }
        this.tui.requestRender();
      }, 1500);
      this.mediaPasteTimer.unref();
    }
  }

  cancelMediaInput(): void {
    clearTimeout(this.mediaPasteTimer);
    this.mediaPaste.flush();
    this.clipboardImportUntil = 0;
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
      if (paths && this.source.importMedia(paths)) return;
    }
    super.insertTextAtCursor(text);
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
