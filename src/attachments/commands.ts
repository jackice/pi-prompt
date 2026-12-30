import { statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, type TUI } from "@earendil-works/pi-tui";
import { AttachmentStore, type DraftAttachment } from "./store.ts";
import type { Component } from "@earendil-works/pi-tui";

export interface AttachmentGraphicsCommands {
  factory(tui: TUI, theme?: Pick<Theme, "fg">): Component;
  refresh(): Promise<void>;
  flush(): void;
  retire(): void;
  close(quit: boolean): void | Promise<void>;
  status?(): string;
}

export const ATTACHMENT_WIDGET_KEY = "pi-prompt:attachments";
const KEY = ATTACHMENT_WIDGET_KEY;
const USAGE = '用法: /prompt-attach add "<path>" | list | remove <#n|id> | clear | retry <#n|id> | status | send | discard-unconfirmed';

export interface AttachmentSubmissionCommands {
  send(ctx: ExtensionContext): void;
  discard(ctx: ExtensionContext): Promise<void>;
  reconcile(ctx: ExtensionContext): Promise<void>;
  status(): string;
}

function argument(value: string): string | undefined {
  const text = value.trim();
  if (!text || /[\u0000-\u001f\u007f-\u009f]/u.test(text)) return undefined;
  const quote = text[0];
  if (quote === '"' || quote === "'") {
    if (text.length < 3 || text.at(-1) !== quote) return undefined;
    return text.slice(1, -1);
  }
  return text;
}

export function describeAttachment(item: DraftAttachment): string {
  if (item.kind === "text-file") {
    const meta = [
      item.lines === undefined ? "" : `${item.lines} lines`,
      item.bytes === undefined ? "" : `${item.bytes} B`,
    ].filter(Boolean).join(" · ");
    const state = item.status === "preparing" ? "Preparing…" : item.status === "failed" ? `Failed · ${item.error?.message ?? "写入失败"}` : meta;
    return `#${item.ordinal} ${item.title ?? item.name} · ${state}`;
  }
  const dimensions = item.width && item.height ? ` ${item.width}×${item.height}` : "";
  const error = item.error ? ` · ${item.error.message}` : "";
  const video = item.kind === "video-contact-sheet" ? ` · video-contact-sheet${item.video ? ` · ${item.video.frameCount}帧均匀采样/${item.video.durationSeconds.toFixed(1)}s` : ""}` : "";
  return `#${item.ordinal} ${item.name} · ${item.status}${dimensions}${video}${error}`;
}

export class AttachmentCommands {
  private disposed = false;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly store: AttachmentStore,
    private readonly ctx: ExtensionContext,
    requestRender: () => void,
    captureTui?: (tui: TUI) => void,
    private readonly submission?: AttachmentSubmissionCommands,
    private readonly graphics?: AttachmentGraphicsCommands,
  ) {
    this.unsubscribe = store.subscribe(() => {
      if (this.graphics) void this.graphics.refresh();
      requestRender();
    });
    ctx.ui.setWidget(KEY, (tui, theme) => {
      if (this.graphics) return this.graphics.factory(tui, theme);
      captureTui?.(tui);
      return {
        render: width => {
          if (this.disposed || width < 1) return [];
          const items = this.store.list();
          if (!items.length) return [];
          return items.map(item => `▧ #${item.ordinal} ${item.width && item.height ? `${item.width}×${item.height}` : item.name}${item.status === "ready" ? "" : ` · ${item.status === "preparing" ? "准备中" : item.status === "reserved" ? "待确认" : item.error?.message ?? "准备失败"}`}`)
            .map(line => stripTerminalSequences(truncateToWidth(line, width)));
        },
        invalidate() {},
      };
    }, { placement: "aboveEditor" });
  }

  async command(args: string): Promise<void> {
    if (this.disposed) return;
    const match = /^\s*(\S+)?(?:\s+([\s\S]*))?$/.exec(args);
    const sub = match?.[1] ?? "list";
    const value = match?.[2] ?? "";
    if (["list", "status", "clear", "send", "discard-unconfirmed"].includes(sub) && value.trim()) { this.notify(USAGE, "warning"); return; }
    try {
      await this.graphics?.refresh();
      await this.submission?.reconcile(this.ctx);
      if (this.disposed) return;
      if (sub === "add") {
        const path = argument(value);
        if (!path) { this.notify(USAGE, "warning"); return; }
        const expanded = path === "~" ? homedir() : path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(this.ctx.cwd, path);
        const id = this.store.add(expanded);
        const item = this.store.list().find(entry => entry.id === id)!;
        this.notify(`附件 #${item.ordinal} 已加入准备队列；尚未发送。`);
      } else if (sub === "list") {
        this.notify([this.submission?.status() ?? "无待确认提交", this.store.list().map(describeAttachment).join("\n") || "当前没有附件。"].join("\n"));
      } else if (sub === "status") {
        const items = this.store.list();
        this.notify(`附件 · ${this.graphics?.status?.() ?? "纯文本模式"} · ${items.length} 个 · ${this.submission?.status() ?? "无待确认提交"}\n文本 Enter 附加 ready 图片；纯图片请 send。视频仅为均匀采样拼图，可能遗漏瞬间，不含音轨或完整视频。`);
      } else if (sub === "clear") {
        this.store.clear();
        this.notify("附件已清空。");
      } else if (sub === "remove" || sub === "retry") {
        const token = value.trim();
        const item = this.store.list().find(entry => token === entry.id || token === `#${entry.ordinal}`);
        if (!item) { this.notify("找不到该附件；请先 list 查看编号。", "warning"); return; }
        const ok = sub === "remove" ? this.store.remove(item.id) : this.store.retry(item.id);
        this.notify(ok ? `附件 #${item.ordinal} ${sub === "remove" ? "已移除" : "重新准备"}。` : "仅 failed 准备项可 retry；不会重发消息。", ok ? "info" : "warning");
      } else if (sub === "send" || sub === "discard-unconfirmed") {
        if (!this.submission) this.notify("附件提交桥未启用。", "warning");
        else if (sub === "send") this.submission.send(this.ctx);
        else await this.submission.discard(this.ctx);
      } else this.notify(USAGE, "warning");
    } catch {
      this.notify("附件操作被拒绝：数量已达上限、批次被预留或会话已关闭。", "warning");
    }
  }

  importPaths(paths: readonly string[]): boolean {
    if (this.disposed || paths.length === 0) return false;
    const added: string[] = [];
    try {
      const sources = paths.map(path => path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(this.ctx.cwd, path));
      if (!sources.every(path => statSync(path).isFile())) return false;
      for (const path of sources) added.push(this.store.add(path));
    } catch {
      for (const id of added) this.store.remove(id);
      this.notify("媒体未导入：数量超限或当前批次正在等待确认；已保留原输入。", "warning");
      return false;
    }
    return true;
  }

  draftEntries(): readonly DraftAttachment[] { return this.disposed ? [] : this.store.list(); }

  removeInline(id: string): boolean {
    if (this.disposed || this.store.list().some(item => item.status === "reserved")) return false;
    return this.store.remove(id);
  }

  clear(): void { if (!this.disposed) this.store.reset(); }

  flush(): void { if (!this.disposed) this.graphics?.flush(); }

  retire(): void {
    if (this.disposed) return;
    this.graphics?.retire();
    this.graphics?.flush();
  }

  async dispose(quit = false): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe();
    const closing = this.graphics?.close(quit);
    this.store.dispose();
    if (closing) await closing;
    this.ctx.ui.setWidget(KEY, undefined);
  }

  private notify(text: string, level: "info" | "warning" = "info"): void { this.ctx.ui.notify(text, level); }
}
