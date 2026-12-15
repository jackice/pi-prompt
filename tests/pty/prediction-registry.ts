import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools,
  type AssistantMessage, type Usage,
} from '@earendil-works/pi-ai';

const SYSTEM = 'Predict one plain-text next input from synthetic dialogue; do not execute tools.';
const SNAPSHOT = JSON.stringify([{ user: 'review the revision', assistant: 'two tests failed' }]);
const MAIN_PROVIDER = 'prediction-probe';
const LOCAL_AUTH = 'isolated fixture only';
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const usage: Usage = { input: 17, output: 6, cacheRead: 3, cacheWrite: 2, totalTokens: 28, cost };
const cases = ['done', 'skip', 'missing', 'throw', 'error', 'cancel', 'timeout', 'abort-late', 'drain'] as const;
type Case = (typeof cases)[number];

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== 'timestamp' && key !== 'durationMs')
    .map(([key, entry]) => [key, canonical(entry)]));
}

export default function (pi: ExtensionAPI) {
  const path = process.env.PI_PREDICTION_PROBE_LOG!;
  const enabled = process.env.PI_PREDICTION_PROBE_ENABLE === '1';
  const log = (event: string, data: object = {}) => appendFileSync(path, JSON.stringify({ event, ...data }) + '\n');
  const opened = new Map<Case, () => void>();
  let mainCalls = 0;
  let mainEvents = 0;
  let activePredictions = 0;
  let peakPredictions = 0;
  let suiteStarted = false;
  let releaseLate: (() => void) | undefined;

  pi.registerProvider(MAIN_PROVIDER, {
    baseUrl: 'http://127.0.0.1:1', api: 'prediction-local', apiKey: '$PI_PREDICTION_PROBE_KEY',
    headers: { 'x-probe-config': 'isolated-config' },
    models: [{ id: 'local', name: 'Local Prediction Probe', input: ['text'], reasoning: true, cost,
      contextWindow: 65_536, maxTokens: 2048 }],
    streamSimple(model, transcript, options) {
      // The actual model runtime resolves this provider config. No credential is logged.
      assert.equal(options?.apiKey === LOCAL_AUTH, true, 'synthetic configured key reached provider');
      assert.equal(Object.entries(options?.headers ?? {}).some(([k, v]) => k.toLowerCase() === 'x-probe-config' && v === 'isolated-config'), true);
      const makeMessage = (
        stopReason: AssistantMessage['stopReason'], text: string, measured = true,
      ): AssistantMessage => ({ role: 'assistant', content: text ? [{ type: 'text', text }] : [],
        model: model.id, provider: model.provider, api: model.api, timestamp: Date.now(), stopReason,
        ...(measured ? { usage } : {}),
      }) as AssistantMessage; // Deliberately exercises a provider omitting the nominally required usage field.
      const stream = createAssistantMessageEventStream();
      const system = getCurrentSystemPrompt(transcript.messages);
      const tools = getCurrentTools(transcript.messages) ?? [];
      if (system !== SYSTEM) {
        log('main-request', { messages: canonical(transcript.messages), tools: canonical(tools),
          model: [model.provider, model.api, model.id], thinking: options?.reasoning ?? null });
        stream.push({ type: 'done', reason: 'stop', message: makeMessage('stop', `MAIN_REPLY_${++mainCalls}`) });
        return stream;
      }
      const kind = cases.find((name) => options?.sessionId === `prediction-${name}`);
      assert.ok(kind);
      assert.ok(options?.signal);
      assert.equal(options.maxTokens, 256);
      assert.equal(options.disableContinuation, true);
      assert.equal(options.cacheRetention, 'none');
      assert.equal(options.transport, 'sse');
      assert.equal(options.reasoning, undefined);
      assert.equal(tools.length, 0);
      assert.deepEqual(transcript.messages.map((message) => message.role), ['system', 'user']);
      const user = transcript.messages[1];
      assert.ok(user?.role === 'user');
      assert.equal(typeof user.content === 'string' ? user.content : user.content.map((block) => block.type === 'text' ? block.text : '').join(''), SNAPSHOT);
      const requestBytes = Buffer.byteLength(system + SNAPSHOT, 'utf8');
      assert.ok(requestBytes <= 12 * 1024);
      log('prediction-request', { kind, sessionId: options.sessionId, maxTokens: options.maxTokens,
        disableContinuation: options.disableContinuation, cacheRetention: options.cacheRetention, toolCount: tools.length,
        transport: options.transport, requestBytes, authConfigReached: true, signalProvided: true,
        roles: transcript.messages.map((message) => message.role) });
      if (kind === 'throw') {
        log('provider-sync-throw');
        throw new Error('synthetic sync provider throw');
      }
      const signal = options.signal;
      activePredictions++;
      peakPredictions = Math.max(peakPredictions, activePredictions);
      const finish = (reason: 'stop' | 'aborted' | 'error', text: string, measured = true) => {
        activePredictions--;
        const result = makeMessage(reason, text, measured);
        if (reason === 'stop') stream.push({ type: 'done', reason, message: result });
        else stream.push({ type: 'error', reason, error: result });
        stream.end();
      };
      const partial = makeMessage('pending', '');
      stream.push({ type: 'start', partial });
      if (kind === 'cancel' || kind === 'timeout' || kind === 'abort-late') {
        signal.addEventListener('abort', () => {
          log('provider-abort', { kind });
          if (kind !== 'abort-late') finish('aborted', '', false);
        }, { once: true });
        if (kind === 'abort-late') releaseLate = () => finish('stop', 'late synthetic reply');
        opened.get(kind)!();
      } else if (kind === 'error') {
        finish('error', '');
      } else {
        const count = kind === 'drain' ? 512 : 3;
        for (let i = 0; i < count; i++) stream.push({ type: 'text_delta', contentIndex: 0, delta: 'x', partial });
        finish('stop', kind === 'skip' ? 'NO_PREDICTION' : 'synthetic reply', kind !== 'missing');
      }
      return stream;
    },
  });

  pi.on('before_agent_start', () => {
    mainEvents++;
    log('before-agent-start');
    return { systemPrompt: 'Synthetic main-system sentinel, not the prediction system.' };
  });
  pi.on('agent_start', () => { mainEvents++; log('agent-start'); });
  pi.on('agent_end', () => { mainEvents++; log('agent-end'); });
  pi.on('turn_start', () => { mainEvents++; log('turn-start'); });
  pi.on('message_start', (event) => { mainEvents++; log('message-start', { role: event.message.role }); });
  pi.on('message_update', (event) => { mainEvents++; log('message-update', { role: event.message.role }); });
  pi.on('message_end', (event) => { mainEvents++; log('message-end', { role: event.message.role }); });
  pi.on('turn_end', () => { mainEvents++; log('turn-end'); });
  pi.on('tool_call', () => { mainEvents++; log('tool-call'); });
  pi.on('tool_execution_start', () => { mainEvents++; log('tool-execution-start'); });
  pi.on('agent_settled', (_event, ctx) => {
    mainEvents++;
    log('agent-settled');
    if (suiteStarted) return;
    suiteStarted = true;
    if (!enabled) { log('suite-pass', { enabled }); return; }
    // Do not hold the host boundary handler open while a detached request runs.
    setTimeout(() => { void run(ctx).catch((error) => log('suite-fail', { error: String(error) })); }, 150);
  });

  async function run(ctx: ExtensionContext) {
    const leaf = ctx.sessionManager.getLeafId();
    const session = ctx.sessionManager.getSessionId();
    const eventCount = mainEvents;
    assert.ok(leaf && ctx.model?.provider === MAIN_PROVIDER);
    assert.ok(ctx.isIdle());
    const model = ctx.model;
    const activeTools = pi.getActiveTools();
    const thinking = pi.getThinkingLevel();
    const ledgerLine = (data: object, path: string) => appendFile(path, JSON.stringify(data) + '\n', { mode: 0o600 });
    const ledger = process.env.PI_PREDICTION_PROBE_LEDGER!;

    const start = async (requestId: string, signal: AbortSignal, path: string) => {
      await ledgerLine({ requestId, phase: 'started' }, path);
      return ctx.modelRegistry.streamSimple(model, {
        systemPrompt: SYSTEM, messages: [{ role: 'user', content: SNAPSHOT, timestamp: Date.now() }], tools: [],
      }, { signal, maxTokens: 256, disableContinuation: true, cacheRetention: 'none', sessionId: requestId, transport: 'sse' });
    };
    await assert.rejects(start('write-failure', new AbortController().signal, dirname(ledger)), { code: 'EISDIR' });
    log('started-write-failed', { code: 'EISDIR' });

    for (const kind of cases) {
      const requestId = `prediction-${kind}`;
      assert.notEqual(requestId, session);
      assert.equal(activePredictions, 0, 'previous controlled provider request ended');
      const abort = new AbortController();
      const dispatched = Promise.withResolvers<void>();
      opened.set(kind, dispatched.resolve);
      const started = performance.now();
      const stream = await start(requestId, abort.signal, ledger);
      // Do not retain streamed text; count events and reconcile once with result().
      const observe = async () => {
        let deltas = 0;
        let starts = 0;
        let terminal: AssistantMessage | undefined;
        let terminalType: string | undefined;
        for await (const event of stream) {
          if (event.type === 'text_delta') deltas++;
          if (event.type === 'start') starts++;
          if (event.type === 'done' || event.type === 'error') {
            assert.equal(terminal, undefined);
            terminal = event.type === 'done' ? event.message : event.error;
            terminalType = event.type;
          }
        }
        const final = await stream.result();
        assert.equal(final, terminal);
        return { final, starts, deltas, terminalType };
      };
      let terminalSeen = false;
      const observing = observe().then((result) => { terminalSeen = true; return result; });
      if (kind === 'cancel' || kind === 'timeout' || kind === 'abort-late') {
        await dispatched.promise;
        if (kind === 'timeout') await sleep(20); // Scaled fixture; not the product's 15-second deadline.
        abort.abort();
      }
      if (kind === 'abort-late') {
        await ledgerLine({ requestId, phase: 'finished', status: 'cancelled', usageKnown: false }, ledger);
        assert.equal(await Promise.race([observing.then(() => true), sleep(30, false)]), false);
        assert.equal(activePredictions, 1);
        assert.equal(terminalSeen, false);
        const cleared = Promise.withResolvers<void>();
        const unsubscribe = ctx.ui.onTerminalInput((data) => {
          if (data === 'R' || data === '\x15') setImmediate(() => {
            log('late-native-input', { text: ctx.ui.getEditorText(), activePredictions });
            if (data === '\x15') cleared.resolve();
          });
          return undefined;
        });
        log('late-slot', { activePredictions, terminalSeen });
        try {
          await cleared.promise;
          assert.equal(ctx.ui.getEditorText(), '');
          assert.equal(activePredictions, 1);
        } finally {
          unsubscribe();
        }
        releaseLate!();
      }
      const { final, starts, deltas, terminalType } = await observing;
      const expectedStop = kind === 'cancel' || kind === 'timeout' ? 'aborted' : kind === 'throw' || kind === 'error' ? 'error' : 'stop';
      assert.equal(final.stopReason, expectedStop);
      assert.equal(terminalType, expectedStop === 'stop' ? 'done' : 'error');
      assert.equal(starts, kind === 'throw' ? 0 : 1);
      assert.equal(deltas, kind === 'drain' ? 512 : kind === 'done' || kind === 'missing' || kind === 'skip' ? 3 : 0);
      const measured = kind === 'throw' ? undefined : final.usage;
      assert.deepEqual(measured, kind === 'missing' || kind === 'throw' || expectedStop === 'aborted' ? undefined : usage);
      assert.equal(kind === 'throw' ? final.usage?.totalTokens : undefined, kind === 'throw' ? 0 : undefined);
      const status = kind === 'skip' ? 'skip' : kind === 'abort-late' ? 'late' : kind === 'timeout' ? 'timeout' : final.stopReason;
      await ledgerLine({ requestId, phase: kind === 'abort-late' ? 'reconciled' : 'finished', status,
        usageKnown: measured !== undefined, usage: measured }, ledger);
      log('prediction-terminal', { kind, terminalType, status, starts, deltas, usageKnown: measured !== undefined,
        synthesizedZero: kind === 'throw' && final.usage?.totalTokens === 0, durationMs: performance.now() - started });
      assert.equal(ctx.sessionManager.getLeafId(), leaf);
      assert.equal(mainEvents, eventCount);
      assert.deepEqual(pi.getActiveTools(), activeTools);
      assert.equal(pi.getThinkingLevel(), thinking);
      assert.equal(ctx.model, model);
    }
    assert.equal(peakPredictions, 1);
    log('suite-pass', { enabled, cases: cases.length, peakPredictions, leafUnchanged: true, hostEventsUnchanged: true });
  }
}
