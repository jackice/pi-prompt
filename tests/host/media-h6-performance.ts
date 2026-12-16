import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { createHook } from "node:async_hooks";
import { Session } from "node:inspector";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createExtension } from "../../src/integration/pi.ts";
import { AttachmentStore } from "../../src/attachments/store.ts";
import { AttachmentCommands } from "../../src/attachments/commands.ts";
import { prepareLocalAttachment } from "../../src/attachments/input.ts";

// 生产 Runtime、Store、Commands 与真正图片解码；只观察公开 API 边界，不替换准备器。
export default async function fixture(pi: ExtensionAPI): Promise<void> {
  const log = (event: string, data: object = {}) => appendFileSync(process.env.MEDIA_H6_LOG!, JSON.stringify({ event, ...data }) + "\n");
  const provider = fauxProvider({ provider: "media-h6", models: [{ id: "local", input: ["text", "image"] }] });
  pi.registerProvider(provider.provider);
  const files = JSON.parse(readFileSync(process.env.MEDIA_H6_FILES!, "utf8")) as string[];
  let started = 0;
  const resources: Record<string, number> = {};
  const hook = createHook({ init(_id, type) { if (/WORKER|PROCESSWRAP/.test(type)) resources[type] = (resources[type] ?? 0) + 1; } });
  const inspector = new Session();
  inspector.connect();
  const post = <T>(method: string, params: object = {}) => {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    inspector.post(method, params, (error, result) => error ? reject(error) : resolve(result as T));
    return promise;
  };
  await post("Profiler.enable");
  await post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
  const coverage = async () => {
    const result = await post<{ result: { url: string; functions: { functionName: string; ranges: { count: number }[] }[] }[] }>("Profiler.takePreciseCoverage");
    return result.result.filter(script => /attachments\/(input|video)\.ts/.test(script.url)).flatMap(script => script.functions.filter(fn => /prepareLocalAttachment|prepareVideoContactSheet|runProcess|resizeImage/.test(fn.functionName)).map(fn => ({ source: script.url.includes("input.ts") ? "input.ts" : "video.ts", function: fn.functionName, calls: fn.ranges[0]?.count ?? 0 })));
  };
  pi.on("session_start", () => { started = performance.now(); hook.enable(); });
  createExtension(pi);
  pi.on("session_start", async (_event, ctx) => {
    const startupMs = performance.now() - started;
    hook.disable();
    log("ready", { startupMs, pid: process.pid, rss: process.memoryUsage().rss, mode: ctx.mode, resources: { ...resources }, preparationCalls: await coverage() });
  });
  pi.registerCommand("media-h6-barrier", { handler: async (token, ctx) => log("barrier", { token, editor: ctx.ui.getEditorText() }) });
  pi.registerCommand("media-h6-read", { handler: async () => {
    provider.setResponses([fauxAssistantMessage(fauxToolCall("read", { path: process.env.MEDIA_H6_READ! }, { id: "h6-read" }), { stopReason: "toolUse" }), fauxAssistantMessage("H6_READ_DONE")]);
    pi.sendUserMessage("H6 读取独立测试文本，验证工具结果与附件列表同屏");
  } });
  pi.on("agent_settled", () => log("settled"));
  pi.registerCommand("media-h6-bench", { handler: async (_args, ctx) => {
    const percentile = (values: number[]) => values.sort((a, b) => a - b)[Math.ceil(values.length * .95) - 1]!;
    for (const count of [0, 1, 2, 4, 8]) {
      const rssBefore = process.memoryUsage().rss;
      let prepareCount = 0;
      const store = new AttachmentStore({ maxCount: 8, prepare: (path, signal) => {
        prepareCount++;
        return prepareLocalAttachment(path, signal, 20 * 1024 * 1024);
      } });
      let component: { render(width: number): readonly string[] } | undefined;
      // 将未修改的生产 factory 交给真实宿主，同时保留其真实 render 供同步微基准调用。
      const context = { ...ctx, ui: { ...ctx.ui, setWidget(key, factory, options) {
        if (typeof factory !== "function") return ctx.ui.setWidget(key, factory, options);
        return ctx.ui.setWidget(key, (tui, theme) => {
          const actual = factory(tui, theme);
          component = actual;
          return actual;
        }, options);
      } } } as ExtensionContext;
      const commands = new AttachmentCommands(store, context, () => {});
      const ready = Promise.withResolvers<void>();
      const unsubscribe = store.subscribe(() => {
        const items = store.list();
        if (items.some(item => item.status === "failed")) ready.reject(new Error("真实图片准备失败"));
        if (items.length === count && items.every(item => item.status === "ready")) ready.resolve();
      });
      try {
        const before = performance.now();
        for (const path of files.slice(0, count)) await commands.command(`add ${JSON.stringify(path)}`);
        if (count) await ready.promise;
        const readyMs = performance.now() - before;
        assert.ok(component, "真实宿主尚未构建生产 Widget");
        const rssReady = process.memoryUsage().rss;
        const preparationCalls = await coverage();
        assert.equal(prepareCount, count);
        const preparedBeforeRender = prepareCount;
        for (let i = 0; i < 100; i++) component.render(120);
        const times: number[] = [];
        let graphicControls = 0;
        for (let i = 0; i < 1000; i++) {
          const start = performance.now();
          const rendered = component.render(120);
          times.push(performance.now() - start);
          graphicControls += rendered.filter(line => /\x1b_G|\x1bP|\u{10eeee}/u.test(line)).length;
        }
        const renderCalls = await coverage();
        assert.equal(prepareCount, preparedBeforeRender);
        const disposeAt = performance.now();
        commands.dispose();
        const disposeMs = performance.now() - disposeAt;
        assert.equal(store.list().length, 0);
        assert.equal(store.snapshotReady(), undefined);
        assert.equal(component.render(120).length, 0);
        log("benchmark", { count, readyMs, renderP95Ms: percentile(times), renderSamples: times.length, warmupRenders: 100,
          rssBefore, rssReady, rssDisposed: process.memoryUsage().rss, disposeMs, storeReleased: true, widgetEmpty: true,
          preparationCalls, renderCalls, prepareCount, preparedBeforeRender, graphicControls, uploadBytes: 0 });
      } finally { unsubscribe(); commands.dispose(); }
    }
    log("benchmark-done");
  } });
  pi.on("session_shutdown", async () => { hook.disable(); await post("Profiler.stopPreciseCoverage"); inspector.disconnect(); log("shutdown"); });
}
