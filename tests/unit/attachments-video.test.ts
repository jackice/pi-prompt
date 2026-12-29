import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { chmod, copyFile, mkdtemp, readFile, rm, stat, watch, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resizeImage } from "@earendil-works/pi-coding-agent";

import * as video from "../../src/attachments/video.ts";
const defaults = {
  enabled: true, ffmpegPath: "/opt/homebrew/bin/ffmpeg", ffprobePath: "/opt/homebrew/bin/ffprobe",
  frameCount: 6, columns: 3, cellWidth: 320, cellHeight: 180,
  maxDurationSeconds: 1800, maxFileBytes: 1024 ** 3, timeoutMs: 5000,
};
function run(executable: string, args: string[]): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const child = spawn(executable, args, { stdio: ["ignore", "ignore", "pipe"] });
  let error = "";
  child.stderr.on("data", chunk => { error += chunk; });
  child.on("error", reject);
  child.on("close", code => code === 0 ? resolve() : reject(new Error(error)));
  return promise;
}
async function bounded<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error("子进程回归等待超时")), milliseconds);
  try { return await Promise.race([promise, deadline.promise]); }
  finally { clearTimeout(timer); }
}

async function prepare(path: string, options = {}, signal = new AbortController().signal) {
  expect(video?.prepareVideoContactSheet, "视频准备实现必须存在").toBeTypeOf("function");
  return video!.prepareVideoContactSheet(path, signal, { ...defaults, ...options });
}

describe("video contact sheet", () => {
  let directory: string;
  let movie: string;
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "pi-video-test-"));
    movie = join(directory, "短片 ' ; $(touch forbidden).mp4");
    await run(defaults.ffmpegPath, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=96x64:r=12:d=0.6", "-an", "-c:v", "mpeg4", "-y", movie]);
  });
  afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

  it("仅按明确扩展名候选分流，不接受网络URL", () => {
    expect(video?.isVideoPath, "视频候选识别必须存在").toBeTypeOf("function");
    for (const name of ["a.MP4", "a.mov", "a.webm", "a.mkv", "a.m4v", "a.wmv"]) expect(video!.isVideoPath(name)).toBe(true);
    for (const name of ["a.png", "a.mp4.txt", "https://example.test/a.mp4", "file:///a.mp4", "a.m3u8"]) expect(video!.isVideoPath(name)).toBe(false);
  });

  it("真实短MP4和特殊路径生成默认960×360单PNG与真实帧数metadata", async () => {
    const result = await prepare(movie);
    expect(result).toMatchObject({ kind: "video-contact-sheet", mimeType: "image/png", width: 960, height: 360, video: { frameCount: 5 } });
    expect(result.video!.durationSeconds).toBeGreaterThan(0);
    const decoded = await resizeImage(Buffer.from(result.imageData, "base64"), result.mimeType);
    expect(decoded).toMatchObject({ width: 960, height: 360 });
    expect(JSON.stringify(result)).not.toContain(directory);
  });

  it.each(["mov", "webm", "wmv"])("真实%s容器复用同一准备接口", async extension => {
    const path = join(directory, `clip.${extension}`);
    await run(defaults.ffmpegPath, ["-v", "error", "-i", movie, "-an", "-c:v", extension === "webm" ? "libvpx-vp9" : extension === "wmv" ? "wmv2" : "mpeg4", "-y", path]);
    expect(await prepare(path)).toMatchObject({ mimeType: "image/png", video: { frameCount: 5 } });
  });

  it("旋转metadata按显示方向letterbox，不拉伸", async () => {
    const base = join(directory, "red.mp4");
    const rotated = join(directory, "rotated.mp4");
    await run(defaults.ffmpegPath, ["-v", "error", "-f", "lavfi", "-i", "color=red:s=96x48:r=12:d=0.6", "-c:v", "mpeg4", "-y", base]);
    await run(defaults.ffmpegPath, ["-v", "error", "-display_rotation", "90", "-i", base, "-c", "copy", "-y", rotated]);
    const result = await prepare(rotated, { frameCount: 1, columns: 1 });
    const png = join(directory, "rotation.png");
    const raw = join(directory, "rotation.rgb");
    await writeFile(png, Buffer.from(result.imageData, "base64"));
    await run(defaults.ffmpegPath, ["-v", "error", "-i", png, "-pix_fmt", "rgb24", "-f", "rawvideo", "-y", raw]);
    const pixels = await readFile(raw);
    const red = (x: number, y: number) => pixels[(y * 320 + x) * 3]!;
    expect(red(10, 90)).toBeLessThan(10);
    expect(red(160, 10)).toBeGreaterThan(200);
    expect(red(160, 170)).toBeGreaterThan(200);
  });

  it("短VFR按内点时间均匀选择不同解码帧而不从零时刻取帧", async () => {
    const path = join(directory, "vfr.mp4");
    await run(defaults.ffmpegPath, ["-v", "error", "-f", "lavfi", "-i", "nullsrc=s=64x64:r=20:d=1,geq=lum='16+N*8':cb=128:cr=128", "-vf", "select='if(lt(t,0.5),1,not(mod(n,2)))'", "-fps_mode", "vfr", "-c:v", "mpeg4", "-y", path]);
    const result = await prepare(path);
    expect(result).toMatchObject({ video: { frameCount: 6 } });
    const png = join(directory, "vfr-sheet.png");
    const rgb = join(directory, "vfr-sheet.rgb");
    await writeFile(png, Buffer.from(result.imageData, "base64"));
    await run(defaults.ffmpegPath, ["-v", "error", "-i", png, "-pix_fmt", "rgb24", "-f", "rawvideo", "-y", rgb]);
    const pixels = await readFile(rgb);
    // 每帧亮度递增；中点采样不要求各格内容唯一。
    expect(pixels[(90 * 960 + 160) * 3]).toBeGreaterThan(0);
    expect(pixels[(270 * 960 + 800) * 3]).toBeGreaterThan(150);
  });

  it("中点之后无可解码帧时明确失败，不复制前帧填充", async () => {
    const path = join(directory, "one-frame.mp4");
    await run(defaults.ffmpegPath, ["-v", "error", "-f", "lavfi", "-i", "color=red:s=32x32:r=1:d=0.1", "-c:v", "mpeg4", "-y", path]);
    await expect(prepare(path, { frameCount: 1, columns: 1 })).rejects.toMatchObject({ code: "VIDEO_INSUFFICIENT_FRAMES" });
  });

  it("极端宽高比仍产生有界完整PNG", async () => {
    const path = join(directory, "thin.mp4");
    await run(defaults.ffmpegPath, ["-v", "error", "-f", "lavfi", "-i", "color=red:s=1024x2:r=12:d=0.6", "-c:v", "mpeg4", "-y", path]);
    expect(await prepare(path)).toMatchObject({ width: 960, height: 360, mimeType: "image/png" });
  });

  it("拒绝audio-only、损坏和playlist，不泄露输入路径", async () => {
    const audio = join(directory, "audio.mp4");
    await run(defaults.ffmpegPath, ["-v", "error", "-f", "lavfi", "-i", "sine=duration=0.1", "-c:a", "aac", "-y", audio]);
    const broken = join(directory, "broken.mp4");
    const playlist = join(directory, "playlist.mp4");
    await writeFile(broken, "invalid");
    await writeFile(playlist, "#EXTM3U\nhttp://127.0.0.1:9/secret.ts\n");
    for (const path of [audio, broken, playlist]) {
      const error = await prepare(path).catch(error => error);
      expect(error.code).toBe("VIDEO_INVALID");
      expect(error.message).not.toContain(directory);
      expect(error.message).not.toContain("127.0.0.1");
    }
  });

  it("真实stat拒绝目录、超限、缺失文件与超时长", async () => {
    await expect(prepare(directory)).rejects.toMatchObject({ code: "ATTACHMENT_NOT_FILE" });
    await expect(prepare(movie, { maxFileBytes: 1 })).rejects.toMatchObject({ code: "ATTACHMENT_TOO_LARGE" });
    await expect(prepare(join(directory, "missing.mp4"))).rejects.toMatchObject({ code: "ATTACHMENT_READ_FAILED" });
    await expect(prepare(movie, { maxDurationSeconds: 0.1 })).rejects.toMatchObject({ code: "VIDEO_LIMIT" });
  });

  it("禁用时不启动工具，并校验缺工具、非文件、非可执行及控制字符路径", async () => {
    await expect(prepare(movie, { enabled: false, ffmpegPath: "/missing" })).rejects.toMatchObject({ code: "VIDEO_DISABLED" });
    const noExec = join(directory, "no-exec"); await writeFile(noExec, "text"); await chmod(noExec, 0o600);
    for (const ffmpegPath of ["/missing/ffmpeg", directory, noExec, "ffmpeg\n"]) {
      await expect(prepare(movie, { ffmpegPath })).rejects.toMatchObject({ code: "VIDEO_TOOL_MISSING" });
    }
  });

  it("拒绝无法在H2内保持PNG原几何的配置", async () => {
    for (const options of [{ cellWidth: 640, columns: 4, frameCount: 4 }, { frameCount: 0 }, { columns: 0 }, { cellHeight: Infinity }]) {
      await expect(prepare(movie, options)).rejects.toMatchObject({ code: "VIDEO_LIMIT" });
    }
  });

  async function fakeTool(name: string, source: string) {
    const path = join(directory, name);
    await writeFile(path, `#!${process.execPath}\n${source}`); await chmod(path, 0o700);
    return path;
  }
  it.each(["0", "NaN", "Infinity"])("probe的非法duration %s不进入解码", async duration => {
    const ffprobePath = await fakeTool(`probe-${duration}`, `process.stdout.write(JSON.stringify({format:{duration:${JSON.stringify(duration)}},streams:[{index:0,codec_type:'video',width:96,height:64}]}));`);
    await expect(prepare(movie, { ffprobePath })).rejects.toMatchObject({ code: "VIDEO_LIMIT" });
  });
  it("probe像素限制在解码前拒绝", async () => {
    const ffprobePath = await fakeTool("oversized-probe", "process.stdout.write(JSON.stringify({format:{duration:'1'},streams:[{index:0,codec_type:'video',width:8192,height:8192}]}));");
    await expect(prepare(movie, { ffprobePath })).rejects.toMatchObject({ code: "VIDEO_LIMIT" });
  });

  it.each(["timeout", "abort"])("%s后强杀忽略SIGTERM的真实子进程，await close并清理临时目录", async mode => {
    const pidFile = join(directory, `pid-${mode}`);
    const slow = await fakeTool(`slow-${mode}`, `process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync(${JSON.stringify(pidFile)},JSON.stringify({pid:process.pid,directory:process.cwd()})); setInterval(()=>{},100);`);
    const controller = new AbortController();
    // 真实进程必须经历平台SIGTERM/SIGKILL与close；fake timers无法验证内核进程退出。
    const watcherAbort = new AbortController();
    const watcher = watch(directory, { signal: watcherAbort.signal });
    const ffprobePath = await fakeTool(`quick-probe-${mode}`, "process.stdout.write(JSON.stringify({format:{duration:'1'},streams:[{index:0,codec_type:'video',width:96,height:64}]}));");
    const pending = prepare(movie, { ffprobePath, ffmpegPath: slow, timeoutMs: 3000 }, controller.signal);
    // 先订阅拒绝，避免等待ready事件期间触发未处理拒绝。
    const settled = pending.catch(error => error);
    void settled.then(() => watcherAbort.abort());
    try {
      try {
        for await (const event of watcher) {
          if (event.filename !== `pid-${mode}`) continue;
          const active = JSON.parse(await readFile(pidFile, "utf8"));
          expect((await stat(active.directory)).mode & 0o777).toBe(0o700);
          if (mode === "abort") controller.abort();
          break;
        }
      } catch (error) {
        if (!watcherAbort.signal.aborted || !(error instanceof Error) || error.name !== "AbortError") throw error;
      }
      expect(await settled).toMatchObject({ code: mode === "timeout" ? "VIDEO_TIMEOUT" : "ATTACHMENT_ABORTED" });
      const child = JSON.parse(await readFile(pidFile, "utf8"));
      expect(() => process.kill(child.pid, 0)).toThrow();
      await expect(stat(child.directory)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { controller.abort(); watcherAbort.abort(); await settled; await watcher.return?.(); }
  });

  it("一个采样点正常无帧时按原索引拼接其余小图并报告真实帧数", async () => {
    const trace = join(directory, "partial-frames.jsonl");
    const wrapped = await fakeTool("partial-ffmpeg", `
      const fs=require('node:fs');
      const args=process.argv.slice(2);
      fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(args)+'\\n');
      const seek=args.indexOf('-ss');
      if(seek>=0 && Math.abs(Number(args[seek+1])-0.25)<0.00001) process.exit(0);
      const child=require('node:child_process').spawnSync(${JSON.stringify(defaults.ffmpegPath)},args,{stdio:'inherit'});
      process.exit(child.status??1);
    `);
    const source = join(directory, "partial-source.mp4");
    await run(defaults.ffmpegPath, ["-v", "error", "-f", "lavfi", "-i", "nullsrc=s=96x64:r=30:d=1,geq=lum='20+N*6':cb=128:cr=128", "-c:v", "mpeg4", "-y", source]);
    const result = await prepare(source, { ffmpegPath: wrapped });
    expect(result).toMatchObject({ width: 960, height: 360, video: { frameCount: 5 } });
    const calls: string[][] = (await readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const extracts = calls.filter(args => args.includes("-ss"));
    expect(extracts).toHaveLength(6);
    const times = extracts.map(args => Number(args[args.indexOf("-ss") + 1])).sort((a, b) => a - b);
    for (let index = 0; index < times.length; index++) {
      expect(times[index]).toBeCloseTo((index + 0.5) / 6, 6);
    }
    for (const args of extracts) {
      expect(args.indexOf("-ss")).toBeLessThan(args.indexOf("-i"));
      expect(args[args.indexOf("-map") + 1]).toBe("0:0");
    }
    const tile = calls.find(args => args.includes("-filter_complex"))!;
    const inputs = tile.flatMap((arg, index) => arg === "-i" ? [tile[index + 1]!] : []);
    expect(inputs.map(path => path.split("/").at(-1))).toEqual(["thumb-0.png", "thumb-2.png", "thumb-3.png", "thumb-4.png", "thumb-5.png"]);
    const sheet = join(directory, "partial.png");
    const raw = join(directory, "partial.rgb");
    await writeFile(sheet, Buffer.from(result.imageData, "base64"));
    await run(defaults.ffmpegPath, ["-v", "error", "-i", sheet, "-pix_fmt", "rgb24", "-f", "rawvideo", "-y", raw]);
    const pixels = await readFile(raw);
    const brightness = [0, 1, 2, 3, 4].map(index => {
      const x = (index % 3) * 320 + 160;
      const y = Math.floor(index / 3) * 180 + 90;
      return pixels[(y * 960 + x) * 3]!;
    });
    expect(brightness[0]).toBeGreaterThan(0);
    for (let index = 1; index < brightness.length; index++) {
      expect(brightness[index]! - brightness[index - 1]!).toBeGreaterThan(15);
    }
    expect([...pixels.subarray((270 * 960 + 800) * 3, (270 * 960 + 800) * 3 + 3)]).toEqual([0, 0, 0]);
  });

  it("正常六次抽帧的活动worker高水位不超过三", async () => {
    const trace = join(directory, "concurrency.jsonl");
    const wrapped = await fakeTool("bounded-ffmpeg", `
      const fs=require('node:fs'),args=process.argv.slice(2);
      const extracting=args.includes('-ss');
      const record=event=>fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify({event,pid:process.pid})+'\\n');
      if(extracting)record('start');
      const child=require('node:child_process').spawnSync(${JSON.stringify(defaults.ffmpegPath)},args,{stdio:'inherit'});
      if(extracting)record('end');
      process.exit(child.status??1);
    `);
    await prepare(movie, { ffmpegPath: wrapped });
    const events: Array<{ event: string; pid: number }> = (await readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const active = new Set<number>();
    let maximum = 0;
    let started = 0;
    for (const event of events) {
      if (event.event === "start") {
        expect(active.has(event.pid)).toBe(false);
        active.add(event.pid); started++;
        maximum = Math.max(maximum, active.size);
      } else {
        expect(active.delete(event.pid)).toBe(true);
      }
    }
    expect(started).toBe(6);
    expect(active.size).toBe(0);
    expect(maximum).toBeGreaterThan(0);
    expect(maximum).toBeLessThanOrEqual(3);
  });

  it.skipIf(process.platform === "win32")("包装器正常退出后清理仍持有管道的同组后代", async () => {
    const descendants = join(directory, "orphan-pids.jsonl");
    await writeFile(descendants, "");
    // 后代继承输出管道；若未清理，close不会发生，只能等总超时。
    const program = `process.on('SIGTERM',()=>{});require('node:fs').appendFileSync(${JSON.stringify(descendants)},process.pid+'\\n');process.send('ready');setInterval(()=>{},100);`;
    const wrapped = await fakeTool("orphan-wrapper", `const child=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(program)}],{stdio:['ignore','inherit','inherit','ipc']});child.once('message',()=>process.exit(0));`);
    try {
      await expect(bounded(prepare(movie, { ffmpegPath: wrapped, timeoutMs: 2000 }), 3500)).rejects.toMatchObject({ code: "VIDEO_INSUFFICIENT_FRAMES" });
      const pids = (await readFile(descendants, "utf8")).trim().split("\n").filter(Boolean).map(Number);
      expect(pids.length).toBe(6);
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      const pids = (await readFile(descendants, "utf8")).trim().split("\n").filter(Boolean).map(Number);
      for (const pid of pids) {
        try { process.kill(pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
    }
  });

  it.skipIf(process.platform === "win32")("后代组清理失败时有界返回错误并关闭管道", async () => {
    const descendants = join(directory, "blocked-group-pids.jsonl");
    await writeFile(descendants, "");
    const program = `process.on('SIGTERM',()=>{});process.send(process.pid);setInterval(()=>{},100);`;
    const wrapped = await fakeTool("blocked-group-wrapper", `const child=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(program)}],{stdio:['ignore','inherit','inherit','ipc']});child.once('message',descendant=>{require('node:fs').appendFileSync(${JSON.stringify(descendants)},descendant+'\\n');process.exit(0);});`);
    const originalKill = process.kill;
    const spy = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid < 0) throw Object.assign(new Error("kill EPERM"), { code: "EPERM", errno: -1, syscall: "kill" });
      return originalKill.call(process, pid, signal);
    }) as typeof process.kill);
    let pending: Promise<unknown> | undefined;
    try {
      pending = prepare(movie, { ffmpegPath: wrapped, frameCount: 1, columns: 1, timeoutMs: 2000 });
      await expect(bounded(pending, 3500)).rejects.toMatchObject({ code: "VIDEO_FAILED", message: "视频工具后代清理失败。" });
    } finally {
      spy.mockRestore();
      const pids = (await readFile(descendants, "utf8")).trim().split("\n").filter(Boolean).map(Number);
      for (const pid of pids) {
        try { process.kill(pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
      await pending?.catch(() => undefined);
    }
  });

  it("个别采样点抽帧非零退出时降级为其余有效帧", async () => {
    const broken = await fakeTool("partial-failed-extractor", `
      const args=process.argv.slice(2);
      const seek=args.indexOf('-ss');
      if(seek>=0 && Number(args[seek+1])>0.4) process.exit(23);
      const child=require('node:child_process').spawnSync(${JSON.stringify(defaults.ffmpegPath)},args,{stdio:'inherit'});
      process.exit(child.status??1);
    `);
    const result = await prepare(movie, { ffmpegPath: broken });
    expect(result).toMatchObject({ width: 960, height: 360, video: { frameCount: 4 } });
  });

  it("全部采样点抽帧非零退出时整体失败", async () => {
    const broken = await fakeTool("failed-extractor", `
      const args=process.argv.slice(2);
      const seek=args.indexOf('-ss');
      if(seek>=0) process.exit(23);
      const child=require('node:child_process').spawnSync(${JSON.stringify(defaults.ffmpegPath)},args,{stdio:'inherit'});
      process.exit(child.status??1);
    `);
    await expect(prepare(movie, { ffmpegPath: broken })).rejects.toMatchObject({ code: "VIDEO_FAILED" });
  });

  it.skipIf(process.platform === "win32")("全局诊断预算超限会取消其他活跃worker并回收全部PID", async () => {
    const starts = join(directory, "nonzero-starts.jsonl");
    const ready = join(directory, "nonzero-ready.jsonl");
    await writeFile(starts, "");
    await writeFile(ready, "");
    const descendantProgram = `process.on('SIGTERM',()=>{});process.send(process.pid);setInterval(()=>{},100);`;
    const wrapper = await fakeTool("nonzero-parallel", `const fs=require('node:fs');const cp=require('node:child_process');process.on('SIGTERM',()=>{});const child=cp.spawn(process.execPath,['-e',${JSON.stringify(descendantProgram)}],{stdio:['ignore','inherit','inherit','ipc']});const record=JSON.stringify({pid:process.pid,descendant:child.pid,directory:process.cwd()});fs.appendFileSync(${JSON.stringify(starts)},record+'\\n');child.once('message',()=>fs.appendFileSync(${JSON.stringify(ready)},record+'\\n'));const args=process.argv.slice(2);const seek=Number(args[args.indexOf('-ss')+1]);if(seek<0.1){const timer=setInterval(()=>{try{const s=fs.readFileSync(${JSON.stringify(starts)},'utf8').trim().split('\\n').filter(Boolean).length;const r=fs.readFileSync(${JSON.stringify(ready)},'utf8').trim().split('\\n').filter(Boolean).length;if(s>=3&&r>=3){clearInterval(timer);process.stderr.write('x'.repeat(70*1024));}}catch{}},10);}setInterval(()=>{},100);`);
    const ffprobePath = await fakeTool("nonzero-probe", "process.stdout.write(JSON.stringify({format:{duration:'1'},streams:[{index:0,codec_type:'video',width:96,height:64}]}));");
    const pending = prepare(movie, { ffprobePath, ffmpegPath: wrapper, timeoutMs: 5000 }).catch(error => error);
    try {
      expect(await bounded(pending, 8000)).toMatchObject({ code: "VIDEO_FAILED" });
      const recorded = (await readFile(starts, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { pid: number; descendant: number; directory: string });
      expect(recorded).toHaveLength(3);
      for (const child of recorded) {
        expect(() => process.kill(child.pid, 0)).toThrow();
        expect(() => process.kill(child.descendant, 0)).toThrow();
        await expect(stat(child.directory)).rejects.toMatchObject({ code: "ENOENT" });
      }
    } finally {
      const recorded = (await readFile(starts, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { pid: number; descendant: number });
      for (const child of recorded) {
        for (const pid of [child.pid, child.descendant]) {
          try { process.kill(pid, "SIGKILL"); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
        }
      }
      await pending;
    }
  }, 10000);

  it.skipIf(process.platform === "win32")("后代逃逸进程组并持有管道时仍有界失败并关闭管道", async () => {
    const escaped = join(directory, "escaped-pids.jsonl");
    await writeFile(escaped, "");
    const program = `require('node:fs').appendFileSync(${JSON.stringify(escaped)},process.pid+'\\n');process.on('SIGTERM',()=>{});setInterval(()=>{},100);`;
    const wrapped = await fakeTool("escaped-wrapper", `const cp=require('node:child_process');const child=cp.spawn(process.execPath,['-e',${JSON.stringify(program)}],{stdio:['ignore','inherit','inherit'],detached:true});child.unref();process.exit(0);`);
    try {
      await expect(bounded(prepare(movie, { ffmpegPath: wrapped, frameCount: 1, columns: 1, timeoutMs: 2000 }), 3500))
        .rejects.toMatchObject({ code: "VIDEO_FAILED" });
    } finally {
      const pids = (await readFile(escaped, "utf8")).trim().split("\n").filter(Boolean).map(Number);
      for (const pid of pids) {
        try { process.kill(pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
    }
  });

  it.skipIf(process.platform === "win32").each(["abort", "timeout"])("三个worker就绪后%s会回收全部进程且不派发剩余帧", async mode => {
    // 子进程持续存活供内核信号验证；以PID就绪事件取消，fake timers不能控制子进程退出。
    const starts = join(directory, "worker-starts.jsonl");
    const ready = join(directory, "worker-ready.jsonl");
    await writeFile(starts, "");
    await writeFile(ready, "");
    const descendantProgram = `process.on('SIGTERM',()=>{});process.send(process.pid);setInterval(()=>{},100);`;
    const slow = await fakeTool("parallel-slow", `process.on('SIGTERM',()=>{});const fs=require('node:fs');const child=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendantProgram)}],{stdio:['ignore','inherit','inherit','ipc']});const record=JSON.stringify({pid:process.pid,descendant:child.pid,directory:process.cwd()})+'\\n';fs.appendFileSync(${JSON.stringify(starts)},record);child.once('message',()=>fs.appendFileSync(${JSON.stringify(ready)},record));setInterval(()=>{},100);`);
    const ffprobePath = await fakeTool("parallel-probe", "process.stdout.write(JSON.stringify({format:{duration:'1'},streams:[{index:0,codec_type:'video',width:96,height:64}]}));");
    const controller = new AbortController();
    const watching = new AbortController();
    const watcher = watch(directory, { signal: watching.signal });
    const settled = prepare(movie, { ffprobePath, ffmpegPath: slow, timeoutMs: mode === "abort" ? 10000 : 3000 }, controller.signal).catch(error => error);
    void settled.then(() => watching.abort());
    let active: Array<{ pid: number; descendant: number; directory: string }> = [];
    try {
      try {
        for await (const event of watcher) {
          if (event.filename !== "worker-ready.jsonl" && event.filename !== "worker-starts.jsonl") continue;
          const text = await readFile(starts, "utf8");
          active = text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
          const readyText = await readFile(ready, "utf8");
          if (readyText.trim().split("\n").filter(Boolean).length === 3) {
            if (mode === "abort") controller.abort();
            break;
          }
        }
      } catch (error) {
        if (!watching.signal.aborted || !(error instanceof Error) || error.name !== "AbortError") throw error;
      }
      expect(await bounded(settled, 4000)).toMatchObject({ code: mode === "abort" ? "ATTACHMENT_ABORTED" : "VIDEO_TIMEOUT" });
      expect(active).toHaveLength(3);
      const final = (await readFile(starts, "utf8")).trim().split("\n");
      expect(final).toHaveLength(3);
      for (const child of active) {
        expect(() => process.kill(child.pid, 0)).toThrow();
        expect(() => process.kill(child.descendant, 0)).toThrow();
        await expect(stat(child.directory)).rejects.toMatchObject({ code: "ENOENT" });
      }
    } finally {
      controller.abort(); watching.abort();
      const recorded = (await readFile(starts, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { pid: number; descendant: number });
      for (const child of recorded) {
        for (const pid of [child.pid, child.descendant]) {
          try { process.kill(pid, "SIGKILL"); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
        }
      }
      await settled; await watcher.return?.();
    }
  });

  it("stderr/probe stdout超预算及时退出且不回显payload", async () => {
    const ffprobePath = await fakeTool("verbose-probe", "process.stdout.write('secret'.repeat(100000)); setInterval(()=>{},100);");
    const error = await prepare(movie, { ffprobePath }).catch(error => error);
    expect(error.code).toBe("VIDEO_INVALID");
    expect(error.message).not.toContain("secret");
  });

  it("真实零时长容器不能作为视频帧发送", async () => {
    const path = join(directory, "zero.mp4");
    await run(defaults.ffmpegPath, ["-v", "error", "-i", movie, "-t", "0", "-c", "copy", "-y", path]);
    await expect(prepare(path)).rejects.toMatchObject({ code: "VIDEO_INVALID" });
  });

  it("stderr不保留payload且有预算，输出PNG也有硬字节上限", async () => {
    const noisy = await fakeTool("noisy-tool", "process.stderr.write('private-data'.repeat(100000)); setInterval(()=>{},100);");
    const stderrError = await prepare(movie, { ffmpegPath: noisy }).catch(error => error);
    expect(stderrError.code).toBe("VIDEO_FAILED");
    expect(stderrError.message).not.toContain("private-data");
    const oversized = await fakeTool("oversized-png", "process.stdout.write(Buffer.alloc(4*1024*1024));");
    await expect(prepare(movie, { ffmpegPath: oversized })).rejects.toMatchObject({ code: "VIDEO_LIMIT" });
  });

  it("ffprobe缺失仅视频失败；成功和损坏处理都清理临时目录", async () => {
    await expect(prepare(movie, { ffprobePath: "/missing/ffprobe" })).rejects.toMatchObject({ code: "VIDEO_TOOL_MISSING" });
    const marker = join(directory, "cleanup-marker");
    const wrapped = await fakeTool("wrapped-ffmpeg", `require('node:fs').writeFileSync(${JSON.stringify(marker)},process.cwd());const child=require('node:child_process').spawnSync(${JSON.stringify(defaults.ffmpegPath)},process.argv.slice(2),{stdio:'inherit'});process.exit(child.status??1);`);
    await prepare(movie, { ffmpegPath: wrapped });
    await expect(stat(await readFile(marker, "utf8"))).rejects.toMatchObject({ code: "ENOENT" });
    const invalidPng = await fakeTool("invalid-png", `require('node:fs').writeFileSync(${JSON.stringify(marker)},process.cwd());if(process.argv.includes('image2pipe'))process.stdout.write('invalid');else process.stdout.write(Buffer.alloc(320*180*3*6));`);
    await expect(prepare(movie, { ffmpegPath: invalidPng })).rejects.toMatchObject({ code: "VIDEO_FAILED" });
    await expect(stat(await readFile(marker, "utf8"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["probe", "frames"])("%s阶段源路径被同大小文件替换时不能误就绪", async phase => {
    const source = join(directory, `replace-${phase}.mp4`);
    await copyFile(movie, source);
    const mutate = `const fs=require('node:fs');fs.renameSync(${JSON.stringify(source)},${JSON.stringify(`${source}.old`)});fs.copyFileSync(${JSON.stringify(`${source}.old`)},${JSON.stringify(source)});`;
    const executable = phase === "probe" ? defaults.ffprobePath : defaults.ffmpegPath;
    const wrapper = await fakeTool(`replace-${phase}-tool`, `const child=require('node:child_process').spawnSync(${JSON.stringify(executable)},process.argv.slice(2),{stdio:'inherit'});${mutate}process.exit(child.status??1);`);
    await expect(prepare(source, phase === "probe" ? { ffprobePath: wrapper } : { ffmpegPath: wrapper })).rejects.toMatchObject({ code: "VIDEO_FAILED" });
  });

  it("预取消不产生临时文件或ready结果", async () => {
    const controller = new AbortController(); controller.abort();
    await expect(prepare(movie, {}, controller.signal)).rejects.toMatchObject({ code: "ATTACHMENT_ABORTED" });
    expect((await stat(movie)).isFile()).toBe(true);
  });
});
