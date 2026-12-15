import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { buildPredictionContext, PREDICTION_INSTRUCTION, PREDICTION_SYSTEM_PROMPT, type PredictionEntry } from '../../src/prediction/context.ts';
import { runRegistryPredictionTransport } from '../../src/prediction/provider.ts';
import { classifyPrediction, type PredictionClassification } from '../../src/prediction/parser.ts';

const PROVIDER = 'openai-codex';
const MODEL = 'gpt-6-luna';
const API = 'openai-codex-responses';
const root = new URL('../../', import.meta.url);
const referencePath = new URL('docs/evidence/conversation-ux/f3-metrics-anchor-2026-12-13/quality-reference.json', root);
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
export function prepareFrozenBatch(referenceUrl = referencePath) {
  const reference = JSON.parse(readFileSync(referenceUrl, 'utf8'));
  for (const [path, expected] of Object.entries(reference.sourceHashes)) {
    if (hash(readFileSync(new URL(path, root))) !== expected) throw new Error('冻结产品源码哈希不符');
  }
  const data = readFileSync(new URL(reference.dataset, root), 'utf8');
  if (hash(data) !== reference.datasetSha256) throw new Error('冻结样本哈希不符');
  const batch = data.trimEnd().split('\n').map(line => {
    const { id, messages } = JSON.parse(line) as { id: string; messages: [string, string][] };
    const entries: PredictionEntry[] = messages.map(([role, content], index) => ({
      id: String(index), parentId: index ? String(index - 1) : null, type: 'message',
      message: { role, content, origin: 'direct', stopReason: 'stop' },
    }));
    const leafId = entries.at(-1)!.id;
    const context = buildPredictionContext({ leafId, assistantEntryId: leafId, getEntry: id => entries[Number(id)] });
    if (!context) throw new Error('冻结上下文被产品拒绝');
    return { scenario: id, message: context.userMessage };
  });
  if (batch.length !== 30 || new Set(batch.map(row => row.scenario)).size !== 30) throw new Error('非法冻结批次');
  return batch;
}

export function remainingQualityBatch<T extends { scenario: string }>(batch: T[], prior: Record<string, unknown>[]): T[] {
  if (!prior.length || prior.at(-1)?.event !== 'end' || prior.at(-1)?.status !== 'failed' || prior.length % 2 !== 1) throw new Error('非法续跑终态');
  const count = (prior.length - 1) / 2;
  if (count < 1 || count >= batch.length) throw new Error('无剩余预算');
  for (let i = 0; i < count; i++) {
    const dispatch = prior[i * 2]!;
    const result = prior[i * 2 + 1]!;
    if (dispatch.event !== 'dispatch' || result.event !== 'result' || dispatch.scenario !== batch[i]!.scenario || result.scenario !== dispatch.scenario ||
        dispatch.provider !== PROVIDER || dispatch.model !== MODEL) throw new Error('续跑记录不是同模型有序前缀');
  }
  return batch.slice(count);
}

export function classifyTransportFailure(error: unknown): string {
  const codes: Record<string, string> = {
    ECONNRESET: 'connection_reset', ECONNREFUSED: 'connection_refused',
    ENOTFOUND: 'dns_failure', EAI_AGAIN: 'dns_failure',
    ETIMEDOUT: 'connect_timeout', UND_ERR_CONNECT_TIMEOUT: 'connect_timeout',
    UND_ERR_HEADERS_TIMEOUT: 'headers_timeout', UND_ERR_BODY_TIMEOUT: 'body_timeout',
    UND_ERR_SOCKET: 'socket_failure', CERT_HAS_EXPIRED: 'tls_certificate',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'tls_certificate',
  };
  let current = error;
  for (let i = 0; i < 3 && current && typeof current === 'object'; i++) {
    const item = current as { code?: unknown; cause?: unknown };
    if (typeof item.code === 'string' && Object.hasOwn(codes, item.code)) return codes[item.code]!;
    current = item.cause;
  }
  return 'unknown';
}

interface PredictionDiagnostic {
  schemaVersion: 2;
  outcome: PredictionClassification['outcome'] | 'terminal_mismatch' | 'cancelled' | 'unknown' | 'error';
  reason: string;
  stop: string;
  terminalCount: number;
  terminalType: 'done' | 'error' | 'unknown';
  terminalReason: string;
  candidate?: string;
}

interface PredictionObservation {
  stream: AssistantMessageEventStream;
  diagnostic(): PredictionDiagnostic;
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

function wireText(message: unknown): string | undefined {
  if (!record(message) || Object.keys(message).some(key =>
    !['role', 'content', 'type', 'id', 'status', 'phase', 'reasoning_content'].includes(key)) ||
    (message.type !== undefined && message.type !== 'message') ||
    (message.status !== undefined && message.status !== 'completed') || message.phase !== undefined ||
    (message.reasoning_content !== undefined && message.reasoning_content !== '')) return undefined;
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content) || message.content.length !== 1) return undefined;
  const block: unknown = message.content[0];
  if (!record(block) || !['text', 'input_text', 'output_text'].includes(String(block.type)) ||
    typeof block.text !== 'string' || Object.keys(block).some(key => !['type', 'text', 'annotations'].includes(key)) ||
    (block.annotations !== undefined && (!Array.isArray(block.annotations) || block.annotations.length !== 0))) return undefined;
  return block.text;
}

/** 比对实际SDK序列化正文；不把system/developer安全封装算作冻结历史。 */
export function hasPredictionMessageLayout(payload: unknown, snapshot: string): boolean {
  if (!record(payload) || (payload.input !== undefined && payload.messages !== undefined)) return false;
  const messages: unknown = payload.input ?? payload.messages;
  if (!Array.isArray(messages)) return false;
  const frozen: unknown = JSON.parse(snapshot);
  if (!record(frozen) || !Array.isArray(frozen.messages)) return false;
  let offset = 0;
  let systemVerified = payload.instructions === PREDICTION_SYSTEM_PROMPT;
  if (payload.instructions !== undefined && !systemVerified) return false;
  const first: unknown = messages[0];
  if (record(first) && (first.role === 'developer' || first.role === 'system')) {
    if (systemVerified || wireText(first) !== PREDICTION_SYSTEM_PROMPT) return false;
    systemVerified = true;
    offset = 1;
  }
  if (!systemVerified || messages.length !== frozen.messages.length + offset + 1) return false;
  for (let index = 0; index < frozen.messages.length; index++) {
    const expected: unknown = frozen.messages[index];
    const actual: unknown = messages[index + offset];
    if (!record(expected) || !['user', 'assistant'].includes(String(expected.role)) ||
      !record(actual) || actual.role !== expected.role || wireText(actual) !== (expected.truncated ? `[truncated; tail shown]\n${expected.text}` : expected.text)) return false;
  }
  const instruction: unknown = messages.at(-1);
  return record(instruction) && instruction.role === 'user' && wireText(instruction) === PREDICTION_INSTRUCTION;
}

export function predictionDispatchDiagnostic(observation: PredictionObservation | undefined, payloadObserved: boolean): PredictionDiagnostic {
  if (payloadObserved && observation) return observation.diagnostic();
  return { schemaVersion: 2, outcome: 'error', reason: payloadObserved ? 'stream_not_observed' : 'pre_dispatch_rejected',
    stop: 'unknown', terminalCount: 0, terminalType: 'unknown', terminalReason: 'unknown' };
}

// 只枚举公开停止原因，错误信息和供应商自定义字符串不得落盘。
const safeStop = (value: unknown): string =>
  typeof value === 'string' && ['stop', 'length', 'toolUse', 'error', 'aborted', 'deferred'].includes(value) ? value : 'unknown';

/** 仅用于显式授权harness；观察公开流，不向产品API增加诊断/正文回调。 */
export function observePredictionStream(stream: AssistantMessageEventStream, signal: AbortSignal): PredictionObservation {
  let terminal: AssistantMessage | undefined;
  let terminalCount = 0;
  let terminalType: PredictionDiagnostic['terminalType'] = 'unknown';
  let terminalReason = 'unknown';
  let drained = false;
  let diagnostic: PredictionDiagnostic | undefined;
  const iterator = stream[Symbol.asyncIterator].bind(stream);
  const result = stream.result.bind(stream);
  stream[Symbol.asyncIterator] = async function* () {
    for await (const event of { [Symbol.asyncIterator]: iterator }) {
      if (event.type === 'done' || event.type === 'error') {
        terminalCount++;
        terminalType = event.type;
        terminalReason = safeStop(event.reason);
        terminal = event.type === 'done' ? event.message : event.error;
      }
      yield event;
    }
    drained = true;
  };
  stream.result = async () => {
    const final = await result();
    const base = { schemaVersion: 2 as const, stop: safeStop(final.stopReason), terminalCount, terminalType, terminalReason };
    if (signal.aborted) diagnostic = { ...base, outcome: 'cancelled', reason: 'signal_aborted' };
    else if (!drained || terminalCount !== 1 || terminal !== final) {
      diagnostic = { ...base, outcome: 'terminal_mismatch', reason: !drained ? 'stream_not_drained' :
        terminalCount === 0 ? 'terminal_missing' : terminalCount !== 1 ? 'terminal_multiple' : 'terminal_result_mismatch' };
    } else if (terminalType !== 'done' || terminalReason !== 'stop' || final.stopReason !== 'stop') {
      diagnostic = { ...base, outcome: 'non_stop', reason: 'non_stop' };
    } else {
      const classification = classifyPrediction(final);
      diagnostic = { ...base, outcome: classification.outcome, reason: classification.reason,
        ...(classification.outcome === 'candidate' ? { candidate: classification.text } : {}) };
    }
    terminal = undefined;
    return final;
  };
  return { stream, diagnostic: (): PredictionDiagnostic => diagnostic ?? {
    schemaVersion: 2, outcome: 'unknown', reason: 'result_not_observed', stop: 'unknown', terminalCount, terminalType, terminalReason,
  } };
}

export default function (pi: ExtensionAPI) {
  const path = process.env.PI_PREDICTION_LIVE_LOG;
  const approval = process.env.PI_PREDICTION_LIVE_APPROVAL;
  if (!path || !['codex-gpt-6-luna-3', 'codex-gpt-6-luna-30'].includes(approval ?? '')) return;
  const quality = approval === 'codex-gpt-6-luna-30';
  const log = (row: object) => appendFileSync(path, JSON.stringify(row) + '\n', { mode: 0o600 });
  let ran = false;
  let agentEvents = 0;
  let mainPending = false;
  let mainOk = false;
  pi.on('agent_start', () => { agentEvents++; });
  pi.on('tool_execution_start', () => { agentEvents++; });
  pi.on('turn_end', ({ message }) => {
    agentEvents++;
    if (mainPending && message.role === 'assistant') {
      mainOk = message.stopReason === 'stop' && message.model === MODEL;
      log({ event: 'result', scenario: 'main', passed: mainOk, stop: message.stopReason,
        usage: 'unknown', usageReason: 'main-normalized-usage-not-wire-verified' });
    }
  });
  pi.on('agent_settled', ({ aborted }) => {
    if (mainPending) log({ event: 'end', status: mainOk && !aborted && agentEvents === 2 ? 'passed' : 'failed', agentEvents });
  });
  pi.on('session_start', (_event, ctx) => {
    if (ran) return;
    ran = true;
    void run(ctx).catch(() => log({ event: 'end', status: 'error', reason: 'sanitized-harness-error' }));
  });
  async function run(ctx: ExtensionContext) {
    const batch = prepareFrozenBatch();
    const registry = ctx.modelRegistry;
    const model = registry.find(PROVIDER, MODEL);
    const auth = registry.getProviderAuthStatus(PROVIDER);
    if (!model || model.api !== API || !auth.configured || auth.source !== 'stored' ||
      !registry.isUsingOAuth(model) || registry.getProvider(PROVIDER)?.auth.oauth?.isSubscription !== true) {
      log({ event: 'end', status: 'blocked', reason: 'stored-subscription-oauth-or-exact-model-unavailable' }); return;
    }
    const sourceLeaf = ctx.sessionManager.getLeafId();
    const sourceModel = ctx.model;
    const sourceThinking = pi.getThinkingLevel();
    const sourceTools = pi.getActiveTools().join('\0');
    const resume = process.env.PI_PREDICTION_QUALITY_RESUME;
    const requests = quality ? (resume ? remainingQualityBatch(batch, readFileSync(resume, 'utf8').trim().split('\n').map(line => JSON.parse(line))) : batch) : ['cancel', 'recover'].map(scenario => ({ scenario, message: batch[0]!.message }));
    let lastDispatch = -Infinity;
    for (const { scenario, message } of requests) {
      await delay(Math.max(0, 10050 - (performance.now() - lastDispatch)));
      const abort = new AbortController();
      let deadlineExpired = false;
      const timer = setTimeout(() => { deadlineExpired = true; abort.abort(); }, 15000);
      let attempts = 0;
      let refusedRetries = 0;
      let shapeVerified = false;
      let payloadObserved = false;
      let abortAfterWireStart = false;
      let observation: PredictionObservation | undefined;
      const httpStatuses: number[] = [];
      let transportFailure = 'none';
      let transportStage = 'before_fetch';
      lastDispatch = performance.now();
      log({ event: 'dispatch', scenario, provider: PROVIDER, model: MODEL, api: API, auth: 'stored-subscription-oauth' });
      try {
        const result = await runRegistryPredictionTransport({
          model,
          request: { payload: message, requestId: randomUUID(), signal: abort.signal,
            source: { sessionId: 'synthetic-live', assistantEntryId: 'synthetic-assistant', identity: 'synthetic-only' } },
          registry: { streamSimple(actualModel, context, options) {
            const observer = options?.onProviderStreamEvent;
            const stream = registry.streamSimple(actualModel, context, { ...options,
              onPayload(payload, selected) {
                payloadObserved = true;
                const body = payload as Record<string, unknown>;
                shapeVerified = selected.id === MODEL && selected.api === API && selected.provider === PROVIDER &&
                  body.model === MODEL && body.max_output_tokens === 256 && body.store === false &&
                  body.tools === undefined && body.previous_response_id === undefined && body.prompt_cache_key === undefined &&
                  hasPredictionMessageLayout(payload, message);
                if (!shapeVerified) throw new Error('Unexpected request shape');
              },
              async fetch(target, init) {
                const url = new URL(typeof target === 'string' || target instanceof URL ? target : target.url);
                if (!shapeVerified || url.href !== 'https://chatgpt.com/backend-api/codex/responses') throw new Error('Unexpected endpoint');
                if (attempts++) { refusedRetries++; throw new Error('Retry prohibited'); }
                transportStage = 'awaiting_headers';
                try {
                  const response = await fetch(target, { ...init, redirect: 'error' });
                  transportStage = 'response_received';
                  httpStatuses.push(response.status); return response;
                } catch (error) {
                  transportFailure = classifyTransportFailure(error);
                  transportStage = 'fetch_failed';
                  throw error;
                }
              },
              onProviderStreamEvent(event, selected) {
                observer?.(event, selected);
                if (scenario === 'cancel' && event && typeof event === 'object' && 'type' in event && event.type === 'response.created') {
                  abortAfterWireStart = true; abort.abort();
                }
              },
            });
            observation = observePredictionStream(stream, abort.signal);
            return observation.stream;
          } },
        });
        const diagnostic = predictionDispatchDiagnostic(observation, payloadObserved);
        const stop = diagnostic?.stop;
        const isolated = sourceLeaf === ctx.sessionManager.getLeafId() && ctx.model === sourceModel &&
          pi.getThinkingLevel() === sourceThinking && pi.getActiveTools().join('\0') === sourceTools && agentEvents === 0;
        const passed = shapeVerified && attempts === 1 && refusedRetries === 0 && isolated &&
          (scenario === 'cancel' ? abortAfterWireStart && stop === 'aborted' : stop === 'stop' &&
            diagnostic?.terminalCount === 1 && diagnostic.outcome !== 'terminal_mismatch');
        log({ event: 'result', scenario, passed, attempts, refusedRetries, httpStatuses, shapeVerified, payloadObserved, isolated,
          abortAfterWireStart, deadlineExpired, transportFailure, transportStage, durationMs: performance.now() - lastDispatch,
          usage: result.usage ?? 'unknown', ...diagnostic });
        if (!passed) { log({ event: 'end', status: 'failed' }); return; }
      } catch {
        log({ event: 'result', scenario, ...observation?.diagnostic(), schemaVersion: 2, outcome: 'error',
          reason: payloadObserved ? 'transport_error' : 'pre_dispatch_rejected', passed: false, attempts, refusedRetries, httpStatuses,
          shapeVerified, payloadObserved, deadlineExpired, transportFailure, transportStage, durationMs: performance.now() - lastDispatch, usage: 'unknown' });
        log({ event: 'end', status: 'failed' }); return;
      } finally { clearTimeout(timer); }
    }
    if (quality) { log({ event: 'end', status: 'passed', batchComplete: true, semanticQuality: 'NOT_EVALUATED-independent-blind-review-required' }); return; }
    await delay(Math.max(0, 10050 - (performance.now() - lastDispatch)));
    mainPending = true;
    log({ event: 'dispatch', scenario: 'main', provider: PROVIDER, model: MODEL, api: API });
    pi.sendUserMessage('Synthetic main conversation compatibility probe. Reply ACK.');
  }
}
