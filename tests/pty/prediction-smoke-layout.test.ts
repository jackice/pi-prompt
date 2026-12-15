import { afterEach, expect, test, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type * as FileSystem from 'node:fs';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Api, Context, Model, ModelsSimpleStreamOptions } from '@earendil-works/pi-ai';
import { streamSimple as streamCodex } from '@earendil-works/pi-ai/api/openai-codex-responses';
import { streamSimple as streamCompletions } from '@earendil-works/pi-ai/api/openai-completions';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import liveSmoke, { prepareFrozenBatch } from './prediction-live-smoke.ts';
import deepseekSmoke, { prepareFrozenDeepSeekBatch } from './prediction-deepseek-smoke.ts';

const io = vi.hoisted(() => ({
  reference: undefined as string | undefined,
  rows: [] as Record<string, unknown>[],
  complete: undefined as (() => void) | undefined,
}));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof FileSystem>();
  return {
    ...fs,
    readFileSync(path: Parameters<typeof fs.readFileSync>[0], options?: unknown) {
      if (io.reference && (String(path).endsWith('/f3-metrics-anchor-2026-12-13/quality-reference.json') ||
        String(path).endsWith('/deepseek-quality30-constraints-2026-12-14/reference.json'))) return io.reference;
      return fs.readFileSync(path, options as never);
    },
    appendFileSync(path: Parameters<typeof fs.appendFileSync>[0], data: string, options?: unknown) {
      if (path !== 'offline-layout-probe') return fs.appendFileSync(path, data, options as never);
      const row = JSON.parse(data) as Record<string, unknown>;
      io.rows.push(row);
      if (row.event === 'end') io.complete?.();
    },
  };
});

afterEach(() => {
  io.reference = undefined;
  io.complete = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

type WireBody = Record<string, unknown> & { input: Record<string, unknown>[] };
type Mutation = (body: WireBody, snapshot: string) => void;
const model: Model<'openai-codex-responses'> = {
  id: 'gpt-6-luna', name: 'Offline layout fixture', provider: 'openai-codex', api: 'openai-codex-responses',
  baseUrl: 'https://chatgpt.com/backend-api', input: ['text'], reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384, maxTokens: 256,
};
const deepseekModel: Model<'openai-completions'> = {
  ...model, provider: 'deepseek', id: 'deepseek-flash', api: 'openai-completions', baseUrl: 'https://api.deepseek.com',
  compat: { supportsDeveloperRole: false, supportsStore: false, maxTokensField: 'max_tokens',
    requiresReasoningContentOnAssistantMessages: true },
};
// Synthetic account claim only; no stored credential or host registry is opened.
const apiKey = `fixture.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'offline-layout' } })).toString('base64')}.unsigned`;

async function runOfflineProbe(mutate?: Mutation, endpoint?: string, backend: 'codex' | 'deepseek' = 'codex', freezeCurrent = true, sampleId?: string) {
  const root = new URL('../../', import.meta.url);
  const referencePath = backend === 'codex' ? 'f3-metrics-anchor-2026-12-13/quality-reference.json' :
    'deepseek-quality30-constraints-2026-12-14/reference.json';
  const reference = JSON.parse(readFileSync(new URL(`docs/evidence/conversation-ux/${referencePath}`, root), 'utf8'));
  if (freezeCurrent) reference.sourceHashes = Object.fromEntries(Object.keys(reference.sourceHashes).map(path =>
    [path, createHash('sha256').update(readFileSync(new URL(path, root))).digest('hex')]));
  io.reference = JSON.stringify(reference);
  io.rows = [];
  const snapshot = backend === 'codex' ? prepareFrozenBatch()[0]!.message : '';
  const reachedFetch = vi.fn().mockRejectedValue(new Error('offline transport boundary'));
  vi.stubGlobal('fetch', reachedFetch);
  vi.stubEnv('PI_PREDICTION_LIVE_LOG', 'offline-layout-probe');
  vi.stubEnv('PI_PREDICTION_LIVE_APPROVAL', 'codex-gpt-6-luna-30');
  vi.stubEnv('PI_PREDICTION_QUALITY_RESUME', '');
  vi.stubEnv('DEEPSEEK_SMOKE_LOG', 'offline-layout-probe');
  vi.stubEnv('DEEPSEEK_SMOKE_APPROVAL', `deepseek/deepseek-flash:${sampleId ? '1' : '5'}:${createHash('sha256').update(io.reference).digest('hex')}`);
  if (sampleId) vi.stubEnv('DEEPSEEK_SMOKE_SAMPLE_ID', sampleId);
  const { promise: completed, resolve } = Promise.withResolvers<void>();
  io.complete = resolve;
  let start: (() => unknown) | undefined;
  const base = backend === 'codex' ? model : deepseekModel;
  const selected = { ...base, baseUrl: endpoint ?? base.baseUrl };
  const registry = {
    find: () => selected,
    getProviderAuthStatus: () => ({ configured: true, source: 'stored' }),
    isUsingOAuth: () => true,
    getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
    streamSimple(actual: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions) {
      const streamOptions: ModelsSimpleStreamOptions = {
        ...options, apiKey,
        async onPayload(payload, actualModel) {
          mutate?.(payload as WireBody, snapshot);
          await options?.onPayload?.(payload, actualModel);
        },
      };
      const normalized = normalizeContext(context);
      return actual.api === 'openai-codex-responses' ?
        streamCodex(actual as Model<'openai-codex-responses'>, normalized, streamOptions) :
        streamCompletions(actual as Model<'openai-completions'>, normalized, streamOptions);
    },
  };
  const ctx = { modelRegistry: registry, sessionManager: { getLeafId: () => 'unchanged-main-leaf' } } as unknown as ExtensionContext;
  const extension = backend === 'codex' ? liveSmoke : deepseekSmoke;
  extension({
    on(name: string, callback: (_event: unknown, context: ExtensionContext) => unknown) {
      if (name === 'session_start') start = () => callback({}, ctx);
    },
    getThinkingLevel: () => 'off', getActiveTools: () => [],
  } as unknown as ExtensionAPI);
  start!();
  await completed;
  return { result: io.rows.find(row => row.event === 'result'), rows: io.rows, reachedFetch };
}

test.each([
  ['旧单条JSON user', (body: WireBody, snapshot: string) => {
    body.input = [...body.input.filter(item => item.role === 'developer' || item.role === 'system'),
      { role: 'user', content: [{ type: 'input_text', text: snapshot }] }];
  }],
  ['历史assistant降为user', (body: WireBody) => {
    body.input = body.input.map(item => item.role === 'assistant' ? { ...item, role: 'user' } : item);
  }],
  ['遗漏尾部user预测指令', (body: WireBody) => { body.input.pop(); }],
  ['改写冻结历史正文', (body: WireBody) => {
    const first = body.input.find(item => item.role === 'user')!;
    first.content = [{ type: 'input_text', text: 'not the frozen user text' }];
  }],
  ['附加工具结果', (body: WireBody) => {
    body.input.push({ type: 'function_call_output', call_id: 'untrusted', output: 'private tool result' });
  }],
  ['历史混入图片', (body: WireBody) => {
    const first = body.input.find(item => item.role === 'user')!;
    first.content = [...first.content as unknown[], { type: 'input_image', image_url: 'data:image/png;base64,AA==' }];
  }],
] satisfies [string, Mutation][])('真实请求形状门禁在fetch前拒绝%s', async (_name, mutate) => {
  const { result, rows, reachedFetch } = await runOfflineProbe(mutate);
  expect(reachedFetch).not.toHaveBeenCalled();
  expect(result).toMatchObject({ passed: false, shapeVerified: false, attempts: 0, refusedRetries: 0, usage: 'unknown' });
  expect(rows.at(-1)).toEqual({ event: 'end', status: 'failed' });
});

test('单样本扩展仅派发显式授权的en15', async () => {
  const { rows, reachedFetch } = await runOfflineProbe(undefined, undefined, 'deepseek', true, 'en15');
  expect(rows.filter(row => row.event === 'dispatch').map(row => row.scenario)).toEqual(['en15']);
  expect(reachedFetch).toHaveBeenCalledTimes(1);
});

test('单样本恢复只选择冻结en15且保持原顺序身份', () => {
  const root = new URL('../../', import.meta.url);
  const path = new URL('docs/evidence/conversation-ux/deepseek-quality30-constraints-2026-12-14/reference.json', root);
  const reference = JSON.parse(readFileSync(path, 'utf8'));
  reference.sourceHashes = Object.fromEntries(Object.keys(reference.sourceHashes).map(source =>
    [source, createHash('sha256').update(readFileSync(new URL(source, root))).digest('hex')]));
  const raw = JSON.stringify(reference);
  const referenceHash = createHash('sha256').update(raw).digest('hex');
  const directory = mkdtempSync('/tmp/deepseek-reference-');
  const temporaryPath = `${directory}/reference.json`;
  const temporaryReference = pathToFileURL(temporaryPath);
  writeFileSync(temporaryPath, raw);
  try {
    const batch = prepareFrozenDeepSeekBatch(temporaryReference, referenceHash, 'en15');
    expect(batch.map(row => row.scenario)).toEqual(['en15']);
    expect(() => prepareFrozenDeepSeekBatch(temporaryReference, '0'.repeat(64), 'en15')).toThrow('approval-reference-mismatch');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('实际SDK序列化的历史角色及尾部指令通过门禁，缺原始usage仍未知且只派发一次', async () => {
  const { result, reachedFetch } = await runOfflineProbe();
  expect(reachedFetch).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ shapeVerified: true, attempts: 1, refusedRetries: 0, usage: 'unknown' });
});

test('形状通过也不能绕过冻结endpoint', async () => {
  const { result, reachedFetch } = await runOfflineProbe(undefined, 'https://invalid.example/backend-api');
  expect(reachedFetch).not.toHaveBeenCalled();
  expect(result).toMatchObject({ passed: false, shapeVerified: true, attempts: 0, usage: 'unknown' });
});

test.each([
  ['历史assistant降为user', (body: WireBody) => {
    body.messages = (body.messages as Record<string, unknown>[]).map(item => item.role === 'assistant' ? { ...item, role: 'user' } : item);
  }],
  ['遗漏尾部预测指令', (body: WireBody) => { (body.messages as unknown[]).pop(); }],
  ['历史混入私有thinking', (body: WireBody) => {
    const assistant = (body.messages as Record<string, unknown>[]).find(item => item.role === 'assistant')!;
    assistant.reasoning_content = 'private reasoning';
  }],
] satisfies [string, Mutation][])('DeepSeek实际序列化门禁拒绝%s', async (_name, mutate) => {
  const { result, reachedFetch } = await runOfflineProbe(mutate, undefined, 'deepseek');
  expect(reachedFetch).not.toHaveBeenCalled();
  expect(result).toMatchObject({ passed: false, shapeVerified: false, payloadObserved: true, attempts: 0, usage: 'unknown' });
});

test('DeepSeek实际字符串历史及空reasoning兼容封装通过，usage不从历史零值推断', async () => {
  const { result, reachedFetch } = await runOfflineProbe(undefined, undefined, 'deepseek');
  expect(reachedFetch).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ shapeVerified: true, attempts: 1, refusedRetries: 0, usage: 'unknown' });
});

test('DeepSeek同样拒绝非冻结endpoint', async () => {
  const { result, reachedFetch } = await runOfflineProbe(undefined, 'https://invalid.example', 'deepseek');
  expect(reachedFetch).not.toHaveBeenCalled();
  expect(result).toMatchObject({ passed: false, shapeVerified: true, attempts: 0, usage: 'unknown' });
});

test('DeepSeek旧reference源码漂移在registry派发前拒绝', async () => {
  const { rows, reachedFetch } = await runOfflineProbe(undefined, undefined, 'deepseek', false);
  expect(reachedFetch).not.toHaveBeenCalled();
  expect(rows).toEqual([{ event: 'end', status: 'failed', reason: 'sanitized-error' }]);
});
