import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, Message, ModelsSimpleStreamOptions } from '@earendil-works/pi-ai';
import { containsPredictionSecret, hasInvalidPredictionUnicode, PREDICTION_INSTRUCTION, PREDICTION_SYSTEM_PROMPT, type PredictionContextMessage } from './context.js';
import { parsePrediction } from './parser.js';

export interface PredictionSource {
  sessionId: string;
  assistantEntryId: string;
  /** 宿主须绑定 runtime、分支、编辑器、模型及 thinking 的完整身份。 */
  identity: string;
  provider?: string;
  model?: string;
  api?: string;
  hostVersion?: string;
}

export interface PredictionResult {
  text: string | null;
  /** 仅传递已证明来源的计量；缺失代表未知，不是零。 */
  usage?: Readonly<Record<string, number>>;
}

/** 程序化依赖边界；默认产品 provider 必须先通过正式支持门禁，不能读取测试配置绕过。 */
export interface PredictionProvider {
  supports(source: PredictionSource): boolean;
  run(request: { requestId: string; source: PredictionSource; payload: string; signal: AbortSignal }): Promise<PredictionResult>;
}

/** 用户批准的试用组合；不代表模型质量通过发布验收。 */
export const VERIFIED_PREDICTION_COMBINATIONS = Object.freeze([
  Object.freeze({ provider: 'deepseek', model: 'deepseek-flash', api: 'openai-completions' }),
]);

export function createRegistryPredictionProvider(options: {
  getContext: () => ExtensionContext | undefined;
  hostVersion: string;
}): PredictionProvider {
  const supports = (source: PredictionSource): boolean => {
    // 开发依赖 1.7 的静态声明不能替代实装 1.9.1 的公开能力与逐组合证明。
    if (options.hostVersion !== '1.9.1' || source.hostVersion !== options.hostVersion) return false;
    const ctx = options.getContext();
    if (!ctx?.model || typeof ctx.modelRegistry?.streamSimple !== 'function') return false;
    if (ctx.model.provider !== source.provider || ctx.model.id !== source.model || ctx.model.api !== source.api) return false;
    return VERIFIED_PREDICTION_COMBINATIONS.some(combination =>
      combination.provider === source.provider && combination.model === source.model && combination.api === source.api);
  };
  return {
    supports,
    async run(request) {
      // run 本身也是许可边界；不得依赖调用方之前的 supports 结果。
      if (!supports(request.source)) throw new Error('尚无经过验证的预测供应商组合');
      const ctx = options.getContext();
      if (!ctx?.model || ctx.model.provider !== request.source.provider || ctx.model.id !== request.source.model ||
          ctx.model.api !== request.source.api || typeof ctx.modelRegistry?.streamSimple !== 'function') {
        throw new Error('预测来源的公开 registry 能力已失效');
      }
      return runRegistryPredictionTransport({ registry: ctx.modelRegistry, model: ctx.model, request });
    },
  };
}

/** 无宿主上下文时保持关闭；现有 controller 默认依赖保留此安全实例。 */
export const predictionProvider: PredictionProvider = createRegistryPredictionProvider({
  getContext: () => undefined,
  hostVersion: '',
});

type PredictionRequest = Parameters<PredictionProvider['run']>[0];
type Registry = Pick<ExtensionContext['modelRegistry'], 'streamSimple'>;

/** 仅映射公开 1.9.1 增量字段；旧开发声明没有观察器时也不使用 any。 */
type RegistryStreamOptions191 = ModelsSimpleStreamOptions & {
  onProviderStreamEvent: (data: unknown) => void;
  maxRetries: number;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function tokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** 仅处理旧 Codex 离线探针已核对的公开原始终止事件，不猜测其他 API 的归一化值。 */
function codexUsage(event: unknown): Readonly<Record<string, number>> | undefined {
  if (!record(event) || event.type !== 'response.completed' || !record(event.response)) return undefined;
  const usage = event.response.usage;
  if (!record(usage) || !tokenCount(usage.input_tokens) || !tokenCount(usage.output_tokens)) return undefined;
  const result: Record<string, number> = { input: usage.input_tokens, output: usage.output_tokens };
  if (tokenCount(usage.total_tokens)) result.totalTokens = usage.total_tokens;
  if (record(usage.input_tokens_details) && tokenCount(usage.input_tokens_details.cached_tokens)) {
    const cached = usage.input_tokens_details.cached_tokens;
    if (cached > usage.input_tokens) return undefined;
    result.input = usage.input_tokens - cached;
    result.cacheRead = cached;
  }
  if (record(usage.output_tokens_details) && tokenCount(usage.output_tokens_details.reasoning_tokens)) {
    result.reasoningTokens = usage.output_tokens_details.reasoning_tokens;
  }
  return result;
}

/** 只接收受限快照 DTO；传输不能从会话补数据，也不能将损坏快照当作提示词发送。 */
function payloadHistory(payload: string): PredictionContextMessage[] | undefined {
  if (typeof payload !== 'string' ||
      Buffer.byteLength(payload, 'utf8') + Buffer.byteLength(PREDICTION_SYSTEM_PROMPT + PREDICTION_INSTRUCTION, 'utf8') > 12 * 1024) return undefined;
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (!record(snapshot) || Object.keys(snapshot).length !== 1 || !Array.isArray(snapshot.messages)) return undefined;
  const messages: unknown[] = snapshot.messages;
  if (messages.length < 2 || messages.length > 12) return undefined;
  const history: PredictionContextMessage[] = [];
  for (const message of messages) {
    if (!record(message) || Object.keys(message).length !== 3 ||
        (message.role !== 'user' && message.role !== 'assistant') || typeof message.text !== 'string' ||
        !message.text.trim() || typeof message.truncated !== 'boolean' ||
        Buffer.byteLength(JSON.stringify(message.text), 'utf8') - 2 > 800 ||
        containsPredictionSecret(message.text) || hasInvalidPredictionUnicode(message.text)) return undefined;
    history.push({ role: message.role, text: message.text, truncated: message.truncated });
  }
  if (history.at(-1)?.role !== 'assistant' || !history.some(message => message.role === 'user')) return undefined;
  return history;
}

/**
 * 离线 harness 的传输合同入口，不注册为产品 provider，也不授予任何组合许可。
 * 产品路径须先获得独立的逐组合支持记录，不能把此函数当作授权开关。
 */
export async function runRegistryPredictionTransport(options: {
  registry: Registry;
  model: NonNullable<ExtensionContext['model']>;
  request: PredictionRequest;
}): Promise<PredictionResult> {
  const { registry, model, request } = options;
  if (!request.requestId || request.requestId === request.source.sessionId) throw new Error('预测请求必须使用独立身份');
  if (request.signal.aborted) return { text: null };
  let usage: PredictionResult['usage'];
  const history = payloadHistory(request.payload);
  if (!history) return { text: null };
  const messages: Message[] = history.map((message): Message => message.role === 'user'
    ? { role: 'user', content: message.truncated ? `[truncated; tail shown]\n${message.text}` : message.text, timestamp: 0 }
    : {
      role: 'assistant', content: [{ type: 'text', text: message.truncated ? `[truncated; tail shown]\n${message.text}` : message.text }],
      api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', timestamp: 0,
      // SDK 必需的历史协议封装，不是本次预测请求的计量；usage 仍只接受原始终态。
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
  messages.push({ role: 'user', content: PREDICTION_INSTRUCTION, timestamp: 0 });
  if (Buffer.byteLength(PREDICTION_SYSTEM_PROMPT, 'utf8') + Buffer.byteLength(JSON.stringify(messages), 'utf8') > 12 * 1024) return { text: null };
  const streamOptions: RegistryStreamOptions191 = {
    signal: request.signal,
    sessionId: request.requestId,
    maxTokens: 256,
    disableContinuation: true,
    cacheRetention: 'none',
    transport: 'sse',
    maxRetries: 0,
    onProviderStreamEvent(data) {
      if (model.api === 'openai-codex-responses') {
        const measured = codexUsage(data);
        if (measured) usage = measured;
      }
    },
  };
  const stream = registry.streamSimple(model, {
    systemPrompt: PREDICTION_SYSTEM_PROMPT,
    messages,
    tools: [],
  }, streamOptions);
  let terminal: AssistantMessage | undefined;
  let terminalCount = 0;
  let stopped = false;
  // 不保存 partial；即使已看到 done，也完整 drain，直到物理流结束。
  for await (const event of stream) {
    if (event.type === 'done' || event.type === 'error') {
      terminalCount++;
      terminal = event.type === 'done' ? event.message : event.error;
      stopped = event.type === 'done' && event.reason === 'stop';
    }
  }
  const final = await stream.result();
  const text = !request.signal.aborted && stopped && terminalCount === 1 && terminal === final
    ? parsePrediction(final) ?? null : null;
  return usage === undefined ? { text } : { text, usage };
}
