export type AttachmentGateMode = "text" | "inline" | "followUp";

export interface AttachmentGateInput {
  items: readonly { status: string; kind?: string }[];
  attempt: boolean;
  modelSupportsImages: boolean;
  idle: boolean;
  mode: AttachmentGateMode;
  hasText: boolean;
  hasMarkers: boolean;
}

export type AttachmentGateDecision =
  | { allow: true; mode: "native" | "text" | "inline" }
  | {
      allow: false;
      reason: "reserved" | "failed" | "not_ready" | "no_vision" | "busy" | "follow_up" | "inline_text" | "inline_text_file" | "empty";
      message: string;
    };

/** 所有交互提交入口共用同一同步决策；不修改 Store、编辑器或宿主状态。 */
export function decideAttachmentGate(input: AttachmentGateInput): AttachmentGateDecision {
  if (input.items.length === 0) return { allow: true, mode: "native" };
  if (input.attempt) {
    return {
      allow: false,
      reason: "reserved",
      message: "该批附件仍待确认，禁止再次提交；请核对历史或使用 /prompt-attach discard-unconfirmed。草稿与附件已保留。",
    };
  }
  if (input.items.some((item) => item.status === "failed")) {
    return {
      allow: false,
      reason: "failed",
      message: "存在准备失败的附件：本次不提交任何部分；请删除失败项或 retry 后重试。",
    };
  }
  if (input.items.some((item) => item.status !== "ready")) {
    return {
      allow: false,
      reason: "not_ready",
      message: "附件仍在准备中：本次不提交任何部分；请等待全部 ready 后再次按 Enter。",
    };
  }
  if (!input.modelSupportsImages && input.items.some((item) => item.kind !== "text-file")) {
    return {
      allow: false,
      reason: "no_vision",
      message: "当前模型不支持图片输入：已拒绝提交并保留附件；请移除附件后发送文字，或切换支持图片的模型。",
    };
  }
  if (!input.idle) {
    return {
      allow: false,
      reason: "busy",
      message: "会话正在执行中：带附件的提交需空闲后手动发送；草稿与附件已保留。",
    };
  }
  if (input.mode === "followUp") {
    return {
      allow: false,
      reason: "follow_up",
      message: "带附件时暂不支持 Alt+Enter / steer / followUp；草稿与附件已保留，请空闲后手动提交。",
    };
  }
  if (input.mode === "inline") {
    if (input.hasText) {
      return {
        allow: false,
        reason: "inline_text",
        message: "纯图发送需要空编辑器；正文或附件已保留，请清空正文后重试。",
      };
    }
    if (input.items.some((item) => item.kind === "text-file")) {
      return {
        allow: false,
        reason: "inline_text_file",
        message: "存在 Local file 附件：不能使用纯图发送；请按 Enter 通过正文引用提交，草稿与附件已保留。",
      };
    }
    return { allow: true, mode: "inline" };
  }
  if (!input.hasText) {
    if (input.hasMarkers) return { allow: true, mode: "inline" };
    return {
      allow: false,
      reason: "empty",
      message: "没有可提交的正文或附件标记；请使用 /prompt-attach send 发送纯图，或输入正文后提交。",
    };
  }
  return { allow: true, mode: "text" };
}
