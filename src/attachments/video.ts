import { spawn } from "node:child_process";
import { constants, type BigIntStats } from "node:fs";
import { access, chmod, mkdtemp, open, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, extname, isAbsolute, join, resolve } from "node:path";

import { prepareLocalAttachment } from "./input.ts";
import type { PreparedAttachment } from "./store.ts";

export interface VideoOptions {
  enabled: boolean;
  ffmpegPath: string;
  ffprobePath: string;
  frameCount: number;
  columns: number;
  cellWidth: number;
  cellHeight: number;
  maxDurationSeconds: number;
  maxFileBytes: number;
  timeoutMs: number;
}

const MAX_PNG_BYTES = 3 * 1024 * 1024;
const MAX_PROBE_BYTES = 256 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const LOCAL_FORMATS = "mov,matroska,webm,avi,mpeg,mpegvideo,ogg,asf";
const VIDEO_EXTENSIONS: Readonly<Record<string, true>> = { ".mp4": true, ".mov": true, ".m4v": true, ".wmv": true, ".webm": true, ".mkv": true, ".avi": true, ".mpeg": true, ".mpg": true, ".ogv": true };
const SCHEME = /^[a-z][a-z\d+.-]*:/i;

class VideoError extends Error {
  constructor(readonly code: string, message: string, readonly localFrameFailure = false) { super(message); }
}

export function isVideoPath(path: string): boolean {
  return !SCHEME.test(path) && VIDEO_EXTENSIONS[extname(path).toLowerCase()] === true;
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof VideoError ? signal.reason : new VideoError("ATTACHMENT_ABORTED", "视频准备已取消。");
  }
}

function validateOptions(options: VideoOptions): { width: number; height: number; rows: number } {
  const { frameCount, columns, cellWidth, cellHeight, maxDurationSeconds, maxFileBytes, timeoutMs } = options;
  if (![frameCount, columns, cellWidth, cellHeight, maxFileBytes, timeoutMs].every(Number.isSafeInteger) ||
      frameCount < 1 || frameCount > 12 || columns < 1 || columns > 12 ||
      cellWidth < 64 || cellWidth > 640 || cellHeight < 64 || cellHeight > 640 ||
      !Number.isFinite(maxDurationSeconds) || maxDurationSeconds <= 0 || maxDurationSeconds > 1800 ||
      maxFileBytes < 1 || maxFileBytes > 1024 ** 3 || timeoutMs < 100 || timeoutMs > 120000) {
    throw new VideoError("VIDEO_LIMIT", "视频准备参数超出安全范围。");
  }
  const rows = Math.ceil(frameCount / columns);
  const width = columns * cellWidth;
  const height = rows * cellHeight;
  // H2超过2000边会再次缩放且可能改编码；本接口承诺固定几何的单张PNG。
  if (width > 2000 || height > 2000 || width * height > 16 * 1024 * 1024) {
    throw new VideoError("VIDEO_LIMIT", "视频拼图边长不能超过2000像素。");
  }
  return { width, height, rows };
}

async function executablePath(path: string): Promise<string> {
  if (typeof path !== "string" || path.trim().length === 0 || /[\x00-\x1f\x7f]/.test(path)) {
    throw new VideoError("VIDEO_TOOL_MISSING", "未找到可执行的ffmpeg或ffprobe。");
  }
  // 默认命令名按PATH解析；含目录的配置只检查该路径，不回退到其他程序。
  const candidates = isAbsolute(path) || path.includes("/")
    ? [resolve(path)]
    : (process.env.PATH ?? "").split(delimiter).filter(Boolean).map(directory => resolve(directory, path));
  for (const candidate of candidates) {
    try {
      const target = await realpath(candidate);
      if (!(await stat(target)).isFile()) continue;
      await access(target, constants.X_OK);
      return target;
    } catch { /* 仅寻找下一个PATH候选，不记录配置路径。 */ }
  }
  throw new VideoError("VIDEO_TOOL_MISSING", "未找到可执行的ffmpeg或ffprobe。");
}

/** 双管道均限制字节预算；取消必须等待真实子进程close后才拒绝。 */
async function runTool(executable: string, args: string[], signal: AbortSignal, maxOutputBytes: number, failureCode: string, cwd?: string, exitCode = failureCode, frameExitFailure = false): Promise<Buffer> {
  checkAbort(signal);
  const { promise, resolve: complete, reject } = Promise.withResolvers<Buffer>();
  const grouped = process.platform !== "win32";
  const child = spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true, detached: grouped, cwd });
  const output = Buffer.allocUnsafe(maxOutputBytes);
  let outputBytes = 0;
  let stderrBytes = 0;
  let failure: VideoError | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  const terminate = (error: VideoError) => {
    failure ??= error;
    if (killTimer !== undefined) return;
    child.kill("SIGTERM");
    killTimer = setTimeout(() => child.kill("SIGKILL"), 100);
  };
  const abort = () => terminate(signal.reason instanceof VideoError ? signal.reason : new VideoError("ATTACHMENT_ABORTED", "视频准备已取消。"));
  signal.addEventListener("abort", abort, { once: true });
  // 捕获checkAbort和监听安装之间的取消。
  if (signal.aborted) abort();
  child.stdout.on("data", (chunk: Buffer) => {
    if (failure) return;
    if (chunk.length > maxOutputBytes - outputBytes) {
      terminate(new VideoError(failureCode, "视频工具输出超过安全限制。"));
      return;
    }
    chunk.copy(output, outputBytes);
    outputBytes += chunk.length;
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBytes += chunk.length;
    if (stderrBytes > MAX_STDERR_BYTES) terminate(new VideoError("VIDEO_FAILED", "视频工具诊断输出超过安全限制。"));
    // stderr可能含源路径或内容，始终丢弃，不存入错误或日志。
  });
  child.once("exit", () => {
    clearTimeout(killTimer);
    let cleanupFailed = false;
    // exit后组长已回收，避免向尚未派发exit的僵尸组长发送组信号。
    if (grouped && child.pid !== undefined) {
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          cleanupFailed = true;
          failure ??= new VideoError("VIDEO_FAILED", "视频工具后代清理失败。");
          child.stdout.destroy();
          child.stderr.destroy();
        }
      }
    }
    // 进程组外的后代可能继续持有管道；close 必须有界，不能无限等待。
    if (!cleanupFailed) {
      closeTimer = setTimeout(() => {
        failure ??= new VideoError("VIDEO_FAILED", "视频工具后代清理失败。");
        child.stdout.destroy();
        child.stderr.destroy();
      }, 200);
      closeTimer.unref?.();
    }
  });
  child.on("error", () => {
    failure ??= new VideoError("VIDEO_TOOL_MISSING", "无法启动ffmpeg或ffprobe。");
  });
  child.on("close", code => {
    clearTimeout(killTimer);
    clearTimeout(closeTimer);
    signal.removeEventListener("abort", abort);
    if (failure) reject(failure);
    else if (code !== 0) reject(new VideoError(exitCode, "视频内容损坏、格式不受支持或工具处理失败。", frameExitFailure));
    else complete(output.subarray(0, outputBytes));
  });
  return promise;
}

interface ProbeStream {
  index?: unknown;
  codec_type?: unknown;
  width?: unknown;
  height?: unknown;
  duration?: unknown;
  sample_aspect_ratio?: unknown;
  disposition?: { attached_pic?: unknown };
}

function inspectProbe(bytes: Buffer, maxDuration: number): { duration: number; stream: number } {
  let probe: { format?: { duration?: unknown }; streams?: ProbeStream[] };
  try { probe = JSON.parse(bytes.toString("utf8")); }
  catch { throw new VideoError("VIDEO_INVALID", "无法读取有效视频信息。"); }
  if (!probe || !Array.isArray(probe.streams)) throw new VideoError("VIDEO_INVALID", "未找到有效视频流。");
  const stream = probe.streams.find(stream => stream && stream.codec_type === "video" && stream.disposition?.attached_pic !== 1);
  if (!stream || !Number.isSafeInteger(stream.index) || (stream.index as number) < 0) {
    throw new VideoError("VIDEO_INVALID", "未找到有效视频流（音频和封面不算视频）。");
  }
  const width = stream.width as number;
  const height = stream.height as number;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 ||
      width > 8192 || height > 8192 || width * height > 16 * 1024 * 1024) {
    throw new VideoError("VIDEO_LIMIT", "视频尺寸超过边长8192或16777216像素限制。");
  }
  const durationValue = stream.duration ?? probe.format?.duration;
  const duration = typeof durationValue === "string" && durationValue.trim() !== "" ? Number(durationValue) : durationValue;
  if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0 || duration > maxDuration) {
    throw new VideoError("VIDEO_LIMIT", "视频时长必须有效、大于零且不超过配置上限。");
  }
  // 非方形像素的显示宽度也有界；异常SAR不能交给scale产生不可控的中间尺寸。
  if (typeof stream.sample_aspect_ratio === "string" && stream.sample_aspect_ratio !== "N/A" && stream.sample_aspect_ratio !== "0:1") {
    const parts = stream.sample_aspect_ratio.split(":").map(Number);
    const ratio = parts[0]! / parts[1]!;
    if (parts.length !== 2 || !Number.isFinite(ratio) || ratio <= 0 || width * ratio > 8192 || width * height * ratio > 16 * 1024 * 1024) {
      throw new VideoError("VIDEO_LIMIT", "视频显示比例超出安全限制。");
    }
  }
  return { duration, stream: stream.index as number };
}

export async function prepareVideoContactSheet(path: string, signal: AbortSignal, options: VideoOptions): Promise<PreparedAttachment> {
  // 禁用时既不读取源文件也不探测工具。
  if (!options.enabled) throw new VideoError("VIDEO_DISABLED", "视频Contact Sheet未启用。");
  checkAbort(signal);
  const geometry = validateOptions(options);
  const controller = new AbortController();
  const abort = () => controller.abort(new VideoError("ATTACHMENT_ABORTED", "视频准备已取消。"));
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const timeout = setTimeout(() => controller.abort(new VideoError("VIDEO_TIMEOUT", "视频准备超时。")), options.timeoutMs);
  const workSignal = controller.signal;
  let directory: string | undefined;
  try {
    if (typeof path !== "string" || SCHEME.test(path) || /[\x00-\x1f\x7f]/.test(path)) {
      throw new VideoError("ATTACHMENT_READ_FAILED", "请选择本地视频文件。");
    }
    let source: string;
    let sourceInfo: BigIntStats;
    try {
      source = await realpath(path);
      // O_NONBLOCK避免FIFO等待；stat基于真实打开的句柄，不信任扩展名。
      const handle = await open(source, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        sourceInfo = await handle.stat({ bigint: true });
        if (!sourceInfo.isFile()) throw new VideoError("ATTACHMENT_NOT_FILE", "请选择普通视频文件。");
        if (sourceInfo.size > BigInt(options.maxFileBytes)) throw new VideoError("ATTACHMENT_TOO_LARGE", "视频文件超过字节限制。");
      } finally { await handle.close(); }
    } catch (error) {
      if (error instanceof VideoError) throw error;
      throw new VideoError("ATTACHMENT_READ_FAILED", "无法读取本地视频文件。");
    }
    // 工具按路径重新打开文件；在各阶段复核身份与纳秒时间戳，拒绝已发现的替换或原地修改。
    // 这并非锁定文件：无法排除恶意并发写入后恢复元数据，协议/容器限制仍独立生效。
    const checkSource = async () => {
      checkAbort(workSignal);
      try {
        const current = await stat(source, { bigint: true });
        if (await realpath(path) !== source || !current.isFile() ||
            current.dev !== sourceInfo.dev || current.ino !== sourceInfo.ino || current.size !== sourceInfo.size ||
            current.mtimeNs !== sourceInfo.mtimeNs || current.ctimeNs !== sourceInfo.ctimeNs) {
          throw new Error("changed");
        }
      } catch {
        throw new VideoError("VIDEO_FAILED", "视频源文件在准备期间已变化，请重新添加。");
      }
      checkAbort(workSignal);
    };
    checkAbort(workSignal);
    const [ffprobe, ffmpeg] = await Promise.all([executablePath(options.ffprobePath), executablePath(options.ffmpegPath)]);
    await checkSource();
    checkAbort(workSignal);
    const inputLimits = ["-protocol_whitelist", "file", "-format_whitelist", LOCAL_FORMATS, "-probesize", "1048576", "-analyzeduration", "5000000"];
    const probe = await runTool(ffprobe, ["-v", "error", ...inputLimits, "-show_entries", "format=duration:stream=index,codec_type,width,height,duration,sample_aspect_ratio:stream_disposition=attached_pic", "-of", "json", "-i", source], workSignal, MAX_PROBE_BYTES, "VIDEO_INVALID");
    const { duration, stream } = inspectProbe(probe, options.maxDurationSeconds);
    await checkSource();
    directory = await mkdtemp(join(tmpdir(), "pi-video-contact-"));
    await chmod(directory, 0o700);
    checkAbort(workSignal);
    const { cellWidth: width, cellHeight: height, frameCount, columns } = options;
    // 中点seek与小图concat/tile参考OMP固定提交，版权与本地差异见THIRD_PARTY_NOTICES。
    const scale = `scale=w='max(1,trunc(if(gt(dar,${width}/${height}),${width},${height}*dar)))':h='max(1,trunc(if(gt(dar,${width}/${height}),${width}/dar,${height})))':flags=bilinear`;
    const filter = `${scale},setsar=1,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`;
    const thumbnails: Array<string | undefined> = new Array(frameCount);
    let nextIndex = 0;
    let localFrameFailure: VideoError | undefined;
    const worker = async () => {
      while (nextIndex < frameCount) {
        checkAbort(workSignal);
        const index = nextIndex++;
        try {
          await checkSource();
          let bytes: Buffer;
          try {
            bytes = await runTool(ffmpeg, ["-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1", ...inputLimits,
              "-ss", String(duration * (index + 0.5) / frameCount), "-i", source, "-map", `0:${stream}`,
              "-an", "-sn", "-dn", "-vf", filter, "-frames:v", "1", "-fps_mode", "passthrough", "-c:v", "png", "-threads", "1",
              "-f", "image2pipe", "pipe:1"], workSignal, MAX_PNG_BYTES, "VIDEO_LIMIT", directory, "VIDEO_FAILED", true);
            await checkSource();
            if (bytes.length > 0 && (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
                bytes.readUInt32BE(16) !== width || bytes.readUInt32BE(20) !== height)) {
              throw new VideoError("VIDEO_FAILED", "视频缩略图格式或尺寸无效。", true);
            }
          } catch (error) {
            if (error instanceof VideoError && error.localFrameFailure) {
              localFrameFailure ??= error;
              continue;
            }
            throw error;
          }
          if (bytes.length === 0) continue;
          const thumbnail = join(directory!, `thumb-${index}.png`);
          await writeFile(thumbnail, bytes, { mode: 0o600, signal: workSignal });
          thumbnails[index] = thumbnail;
        } catch (error) {
          checkAbort(workSignal);
          controller.abort(error instanceof VideoError ? error : new VideoError("VIDEO_FAILED", "视频缩略图准备失败。"));
          throw error;
        }
      }
    };
    const workers = await Promise.allSettled(Array.from({ length: Math.min(3, frameCount) }, worker));
    checkAbort(workSignal);
    const failed = workers.find(result => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    const available = thumbnails.filter((thumbnail): thumbnail is string => thumbnail !== undefined);
    if (!available.length) throw localFrameFailure ?? new VideoError("VIDEO_INSUFFICIENT_FRAMES", "视频未能提取任何有效采样帧。");
    await checkSource();
    const inputs = available.flatMap(thumbnail => ["-threads", "1", "-protocol_whitelist", "file", "-i", thumbnail]);
    const concat = available.map((_, index) => `[${index}:v]`).join("");
    const png = await runTool(ffmpeg, ["-nostdin", "-v", "error", "-filter_complex_threads", "1", ...inputs,
      "-filter_complex", `${concat}concat=n=${available.length}:v=1:a=0,tile=${columns}x${geometry.rows}:nb_frames=${available.length}:color=black`,
      "-frames:v", "1", "-c:v", "png", "-threads", "1", "-f", "image2pipe", "pipe:1"], workSignal, MAX_PNG_BYTES, "VIDEO_LIMIT", directory);
    const outputPath = join(directory, "contact.png");
    await writeFile(outputPath, png, { mode: 0o600, signal: workSignal });
    checkAbort(workSignal);
    const prepared = await prepareLocalAttachment(outputPath, workSignal, MAX_PNG_BYTES);
    checkAbort(workSignal);
    if (prepared.mimeType !== "image/png" || prepared.width !== geometry.width || prepared.height !== geometry.height) {
      throw new VideoError("VIDEO_LIMIT", "视频拼图无法在模型预算内保持PNG和原定尺寸。");
    }
    await checkSource();
    return { ...prepared, kind: "video-contact-sheet", video: { durationSeconds: duration, frameCount: available.length } };
  } catch (error) {
    checkAbort(workSignal);
    if (error instanceof VideoError) throw error;
    throw new VideoError("VIDEO_FAILED", "视频Contact Sheet准备失败。");
  } finally {
    try {
      if (directory) {
        try { await rm(directory, { recursive: true, force: true }); }
        catch { throw new VideoError("VIDEO_FAILED", "视频临时文件清理失败。"); }
      }
      checkAbort(workSignal);
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
    }
  }
}
