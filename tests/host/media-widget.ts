// H0 专用：活动图形经 Widget.render；正常退出只经公开 terminal.write 定向删除本探针 ID。
import { appendFileSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createImageBudget, type ImageView } from "@jackice/pi-ui/image";
import { truncateToWidth } from "@earendil-works/pi-tui";

export default function (pi: ExtensionAPI) {
  const provider = fauxProvider({ provider: "media-widget", models: [{ id: "local", input: ["text", "image"] }] });
  pi.registerProvider(provider.provider);
  const logPath = process.env.MEDIA_WIDGET_LOG!;
  const log = (event: string, data: object = {}) => appendFileSync(logPath, JSON.stringify({ event, ...data }) + "\n");
  const fixture = JSON.parse(readFileSync(process.env.MEDIA_WIDGET_FIXTURES!, "utf8")) as string[];
  const budget = createImageBudget({ startId: Number(process.env.MEDIA_WIDGET_START_ID ?? 66051) });
  let views: ImageView[] = [];
  const keys = new Map<ImageView, string>();
  let pending: string[] = [];
  let phase = "startup";
  let tick = 0;
  let requestRender = () => {};
  let renderNow = () => {};
  let capturedTerminal: { write(data: string): void } | undefined;
  let flushing = false;
  let flushed = false;
  const frame = new Map<number, string[]>();
  // fullscreen 会先测量 dock 再逐项布局；同一同步帧必须复用首传/删除，不能再次消费 ImageView。
  function flush() {
    frame.clear();
    flushing = true;
    flushed = false;
    try { renderNow(); }
    finally { flushing = false; frame.clear(); }
    // stopped 的 renderNow 是 no-op，不能谎称清理已提交。
    if (flushed) pending = [];
  }
  let enabled = false;
  let cellSize = { widthPx: 9, heightPx: 18 };
  let component: { render(width: number): string[]; invalidate(): void; dispose(): void };

  function retire(count: number) {
    const removed = views.splice(0, count);
    for (const view of removed) {
      const commands = view.delete();
      pending.push(...commands);
      log("delete_requested", { phase, id: view.imageId, commands: commands.length });
      budget.release(keys.get(view)!);
      keys.delete(view);
    }
  }

  pi.on("session_start", (event, ctx) => {
    const terminal = pi.getSettings().terminal;
    let facts: Record<string, unknown>;
    if (process.env.MEDIA_WIDGET_ENV === "real") {
      // 只读取当前探针的独立 tmux server；不更改用户 server / pane / 配置。
      const run = (...args: string[]) => execFileSync("tmux", args, { encoding: "utf8" }).trim();
      const clients = run("list-clients", "-F", "#{client_termname}\t#{client_cell_width}\t#{client_cell_height}").split("\n");
      const pane = run("display-message", "-p", "-t", process.env.TMUX_PANE!, "#{window_active}\t#{session_attached}").split("\t");
      const client = clients[0]?.split("\t");
      facts = { controlled: true, tmux: !!process.env.TMUX, nested: false, visible: pane[0] === "1", clients: clients.length,
        passthrough: run("show-option", "-gv", "allow-passthrough"), outer: client?.[0], widthPx: Number(client?.[1]), heightPx: Number(client?.[2]) };
    } else facts = JSON.parse(process.env.MEDIA_WIDGET_FACTS!);
    enabled = terminal?.showImages !== false && (terminal?.images ?? "auto") === "auto" && facts.controlled === true
      && facts.tmux === true && facts.nested === false && facts.visible === true && facts.clients === 1
      && ["on", "all"].includes(String(facts.passthrough)) && facts.outer === "xterm-ghostty";
    if (Number(facts.widthPx) > 0 && Number(facts.heightPx) > 0) cellSize = { widthPx: Number(facts.widthPx), heightPx: Number(facts.heightPx) };
    log("ready", { reason: event.reason, terminal, facts, enabled, syntheticTerminal: process.env.MEDIA_WIDGET_ENV !== "real" });
    component = {
      render(width) {
        const cached = flushing ? frame.get(width) : undefined;
        if (cached) return cached;
        const deletes = pending;
        const lines = [truncateToWidth(`MEDIA_WIDGET ${phase} tick=${tick} ${enabled ? "图形探针" : "安全文本降级"}`, width)];
        for (let index = 0; index < views.length; index++) {
          lines.push(truncateToWidth(`#${index + 1} ${index === 0 ? "红色" : "蓝色"}测试图片`, width));
          if (enabled) {
            const view = views[index]!;
            const submittedBefore = view.submitted;
            const rendered = view.render(width);
            log("image_render", { phase, tick, id: view.imageId, submittedBefore, submittedAfter: view.submitted,
              returnsUpload: rendered.some(line => line.includes("_Ga=t,")), returnsPlacement: rendered.some(line => line.includes("_Ga=p,")) });
            lines.push(...rendered);
          }
        }
        // 删除前缀仍留在可达组件帧内；render 发生不等价于终端已收到。
        if (deletes.length) lines[0] = deletes.join("") + lines[0];
        log("render", { phase, tick, width, ids: views.map(view => view.imageId), deletes: deletes.length, flushing });
        if (flushing) { frame.set(width, lines); flushed = true; }
        return lines;
      },
      invalidate() {},
      dispose() {
        retire(views.length);
        // 官方 setWidget/clearExtensionWidgets 在移除旧树之前同步 dispose，此时旧帧仍可达。
        flush();
        log("dispose", { phase, undelivered: pending.length });
      },
    };
    ctx.ui.setWidget("pi-prompt:attachments", tui => {
      capturedTerminal = tui.terminal;
      requestRender = () => tui.requestRender();
      renderNow = () => tui.renderNow();
      return component;
    }, { placement: "aboveEditor" });
  });
  pi.registerCommand("media-widget", { handler: async (args, ctx) => {
    phase = args;
    if (args === "read") {
      provider.setResponses([
        fauxAssistantMessage(fauxToolCall("read", { path: process.env.MEDIA_WIDGET_READ! }, { id: "media-read" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("MEDIA_READ_DONE"),
      ]);
      pi.sendUserMessage("读取独立绿色测试图片");
      log("command", { phase });
      return;
    }
    if (args === "single" || args === "double") {
      const next: ImageView[] = [];
      const count = args === "single" ? 1 : 2;
      // 准备期间旧树保持不变，避免 await 间隙被宿主计划帧抢先消费新图首传。
      for (let index = 0; index < count; index++) {
        const key = `${tick}:${args}:${index}`;
        await budget.prepare(key, { mimeType: "image/png", data: fixture[index]! });
        const view = budget.view(key, { maxWidthCells: 24, maxHeightCells: 6, cellSize });
        keys.set(view, key);
        next.push(view);
      }
      retire(views.length);
      views = next;
    } else if (args === "remove") retire(1);
    else if (args === "clear") retire(views.length);
    else if (args === "unmount" || args === "replace") {
      retire(views.length);
      flush();
      if (args === "unmount") ctx.ui.setWidget("pi-prompt:attachments", undefined);
      else ctx.ui.setWidget("pi-prompt:attachments", ["MEDIA_WIDGET 替换后的纯文本组件"], { placement: "aboveEditor" });
    }
    else if (args === "request") {
      tick++;
      log("command", { phase, tick });
      requestRender();
      return;
    }
    else if (args === "quit") { log("command", { phase }); ctx.shutdown(); return; }
    tick++;
    log("command", { phase, tick });
    flush();
  } });
  pi.on("agent_settled", () => log("agent_settled"));
  pi.on("session_before_switch", () => {
    phase = "before_switch";
    retire(views.length);
    flush();
    log("before_switch_flushed");
  });
  pi.on("session_shutdown", event => {
    phase = `shutdown:${event.reason}`;
    retire(views.length);
    log("shutdown", { reason: event.reason, queuedDeletes: pending.length });
    if (event.reason === "quit" && pending.length && capturedTerminal) {
      // pending 仅由本预算的 view.delete 产生；不编码全局删除，不上传，不清理别的插件。
      // 正常退出的 TUI 已 stop，renderNow 不再写入；仅此获批例外使用公开通道。
      try {
        capturedTerminal.write(pending.join(""));
        log("exit_terminal_write", { reason: event.reason, commands: pending.length });
        pending = [];
      } catch (error) {
        log("exit_terminal_write_error", { reason: event.reason, error: String(error), undelivered: pending.length });
      }
    } else {
      flush();
      requestRender();
    }
    budget.dispose();
  });
}
