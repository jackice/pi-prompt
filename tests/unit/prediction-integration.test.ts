import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, KeybindingsManager, SessionEntry } from '@earendil-works/pi-coding-agent';
import type * as CodingAgent from '@earendil-works/pi-coding-agent';
import type { EditorTheme, TUI } from '@earendil-works/pi-tui';
import { createExtension } from '../../src/integration/pi.js';
import type { PredictionResult, PredictionSource } from '../../src/prediction/provider.js';
import type { BandEditor } from '../../src/composer/native-editor.js';

vi.mock('@earendil-works/pi-coding-agent', async importOriginal => ({
  ...await importOriginal<typeof CodingAgent>(), VERSION: '1.9.1',
}));
let base = 0;
const cleanups: (() => void)[] = [];
const results: PromiseWithResolvers<PredictionResult>[] = [];
beforeEach(() => { vi.useFakeTimers({ now: 0 }); base += 20000; });
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const result of results.splice(0)) result.resolve({ text: null });
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
  delete process.env.PI_CODING_AGENT_DIR;
});
function harness(options: { enabled?: boolean; supports?: boolean; preset?: string; startWithoutModel?: boolean;
  metadata?: { customType?: string; parentId?: string | null; data?: unknown }; bridgeCount?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'prediction-integration-'));
  process.env.PI_CODING_AGENT_DIR = dir;
  writeFileSync(join(dir, 'pi-prompt.json'), JSON.stringify({ shape: options.preset ?? 'band', attachments: { enabled: false }, composerPredictions: { enabled: options.enabled ?? true }, conversationTimer: { enabled: false } }));
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const commands = new Map<string, Parameters<ExtensionAPI['registerCommand']>[1]['handler']>();
  const entries = new Map<string, SessionEntry>();
  let leaf: string | null = null;
  let factory: ((tui: TUI, theme: EditorTheme, keys: KeybindingsManager) => BandEditor) | undefined;
  let editor: BandEditor | undefined;
  const render = vi.fn();
  const terminal = { rows: 24, columns: 80 };
  const notify = vi.fn();
  const streamSimple = vi.fn(() => { throw new Error('不得调用真实注册表'); });
  const ctx = {
    mode: 'tui', cwd: dir, isIdle: () => true, hasPendingMessages: () => false, thinkingLevel: 'low',
    model: { id: 'local', provider: 'fixture', api: 'fixture-api', name: 'local', contextWindow: 8192 },
    modelRegistry: { streamSimple },
    sessionManager: { getSessionId: () => `s-${base}`, getSessionFile: () => join(dir, 'session.jsonl'), getSessionName: () => undefined,
      getLeafId: () => leaf, getEntry: (id: string) => entries.get(id), getEntries: () => [...entries.values()] },
    getContextUsage: () => undefined,
    ui: { theme: { fg: (_token: string, text: string) => `\u001b[90m${text}\u001b[39m`, bold: (text: string) => text },
      getEditorComponent: () => factory,
      setEditorComponent: (next: typeof factory) => {
        factory = next;
        editor = next?.({ mode: 'fullscreen', terminal, requestRender: render, hasOverlay: () => false } as unknown as TUI,
          { borderColor: (text: string) => text, selectList: {} } as unknown as EditorTheme, { matches: () => false } as unknown as KeybindingsManager);
        if (editor) editor.focused = true;
      }, getEditorText: () => editor?.getText() ?? '', setWidget() {}, notify,
    },
  } as unknown as ExtensionContext;
  const pi = { on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(event, handler),
    registerCommand: (name: string, value: Parameters<ExtensionAPI['registerCommand']>[1]) => commands.set(name, value.handler),
    registerMarkdownTransformer: () => {},
    getThinkingLevel: () => 'low', getSessionName: () => undefined, setSessionName: vi.fn(), exec: vi.fn(async () => ({ stdout: '', code: 0 })),
  } as unknown as ExtensionAPI;
  const outcome = Promise.withResolvers<PredictionResult>(); results.push(outcome);
  const run = vi.fn((_request: { requestId: string; source: PredictionSource; payload: string; signal: AbortSignal }) => outcome.promise);
  const ledger = { started: vi.fn(async () => {}), finished: vi.fn(async () => {}) };
  const deps = { provider: { supports: () => options.supports ?? true, run }, ledger, now: () => base + Date.now() };
  createExtension(pi, deps);
  const emit = (type: string, event: object = {}) => handlers.get(type)?.({ type, ...event }, ctx);
  const model = ctx.model;
  if (options.startWithoutModel) Object.assign(ctx, { model: undefined });
  emit('session_start');
  const selectModel = () => {
    Object.assign(ctx, { model });
    emit('model_select');
  };
  cleanups.push(() => { emit('session_shutdown'); rmSync(dir, { recursive: true, force: true }); });
  const appendMetadata = (id = 'm') => {
    entries.set(id, { type: 'custom', id, parentId: leaf, timestamp: '', customType: 'jackice.message-metrics.v1',
      data: { version: 1, messageEntryId: 'a', telemetry: 'METADATA_NEVER_SEND' }, ...options.metadata });
    leaf = id;
  };
  const round = (source = 'interactive', text = '请审阅修改') => {
    emit('input', { source, text });
    emit('before_agent_start', { messageType: 'user', prompt: text });
    emit('agent_start');
    const user = { role: 'user' as const, content: text, timestamp: 1 };
    emit('message_start', { message: user });
    emit('message_end', { message: user });
    entries.set('u', { type: 'message', id: 'u', parentId: null, timestamp: '', message: user }); leaf = 'u';
    const assistant = { role: 'assistant' as const, content: [{ type: 'text' as const, text: '有两个需要修复的问题' }], stopReason: 'stop' as const,
      timestamp: 2, api: 'fixture-api', provider: 'fixture', model: 'local', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    emit('message_start', { message: assistant });
    const finalAssistant = { ...assistant, content: [...assistant.content] };
    emit('message_end', { message: finalAssistant });
    entries.set('a', { type: 'message', id: 'a', parentId: 'u', timestamp: '', message: finalAssistant }); leaf = 'a';
    if (options.bridgeCount) {
      const anchor = entries.get('a')!;
      anchor.parentId = 'bridge-0';
      for (let index = 0; index < options.bridgeCount; index++) entries.set(`bridge-${index}`, {
        id: `bridge-${index}`, type: 'custom', customType: 'historical', data: {},
        parentId: index + 1 === options.bridgeCount ? 'u' : `bridge-${index + 1}`, timestamp: '',
      });
    }
    if (options.metadata) appendMetadata();
    emit('turn_end', { message: finalAssistant, messageEntryId: 'a', outcome: 'completed' });
    emit('agent_settled', { aborted: false });
  };
  return { run, ledger, outcome, round, emit, appendMetadata, streamSimple, notify, terminal, selectModel, editor: () => editor!,
    preset: (shape: string) => commands.get('prompt-ui')!('preset ' + shape, ctx as ExtensionCommandContext),
    status: async () => { await commands.get('prompt-ui')!('status', ctx as ExtensionCommandContext); return String(notify.mock.calls.at(-1)?.[0]); } };
}

test('真实交互来源稳定结算后只做一次独立预测，派发后输入可前缀续显', async () => {
  const h = harness(); h.round();
  await vi.advanceTimersByTimeAsync(149); expect(h.run).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1); expect(h.run).toHaveBeenCalledTimes(1);
  const request = h.run.mock.calls[0]?.[0];
  expect(request).toMatchObject({ source: { assistantEntryId: 'a', provider: 'fixture', model: 'local' } });
  expect(request?.payload).toContain('请审阅修改');
  h.editor().setText('先修');
  h.outcome.resolve({ text: '先修这两个问题，再复查' });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.editor().render(80).join('\n')).toContain('这两个问题，再复查');
  h.editor().handleInput('\u001b[C');
  expect(h.editor().getText()).toBe('先修这两个问题，再复查');
  expect(h.streamSimple).not.toHaveBeenCalled();
  expect(await h.status()).toContain('requests=1');
  expect(await h.status()).toContain('physical=unknown');
});
test.each(['\u001b[C', '\t'])('不可见灰字不接受，部分可见仍可补全：%j', async key => {
  const h = harness(); h.round(); await vi.advanceTimersByTimeAsync(150);
  const candidate = '请重新运行验收测试';
  h.outcome.resolve({ text: candidate }); await vi.advanceTimersByTimeAsync(0);
  const editor = h.editor();
  editor.setPaddingX(2);

  // 首次绘制前，逻辑候选已可用，但不能被不可见地接受。
  editor.handleInput(key);
  expect(editor.getText()).toBe('');
  expect(editor.render(80).join('')).toContain(candidate);

  // resize 后立即发生的按键不能沿用旧宽屏的绘制凭证。
  h.terminal.columns = 6;
  editor.handleInput(key);
  expect(editor.getText()).toBe('');
  expect(editor.render(6).join('')).not.toContain('请');
  editor.handleInput(key);
  expect(editor.getText()).toBe('');

  // 部分可见时保留完整后缀的接受语义。
  h.terminal.columns = 10;
  const clipped = editor.render(10).join('');
  expect(clipped).toContain('请');
  expect(clipped).not.toContain(candidate);
  editor.handleInput(key);
  expect(editor.getText()).toBe(candidate);
  expect(h.run).toHaveBeenCalledTimes(1);
});
test('启动无模型，选模型后下一次有效问答恰好派发一次', async () => {
  const h = harness({ startWithoutModel: true });
  expect(await h.status()).toContain('predictions=unsupported');
  h.selectModel();
  expect(h.run).not.toHaveBeenCalled();
  h.round();
  await vi.advanceTimersByTimeAsync(150);
  expect(h.run).toHaveBeenCalledTimes(1);
  expect(h.ledger.started).toHaveBeenCalledTimes(1);
  expect(h.run.mock.calls[0]?.[0].source.model).toBe('local');
});
test('启动无模型且功能未启用，选模型后仍不派发', async () => {
  const h = harness({ startWithoutModel: true, enabled: false });
  h.selectModel(); h.round(); await vi.advanceTimersByTimeAsync(150);
  expect(h.run).not.toHaveBeenCalled();
  expect(h.ledger.started).not.toHaveBeenCalled();
});

test('原生预设中选择模型，切回状态带后才启用原有补全配置', async () => {
  const h = harness({ startWithoutModel: true, preset: 'native' });
  h.selectModel();
  expect(await h.status()).toContain('predictions=unsupported');
  await h.preset('band');
  h.round(); await vi.advanceTimersByTimeAsync(150);
  expect(h.run).toHaveBeenCalledTimes(1);
});
test.each([{ enabled: false }, { supports: false }, { preset: 'native' }])('未许可 %j 不派发也不写 started', async options => {
  const h = harness(options); h.round(); await vi.advanceTimersByTimeAsync(150);
  expect(h.run).not.toHaveBeenCalled(); expect(h.ledger.started).not.toHaveBeenCalled(); expect(h.streamSimple).not.toHaveBeenCalled();
});
test('派发前非空草稿不请求', async () => {
  const h = harness(); h.round(); h.editor().setText('我的草稿'); await vi.advanceTimersByTimeAsync(150);
  expect(h.run).not.toHaveBeenCalled(); expect(h.ledger.started).not.toHaveBeenCalled();
});
test('转发来源不进入预测上下文', async () => {
  const h = harness(); h.round('extension'); await vi.advanceTimersByTimeAsync(150);
  expect(h.run).not.toHaveBeenCalled();
});
test('模型或树来源变化后迟到结果不显示', async () => {
  const h = harness(); h.round(); await vi.advanceTimersByTimeAsync(150); expect(h.run).toHaveBeenCalledTimes(1);
  h.emit('model_select'); h.outcome.resolve({ text: '不能显示旧建议' }); await vi.advanceTimersByTimeAsync(0);
  expect(h.editor().render(80).join('\n')).not.toContain('不能显示旧建议');
});

test('单一合法指标叶子可请求且指标数据永不进入预测payload', async () => {
  const h = harness({ metadata: {} }); h.round();
  await vi.advanceTimersByTimeAsync(150);
  expect(h.run).toHaveBeenCalledTimes(1);
  expect(h.run.mock.calls[0]?.[0].payload).toContain('请审阅修改');
  expect(h.run.mock.calls[0]?.[0].payload).not.toMatch(/METADATA_NEVER_SEND|telemetry|message-metrics/);
  h.editor().setText('先修');
  h.outcome.resolve({ text: '先修这两个问题，再复查' }); await vi.advanceTimersByTimeAsync(0);
  expect(h.editor().render(80).join('')).toContain('这两个问题，再复查');
  h.editor().handleInput('\u001b[C');
  expect(h.editor().getText()).toBe('先修这两个问题，再复查');
  expect(h.streamSimple).not.toHaveBeenCalled();
});
test.each([
  { customType: 'unknown' }, { parentId: 'u' }, { data: { version: 1, messageEntryId: 'another' } },
  { data: { version: 2, messageEntryId: 'a' } }, { data: [] },
])('错误指标或未知UI叶子继续零派发：%j', async metadata => {
  const h = harness({ metadata }); h.round(); await vi.advanceTimersByTimeAsync(150);
  expect(h.run).not.toHaveBeenCalled(); expect(h.ledger.started).not.toHaveBeenCalled();
});
test('两条指标链不能越过，派发前新增叶子亦撤销', async () => {
  const h = harness({ metadata: {} }); h.round(); h.appendMetadata('m-next');
  await vi.advanceTimersByTimeAsync(150);
  expect(h.run).not.toHaveBeenCalled();
});
test('派发后指标leaf变化使迟到结果和接受都失效', async () => {
  const h = harness({ metadata: {} }); h.round(); await vi.advanceTimersByTimeAsync(150);
  expect(h.run).toHaveBeenCalledTimes(1);
  h.appendMetadata('m-next'); h.outcome.resolve({ text: '不能显示旧建议' }); await vi.advanceTimersByTimeAsync(0);
  expect(h.editor().render(80).join('\n')).not.toContain('不能显示旧建议');
  h.editor().handleInput('\u001b[C'); expect(h.editor().getText()).toBe('');
});
test.each([{ bridgeCount: 125, requests: 1 }, { bridgeCount: 126, requests: 0 }])(
  '指标读取计入128预算：%j', async ({ bridgeCount, requests }) => {
    const h = harness({ metadata: {}, bridgeCount }); h.round(); await vi.advanceTimersByTimeAsync(150);
    expect(h.run).toHaveBeenCalledTimes(requests);
  });
