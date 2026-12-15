import assert from 'node:assert/strict';
import { appendFileSync, fstatSync, readdirSync, writeSync } from 'node:fs';
import { setImmediate as immediate } from 'node:timers/promises';
import { freshDimensions } from './prediction-geometry-query.ts';
import { WriteStream } from 'node:tty';

const path = process.env.PI_PREDICTION_PROBE_LOG;
const log = (event, data = {}) => appendFileSync(path, JSON.stringify({ event, ...data }) + '\n');
const fdCount = () => readdirSync('/dev/fd').length;
assert.ok(process.stdout.isTTY);
process.stdin.setRawMode(true);
process.stdin.resume();
// 在接收 resize 前初始化 stdout，确保缓存是已知旧值。
log('resource-ready', { cached: process.stdout.getWindowSize(), platform: process.platform, node: process.version, uv: process.versions.uv });
process.stdin.once('data', async () => {
  try {
    const cached = process.stdout.getWindowSize();
    const fresh = freshDimensions();
    log('resource-race', { cached, fresh });
    assert.deepEqual(fresh, [20, 28]);
    // 先预热 5 次；逐次让事件循环处理 close，不积攒已销毁的 native handle。
    for (let i = 0; i < 5; i++) { freshDimensions(); await immediate(); }
    const before = fdCount();
    const listeners = process.listenerCount('SIGWINCH');
    const rssBefore = process.memoryUsage().rss;
    const samples = [];
    const fdSamples = [];
    const cachedSamples = [];
    for (let i = 0; i < 200; i++) {
      const start = performance.now();
      const dimensions = freshDimensions();
      samples.push(performance.now() - start);
      const cachedStart = performance.now();
      process.stdout.getWindowSize();
      cachedSamples.push(performance.now() - cachedStart);
      assert.deepEqual(dimensions, [20, 28]);
      await immediate();
      fdSamples.push(fdCount());
    }
    // 同一 JS turn 连做 64 次，检查 burst 是否留下描述符；销毁不等待回调。
    const burstSamples = [];
    for (let i = 0; i < 64; i++) {
      const start = performance.now();
      assert.deepEqual(freshDimensions(), [20, 28]);
      burstSamples.push(performance.now() - start);
    }
    await immediate();
    const after = fdCount();
    assert.equal(after, before);
    assert.ok(fdSamples.every(n => n === before));
    assert.equal(process.listenerCount('SIGWINCH'), listeners);
    assert.ok(fstatSync(1).isCharacterDevice());
    assert.ok(process.stdin.isRaw);
    writeSync(1, 'GEOMETRY_STDOUT_STILL_WRITABLE\r\n');
    // 另取一次公开构造的阶段和临时 fd 峰值，不读任何私有字段。
    const stageStart = performance.now();
    const temporary = new WriteStream(1);
    const constructorMs = performance.now() - stageStart;
    const during = fdCount();
    const destroyStart = performance.now();
    temporary.destroy();
    const destroyMs = performance.now() - destroyStart;
    await immediate();
    assert.equal(fdCount(), before);
    const sorted = [...samples].sort((a, b) => a - b);
    log('resource-result', { status: 'PASS', before, after, fdSamples, listeners,
      samplesMs: samples, burstSamplesMs: burstSamples, warmups: 5,
      cachedSamplesMs: cachedSamples, deltaSamplesMs: samples.map((value, index) => value - cachedSamples[index]),
      oneConstruction: { constructorMs, destroyMs, during, after: fdCount() },
      medianMs: sorted[Math.floor(sorted.length / 2)], p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
      maxMs: sorted.at(-1), rssBefore, rssAfter: process.memoryUsage().rss, stdinRawPreserved: process.stdin.isRaw });
    process.stdin.setRawMode(false);
    process.stdin.pause();
  } catch (error) {
    log('suite-fail', { error: String(error), stack: error.stack });
    process.exitCode = 1;
    process.stdin.setRawMode(false);
    process.stdin.pause();
  }
});
