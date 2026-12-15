import { randomUUID } from 'node:crypto';
import { predictionProvider, type PredictionProvider, type PredictionSource, type PredictionResult } from './provider.js';

type Phase = 'idle' | 'scheduled' | 'running' | 'offered' | 'retired';
type Reason = 'off' | 'unsupported' | 'idle' | 'running' | 'blocked' | 'ledger-error' | 'budget' | 'ineligible';
export interface PredictionRecord {
  requestId: string;
  sessionId: string;
  assistantEntryId: string;
  provider?: string;
  model?: string;
  status: 'started' | 'finished' | 'not-dispatched' | 'cancelled' | 'timeout' | 'error';
  usage?: PredictionResult['usage'];
}
export interface PredictionLedger {
  started(record: PredictionRecord): Promise<void>;
  finished(record: PredictionRecord): Promise<void>;
}
interface SessionBudget { attempts: number; anchors: Set<string> }
export interface PredictionLease {
  readonly capacity: number;
  sessions: Map<string, SessionBudget>;
  slot: { token: symbol; draining: boolean } | null;
  lastStart: number;
  ledgerError: boolean;
}
export function createPredictionLease(capacity = 256): PredictionLease {
  return { capacity, sessions: new Map(), slot: null, lastStart: -Infinity, ledgerError: false };
}
// 只保留有界预算和完成令牌，不持有正文、宿主、编辑器或认证。
const leaseKey = Symbol.for('@jackice/pi-prompt/prediction-lease/v1');
function processLease(): PredictionLease {
  const store = globalThis as typeof globalThis & { [leaseKey]?: PredictionLease };
  return store[leaseKey] ??= createPredictionLease();
}
export interface PredictionControllerOptions {
  enabled: boolean;
  ledger: PredictionLedger;
  eligible(source: PredictionSource): boolean;
  canDispatch?(): boolean;
  onChange?(): void;
  parse(text: string): string | undefined;
  provider?: PredictionProvider;
  lease?: PredictionLease;
  /** 必须是同一进程共享的单调时钟。 */
  now?: () => number;
  diagnostic?(code: 'ledger-start' | 'ledger-finish' | 'request' | 'eligibility' | 'render'): void;
}

export class PredictionController {
  private readonly lease: PredictionLease;
  private readonly provider: PredictionProvider;
  private readonly now: () => number;
  private enabled: boolean;
  private generation = 0;
  private phase: Phase = 'idle';
  private reason: Reason = 'idle';
  private candidate: string | null = null;
  private candidateSource: PredictionSource | null = null;
  private schedule: NodeJS.Timeout | undefined;
  private deadline: NodeJS.Timeout | undefined;
  private active: { token: symbol; abort: AbortController } | undefined;
  private requests = 0;
  private providerCalls = 0;
  private known = 0;
  private unknown = 0;

  constructor(private readonly options: PredictionControllerOptions) {
    this.enabled = options.enabled;
    this.lease = options.lease ?? processLease();
    this.provider = options.provider ?? predictionProvider;
    this.now = options.now ?? (() => performance.now());
  }
  status() {
    const reason = !this.lease.slot && (this.reason === 'blocked' || this.reason === 'running') ? 'idle' : this.reason;
    return { phase: this.phase, reason: !this.enabled ? 'off' : this.lease.ledgerError ? 'ledger-error' : this.lease.slot?.draining ? 'blocked' : reason,
      slot: this.lease.slot ? this.lease.slot.draining ? 'draining' : 'reserved' : 'free',
      generation: this.generation, requests: this.requests, providerCalls: this.providerCalls, physicalCalls: 'unknown', internalRetries: 'unknown', known: this.known, unknown: this.unknown };
  }
  getCandidate() { return this.candidateSource && this.allowed(this.candidateSource) ? this.candidate : null; }
  setEnabled(enabled: boolean) { this.invalidate(); this.enabled = enabled; this.changed(); }
  dispose() { this.enabled = false; this.invalidate(); }
  invalidate() {
    this.generation++;
    clearTimeout(this.schedule); this.schedule = undefined;
    clearTimeout(this.deadline); this.deadline = undefined;
    this.candidate = null; this.candidateSource = null; this.phase = 'retired';
    if (this.active) {
      if (this.lease.slot?.token === this.active.token) this.lease.slot.draining = true;
      this.active.abort.abort();
    }
    this.changed();
  }
  private allowed(source: PredictionSource) {
    try {
      return this.enabled && !this.lease.ledgerError && this.provider.supports(source) && this.options.eligible(source);
    } catch { this.diagnose('eligibility'); return false; }
  }
  private dispatchReady(): boolean {
    try { return this.options.canDispatch?.() ?? true; }
    catch { this.diagnose('eligibility'); return false; }
  }
  private changed(): void {
    try { this.options.onChange?.(); }
    catch { this.diagnose('render'); }
  }
  settled(source: PredictionSource, payload: string) {
    this.invalidate();
    source = { ...source };
    if (!this.enabled) { this.reason = 'off'; return; }
    try {
      if (!this.provider.supports(source)) { this.reason = 'unsupported'; return; }
    } catch { this.reason = 'unsupported'; this.diagnose('eligibility'); return; }
    if (!this.allowed(source) || !this.dispatchReady()) { this.reason = 'ineligible'; return; }
    const generation = this.generation;
    this.phase = 'scheduled';
    this.changed();
    this.schedule = setTimeout(() => {
      if (generation !== this.generation) return;
      this.schedule = undefined;
      // 所有异步错误归入此请求，不影响主输入 handler。
      void this.dispatch({ ...source }, payload, generation);
    }, 150);
  }
  private async dispatch(source: PredictionSource, payload: string, generation: number) {
    const valid = () => generation === this.generation && this.allowed(source);
    try {
      if (!valid() || !this.dispatchReady()) { if (generation === this.generation) this.phase = 'retired'; return; }
      const lease = this.lease;
      if (lease.slot) { this.reason = 'blocked'; this.phase = 'retired'; return; }
      let budget = lease.sessions.get(source.sessionId);
      if ((!budget && lease.sessions.size >= lease.capacity) || (budget && (budget.attempts >= 20 || budget.anchors.has(source.assistantEntryId))) || this.now() - lease.lastStart < 10000) {
        this.reason = 'budget'; this.phase = 'retired'; return;
      }
      if (!budget) { budget = { attempts: 0, anchors: new Set() }; lease.sessions.set(source.sessionId, budget); }
      budget.attempts++; budget.anchors.add(source.assistantEntryId);
      lease.lastStart = this.now();
      const token = Symbol(); const abort = new AbortController();
      lease.slot = { token, draining: false }; this.active = { token, abort };
      const expires = this.now() + 15000;
      let timedOut = false;
      this.phase = 'running'; this.reason = 'running'; this.requests++;
      this.changed();
      this.deadline = setTimeout(() => { timedOut = true; this.invalidate(); }, 15000);
      const record: PredictionRecord = {
        requestId: randomUUID(), sessionId: source.sessionId, assistantEntryId: source.assistantEntryId, status: 'started',
        ...(source.provider ? { provider: source.provider } : {}),
        ...(source.model ? { model: source.model } : {}),
      };
      let dispatched = false;
      let result: PredictionResult | undefined;
      let status: PredictionRecord['status'] = 'not-dispatched';
      try {
        try { await this.options.ledger.started(record); }
        catch { lease.ledgerError = true; this.reason = 'ledger-error'; this.diagnose('ledger-start'); return; }
        if (valid() && this.dispatchReady() && this.now() < expires) {
          dispatched = true;
          this.providerCalls++;
          result = await this.provider.run({ requestId: record.requestId, source, payload, signal: abort.signal });
          status = timedOut ? 'timeout' : valid() ? 'finished' : 'cancelled';
          if (status === 'finished' && result.text !== null) {
            const text = this.options.parse(result.text);
            if (valid()) {
              this.candidate = text ?? null;
              this.candidateSource = text ? source : null;
              this.phase = text ? 'offered' : 'retired';
              this.changed();
            }
          }
        }
      } catch { status = timedOut ? 'timeout' : abort.signal.aborted ? 'cancelled' : 'error'; this.diagnose('request'); }
      finally {
        if (this.active?.token === token) { clearTimeout(this.deadline); this.deadline = undefined; }
        // 只有所有者可归还物理槽；ledger 完成前也不允许下一次预留。
        try {
          if (!lease.ledgerError) await this.options.ledger.finished({ ...record, status, ...(result?.usage ? { usage: result.usage } : {}) });
        } catch { lease.ledgerError = true; this.invalidate(); this.diagnose('ledger-finish'); }
        if (dispatched) { if (result?.usage) this.known++; else this.unknown++; }
        if (lease.slot?.token === token) lease.slot = null;
        if (this.active?.token === token) { this.active = undefined; clearTimeout(this.deadline); this.deadline = undefined; }
        if (generation === this.generation && this.phase !== 'offered') this.phase = 'retired';
        if (generation === this.generation) this.reason = 'idle';
      }
    } catch {
      if (generation === this.generation) { this.reason = 'ineligible'; this.phase = 'retired'; }
      this.diagnose('eligibility');
    } finally {
      if (generation === this.generation) this.changed();
    }
  }
  private diagnose(code: 'ledger-start' | 'ledger-finish' | 'request' | 'eligibility' | 'render') {
    // 只报告错误类别，不向宿主传播异常或泄露异常正文。
    try { this.options.diagnostic?.(code); } catch { /* 诊断失败不重入。 */ }
  }
}
