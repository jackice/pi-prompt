import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Session } from 'node:inspector';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// 只加载已安装候选；依赖注入仍走候选的 opt-in、来源、controller 和真实 ledger。
// V8 精确覆盖率只观察真实函数调用，不替换 editor/factory/renderer/调度器。
export default async function (pi: ExtensionAPI) {
  const root = realpathSync(process.env.COMPOSER_PERF_PACKAGE!);
  const geometry = process.env.COMPOSER_PERF_KIND === 'resize';
  const enabled = process.env.COMPOSER_PERF_ENABLED === 'true';
  const log = (event: string, fields: object = {}) => appendFileSync(process.env.COMPOSER_PERF_LOG!, JSON.stringify({ event, at: performance.now(), ...fields }) + '\n');
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name, '@jackice/pi-prompt');
  const { createExtension } = await import(pathToFileURL(join(root, 'src/integration/pi.ts')).href);
  const { createPredictionLedger } = await import(pathToFileURL(join(root, 'src/prediction/usage.ts')).href);
  const candidate = geometry ? '继续检查合成测试结果并复核修改🙂' : 'x'.repeat(35) + ' continue deterministic checks';
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let mainCalls = 0;
  let predictionCalls = 0;
  let phase = 'setup';
  let runningInputs = 0;
  let finishPrediction: (() => void) | undefined;
  let nextDelta: (() => void) | undefined;
  let inspector: Session | undefined;
  const post = <T>(method: string, params: object = {}) => {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    inspector!.post(method, params, (error, result) => error ? reject(error) : resolve(result as T));
    return promise;
  };
  const sourceCache = new Map<string, string>();
  const coverage = async () => {
    if (!inspector) return;
    const result = await post<{ result: { scriptId: string; url: string; functions: { functionName: string; ranges: { startOffset: number; endOffset: number; count: number }[] }[] }[] }>('Profiler.takePreciseCoverage');
    const functions = [];
    for (const script of result.result) {
      if (!script.url.includes('pi-prompt') && !script.url.includes('pi-coding-agent') && !script.url.includes('pi-tui')) continue;
      const renderers = script.functions.filter(fn => /render/i.test(fn.functionName) && (fn.ranges[0]?.count ?? 0) > 0);
      if (!renderers.length) continue;
      let source = sourceCache.get(script.scriptId);
      if (source === undefined) {
        source = (await post<{ scriptSource: string }>('Debugger.getScriptSource', { scriptId: script.scriptId })).scriptSource;
        sourceCache.set(script.scriptId, source);
      }
      for (const fn of renderers) {
        const range = fn.ranges[0]!;
        functions.push({ url: script.url, functionName: fn.functionName, ...range,
          sourceContext: source.slice(Math.max(0, range.startOffset - 100), Math.min(source.length, range.startOffset + 240)) });
      }
    }
    log('renderer-coverage', { phase, functions, source: 'Node inspector Profiler precise coverage callCount=true; first function range',
      timing: 'NOT-RUN: coverage counts do not measure renderer duration; requestRender is not a render invocation' });
  };
  pi.registerProvider('composer-local', {
    baseUrl: 'http://127.0.0.1:1', api: 'composer-local', apiKey: 'synthetic-only',
    models: ['local', 'other'].map(id => ({ id, name: id, input: ['text'] as ['text'], reasoning: false, cost, contextWindow: 65536, maxTokens: 1024 })),
    streamSimple(model) {
      mainCalls++;
      log('main-request', { mainCalls, phase });
      const stream = createAssistantMessageEventStream();
      const block = { type: 'text' as const, text: '' };
      const message = { role: 'assistant' as const, content: [block], api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: 'stop' as const, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost } };
      if (geometry || mainCalls === 1) {
        block.text = '合成审阅发现尚待复核的改动';
        stream.push({ type: 'done', reason: 'stop', message }); stream.end(); return stream;
      }
      void (async () => {
        stream.push({ type: 'start', partial: message });
        stream.push({ type: 'text_start', contentIndex: 0, partial: message });
        for (let i = 0; i < 35; i++) {
          const { promise, resolve } = Promise.withResolvers<void>();
          nextDelta = resolve; log('stream-waiting', { i });
          await promise;
          const delta = `D${String(i).padStart(2, '0')} `;
          block.text += delta;
          const start = performance.now();
          stream.push({ type: 'text_delta', contentIndex: 0, delta, partial: message });
          log('stream-delta', { i, delta, pushElapsedMs: performance.now() - start, phase });
        }
        stream.push({ type: 'text_end', contentIndex: 0, content: block.text, partial: message });
        stream.push({ type: 'done', reason: 'stop', message }); stream.end();
      })().catch(error => { log('provider-error', { error: String(error) }); stream.end(); });
      return stream;
    },
  });
  createExtension(pi, {
    provider: {
      supports: () => true,
      async run(request: { signal: AbortSignal }) {
        const { signal } = request;
        predictionCalls++;
        log('prediction-request', { predictionCalls, phase });
        if (!geometry) {
          const { promise, resolve } = Promise.withResolvers<void>();
          finishPrediction = resolve;
          signal.addEventListener('abort', () => { log('prediction-abort'); resolve(); }, { once: true });
          await promise;
        }
        log('prediction-result', { predictionCalls, aborted: signal.aborted });
        return { text: candidate };
      },
    },
    ledger: createPredictionLedger({ agentDir: process.env.PI_CODING_AGENT_DIR }),
  });
  pi.on('session_start', (_event, ctx) => {
    ctx.ui.onTerminalInput(data => {
      const start = performance.now();
      const before = ctx.ui.getEditorText();
      const inputPhase = phase;
      const receivedAt = performance.now();
      queueMicrotask(() => {
        log('handleInput', { phase: inputPhase, data, hex: Buffer.from(data).toString('hex'), before, text: ctx.ui.getEditorText(),
          receivedAt, elapsedMs: performance.now() - start, mainCalls, predictionCalls });
        if (inputPhase === 'running' && data === 'x' && ++runningInputs === 35) finishPrediction?.();
        if (inputPhase === 'stream' && data === 'z') { const next = nextDelta; nextDelta = undefined; next?.(); }
      });
      return undefined;
    });
    if (geometry) process.stdout.on('resize', () => log('terminal-resize', { columns: process.stdout.columns }));
    log('ready', { enabled, geometry, rss: process.memoryUsage().rss });
  });
  pi.on('input', event => log('public-input', { text: event.text, source: event.source }));
  pi.on('agent_settled', (_event, ctx) => log('settled', { mainCalls, predictionCalls, leaf: ctx.sessionManager.getLeafId(), text: ctx.ui.getEditorText() }));
  pi.registerCommand('runtime-phase', { description: '隔离运行态性能窗口', handler: async (args, ctx) => {
    if (!inspector) {
      inspector = new Session(); inspector.connect();
      await post('Debugger.enable'); await post('Profiler.enable');
      await post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    } else await coverage();
    phase = args.trim();
    ctx.ui.setEditorText(phase === 'offered' ? 'x'.repeat(35) : '');
    // 丢弃观测器自身的窗口切换工作；下一次 take 从实际输入窗口计数。
    await post('Profiler.takePreciseCoverage');
    log('phase-ready', { phase, text: ctx.ui.getEditorText(), mainCalls, predictionCalls });
  } });
  pi.registerCommand('runtime-model', { description: '隔离来源撤销', handler: async (_args, ctx) => {
    const model = ctx.modelRegistry.find('composer-local', 'other'); assert.ok(model);
    await pi.setModel(model); log('model-changed', { mainCalls, predictionCalls });
  } });
  pi.registerCommand('runtime-status', { description: '隔离公开编辑状态', handler: async (_args, ctx) => {
    log('state', { text: ctx.ui.getEditorText(), mainCalls, predictionCalls, leaf: ctx.sessionManager.getLeafId() });
  } });
  pi.on('session_shutdown', async () => {
    if (inspector) { await post('Profiler.stopPreciseCoverage'); inspector.disconnect(); }
    log('shutdown');
  });
}
