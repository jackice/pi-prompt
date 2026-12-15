import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';

const root = pathToFileURL(`${process.argv[2]}/node_modules/@earendil-works/pi-ai/dist/`);
const { streamSimple, closeOpenAICodexWebSocketSessions } = await import(new URL('api/openai-codex-responses.js', root));
const { normalizeContext } = await import(new URL('utils/transcript.js', root));
const catalog = JSON.parse(readFileSync(new URL('providers/data/openai-codex.json', root)))['openai-codex-responses'];
// Not an OAuth credential: the adapter only locally extracts a synthetic account claim.
const apiKey = `fixture.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'offline-fixture' } })).toString('base64')}.unsigned`;
const context = normalizeContext({ systemPrompt: 'Synthetic prediction instructions',
  messages: [{ role: 'user', content: 'Synthetic transcript', timestamp: 1 }], tools: [] });
const usage = { input_tokens: 20, output_tokens: 8, total_tokens: 28,
  input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 3 } };
const requestIds = new Set();

function responseEvents(id, usageData) {
  const output = { type: 'message', id: `fixture-${id}`, role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'synthetic response', annotations: [] }] };
  return [
    { type: 'response.output_item.added', output_index: 0, item: { ...output, content: [] } },
    { type: 'response.output_item.done', output_index: 0, item: output },
    { type: 'response.completed', response: { id, status: 'completed', usage: usageData, output: [output] } },
  ];
}

for (const [id, controlNoCap, cacheRetention, expectedEffort] of [
  ['gpt-6.2-sol', false, 'none', undefined], ['gpt-6-sol', false, 'none', 'none'],
  ['gpt-6.2-sol', false, 'short', undefined], ['gpt-6.2-sol', true, 'none', undefined],
]) {
  const model = catalog[`chat:${id}`];
  assert.ok(model);
  const testedModel = controlNoCap ? { ...model, compat: { ...model.compat, supportsMaxOutputTokens: false } } : model;
  const requestId = `offline-${requestIds.size}`;
  requestIds.add(requestId);
  let requests = 0;
  const abort = new AbortController();
  const stream = streamSimple(testedModel, context, {
    apiKey, transport: 'sse', maxTokens: 256, disableContinuation: true,
    cacheRetention, sessionId: requestId, signal: abort.signal,
    fetch: async (_url, init) => {
      requests++;
      const bytes = init.body;
      const body = JSON.parse(typeof bytes === 'string' ? bytes : zstdDecompressSync(bytes).toString());
      assert.equal(body.model, id);
      assert.equal(body.max_output_tokens, controlNoCap ? undefined : 256);
      assert.equal(body.reasoning?.effort, expectedEffort);
      assert.equal(body.previous_response_id, undefined);
      assert.equal(body.prompt_cache_key, cacheRetention === 'none' ? undefined : requestId);
      assert.equal(body.tools, undefined);
      assert.equal(body.store, false);
      assert.deepEqual(body.input.map((item) => item.role), ['developer', 'user']);
      assert.equal(init.signal?.aborted, false);
      const payload = responseEvents('fixture-response', usage).map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
      return new Response(payload, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const events = [];
  for await (const event of stream) events.push(event.type);
  const result = await stream.result();
  assert.equal(requests, 1);
  assert.equal(result.stopReason, 'stop', result.errorMessage);
  assert.deepEqual([result.usage.input, result.usage.output, result.usage.cacheRead, result.usage.cacheWrite, result.usage.reasoning], [16, 8, 4, 0, 3]);
  assert.equal(events.at(-1), 'done');
  console.log(JSON.stringify({ model: id, controlNoCap, cap: controlNoCap ? null : 256, effort: expectedEffort ?? null,
    transport: 'injected-sse', cacheRetention, promptCacheKey: cacheRetention === 'none' ? 'absent' : 'independent',
    continuation: 'no previous_response_id', events, requests,
    usage: { input: 16, output: 8, cacheRead: 4, cacheWrite: 0, reasoningIncludedInOutput: 3 } }));
}

const codex = catalog['chat:gpt-6.2-sol'];
const offlineOptions = { apiKey, transport: 'sse', maxTokens: 256, disableContinuation: true, cacheRetention: 'none' };
let terminalEvents = 0;
const noUsage = await streamSimple(codex, context, {
  ...offlineOptions,
  onProviderStreamEvent(event) {
    if (event.type === 'response.completed') {
      assert.equal(Object.hasOwn(event.response, 'usage'), false);
      terminalEvents++;
    }
  },
  fetch: async () => new Response(responseEvents('fixture-no-usage').map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')),
}).result();
assert.equal(terminalEvents, 1);
assert.equal(noUsage.stopReason, 'stop');
assert.equal(noUsage.usage.totalTokens, 0);
console.log(JSON.stringify({ model: codex.id, transport: 'injected-sse', wireUsageAbsent: true, normalizedUsageTotal: 0 }));

const controller = new AbortController();
const ready = Promise.withResolvers();
const cancelled = streamSimple(codex, context, {
  ...offlineOptions, signal: controller.signal,
  fetch: async (_url, init) => {
    const pending = Promise.withResolvers();
    init.signal.addEventListener('abort', () => pending.reject(init.signal.reason), { once: true });
    ready.resolve();
    return pending.promise;
  },
});
await ready.promise;
controller.abort();
const cancellationEvents = [];
for await (const event of cancelled) cancellationEvents.push(event.type);
assert.equal((await cancelled.result()).stopReason, 'aborted');
assert.deepEqual(cancellationEvents, ['error']);
console.log(JSON.stringify({ model: codex.id, transport: 'injected-sse', fetchSignalAborted: true, cancellationEvents }));

// The installed adapter uses global WebSocket on Node. Only the socket is fake: the adapter still
// owns pool acquisition, previous_response_id construction, request encoding, and terminal usage.
const frames = [];
let connections = 0;
const deniedSocket = globalThis.WebSocket;
globalThis.WebSocket = class extends EventTarget {
  readyState = 0;
  connection = ++connections;

  constructor() {
    super();
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
  }

  send(data) {
    const parsed = JSON.parse(data);
    assert.equal(parsed.type, 'response.create');
    assert.equal(parsed.max_output_tokens, 256);
    assert.equal(parsed.tools, undefined);
    frames.push({ connection: this.connection, previous: parsed.previous_response_id ?? null,
      input: parsed.input.map((entry) => entry.role), cacheKey: parsed.prompt_cache_key ?? null });
    const events = responseEvents(`fixture-response-${frames.length}`, usage);
    queueMicrotask(() => {
      for (const event of events) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }));
      }
    });
  }

  close() { this.readyState = 3; }
};
try {
  const model = catalog['chat:gpt-6.2-sol'];
  const options = { apiKey, maxTokens: 256, disableContinuation: true, sessionId: 'fixture-shared', transport: 'auto' };
  const base = await streamSimple(model, context, options).result();
  assert.equal(base.stopReason, 'stop', base.errorMessage);
  assert.equal(base.content[0]?.text, 'synthetic response');
  const next = { messages: [...context.messages, base, { role: 'user', content: 'second synthetic text', timestamp: 2 }] };
  for (const moreOptions of [{}, { sessionId: 'fixture-independent' }, { cacheRetention: 'none' }]) {
    const result = await streamSimple(model, next, { ...options, ...moreOptions }).result();
    assert.equal(result.stopReason, 'stop', result.errorMessage);
  }
  assert.deepEqual(frames, [
    { connection: 1, previous: null, input: ['developer', 'user'], cacheKey: 'fixture-shared' },
    { connection: 1, previous: 'fixture-response-1', input: ['user'], cacheKey: 'fixture-shared' },
    { connection: 2, previous: null, input: ['developer', 'user', 'assistant', 'user'], cacheKey: 'fixture-independent' },
    { connection: 3, previous: null, input: ['developer', 'user', 'assistant', 'user'], cacheKey: null },
  ]);
  console.log(JSON.stringify({ model: model.id, transport: 'fake-websocket', maxTokens: 256, disableContinuation: true,
    frames, observedSharedIdContinuation: true }));
} finally {
  closeOpenAICodexWebSocketSessions();
  globalThis.WebSocket = deniedSocket;
}
