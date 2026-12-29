import { appendFileSync, mkdirSync, readFileSync, renameSync, rmdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createExtension } from '../../src/integration/pi.ts';
import { createPredictionLedger } from '../../src/prediction/usage.ts';

export default function (pi: ExtensionAPI) {
  const log = (event: string, fields: object = {}) => appendFileSync(process.env.MEDIA_F3_LOG!, JSON.stringify({ event, ...fields }) + '\n');
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let turn = 0;
  createExtension(pi, { provider: { supports: () => true, async run(request) {
    log('prediction-request', { turn, assistant: request.source.assistantEntryId });
    return { text: '继续检查本地合成结果', usage: { input: 1, output: 1 } };
  } }, ledger: createPredictionLedger({ agentDir: process.env.PI_CODING_AGENT_DIR! }) });
  pi.registerProvider('media-f3-local', { api: 'media-f3-local', baseUrl: 'http://127.0.0.1:1', apiKey: 'local-only',
    models: [{ id: 'local', name: 'local', input: ['text', 'image'], reasoning: false, cost, contextWindow: 8192, maxTokens: 64 }],
    streamSimple(model, context) {
      turn++;
      log('main-request', { turn, users: context.messages.filter(message => message.role === 'user').map(message => ({
        text: typeof message.content === 'string' ? message.content : message.content.filter(part => part.type === 'text').map(part => part.text).join(''),
        imageCount: typeof message.content === 'string' ? 0 : message.content.filter(part => part.type === 'image').length,
      })) });
      const stream = createAssistantMessageEventStream();
      const message = { role: 'assistant' as const, content: [{ type: 'text' as const, text: '本地合成检查完成，请继续复核' }], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop' as const, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost } };
      setTimeout(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); }, 1100);
      return stream;
    },
  });
  pi.on('message_start', (event, ctx) => {
    if (event.message.role !== 'assistant' || turn !== 1 || !['1', 'failure', 'failure-off'].includes(process.env.MEDIA_F3_METADATA ?? '')) return;
    const user = ctx.sessionManager.getBranch().filter(entry => entry.type === 'message' && entry.message.role === 'user').at(-1);
    if (!user) throw new Error('未找到持久化用户条目');
    const file = ctx.sessionManager.getSessionFile()!;
    const disk = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    if (!disk.some(entry => entry.id === user.id)) throw new Error('用户条目尚未落盘');
    const before = ctx.sessionManager.getLeafId();
    // 这里只探测同类型叶子效应；不是已实现协议或合法媒体元数据的生产写入。
    if (process.env.MEDIA_F3_METADATA?.startsWith('failure')) {
      const backup = `${file}.h0-backup`;
      const bytesBefore = readFileSync(file);
      const shaBefore = createHash('sha256').update(bytesBefore).digest('hex');
      renameSync(file, backup);
      let appendError: NodeJS.ErrnoException | undefined;
      try {
        mkdirSync(file);
        try { pi.appendEntry('pi-prompt.attachments', { version: 1, userEntryId: user.id, attachments: [] }); }
        catch (error) { appendError = error as NodeJS.ErrnoException; }
      } finally {
        rmdirSync(file);
        renameSync(backup, file);
      }
      const bytesAfter = readFileSync(file);
      const shaAfter = createHash('sha256').update(bytesAfter).digest('hex');
      if (bytesAfter.length !== bytesBefore.length || shaAfter !== shaBefore) throw new Error('故障探针恢复后会话大小或摘要改变');
      if (appendError?.code !== 'EISDIR') throw new Error(`未观察到预期EISDIR：${appendError?.code ?? 'NO_ERROR'}`, { cause: appendError });
      const after = ctx.sessionManager.getLeafId();
      if (after !== before) throw new Error('宿主追加失败未回滚到原叶子');
      log('metadata-failure-probe', { before, after, userId: user.id, userOnDisk: true, appendFailed: true,
        errorCode: appendError.code, errorMessage: appendError.message, bytesBefore: bytesBefore.length, bytesAfter: bytesAfter.length, shaBefore, shaAfter,
        scope: '隔离会话文件临时替换目录，finally恢复；已核实EISDIR和恢复前后文件身份' });
      return;
    }
    pi.appendEntry('pi-prompt.attachments', { version: 1, userEntryId: user.id, attachments: [] });
    const after = ctx.sessionManager.getLeafId();
    const parent = ctx.sessionManager.getEntry(after!)?.parentId;
    if (parent !== user.id) throw new Error('metadata parent不等于已落盘userId');
    log('metadata-probe', { before, after, parent, userId: user.id, userOnDisk: true });
  });
  pi.on('agent_settled', (_event, ctx) => log('settled', { turn, leaf: ctx.sessionManager.getLeafId(), branch: ctx.sessionManager.getBranch().map(entry => ({ id: entry.id, parent: entry.parentId, type: entry.type, customType: entry.type === 'custom' ? entry.customType : undefined })) }));
  pi.on('session_start', (_event, ctx) => {
    ctx.ui.onTerminalInput(data => { queueMicrotask(() => log('handleInput', { data, text: ctx.ui.getEditorText() })); return undefined; });
    log('ready');
  });
}
