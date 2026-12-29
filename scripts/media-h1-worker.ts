import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { VideoOptions } from "../src/attachments/video.ts";

const args = process.argv.slice(2);
const option = (name: string) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const suppliedRoot = resolve(option("--root") ?? defaultRoot);
const manifestPath = option("--manifest");
const fixturesDir = option("--fixtures");
const fixtureId = option("--id");
const label = option("--label") ?? "candidate";
if (!manifestPath || !fixturesDir || !fixtureId) throw new Error("需要 --manifest --fixtures --id");

interface FixtureEntry { id: string; file: string; sha256: string }
interface Manifest { fixtures: FixtureEntry[] }

const sha = (path: string) => new Promise<string>((resolveHash, reject) => {
  const hash = createHash("sha256");
  createReadStream(path).on("data", chunk => hash.update(chunk)).on("error", reject).on("end", () => resolveHash(hash.digest("hex")));
});

const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Manifest;
const fixture = manifest.fixtures.find(entry => entry.id === fixtureId);
if (!fixture) throw new Error("manifest 缺少夹具");
const fixturePath = join(fixturesDir, fixture.file);
const fixtureSha256 = await sha(fixturePath);
if (fixtureSha256 !== fixture.sha256) throw new Error("夹具摘要不匹配");

const sourceFiles = ["src/attachments/video.ts", "src/attachments/input.ts", "src/attachments/store.ts"];
const sourceSha256 = Object.fromEntries(await Promise.all(sourceFiles.map(async file => [file, await sha(join(suppliedRoot, file))])));
const options: VideoOptions = {
  enabled: true,
  ffmpegPath: "ffmpeg",
  ffprobePath: "ffprobe",
  frameCount: 6,
  columns: 3,
  cellWidth: 320,
  cellHeight: 180,
  maxDurationSeconds: 1800,
  maxFileBytes: 1024 ** 3,
  timeoutMs: 60000,
};

// 基准必须能按运行时目录加载旧版或候选版视频模块，静态导入无法覆盖旧基线。
const moduleUrl = pathToFileURL(join(suppliedRoot, "src/attachments/video.ts")).href;
const module = await import(moduleUrl) as {
  prepareVideoContactSheet: (path: string, signal: AbortSignal, options: VideoOptions) => Promise<{
    kind?: string;
    mimeType: string;
    width: number;
    height: number;
    imageData: string;
    video?: { durationSeconds: number; frameCount: number };
  }>;
};

console.log(JSON.stringify({ event: "ready", label, fixtureId, fixtureSha256, sourceSha256, options }));

for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() === "") continue;
  const command = JSON.parse(line) as { type: string; id?: string };
  if (command.type === "exit") break;
  if (command.type !== "sample" || typeof command.id !== "string") throw new Error("无效命令");
  const started = performance.now();
  try {
    const prepared = await module.prepareVideoContactSheet(fixturePath, new AbortController().signal, options);
    const elapsedMs = performance.now() - started;
    if (prepared.kind !== "video-contact-sheet" || prepared.mimeType !== "image/png" ||
        prepared.width !== 960 || prepared.height !== 360 || prepared.video?.frameCount !== 6) {
      console.log(JSON.stringify({ event: "sample", id: command.id, outcome: "failed", code: "OUTPUT_MISMATCH", elapsedMs }));
      continue;
    }
    console.log(JSON.stringify({
      event: "sample",
      id: command.id,
      outcome: "ready",
      elapsedMs,
      width: prepared.width,
      height: prepared.height,
      frameCount: prepared.video.frameCount,
      mimeType: prepared.mimeType,
      base64Bytes: Buffer.byteLength(prepared.imageData, "utf8"),
    }));
  } catch (error) {
    const elapsedMs = performance.now() - started;
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "UNKNOWN";
    console.log(JSON.stringify({ event: "sample", id: command.id, outcome: "failed", code, elapsedMs }));
  }
}
