import { displayWidth } from "@jackice/pi-ui";

/**
 * 会话标题清洗与裁剪。
 *
 * 与 pi-ui 的 `sanitizeLine()` 的区别：这里保留 ZWJ（U+200D）、变体选择符和组合字符，
 * 只删除终端转义序列、C0/C1 控制字符与双向控制字符。
 */

const ELLIPSIS = "…";
const INPUT_LIMIT = 4096;
const AUTO_TITLE_COLUMNS = 48;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const LINE_BREAKS = /\r\n|[\t\r\n\v\f\u0085\u2028\u2029]/g;
const INPUT_LINE_BREAKS = /\r\n|[\r\n\v\f\u0085\u2028\u2029]/g;

const ESCAPE_SEQUENCES = new RegExp(
  [
    // OSC accepts BEL as well as ST. The other control strings only accept ST.
    "(?:\\u001b\\]|\\u009d)[\\s\\S]*?(?:\\u0007|\\u001b\\\\|\\u009c|$)",
    "(?:\\u001b[PX^_]|[\\u0090\\u0098\\u009e\\u009f])[\\s\\S]*?(?:\\u001b\\\\|\\u009c|$)",
    // Embedded C0 controls do not end CSI, except for CAN, SUB and a new ESC.
    "(?:\\u001b\\[|\\u009b)[0-?\\u0000-\\u0017\\u0019\\u001c-\\u001f\\u007f]*(?:[ -/][ -/\\u0000-\\u0017\\u0019\\u001c-\\u001f\\u007f]*)?(?:[@-~]|[\\u0018\\u001a]|(?=\\u001b|$))",
    // 短 ESC 序列，如 ESC 7、ESC ( B、ESC # 8
    "\\u001b[ -/]*(?:[0-~]|$)",
  ].join("|"),
  "g",
);

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** 清洗会话名称；清洗后无可见宽度时返回空字符串。 */
export function cleanSessionTitle(raw: string | undefined): string {
  if (!raw) return "";
  const text = raw
    .replace(ESCAPE_SEQUENCES, "")
    .replace(LINE_BREAKS, " ")
    .replace(CONTROL_CHARS, "")
    .replace(BIDI_CONTROLS, "")
    .trim();
  return displayWidth(text) > 0 ? text : "";
}

function sliceByGrapheme(text: string, columns: number): string {
  if (columns <= 0) return "";
  let result = "";
  let used = 0;
  for (const { segment } of graphemeSegmenter.segment(text)) {
    const width = displayWidth(segment);
    if (used + width > columns) break;
    result += segment;
    used += width;
  }
  return result;
}

/** 按字素簇裁剪到终端列数，省略号计入列宽；不拆开组合字符与 emoji 序列。 */
export function fitTitleColumns(text: string, columns: number): string {
  const limit = Number.isFinite(columns) ? Math.floor(columns) : 0;
  if (limit <= 0) return "";
  if (displayWidth(text) <= limit) return text;
  const budget = limit - displayWidth(ELLIPSIS);
  if (budget <= 0) return sliceByGrapheme(text, limit);
  return `${sliceByGrapheme(text, budget)}${ELLIPSIS}`;
}

/** 标题流水线：先清洗再裁剪，返回未着色文本。 */
export function sessionTitleText(raw: string | undefined, columns: number): string {
  return fitTitleColumns(cleanSessionTitle(raw), columns);
}

const ACKNOWLEDGMENT = /^(?:hi|hello|hey|thanks|thank you|ok(?:ay)?|yes|no|continue|你好|您好|嗨|谢谢|好的?|可以|是|不|继续)[\s\p{P}]*$/iu;
const GREETING_PREFIX = /^(?:hi|hello|hey|你好|您好|嗨)[,，!！:：]\s*/iu;
const POLITE_PREFIX = /^(?:请(?:帮我|你)?|帮我|麻烦(?:你)?)[，,:：\s]*|^(?:please|(?:can|could|would) you)\b[,:\s]*/iu;
const SENSITIVE_INPUT = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bbearer\s+\S|(?:\b(?:password|passwd|pwd|(?:api[ _-]?)?key|(?:access[ _-]?)?token|secret)|密码|密钥)["']?\s*[:=：＝]|\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/@:]+:[^\s/@]+@/iu;
const NON_TASK_LINES = [
  /^(?:[a-z][a-z\d+.-]*:\/\/\S+|(?:~?\/|\.{1,2}[\\/]|[a-z]:[\\/]|\\\\)\S+|[\w.-]+(?:[\\/][\w.-]+)+)$/iu,
  /^(?:at\s+\S+.*:\d+|File "[^"]+", line \d+|Traceback \(|\[(?:DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL)\]|\[?\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2})/iu,
  /^(?:[$#>]\s+|(?:git|npm|npx|pnpm|yarn|bun|sudo|curl|wget|cd|ls|cat|mkdir|rm|chmod|docker|kubectl)(?:\s|$)|(?:make|python3?|node|bash|zsh)(?:$|\s+(?:-|\S+[./\\]|\S+$)))/iu,
  /^(?:[\[\]{},]+$|\{\s*"|\[\s*(?:[\[{"\d-]|true\b|false\b|null\b)|"[^"]+"\s*:|(?:const|let|var|import|export|function|class|def)\s+.*[=({;]|<[\w/][^>]*>)/iu,
];

/** 从有限窗口中的完整任务行提取未着色的原生会话名称。 */
export function deriveSessionTitle(raw: string): string | undefined {
  const window = raw.slice(0, INPUT_LIMIT);
  const cleaned = window
    .replace(ESCAPE_SEQUENCES, "")
    .replace(INPUT_LINE_BREAKS, "\n")
    .replace(/\t/g, " ")
    .replace(CONTROL_CHARS, "")
    .replace(BIDI_CONTROLS, "")
    .replace(/[\ud800-\udfff]/gu, "");
  if (/^\s*[!/]/u.test(cleaned) || SENSITIVE_INPUT.test(cleaned)) return undefined;

  const lines = cleaned.split("\n");
  if (raw.length > INPUT_LIMIT) lines.pop();

  let fence: string | undefined;
  for (const line of lines) {
    const text = line.trim();
    const marker = /^(?:`{3,}|~{3,})/u.exec(text)?.[0];
    if (fence) {
      if (marker?.startsWith(fence) && text === marker) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    const candidate = text.replace(GREETING_PREFIX, "").replace(POLITE_PREFIX, "")
      .replace(/^[,，。.!！?？:：;；]+|[,，。.!！?？:：;；]+$/g, "")
      .replace(/\s+/gu, " ").trim();
    if (!candidate || ACKNOWLEDGMENT.test(candidate) || NON_TASK_LINES.some((pattern) => pattern.test(candidate))) continue;
    if (/\p{L}/u.test(candidate)) return fitTitleColumns(candidate, AUTO_TITLE_COLUMNS);
  }
  return undefined;
}
