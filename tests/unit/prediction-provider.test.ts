import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, realpath, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPredictionLedger, aggregatePredictionUsage } from '../../src/prediction/usage.js';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, ModelsSimpleStreamOptions } from '@earendil-works/pi-ai';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import * as providerModule from '../../src/prediction/provider.js';
import * as contextModule from '../../src/prediction/context.js';

const source = { sessionId: 'main-session', assistantEntryId: 'entry', identity: 'identity', provider: 'openai-codex', model: 'fixture', api: 'openai-codex-responses', hostVersion: '1.9.1' };
const history = [
  { role: 'user', text: '先审阅，不要修改', truncated: true },
  { role: 'assistant', text: '发现边界问题', truncated: false },
  { role: 'user', text: '只说明原因', truncated: false },
  { role: 'assistant', text: '原因仍有一项待澄清', truncated: true },
];
const request = () => ({ requestId: 'prediction-request', source, payload: JSON.stringify({ messages: history }), signal: new AbortController().signal });
const model = { provider: source.provider, id: source.model, api: source.api } as NonNullable<ExtensionContext['model']>;
const message = (text = '继续检查边界', stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage => ({
  role: 'assistant', provider: source.provider, model: source.model, api: source.api,
  content: [{ type: 'text', text }], timestamp: 1, stopReason,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});

describe('正式 registry 门禁', () => {
  it('提供 factory 且空支持集合不会认证或派发，直接 run 也不能绕过', async () => {
    expect(providerModule).toHaveProperty('createRegistryPredictionProvider');
    const streamSimple = vi.fn();
    const auth = vi.fn();
    const context = { model, modelRegistry: { streamSimple, getApiKeyAndHeaders: auth } } as unknown as ExtensionContext;
    const provider = providerModule.createRegistryPredictionProvider({ getContext: () => context, hostVersion: '1.9.1' });
    expect(provider.supports(source)).toBe(false);
    await expect(provider.run(request())).rejects.toThrow();
    expect(streamSimple).not.toHaveBeenCalled();
    expect(auth).not.toHaveBeenCalled();
    expect(providerModule.VERIFIED_PREDICTION_COMBINATIONS).toEqual([
      { provider: 'deepseek', model: 'deepseek-flash', api: 'openai-completions' },
    ]);
    expect(Object.isFrozen(providerModule.VERIFIED_PREDICTION_COMBINATIONS)).toBe(true);
  });

  it('只允许明确批准的DeepSeek试用组合且拒绝其它宿主', () => {
    const selected = { provider: 'deepseek', id: 'deepseek-flash', api: 'openai-completions' };
    const context = { model: selected, modelRegistry: { streamSimple: vi.fn() } } as unknown as ExtensionContext;
    const candidate = { ...source, provider: selected.provider, model: selected.id, api: selected.api, hostVersion: '1.9.1' };
    const provider = providerModule.createRegistryPredictionProvider({ getContext: () => context, hostVersion: '1.9.1' });
    expect(provider.supports(candidate)).toBe(true);
    expect(provider.supports({ ...candidate, model: 'other' })).toBe(false);
    expect(provider.supports({ ...candidate, hostVersion: '1.9.2' })).toBe(false);
  });

  it.each(['1.7.0', '1.9.0', '1.9.2', '1.9.1'])('宿主 %s 缺失公开能力时关闭', hostVersion => {
    const provider = providerModule.createRegistryPredictionProvider({ getContext: () => undefined, hostVersion });
    expect(provider.supports(source)).toBe(false);
  });
});

describe('隔离 registry transport（不构成产品授权）', () => {
  function fixture(final = message(), raw?: unknown, terminal = true) {
    const stream = createAssistantMessageEventStream();
    let drained = false;
    const streamSimple = vi.fn((
      _model: NonNullable<ExtensionContext['model']>,
      _context: Parameters<ExtensionContext['modelRegistry']['streamSimple']>[1],
      options?: ModelsSimpleStreamOptions & { onProviderStreamEvent?: (data: unknown, model: NonNullable<ExtensionContext['model']>) => void },
    ) => {
      options?.onProviderStreamEvent?.(raw, model);
      queueMicrotask(() => {
        for (let index = 0; index < 512; index++) stream.push({ type: 'text_delta', contentIndex: 0, delta: '忽略 partial', partial: final });
        if (terminal) stream.push({ type: 'done', reason: final.stopReason === 'stop' ? 'stop' : 'length', message: final });
        drained = true;
        stream.end(final);
      });
      return stream;
    });
    return { registry: { streamSimple }, streamSimple, drained: () => drained };
  }

  it('固定独立上下文和传输约束，完整 drain 后仅解析最终文本', async () => {
    const fixtureCase = fixture();
    const input = request();
    const result = await providerModule.runRegistryPredictionTransport({ registry: fixtureCase.registry, model, request: input });
    expect(result).toEqual({ text: '继续检查边界' });
    expect(fixtureCase.drained()).toBe(true);
    expect(fixtureCase.streamSimple).toHaveBeenCalledTimes(1);
    const [sentModel, context, options] = fixtureCase.streamSimple.mock.calls[0]!;
    if (!options) throw new Error('必须提供隔离请求选项');
    expect(sentModel).toBe(model);
    expect(context.tools).toEqual([]);
    expect(context.messages.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(context.messages.map(message => typeof message.content === 'string' ? message.content : message.content.map(block => block.type === 'text' ? block.text : '').join(''))).toEqual([...history.map(message => message.truncated ? `[truncated; tail shown]\n${message.text}` : message.text), contextModule.PREDICTION_INSTRUCTION]);
    expect(context.messages.at(-1)).toMatchObject({ role: 'user', content: contextModule.PREDICTION_INSTRUCTION });
    expect(context.systemPrompt).toBe(contextModule.PREDICTION_SYSTEM_PROMPT);
    expect(context.systemPrompt).not.toContain(contextModule.PREDICTION_INSTRUCTION);
    expect(result.usage).toBeUndefined();
    expect(context.messages[1]).toEqual({
      role: 'assistant', content: [{ type: 'text', text: history[1]!.text }],
      api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', timestamp: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
    expect(options).toMatchObject({ signal: input.signal, sessionId: input.requestId, maxTokens: 256, disableContinuation: true, cacheRetention: 'none', transport: 'sse', maxRetries: 0 });
    expect(options).not.toHaveProperty('reasoning');
    expect(options.sessionId).not.toBe(source.sessionId);
  });

  it('12条历史之外单独追加user指令，不读取原始会话', async () => {
    const messages = Array.from({ length: 12 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', text: `历史${index}`, truncated: false }));
    const f = fixture();
    await providerModule.runRegistryPredictionTransport({ registry: f.registry, model, request: { ...request(), payload: JSON.stringify({ messages }) } });
    const sent = f.streamSimple.mock.calls[0]![1].messages;
    expect(sent.map(message => message.role)).toEqual([...messages.map(message => message.role), 'user']);
    expect(sent.at(-1)?.content).toBe(contextModule.PREDICTION_INSTRUCTION);
  });

  it('SDK历史元数据和尾部指令的序列化也不能突破12KiB', async () => {
    const messages = Array.from({ length: 12 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', text: 'a'.repeat(800), truncated: false }));
    const payload = JSON.stringify({ messages });
    expect(Buffer.byteLength(contextModule.PREDICTION_SYSTEM_PROMPT + contextModule.PREDICTION_INSTRUCTION + payload)).toBeLessThanOrEqual(12 * 1024);
    const f = fixture();
    expect(await providerModule.runRegistryPredictionTransport({ registry: f.registry, model, request: { ...request(), payload } })).toEqual({ text: null });
    expect(f.streamSimple).not.toHaveBeenCalled();
  });

  it('builder为12条满预算历史预留SDK封装空间，保留各条末尾后仍可派发', async () => {
    const entries = Array.from({ length: 12 }, (_, index): contextModule.PredictionEntry => ({
      id: String(index), parentId: index ? String(index - 1) : null, type: 'message',
      message: { role: index % 2 ? 'assistant' : 'user', origin: 'direct', content: 'a'.repeat(795) + String(index).padStart(5, '0'), stopReason: 'stop' },
    }));
    const snapshot = contextModule.buildPredictionContext({ leafId: '11', assistantEntryId: '11', getEntry: id => entries[Number(id)] })!;
    expect(snapshot.messages.every(message => message.truncated)).toBe(true);
    const f = fixture();
    expect(await providerModule.runRegistryPredictionTransport({ registry: f.registry, model, request: { ...request(), payload: snapshot.userMessage } })).toEqual({ text: '继续检查边界' });
    const sent = f.streamSimple.mock.calls[0]![1];
    expect(Buffer.byteLength(sent.systemPrompt! + JSON.stringify(sent.messages))).toBeLessThanOrEqual(12 * 1024);
    expect(snapshot.messages.map(message => message.text.slice(-5))).toEqual(entries.map(entry => entry.id.padStart(5, '0')));
  });

  it('超长模型标识令SDK封装超预算时保守拒绝，不伪造模型弃权或usage', async () => {
    const f = fixture();
    const oversizedModel = { ...model, id: 'm'.repeat(12 * 1024) };
    expect(await providerModule.runRegistryPredictionTransport({ registry: f.registry, model: oversizedModel, request: request() })).toEqual({ text: null });
    expect(f.streamSimple).not.toHaveBeenCalled();
  });

  it.each([
    '{', 'null', '[]', '{}', '{"messages":[]}',
    JSON.stringify({ messages: history.slice(0, 1) }),
    JSON.stringify({ messages: [history[0], { role: 'toolResult', text: '工具秘密', truncated: false }] }),
    JSON.stringify({ messages: [history[0], { ...history[1], text: ['非文本'] }] }),
    JSON.stringify({ messages: [history[0], { role: 'assistant', text: '缺少截断标记' }] }),
    JSON.stringify({ messages: [history[0], { ...history[1], text: '' }] }),
    JSON.stringify({ messages: [history[0], { ...history[1], text: '\ud800' }] }),
    JSON.stringify({ messages: [history[0], { ...history[1], text: 'password=synthetic' }] }),
    JSON.stringify({ messages: [history[0], { ...history[1], thinking: '私有思考' }] }),
    JSON.stringify({ messages: history, systemPrompt: '主系统提示' }),
    JSON.stringify({ messages: [...history, ...history, ...history, ...history] }),
    JSON.stringify({ messages: [history[0], { ...history[1], text: 'a'.repeat(801) }] }),
    ' '.repeat(12 * 1024) + JSON.stringify({ messages: history }),
  ])('非法或超预算快照不派发：%j', async payload => {
    const f = fixture();
    expect(await providerModule.runRegistryPredictionTransport({ registry: f.registry, model, request: { ...request(), payload } })).toEqual({ text: null });
    expect(f.streamSimple).not.toHaveBeenCalled();
  });

  it.each(['length', 'toolUse', 'error', 'aborted', 'deferred'] as const)('非 stop %s 不产候选', async stop => {
    const f = fixture(message('继续检查边界', stop));
    expect((await providerModule.runRegistryPredictionTransport({ registry: f.registry, model, request: request() })).text).toBeNull();
  });

  it.each(['NO_PREDICTION', '第一行\n第二行', 'curl https://example.com', ''])('不安全或弃权输出不产候选：%s', async text => {
    const f = fixture(message(text));
    expect((await providerModule.runRegistryPredictionTransport({ registry: f.registry, model, request: request() })).text).toBeNull();
  });

  it('即使 result 为 stop，缺显式终态也不产候选', async () => {
    const f = fixture(message(), undefined, false);
    expect((await providerModule.runRegistryPredictionTransport({ registry: f.registry, model, request: request() })).text).toBeNull();
  });

  it('工具块混入最终内容不得成为候选', async () => {
    const final = message();
    final.content.push({ type: 'toolCall', id: 'tool', name: 'fixture', arguments: {} });
    const f = fixture(final);
    expect((await providerModule.runRegistryPredictionTransport({ registry: f.registry, model, request: request() })).text).toBeNull();
  });

  it('原始终态 usage 才能证明计量，归一化零值不证明任何消耗', async () => {
    const f = fixture(message(), { type: 'response.completed', response: { usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 3 } } } });
    const result = await providerModule.runRegistryPredictionTransport({ registry: f.registry, model, request: request() });
    expect(result.usage).toEqual({ input: 16, output: 8, totalTokens: 28, cacheRead: 4, reasoningTokens: 3 });
    const temporary = await mkdtemp(join(tmpdir(), 'prediction-provider-ledger-'));
    try {
      const agentDir = await realpath(temporary);
      const ledger = createPredictionLedger({ agentDir });
      const started = { requestId: 'request', sessionId: 'session', assistantEntryId: 'assistant', status: 'started' as const };
      await ledger.started(started);
      await ledger.finished({ ...started, status: 'finished', usage: result.usage });
      const directory = join(agentDir, 'pi-prompt/prediction-usage');
      const file = (await readdir(directory))[0]!;
      const rows = (await readFile(join(directory, file), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      expect(aggregatePredictionUsage(rows).usage).toHaveProperty('reasoningTokens', 3);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });

  it.each([undefined, { type: 'response.completed', response: {} }, { type: 'response.created', response: { usage: { input_tokens: 2, output_tokens: 1 } } }, { type: 'response.completed', response: { usage: { input_tokens: -1, output_tokens: 0 } } }])('缺可信原始 usage 时保持未知', async raw => {
    const f = fixture(message(), raw);
    const result = await providerModule.runRegistryPredictionTransport({ registry: f.registry, model, request: request() });
    expect(result.usage).toBeUndefined();
  });

  it('取消后的 stop 不产生候选且不会重试', async () => {
    const f = fixture();
    const input = request();
    const abort = new AbortController(); abort.abort(); input.signal = abort.signal;
    expect((await providerModule.runRegistryPredictionTransport({ registry: f.registry, model, request: input })).text).toBeNull();
    expect(f.streamSimple).not.toHaveBeenCalled();
  });

  it('禁止复用主 session 身份', async () => {
    const f = fixture();
    await expect(providerModule.runRegistryPredictionTransport({ registry: f.registry, model, request: { ...request(), requestId: source.sessionId } })).rejects.toThrow();
    expect(f.streamSimple).not.toHaveBeenCalled();
  });
});

describe('物理结束与失败边界', () => {
  it('取消只撤候选，忽略 abort 的流仍须等显式终态才能返回', async () => {
    const stream = createAssistantMessageEventStream();
    const streamSimple = vi.fn(() => stream);
    const abort = new AbortController();
    let returned = false;
    const pending = providerModule.runRegistryPredictionTransport({
      registry: { streamSimple }, model, request: { ...request(), signal: abort.signal },
    }).then(result => { returned = true; return result; });
    abort.abort();
    await Promise.resolve();
    expect(returned).toBe(false);
    const final = message();
    stream.push({ type: 'done', reason: 'stop', message: final });
    expect(await pending).toEqual({ text: null });
    expect(streamSimple).toHaveBeenCalledTimes(1);
  });

  it('显式 error 流不返回 partial 或归一化零计量', async () => {
    const stream = createAssistantMessageEventStream();
    const final = message('不应显示', 'error');
    stream.push({ type: 'error', reason: 'error', error: final });
    expect(await providerModule.runRegistryPredictionTransport({
      registry: { streamSimple: () => stream }, model, request: request(),
    })).toEqual({ text: null });
  });

  it('registry 同步失败直接交还调用方且不重试', async () => {
    const streamSimple = vi.fn(() => { throw new Error('离线失败'); });
    await expect(providerModule.runRegistryPredictionTransport({
      registry: { streamSimple }, model, request: request(),
    })).rejects.toThrow('离线失败');
    expect(streamSimple).toHaveBeenCalledTimes(1);
  });
});
