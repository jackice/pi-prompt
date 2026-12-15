import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream, getCurrentSystemPrompt, type AssistantMessage } from '@earendil-works/pi-ai';
import { CURSOR_MARKER, matchesKey, visibleWidth } from '@earendil-works/pi-tui';
import { BandEditor } from '../../src/composer/native-editor.ts';

// 仅测试夹具：共享字段不含正文、编辑器或认证；用于观察 reload 是否替换实例。
const key = Symbol.for('pi-prompt.h0-2026-12-11');
type Shared = { instances: number; active: boolean; release?: () => void };
const scope = globalThis as typeof globalThis & { [key]?: Shared };
const shared = scope[key] ??= { instances: 0, active: false };
const instance = ++shared.instances;
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const sideSystem = '仅在内存运行的独立 H0 预测夹具';

export default function (pi: ExtensionAPI) {
  const path = process.env.PI_PREDICTION_PROBE_LOG;
  assert.ok(path, '缺少隔离日志路径');
  const log = (event: string, data: object = {}) => appendFileSync(path, JSON.stringify({ event, instance, at: performance.now(), ...data }) + '\n');
  let anchor: string | undefined;
  let settledAt = 0;
  const sideOpened = Promise.withResolvers<void>();
  log('delta-instance', { processId: process.pid });
  pi.registerProvider('h0-delta', {
    baseUrl: 'http://127.0.0.1:1', api: 'h0-local', apiKey: '$PI_PREDICTION_PROBE_KEY',
    models: [{ id: 'local', name: '隔离差异夹具', input: ['text'], reasoning: false, cost, contextWindow: 8192, maxTokens: 1024 }],
    streamSimple(model, transcript, options) {
      assert.equal(options?.apiKey, 'isolated fixture only');
      const stream = createAssistantMessageEventStream();
      const result: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: '合成回复' }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop',
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost } };
      const finish = () => { stream.push({ type: 'done', reason: 'stop', message: result }); stream.end(); };
      if (getCurrentSystemPrompt(transcript.messages) === sideSystem) {
        assert.equal(shared.active, false);
        shared.active = true;
        shared.release = finish;
        options?.signal?.addEventListener('abort', () => log('delta-side-aborted', { active: shared.active }), { once: true });
        log('delta-side-open', { sessionId: options?.sessionId, toolCount: 0 });
        sideOpened.resolve();
      } else { log('delta-main-request'); finish(); }
      return stream;
    },
  });
  pi.on('turn_end', (event, ctx) => {
    anchor = event.messageEntryId;
    const entry = ctx.sessionManager.getEntry(anchor);
    log('delta-turn-anchor', { anchor, leaf: ctx.sessionManager.getLeafId(), type: entry?.type,
      role: entry?.type === 'message' ? entry.message.role : undefined, outcome: event.outcome });
  });
  pi.on('agent_settled', (event, ctx) => {
    settledAt = performance.now();
    log('delta-settled', { anchor, leaf: ctx.sessionManager.getLeafId(), idle: ctx.isIdle(), pending: ctx.hasPendingMessages(), aborted: event.aborted });
    setTimeout(() => {
      const entry = anchor ? ctx.sessionManager.getEntry(anchor) : undefined;
      log('delta-delayed-anchor', { delayMs: performance.now() - settledAt, anchor, leaf: ctx.sessionManager.getLeafId(),
        present: entry?.type === 'message' && entry.message.role === 'assistant', idle: ctx.isIdle(), pending: ctx.hasPendingMessages() });
    }, 150);
  });
  pi.on('session_start', (event, ctx) => {
    log('delta-start', { reason: event.reason, mode: ctx.mode, active: shared.active });
    ctx.ui.setEditorComponent((tui, theme, keys) => {
      let lastWidth = 0;
      let lastState = '';
      class ObservedEditor extends BandEditor {
        override handleInput(data: string) {
          log('delta-input-before', { key: Buffer.from(data).toString('hex'), right: matchesKey(data, 'right'),
            lastWidth, columns: tui.terminal.columns, rows: tui.terminal.rows, focused: this.focused, autocomplete: this.isShowingAutocomplete() });
          super.handleInput(data);
          log('delta-input-after', { text: this.getText() });
        }
        override render(width: number) {
          const rows = super.render(width);
          const state = JSON.stringify([width, this.focused, this.getText(), this.isShowingAutocomplete()]);
          if (lastState !== state) {
            lastState = state;
            lastWidth = width;
            log('delta-frame', { width, columns: tui.terminal.columns, focused: this.focused, autocomplete: this.isShowingAutocomplete(), text: this.getText(), mapping: this.getFrame()?.mapping.map(item => item.kind),
              rowWidths: rows.map(visibleWidth), markers: rows.filter(row => row.includes(CURSOR_MARKER)).length });
          }
          return rows;
        }
      }
      const editor = new ObservedEditor(tui, theme, keys, { renderTitle: () => 'H0 差异', renderBands: () => ({ status: '仅本地夹具' }), prefix: () => '> ', ascii: () => true });
      ctx.ui.onTerminalInput(data => {
        log('delta-raw-input', { key: Buffer.from(data).toString('hex'), editorFocused: editor.focused });
        return undefined;
      });
      return editor;
    });
  });
  pi.on('session_shutdown', event => log('delta-shutdown', { reason: event.reason, active: shared.active }));
  pi.registerCommand('h0-hold', {
    description: '只在隔离夹具中启动不合作的旁路',
    async handler(_args, ctx) {
      assert.ok(ctx.model);
      const abort = new AbortController();
      const leaf = ctx.sessionManager.getLeafId();
      const stream = ctx.modelRegistry.streamSimple(ctx.model, { systemPrompt: sideSystem,
        messages: [{ role: 'user', content: '合成快照', timestamp: 1 }], tools: [] },
      { signal: abort.signal, sessionId: 'h0-independent', maxTokens: 256, transport: 'sse', cacheRetention: 'none', disableContinuation: true });
      void (async () => {
        await sideOpened.promise;
        abort.abort();
        for await (const _event of stream) { /* 必须排空至终态。 */ }
        await stream.result();
        shared.active = false;
        delete shared.release;
        // 负对照：公开 ctx 在 reload 后拒绝访问；旧终态只能释放自己的物理任务。
        let oldContextRejected = false;
        try { assert.equal(ctx.sessionManager.getLeafId(), leaf); }
        catch (error) { assert.match(String(error), /ctx is stale/); oldContextRejected = true; }
        log('delta-side-ended', { oldContextRejected, active: shared.active });
      })().catch(error => log('suite-fail', { error: String(error) }));
      log('delta-hold-returned');
    },
  });
  pi.registerCommand('h0-release', { description: '释放本次进程中的旧流', async handler() {
    log('delta-release', { active: shared.active, hasRelease: !!shared.release });
    shared.release?.();
  } });
}
