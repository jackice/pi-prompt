import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { VideoOptions } from "../src/attachments/video.ts";

const args = process.argv.slice(2);
const option = (name: string) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(option("--root") ?? defaultRoot);
const label = option("--label") ?? "candidate";
const manifestPath = option("--manifest");
const fixturesDir = option("--fixtures");
const outputPath = option("--output");
const iterations = Number(option("--iterations") ?? "1");
const ids = (option("--ids") ?? "short,hfr60,longgop,five_min,vfr,rotated").split(",").filter(Boolean);
if (!manifestPath || !fixturesDir || !outputPath) throw new Error("需要 --manifest --fixtures --output");
if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 20) throw new Error("iterations必须为1至20");
await access(fixturesDir);
await access(outputPath).then(() => { throw new Error("输出已存在，禁止覆盖"); }, () => undefined);

interface FixtureEntry { id: string; file: string; bytes: number; sha256: string }
interface Manifest { fixtures: FixtureEntry[]; toolchain?: Record<string, string> }

const sha = (path: string) => new Promise<string>((resolveHash, reject) => {
  const hash = createHash("sha256");
  createReadStream(path).on("data", chunk => hash.update(chunk)).on("error", reject).on("end", () => resolveHash(hash.digest("hex")));
});
const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Manifest;
const moduleUrl = pathToFileURL(join(root, "src/attachments/video.ts")).href;
const module = await import(moduleUrl) as { prepareVideoContactSheet: (path: string, signal: AbortSignal, options: VideoOptions) => Promise<any> };
const options: VideoOptions = {
  enabled: true, ffmpegPath: "ffmpeg", ffprobePath: "ffprobe", frameCount: 6, columns: 3,
  cellWidth: 320, cellHeight: 180, maxDurationSeconds: 1800, maxFileBytes: 1024 ** 3, timeoutMs: 60000,
};
const sourceFiles = ["src/attachments/video.ts", "src/attachments/input.ts", "src/attachments/store.ts"];
const sourceSha256 = Object.fromEntries(await Promise.all(sourceFiles.map(async file => [file, await sha(join(root, file))])));
const samples: Array<{ id: string; index: number; elapsedMs: number; outcome: string; code?: string | undefined }> = [];
for (const id of ids) {
  const fixture = manifest.fixtures.find(entry => entry.id === id);
  if (!fixture) throw new Error(`manifest缺少夹具：${id}`);
  const path = join(fixturesDir, fixture.file);
  if (await sha(path) !== fixture.sha256) throw new Error(`夹具摘要不匹配：${id}`);
  for (let index = 0; index < iterations; index++) {
    const started = performance.now();
    try {
      const prepared = await module.prepareVideoContactSheet(path, new AbortController().signal, options);
      const elapsedMs = performance.now() - started;
      if (prepared.kind !== "video-contact-sheet" || prepared.width !== 960 || prepared.height !== 360 || prepared.video?.frameCount !== 6) {
        throw new Error(`输出几何或帧数不符：${id}`);
      }
      samples.push({ id, index, elapsedMs, outcome: "ready" });
    } catch (error) {
      const elapsedMs = performance.now() - started;
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : undefined;
      samples.push({ id, index, elapsedMs, outcome: "failed", code });
    }
  }
}
const report = {
  schemaVersion: 1,
  status: samples.every(sample => sample.outcome === "ready") ? "ESTIMATE_PASS" : "ESTIMATE_FAIL",
  scope: "single-version prepare timing estimate on frozen synthetic fixtures; not paired acceptance or visible preview",
  label,
  iterations,
  fixtureIds: ids,
  manifestSha256: await sha(manifestPath),
  sourceSha256,
  toolchain: manifest.toolchain,
  options: { ...options, ffmpegPath: "ffmpeg-on-PATH", ffprobePath: "ffprobe-on-PATH" },
  cache: "same-process uncontrolled; not formal cold/hot classification",
  samples,
  limits: ["No user media", "Not paired baseline", "Does not measure preview render or terminal visibility", "No resource sampling in this estimate"],
};
await writeFile(outputPath, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
console.log(JSON.stringify({ status: report.status, label, samples }, null, 2));
