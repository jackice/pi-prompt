import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

export default function (pi: ExtensionAPI) {
  const log = (event: string, data: object) => appendFileSync(process.env.MEDIA_H0_EVENTS!, JSON.stringify({ event, ...data }) + '\n');
  let context: ExtensionContext;
  function observe(event: string, ctx: ExtensionContext) {
    const branch = ctx.sessionManager.getBranch();
    const file = ctx.sessionManager.getSessionFile();
    const disk = file && existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    log(event, { leaf: ctx.sessionManager.getLeafId(), branch: branch.map(entry => ({ id: entry.id, parentId: entry.parentId, type: entry.type, role: entry.type === 'message' ? entry.message.role : undefined })), diskIds: disk.map(entry => entry.id) });
  }
  pi.registerProvider('media-h0-events', {
    baseUrl: 'http://127.0.0.1:1', api: 'media-h0-events', apiKey: 'local-only',
    models: [{ id: 'local', name: 'local', input: ['text', 'image'], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 64 }],
    streamSimple(model) {
      observe('provider-start', context);
      const stream = createAssistantMessageEventStream();
      const message = { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'LOCAL_DONE' }], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop' as const, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end();
      return stream;
    },
  });
  pi.on('session_start', (_event, ctx) => { context = ctx; observe('session_start', ctx); });
  pi.on('message_start', (event, ctx) => observe(`message_start:${event.message.role}`, ctx));
  pi.on('message_end', (event, ctx) => observe(`message_end:${event.message.role}`, ctx));
  pi.on('turn_start', (_event, ctx) => observe('turn_start', ctx));
  pi.on('turn_end', (_event, ctx) => observe('turn_end', ctx));
  pi.on('agent_settled', (_event, ctx) => observe('agent_settled', ctx));
}
