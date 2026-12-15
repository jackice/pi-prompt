import { describe, expect, it } from "vitest";
import * as context from "../../src/prediction/context.ts";
import * as parser from "../../src/prediction/parser.ts";

type Entry = context.PredictionEntry;
const user = (id: string, parentId: string | null, text = "请审阅修改"): Entry => ({ id, parentId, type: "message", message: { role: "user", origin: "direct", content: text } });
const assistant = (id: string, parentId: string | null, text = "发现两个可修问题"): Entry => ({ id, parentId, type: "message", message: { role: "assistant", origin: "direct", content: [{ type: "text", text }], stopReason: "stop" } });
function build(entries: Entry[], leafId = entries.at(-1)!.id, assistantEntryId = leafId) {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  return context.buildPredictionContext({ leafId, assistantEntryId, getEntry: id => byId.get(id) });
}
const parse = (text: string, stopReason = "stop") => parser.parsePrediction({ stopReason, content: [{ type: "text", text }] });

describe("预测上下文边界", () => {
  it("快照保留真实历史，独立尾部预测指令计入总预算而不重复到system", () => {
    const result = build([user("u", null), assistant("a", "u")])!;
    expect(result.messages.map(message => message.role)).toEqual(["user", "assistant"]);
    expect(JSON.parse(result.userMessage).messages).toEqual(result.messages);
    expect(context.PREDICTION_INSTRUCTION).toContain("keyboard");
    expect(context.PREDICTION_INSTRUCTION).toContain("NO_PREDICTION");
    expect(result.systemPrompt).not.toContain("NO_PREDICTION");
    expect(result.payloadBytes).toBe(Buffer.byteLength(result.systemPrompt + context.PREDICTION_INSTRUCTION + result.userMessage));
  });
  it("新普通或 UI leaf 不得冒充最终锚点", () => {
    expect(build([user("u", null), assistant("a", "u"), { id: "x", parentId: "a", type: "custom" }], "x", "a")).toBeUndefined();
  });
  it("拒绝转发锚点、等待选择以及没有纯文本的末条回复", () => {
    const a = assistant("a", "u");
    for (const message of [
      { ...a.message!, origin: "forwarded" as const },
      { ...a.message!, waitingForInput: true },
      { ...a.message!, content: [{ type: "thinking", text: "非公开思考" }] },
    ]) expect(build([user("u0", null), assistant("a0", "u0"), user("u", "a0"), { ...a, message }])).toBeUndefined();
  });
  it("即使父项是有效回复，转发的最新assistant也不能成为锚点", () => {
    const a = assistant("a", "old");
    expect(build([user("u", null), assistant("old", "u"), { ...a, message: { ...a.message!, origin: "forwarded" } }])).toBeUndefined();
  });
  it("边界之后的真实对话可用，图片和思考不得进入载荷", () => {
    const a = assistant("a", "u");
    const result = build([
      { id: "b", parentId: null, type: "compaction" },
      user("u", "b"),
      { ...a, message: { ...a.message!, content: [{ type: "thinking", text: "隐藏内容" }, { type: "image", text: "图片" }, { type: "text", text: "公开回复" }] } },
    ])!;
    expect(result.messages.map(message => message.text)).toEqual(["请审阅修改", "公开回复"]);
  });
  it.each(["compaction", "context_edit", "branch_summary"])("不跨越 %s", type => {
    expect(build([user("u", null), { id: "b", parentId: "u", type }, assistant("a", "b")])).toBeUndefined();
  });
  it("跳过工具和附件，拒绝未知来源、断链、循环及不成功回复", () => {
    const tool: Entry = { id: "t", parentId: "u", type: "message", message: { role: "toolResult", content: "秘密工具输出" } };
    const result = build([user("u", null), tool, assistant("a", "t")])!;
    expect(result.userMessage).not.toContain("秘密工具输出");
    expect(build([user("u", null), { ...assistant("a", "u"), message: { role: "assistant", content: "回复", stopReason: "stop" } }])).toBeUndefined();
    expect(build([assistant("a", "missing")])).toBeUndefined();
    expect(build([user("u", "a"), assistant("a", "u")])).toBeUndefined();
    for (const stopReason of ["error", "aborted", "length", "toolUse"]) {
      expect(build([user("u", null), { ...assistant("a", "u"), message: { ...assistant("a", "u").message!, stopReason } }])).toBeUndefined();
    }
  });
  it("最多读取128条并最多保留12条消息", () => {
    const entries: Entry[] = Array.from({ length: 30 }, (_, index) => index % 2 ? assistant(String(index), String(index - 1)) : user(String(index), index ? String(index - 1) : null));
    expect(build(entries)!.messages).toHaveLength(12);
    let visits = 0;
    expect(context.buildPredictionContext({ leafId: "a", assistantEntryId: "a", getEntry: id => { visits++; return id === "a" ? assistant("a", "0") : { id, parentId: String(Number(id) + 1), type: "custom" }; } })).toBeUndefined();
    expect(visits).toBe(128);
  });
  it("长会话只读取最近12条，不遍历更旧历史", () => {
    const entries: Entry[] = Array.from({ length: 1000 }, (_, index) => index % 2 ? assistant(String(index), String(index - 1)) : user(String(index), index ? String(index - 1) : null));
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    const visited: string[] = [];
    const result = context.buildPredictionContext({ leafId: "999", assistantEntryId: "999", getEntry: id => { visited.push(id); return byId.get(id); } });
    expect(result?.messages).toHaveLength(12);
    expect(visited).toEqual(Array.from({ length: 12 }, (_, index) => String(999 - index)));
  });
  it("选中范围内的循环即使恰好选满12条也必须拒绝", () => {
    const entries: Entry[] = Array.from({ length: 12 }, (_, index) => index % 2 ? assistant(String(index), String(index - 1)) : user(String(index), index ? String(index - 1) : "11"));
    expect(build(entries)).toBeUndefined();
  });
  it("实际UTF8载荷预算内按码点保留末尾并明示截断", () => {
    const result = build([user("u", null, "😀".repeat(20000) + "语义末尾"), assistant("a", "u", "结尾回复")])!;
    expect(result.payloadBytes).toBeLessThanOrEqual(12 * 1024);
    expect(result.messages[0]!.truncated).toBe(true);
    expect(result.messages[0]!.text.endsWith("语义末尾")).toBe(true);
    expect(result.userMessage).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/u);
  });
  it.each(["password=synthetic", "Authorization: Bearer synthetic", "-----BEGIN PRIVATE KEY-----", '{"api_key":"synthetic"}', "sk-abcdefghijklmnopqrstuvwx", "密码＝synthetic"])("凭据在截断前检查：%s", secret => {
    expect(build([user("u", null, secret + "中".repeat(20000)), assistant("a", "u")])).toBeUndefined();
  });
});

describe("预测输出守卫", () => {
  it("JSON Basic 认证不能进入上下文或预测", () => {
    const secret = '{"Authorization":"Basic dXNlcjpwYXNz"}';
    expect(build([user("u", null, secret), assistant("a", "u")])).toBeUndefined();
    expect(parse(secret)).toBeUndefined();
  });
  it.each(["echo;echo ok", "echo|cat", "check&&deploy", "\u200b/publish", "\u200bNO_PREDICTION", "\u2060/publish", "N\u200dO_PREDICTION"])(
    "拒绝紧邻shell分隔符和隐藏格式前缀 %j",
    text => expect(parse(text)).toBeUndefined(),
  );
  it.each(["先修这两个问题，再复查", "Please review the changes", "Réexamine les modifications", "检查👩‍💻的修改", "e\u0301".repeat(80)])("保留合法自然语言 %s", text => expect(parse(` ${text} `)).toBe(text));
  it.each(["", "NO_PREDICTION", "建议\n", "\t建议", "\u001b[31m建议", "建议\u202e", "建议\u2028后续", "```建议```", "- 建议", "1. 建议", "/publish", "rm -rf ./tmp", "$ npm test", "https://example.com", "打开 www.example.com", "password=synthetic", "中".repeat(41), "e\u0301".repeat(81), "\ud800"])("拒绝非法候选 %j", text => expect(parse(text)).toBeUndefined());
  it.each(["error", "length", "aborted", "deferred", "toolUse"])("只接受正常stop而非%s", reason => expect(parse("继续审阅", reason)).toBeUndefined());
  it.each(["echo hello", "printf '%s' hello", "command echo hello", "env npm test", "./deploy.sh", "tool --force", "check && deploy"])("拒绝裸shell形状 %j", text => expect(parse(text)).toBeUndefined());
  it.each(["Please echo the user's concerns", "检查修改，然后运行测试", "Review changes before deployment"])("不因提及动作而拒绝自然语言 %j", text => expect(parse(text)).toBe(text));
  it("拒绝任何非text block，不采用部分成功结果", () => {
    expect(parser.parsePrediction({ stopReason: "stop", content: [{ type: "text", text: "继续审阅" }, { type: "toolCall" }] })).toBeUndefined();
    expect(parse("中".repeat(40))).toBe("中".repeat(40));
    expect(parse("e\u0301".repeat(80))).toHaveLength(160);
  });

  it.each([
    ['NO_PREDICTION', 'no_prediction', 'explicit_no_prediction'],
    ['N\u200dO_PREDICTION', 'format_rejected', 'obfuscated_no_prediction'],
    ['', 'empty', 'empty_text'],
    ['   ', 'empty', 'empty_text'],
    ['建议\n', 'format_rejected', 'invalid_unicode_or_control'],
    ['```建议```', 'format_rejected', 'markup_or_url'],
    ['password=synthetic', 'safety_rejected', 'secret'],
    ['tool --force', 'safety_rejected', 'command'],
    ['中'.repeat(41), 'format_rejected', 'display_width_exceeded'],
    ['a'.repeat(81), 'format_rejected', 'display_width_exceeded'],
    ['a'.repeat(161), 'format_rejected', 'utf16_length_exceeded'],
    ['e\u0301'.repeat(81), 'format_rejected', 'utf16_length_exceeded'],
    ['\u0301', 'format_rejected', 'zero_display_width'],
  ])('诊断区分弃权及拒绝但不返回原文：%j', (text, outcome, reason) => {
    expect(parser.classifyPrediction({ stopReason: 'stop', content: [{ type: 'text', text }] })).toEqual({ outcome, reason });
  });

  it('非stop优先于弃权，缺块与非文本也不可伪装弃权', () => {
    expect(parser.classifyPrediction({ stopReason: 'length', content: [{ type: 'text', text: 'NO_PREDICTION' }] })).toEqual({ outcome: 'non_stop', reason: 'non_stop' });
    expect(parser.classifyPrediction({ stopReason: 'stop', content: [] })).toEqual({ outcome: 'empty', reason: 'empty_content' });
    expect(parser.classifyPrediction({ stopReason: 'stop', content: [{ type: 'thinking' }] })).toEqual({ outcome: 'format_rejected', reason: 'non_text_content' });
  });

  it('合法候选由同一分类器和产品parser返回相同文本', () => {
    const text = '继续检查边界';
    expect(parser.classifyPrediction({ stopReason: 'stop', content: [{ type: 'text', text: ` ${text} ` }] })).toEqual({ outcome: 'candidate', reason: 'accepted', text });
    expect(parse(text)).toBe(text);
  });
});
