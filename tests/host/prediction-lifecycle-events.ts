import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import type { ExtensionAPI, ExtensionEvent, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { BandEditor } from '../../src/composer/native-editor.ts';

// 仅调用公开宿主 API；事件记录来自真实调度器，不手动发送宿主事件。
export default function (pi: ExtensionAPI) {
  const path = process.env.PI_PREDICTION_PROBE_LOG;
  assert.ok(path);
  const log = (event: string, data: object = {}) => appendFileSync(path, JSON.stringify({ event, at: performance.now(), ...data }) + '\n');
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let release: (() => void) | undefined;
  let hold = false;
  let firstUser: string | undefined;
  let owner = 0;
  pi.registerProvider('lifecycle', {
    baseUrl: 'http://127.0.0.1:1', api: 'lifecycle-local', apiKey: '$PI_PREDICTION_PROBE_KEY',
    models: ['a', 'b'].map(id => ({ id, name: id, input: ['text'] as ('text')[], reasoning: true, cost, contextWindow: 8192, maxTokens: 1024 })),
    streamSimple(model, _context, options) {
      assert.equal(options?.apiKey, 'isolated fixture only');
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: '合成回复' }], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost } };
      const finish = () => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); };
      log('provider', { hold, model: model.id });
      if (hold) { hold = false; release = finish; } else finish();
      return stream;
    },
  });
  const observe = (event: ExtensionEvent, ctx: ExtensionContext) => {
      const entry = ctx.sessionManager.getEntry(ctx.sessionManager.getLeafId() ?? '');
      if (!firstUser && entry?.parentId) {
        const parent = ctx.sessionManager.getEntry(entry.parentId);
        if (parent?.type === 'message' && parent.message.role === 'user') firstUser = parent.id;
      }
      if (entry?.type === 'message' && entry.message.role === 'user' && !firstUser) firstUser = entry.id;
      const detail = event.type === 'turn_end'
        ? { type: event.type, messageEntryId: event.messageEntryId, outcome: event.outcome }
        : event.type === 'session_before_tree' ? { type: event.type } : event;
      log(event.type, { detail, leaf: ctx.sessionManager.getLeafId(), session: ctx.sessionManager.getSessionId(), idle: ctx.isIdle(), pending: ctx.hasPendingMessages(), model: ctx.model?.id, thinking: ctx.thinkingLevel });
  };
  pi.on('model_select', observe);
  pi.on('thinking_level_select', observe);
  pi.on('session_before_tree', observe);
  pi.on('session_tree', observe);
  pi.on('session_before_switch', observe);
  pi.on('session_before_fork', observe);
  pi.on('session_before_compact', observe);
  pi.on('session_start', observe);
  pi.on('agent_start', observe);
  pi.on('agent_settled', observe);
  pi.on('turn_end', observe);
  pi.on('session_start', (_event, ctx) => {
    ctx.ui.setEditorComponent((tui, theme, keys) => {
      const id = ++owner;
      class Observed extends BandEditor {
        override setText(text: string) { log('setText-before', { owner: id, text, focused: this.focused }); super.setText(text); log('setText-after', { owner: id, text: this.getText() }); }
        override render(width: number) { const rows = super.render(width); log('frame', { owner: id, focused: this.focused, text: this.getText(), width, overlay: tui.hasOverlay() }); return rows; }
        override handleInput(data: string) { log('input', { owner: id, hex: Buffer.from(data).toString('hex'), focused: this.focused }); super.handleInput(data); log('input-after', { text: this.getText() }); }
      }
      log('owner-created', { owner: id });
      return new Observed(tui, theme, keys, { renderTitle: () => '生命周期', renderBands: () => ({ status: '本地夹具' }), prefix: () => '> ', ascii: () => true });
    });
  });
  pi.registerCommand('lc-model', { description: '切换模型', async handler(_args, ctx) { const model = ctx.modelRegistry.getAvailable().find(m => m.provider === 'lifecycle' && m.id === 'b'); assert.ok(model); await pi.setModel(model); log('model-return'); } });
  pi.registerCommand('lc-effort', { description: '切换 effort', async handler() { pi.setThinkingLevel('high'); log('effort-return'); } });
  pi.registerCommand('lc-tree', { description: '切树', async handler(_args, ctx) { assert.ok(firstUser); log('tree-call'); log('tree-return', await ctx.navigateTree(firstUser, { summarize: false })); } });
  pi.registerCommand('lc-fork', { description: '切分支', async handler(_args, ctx) { assert.ok(firstUser); log('fork-call'); log('fork-return', await ctx.fork(firstUser)); } });
  pi.registerCommand('lc-new', { description: '新会话', async handler(_args, ctx) { log('new-call'); log('new-return', await ctx.newSession()); } });
  pi.registerCommand('lc-text', { description: '宿主改草稿和已排队重绘', async handler(_args, ctx) { ctx.ui.setEditorText('宿主草稿'); log('text-return'); } });
  pi.registerCommand('lc-owner', { description: '交还原生编辑器', async handler(_args, ctx) { log('owner-before'); ctx.ui.setEditorComponent(undefined); log('owner-after'); } });
  pi.registerCommand('lc-overlay', { description: '真实 overlay', async handler(_args, ctx) { log('overlay-before'); await ctx.ui.custom<void>((tui, _theme, _keys, done) => ({ render: () => { log('overlay-frame', { overlay: tui.hasOverlay() }); return ['生命周期覆盖层']; }, invalidate() {}, handleInput() { done(); } }), { overlay: true }); log('overlay-after'); } });
  pi.registerCommand('lc-queue', { description: '真实排队续跑', async handler() { hold = true; pi.sendUserMessage('合成慢回合'); } });
  pi.registerCommand('lc-release', { description: '释放本地回合', async handler() { assert.ok(release); release(); release = undefined; log('released'); } });
}
