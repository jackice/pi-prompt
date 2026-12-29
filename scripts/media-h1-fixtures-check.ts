import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { prepareVideoContactSheet } from "../src/attachments/video.ts";

const args = process.argv.slice(2);
const option = (name: string) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const manifestPath = option("--manifest");
const fixturesDir = option("--fixtures");
const outputPath = option("--output");
if (!manifestPath || !fixturesDir || !outputPath) throw new Error("需要 --manifest --fixtures --output");
await access(fixturesDir);
await access(outputPath).then(() => { throw new Error("输出已存在，禁止覆盖"); }, () => undefined);

interface FixtureEntry { id: string; file: string; kind: string; bytes: number; sha256: string }
interface Manifest { fixtures: FixtureEntry[]; toolchain?: Record<string, string> }

const sha = (path: string) => new Promise<string>((resolve, reject) => {
  const hash = createHash("sha256");
  createReadStream(path).on("data", chunk => hash.update(chunk)).on("error", reject).on("end", () => resolve(hash.digest("hex")));
});
const options = {
  enabled: true, ffmpegPath: option("--ffmpeg") ?? "ffmpeg", ffprobePath: option("--ffprobe") ?? "ffprobe",
  frameCount: 6, columns: 3, cellWidth: 320, cellHeight: 180, maxDurationSeconds: 1800, maxFileBytes: 1024 ** 3, timeoutMs: 10000,
};
const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Manifest;
const validIds: Record<string, true> = { short: true, hfr60: true, longgop: true, five_min: true, vfr: true, rotated: true };
const results: unknown[] = [];
for (const fixture of manifest.fixtures) {
  if (!validIds[fixture.id] && !["audio_only", "damaged"].includes(fixture.id)) continue;
  const path = join(fixturesDir, fixture.file);
  const digest = await sha(path);
  if (digest !== fixture.sha256) throw new Error(`夹具摘要不匹配：${fixture.id}`);
  const started = performance.now();
  if (validIds[fixture.id]) {
    const prepared = await prepareVideoContactSheet(path, new AbortController().signal, options);
    const elapsedMs = performance.now() - started;
    if (prepared.kind !== "video-contact-sheet" || prepared.mimeType !== "image/png" ||
        prepared.width !== 960 || prepared.height !== 360 || prepared.video?.frameCount !== 6) {
      throw new Error(`输出几何或帧数不符：${fixture.id}`);
    }
    results.push({ id: fixture.id, outcome: "ready", elapsedMs, width: prepared.width, height: prepared.height,
      frameCount: prepared.video.frameCount, durationSeconds: prepared.video.durationSeconds });
  } else {
    try {
      await prepareVideoContactSheet(path, new AbortController().signal, options);
      throw new Error(`应拒绝的夹具被接受：${fixture.id}`);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("应拒绝的夹具被接受")) throw error;
      const elapsedMs = performance.now() - started;
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : undefined;
      results.push({ id: fixture.id, outcome: "rejected", elapsedMs, code });
    }
  }
}
const sourceFiles = ["src/attachments/video.ts", "src/attachments/input.ts", "src/attachments/store.ts", "scripts/media-h1-fixtures-check.ts"];
const sourceSha256 = Object.fromEntries(await Promise.all(sourceFiles.map(async file => [file, await sha(file)])));
const report = {
  schemaVersion: 1,
  status: "PASS",
  scope: "production prepareVideoContactSheet correctness on frozen synthetic D-P manifest; single run, not formal performance baseline",
  manifestSha256: await sha(manifestPath),
  fixtures: results,
  options: { ...options, ffmpegPath: "from-cli", ffprobePath: "from-cli" },
  sourceSha256,
  toolchain: manifest.toolchain,
  limits: ["Single run per fixture, caches uncontrolled", "No user media", "No terminal visibility or model preview timing", "Not old baseline comparison"],
};
await writeFile(outputPath, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
console.log(JSON.stringify({ status: report.status, outputPath, results }));
