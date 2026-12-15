import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

// 只在独立 HOME/agent/cwd/session 中运行；回滚阶段由 CLI 加载公开包默认入口。
export default async function (pi: ExtensionAPI) {
  const root = realpathSync(process.env.PUBLISHED_ROLLBACK_PACKAGE!);
  const stage = process.env.PUBLISHED_ROLLBACK_STAGE!;
  assert.ok(stage === 'candidate' || stage === 'published');
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.name, '@jackice/pi-prompt');
  assert.equal(manifest.version, '0.4.3');
  const log = (event: string, fields: object = {}) => appendFileSync(process.env.PUBLISHED_ROLLBACK_LOG!, JSON.stringify({ event, stage, pid: process.pid, at: performance.now(), ...fields }) + '\n');
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  // prefix 由 runner 在两阶段原地替换；静态导入会误载工作区而不是被测安装。
  const { buildUsageLedger } = await import(pathToFileURL(join(root, 'src/status/usage.ts')).href);
  const snapshot = (ctx: ExtensionContext) => {
    const file = ctx.sessionManager.getSessionFile();
    const entries = ctx.sessionManager.getEntries();
    return {
      session: file, sessionId: ctx.sessionManager.getSessionId(), leaf: ctx.sessionManager.getLeafId(),
      messageIds: entries.filter(entry => entry.type === 'message' && (entry.message.role === 'user' || entry.message.role === 'assistant')).map(entry => entry.id),
      nativeSystemMessageIds: entries.filter(entry => entry.type === 'message' && entry.message.role === 'system').map(entry => entry.id),
      entryIds: entries.map(entry => entry.id),
      usage: buildUsageLedger(entries), text: ctx.ui.getEditorText(),
      sessionSha256: file ? createHash('sha256').update(readFileSync(file)).digest('hex') : null,
    };
  };
  pi.registerProvider('published-rollback-local', {
    baseUrl: 'http://127.0.0.1:1', api: 'published-rollback-local', apiKey: 'synthetic-only',
    models: [{ id: 'local', name: 'local', input: ['text'], reasoning: false, cost, contextWindow: 8192, maxTokens: 1024 }],
    streamSimple(model, context) {
      log('main-request', { roles: context.messages.map(message => message.role) });
      const stream = createAssistantMessageEventStream();
      const message = {
        role: 'assistant' as const, content: [{ type: 'text' as const, text: stage === 'candidate' ? '合成候选主轮完成，等待本地回滚检查' : '公开旧包合成主轮完成，输入与历史仍可用' }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop' as const,
        usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 7, cost },
      };
      stream.push({ type: 'done', reason: 'stop', message }); stream.end(); return stream;
    },
  });
  if (stage === 'candidate') {
    // 使用候选已安装实现及真实磁盘账本；仅 provider 是无网络的合成注入。
    const { createExtension } = await import(pathToFileURL(join(root, 'src/integration/pi.ts')).href);
    const { createPredictionLedger } = await import(pathToFileURL(join(root, 'src/prediction/usage.ts')).href);
    const ledger = createPredictionLedger({ agentDir: process.env.PI_CODING_AGENT_DIR! });
    createExtension(pi, {
      provider: { supports: () => true, run: async () => {
        log('prediction-request');
        return { text: '继续检查合成回滚结果', usageKnown: true, usage: { input: 101, output: 103 } };
      } },
      ledger: {
        started: async (record: { requestId: string }) => { await ledger.started(record); log('ledger-started', { requestId: record.requestId }); },
        finished: async (record: { requestId: string; status: string }) => { await ledger.finished(record); log('ledger-finished', { requestId: record.requestId, status: record.status }); },
      },
    });
  }
  pi.on('session_start', (_event, ctx) => {
    ctx.ui.onTerminalInput(data => {
      queueMicrotask(() => log('handleInput', { data, text: ctx.ui.getEditorText() }));
      return undefined;
    });
    // 新会话在第一轮前可能尚未创建 JSONL，故只对恢复会话取文件快照。
    log('ready', { session: ctx.sessionManager.getSessionFile(), sessionId: ctx.sessionManager.getSessionId(), leaf: ctx.sessionManager.getLeafId(), text: ctx.ui.getEditorText() });
    if (stage === 'published') log('opened', snapshot(ctx));
  });
  pi.on('turn_end', (event, ctx) => log('anchor', { assistant: event.messageEntryId, leaf: ctx.sessionManager.getLeafId(), outcome: event.outcome }));
  pi.on('agent_settled', (_event, ctx) => log('settled', { idle: ctx.isIdle(), pending: ctx.hasPendingMessages(), ...snapshot(ctx) }));
  pi.on('session_shutdown', event => log('shutdown', { reason: event.reason }));
  pi.registerCommand('published-rollback-state', { description: '读取隔离回滚会话公开状态', handler: async (_args, ctx) => { log('state', snapshot(ctx)); } });
}
