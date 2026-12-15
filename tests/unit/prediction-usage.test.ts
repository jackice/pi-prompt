import { afterEach, expect, test } from 'vitest';
import { mkdtemp, readFile, readdir, rm, stat, mkdir, symlink, writeFile, realpath, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPredictionLedger, aggregatePredictionUsage } from '../../src/prediction/usage.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'prediction-ledger-')); roots.push(root);
  // macOS 的系统临时目录可能经由符号链接，使用真实路径作为可信入口。
  const agentDir = await realpath(root);
  return { agentDir, dir: join(agentDir, 'pi-prompt/prediction-usage'), ledger: createPredictionLedger({ agentDir, instanceId: 'instance-1' }) };
}
const record = { requestId: 'req-1', sessionId: 'session-1', assistantEntryId: 'assistant-1', status: 'started' as const };
async function rows(dir: string) { return (await readFile(join(dir, 'session-1-instance-1.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)); }

test('异步串行追加且 started 返回前已持久化，权限仅属主可读写', async () => {
  const { ledger, dir, agentDir } = await fixture();
  await ledger.started(record);
  expect((await rows(dir))[0]).toMatchObject({ ...record, usageKnown: false });
  await Promise.all([ledger.finished({ ...record, status: 'finished', usage: { input: 3, output: 2 } }), ledger.finished({ ...record, status: 'finished', usage: { input: 3, output: 2 } })]);
  expect((await rows(dir)).map(row => row.status)).toEqual(['started', 'finished']);
  expect((await stat(join(agentDir, 'pi-prompt'))).mode & 0o777).toBe(0o700);
  expect((await stat(dir)).mode & 0o777).toBe(0o700);
  expect((await stat(join(dir, 'session-1-instance-1.jsonl'))).mode & 0o777).toBe(0o600);
});

test.each(['agent', 'parent'])('允许%s入口链接但账本仍写入真实目录', async target => {
  const { agentDir, dir } = await fixture();
  const alias = join(agentDir, 'alias');
  await symlink(agentDir, alias);
  const entry = target === 'agent' ? alias : join(alias, 'nested');
  if (target === 'parent') await mkdir(join(agentDir, 'nested'));
  const ledger = createPredictionLedger({ agentDir: entry, instanceId: 'instance-1' });
  await ledger.started(record);
  const actualDir = target === 'agent' ? dir : join(agentDir, 'nested/pi-prompt/prediction-usage');
  expect((await rows(actualDir))[0].status).toBe('started');
  expect((await stat(actualDir)).mode & 0o777).toBe(0o700);
});

test('入口链接改向不改变已启动账本的真实位置', async () => {
  const { agentDir, dir } = await fixture();
  const alias = join(agentDir, 'alias');
  const other = join(agentDir, 'other');
  await mkdir(other);
  await symlink(agentDir, alias);
  const ledger = createPredictionLedger({ agentDir: alias, instanceId: 'instance-1' });
  await ledger.started(record);
  await unlink(alias);
  await symlink(other, alias);
  await ledger.finished({ ...record, status: 'finished' });
  expect((await rows(dir)).map(row => row.status)).toEqual(['started', 'finished']);
  expect(await readdir(other)).toEqual([]);
});

test('解析入口后仍拒绝账本下级链接且不改变目标权限', async () => {
  const { agentDir } = await fixture();
  const alias = join(agentDir, 'alias');
  const outside = join(agentDir, 'outside');
  await mkdir(outside, { mode: 0o755 });
  const mode = (await stat(outside)).mode;
  await symlink(agentDir, alias);
  await symlink(outside, join(agentDir, 'pi-prompt'));
  const ledger = createPredictionLedger({ agentDir: alias });
  await expect(ledger.started(record)).rejects.toThrow();
  expect(await readdir(outside)).toEqual([]);
  expect((await stat(outside)).mode).toBe(mode);
});

test('晚到可信计量仅追加一次且未知绝不变零', async () => {
  const { ledger, dir } = await fixture();
  await ledger.started(record);
  await ledger.finished({ ...record, status: 'timeout' });
  expect(aggregatePredictionUsage(await rows(dir))).toMatchObject({ requests: 1, known: 0, unknown: 1, usage: {} });
  await ledger.reconciled({ ...record, status: 'timeout', usage: { input: 4, cost: 0 } });
  await ledger.reconciled({ ...record, status: 'timeout', usage: { input: 99 } });
  expect((await rows(dir)).map(row => row.status)).toEqual(['started', 'timeout', 'reconciled']);
  expect(aggregatePredictionUsage(await rows(dir))).toMatchObject({ requests: 1, known: 1, unknown: 0, usage: { input: 4, cost: 0 } });
});

test('孤立 started 可重读核对且实例与会话文件分离', async () => {
  const { ledger, dir, agentDir } = await fixture();
  await ledger.started(record);
  await createPredictionLedger({ agentDir, instanceId: 'instance-2' }).started({ ...record, sessionId: 'other' });
  expect((await readdir(dir)).sort()).toEqual(['other-instance-2.jsonl', 'session-1-instance-1.jsonl']);
  expect(aggregatePredictionUsage(await rows(dir))).toMatchObject({ requests: 1, unknown: 1 });
});

test('只序列化允许字段，拒绝原文、异常和任意 usage 字段', async () => {
  const { ledger, dir } = await fixture();
  const extra = { ...record, provider: 'openai', model: 'gpt-5', text: '秘密正文', error: { body: '凭据' } };
  await ledger.started(extra);
  await ledger.finished({ ...record, status: 'finished', usage: { input: 2, secret: 123, output: NaN, cost: -1 } });
  const content = await readFile(join(dir, 'session-1-instance-1.jsonl'), 'utf8');
  expect(content).not.toMatch(/秘密正文|凭据|secret|NaN/);
  expect((await rows(dir))[1].usage).toEqual({ input: 2 });
});

for (const field of ['requestId', 'sessionId', 'assistantEntryId'] as const) test(`拒绝不安全 ${field}`, async () => {
  const { ledger } = await fixture();
  await expect(ledger.started({ ...record, [field]: '../escape' })).rejects.toThrow();
});

test('拒绝不安全实例和非绝对入口', () => {
  expect(() => createPredictionLedger({ agentDir: '/tmp', instanceId: '../escape' })).toThrow();
  expect(() => createPredictionLedger({ agentDir: 'relative' })).toThrow();
});

for (const target of ['directory', 'file', 'ancestor'] as const) test(`拒绝 ${target} 符号链接并保持目标不变`, async () => {
  const { agentDir, dir, ledger } = await fixture();
  const outside = join(agentDir, 'outside'); await mkdir(outside);
  if (target === 'ancestor') {
    await symlink(outside, join(agentDir, 'pi-prompt'));
  } else if (target === 'directory') {
    await mkdir(join(agentDir, 'pi-prompt')); await symlink(outside, dir);
  } else {
    await mkdir(dir, { recursive: true });
    const secret = join(outside, 'secret'); await writeFile(secret, '保持不变');
    await symlink(secret, join(dir, 'session-1-instance-1.jsonl'));
  }
  await expect(ledger.started(record)).rejects.toThrow();
  if (target === 'file') expect(await readFile(join(outside, 'secret'), 'utf8')).toBe('保持不变');
});

test('写入错误向调用方拒绝且后续队列不吞失败', async () => {
  const { agentDir, ledger } = await fixture();
  await writeFile(join(agentDir, 'pi-prompt'), '阻断路径');
  await expect(ledger.started(record)).rejects.toThrow();
  await expect(ledger.finished({ ...record, status: 'error' })).rejects.toThrow();
});

test('终态必须对应同一请求来源，已知用量不被重复终态覆盖', async () => {
  const { ledger, dir } = await fixture();
  await ledger.started(record);
  await expect(ledger.finished({ ...record, assistantEntryId: 'wrong', status: 'finished' })).rejects.toThrow();
  expect((await rows(dir))).toHaveLength(1);
});

test('两次追加之间替换普通文件时拒绝且不写入替换文件', async () => {
  const { ledger, dir } = await fixture();
  await ledger.started(record);
  const path = join(dir, 'session-1-instance-1.jsonl');
  const original = await readFile(path, 'utf8');
  await writeFile(join(dir, 'saved.jsonl'), original);
  await unlink(path);
  await writeFile(path, 'replacement\n');
  await expect(ledger.finished({ ...record, status: 'finished' })).rejects.toThrow('被替换');
  expect(await readFile(path, 'utf8')).toBe('replacement\n');
});

test('同一显式实例不能复用已有文件，避免两个进程共享写序', async () => {
  const { ledger, agentDir, dir } = await fixture();
  await ledger.started(record);
  const duplicate = createPredictionLedger({ agentDir, instanceId: 'instance-1' });
  await expect(duplicate.started({ ...record, requestId: 'req-2' })).rejects.toThrow();
  expect(await rows(dir)).toHaveLength(1);
});

test('已知零用量有效，重复终态和 reconciliation 不重复扣量', async () => {
  const { ledger, dir } = await fixture();
  await ledger.started(record);
  await ledger.finished({ ...record, status: 'finished', usage: { input: 0, cost: 0 } });
  await ledger.finished({ ...record, status: 'error', usage: { input: 10 } });
  await ledger.reconciled({ ...record, usage: { input: 20 } });
  expect(await rows(dir)).toHaveLength(2);
  expect(aggregatePredictionUsage(await rows(dir))).toEqual({ requests: 1, known: 1, unknown: 0, usage: { input: 0, cost: 0 } });
});
