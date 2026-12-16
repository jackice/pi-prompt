import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
    expect(result).toMatchObject({ kind: "video-contact-sheet", mimeType: "image/png", width: 960, height: 360, video: { frameCount: 6 } });
    expect(result.video!.durationSeconds).toBeGreaterThan(0);
    const decoded = await resizeImage(Buffer.from(result.imageData, "base64"), result.mimeType);
    expect(decoded).toMatchObject({ width: 960, height: 360 });
    expect(JSON.stringify(result)).not.toContain(directory);
  });

  it.each(["mov", "webm", "wmv"])("真实%s容器复用同一准备接口", async extension => {
    const path = join(directory, `clip.${extension}`);
    await run(defaults.ffmpegPath, ["-v", "error", "-i", movie, "-an", "-c:v", extension === "webm" ? "libvpx-vp9" : extension === "wmv" ? "wmv2" : "mpeg4", "-y", path]);
    expect(await prepare(path)).toMatchObject({ mimeType: "image/png", video: { frameCount: 6 } });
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
    // 每帧亮度递增；首格必须来自duration/7内点，而不是黑色零时刻。
    expect(pixels[(90 * 960 + 160) * 3]).toBeGreaterThan(20);
    expect(pixels[(270 * 960 + 800) * 3]).toBeGreaterThan(150);
  });

  it("帧不足明确失败而不重复凑成六个不同采样帧", async () => {
    const path = join(directory, "one-frame.mp4");
    await run(defaults.ffmpegPath, ["-v", "error", "-f", "lavfi", "-i", "color=red:s=32x32:r=1:d=0.1", "-c:v", "mpeg4", "-y", path]);
    await expect(prepare(path)).rejects.toMatchObject({ code: "VIDEO_INSUFFICIENT_FRAMES" });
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
    const oversized = await fakeTool("oversized-png", "if(process.argv.includes('image2pipe'))process.stdout.write(Buffer.alloc(4*1024*1024));else process.stdout.write(Buffer.alloc(320*180*3*6));");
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
