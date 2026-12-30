import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { AttachmentStore } from "../../src/attachments/store.ts";
import { AttachmentSubmission } from "../../src/attachments/submission.ts";

const image = { type: "image" as const, mimeType: "image/png", data: "aGVsbG8=" };
const SHA = createHash("sha256").update(Buffer.from(image.data, "base64")).digest("hex");

async function fixture(options: { throwAppend?: boolean; skipAppend?: boolean } = {}) {
  const branch: Array<{
    type: string;
    id: string;
    parentId: string | null;
    message?: unknown;
    customType?: string;
    data?: unknown;
  }> = [];
  const notify = vi.fn();
  const ctx = {
    hasUI: true,
    isIdle: () => true,
    model: { input: ["text", "image"] },
    ui: { notify, confirm: vi.fn(async () => true), getEditorText: vi.fn(() => "") },
    sessionManager: {
      getSessionId: () => "session-1",
      getLeafId: () => branch.at(-1)?.id ?? null,
      getEntries: () => [...branch],
      getBranch: () => [...branch],
      getSessionFile: () => null,
    },
  } as unknown as ExtensionContext;
  const appendEntry = vi.fn((customType: string, data: unknown) => {
    if (options.throwAppend) throw new Error("disk full /private/path");
    if (options.skipAppend) return;
    branch.push({
      type: "custom",
      id: `c${branch.length + 1}`,
      parentId: branch.at(-1)?.id ?? null,
      customType,
      data,
    });
  });
  const pi = { sendUserMessage: vi.fn(), appendEntry } as unknown as ExtensionAPI;
  const store = new AttachmentStore({
    maxCount: 8,
    prepare: async () => ({ mimeType: "image/png", imageData: image.data, width: 2, height: 3 }),
  });
  store.add("image.png");
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
  const submission = new AttachmentSubmission(store, pi, () => {});
  const result = await submission.input({ type: "input", source: "interactive", text: "h3", images: [] } as never, ctx);
  if (result?.action !== "transform") throw new Error("expected transform");
  const content = [{ type: "text", text: "h3" }, ...(result.images ?? [])];
  const message = { role: "user" as const, content };
  submission.observeMessage(message, ctx);
  branch.push({ type: "message", id: "u1", parentId: null, message });
  return { branch, ctx, pi, store, submission, appendEntry, notify, content };
}

describe("H3 生产证据写入接线", () => {
  it("assistant message_start 唯一匹配时写入 custom entry，且不重复写入", async () => {
    const f = await fixture();
    f.submission.onAssistantMessageStart(f.ctx);
    expect(f.appendEntry).toHaveBeenCalledTimes(1);
    expect(f.appendEntry).toHaveBeenCalledWith("pi-prompt.attachments", {
      version: 1,
      userEntryId: "u1",
      attachments: [
        {
          imageIndex: 0,
          kind: "image",
          title: "image.png",
          mimeType: "image/png",
          imageSha256: SHA,
          width: 2,
          height: 3,
        },
      ],
    });
    expect(f.branch.at(-1)).toMatchObject({ type: "custom", parentId: "u1", customType: "pi-prompt.attachments" });
    f.submission.onAssistantMessageStart(f.ctx);
    expect(f.appendEntry).toHaveBeenCalledTimes(1);
    expect(f.pi.sendUserMessage).not.toHaveBeenCalled();
  });

  it("映射不成立或无候选时跳过 metadata，交由 Sources 匿名 fallback", async () => {
    const f = await fixture();
    // 最终载荷变换后无法可靠映射
    f.branch.at(-1)!.message = { role: "user", content: [{ type: "text", text: "h3" }, { ...image, data: "bmF0aXZl" }] };
    f.submission.onAssistantMessageStart(f.ctx);
    expect(f.appendEntry).not.toHaveBeenCalled();
    expect(f.notify).not.toHaveBeenCalled();
  });

  it("appendEntry 抛错只提示诊断、不抛出、不重发，postcheck 失败同样隔离", async () => {
    const thrown = await fixture({ throwAppend: true });
    expect(() => thrown.submission.onAssistantMessageStart(thrown.ctx)).not.toThrow();
    expect(thrown.appendEntry).toHaveBeenCalledTimes(1);
    expect(thrown.notify).toHaveBeenLastCalledWith(expect.stringContaining("写入失败"), "warning");
    expect(thrown.notify).toHaveBeenLastCalledWith(expect.stringContaining("不会重发"), "warning");
    expect(thrown.pi.sendUserMessage).not.toHaveBeenCalled();

    const skipped = await fixture({ skipAppend: true });
    expect(() => skipped.submission.onAssistantMessageStart(skipped.ctx)).not.toThrow();
    expect(skipped.notify).toHaveBeenLastCalledWith(expect.stringContaining("postcheck_failed"), "warning");
    expect(skipped.pi.sendUserMessage).not.toHaveBeenCalled();
  });
});
