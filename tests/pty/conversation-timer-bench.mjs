import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const roots = process.argv.slice(2);
if (roots.length !== 2) throw new Error("传入基线和候选的已安装 pi-prompt 包目录");
const [baseline, candidate] = await Promise.all(roots.map(async (root) => {
  const source = pathToFileURL(resolve(root, "src/composer/native-editor.ts"));
  return (await import(source)).BandEditor;
}));

const tui = { mode: "fullscreen", terminal: { rows: 37, columns: 80 }, requestRender() {} };
const theme = { borderColor: (text) => text, selectList: {} };
const keys = { matches: () => false };
const makeEditor = (Editor, timer) => {
  const start = performance.now();
  const editor = new Editor(tui, theme, keys, {
    renderTitle: () => "计时标题",
    renderBands: () => ({ status: "本地模型 0% 128K" }),
    prefix: () => "╰─ ",
    ascii: () => false,
    ...(timer ? { renderTimer: () => `◷ ${Math.floor((performance.now() - start) / 1000)}s` } : {}),
  });
  editor.setText("中文草稿");
  return editor;
};
const cases = [makeEditor(baseline, false), makeEditor(candidate, false), makeEditor(candidate, true)];
const samples = cases.map(() => []);
const batch = 100;
const warmup = 5;
const sampleCount = 30;
for (let i = 0; i < warmup + sampleCount; i++) {
  for (let j = 0; j < cases.length; j++) {
    const index = (j + i) % cases.length;
    const start = performance.now();
    for (let n = 0; n < batch; n++) cases[index].render(80);
    if (i >= warmup) samples[index].push((performance.now() - start) / batch);
  }
}
const stats = samples.map((data, index) => {
  const sorted = data.toSorted((a, b) => a - b);
  return {
    case: ["baseline", "candidate-off", "candidate-on"][index],
    medianMs: (sorted[14] + sorted[15]) / 2,
    p95Ms: sorted[28],
    samplesMs: data,
  };
});
console.log(JSON.stringify({ node: process.version, width: 80, warmup, batch, stats }, null, 2));
if (stats[2].p95Ms - stats[0].p95Ms > Math.max(1, stats[0].p95Ms * 0.1)) process.exitCode = 1;
