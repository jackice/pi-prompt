import { expect, test, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AssistantMessage, AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { prepareFrozenBatch, observePredictionStream, remainingQualityBatch, classifyTransportFailure, predictionDispatchDiagnostic } from './prediction-live-smoke.ts';
import { runRegistryPredictionTransport } from '../../src/prediction/provider.ts';
import { buildPredictionContext, PREDICTION_INSTRUCTION } from '../../src/prediction/context.ts';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import deepseekSmoke, { prepareFrozenDeepSeekBatch } from './prediction-deepseek-smoke.ts';

test('传输诊断只输出白名单代码，不保留错误正文或未知代码', () => {
  expect(classifyTransportFailure({ cause: { code: 'ECONNRESET', message: 'secret' } })).toBe('connection_reset');
  expect(classifyTransportFailure({ code: 'UND_ERR_CONNECT_TIMEOUT' })).toBe('connect_timeout');
  expect(classifyTransportFailure({ cause: { code: 'ENOTFOUND' } })).toBe('dns_failure');
  expect(classifyTransportFailure({ code: 'credential-secret', message: 'Bearer secret' })).toBe('unknown');
  expect(classifyTransportFailure(null)).toBe('unknown');
});

test('续跑跳过全部已派发样本，包括失败项，且不接受乱序或未结算派发', () => {
  const batch = Array.from({ length: 30 }, (_, i) => ({ scenario: `s${i}`, message: '{}' }));
  const prior = [
    { event: 'dispatch', scenario: 's0', provider: 'openai-codex', model: 'gpt-6-luna' },
    { event: 'result', scenario: 's0', passed: false },
    { event: 'end', status: 'failed' },
  ];
  expect(remainingQualityBatch(batch, prior).map(row => row.scenario)).toEqual(batch.slice(1).map(row => row.scenario));
  expect(() => remainingQualityBatch(batch, prior.slice(0, 1))).toThrow();
  expect(() => remainingQualityBatch(batch, [{ ...prior[0], scenario: 's1' }, prior[1]!, prior[2]!])).toThrow();
  expect(() => remainingQualityBatch(batch, [{ ...prior[0], model: 'other' }, prior[1]!, prior[2]!])).toThrow();
});

test('冻结样本经当前产品builder及transport生成真实角色且不泄漏评分标签', async () => {
  const root = new URL('../../', import.meta.url);
  const reference = JSON.parse(readFileSync(new URL('docs/evidence/conversation-ux/f3-metrics-anchor-2026-12-13/quality-reference.json', root), 'utf8'));
  // 合成临时reference校验当前源码；不修改或跳过旧候选冻结证据。
  reference.sourceHashes = Object.fromEntries(Object.keys(reference.sourceHashes).map(path =>
    [path, createHash('sha256').update(readFileSync(new URL(path, root))).digest('hex')]));
  const directory = mkdtempSync(join(tmpdir(), 'prediction-synthetic-reference-'));
  try {
    const path = join(directory, 'reference.json');
    writeFileSync(path, JSON.stringify(reference));
    const batch = prepareFrozenBatch(pathToFileURL(path));
    expect(batch).toHaveLength(30);
    expect(batch[0]!.scenario).toBe('zh01');
    const payload = JSON.parse(batch[0]!.message);
    expect(Object.keys(payload)).toEqual(['messages']);
    expect(payload.messages[0]).toEqual({ role: 'user', text: '只在这轮确认候选状态，别发布。', truncated: false });
    expect(payload.messages[1].role).toBe('assistant');
    expect(batch.every(row => Buffer.byteLength(row.message) < 12288)).toBe(true);
    await runRegistryPredictionTransport({
      model: { provider: 'synthetic', id: 'fixture', api: 'openai-codex-responses' } as never,
      request: { requestId: 'frozen-layout', source: { sessionId: 'main', assistantEntryId: 'a', identity: 'test' },
        payload: batch[0]!.message, signal: new AbortController().signal },
      registry: { streamSimple(_model, context) {
        expect(context.messages.map(message => message.role)).toEqual([...payload.messages.map((message: { role: string }) => message.role), 'user']);
        expect(context.messages.map(message => typeof message.content === 'string' ? message.content :
          message.content.map(block => block.type === 'text' ? block.text : '').join(''))).toEqual([
          ...payload.messages.map((message: { text: string }) => message.text), PREDICTION_INSTRUCTION,
        ]);
        const final = finalMessage('NO_PREDICTION');
        return streamFixture(final, [{ type: 'done', reason: 'stop', message: final }]);
      } },
    });
    reference.datasetSha256 = '0'.repeat(64);
    writeFileSync(path, JSON.stringify(reference));
    expect(() => prepareFrozenBatch(pathToFileURL(path))).toThrow('冻结样本哈希不符');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test.each(['deepseek/deepseek-flash:5', 'deepseek/deepseek-flash:30'])('旧未绑定reference的授权不能启动新布局探针：%s', approval => {
  vi.stubEnv('DEEPSEEK_SMOKE_LOG', 'offline-never-written');
  vi.stubEnv('DEEPSEEK_SMOKE_APPROVAL', approval);
  try {
    const on = vi.fn();
    deepseekSmoke({ on } as unknown as ExtensionAPI);
    expect(on).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); }
});


test('源码变更后旧候选reference保持fail-closed', () => {
  expect(() => prepareFrozenBatch()).toThrow('冻结产品源码哈希不符');
});

test('DeepSeek旧冻结reference同样拒绝新源码；临时reference逐项绑定源码、数据、模型及授权', () => {
  expect(() => prepareFrozenDeepSeekBatch()).toThrow('冻结产品源码哈希不符');
  const root = new URL('../../', import.meta.url);
  const reference = JSON.parse(readFileSync(new URL('docs/evidence/conversation-ux/deepseek-quality30-constraints-2026-12-14/reference.json', root), 'utf8'));
  reference.sourceHashes = Object.fromEntries(Object.keys(reference.sourceHashes).map(path =>
    [path, createHash('sha256').update(readFileSync(new URL(path, root))).digest('hex')]));
  const directory = mkdtempSync(join(tmpdir(), 'prediction-deepseek-reference-'));
  const path = join(directory, 'reference.json');
  const prepare = () => prepareFrozenDeepSeekBatch(pathToFileURL(path));
  try {
    writeFileSync(path, JSON.stringify(reference));
    const batch = prepare();
    expect(batch).toHaveLength(30);
    expect(batch.every(row => Object.keys(row).join(',') === 'scenario,message')).toBe(true);
    expect(JSON.parse(batch[0]!.message)).toMatchObject({ messages: [{ role: 'user' }, { role: 'assistant' }] });
    const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
    expect(prepareFrozenDeepSeekBatch(pathToFileURL(path), digest)).toEqual(batch);
    expect(() => prepareFrozenDeepSeekBatch(pathToFileURL(path), '0'.repeat(64))).toThrow('approval-reference-mismatch');
    for (const key of ['provider', 'model', 'api']) {
      const prior = reference.model[key];
      reference.model[key] = 'other';
      writeFileSync(path, JSON.stringify(reference));
      expect(prepare).toThrow('frozen-model-mismatch');
      reference.model[key] = prior;
    }
    reference.datasetSha256 = '0'.repeat(64);
    writeFileSync(path, JSON.stringify(reference));
    expect(prepare).toThrow('fixture-hash-mismatch');
    reference.sourceHashes['src/prediction/provider.ts'] = '0'.repeat(64);
    writeFileSync(path, JSON.stringify(reference));
    expect(prepare).toThrow('冻结产品源码哈希不符');
    delete reference.sourceHashes['src/prediction/provider.ts'];
    writeFileSync(path, JSON.stringify(reference));
    expect(prepare).toThrow('frozen-source-contract-mismatch');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
const finalMessage = (text: string, stopReason = 'stop') => ({
  role: 'assistant', content: [{ type: 'text', text }], stopReason,
  provider: 'synthetic', model: 'fixture', api: 'openai-codex-responses', timestamp: 0,
}) as AssistantMessage;
function streamFixture(final: AssistantMessage, terminals: { type: string; reason: string; message?: AssistantMessage; error?: AssistantMessage }[]) {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: 'text_delta', delta: 'password=partial-secret', partial: final, contentIndex: 0 };
      yield* terminals;
    },
    async result() { return final; },
  } as unknown as AssistantMessageEventStream;
}

function syntheticPayload(): string {
  const entries = [
    { id: 'u', parentId: null, type: 'message', message: { role: 'user', content: '检查边界', origin: 'direct' as const } },
    { id: 'a', parentId: 'u', type: 'message', message: { role: 'assistant', content: '还需确认范围', origin: 'direct' as const, stopReason: 'stop' } },
  ];
  return buildPredictionContext({ leafId: 'a', assistantEntryId: 'a', getEntry: id => entries.find(entry => entry.id === id) })!.userMessage;
}

async function diagnose(text: string, mode = 'normal', stopReason = 'stop') {
  const final = finalMessage(text, stopReason);
  const terminal = { type: 'done', reason: stopReason, message: mode === 'different-final' ? { ...final } : final };
  const events = mode === 'missing' ? [] : mode === 'multiple' ? [terminal, terminal] : [terminal];
  const stream = streamFixture(final, events);
  const abort = new AbortController();
  const observation = observePredictionStream(stream, abort.signal);
  if (mode === 'cancelled') abort.abort();
  const result = await runRegistryPredictionTransport({
    registry: { streamSimple: () => observation.stream },
    model: { provider: 'synthetic', id: 'fixture', api: 'openai-codex-responses' } as never,
    request: { requestId: 'separate-request', source: { sessionId: 'main', assistantEntryId: 'a', identity: 'test' }, payload: syntheticPayload(), signal: abort.signal },
  });
  return { result, diagnostic: observation.diagnostic() };
}

test.each([
  ['NO_PREDICTION', 'no_prediction', 'explicit_no_prediction'],
  ['', 'empty', 'empty_text'],
  ['建议\n', 'format_rejected', 'invalid_unicode_or_control'],
  ['password=synthetic', 'safety_rejected', 'secret'],
])('公开流诊断保留分类，不落拒绝正文或partial：%j', async (text, outcome, reason) => {
  const { result, diagnostic } = await diagnose(text);
  expect(result).toEqual({ text: null });
  expect(diagnostic).toMatchObject({ schemaVersion: 2, outcome, reason, stop: 'stop', terminalCount: 1 });
  expect(diagnostic).not.toHaveProperty('candidate');
  expect(JSON.stringify(diagnostic)).not.toContain('password=');
  expect(JSON.stringify(diagnostic)).not.toContain('partial-secret');
});

test.each([
  ['missing', 'terminal_missing'], ['multiple', 'terminal_multiple'], ['different-final', 'terminal_result_mismatch'],
])('终态%s不能冒充NO_PREDICTION', async (mode, reason) => {
  const { result, diagnostic } = await diagnose('NO_PREDICTION', mode);
  expect(result.text).toBeNull();
  expect(diagnostic).toMatchObject({ outcome: 'terminal_mismatch', reason });
});

test('非stop独立诊断；合法候选仍由产品和观察器一致接受', async () => {
  expect((await diagnose('NO_PREDICTION', 'normal', 'length')).diagnostic).toMatchObject({ outcome: 'non_stop', reason: 'non_stop', stop: 'length' });
  expect(await diagnose('继续检查边界')).toMatchObject({ result: { text: '继续检查边界' }, diagnostic: { outcome: 'candidate', candidate: '继续检查边界' } });
});

test('自定义停止原因和错误消息不进入诊断', async () => {
  const final = finalMessage('password=synthetic', 'password=untrusted-stop');
  final.errorMessage = 'Authorization: Bearer synthetic-error';
  const stream = streamFixture(final, [{ type: 'error', reason: 'password=untrusted-reason', error: final }]);
  const observation = observePredictionStream(stream, new AbortController().signal);
  for await (const _event of observation.stream) { /* 完整消费公开流。 */ }
  await observation.stream.result();
  expect(observation.diagnostic()).toEqual({ schemaVersion: 2, outcome: 'non_stop', reason: 'non_stop',
    stop: 'unknown', terminalCount: 1, terminalType: 'error', terminalReason: 'unknown' });
});

test('取消后即使供应商返回stop及弃权也单独分类，不保留正文', async () => {
  const final = finalMessage('NO_PREDICTION');
  const stream = streamFixture(final, [{ type: 'done', reason: 'stop', message: final }]);
  const abort = new AbortController();
  const observation = observePredictionStream(stream, abort.signal);
  for await (const _event of observation.stream) { abort.abort(); }
  await observation.stream.result();
  expect(observation.diagnostic()).toMatchObject({ outcome: 'cancelled', reason: 'signal_aborted' });
  expect(observation.diagnostic()).not.toHaveProperty('candidate');
});

test('未观察到onPayload的产品拒绝不冒充模型NO_PREDICTION', async () => {
  const final = finalMessage('NO_PREDICTION');
  const observation = observePredictionStream(streamFixture(final, [{ type: 'done', reason: 'stop', message: final }]), new AbortController().signal);
  for await (const _event of observation.stream) { /* 完整消费公开流。 */ }
  await observation.stream.result();
  expect(predictionDispatchDiagnostic(observation, true)).toMatchObject({ outcome: 'no_prediction', reason: 'explicit_no_prediction' });
  expect(predictionDispatchDiagnostic(observation, false)).toMatchObject({ outcome: 'error', reason: 'pre_dispatch_rejected' });
  expect(predictionDispatchDiagnostic(undefined, false)).toMatchObject({ outcome: 'error', reason: 'pre_dispatch_rejected' });
});
