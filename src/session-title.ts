import { displayWidth } from "@jackice/pi-ui";

/**
 * 会话标题清洗与裁剪。
 *
 * 与 pi-ui 的 `sanitizeLine()` 的区别：这里保留 ZWJ（U+200D）、变体选择符和组合字符，
 * 只删除终端转义序列、C0/C1 控制字符与双向控制字符。
 */

const ELLIPSIS = "…";
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const LINE_BREAKS = /\r\n|[\t\r\n\v\f\u0085\u2028\u2029]/g;

const ESCAPE_SEQUENCES = new RegExp(
  [
    // DCS/SOS/PM/APC/OSC 的 7 位与 C1 形式，未闭合时丢弃到结尾
    "(?:\\u001b[\\]PX^_]|[\\u0090\\u0098\\u009d\\u009e\\u009f])[\\s\\S]*?(?:\\u0007|\\u001b\\\\|\\u009c|$)",
    // 完整 CSI，含 C1 单字节形式
    "(?:\\u001b\\[|\\u009b)[0-?]*[ -/]*[@-~]",
    // 未闭合 CSI 丢弃到结尾
    "(?:\\u001b\\[|\\u009b)[0-?]*[ -/]*$",
    // 短 ESC 序列，如 ESC 7、ESC ( B、ESC # 8
    "\\u001b[ -/]*[0-~]",
  ].join("|"),
  "g",
);

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** 清洗会话名称；清洗后无可见宽度时返回空字符串。 */
export function cleanSessionTitle(raw: string | undefined): string {
  if (!raw) return "";
  const text = raw
    .replace(LINE_BREAKS, " ")
    .replace(ESCAPE_SEQUENCES, "")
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
