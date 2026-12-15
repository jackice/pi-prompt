import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

export default async function (pi: ExtensionAPI) {
  const root = realpathSync(process.env.COMPOSER_IME_PACKAGE!);
  const profile = JSON.parse(readFileSync(process.env.COMPOSER_IME_PROFILE!, 'utf8'));
  assert.equal(profile.hostVersion, '1.9.1');
  assert.ok(['off', 'on', 'late'].includes(profile.mode));
  const log = (event: string, fields: object = {}) => appendFileSync(profile.log,
    JSON.stringify({ event, at: performance.now(), mode: profile.mode, ...fields }) + '\n');
  // 安装目录由冻结候选身份在运行时选择；静态导入会误载工作区实现。
  const { createExtension } = await import(pathToFileURL(join(root, 'src/integration/pi.ts')).href);
  const { createPredictionLedger } = await import(pathToFileURL(join(root, 'src/prediction/usage.ts')).href);
  const candidate = '继续检查测试结果';
  let predictionCalls = 0;
  let mainCalls = 0;
  pi.registerProvider('ime-local', {
    baseUrl: 'http://127.0.0.1:1', api: 'ime-local', apiKey: 'synthetic-only',
    models: [{ id: 'local', name: 'IME本地夹具', input: ['text'], reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
    streamSimple(model) {
      mainCalls++; log('main-request', { mainCalls });
      const stream = createAssistantMessageEventStream();
      const message = { role: 'assistant' as const, content: [{ type: 'text' as const, text: '合成审阅结束，请检查测试结果' }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop' as const,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      stream.push({ type: 'done', reason: 'stop', message }); stream.end(); return stream;
    },
  });
  createExtension(pi, {
    provider: { supports: () => true, async run(request: { signal: AbortSignal }) {
      predictionCalls++; log('prediction-request', { predictionCalls });
      if (profile.mode === 'late') {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 4000);
        await promise;
      }
      log('prediction-result', { aborted: request.signal.aborted });
      return { text: request.signal.aborted ? null : candidate };
    } },
    ledger: createPredictionLedger({ agentDir: profile.agentDir }),
  });
  pi.on('session_start', (_event, ctx) => {
    ctx.ui.onTerminalInput(data => {
      log('terminal-input', { hex: Buffer.from(data).toString('hex') });
      queueMicrotask(() => log('draft', { text: ctx.ui.getEditorText(), mainCalls, predictionCalls }));
      return undefined;
    });
    log('ready');
  });
  pi.on('input', event => log('submitted', { text: event.text, source: event.source }));
  pi.on('agent_settled', () => log('settled'));
  pi.registerCommand('ime-state', { description: '仅隔离验收：读取真实草稿和请求计数', async handler(_args, ctx) {
    log('state', { text: ctx.ui.getEditorText(), mainCalls, predictionCalls });
  } });
}
