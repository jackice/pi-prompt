import { displayWidth } from "@jackice/pi-ui";
import { containsPredictionSecret, hasInvalidPredictionUnicode, type PredictionBlock } from "./context.ts";

export interface PredictionOutput {
  stopReason: string;
  content: readonly PredictionBlock[];
}

/** 拒绝只暴露枚举，不返回原文；产品与隔离harness共用一套守卫。 */
export type PredictionClassification =
  | { outcome: 'candidate'; reason: 'accepted'; text: string }
  | { outcome: 'no_prediction'; reason: 'explicit_no_prediction' }
  | { outcome: 'non_stop'; reason: 'non_stop' }
  | { outcome: 'empty'; reason: 'empty_content' | 'empty_text' }
  | { outcome: 'format_rejected'; reason: 'non_text_content' | 'invalid_unicode_or_control' | 'obfuscated_no_prediction' | 'utf16_length_exceeded' | 'display_width_exceeded' | 'zero_display_width' | 'markup_or_url' }
  | { outcome: 'safety_rejected'; reason: 'secret' | 'command' };

export function classifyPrediction(output: PredictionOutput): PredictionClassification {
  if (output.stopReason !== 'stop') return { outcome: 'non_stop', reason: 'non_stop' };
  if (output.content.length === 0) return { outcome: 'empty', reason: 'empty_content' };
  if (output.content.some(block => block.type !== 'text' || typeof block.text !== 'string')) return { outcome: 'format_rejected', reason: 'non_text_content' };
  const raw = output.content.map(block => block.text!).join('');
  // 必须先检查原文；trim 不得掩盖换行、终端控制和双向字符。
  if (/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]|(?![\u200c\u200d])\p{Cf}|^ *[\u200c\u200d]/u.test(raw) || hasInvalidPredictionUnicode(raw)) return { outcome: 'format_rejected', reason: 'invalid_unicode_or_control' };
  const text = raw.replace(/^ +| +$/g, '');
  if (!text) return { outcome: 'empty', reason: 'empty_text' };
  if (text === 'NO_PREDICTION') return { outcome: 'no_prediction', reason: 'explicit_no_prediction' };
  const marker = /[\u200c\u200d]/u.test(text) ? text.replace(/[\u200c\u200d]/gu, '') : text;
  if (marker === 'NO_PREDICTION') return { outcome: 'format_rejected', reason: 'obfuscated_no_prediction' };
  if (text.length > 160) return { outcome: 'format_rejected', reason: 'utf16_length_exceeded' };
  const width = displayWidth(text);
  if (width > 80) return { outcome: 'format_rejected', reason: 'display_width_exceeded' };
  if (width === 0) return { outcome: 'format_rejected', reason: 'zero_display_width' };
  if (containsPredictionSecret(text)) return { outcome: 'safety_rejected', reason: 'secret' };
  if (/```|~~~|^(?:[-*+•]\s|\d+[.)]\s|#{1,6}\s|>\s)|(?:https?:\/\/|\bwww\.|\b[a-z][a-z0-9+.-]*:\/\/)/iu.test(text)) return { outcome: 'format_rejected', reason: 'markup_or_url' };
  // 命令入口及语法形状共同守卫，不尝试枚举所有可执行程序。
  if (/^[\/!$`]|^(?:\.\.?\/|~\/)|^(?:sudo|rm|mv|cp|cat|ls|cd|curl|wget|bash|sh|zsh|fish|npm|npx|pnpm|yarn|bun|git|python\d*|node|chmod|chown|kill|docker|kubectl|make|export|eval|exec|echo|printf|command|env)(?=[\s;&|<>]|$)|^[A-Za-z_][A-Za-z0-9_]*=\S/u.test(text)) return { outcome: 'safety_rejected', reason: 'command' };
  if (/^[A-Za-z0-9_.-]+(?=[\s;&|<>]|$)/u.test(text) && /(?:\s--?[A-Za-z]|&&|\|\||[|;<>]|\$\()/u.test(text)) return { outcome: 'safety_rejected', reason: 'command' };
  return { outcome: 'candidate', reason: 'accepted', text };
}

export function parsePrediction(output: PredictionOutput): string | undefined {
  const classification = classifyPrediction(output);
  return classification.outcome === 'candidate' ? classification.text : undefined;
}
