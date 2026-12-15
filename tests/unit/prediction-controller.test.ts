import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { PredictionController, createPredictionLease } from '../../src/prediction/controller.js';
import { predictionProvider } from '../../src/prediction/provider.js';
import type { PredictionRecord } from '../../src/prediction/controller.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
function deferred<T>() { return Promise.withResolvers<T>(); }
const source = { sessionId: 's', assistantEntryId: 'a', identity: 'runtime/model/tree' };
function harness(lease = createPredictionLease()) {
  const result = deferred<{ text: string | null }>();
  const started = vi.fn(async (_record: PredictionRecord) => {});
  const finished = vi.fn(async (_record: PredictionRecord) => {});
  const run = vi.fn(() => result.promise);
  const controller = new PredictionController({ lease, now: () => Date.now(), provider: { supports: () => true, run }, ledger: { started, finished }, eligible: () => true, parse: text => text, enabled: true });
  return { controller, result, started, finished, run, lease };
}
test('产品未验证组合始终拒绝且没有网络入口', () => {
  expect(predictionProvider.supports(source)).toBe(false);
});
test('150ms 后落 started 再派发，同一结算不重试', async () => {
  const h = harness();
  h.controller.settled(source, '输入');
  await vi.advanceTimersByTimeAsync(149);
  expect(h.run).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(h.started).toHaveBeenCalledTimes(1);
  expect(h.run).toHaveBeenCalledTimes(1);
  h.result.resolve({ text: '继续检查' });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.controller.getCandidate()).toBe('继续检查');
  h.controller.settled(source, '输入');
  await vi.advanceTimersByTimeAsync(10000);
  expect(h.run).toHaveBeenCalledTimes(1);
});
test('started 写入失败零派发并锁定 ledger error', async () => {
  const h = harness();
  h.started.mockRejectedValueOnce(new Error('磁盘失败'));
  h.controller.settled(source, '输入');
  await vi.advanceTimersByTimeAsync(150);
  expect(h.run).not.toHaveBeenCalled();
  expect(h.controller.status().reason).toBe('ledger-error');
});
test('超时和 reload 不释放忽略 abort 的物理槽，迟到不得显示', async () => {
  const h = harness();
  h.controller.settled(source, '输入');
  await vi.advanceTimersByTimeAsync(15150);
  expect(h.controller.status().slot).toBe('draining');
  const next = harness(h.lease);
  next.controller.settled({ ...source, assistantEntryId: 'b' }, '输入');
  await vi.advanceTimersByTimeAsync(150);
  expect(next.run).not.toHaveBeenCalled();
  h.result.resolve({ text: '旧建议' });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.controller.getCandidate()).toBeNull();
  expect(next.controller.status().slot).toBe('free');
  expect(next.controller.status().reason).toBe('idle');
});
test('等待 started 时失效不得派发，直到写入结束才归还槽', async () => {
  const h = harness(); const write = deferred<void>();
  h.started.mockImplementationOnce(() => write.promise);
  h.controller.settled(source, '输入');
  await vi.advanceTimersByTimeAsync(150);
  h.controller.invalidate();
  expect(h.controller.status().slot).toBe('draining');
  write.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.run).not.toHaveBeenCalled();
  expect(h.finished.mock.calls[0]?.[0]).toMatchObject({ status: 'not-dispatched' });
});
test('进程预算跨实例保留20次及10秒间隔，容量满拒绝新会话', async () => {
  const lease = createPredictionLease(1);
  for (let i = 0; i < 20; i++) {
    const h = harness(lease);
    h.controller.settled({ ...source, assistantEntryId: `a${i}` }, '输入');
    await vi.advanceTimersByTimeAsync(150);
    expect(h.run).toHaveBeenCalledTimes(1);
    h.result.resolve({ text: null });
    await vi.advanceTimersByTimeAsync(10000);
  }
  const h = harness(lease);
  h.controller.settled({ ...source, assistantEntryId: 'last' }, '输入');
  await vi.advanceTimersByTimeAsync(150);
  expect(h.run).not.toHaveBeenCalled();
  h.controller.settled({ ...source, sessionId: 'new' }, '输入');
  await vi.advanceTimersByTimeAsync(150);
  expect(h.run).not.toHaveBeenCalled();
});
test('明确关闭时测试注入也不能绕过 opt-in', async () => {
  const h = harness(); h.controller.setEnabled(false);
  h.controller.settled(source, '输入');
  await vi.advanceTimersByTimeAsync(150);
  expect(h.run).not.toHaveBeenCalled();
  expect(h.controller.status().reason).toBe('off');
});
test('完成后10秒内不同实例仍不得派发，关闭后无剩余计时器', async () => {
  const h = harness(); h.controller.settled(source, '输入');
  await vi.advanceTimersByTimeAsync(150);
  h.result.resolve({ text: null }); await vi.advanceTimersByTimeAsync(0);
  const next = harness(h.lease);
  next.controller.settled({ ...source, assistantEntryId: 'b' }, '输入');
  await vi.advanceTimersByTimeAsync(150);
  expect(next.run).not.toHaveBeenCalled();
  next.controller.invalidate();
  expect(vi.getTimerCount()).toBe(0);
});
test('失效后的旧回调不能显示或清除另一实例的新槽', async () => {
  const h = harness(); h.controller.settled(source, '输入');
  await vi.advanceTimersByTimeAsync(150);
  h.controller.invalidate(); h.result.resolve({ text: '旧建议' });
  await vi.advanceTimersByTimeAsync(10000);
  const next = harness(h.lease);
  next.controller.settled({ ...source, assistantEntryId: 'b' }, '输入');
  await vi.advanceTimersByTimeAsync(150);
  expect(next.run).toHaveBeenCalledTimes(1);
  h.controller.invalidate();
  expect(next.controller.status().slot).toBe('reserved');
  expect(h.controller.getCandidate()).toBeNull();
});
test('已排队旧计时回调不改变新 generation 的阶段或计时器', () => {
  const timers = vi.spyOn(globalThis, 'setTimeout');
  const h = harness();
  h.controller.settled(source, '旧输入');
  const oldCallback = timers.mock.calls[0]?.[0];
  h.controller.settled({ ...source, assistantEntryId: '新回合' }, '新输入');
  if (typeof oldCallback !== 'function') throw new Error('未捕获旧计时回调');
  oldCallback();
  expect(h.controller.status().phase).toBe('scheduled');
  h.controller.invalidate();
  expect(vi.getTimerCount()).toBe(0);
  timers.mockRestore();
});
test('provider 已终止时慢完成账本不再受请求期限影响', async () => {
  const h = harness();
  const write = deferred<void>();
  h.finished.mockImplementationOnce(() => write.promise);
  h.controller.settled(source, '输入');
  await vi.advanceTimersByTimeAsync(150);
  h.result.resolve({ text: '继续检查' });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.controller.getCandidate()).toBe('继续检查');
  await vi.advanceTimersByTimeAsync(15000);
  expect(h.controller.getCandidate()).toBe('继续检查');
  expect(h.controller.status().slot).toBe('reserved');
  expect(vi.getTimerCount()).toBe(0);
  write.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.controller.status().slot).toBe('free');
});

test('派发前草稿变为非空时跳过请求且不预留次数', async () => {
  const h = harness();
  let empty = true;
  const changed = vi.fn();
  const options = { lease: h.lease, enabled: true, ledger: { started: h.started, finished: h.finished },
    provider: { supports: () => true, run: h.run }, eligible: () => true, parse: (text: string) => text,
    canDispatch: () => empty, onChange: changed };
  const controller = new PredictionController(options);
  controller.settled(source, '输入');
  empty = false;
  await vi.advanceTimersByTimeAsync(150);
  expect(h.started).not.toHaveBeenCalled();
  expect(h.run).not.toHaveBeenCalled();
  expect(controller.status().requests).toBe(0);
  expect(changed).toHaveBeenCalled();
});

test('started 等待期间输入则不派发，记为 not-dispatched', async () => {
  const h = harness();
  const write = deferred<void>();
  h.started.mockImplementationOnce(() => write.promise);
  let empty = true;
  const options = { lease: h.lease, enabled: true, ledger: { started: h.started, finished: h.finished },
    provider: { supports: () => true, run: h.run }, eligible: () => true, parse: (text: string) => text,
    canDispatch: () => empty };
  const controller = new PredictionController(options);
  controller.settled(source, '输入');
  await vi.advanceTimersByTimeAsync(150);
  empty = false;
  write.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.run).not.toHaveBeenCalled();
  expect(h.finished.mock.calls[0]?.[0].status).toBe('not-dispatched');
});

test('已派发后的草稿变化不取消候选，来源失效则 getter 不再暴露', async () => {
  const h = harness();
  let empty = true;
  let current = true;
  const changed = vi.fn();
  const options = { lease: h.lease, enabled: true, ledger: { started: h.started, finished: h.finished },
    provider: { supports: () => true, run: h.run }, eligible: () => current, parse: (text: string) => text,
    canDispatch: () => empty, onChange: changed };
  const controller = new PredictionController(options);
  controller.settled(source, '输入');
  await vi.advanceTimersByTimeAsync(150);
  empty = false;
  h.result.resolve({ text: '继续检查' });
  await vi.advanceTimersByTimeAsync(0);
  expect(controller.getCandidate()).toBe('继续检查');
  expect(changed).toHaveBeenCalled();
  current = false;
  expect(controller.getCandidate()).toBeNull();
});

test('退役来源的迟到完成不会通知下一会话重绘', async () => {
  const h = harness();
  const changed = vi.fn();
  const controller = new PredictionController({ enabled: true, lease: h.lease,
    ledger: { started: h.started, finished: h.finished }, provider: { supports: () => true, run: h.run },
    eligible: () => true, parse: text => text, onChange: changed });
  controller.settled(source, '输入');
  await vi.advanceTimersByTimeAsync(150);
  controller.dispose();
  changed.mockClear();
  h.result.resolve({ text: '旧结果' });
  await vi.advanceTimersByTimeAsync(0);
  expect(changed).not.toHaveBeenCalled();
  expect(controller.getCandidate()).toBeNull();
});
