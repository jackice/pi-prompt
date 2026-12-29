import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareVideoContactSheet } from "../src/attachments/video.ts";
import { resizeImage, convertToPng } from "@earendil-works/pi-coding-agent";

// 仅生成固定小夹具；故意不接受用户媒体路径，不运行真实模型或宿主会话。
const fixtureId = process.argv[2] ?? "short";
if (!["short", "hfr", "faults"].includes(fixtureId)) throw new Error("用法：node --import tsx scripts/media-h0-video.ts short|hfr|faults [1至20]");
const iterations = Number(process.argv[3] ?? 3);
if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 20) throw new Error("采样次数必须为1至20");
const root = new URL("../", import.meta.url);
const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
const probeAbort = new AbortController();
const cancelProbe = () => probeAbort.abort(new Error("探针已取消"));
process.once("SIGINT", cancelProbe);
process.once("SIGTERM", cancelProbe);
const originalSpawn = childProcess.spawn;
const originalSpawnSync = childProcess.spawnSync;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const textCommand = (command: string, args: string[]) => {
  const result = originalSpawnSync(command, args, { encoding: "utf8", timeout: 3000, killSignal: "SIGKILL" });
  if (result.status !== 0) throw new Error(`工具失败：${command}`);
  return result.stdout.trim();
};
const toolRows: { phase: string; startMs: number; durationMs?: number; exitCode?: number | null; closeSignal?: NodeJS.Signals | null; stdoutBytes: number; sampledPeakRssKiB: number; samples: number }[] = [];
const live = new Map<number, typeof toolRows[number]>();
let phase = "setup";
let origin = performance.now();
let peakChildren = 0;
let parentPeakRssBytes = process.memoryUsage().rss;
let childSumPeakRssKiB = 0;
let combinedPeakRssBytes = parentPeakRssBytes;
let sampleCount = 0;
const pendingCloses = new Set<Promise<void>>();
// 不保存 args、stderr、绝对路径或载荷；close 事件负责等待，不以资源采样判断任务结束。
childProcess.spawn = ((...args: Parameters<typeof originalSpawn>) => {
  const child = originalSpawn(...args);
  const row = { phase, startMs: performance.now() - origin, stdoutBytes: 0, sampledPeakRssKiB: 0, samples: 0 } as typeof toolRows[number];
  toolRows.push(row);
  if (child.pid) live.set(child.pid, row);
  peakChildren = Math.max(peakChildren, live.size);
  child.stdout?.on("data", (bytes: Buffer) => { row.stdoutBytes += bytes.length; });
  const closed = Promise.withResolvers<void>();
  pendingCloses.add(closed.promise);
  child.once("close", (code, signal) => {
    row.durationMs = performance.now() - origin - row.startMs;
    row.exitCode = code;
    row.closeSignal = signal;
    if (child.pid) live.delete(child.pid);
    pendingCloses.delete(closed.promise);
    closed.resolve();
  });
  return child;
}) as typeof originalSpawn;
syncBuiltinESMExports();
const sample = () => {
  const parentRssBytes = process.memoryUsage().rss;
  parentPeakRssBytes = Math.max(parentPeakRssBytes, parentRssBytes);
  combinedPeakRssBytes = Math.max(combinedPeakRssBytes, parentRssBytes);
  sampleCount++;
  if (!live.size) return;
  // 只读取本脚本所启动的精确 PID；25ms 离散采样不是 RSS/线程的真实高水位。
  const result = originalSpawnSync("/bin/ps", ["-o", "pid=,rss=", "-p", [...live.keys()].join(",")], { encoding: "utf8", timeout: 1000, killSignal: "SIGKILL" });
  let sum = 0;
  for (const line of result.stdout?.trim().split("\n") ?? []) {
    const [pid, rss] = line.trim().split(/\s+/).map(Number);
    const row = live.get(pid!);
    if (!row || !Number.isFinite(rss)) continue;
    row.sampledPeakRssKiB = Math.max(row.sampledPeakRssKiB, rss!);
    row.samples++;
    sum += rss!;
  }
  childSumPeakRssKiB = Math.max(childSumPeakRssKiB, sum);
  combinedPeakRssBytes = Math.max(combinedPeakRssBytes, parentRssBytes + sum * 1024);
};
// 每次调用都有独立超时；失败/取消先TERM，100ms后KILL，close后才settle。
const run = async (command: string, args: string[], options: { signal?: AbortSignal; timeoutMs?: number; onStdout?: () => void } = {}) => {
  const signal = AbortSignal.any([probeAbort.signal, ...(options.signal ? [options.signal] : [])]);
  if (signal.aborted) throw new Error("探针工具已取消");
  const child = childProcess.spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], shell: false, detached: process.platform !== "win32" });
  const chunks: Buffer[] = [];
  let bytes = 0;
  let stderrBytes = 0;
  let failure: Error | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  const kill = (signal: NodeJS.Signals) => {
    if (process.platform === "win32" || !child.pid) child.kill(signal);
    else {
      try { process.kill(-child.pid, signal); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
  };
  const terminate = (error: Error) => {
    if (failure) return;
    failure = error;
    kill("SIGTERM");
    killTimer = setTimeout(() => kill("SIGKILL"), 100);
  };
  const abort = () => terminate(new Error("探针工具已取消"));
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const timeout = setTimeout(() => terminate(new Error("探针工具超时")), options.timeoutMs ?? 3000);
  child.stdout.on("data", (chunk: Buffer) => {
    if (failure) return;
    bytes += chunk.length;
    if (bytes > 256 * 1024) terminate(new Error("探针工具输出超限"));
    else {
      chunks.push(chunk);
      options.onStdout?.();
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBytes += chunk.length;
    if (stderrBytes > 64 * 1024) terminate(new Error("探针工具诊断输出超限"));
    // 丢弃stderr，不把源路径/内容写入错误或证据。
  });
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  child.once("error", () => { failure ??= new Error("无法启动探针工具"); });
  child.once("close", code => {
    clearTimeout(timeout);
    clearTimeout(killTimer);
    signal.removeEventListener("abort", abort);
    if (failure) reject(failure);
    else if (code !== 0) reject(new Error("合成夹具工具失败"));
    else resolve();
  });
  await promise;
  return Buffer.concat(chunks, bytes);
};
const runSeekWorkers = async (workers: number, frameCount: number, extract: (index: number, signal: AbortSignal) => Promise<unknown>) => {
  const controller = new AbortController();
  const signal = AbortSignal.any([probeAbort.signal, controller.signal]);
  let next = 0;
  const results = await Promise.allSettled(Array.from({ length: workers }, async () => {
    try {
      while (next < frameCount) {
        signal.throwIfAborted();
        const index = next++;
        await extract(index, signal);
      }
    } catch (error) {
      controller.abort(error);
      throw error;
    }
  }));
  if (results.some(result => result.status === "rejected")) throw controller.signal.reason;
};
// 故障自检只运行固定 Node 子程序，不接受任意命令、用户路径或媒体。
const checkFaults = async (directory: string) => {
  const checks: { name: string; durationMs: number; closedChildren: number }[] = [];
  const check = async (name: string, expected: string, operation: () => Promise<unknown>) => {
    const before = toolRows.length;
    const start = performance.now();
    await assert.rejects(operation, error => error instanceof Error && error.message === expected);
    assert.equal(live.size, 0, `${name}: 拒绝时仍有子进程`);
    assert.ok(toolRows.slice(before).every(row => row.durationMs !== undefined), `${name}: 未等待close`);
    assert.ok(performance.now() - start < 2000, `${name}: 超过2秒`);
    checks.push({ name, durationMs: performance.now() - start, closedChildren: toolRows.length - before });
  };
  phase = "fault-exit";
  await check("nonzero-exit", "合成夹具工具失败", () => run(process.execPath, ["-e", "process.exit(23)"]));
  phase = "fault-spawn";
  await check("spawn-error", "无法启动探针工具", () => run(join(directory, "missing-tool"), []));
  phase = "fault-timeout";
  await check("timeout-SIGKILL", "探针工具超时", () => run(process.execPath, ["-e", 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'], { timeoutMs: 200 }));
  phase = "fault-abort";
  const controller = new AbortController();
  await check("abort-SIGKILL", "探针工具已取消", () => run(process.execPath, ["-e", 'process.on("SIGTERM",()=>{});process.stdout.write("ready");setInterval(()=>{},1000)'], { signal: controller.signal, onStdout: () => controller.abort() }));
  assert.ok(toolRows.filter(row => row.phase === "fault-timeout" || row.phase === "fault-abort").every(row => row.closeSignal === "SIGKILL"), "忽略SIGTERM的工具必须升级到SIGKILL");
  phase = "fault-already-aborted";
  await check("already-aborted-no-spawn", "探针工具已取消", () => run(process.execPath, ["-e", "process.exit(0)"], { signal: controller.signal }));
  assert.equal(toolRows.filter(row => row.phase === "fault-already-aborted").length, 0, "已取消时不得启动工具");
  phase = "fault-output-limit";
  await check("stdout-limit", "探针工具输出超限", () => run(process.execPath, ["-e", "process.stdout.write(Buffer.alloc(256*1024+1));setInterval(()=>{},1000)"]));
  phase = "fault-stderr-limit";
  await check("stderr-limit", "探针工具诊断输出超限", () => run(process.execPath, ["-e", "process.stderr.write(Buffer.alloc(64*1024+1));setInterval(()=>{},1000)"]));
  phase = "fault-seek-workers";
  let ready = 0;
  const started = Promise.withResolvers<void>();
  const readinessTimeout = setTimeout(() => started.reject(new Error("故障worker就绪超时")), 1000);
  try {
    await check("seek-failure-cancels-all-before-cleanup", "合成夹具工具失败", () => runSeekWorkers(3, 6, async (index, signal) => {
      if (index === 0) {
        await started.promise;
        return run(process.execPath, ["-e", "process.exit(23)"], { signal });
      }
      return run(process.execPath, ["-e", 'process.on("SIGTERM",()=>{});process.stdout.write("ready");setInterval(()=>{},1000)'], { signal, onStdout: () => { if (++ready === 2) started.resolve(); } });
    }));
  } finally {
    clearTimeout(readinessTimeout);
  }
  assert.equal(ready, 2, "故障发生前必须有两个活动worker");
  assert.equal(toolRows.filter(row => row.phase === "fault-seek-workers").length, 3, "首个失败后不得继续启动剩余帧");
  assert.equal(toolRows.filter(row => row.phase === "fault-seek-workers" && row.closeSignal === "SIGKILL").length, 2, "必须取消两个忽略TERM的worker");
  phase = "fault-parent-only-rss";
  sample();
  assert.ok(combinedPeakRssBytes >= parentPeakRssBytes, "combined RSS必须包含无媒体子进程的父进程样本");
  return { checks, parentOnlyRssIncluded: true };
};
const directory = await mkdtemp(join(tmpdir(), "pi-h0-video-"));
let timer: NodeJS.Timeout | undefined;
let result: Record<string, unknown>;
let cleanup: { allChildrenClosedBeforeRemoval: boolean; directoryRemoved: boolean };
try {
  await chmod(directory, 0o700);
  if (fixtureId === "faults") {
    result = { faultChecks: "PASS", h0PerformanceGate: "NOT_RUN", scope: "probe-only-fault-checks-not-production-cancellation-gate", ...(await checkFaults(directory)) };
  } else {
  const ffmpeg = textCommand("/usr/bin/which", ["ffmpeg"]);
  const ffprobe = textCommand("/usr/bin/which", ["ffprobe"]);
  const recipe = fixtureId === "short"
    ? ["testsrc2=s=96x64:r=12:d=0.6", "mpeg4", "12"]
    : ["testsrc2=s=320x180:r=60:d=2", "libx264", "120"];
  const media = join(directory, "synthetic.mp4");
  await run(ffmpeg, ["-nostdin", "-v", "error", "-f", "lavfi", "-i", recipe[0]!, "-an", "-c:v", recipe[1]!, "-threads", "1", "-g", recipe[2]!, "-pix_fmt", "yuv420p", "-y", media]);
  const fixtureSha256 = digest(await readFile(media));
  const metadata = JSON.parse((await run(ffprobe, ["-v", "error", "-show_entries", "format=duration,size:stream=codec_name,width,height,r_frame_rate,nb_frames", "-of", "json", media])).toString());
  const keyframes = JSON.parse((await run(ffprobe, ["-v", "error", "-skip_frame", "nokey", "-select_streams", "v:0", "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", media])).toString());
  const options = { enabled: true, ffmpegPath: ffmpeg, ffprobePath: ffprobe, frameCount: 6, columns: 3, cellWidth: 320, cellHeight: 180, maxDurationSeconds: 1800, maxFileBytes: 1024 ** 3, timeoutMs: 5000 };
  toolRows.length = 0;
  origin = performance.now();
  timer = setInterval(sample, 25);
  const samples = [];
  for (let index = 0; index < iterations; index++) {
    phase = `production-${index}`;
    const toolStart = toolRows.length;
    const start = performance.now();
    probeAbort.signal.throwIfAborted();
    const prepared = await prepareVideoContactSheet(media, probeAbort.signal, options);
    const readyMs = performance.now() - start;
    const tools = toolRows.slice(toolStart);
    if (prepared.width !== 960 || prepared.height !== 360 || prepared.video?.frameCount !== 6) throw new Error("生产输出几何不符合默认配置");
    // 与生产 preview 相同的两次公开 API；不是 budget.prepare，也不是终端首次可见。
    const previewStart = performance.now();
    const resized = await resizeImage(Buffer.from(prepared.imageData, "base64"), prepared.mimeType, { maxWidth: 384, maxHeight: 160, maxBytes: 1024 * 1024 });
    if (!resized) throw new Error("预览规范化失败");
    const resizedAt = performance.now();
    const png = await convertToPng(resized.data, resized.mimeType);
    if (!png) throw new Error("预览转换失败");
    samples.push({ index, cacheClass: index === 0 ? "first-call-fixture-already-read-not-cold" : "same-process-reuse-not-controlled-hot", readyMs,
      probeMs: tools[0]?.durationMs, sequentialExtractMs: tools[1]?.durationMs, tileMs: tools[2]?.durationMs,
      nonSubprocessMs: readyMs - tools.reduce((sum, row) => sum + (row.durationMs ?? 0), 0),
      previewResizeMs: resizedAt - previewStart, previewConvertMs: performance.now() - resizedAt,
      output: { mimeType: prepared.mimeType, width: prepared.width, height: prepared.height, frames: prepared.video.frameCount, bytes: Buffer.byteLength(prepared.imageData, "base64"), sha256: digest(Buffer.from(prepared.imageData, "base64")) },
      preview: { width: resized.width, height: resized.height, mimeType: png.mimeType } });
  }
  // 抽帧阶段探针：仅比较进程预算，不是候选实现或固定 OMP 的完整计时。
  const seekStageSamples = [];
  const duration = Number(metadata.format.duration);
  for (const budget of [{ workers: 3, threads: 1 }, { workers: 6, threads: 0 }]) {
    const start = performance.now();
    phase = `seek-only-${budget.workers}x${budget.threads || "auto"}`;
    await runSeekWorkers(budget.workers, 6, (i, signal) =>
      run(ffmpeg, ["-nostdin", "-v", "error", ...(budget.threads ? ["-threads", "1", "-filter_threads", "1"] : []), "-ss", String(duration * (i + 0.5) / 6), "-i", media, "-map", "0:0", "-frames:v", "1", "-vf", "scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2", ...(budget.threads ? ["-threads", "1"] : []), "-y", join(directory, `thumb-${budget.workers}-${i}.png`)], { signal }));
    seekStageSamples.push({ ...budget, durationMs: performance.now() - start, samples: 1, scope: "extraction-only-no-tile-no-normalization-not-OMP" });
  }
  sample();
  clearInterval(timer);
  timer = undefined;
  const dependency = JSON.parse(await readFile(new URL("node_modules/@earendil-works/pi-coding-agent/package.json", root), "utf8"));
  const readyTimes = samples.map(sample => sample.readyMs).sort((left, right) => left - right);
  const summary = {
    sampleCount: samples.length,
    percentileMethod: "nearest-rank",
    cacheClass: "same-process-fixture-already-read-not-controlled-cold-hot",
    readyP50Ms: readyTimes[Math.ceil(samples.length * 0.5) - 1],
    readyP95Ms: samples.length >= 20 ? readyTimes[Math.ceil(samples.length * 0.95) - 1] : null,
    allMediaProcessesClosed: live.size === 0 && toolRows.every(row => row.durationMs !== undefined),
  };
  result = {
    status: "NOT_RUN", statusReason: "H0-P完整性能门禁未运行；仅完成合成秒级探针",
    command: `node --import tsx scripts/media-h0-video.ts ${fixtureId} ${iterations}`,
    sourceHead: textCommand("git", ["-C", root.pathname, "rev-parse", "HEAD"]),
    sourceSha256: Object.fromEntries(await Promise.all(["src/attachments/video.ts", "src/attachments/input.ts", "src/attachments/preview.ts", "scripts/media-h0-video.ts"].map(async path => [path, digest(await readFile(new URL(path, root)))]))),
    environment: { node: process.version, arch: process.arch, platform: process.platform, cpu: textCommand("/usr/sbin/sysctl", ["-n", "machdep.cpu.brand_string"]), ffmpeg: textCommand(ffmpeg, ["-version"]).split("\n")[0], ffprobe: textCommand(ffprobe, ["-version"]).split("\n")[0], localNormalizationDependency: dependency.version, actualHostPiVersion: "NOT_RUN_IN_THIS_PROBE" },
    fixture: { id: fixtureId, kind: "synthetic-not-user-recording", recipe, sha256: fixtureSha256, metadata, keyframes, generationThreads: 1 },
    options: { ...options, ffmpegPath: "ffmpeg-on-PATH", ffprobePath: "ffprobe-on-PATH" }, summary, samples, seekStageSamples, toolRows,
    resources: { intervalMs: 25, sampleCount, peakChildren, parentPeakRssBytes, childSumPeakRssKiB, combinedPeakRssBytes, threadMeasurement: "UNSUPPORTED: macOS ps 不支持 thcount；未将缺失列当成0线程", note: "父进程每次均采样（含无媒体子进程阶段），同期精确子PID RSS求和；离散下界而非真实峰值；ps采样扰动计时；未测线程峰值；主进程RSS含图片worker" },
    limits: [`${iterations}次源码生产准备和每预算1次抽帧阶段，不代表真实宿主冷热矩阵`, "夹具已被生成/散列/探测；没有受控冷缓存", "本地源码依赖1.7.0不等于真实Pi1.9.1", "没有固定OMP端到端实跑；seek-only不是OMP结果", "nonSubprocessMs含文件身份检查/写盘/官方模型规范化/清理，不能单独归因解码", "没有状态反馈/真实输入事件延迟/终端可见时间/候选端到端测量", "不接受用户路径，不保留媒体/图片/base64/子进程stderr"]
  };
  }
} finally {
  clearInterval(timer);
  probeAbort.abort();
  await Promise.allSettled([...pendingCloses]);
  childProcess.spawn = originalSpawn;
  syncBuiltinESMExports();
  process.removeListener("SIGINT", cancelProbe);
  process.removeListener("SIGTERM", cancelProbe);
  assert.equal(live.size, 0, "清理目录前仍有媒体子进程");
  await rm(directory, { recursive: true, force: true });
  cleanup = { allChildrenClosedBeforeRemoval: true, directoryRemoved: true };
}
const evidence = `docs/evidence/media-integration/h0-p-${fixtureId}-${iterations}-${runId}.json`;
const identity = {
  schemaVersion: 2, runId, recordedAt: new Date().toISOString(),
  command: `node --import tsx scripts/media-h0-video.ts ${fixtureId} ${iterations}`,
  probeSourceSha256: digest(await readFile(new URL("scripts/media-h0-video.ts", root))),
};
await writeFile(new URL(evidence, root), JSON.stringify({ ...result, ...identity, cleanup, liveChildrenAtEnd: live.size, toolRows }, null, 2) + "\n", { flag: "wx" });
console.log(JSON.stringify({ evidence, ...identity, cleanup, liveChildrenAtEnd: live.size, summary: result.summary, checks: result.checks, parentOnlyRssIncluded: result.parentOnlyRssIncluded }));
