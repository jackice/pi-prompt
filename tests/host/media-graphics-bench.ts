import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Session } from "node:inspector";
import { createImageBudget, ImageBudgetError, validatePng } from "@jackice/pi-ui/image";
import { AttachmentPreview } from "../../src/attachments/preview.ts";
import { AttachmentStore } from "../../src/attachments/store.ts";
import { prepareLocalAttachment } from "../../src/attachments/input.ts";

// 不使用终端模拟器、不替换渲染器或编解码器、不读取预算私有状态。
// 下方显式终端身份仅用于生产预览微基准；
// 它不代表终端探测结果、GUI证据或终端确认。
const files = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as string[];
const inspector = new Session();
inspector.connect();
const post = <T>(method: string, params: object = {}) => {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  inspector.post(method, params, (error, result) => error ? reject(error) : resolve(result as T));
  return promise;
};
const coverage = async () => {
  const result = await post<{ result: { url: string; functions: { functionName: string; ranges: { count: number }[] }[] }[] }>("Profiler.takePreciseCoverage");
  return result.result.filter(script => /(?:attachments\/(?:preview|input)\.(?:ts|js)|image\/(?:budget|png)\.js|\/utils\/image-resize\.js)/.test(script.url))
    .flatMap(script => script.functions.filter(fn => /^(?:prepare|prepareLocalAttachment|resizeImage|convertToPng|pump|validatePng|validateImageInput)$/.test(fn.functionName))
      .map(fn => ({ source: script.url, function: fn.functionName, calls: fn.ranges[0]?.count ?? 0 })));
};
const stats = (values: number[]) => {
  values.sort((a, b) => a - b);
  return { samples: values.length, p95Ms: values[Math.ceil(values.length * .95) - 1]!, totalMs: values.reduce((a, b) => a + b, 0) };
};
// 仅观测输出；绝不构造、改写或抑制生产图形协议。
const uploads = (lines: readonly string[]) => [...lines.join("").matchAll(/\x1b_G([^;\x1b]*);/g)]
  .filter(match => /(?:^|,)a=t(?:,|$)/.test(match[1]!));
const deletions = (lines: readonly string[]) => [...lines.join("").matchAll(/\x1b_G([^;\x1b]*)\x1b/g)]
  .filter(match => /(?:^|,)a=d(?:,|$)/.test(match[1]!));

const result: Record<string, unknown> = {
  schema: 1, scope: "REAL_ATTACHMENT_PREVIEW_PUBLIC_CODEC_IMAGE_BUDGET_MICROBENCH_NO_GUI", status: "FAIL",
  fixture: { count: files.length, png: validatePng(readFileSync(files[0]!).toString("base64")) },
  limits: ["1/2/4/8 tiny PNGs only; not large-image peak or latency evidence", "Explicit benchmark-only terminal facts; no GUI or terminal ACK claim", "RSS is observed without forced GC; resource release uses public behavior, not RSS decline", "Production cache bytes are measured from its first serialized upload; no private ImageBudget fields are inspected", "Preparation coverage includes V8 async resumptions; call counts are not decoder invocation counts"],
};
await post("Profiler.enable");
await post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
try {
  const benchmarks = [];
  for (const count of [0, 1, 2, 4, 8]) {
    let inputPreparations = 0;
    const store = new AttachmentStore({ maxCount: 8, prepare: (path, signal) => {
      inputPreparations++;
      return prepareLocalAttachment(path, signal, 20 * 1024 * 1024);
    } });
    const preview = new AttachmentPreview();
    const facts = { enabled: true, attachment: "microbenchmark-not-a-real-terminal", cellSize: { widthPx: 9, heightPx: 18 } };
    const rssBefore = process.memoryUsage().rss;
    const ready = Promise.withResolvers<void>();
    const unsubscribe = store.subscribe(() => {
      const entries = store.list();
      if (entries.some(entry => entry.status === "failed")) ready.reject(new Error("Real attachment preparation failed"));
      if (entries.length === count && entries.every(entry => entry.status === "ready")) ready.resolve();
    });
    try {
      await coverage();
      const started = performance.now();
      for (const file of files.slice(0, count)) store.add(file);
      if (count) await ready.promise;
      const attachmentReadyMs = performance.now() - started;
      const entries = store.previewSources();
      const previewStarted = performance.now();
      await preview.reconcile(entries, facts);
      const previewReadyMs = performance.now() - previewStarted;
      const preparationCalls = await coverage();
      const rssReady = process.memoryUsage().rss;
      assert.equal(inputPreparations, count);
      if (count > 0) {
        assert.ok(preparationCalls.some(fn => fn.source.endsWith("/attachments/preview.ts") && fn.function === "prepare" && fn.calls > 0));
        assert.ok(preparationCalls.some(fn => fn.source.endsWith("/image/budget.js") && fn.function === "prepare" && fn.calls > 0));
        assert.ok(preparationCalls.some(fn => fn.function === "resizeImage" && fn.calls > 0));
      }
      const firstLines: string[] = [];
      let serializedUploadBytes = 0;
      // 在同一同步帧内执行真实生产测量与最终渲染。
      preview.beginFrame();
      for (const entry of entries) {
        preview.render(entry.id, 20, 2);
        const final = preview.render(entry.id, 30, 2);
        const reused = preview.renderStatic(entry.id, 30, 2);
        assert.ok(final.length > 0 && reused.length > 0 && final[0]!.endsWith(reused[0]!));
        serializedUploadBytes += Buffer.byteLength(final[0]!.slice(0, final[0]!.length - reused[0]!.length));
        firstLines.push(...final);
      }
      preview.endFrame();
      const firstUploads = uploads(firstLines);
      assert.equal(firstUploads.length, count, "Each image must upload exactly once in the committed frame");
      const ids = firstUploads.map(match => match[1]!.match(/(?:^|,)i=(\d+)(?:,|$)/)?.[1]);
      assert.equal(new Set(ids).size, count);
      assert.ok(serializedUploadBytes <= 32 * 1024 * 1024);
      await coverage();
      const renderTimes: number[] = [];
      const staticTimes: number[] = [];
      let repeatUploads = 0;
      const outputs: (readonly string[])[] = Array.from({ length: count }, () => []);
      for (let index = 0; index < 1000; index++) {
        const start = performance.now();
        preview.beginFrame();
        for (let entry = 0; entry < count; entry++) outputs[entry] = preview.render(entries[entry]!.id, 30, 2);
        preview.endFrame();
        renderTimes.push(performance.now() - start);
        for (const lines of outputs) repeatUploads += uploads(lines).length;
        const staticStart = performance.now();
        for (let entry = 0; entry < count; entry++) outputs[entry] = preview.renderStatic(entries[entry]!.id, 30, 2);
        staticTimes.push(performance.now() - staticStart);
        for (const lines of outputs) repeatUploads += uploads(lines).length;
      }
      const renderCalls = await coverage();
      assert.equal(repeatUploads, 0, "Committed/static redraw must never upload again");
      assert.equal(inputPreparations, count);
      assert.equal(renderCalls.reduce((sum, fn) => sum + fn.calls, 0), 0, "Render must not prepare/decode images");
      const disposeStarted = performance.now();
      preview.dispose();
      const deletes = preview.drainDeletes();
      const deleteIds = deletions(deletes).map(match => match[1]!.match(/(?:^|,)i=(\d+)(?:,|$)/)?.[1]);
      assert.deepEqual([...deleteIds].sort(), [...ids].sort(), "Release must delete precisely its own uploaded image IDs");
      assert.deepEqual(preview.drainDeletes(), []);
      store.dispose();
      assert.deepEqual(store.previewSources(), []);
      assert.deepEqual(store.list(), []);
      assert.equal(store.snapshotReady(), undefined);
      preview.beginFrame();
      for (const entry of entries) {
        assert.deepEqual(preview.render(entry.id, 30, 2), []);
        assert.deepEqual(preview.renderStatic(entry.id, 30, 2), []);
      }
      preview.endFrame();
      benchmarks.push({ count, attachmentReadyMs, previewReadyMs, preparationCalls, inputPreparations,
        render: stats(renderTimes), staticRender: stats(staticTimes), renderCalls, firstUploads: firstUploads.length,
        repeatUploads, serializedUploadBytes, cacheLimitBytes: 32 * 1024 * 1024,
        rssBefore, rssReady, rssDisposed: process.memoryUsage().rss, disposeMs: performance.now() - disposeStarted,
        ownIdsDeleted: deleteIds.length, storeReleased: true, previewReleased: true });
      result.benchmarks = benchmarks;
    } finally { unsubscribe(); preview.dispose(); store.dispose(); }
  }
  // 真实公开ImageBudget的失败边界：不替换预算、不读取内部状态。
  const png = { mimeType: "image/png", data: readFileSync(files[0]!).toString("base64") };
  const budget = createImageBudget({ maxActive: 8, maxQueue: 8, maxPreparedBytes: 32 * 1024 * 1024 });
  try {
    await Promise.all(Array.from({ length: 8 }, (_, index) => budget.prepare(String(index), png)));
    await assert.rejects(budget.prepare("ninth", png), ImageBudgetError);
    budget.release("0");
    await budget.prepare("replacement", png);
    budget.reset();
    assert.throws(() => budget.view("replacement", { maxWidthCells: 30 }), ImageBudgetError);
    budget.dispose();
    await assert.rejects(budget.prepare("disposed", png), ImageBudgetError);
  } finally { budget.dispose(); }
  const byteBudget = createImageBudget({ maxPreparedBytes: 1 });
  try { await assert.rejects(byteBudget.prepare("over-byte-limit", png), ImageBudgetError); }
  finally { byteBudget.dispose(); }
  const empty = benchmarks[0]!;
  const renderLimit = empty.render.p95Ms * 5 + .5;
  const staticLimit = empty.staticRender.p95Ms * 5 + .5;
  const checks = {
    smallImageRenderRelative: benchmarks.every(row => row.render.p95Ms <= renderLimit),
    smallImageStaticRenderRelative: benchmarks.every(row => row.staticRender.p95Ms <= staticLimit),
    exactlyOnceUpload: benchmarks.every(row => row.firstUploads === row.count && row.repeatUploads === 0),
    noRenderPreparation: benchmarks.every(row => row.renderCalls.every(fn => fn.calls === 0)),
    cacheBudget: benchmarks.every(row => row.serializedUploadBytes <= row.cacheLimitBytes),
    publicBudgetCountByteAndReleaseBoundaries: true,
    release: benchmarks.every(row => row.storeReleased && row.previewReleased && row.ownIdsDeleted === row.count),
  };
  Object.assign(result, { benchmarks, checks, thresholds: { inheritedH6RenderFormula: "empty p95 * 5 + 0.5 ms", renderLimitMs: renderLimit,
    staticRenderLimitMs: staticLimit, rssThreshold: null, prepareLatencyThreshold: null },
    status: Object.values(checks).every(Boolean) ? "PASS" : "FAIL" });
} catch (error) {
  Object.assign(result, { error: error instanceof Error ? error.stack : String(error) });
} finally {
  await post("Profiler.stopPreciseCoverage");
  inspector.disconnect();
}
console.log(JSON.stringify(result, null, 2));
if (result.status !== "PASS") process.exitCode = 1;
