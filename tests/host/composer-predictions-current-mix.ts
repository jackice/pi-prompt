import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { PredictionProvider } from '../../src/prediction/provider.ts';

const CANDIDATE = '继续复核合成结果';
const METRICS = 'jackice.message-metrics.v1';
// Only synthetic metadata contains this marker. Neither payload nor metadata bodies are logged.
const PRIVATE_METADATA = 'synthetic metadata private body only';

// Public APIs only; default entry and injected factory are mutually exclusive owners.
export default async function (pi: ExtensionAPI) {
  const root = realpathSync(process.env.MIX_PACKAGE!);
  const mode = process.env.MIX_MODE!;
  const scenario = process.env.MIX_SCENARIO!;
  const log = (event: string, fields: object = {}) => appendFileSync(process.env.MIX_LOG!, JSON.stringify({ event, at: performance.now(), ...fields }) + '\n');
  // The installed candidate root is selected by the runner; static imports would load workspace code.
  const { createRegistryPredictionProvider, VERIFIED_PREDICTION_COMBINATIONS } = await import(pathToFileURL(join(root, 'src/prediction/provider.ts')).href);
  let current: ExtensionContext | undefined;
  let assistant: string | undefined;
  let calls = 0;
  let predictionCalls = 0;
  const describeLeaf = (ctx: ExtensionContext) => {
    const leaf = ctx.sessionManager.getLeafId();
    const entry = leaf ? ctx.sessionManager.getEntry(leaf) : undefined;
    const data = entry?.type === 'custom' && typeof entry.data === 'object' && entry.data !== null ? entry.data as Record<string, unknown> : undefined;
    return { leaf, entry: entry && { id: entry.id, parentId: entry.parentId, type: entry.type,
      ...(entry.type === 'custom' ? { customType: entry.customType, dataKeys: data && Object.keys(data), version: data?.version, messageEntryId: data?.messageEntryId } : {}) } };
  };
  const append = (ctx: ExtensionContext, kind: string, phase: string) => {
    assert.ok(assistant);
    const before = describeLeaf(ctx);
    pi.appendEntry(kind === 'unknown' ? 'mix.synthetic-unknown.v1' : METRICS, {
      version: 1, messageEntryId: kind === 'wrong-binding' ? 'synthetic-wrong-assistant' : assistant,
      privateSynthetic: PRIVATE_METADATA,
    });
    const after = describeLeaf(ctx);
    assert.notEqual(after.leaf, before.leaf, 'appendEntry must really persist a new leaf');
    assert.equal(after.entry?.parentId, before.leaf);
    log('leaf-appended', { phase, kind, before, after, assistant, api: 'pi.appendEntry/getLeafId/getEntry' });
  };
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  pi.registerProvider('mix-local', {
    baseUrl: 'http://127.0.0.1:1', api: 'mix-local', apiKey: 'synthetic',
    models: [{ id: 'local', name: 'local', input: ['text'], reasoning: false, cost, contextWindow: 8192, maxTokens: 1024 }],
    streamSimple(model, context) {
      log('main-request', { call: ++calls, roles: context.messages.map(m => m.role) });
      const stream = createAssistantMessageEventStream();
      const message = { role: 'assistant' as const, content: [{ type: 'text' as const, text: '合成检查完成，请继续复核修改' }], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop' as const, usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 7, cost } };
      setTimeout(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); }, 1150);
      return stream;
    },
  });
  if (mode === 'injected') {
    const { createExtension } = await import(pathToFileURL(join(root, 'src/integration/pi.ts')).href);
    const { createPredictionLedger } = await import(pathToFileURL(join(root, 'src/prediction/usage.ts')).href);
    createExtension(pi, {
      provider: {
        supports: () => { log('prediction-supports', { supported: true, scope: 'local-injection-only' }); return true; },
        async run(request: Parameters<PredictionProvider['run']>[0]) {
          assert.ok(current);
          const parsed = JSON.parse(request.payload);
          const payloadClean = ![PRIVATE_METADATA, METRICS, 'messageEntryId', 'privateSynthetic', 'requestStartedAt', 'cacheRead', 'cacheWrite'].some(value => request.payload.includes(value));
          assert.ok(payloadClean, 'metadata must not enter prediction payload');
          log('prediction-request', { call: ++predictionCalls, sourceAssistant: request.source.assistantEntryId, ...describeLeaf(current), payloadClean, transcriptRoles: parsed.messages.map((m: { role: string }) => m.role) });
          if (scenario === 'late-result') append(current, 'second-metadata', 'after-dispatch-before-result');
          await delay(60);
          log('prediction-result', { aborted: request.signal.aborted, call: predictionCalls });
          return { text: CANDIDATE, usage: { input: 2, output: 3 } };
        },
      },
      ledger: createPredictionLedger({ agentDir: process.env.PI_CODING_AGENT_DIR }),
    });
  } else assert.equal(mode, 'default');
  pi.on('session_start', (_event, ctx) => {
    current = ctx;
    ctx.ui.onTerminalInput(data => {
      // Consume this fixture-only control so Pi does not launch its external editor.
      const mutate = data === '\x07' && scenario === 'late-visible';
      if (mutate) append(ctx, 'second-metadata', 'after-result-visible');
      queueMicrotask(() => log('handleInput', { data, text: ctx.ui.getEditorText() }));
      return mutate ? { consume: true } : undefined;
    });
    log('ready', { text: ctx.ui.getEditorText(), mode, scenario, ...describeLeaf(ctx) });
  });
  pi.on('agent_start', () => log('start'));
  pi.on('turn_end', (event, ctx) => { assistant = event.messageEntryId; log('anchor', { assistant, ...describeLeaf(ctx) }); });
  pi.on('agent_before_settle', (_event, ctx) => {
    if (['unknown', 'wrong-binding', 'second-metadata'].includes(scenario)) append(ctx, scenario, 'before-dispatch');
  });
  pi.on('agent_settled', (_event, ctx) => {
    current = ctx;
    const provider = createRegistryPredictionProvider({ getContext: () => ctx, hostVersion: '1.9.1' });
    const supported = provider.supports({ sessionId: ctx.sessionManager.getSessionId(), assistantEntryId: assistant!, identity: 'synthetic-public-support-observation', provider: ctx.model?.provider, model: ctx.model?.id, api: ctx.model?.api, hostVersion: '1.9.1' });
    assert.equal(VERIFIED_PREDICTION_COMBINATIONS.length, 0);
    assert.equal(supported, false);
    log('default-supports', { supported, allowlistSize: VERIFIED_PREDICTION_COMBINATIONS.length, scope: 'installed-default-provider-not-injected' });
    log('settled', { ...describeLeaf(ctx), assistant, text: ctx.ui.getEditorText(), session: ctx.sessionManager.getSessionFile() });
  });
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name, '@jackice/pi-prompt');
}
