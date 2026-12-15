import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

// 此入口只由隔离 runner 加载；不注册第二个编辑器 owner，不修改宿主事件。
export default async function (pi: ExtensionAPI) {
  const root = realpathSync(process.env.COMPOSER_FIXTURE_PACKAGE!);
  const profile = JSON.parse(readFileSync(process.env.COMPOSER_FIXTURE_PROFILE!, 'utf8'));
  const fixture = process.env.COMPOSER_FIXTURE_ID!;
  const logPath = process.env.COMPOSER_FIXTURE_LOG!;
  const log = (event: string, fields: object = {}) => appendFileSync(logPath, JSON.stringify({ event, ...fields }) + '\n');
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name, '@jackice/pi-prompt');
  // 安装目录由本轮候选运行时选择，静态导入会误载工作区源码。
  const { createExtension } = await import(pathToFileURL(join(root, 'src/integration/pi.ts')).href);
  const { createPredictionLedger } = await import(pathToFileURL(join(root, 'src/prediction/usage.ts')).href);
  const candidate = '继续检查合成测试结果并复核修改🙂';
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let calls = 0;
  const messages = new WeakSet<object>();
  pi.registerProvider('composer-local', {
    baseUrl: 'http://127.0.0.1:1', api: 'composer-local', apiKey: 'local-synthetic-only',
    models: ['local', 'other'].map(id => ({ id, name: id, input: ['text'] as ['text'], reasoning: false, cost, contextWindow: 8192, maxTokens: 1024 })),
    streamSimple(model) {
      log('main-request');
      const stream = createAssistantMessageEventStream();
      const message = { role: 'assistant' as const, content: [{ type: 'text' as const, text: '合成审阅发现尚待复核的改动' }], api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: 'stop' as const, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost } };
      stream.push({ type: 'done', reason: 'stop', message }); stream.end(); return stream;
    },
  });
  createExtension(pi, {
    provider: { supports: () => { log('prediction-supports'); return fixture !== 'unsupported'; }, async run() { calls++; log('prediction-request', { calls }); return { text: candidate }; } },
    ledger: createPredictionLedger({ agentDir: process.env.PI_CODING_AGENT_DIR }),
  });
  pi.on('input', event => { log('public-input', { source: event.source, text: event.text }); });
  pi.on('before_agent_start', event => { if (event.messageType === 'user') log('before_agent_start', { prompt: event.prompt }); });
  pi.on('message_start', event => { messages.add(event.message); log('message_start', { role: event.message.role }); });
  pi.on('turn_end', (event, ctx) => {
    const entry = ctx.sessionManager.getEntry(event.messageEntryId);
    log('turn_end', { identity: entry?.type === 'message' && messages.has(entry.message), outcome: event.outcome });
    if (entry?.parentId) {
      const parent = ctx.sessionManager.getEntry(entry.parentId);
      log('user-entry-identity', { type: parent?.type, role: parent?.type === 'message' ? parent.message.role : undefined,
        identity: parent?.type === 'message' && messages.has(parent.message) });
    }
  });
  pi.on('agent_settled', (_event, ctx) => {
    log('settled', { calls, idle: ctx.isIdle(), pending: ctx.hasPendingMessages(), mode: ctx.mode,
      streamSimple: 'streamSimple' in ctx.modelRegistry, sessionFile: !!ctx.sessionManager.getSessionFile(),
      leaf: ctx.sessionManager.getLeafId(), text: ctx.ui.getEditorText() });
  });
  pi.on('session_start', (_event, ctx) => {
    ctx.ui.onTerminalInput(data => {
      const start = performance.now();
      queueMicrotask(() => {
        const text = ctx.ui.getEditorText();
        log('input-timing', { key: Buffer.from(data).toString('hex'), elapsedMs: performance.now() - start, text });
        log('handleInput', { text, data });
      });
      return undefined;
    });
    log('ready', { enabled: profile.enabled, fixture });
  });
  pi.registerCommand('fixture-state', { description: '隔离夹具公开状态', handler: async (_args, ctx) => { log('state', { text: ctx.ui.getEditorText(), calls }); } });
  pi.registerCommand('fixture-model', { description: '隔离夹具模型切换', handler: async (_args, ctx) => {
    const model = ctx.modelRegistry.find('composer-local', 'other'); assert.ok(model); await pi.setModel(model); log('model-changed', { calls });
  } });
}
