import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { AttachmentPreview } from '../src/attachments/preview.ts';
import { prepareLocalAttachment } from '../src/attachments/input.ts';

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error('用法：node --import tsx scripts/media-h0-preview.ts 输入PNG 唯一报告');
const bytes = await readFile(input);
if (bytes.length > 3 * 1024 * 1024 || !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
  throw new Error('输入须为不超过3MiB的PNG');
}
const preview = new AttachmentPreview();
try {
  const normalizeStarted = performance.now();
  const modelImage = await prepareLocalAttachment(input, new AbortController().signal, 3 * 1024 * 1024);
  const normalizedAt = performance.now();
  assert.ok(modelImage.width > 0 && modelImage.height > 0);
  const entry = { id: 'synthetic-probe', generation: 1, mimeType: modelImage.mimeType, data: modelImage.imageData };
  const facts = { enabled: true, attachment: 'offscreen-probe', cellSize: { widthPx: 9, heightPx: 18 } };
  const start = performance.now();
  await preview.reconcile([entry], facts);
  const prepared = performance.now();
  const render = () => {
    preview.beginFrame();
    try { return preview.render(entry.id, 80, 10).join(''); }
    finally { preview.endFrame(); }
  };
  const first = render();
  const rendered = performance.now();
  assert.match(first, /_Ga=t,/);
  await preview.reconcile([entry], facts);
  const cached = render();
  assert.doesNotMatch(cached, /_Ga=t,/);
  const cachedFinished = performance.now();
  const dependency = JSON.parse(await readFile(new URL('../node_modules/@earendil-works/pi-coding-agent/package.json', import.meta.url), 'utf8'));
  const report = { scope: 'real production preview class, offscreen source dependency; not host or visible timing',
    inputSha256: createHash('sha256').update(bytes).digest('hex'), inputBytes: bytes.length,
    modelNormalizeMs: normalizedAt - normalizeStarted,
    modelImage: { mimeType: modelImage.mimeType, width: modelImage.width, height: modelImage.height,
      sha256: createHash('sha256').update(Buffer.from(modelImage.imageData, 'base64')).digest('hex') },
    prepareMs: prepared - start, firstRenderMs: rendered - prepared,
    cachedReconcileRenderMs: cachedFinished - rendered,
    firstUploadObserved: true, cachedUploadObserved: false, sourceDependencyVersion: dependency.version,
    scriptSha256: createHash('sha256').update(await readFile(new URL(import.meta.url))).digest('hex') };
  await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify(report));
} finally {
  preview.dispose();
}
