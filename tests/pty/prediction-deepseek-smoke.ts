import { appendFileSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { buildPredictionContext, type PredictionEntry } from '../../src/prediction/context.ts';
import { runRegistryPredictionTransport } from '../../src/prediction/provider.ts';
import { hasPredictionMessageLayout, observePredictionStream, predictionDispatchDiagnostic } from './prediction-live-smoke.ts';

const root = new URL('../../', import.meta.url);
const referencePath = new URL('docs/evidence/conversation-ux/deepseek-quality30-constraints-2026-12-14/reference.json', root);
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

export function prepareFrozenDeepSeekBatch(referenceUrl = referencePath, expectedReferenceHash?: string, sampleId?: string) {
  const referenceText = readFileSync(referenceUrl, 'utf8');
  if (expectedReferenceHash !== undefined && hash(referenceText) !== expectedReferenceHash) throw new Error('approval-reference-mismatch');
  const reference = JSON.parse(referenceText);
  if (reference.model?.provider !== 'deepseek' || reference.model?.model !== 'deepseek-flash' ||
    reference.model?.api !== 'openai-completions') throw new Error('frozen-model-mismatch');
  if (!reference.sourceHashes || ['context', 'parser', 'provider'].some(name =>
    typeof reference.sourceHashes[`src/prediction/${name}.ts`] !== 'string')) throw new Error('frozen-source-contract-mismatch');
  for (const [path, expected] of Object.entries(reference.sourceHashes)) {
    if (hash(readFileSync(new URL(path, root))) !== expected) throw new Error('冻结产品源码哈希不符');
  }
  if (reference.dataset !== 'tests/fixtures/prediction-quality-v2.jsonl') throw new Error('fixture-contract-mismatch');
  const data = readFileSync(new URL(reference.dataset, root), 'utf8');
  if (hash(data) !== reference.datasetSha256 ||
    reference.datasetSha256 !== '04d94ee2d3328230a474ecef18047e1c3240a3c4a51b0324e758599e36a12cf2') throw new Error('fixture-hash-mismatch');
  const samples = data.trimEnd().split('\n').map(line => JSON.parse(line) as { id: string; messages: [string, string][]; skip: boolean });
  if (samples.length !== 30 || new Set(samples.map(row => row.id)).size !== 30 ||
    samples.filter(row => row.skip).length !== 8) throw new Error('fixture-contract-mismatch');
  if (sampleId && !samples.some(sample => sample.id === sampleId)) throw new Error('sample-not-in-frozen-fixture');
  return samples.filter(sample => !sampleId || sample.id === sampleId).map(sample => {
    const entries: PredictionEntry[] = sample.messages.map(([role, content], index) => ({
      id: String(index), parentId: index ? String(index - 1) : null, type: 'message',
      message: { role, content, origin: 'direct', stopReason: 'stop' },
    }));
    const last = entries.at(-1)!.id;
    const payload = buildPredictionContext({ leafId: last, assistantEntryId: last, getEntry: key => entries[Number(key)] });
    if (!payload) throw new Error('snapshot-rejected');
    return { scenario: sample.id, message: payload.userMessage };
  });
}

export default function (pi: ExtensionAPI, referenceUrl = referencePath) {
  const path = process.env.DEEPSEEK_SMOKE_LOG;
  const approval = /^deepseek\/deepseek-flash:(1|5|30):([a-f0-9]{64})$/.exec(process.env.DEEPSEEK_SMOKE_APPROVAL ?? '');
  if (!path || !approval) return;
  const quality = approval[1] === '30';
  const sampleId = process.env.DEEPSEEK_SMOKE_SAMPLE_ID;
  if ((approval[1] === '1') !== (sampleId === 'en15') || (approval[1] !== '1' && sampleId !== undefined)) return;
  const log = (row: object) => appendFileSync(path, JSON.stringify(row) + '\n', { mode: 0o600 });
  let started = false;
  pi.on('session_start', async (_event, ctx) => {
    if (started) return;
    started = true;
    try {
      const batch = prepareFrozenDeepSeekBatch(referenceUrl, approval[2]!, sampleId);
      const model = ctx.modelRegistry.find('deepseek', 'deepseek-flash');
      if (!model || model.provider !== 'deepseek' || model.id !== 'deepseek-flash' || model.api !== 'openai-completions') {
        log({ event: 'end', status: 'blocked', reason: 'exact-model-unavailable' }); return;
      }
      log({ event: 'model', provider: model.provider, model: model.id, api: model.api });
      const ids = sampleId ? [sampleId] : quality ? batch.map(row => row.scenario) : ['zh02', 'zh07', 'en07', 'en09', 'zh12'];
      const leaf = ctx.sessionManager.getLeafId();
      for (const id of ids) {
        const payload = batch.find(row => row.scenario === id)!.message;
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), 15000);
        let attempts = 0;
        let refusedRetries = 0;
        let shapeVerified = false;
        let payloadObserved = false;
        let observation: ReturnType<typeof observePredictionStream> | undefined;
        const statuses: number[] = [];
        const dispatchedAt = performance.now();
        log({ event: 'dispatch', scenario: id, provider: model.provider, model: model.id, api: model.api });
        try {
          const result = await runRegistryPredictionTransport({ model, request: { requestId: randomUUID(), source: { sessionId: 'synthetic-deepseek', assistantEntryId: 'synthetic', identity: 'synthetic' }, payload, signal: abort.signal }, registry: {
            streamSimple(selected, context, options) {
              const stream = ctx.modelRegistry.streamSimple(selected, context, { ...options,
                onPayload(body, actualModel) {
                  payloadObserved = true;
                  const wire = body as Record<string, unknown>;
                  shapeVerified = actualModel.provider === 'deepseek' && actualModel.id === 'deepseek-flash' &&
                    actualModel.api === 'openai-completions' && wire.model === 'deepseek-flash' &&
                    wire.max_tokens === 256 && wire.tools === undefined && wire.previous_response_id === undefined &&
                    wire.prompt_cache_key === undefined && hasPredictionMessageLayout(body, payload);
                  if (!shapeVerified) throw new Error('unexpected-request-shape');
                },
                async fetch(target, init) {
                  const url = new URL(typeof target === 'string' || target instanceof URL ? target : target.url);
                  if (!shapeVerified || url.href !== 'https://api.deepseek.com/chat/completions') throw new Error('unexpected-endpoint');
                  if (attempts >= 1) { refusedRetries++; throw new Error('retry-prohibited'); }
                  attempts++;
                  const response = await fetch(target, { ...init, redirect: 'error' });
                  statuses.push(response.status); return response;
                },
              });
              observation = observePredictionStream(stream, abort.signal); return observation.stream;
            },
          } });
          const diagnostic = predictionDispatchDiagnostic(observation, payloadObserved);
          const isolated = ctx.sessionManager.getLeafId() === leaf;
          const passed = shapeVerified && diagnostic.stop === 'stop' && diagnostic.terminalCount === 1 &&
            diagnostic.outcome !== 'terminal_mismatch' && attempts === 1 && refusedRetries === 0 && isolated;
          log({ event: 'result', scenario: id, passed, attempts, refusedRetries, shapeVerified, payloadObserved,
            durationMs: performance.now() - dispatchedAt, httpStatuses: statuses, isolated, usage: result.usage ?? 'unknown', ...diagnostic });
          if (!passed) { log({ event: 'end', status: 'failed' }); return; }
        } finally { clearTimeout(timer); }
        if (id !== ids.at(-1)) await delay(10050);
      }
      log({ event: 'end', status: 'complete', batchComplete: quality, semanticQuality: 'NOT_SIGNED' });
    } catch { log({ event: 'end', status: 'failed', reason: 'sanitized-error' }); }
  });
}
