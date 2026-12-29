import { appendFileSync, statSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
  pi.registerCommand('media-h0-long-prefix', { handler: async (_args, ctx) => {
    pi.appendEntry('h0.synthetic-padding', { padding: 'x'.repeat(65 * 1024 * 1024) });
    const file = ctx.sessionManager.getSessionFile();
    appendFileSync(process.env.MEDIA_H4_LOG!, JSON.stringify({ event: 'long-prefix', bytes: file ? statSync(file).size : 0 }) + '\n');
  } });
}
