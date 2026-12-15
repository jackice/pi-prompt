import { appendFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import ghost from '../pty/prediction-ghost.ts';

export default function (pi: ExtensionAPI) {
  const path = process.env.PI_PREDICTION_PROBE_LOG;
  if (!path) throw new Error('缺少隔离输入法日志');
  const enabled = process.env.PI_IME_FIXTURE_ENABLED === '1';
  const log = (event: string, data: object = {}) => appendFileSync(path, JSON.stringify({ event, at: performance.now(), ...data }) + '\n');
  let offer: Parameters<ExtensionAPI['registerCommand']>[1]['handler'] | undefined;
  let pending: NodeJS.Timeout | undefined;
  let unsubscribe: (() => void) | undefined;
  // 仅包裹本测试 fixture 的注册参数，不修改宿主 API 或产品许可。
  ghost({ ...pi, registerCommand(name, command) {
    if (name === 'probe-ghost') {
      offer = command.handler;
      pi.registerCommand(name, { ...command, async handler(args, ctx) {
        log('ime-offer-request', { enabled });
        if (enabled) await command.handler(args, ctx);
      } });
    } else {
      pi.registerCommand(name, command);
    }
  } });
  pi.on('session_start', (_event, ctx) => {
    unsubscribe?.();
    unsubscribe = ctx.ui.onTerminalInput(data => {
      log('ime-terminal-input', { hex: Buffer.from(data).toString('hex'), bytes: Buffer.byteLength(data) });
      return undefined;
    });
    log('ime-fixture-ready', { enabled });
  });
  pi.on('session_shutdown', () => {
    clearTimeout(pending);
    unsubscribe?.();
    unsubscribe = undefined;
  });
  pi.registerCommand('ime-late', { description: '仅测试：两秒后返回本地灰字', async handler(_args, ctx) {
    clearTimeout(pending);
    log('ime-late-scheduled', { enabled });
    pending = setTimeout(() => {
      pending = undefined;
      log('ime-late-result', { enabled });
      if (enabled) void Promise.resolve(offer?.('', ctx)).catch(() => log('ime-late-error'));
    }, 2000);
  } });
}
