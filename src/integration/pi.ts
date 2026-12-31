import { hostname as osHostname } from "node:os";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import {
  getAgentDir,
  VERSION,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type InputEvent,
  type KeybindingsManager,
  type ReadonlyFooterDataProvider,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import type { EditorComponent, EditorTheme, TUI } from "@earendil-works/pi-tui";
import { fromPiTheme, layoutSegmentBar, type UiTheme } from "@jackice/pi-ui";

import {
  defaultConfig,
  loadConfig,
  usesClockSegment,
  usesGit,
  type PromptConfig,
  type LoadedConfig,
} from "../config.ts";
import { BandEditor } from "../composer/native-editor.ts";
import { buildBandSegments } from "../segments.ts";
import { deriveSessionTitle, sessionTitleText } from "../session-title.ts";
import { GitProvider, toGitFacts, type GitExec, type GitStatus } from "../status/git.ts";
import type { ContextFacts, PromptFacts, UsageFacts } from "../status/facts.ts";
import { RenderScheduler } from "../status/scheduler.ts";
import { PromptStore } from "../status/store.ts";
import { buildUsageLedger, formatCapacity, formatTokens } from "../status/usage.ts";
import { buildPredictionContext, type PredictionEntry } from "../prediction/context.ts";
import { PredictionController, type PredictionLedger } from "../prediction/controller.ts";
import { parsePrediction } from "../prediction/parser.ts";
import { createRegistryPredictionProvider, type PredictionProvider, type PredictionSource } from "../prediction/provider.ts";
import { createPredictionLedger } from "../prediction/usage.ts";
import { resolvePredictionAnchor } from "../prediction/anchor.ts";
import { AttachmentStore } from "../attachments/store.ts";
import { prepareLocalAttachment } from "../attachments/input.ts";
import { isVideoPath, prepareVideoContactSheet } from "../attachments/video.ts";
import { ATTACHMENT_WIDGET_KEY, AttachmentCommands, describeAttachment } from "../attachments/commands.ts";
import { AttachmentGraphics } from "../attachments/widget.ts";
import { AttachmentSubmission } from "../attachments/submission.ts";
import {
  collapseWrappedPasteMarkdown,
  formatPasteTitle,
  shouldShowPasteMenu,
  type TextPasteRequest,
} from "../attachments/text-paste.ts";
import { pastePreviewLines, savePasteFile } from "../attachments/paste-file.ts";
import {
  PasteMenuComponent,
  PasteMenuController,
  pasteMenuAvailableRows,
  pasteMenuBottomMargin,
  type PasteMenuHandle,
  type PasteMenuPort,
  type PasteMenuResult,
  type PasteMode,
} from "../composer/paste-menu.ts";

export interface PredictionIntegrationDependencies {
  provider: PredictionProvider;
  ledger: PredictionLedger;
  now?: () => number;
}

type PredictionOrigin = "direct" | "forwarded" | "unknown";

type EditorFactoryFn = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => EditorComponent;
type OwnedFactory = EditorFactoryFn & { __piPromptOwner?: string };

const OWNER_TAG = "jackice/pi-prompt";
const CONFIG_FILE = "pi-prompt.json";

interface Runtime {
  ctx: ExtensionContext;
  sessionId: string;
  autoTitleSuppressed: boolean;
  store: PromptStore;
  scheduler: RenderScheduler;
  config: PromptConfig;
  configRevision: number;
  factory?: EditorFactoryFn | undefined;
  footerData?: ReadonlyFooterDataProvider | undefined;
  tui?: TUI | undefined;
  theme?: Theme | undefined;
  uiTheme: UiTheme;
  themeVersion: number;
  hostname?: string | undefined;
  bandCache?: { key: string; status: string; detail?: string | undefined } | undefined;
  git?: GitProvider | undefined;
  pollTimer?: NodeJS.Timeout | undefined;
  startedAt?: number | undefined;
  conversation?: { startMono: number; frozenMs?: number } | undefined;
  conversationInterval?: NodeJS.Timeout | undefined;
  lastRateAt: number;
  attachments?: AttachmentCommands;
  attachmentStore?: AttachmentStore;
  attachmentSubmission?: AttachmentSubmission;
  pastePreview?: AttachmentGraphics | undefined;
  pastePreviewUnsubscribe?: (() => void) | undefined;
  pasteMenu?: PasteMenuController | undefined;
  terminalInputUnsubscribe?: (() => void) | undefined;
  editor?: BandEditor | undefined;
  predictionMessages?: WeakMap<object, PredictionOrigin>;
  predictionInput?: { text: string; origin: PredictionOrigin; approved: boolean } | undefined;
  predictionAmbiguous?: boolean;
  predictionCanRun?: boolean;
  predictionAnchor?: string | undefined;
  predictionRun?: { source: PredictionSource; leafId: string; model: NonNullable<ExtensionContext["model"]>; thinking: string | undefined } | undefined;
}

function markFactory(factory: EditorFactoryFn): void {
  (factory as OwnedFactory).__piPromptOwner = OWNER_TAG;
}

function isOwnedFactory(factory: EditorFactoryFn): boolean {
  return (factory as OwnedFactory).__piPromptOwner === OWNER_TAG;
}

export class PromptExtension {
  private readonly pi: ExtensionAPI;
  private readonly configPath: string;
  private config: PromptConfig = defaultConfig("native");
  private configErrors: string[] = [];
  private configSource: "file" | "default" = "default";
  private haveValidConfig = false;
  private readonly notified = new Set<string>();
  private runtime: Runtime | undefined;
  private prediction: PredictionController | undefined;
  private readonly predictionDependencies: PredictionIntegrationDependencies | undefined;
  private readonly predictionProvider: PredictionProvider;
  private readonly predictionInstance = randomUUID();
  private predictionSequence = 0;

  constructor(pi: ExtensionAPI, dependencies?: PredictionIntegrationDependencies) {
    this.pi = pi;
    this.predictionDependencies = dependencies;
    this.predictionProvider = dependencies?.provider ??
      createRegistryPredictionProvider({ getContext: () => this.runtime?.ctx, hostVersion: VERSION });
    this.configPath = join(getAgentDir(), CONFIG_FILE);
    this.applyConfig(loadConfig(this.configPath), false);
  }

  register(): void {
    this.pi.registerMarkdownTransformer(collapseWrappedPasteMarkdown, { messageTypes: ["user"] });
    this.pi.on("session_start", (_event, ctx) => this.start(ctx));
    this.pi.on("session_shutdown", event => this.stop(event.reason === "quit"));
    this.pi.on("input", (event, ctx) => {
      this.observePredictionInput(event, ctx);
      this.maybeNameSession(event, ctx);
      const runtime = this.runtime;
      if (runtime && sameSession(ctx, runtime.ctx)) return runtime.attachmentSubmission?.input(event, ctx);
    });
    this.pi.on("before_agent_start", (event, ctx) => this.preparePredictionInput(event, ctx));
    this.pi.on("message_start", (event, ctx) => {
      if (event.message.role === "assistant") {
        const runtime = this.runtime;
        if (runtime && sameSession(ctx, runtime.ctx)) runtime.attachmentSubmission?.onAssistantMessageStart(ctx);
      }
      this.observePredictionMessage(event.message, ctx);
    });
    this.pi.on("turn_end", (event, ctx) => {
      const runtime = this.runtime;
      if (!runtime?.predictionMessages || !sameSession(ctx, runtime.ctx)) return;
      runtime.predictionAnchor = "messageEntryId" in event && typeof event.messageEntryId === "string" &&
        "outcome" in event && event.outcome === "completed" ? event.messageEntryId : undefined;
    });
    const retire = (_event: unknown, ctx: ExtensionContext) => {
      this.retirePrediction(ctx);
      if (this.runtime && sameSession(ctx, this.runtime.ctx)) {
        this.runtime.attachments?.retire();
        this.runtime.pasteMenu?.cancel();
      }
    };
    this.pi.on("session_before_tree", retire);
    this.pi.on("session_before_switch", retire);
    this.pi.on("session_before_fork", retire);
    this.pi.on("session_info_changed", (event, ctx) => {
      const runtime = this.runtime;
      if (!runtime || !sameSession(ctx, runtime.ctx) || ctx.sessionManager.getSessionId() !== runtime.sessionId) return;
      const name = ctx.sessionManager.getSessionName();
      if (!event.name?.trim() && !name?.trim()) runtime.autoTitleSuppressed = true;
      runtime.store.update({
        session: { ...runtime.store.get().session, name },
      });
      runtime.scheduler.requestNow();
    });
    this.pi.on("model_select", (_event, ctx) => {
      this.retirePrediction(ctx);
      const runtime = this.runtime;
      if (!runtime || !sameSession(ctx, runtime.ctx)) return;
      this.startPrediction(runtime, ctx);
      this.refreshData(ctx, runtime);
      runtime.scheduler.requestNow();
    });
    this.pi.on("thinking_level_select", (_event, ctx) => {
      this.retirePrediction(ctx);
      const runtime = this.runtime;
      if (!runtime) return;
      this.refreshData(ctx, runtime);
      runtime.scheduler.requestNow();
    });
    this.pi.on("agent_start", (_event, ctx) => {
      const runtime = this.runtime;
      if (!runtime || !sameSession(ctx, runtime.ctx)) return;
      this.retirePrediction(ctx);
      if (runtime.config.conversationTimer.enabled) {
        // 重试、压缩恢复及队列续跑在同一最终结算前会再次触发 agent_start。
        if (!runtime.conversation || runtime.conversation.frozenMs !== undefined) {
          runtime.conversation = { startMono: performance.now() };
        }
        this.watchConversation(runtime);
      }
      runtime.startedAt = Date.now();
      runtime.lastRateAt = 0;
      runtime.store.update({ runtime: { phase: "running", durationMs: 0 } });
      runtime.scheduler.requestNow();
    });
    this.pi.on("message_update", (event) => {
      const runtime = this.runtime;
      if (!runtime || event.message.role !== "assistant") return;
      this.sampleRate(runtime, event.message);
    });
    this.pi.on("message_end", (event, ctx) => {
      const runtime = this.runtime;
      if (!runtime) return;
      if (sameSession(ctx, runtime.ctx)) runtime.attachmentSubmission?.observeMessage(event.message, ctx);
      this.refreshData(ctx, runtime);
      if (runtime.predictionMessages && sameSession(ctx, runtime.ctx) && event.message.role === "assistant") {
        runtime.predictionMessages.set(event.message, "direct");
      }
      runtime.scheduler.requestThrottled();
    });
    this.pi.on("agent_settled", async (event, ctx) => {
      const runtime = this.runtime;
      if (!runtime || !sameSession(ctx, runtime.ctx)) return;
      if (runtime.conversation && runtime.conversation.frozenMs === undefined) {
        runtime.conversation.frozenMs = performance.now() - runtime.conversation.startMono;
      }
      this.stopConversationWatch(runtime);
      const duration = runtime.startedAt === undefined ? undefined : Date.now() - runtime.startedAt;
      runtime.startedAt = undefined;
      runtime.store.update({ runtime: { phase: "idle", durationMs: duration } });
      this.refreshData(ctx, runtime);
      runtime.scheduler.requestNow();
      this.schedulePrediction(event.aborted, ctx);
      await runtime.attachmentSubmission?.reconcile(ctx);
    });
    this.pi.on("tool_execution_end", (_event, ctx) => {
      const runtime = this.runtime;
      if (!runtime) return;
      this.refreshData(ctx, runtime);
      if (runtime.config.git.refresh === "event") runtime.git?.refresh(false);
      runtime.scheduler.requestThrottled();
    });
    this.pi.on("session_before_compact", (_event, ctx) => {
      this.retirePrediction(ctx);
      const runtime = this.runtime;
      if (!runtime) return;
      runtime.store.update({ runtime: { ...runtime.store.get().runtime, phase: "compacting" } });
      runtime.scheduler.requestNow();
    });
    this.pi.on("session_compact", (_event, ctx) => {
      const runtime = this.runtime;
      if (!runtime) return;
      runtime.store.update({ runtime: { phase: "idle" } });
      this.refreshData(ctx, runtime);
      runtime.scheduler.requestNow();
    });
    this.pi.on("session_compact_failed", (_event, ctx) => {
      const runtime = this.runtime;
      if (!runtime) return;
      runtime.store.update({ runtime: { phase: "idle" } });
      this.refreshData(ctx, runtime);
      runtime.scheduler.requestNow();
    });
    this.pi.on("session_tree", (_event, ctx) => {
      const runtime = this.runtime;
      if (!runtime || !sameSession(ctx, runtime.ctx)) return;
      runtime.pasteMenu?.cancel();
      runtime.attachmentSubmission?.reset();
      runtime.attachments?.clear();
      runtime.conversation = undefined;
      this.stopConversationWatch(runtime);
      this.refreshData(ctx, runtime);
      runtime.git?.refresh(true);
      runtime.scheduler.requestNow();
    });
    this.pi.registerCommand("prompt-attach", {
      description: "管理与发送图片附件（add / list / remove / clear / retry / status / send / discard-unconfirmed）",
      handler: async (args, ctx) => {
        const runtime = this.runtime;
        if (!runtime || !sameSession(ctx, runtime.ctx) || ctx.sessionManager.getSessionId() !== runtime.sessionId) {
          ctx.ui.notify("pi-prompt: 当前没有对应的活动会话。", "warning");
          return;
        }
        if (!runtime.attachments) {
          if (runtime.attachmentSubmission && args.trim() === "discard-unconfirmed") {
            await runtime.attachmentSubmission.discard(ctx);
            return;
          }
          ctx.ui.notify("pi-prompt: 附件管理未启用。", "warning");
          return;
        }
        await runtime.attachments.command(args);
      },
    });
    this.pi.registerCommand("prompt-ui", {
      description: "查看或切换 pi-prompt 状态带（status / refresh / preset band|native|borderless）",
      handler: async (args, ctx) => this.command(args, ctx),
    });
  }

  private applyConfig(loaded: LoadedConfig, notify: boolean): void {
    this.configErrors = loaded.errors;
    this.configSource = loaded.source;
    if (!loaded.hardError) {
      this.config = loaded.config;
      this.haveValidConfig = true;
    } else if (!this.haveValidConfig) {
      this.config = defaultConfig("native");
    }
    if (loaded.hardError) {
      this.config = { ...this.config, composerPredictions: { enabled: false } };
    }
    if (notify) this.reportConfigErrors();
  }

  private reportConfigErrors(ctx?: ExtensionContext): void {
    for (const error of this.configErrors) {
      if (this.notified.has(error)) continue;
      this.notified.add(error);
      (ctx ?? this.runtime?.ctx)?.ui.notify(`pi-prompt 配置: ${error}`, "warning");
    }
  }

  private start(ctx: ExtensionContext): void {
    this.stop();
    if (ctx.mode !== "tui") return;
    this.applyConfig(loadConfig(this.configPath), false);
    this.reportConfigErrors(ctx);

    if (!this.config.enabled) {
      return;
    }

    const runtime: Runtime = {
      ctx,
      sessionId: ctx.sessionManager.getSessionId(),
      autoTitleSuppressed: false,
      store: new PromptStore(ctx.cwd, 1),
      scheduler: new RenderScheduler(() => {
        this.runtime?.attachments?.flush();
        this.runtime?.tui?.requestRender();
      }),
      config: this.config,
      configRevision: 1,
      uiTheme: fromPiTheme(ctx.ui.theme),
      theme: ctx.ui.theme,
      themeVersion: 1,
      hostname: safeHostname(),
      lastRateAt: 0,
    };
    this.runtime = runtime;
    runtime.store.subscribe(() => runtime.scheduler.requestThrottled());
    this.refreshData(ctx, runtime);

    const editorAvailable = this.config.shape === "native"
      ? ctx.ui.getEditorComponent() === undefined
      : this.installEditor(runtime);
    if (this.config.footerMode === "none") {
      if (editorAvailable) this.installEmptyFooter(runtime);
      else if (this.config.shape === "native") this.warnEditorConflict(ctx);
    }
    const attachmentsReady = runtime.config.attachments.enabled && runtime.config.shape !== "native" && editorAvailable;
    if (runtime.config.attachments.enabled && !attachmentsReady) {
      ctx.ui.notify(
        runtime.config.shape === "native"
          ? "pi-prompt: shape=native 无法接入安全提交预检，附件工作流已停用；请关闭 attachments.enabled 或修改配置后以 band/borderless 预设重启。"
          : "pi-prompt: 编辑器未能安装，无法接入安全提交预检，附件工作流已停用。",
        "warning",
      );
    }
    const pasteReady = runtime.config.paste.enabled && runtime.config.shape !== "native" && editorAvailable;
    const storeReady = (runtime.config.attachments.enabled || runtime.config.paste.enabled) &&
      runtime.config.shape !== "native" && editorAvailable;
    if (storeReady) {
      const store = new AttachmentStore({
        maxCount: runtime.config.attachments.maxCount,
        prepare: (path, signal) => isVideoPath(path)
          ? prepareVideoContactSheet(path, signal, runtime.config.attachments.video)
          : prepareLocalAttachment(path, signal, runtime.config.attachments.maxImageBytes),
      });
      runtime.attachmentStore = store;
      runtime.attachmentSubmission = new AttachmentSubmission(store, this.pi, () => runtime.scheduler.requestThrottled(), {
        agentDir: getAgentDir(),
        draft: {
          take: expandedText => runtime.editor?.takeSubmissionDraft(expandedText),
          restore: snapshot => runtime.editor?.restoreSubmissionDraft(snapshot) ?? false,
        },
      });
      if (attachmentsReady) {
        const graphics = new AttachmentGraphics(store, ctx, () => this.pi.getSettings?.().terminal ?? {},
          runtime.config.attachments.preview, () => runtime.scheduler.requestThrottled(), tui => { runtime.tui ??= tui; },
          { status: () => runtime.attachmentSubmission?.status() ?? "无待确认提交", describe: describeAttachment,
          });
        runtime.attachments = new AttachmentCommands(store, ctx,
          () => { runtime.editor?.syncAttachments(); runtime.scheduler.requestThrottled(); }, tui => { runtime.tui ??= tui; }, runtime.attachmentSubmission, graphics);
      } else if (pasteReady) {
        const graphics = new AttachmentGraphics(store, ctx, () => this.pi.getSettings?.().terminal ?? {},
          runtime.config.attachments.preview, () => runtime.scheduler.requestThrottled(), tui => { runtime.tui ??= tui; },
          { status: () => runtime.attachmentSubmission?.status() ?? "无待确认提交", describe: describeAttachment });
        runtime.pastePreview = graphics;
        runtime.pastePreviewUnsubscribe = store.subscribe(() => {
          runtime.editor?.syncAttachments();
          void graphics.refresh();
          runtime.scheduler.requestThrottled();
        });
        ctx.ui.setWidget(ATTACHMENT_WIDGET_KEY, (tui, theme) => graphics.factory(tui, theme), { placement: "aboveEditor" });
      }
    }
    if ((attachmentsReady || pasteReady) && typeof ctx.ui.onTerminalInput === "function") {
      const unsubscribe = ctx.ui.onTerminalInput(data => {
        const editor = runtime.editor;
        if (!editor || this.runtime !== runtime || !sameSession(runtime.ctx, ctx)) return undefined;
        return editor.preflightTerminalInput(data);
      });
      if (typeof unsubscribe === "function") runtime.terminalInputUnsubscribe = unsubscribe;
    }
    this.startPrediction(runtime);
    if (usesGit(this.config)) this.startGit(runtime);
    if (usesClockSegment(this.config)) {
      runtime.scheduler.requestNow();
    }
  }

  private async stop(quit = false): Promise<void> {
    const runtime = this.runtime;
    if (!runtime) return;
    this.runtime = undefined;
    runtime.pasteMenu?.dispose();
    runtime.pastePreviewUnsubscribe?.();
    runtime.pastePreviewUnsubscribe = undefined;
    runtime.pastePreview?.retire();
    if (runtime.pastePreview) {
      const preview = runtime.pastePreview;
      runtime.pastePreview = undefined;
      void preview.close(quit);
      try { runtime.ctx.ui.setWidget(ATTACHMENT_WIDGET_KEY, undefined); } catch { /* 宿主正在重置 */ }
    }
    runtime.terminalInputUnsubscribe?.();
    runtime.terminalInputUnsubscribe = undefined;
    runtime.editor?.cancelMediaInput();
    runtime.attachmentSubmission?.dispose();
    const attachmentsClosed = runtime.attachments?.dispose(quit) ?? Promise.resolve();
    if (!runtime.attachments) runtime.attachmentStore?.dispose();
    this.prediction?.dispose();
    this.stopConversationWatch(runtime);
    runtime.store.dispose();
    runtime.scheduler.dispose();
    runtime.git?.dispose();
    clearInterval(runtime.pollTimer);
    const current = runtime.ctx.ui.getEditorComponent();
    if (runtime.factory && current === runtime.factory) {
      try {
        runtime.ctx.ui.setEditorComponent(undefined);
      } catch {
        // 宿主正在重置时恢复失败不阻断退出。
      }
    }
    await attachmentsClosed;
  }

  private warnEditorConflict(ctx: ExtensionContext): void {
    const message = "pi-prompt: 其他扩展已接管编辑器，拒绝覆盖编辑器或底栏；请先停用冲突扩展并重启。";
    if (this.notified.has(message)) return;
    this.notified.add(message);
    ctx.ui.notify(message, "warning");
  }

  private openPasteMenu(runtime: Runtime, request: TextPasteRequest): PasteMenuHandle {
    const ctx = runtime.ctx;
    let doneFn: ((mode: PasteMode | undefined) => void) | undefined;
    let pending: { readonly mode: PasteMode | undefined } | undefined;
    let closed = false;
    const close = (mode: PasteMode | undefined): void => {
      if (closed) return;
      closed = true;
      if (doneFn) doneFn(mode);
      else pending = { mode };
    };
    let result: Promise<PasteMenuResult>;
    let initialRows = 0;
    try {
      result = ctx.ui.custom<PasteMode | undefined>((tui, theme, keybindings, done) => {
        initialRows = tui.terminal.rows;
        doneFn = done;
        if (pending) {
          const pendingMode = pending.mode;
          pending = undefined;
          done(pendingMode);
        }
        return new PasteMenuComponent(theme, keybindings, {
          request,
          ascii: runtime.config.icons === "ascii",
          rows: () => pasteMenuAvailableRows(tui.terminal.rows),
          done: mode => close(mode),
        });
      }, {
        overlay: true,
        overlayOptions: () => ({
          anchor: "bottom-center",
          margin: { bottom: pasteMenuBottomMargin(initialRows) },
        }),
        blocked: { kind: "question", message: "Choose paste mode" },
      }).then(
        mode => mode,
        () => ({ failed: true as const }),
      );
    } catch {
      result = Promise.resolve({ failed: true as const });
    }
    return { result, close };
  }

  private async applyLocalPasteFile(
    runtime: Runtime,
    request: TextPasteRequest,
    stillCurrent: () => boolean,
  ): Promise<"applied" | "fallback" | "cancelled"> {
    const store = runtime.attachmentStore;
    if (!store || !stillCurrent()) return "cancelled";
    let begun: { id: string; ordinal: number };
    try {
      begun = store.beginTextFile({
        title: formatPasteTitle(request),
        lines: request.lines,
        bytes: request.bytes,
        previewLines: pastePreviewLines(request.text),
      });
    } catch (error) {
      if (!stillCurrent()) return "cancelled";
      const limit = error && typeof error === "object" && "code" in error && error.code === "PASTE_LIMIT";
      runtime.ctx.ui.notify(
        limit ? "粘贴文件数量已达上限（32），已回退为 Inline；原文已保留。" : "无法创建粘贴文件，已回退为 Inline；原文已保留。",
        "warning",
      );
      runtime.scheduler.requestThrottled();
      return "fallback";
    }
    try {
      const saved = await savePasteFile({
        sessionId: runtime.sessionId,
        text: request.text,
        id: begun.id,
      });
      if (!stillCurrent()) {
        try { store.discard(begun.id); } catch { /* 会话已关闭 */ }
        return "cancelled";
      }
      const completed = store.completeTextFile(begun.id, {
        path: saved.path,
        sha256: saved.sha256,
        reference: saved.reference,
        title: saved.title,
        lines: saved.lines,
        bytes: saved.bytes,
        previewLines: saved.previewLines,
      });
      if (!completed) {
        try { store.discard(begun.id); } catch { /* 会话已关闭 */ }
        if (!stillCurrent()) return "cancelled";
        runtime.ctx.ui.notify("粘贴文件写入期间草稿引用已移除，已回退为 Inline；原文已保留。", "warning");
        runtime.scheduler.requestThrottled();
        return "fallback";
      }
      runtime.scheduler.requestThrottled();
      return "applied";
    } catch {
      try { store.failTextFile(begun.id, "粘贴文件写入失败。"); } catch { /* 会话已关闭 */ }
      try { store.discard(begun.id); } catch { /* 会话已关闭 */ }
      if (!stillCurrent()) return "cancelled";
      runtime.ctx.ui.notify("粘贴文件写入失败，已回退为 Inline；原文已保留。", "warning");
      runtime.scheduler.requestThrottled();
      return "fallback";
    }
  }

  private installEditor(runtime: Runtime): boolean {
    const ctx = runtime.ctx;
    const current = ctx.ui.getEditorComponent();
    if (current && !isOwnedFactory(current)) {
      this.warnEditorConflict(ctx);
      return false;
    }
    if (runtime.factory !== undefined && current === runtime.factory) return true;

    const factory: EditorFactoryFn = (tui, editorTheme, keybindings) => {
      runtime.tui = tui;
      const pastePort: PasteMenuPort | undefined = runtime.config.paste.enabled ? {
        open: (request) => shouldShowPasteMenu(request, runtime.config.paste) && (runtime.pasteMenu?.open(request) ?? false),
        enqueue: (request) => runtime.pasteMenu?.enqueue(request) ?? false,
        enqueueInput: (data) => runtime.pasteMenu?.enqueueInput(data) ?? false,
        enqueueMedia: (paths, raw) => runtime.pasteMenu?.enqueueMedia(paths, raw) ?? false,
        active: () => runtime.pasteMenu?.active() ?? false,
        visible: () => runtime.pasteMenu?.visible() ?? false,
        escape: () => runtime.pasteMenu?.escape(),
      } : undefined;
      const editor = new BandEditor(tui, editorTheme, keybindings, {
        renderTitle: (columns) => this.renderTitle(runtime, columns),
        renderBands: (width) => this.renderBands(runtime, width),
        prefix: () => runtime.config.shape === "borderless"
          ? (runtime.config.icons === "ascii" ? "> " : "❯ ")
          : runtime.config.prefix,
        ascii: () => runtime.config.icons === "ascii",
        ...(runtime.config.attachments.enabled || runtime.config.paste.enabled ? {
          attachmentDraft: {
            list: () => runtime.attachmentStore?.list() ?? [],
            remove: (id: string) => {
              if (runtime.attachments) return runtime.attachments.removeInline(id);
              const store = runtime.attachmentStore;
              if (!store || store.list().some(item => item.status === "reserved")) return false;
              try { return store.remove(id); } catch { return false; }
            },
            restore: (id: string) => runtime.attachmentStore?.restore(id) ?? false,
          },
          submitAttachments: () => runtime.attachmentSubmission?.sendInline(ctx) ?? false,
          attachmentWarning: (message: string) => ctx.ui.notify(message, "warning"),
          attachmentGate: input => runtime.attachmentSubmission?.checkGate(ctx, input) ?? { allow: true, mode: "native" },
        } : {}),
        ...(runtime.config.attachments.enabled ? {
          importMedia: (paths: readonly string[]) => {
            if (this.runtime !== runtime || !sameSession(runtime.ctx, ctx)) return false;
            if (!runtime.config.attachments.video.enabled && paths.some(isVideoPath)) {
              ctx.ui.notify("视频附件尚未启用；已保留原输入。请先开启 attachments.video.enabled。", "warning");
              return false;
            }
            return runtime.attachments?.importPaths(paths) ?? false;
          },
        } : {}),
        ...(runtime.config.composerPredictions.enabled ? { prediction: {
          // getCandidate 对非空候选即时复核来源；running 无候选时不必重复读取会话树。
          candidate: () => this.isPredictionOwner(runtime) ? this.prediction?.getCandidate() ?? null : null,
          isCurrent: () => this.isPredictionOwner(runtime) && !runtime.tui?.hasOverlay(),
        } } : {}),
        ...(pastePort ? {
          pasteMenu: pastePort,
          pasteToEditor: (text: string) => ctx.ui.pasteToEditor(text),
        } : {}),
      });
      runtime.editor = editor;
      runtime.pasteMenu?.dispose();
      runtime.pasteMenu = pastePort ? new PasteMenuController({
        host: {
          openMenu: request => this.openPasteMenu(runtime, request),
          applyLocalFile: (request, stillCurrent) => this.applyLocalPasteFile(runtime, request, stillCurrent),
        },
        editor,
        isCurrent: () => this.runtime === runtime && sameSession(runtime.ctx, ctx) &&
          runtime.editor === editor && runtime.ctx.sessionManager.getSessionId() === runtime.sessionId,
        shouldOpen: request => shouldShowPasteMenu(request, runtime.config.paste),
        notify: () => ctx.ui.notify("粘贴菜单不可用，已回退为 Inline。", "warning"),
      }) : undefined;
      return editor;
    };
    markFactory(factory);
    runtime.factory = factory;
    try {
      ctx.ui.setEditorComponent(factory);
    } catch {
      runtime.factory = undefined;
      return false;
    }
    return true;
  }

  private installEmptyFooter(runtime: Runtime): void {
    runtime.ctx.ui.setFooter((tui, _theme, footerData) => {
      runtime.footerData = footerData;
      const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
      return {
        render: () => [],
        invalidate() {},
        dispose: () => {
          unsubscribe();
          runtime.footerData = undefined;
        },
      };
    });
  }

  private predictionHost(ctx: ExtensionContext): boolean {
    return ctx.mode === "tui" && !!ctx.model &&
      !!ctx.modelRegistry && "streamSimple" in ctx.modelRegistry && typeof ctx.modelRegistry.streamSimple === "function" &&
      typeof ctx.sessionManager.getEntry === "function" && typeof ctx.sessionManager.getLeafId === "function" &&
      typeof ctx.hasPendingMessages === "function" && !!ctx.sessionManager.getSessionFile();
  }

  private isPredictionOwner(runtime: Runtime): boolean {
    return this.runtime === runtime && runtime.config.enabled && runtime.config.composerPredictions.enabled &&
      runtime.config.shape !== "native" && !!runtime.factory && !!runtime.editor &&
      runtime.ctx.ui.getEditorComponent() === runtime.factory;
  }

  private startPrediction(runtime: Runtime, ctx = runtime.ctx): void {
    // A session can start before a model is selected. Initialize once when it becomes eligible.
    if (runtime.predictionMessages || !runtime.config.composerPredictions.enabled ||
        !runtime.factory || !this.predictionHost(ctx)) return;
    runtime.predictionMessages = new WeakMap();
    runtime.predictionAmbiguous = false;
    this.prediction ??= new PredictionController({
      enabled: true,
      provider: this.predictionProvider,
      ledger: this.predictionDependencies?.ledger ?? createPredictionLedger({ agentDir: getAgentDir() }),
      ...(this.predictionDependencies?.now ? { now: this.predictionDependencies.now } : {}),
      eligible: source => this.predictionSourceCurrent(source),
      canDispatch: () => {
        const current = this.runtime;
        return !!current && this.isPredictionOwner(current) && !!current.editor?.focused && !current.tui?.hasOverlay() &&
          current.ctx.isIdle() && !current.ctx.hasPendingMessages() && current.editor.getText() === "";
      },
      parse: text => parsePrediction({ stopReason: "stop", content: [{ type: "text", text }] }),
      onChange: () => this.runtime?.scheduler.requestNow(),
      diagnostic: code => {
        const message = `pi-prompt 预测诊断: ${code}`;
        if (this.notified.has(message)) return;
        this.notified.add(message);
        this.runtime?.ctx.ui.notify(message, "warning");
      },
    });
    this.prediction.setEnabled(true);
  }

  private retirePrediction(ctx: ExtensionContext): void {
    const runtime = this.runtime;
    if (!runtime || !sameSession(ctx, runtime.ctx)) return;
    runtime.predictionAnchor = undefined;
    runtime.predictionRun = undefined;
    this.prediction?.invalidate();
  }

  private observePredictionInput(event: InputEvent, ctx: ExtensionContext): void {
    const runtime = this.runtime;
    if (!runtime?.predictionMessages || !sameSession(ctx, runtime.ctx)) return;
    this.retirePrediction(ctx);
    if (runtime.predictionInput) runtime.predictionAmbiguous = true;
    runtime.predictionCanRun = false;
    runtime.predictionInput = Buffer.byteLength(event.text) <= 12 * 1024
      ? { text: event.text, origin: event.source === "interactive" ? "direct" : "forwarded", approved: !!event.streamingBehavior }
      : undefined;
  }

  private preparePredictionInput(event: unknown, ctx: ExtensionContext): void {
    const runtime = this.runtime;
    if (!runtime?.predictionMessages || !sameSession(ctx, runtime.ctx)) return;
    const input = runtime.predictionInput;
    const user = objectRecord(event) && event.messageType === "user";
    if (input) input.approved = user && event.prompt === input.text && !runtime.predictionAmbiguous;
    runtime.predictionCanRun = !!input?.approved && input.origin === "direct";
    if (!user) runtime.predictionInput = undefined;
  }

  private observePredictionMessage(message: unknown, ctx: ExtensionContext): void {
    const runtime = this.runtime;
    if (!runtime?.predictionMessages || !sameSession(ctx, runtime.ctx) || !objectRecord(message)) return;
    if (message.role === "assistant") {
      runtime.predictionMessages.set(message, "direct");
    } else if (message.role === "user") {
      const input = runtime.predictionInput;
      const origin = input?.approved && !runtime.predictionAmbiguous && predictionText(message.content) === input.text
        ? input.origin : "unknown";
      runtime.predictionMessages.set(message, origin);
      runtime.predictionCanRun = origin === "direct";
      runtime.predictionInput = undefined;
    }
  }

  private predictionSourceCurrent(source: PredictionSource): boolean {
    const runtime = this.runtime;
    const run = runtime?.predictionRun;
    if (!runtime || !run || run.source.identity !== source.identity) return false;
    try {
      const leafId = runtime.ctx.sessionManager.getLeafId();
      return this.isPredictionOwner(runtime) && runtime.ctx.sessionManager.getSessionId() === source.sessionId &&
        leafId === run.leafId && !!resolvePredictionAnchor({
          leafId, assistantEntryId: source.assistantEntryId, getEntry: id => runtime.ctx.sessionManager.getEntry(id),
        }) && runtime.ctx.model === run.model &&
        runtime.ctx.model.provider === source.provider && runtime.ctx.model.id === source.model &&
        runtime.ctx.model.api === source.api && safeThinking(this.pi) === run.thinking &&
        runtime.ctx.sessionManager.getEntry(source.assistantEntryId)?.type === "message";
    } catch {
      return false;
    }
  }

  private schedulePrediction(aborted: boolean, ctx: ExtensionContext): void {
    const runtime = this.runtime;
    const anchor = runtime?.predictionAnchor;
    if (!runtime?.predictionMessages || !this.prediction || !sameSession(ctx, runtime.ctx)) return;
    try {
      const model = ctx.model;
      if (aborted || !anchor || !model || !runtime.predictionCanRun || runtime.predictionAmbiguous ||
          !this.isPredictionOwner(runtime) || !ctx.isIdle() || ctx.hasPendingMessages()) return;
      const tip = resolvePredictionAnchor({
        leafId: ctx.sessionManager.getLeafId(), assistantEntryId: anchor, getEntry: id => ctx.sessionManager.getEntry(id),
      });
      if (!tip) return;
      const source: PredictionSource = {
        sessionId: runtime.sessionId, assistantEntryId: anchor,
        identity: `${this.predictionInstance}:${++this.predictionSequence}`,
        provider: model.provider, model: model.id, api: model.api, hostVersion: VERSION,
      };
      if (!this.predictionProvider.supports(source)) return;
      let remainingReads = 128 - tip.metadataVisits;
      const snapshot = buildPredictionContext({ leafId: anchor, assistantEntryId: anchor, getEntry: id => {
        if (remainingReads-- <= 0) return undefined;
        const entry = ctx.sessionManager.getEntry(id);
        if (!entry) return undefined;
        const result: PredictionEntry = { id: entry.id, parentId: entry.parentId, type: entry.type };
        if (entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant")) {
          const message = entry.message;
          result.message = {
            role: message.role, content: message.content,
            origin: runtime.predictionMessages?.get(message) ?? "unknown",
            ...(message.role === "assistant" ? { stopReason: message.stopReason } : {}),
          };
        }
        return result;
      } });
      if (!snapshot) return;
      runtime.predictionRun = { source, leafId: tip.leafId, model, thinking: safeThinking(this.pi) };
      this.prediction.settled(source, snapshot.userMessage);
    } catch {
      this.prediction.invalidate();
    } finally {
      runtime.predictionInput = undefined;
      runtime.predictionAmbiguous = false;
    }
  }

  private startGit(runtime: Runtime): void {
    const exec: GitExec = async (args, options) => {
      const result = await this.pi.exec("git", [...args], {
        cwd: options.cwd,
        timeout: options.timeout,
        signal: options.signal,
      });
      return { stdout: result.stdout, code: result.code };
    };
    const provider = new GitProvider({
      cwd: runtime.ctx.cwd,
      exec,
      ttlMs: runtime.config.git.ttlMs,
      onUpdate: (status: GitStatus | undefined, stale: boolean) => {
        if (this.runtime !== runtime) return;
        runtime.store.update({ git: status ? toGitFacts(status, stale) : undefined });
        runtime.scheduler.requestThrottled();
      },
    });
    runtime.git = provider;
    provider.refresh(true);
    if (runtime.config.git.refresh === "poll") {
      runtime.pollTimer = setInterval(() => provider.refresh(true), runtime.config.git.pollIntervalMs);
    }
  }

  private refreshData(ctx: ExtensionContext, runtime: Runtime): void {
    if (!sameSession(ctx, runtime.ctx)) return;
    const facts = runtime.store.get();
    const model = ctx.model
      ? {
          id: ctx.model.id,
          name: ctx.model.name,
          provider: ctx.model.provider,
          thinking: safeThinking(this.pi),
        }
      : undefined;
    runtime.store.update({
      session: {
        id: ctx.sessionManager.getSessionId(),
        name: ctx.sessionManager.getSessionName(),
        cwd: ctx.cwd,
      },
      model,
      usage: this.readUsage(ctx, facts),
      context: this.readContext(ctx),
    });
  }

  private maybeNameSession(event: InputEvent, ctx: ExtensionContext): void {
    const runtime = this.runtime;
    if (!runtime?.config.sessionTitle.autoName || runtime.autoTitleSuppressed) return;
    if (event.source !== "interactive" || event.streamingBehavior) return;

    try {
      if (!sameSession(ctx, runtime.ctx) || ctx.sessionManager.getSessionId() !== runtime.sessionId) return;
      if (ctx.mode !== "tui" || !ctx.isIdle() || !ctx.sessionManager.getSessionFile()) return;
      if (this.pi.getSessionName()?.trim()) return;
      const title = deriveSessionTitle(event.text);
      if (!title || this.runtime !== runtime || ctx.sessionManager.getSessionId() !== runtime.sessionId) return;
      if (this.pi.getSessionName()?.trim()) return;

      runtime.autoTitleSuppressed = true;
      this.pi.setSessionName(title);
    } catch {
      // Naming is optional for this input. Keep the host's input chain running.
    }
  }

  private readUsage(ctx: ExtensionContext, previous: PromptFacts): UsageFacts | undefined {
    try {
      const ledger = buildUsageLedger(ctx.sessionManager.getEntries());
      const totals = ledger.totals;
      return {
        input: totals.input,
        output: totals.output,
        cacheRead: totals.cacheRead,
        cacheWrite: totals.cacheWrite,
        totalTokens: totals.totalTokens,
        costTotal: totals.cost,
        costFromProvider: totals.costFromProvider,
        scope: "session_file",
      };
    } catch {
      return previous.usage;
    }
  }

  private readContext(ctx: ExtensionContext): ContextFacts {
    try {
      const usage = ctx.getContextUsage();
      if (!usage) return { quality: "unknown", capacity: ctx.model?.contextWindow };
      const unknown = usage.tokens === null || usage.percent === null;
      return {
        used: usage.tokens ?? undefined,
        capacity: usage.contextWindow,
        percent: usage.percent ?? undefined,
        quality: unknown ? "unknown" : "reported",
      };
    } catch {
      return { quality: "unknown", capacity: ctx.model?.contextWindow };
    }
  }

  private sampleRate(runtime: Runtime, message: { usage: { output: number } }): void {
    const now = Date.now();
    if (runtime.startedAt === undefined) {
      runtime.startedAt = now;
      runtime.store.update({ runtime: { phase: "running", durationMs: 0 } });
    }
    if (now - runtime.lastRateAt < 100) return;
    runtime.lastRateAt = now;
    const output = message.usage?.output ?? 0;
    const elapsed = now - (runtime.startedAt ?? now);
    const tokensPerSecond = output > 0 && elapsed >= 250 ? output / (elapsed / 1000) : undefined;
    runtime.store.update({ runtime: { phase: "running", durationMs: elapsed, tokensPerSecond } });
  }

  private watchConversation(runtime: Runtime): void {
    if (!runtime.conversation || runtime.conversation.frozenMs !== undefined || runtime.conversationInterval !== undefined) return;
    const owner = runtime.factory;
    if (!owner || runtime.ctx.ui.getEditorComponent() !== owner) return;
    const timer = setInterval(() => {
      if (this.runtime !== runtime || runtime.conversationInterval !== timer) return;
      if (runtime.ctx.ui.getEditorComponent() !== owner) {
        this.stopConversationWatch(runtime);
        return;
      }
      runtime.scheduler.requestNow();
    }, 1000);
    runtime.conversationInterval = timer;
  }

  private stopConversationWatch(runtime: Runtime): void {
    clearInterval(runtime.conversationInterval);
    runtime.conversationInterval = undefined;
  }

  private renderConversationTimer(runtime: Runtime): string {
    const run = runtime.conversation;
    if (!run || run.frozenMs !== undefined) return "";
    const seconds = Math.floor((performance.now() - run.startMono) / 1000);
    let text = `${seconds % 60}s`;
    if (seconds >= 60) text = `${Math.floor(seconds / 60) % 60}m${text}`;
    if (seconds >= 3600) text = `${Math.floor(seconds / 3600)}h${text}`;
    return runtime.config.icons === "ascii" ? text : `◷ ${text}`;
  }

  private ensureTheme(runtime: Runtime): void {
    const theme = runtime.ctx.ui.theme;
    if (runtime.theme === theme) return;
    runtime.theme = theme;
    runtime.uiTheme = fromPiTheme(theme);
    runtime.themeVersion++;
  }

  private renderTitle(runtime: Runtime, columns: number): string {
    this.ensureTheme(runtime);
    const title = sessionTitleText(runtime.store.get().session.name, columns);
    return title ? runtime.uiTheme.fg("muted", title) : "";
  }

  private renderBands(runtime: Runtime, width: number): { status: string; detail?: string | undefined } {
    this.ensureTheme(runtime);
    const facts = runtime.store.get();
    const statuses = runtime.footerData?.getExtensionStatuses();
    const statusesKey = statuses ? JSON.stringify([...statuses]) : "";
    const branch = facts.git?.branch ?? runtime.footerData?.getGitBranch() ?? undefined;
    const timer = this.renderConversationTimer(runtime);
    const key = `${width}|${facts.revision}|${runtime.configRevision}|${runtime.themeVersion}|${branch ?? ""}|${statusesKey}|${timer}`;
    if (runtime.bandCache?.key === key) return runtime.bandCache;

    const segments = buildBandSegments({
      facts: facts.git || !branch ? facts : { ...facts, git: { branch, stale: false } },
      config: runtime.config,
      theme: runtime.uiTheme,
      hostname: runtime.hostname,
      home: process.env.HOME ?? process.env.USERPROFILE,
      now: Date.now(),
      extensionStatuses: statuses,
    });
    if (timer) {
      const brand = segments.left.findIndex((segment) => segment.id === "brand");
      if (brand >= 0) segments.left.splice(brand, 1);
      segments.left.unshift({ id: "conversation_timer", side: "left", priority: 1000, full: { text: timer, tone: "muted" } });
    }
    const common = { width, separator: runtime.config.separator, theme: runtime.uiTheme };
    const status = layoutSegmentBar({
      ...common,
      left: segments.left,
      right: segments.right,
      ...(segments.gauge ? { gauge: segments.gauge } : {}),
    }).line;
    const detail = segments.detail ? layoutSegmentBar({ ...common, ...segments.detail }).line : undefined;
    const cached = {
      key,
      status: status.trim() ? status : runtime.uiTheme.fg("accent", runtime.config.brand.text),
      detail,
    };
    runtime.bandCache = cached;
    return cached;
  }

  private async command(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const [subcommand, value] = args.trim().split(/\s+/, 2);
    if (subcommand === undefined || subcommand.length === 0 || subcommand === "status") {
      this.notifyStatus(ctx);
      return;
    }
    if (subcommand === "refresh") {
      const runtime = this.runtime;
      if (!runtime) {
        ctx.ui.notify("pi-prompt: 当前没有活动会话。", "warning");
        return;
      }
      this.refreshData(ctx, runtime);
      runtime.git?.refresh(true);
      runtime.scheduler.requestNow();
      ctx.ui.notify("pi-prompt: 已刷新状态。", "info");
      return;
    }
    if (subcommand === "preset") {
      this.applyPreset(value, ctx);
      return;
    }
    ctx.ui.notify("用法: /prompt-ui [status|refresh|preset band|native|borderless]", "warning");
  }

  private applyPreset(target: string | undefined, ctx: ExtensionCommandContext): void {
    const shape = target === "band" || target === "native" || target === "borderless" ? target : undefined;
    if (!shape) {
      ctx.ui.notify("用法: /prompt-ui preset band|native|borderless", "warning");
      return;
    }
    const runtime = this.runtime;
    if (runtime?.config.attachments.enabled && shape !== this.config.shape && (shape === "native" || this.config.shape === "native")) {
      ctx.ui.notify("pi-prompt: attachments.enabled 开启时无法在运行期切换 native 预设；请先关闭附件配置，或修改配置后重启。", "warning");
      return;
    }
    this.retirePrediction(ctx);

    if (shape === "native") {
      const current = ctx.ui.getEditorComponent();
      if (current && !isOwnedFactory(current)) {
        ctx.ui.notify("pi-prompt: 编辑器已被其他扩展接管，拒绝切换。", "warning");
        return;
      }
      if (runtime && current === runtime.factory) {
        ctx.ui.setEditorComponent(undefined);
        runtime.factory = undefined;
        this.stopConversationWatch(runtime);
      }
      this.config.shape = "native";
      ctx.ui.notify("pi-prompt: 已切到原生编辑器；底栏配置不变。", "info");
      return;
    }

    this.config.shape = shape;
    if (runtime) {
      runtime.configRevision++;
      if (!this.installEditor(runtime)) return;
      this.startPrediction(runtime, ctx);
      this.watchConversation(runtime);
      runtime.scheduler.requestNow();
    }
    ctx.ui.notify(`pi-prompt: 已切到 ${shape} 预设。`, "info");
  }

  private notifyStatus(ctx: ExtensionCommandContext): void {
    const runtime = this.runtime;
    const facts = runtime?.store.get();
    const lines: string[] = [];
    lines.push(`pi-prompt · owner=${runtime ? (runtime.factory ? "editor" : "none") : "inactive"} · mode=${ctx.mode}`);
    const footer = this.config.footerMode === "none" && !runtime?.footerData ? "none (未安装)" : this.config.footerMode;
    lines.push(`shape=${this.config.shape} · footer=${footer} · separator=${this.config.separator} · icons=${this.config.icons}`);
    lines.push(`config=${this.configPath} (${this.configSource})`);
    const prediction = this.prediction?.status();
    const predictionState = !this.config.enabled || !this.config.composerPredictions.enabled ? "off"
      : !runtime || !this.predictionHost(ctx) || !runtime.factory ||
        !this.predictionProvider.supports({
          sessionId: runtime.sessionId, assistantEntryId: runtime.predictionAnchor ?? "pending",
          identity: this.predictionInstance, hostVersion: VERSION,
          ...(ctx.model ? { provider: ctx.model.provider, model: ctx.model.id, api: ctx.model.api } : {}),
        }) ? "unsupported" : prediction?.reason ?? "idle";
    lines.push(`predictions=${predictionState} · requests=${prediction?.requests ?? 0} · known=${prediction?.known ?? 0} · unknown=${prediction?.unknown ?? 0} · provider-calls=${prediction?.providerCalls ?? 0} · physical=unknown · internal-retries=unknown`);
    if (facts) {
      const model = facts.model ? `${facts.model.provider ?? "?"}/${facts.model.id}${facts.model.thinking ? ` ${facts.model.thinking}` : ""}` : "unknown";
      lines.push(`model=${model}`);
      lines.push(`session=${facts.session.name ?? facts.session.id ?? "?"} · cwd=${facts.session.cwd}`);
      const context = facts.context;
      lines.push(
        context
          ? `context=${context.percent === undefined ? "?" : `${Math.round(context.percent)}%`}/${formatCapacity(context.capacity) ?? "?"} (${context.quality})`
          : "context=unknown",
      );
      const usage = facts.usage;
      lines.push(
        usage
          ? `usage(session_file)=↑${formatTokens(usage.input ?? 0)} ↓${formatTokens(usage.output ?? 0)} R${formatTokens(usage.cacheRead ?? 0)} W${formatTokens(usage.cacheWrite ?? 0)} cost=${usage.costFromProvider ? "$" : "≈$"}${(usage.costTotal ?? 0).toFixed(3)}`
          : "usage=unknown",
      );
      lines.push(`runtime=${facts.runtime.phase}${facts.runtime.tokensPerSecond ? ` ${Math.round(facts.runtime.tokensPerSecond)}t/s` : ""}`);
      const branch = facts.git?.branch;
      lines.push(branch
        ? `git=${branch} staged=${facts.git?.staged ?? 0} unstaged=${facts.git?.unstaged ?? 0} untracked=${facts.git?.untracked ?? 0}`
        : "git=unavailable");
    }
    lines.push(`segments.left=[${this.config.segments.left.join(", ")}] right=[${this.config.segments.right.join(", ")}]`);
    if (this.config.footerMode === "none") {
      lines.push(`metaSegments=[${this.config.metaSegments.join(", ")}] · detailSegments=[${this.config.detailSegments.join(", ")}]`);
    }
    if (this.configErrors.length > 0) lines.push(`config-errors: ${this.configErrors.join("; ")}`);
    ctx.ui.notify(lines.join("\n"), "info");
  }
}

function safeHostname(): string | undefined {
  try {
    return osHostname() || undefined;
  } catch {
    return undefined;
  }
}

/** 延迟到达的事件必须属于当前活动会话，旧上下文直接退出。 */
function sameSession(ctx: ExtensionContext, current: ExtensionContext): boolean {
  try {
    return ctx.sessionManager === current.sessionManager;
  } catch {
    return false;
  }
}

function safeThinking(pi: ExtensionAPI): string | undefined {
  try {
    return String(pi.getThinkingLevel());
  } catch {
    return undefined;
  }
}

export function createExtension(pi: ExtensionAPI, dependencies?: PredictionIntegrationDependencies): PromptExtension {
  const extension = new PromptExtension(pi, dependencies);
  extension.register();
  return extension;
}

function objectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function predictionText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  let text = "";
  for (const block of content) {
    if (objectRecord(block) && block.type === "text" && typeof block.text === "string") text += block.text;
  }
  return text;
}
