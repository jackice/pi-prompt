import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import type { AttachmentStore, DraftAttachment } from "./store.ts";
import { AttachmentPreview } from "./preview.ts";
import { probeAttachmentTerminal, type AttachmentTerminalSettings, type AttachmentTerminalState } from "./terminal.ts";

export interface AttachmentGraphicsConfiguration {
  enabled: boolean;
  maxWidthCells: number;
  maxHeightCells: number;
  columns: number;
  maxWidgetRows: number;
}

export interface AttachmentGraphicsLabels {
  status?: () => string;
  describe?: (item: DraftAttachment) => string;
}

/** 仅依赖公开结构；旧 Pi 没有同步 renderNow 时不制备或上传图形。 */
interface GraphicsTerminal {
  terminal: { write(data: string): void };
  renderNow?: () => void;
}

export class AttachmentGraphics {
  private readonly preview: AttachmentPreview;
  private tui: GraphicsTerminal | undefined;
  private facts: AttachmentTerminalState = { enabled: false, reason: "not-probed", attachment: undefined };
  private revision = 0;
  private closed = false;
  private closing = false;
  private flushing = false;
  private invalidationQueued = false;
  private width = 0;
  private refreshedWidth = 0;
  private checkingTerminal = false;
  private closeTask: Promise<void> | undefined;
  private readonly unsubscribeInput: (() => void) | undefined;
  private inputQueued = false;
  private inputRunning = false;
  private inputDirty = false;
  private inputPaused = false;
  private pauseFlushQueued = false;

  constructor(
    private readonly store: AttachmentStore,
    ctx: ExtensionContext,
    private readonly settingsGetter: () => AttachmentTerminalSettings,
    private readonly configuration: AttachmentGraphicsConfiguration,
    private readonly requestRender: () => void,
    private readonly captureTui?: (tui: TUI) => void,
    private readonly labels: AttachmentGraphicsLabels = {},
  ) {
    this.preview = new AttachmentPreview({ onChange: () => {
      if (!this.closed && !this.closing && !this.checkingTerminal) this.requestRender();
    } });
    this.preview.configure({ enabled: configuration.enabled });
    if (typeof ctx.ui?.onTerminalInput === "function") {
      this.unsubscribeInput = ctx.ui.onTerminalInput(data => {
        if (this.closed || this.closing || isKeyRelease(data)) return undefined;
        // 公开匹配器兼容传统、Kitty和modifyOtherKeys；release不能误作恢复输入。
        // 仅观察官方退出候选，不消费或修改原生按键，也不代替宿主提交/quit。
        if (matchesKey(data, "ctrl+d") || matchesKey(data, "ctrl+c")
          || (matchesKey(data, "enter") && ctx.ui.getEditorText().trim() === "/quit")) {
          this.inputPaused = true;
          this.checkingTerminal = true;
          ++this.revision;
          this.inputDirty = false;
          if (!this.pauseFlushQueued) {
            this.pauseFlushQueued = true;
            queueMicrotask(() => {
              this.pauseFlushQueued = false;
              if (!this.closed && !this.closing && this.inputPaused) this.flush();
            });
          }
          return undefined;
        }
        // Ctrl+D可能因草稿非空而不退出；下一次普通输入才异步重新确认，不对每键probe。
        if (!this.inputPaused) return undefined;
        this.checkingTerminal = true;
        ++this.revision;
        this.inputDirty = true;
        if (!this.inputQueued && !this.inputRunning) {
          this.inputQueued = true;
          queueMicrotask(() => {
            this.inputQueued = false;
            if (!this.closed && !this.closing) void this.refreshAfterInput();
          });
        }
        return undefined;
      });
    }
  }

  factory(tui: TUI): Component & { dispose(): void } {
    // 对公开方法做结构探测，不访问旧宿主的私有渲染器。
    this.tui = { terminal: tui.terminal,
      ...("renderNow" in tui && typeof tui.renderNow === "function" ? { renderNow: () => tui.renderNow() } : {}) };
    this.captureTui?.(tui);
    return { render: width => this.render(width), dispose: () => {
      if (this.closed || this.closing) return;
      this.retire();
      this.flush();
    }, invalidate: () => {
      if (this.closed || this.closing || this.invalidationQueued) return;
      this.invalidationQueued = true;
      queueMicrotask(() => {
        this.invalidationQueued = false;
        // invalidate可能先于新宽测量；等同步布局结束再比较，普通重绘不重复probe。
        if (!this.closed && !this.closing && this.width !== this.refreshedWidth) void this.refresh();
      });
    } };
  }

  async refresh(): Promise<void> {
    if (this.closed || this.closing) return;
    const revision = ++this.revision;
    this.checkingTerminal = true;
    const facts = this.configuration.enabled && this.tui?.renderNow !== undefined && this.unsubscribeInput !== undefined
      ? await probeAttachmentTerminal(this.settingsGetter())
      : { enabled: false, reason: !this.configuration.enabled ? "preview-disabled"
        : this.unsubscribeInput === undefined ? "terminal-input-observer-unavailable" : "synchronous-render-unavailable", attachment: undefined };
    if (this.closed || this.closing || revision !== this.revision) return;
    // 探测到身份变化之后旧客户端已不可确认，不能用旧facts补发清理。
    this.facts = facts;
    try { await this.preview.reconcile(facts.enabled ? this.store.previewSources() : [], facts); }
    finally {
      if (revision === this.revision) {
        this.checkingTerminal = false;
        this.inputPaused = false;
      }
    }
    if (!this.closed && !this.closing && revision === this.revision) {
      this.refreshedWidth = this.width;
      this.requestRender();
    }
  }

  private async refreshAfterInput(): Promise<void> {
    this.inputRunning = true;
    try {
      // 一次burst仅一个probe；在途新增输入只要求一次后续probe，不重放输入或轮询。
      while (this.inputDirty && !this.closed && !this.closing) {
        this.inputDirty = false;
        await this.refresh();
      }
    } finally { this.inputRunning = false; }
  }

  status(): string {
    return this.facts.enabled ? "附件预览：图形已启用" : `附件预览：文本降级（${this.facts.reason}）`;
  }

  flush(): void {
    if (this.closed || this.flushing || this.tui?.renderNow === undefined) return;
    this.flushing = true;
    this.preview.beginFrame();
    try { this.tui.renderNow(); }
    finally { this.preview.endFrame(); this.flushing = false; this.refreshedWidth = this.width; }
  }

  render(width: number): string[] {
    if (this.closed || !Number.isFinite(width) || width < 1) return [];
    const columnsAvailable = Math.floor(width);
    this.width = columnsAvailable;
    const items = this.store.list();
    const limit = Math.min(10, Math.max(1, Math.floor(this.configuration.maxWidgetRows)));
    const text = (value: string, cells = columnsAvailable) => truncateToWidth(stripTerminalSequences(value), cells);
    const lines: string[] = [];
    if (items.length > 0) {
      lines.push(text("附件 · 编号仅对应导入附件"));
      if (limit > 1) lines.push(text(this.labels.status?.() ?? "无待确认提交"));
      const describe = (item: DraftAttachment) => text(this.labels.describe?.(item) ?? `#${item.ordinal} ${item.name} · ${item.status}`);
      const appendText = () => {
        const available = limit - lines.length;
        const count = Math.max(0, Math.min(items.length, available - (items.length > available ? 1 : 0)));
        lines.push(...items.slice(0, count).map(describe));
        if (count < items.length) {
          if (lines.length >= limit) lines[limit - 1] = text(`+${items.length - count} 个附件`);
          else lines.push(text(`+${items.length - count} 个附件`));
        }
      };
      if (this.closing || this.checkingTerminal || !this.facts.enabled || !this.configuration.enabled || columnsAvailable < 30 || limit - lines.length < 2) {
        appendText();
      } else {
        const requested = this.configuration.columns >= 4 ? 4 : this.configuration.columns >= 2 ? 2 : 1;
        const columns = Math.min(requested, columnsAvailable >= 96 ? 4 : columnsAvailable >= 48 ? 2 : 1);
        const slotWidth = Math.floor((columnsAvailable - (columns - 1)) / columns);
        const groups = Math.ceil(items.length / columns);
        const rowsPerGroup = Math.floor((limit - lines.length) / groups);
        const pictureRows = Math.min(this.configuration.maxHeightCells, Math.max(0, rowsPerGroup - 1));
        if (pictureRows < 1) {
          appendText();
        } else {
          for (let offset = 0; offset < items.length && lines.length < limit; offset += columns) {
            const group = items.slice(offset, offset + columns);
            lines.push(group.map(item => {
              const label = text(this.labels.describe?.(item) ?? `#${item.ordinal} ${item.name} · ${item.status}`, slotWidth);
              return label + " ".repeat(slotWidth - visibleWidth(label));
            }).join(" "));
            const imageWidth = Math.min(slotWidth, this.configuration.maxWidthCells);
            const pictures = group.map(item => this.flushing
              ? this.preview.render(item.id, imageWidth, pictureRows)
              : this.preview.renderStatic(item.id, imageWidth, pictureRows));
            const height = Math.min(pictureRows, Math.max(0, ...pictures.map(picture => picture.length)));
            for (let row = 0; row < height && lines.length < limit; row++) {
              lines.push(group.map((item, index) => {
                const line = pictures[index]?.[row];
                // 图形只按公开PNG几何占用cell，绝不对DCS或placeholder调用visibleWidth。
                const used = line === undefined ? 0 : this.preview.renderedColumns(item.id, imageWidth, pictureRows);
                return (line ?? "") + " ".repeat(Math.max(0, slotWidth - used));
              }).join(" "));
            }
          }
        }
      }
    }
    const pending = this.flushing && !this.checkingTerminal ? this.preview.renderDeletes() : [];
    if (pending.length > 0) {
      if (lines.length === 0) lines.push(pending.join(""));
      else lines[0] = pending.join("") + lines[0]!;
    }
    return lines.slice(0, limit);
  }

  retire(): void {
    if (this.closed || this.closing) return;
    ++this.revision;
    this.inputDirty = false;
    this.inputPaused = false;
    this.checkingTerminal = false;
    this.preview.retire();
  }

  close(quit: boolean): Promise<void> {
    if (this.closeTask !== undefined) return this.closeTask;
    this.closing = true;
    ++this.revision;
    this.inputDirty = false;
    this.unsubscribeInput?.();
    this.closeTask = this.finishClose(quit);
    return this.closeTask;
  }

  private async finishClose(quit: boolean): Promise<void> {
    try {
      // 先同步撤销view，等待probe期间宿主重绘也不能复用旧placeholder。
      this.preview.retire();
      if (!this.preview.hasPendingDeletes) return;
      const previous = this.facts;
      let current: AttachmentTerminalState | undefined;
      try { current = await probeAttachmentTerminal(this.settingsGetter(), { timeoutMs: 250 }); }
      catch { /* 无法重新确认客户端时，只放弃本次清理，不使用缓存facts。 */ }
      if (previous.enabled && previous.attachment !== undefined && current?.enabled
        && current.attachment === previous.attachment) {
        this.checkingTerminal = false;
        if (quit) {
          const deletes = this.preview.drainDeletes();
          if (deletes.length > 0) {
            try { this.tui?.terminal.write(deletes.join("")); }
            catch { /* 退出清理仅尽力发送；终端已关闭时不阻断宿主、不重发或泄露底层诊断。 */ }
          }
        } else this.flush();
      }
    } finally {
      this.preview.dispose();
      this.preview.drainDeletes();
      this.checkingTerminal = false;
      this.closed = true;
      this.closing = false;
    }
  }
}
