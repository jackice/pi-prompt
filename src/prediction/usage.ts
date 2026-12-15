import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, normalize, parse, relative, sep } from 'node:path';
import type { PredictionLedger, PredictionRecord } from './controller.js';

type LedgerRecord = PredictionRecord & { provider?: string; model?: string };
type EventStatus = PredictionRecord['status'] | 'reconciled';
export interface PredictionUsageEvent {
  requestId: string;
  sessionId: string;
  assistantEntryId: string;
  provider?: string;
  model?: string;
  timestamp: string;
  status: EventStatus;
  usageKnown: boolean;
  usage?: Readonly<Record<string, number>>;
}
const usageKeys = ['input', 'output', 'total', 'inputTokens', 'outputTokens', 'totalTokens', 'cacheRead', 'cacheWrite', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'cost', 'inputCost', 'outputCost', 'cacheReadCost', 'cacheWriteCost', 'totalCost'] as const;
function safeId(value: string): void {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) throw new Error('预测账本标识不安全');
}
function trustedUsage(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const usage: Record<string, number> = {};
  for (const key of usageKeys) {
    const number = Reflect.get(value, key);
    if (typeof number === 'number' && Number.isFinite(number) && number >= 0) usage[key] = number;
  }
  return Object.keys(usage).length ? usage : undefined;
}
async function verifyDirectories(path: string): Promise<void> {
  let cursor = parse(path).root;
  for (const part of relative(cursor, path).split(sep).filter(Boolean)) {
    cursor = join(cursor, part);
    const info = await lstat(cursor);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('预测账本目录不安全');
  }
}

export function createPredictionLedger({ agentDir, instanceId = randomUUID() }: { agentDir: string; instanceId?: string }): PredictionLedger & { reconciled(record: LedgerRecord): Promise<void> } {
  safeId(instanceId);
  if (!isAbsolute(agentDir) || normalize(agentDir) !== agentDir || agentDir.includes('\0')) throw new Error('预测账本路径不安全');
  let resolvedAgentDir: string | undefined;
  const requests = new Map<string, { sessionId: string; assistantEntryId: string; finished: boolean; known: boolean; reconciled: boolean }>();
  let queue = Promise.resolve();
  const files = new Map<string, { dev: number; ino: number }>();
  async function append(record: LedgerRecord, status: EventStatus): Promise<void> {
    safeId(record.requestId); safeId(record.sessionId); safeId(record.assistantEntryId);
    const previous = requests.get(record.requestId);
    if (previous && (previous.sessionId !== record.sessionId || previous.assistantEntryId !== record.assistantEntryId)) throw new Error('预测账本请求来源不一致');
    if (status !== 'started' && !previous) throw new Error('预测账本缺少请求起点');
    const usage = status === 'started' ? undefined : trustedUsage(record.usage);
    if (status === 'started' && previous) return;
    if (status === 'reconciled') {
      if (!previous?.finished) throw new Error('预测账本尚未终结');
      if (!usage || previous.known || previous.reconciled) return;
    } else if (status !== 'started' && previous?.finished) return;
    const event: PredictionUsageEvent = {
      requestId: record.requestId, sessionId: record.sessionId, assistantEntryId: record.assistantEntryId,
      timestamp: new Date().toISOString(), status, usageKnown: usage !== undefined,
      ...(usage ? { usage } : {}),
    };
    for (const key of ['provider', 'model'] as const) {
      const value = record[key];
      if (value !== undefined) {
        if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$/.test(value) || /(?:sk-|Bearer)/i.test(value)) throw new Error('预测账本模型标识不安全');
        event[key] = value;
      }
    }
    // 仅解析配置的可信入口；账本下级路径仍逐级拒绝链接，入口改向不重定向既有实例。
    resolvedAgentDir ??= await realpath(agentDir);
    await verifyDirectories(resolvedAgentDir);
    const directory = join(resolvedAgentDir, 'pi-prompt', 'prediction-usage');
    for (const path of [join(resolvedAgentDir, 'pi-prompt'), directory]) {
      try { await mkdir(path, { mode: 0o700 }); } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
      }
      await verifyDirectories(path);
      await chmod(path, 0o700);
    }
    const path = join(directory, `${record.sessionId}-${instanceId}.jsonl`);
    // 每次重新检查目录并使用 NOFOLLOW，拒绝文件链接与硬链接，不缓存可被替换的路径句柄。
    const firstWrite = !files.has(path);
    const file = await open(path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK | (firstWrite ? constants.O_CREAT | constants.O_EXCL : 0), 0o600);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1) throw new Error('预测账本文件不安全');
      const original = files.get(path);
      if (original && (original.dev !== info.dev || original.ino !== info.ino)) throw new Error('预测账本文件已被替换');
      await verifyDirectories(directory);
      const current = await lstat(path);
      if (current.isSymbolicLink() || current.dev !== info.dev || current.ino !== info.ino) throw new Error('预测账本文件已被替换');
      await file.chmod(0o600);
      await file.writeFile(`${JSON.stringify(event)}\n`, 'utf8');
      await file.sync();
      if (firstWrite) {
        const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { await parent.sync(); } finally { await parent.close(); }
        files.set(path, { dev: info.dev, ino: info.ino });
      }
    } finally { await file.close(); }
    if (status === 'started') requests.set(record.requestId, { sessionId: record.sessionId, assistantEntryId: record.assistantEntryId, finished: false, known: false, reconciled: false });
    else if (previous) { previous.finished = true; previous.known = usage !== undefined; previous.reconciled = status === 'reconciled'; }
  }
  function enqueue(record: LedgerRecord, status: EventStatus): Promise<void> {
    // 队列失败后保持拒绝状态，由 controller 熔断，绝不吞掉写入失败。
    queue = queue.then(() => append(record, status));
    return queue;
  }
  return {
    started: record => enqueue(record, 'started'),
    finished: record => {
      if (!['finished', 'not-dispatched', 'cancelled', 'timeout', 'error'].includes(record.status)) return Promise.reject(new Error('预测账本终态无效'));
      return enqueue(record, record.status);
    },
    reconciled: record => enqueue(record, 'reconciled'),
  };
}

/** 重读 JSONL 后按请求合并，孤立起点及缺失用量始终计为未知。 */
export function aggregatePredictionUsage(rows: readonly unknown[]) {
  const requests = new Map<string, { known: boolean; usage?: Record<string, number> }>();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !('requestId' in row) || typeof row.requestId !== 'string' || !('status' in row)) continue;
    if (row.status === 'started') { if (!requests.has(row.requestId)) requests.set(row.requestId, { known: false }); continue; }
    const request = requests.get(row.requestId);
    if (!request || request.known || !['finished', 'not-dispatched', 'cancelled', 'timeout', 'error', 'reconciled'].includes(String(row.status))) continue;
    const usage = 'usageKnown' in row && row.usageKnown === true && 'usage' in row ? trustedUsage(row.usage) : undefined;
    if (usage) { request.known = true; request.usage = usage; }
  }
  let known = 0;
  const usage: Record<string, number> = {};
  for (const request of requests.values()) if (request.known) {
    known++;
    for (const [key, value] of Object.entries(request.usage ?? {})) usage[key] = (usage[key] ?? 0) + value;
  }
  return { requests: requests.size, known, unknown: requests.size - known, usage };
}
