import { describe, expect, it } from "vitest";

import { writeAttachmentEvidence } from "../../src/attachments/source-writer.ts";
import type { MediaAttachmentEntryV1 } from "../../src/attachments/source-record.ts";

const SHA = "a".repeat(64);

function entry(userEntryId = "u1"): MediaAttachmentEntryV1 {
  return {
    version: 1,
    userEntryId,
    attachments: [
      {
        imageIndex: 0,
        kind: "image",
        title: "clip.png",
        mimeType: "image/png",
        imageSha256: SHA,
        width: 2,
        height: 2,
      },
    ],
  };
}

interface BranchEntry {
  type: string;
  id: string;
  parentId: string | null;
  customType?: unknown;
  data?: unknown;
  message?: unknown;
}

function fakeHost(options: { failAppend?: boolean; skipAppend?: boolean; wrongParent?: boolean } = {}) {
  const branch: BranchEntry[] = [
    {
      type: "message",
      id: "u1",
      parentId: null,
      message: { role: "user", content: [{ type: "text", text: "hi" }] },
    },
  ];
  let calls = 0;
  const host = {
    session: {
      getSessionId: () => "session-1",
      getBranch: () => branch,
    },
    pi: {
      appendEntry: (customType: string, data: unknown) => {
        calls += 1;
        if (options.failAppend) throw new Error("disk full /private/path");
        if (options.skipAppend) return;
        branch.push({
          type: "custom",
          id: "meta-1",
          parentId: options.wrongParent ? null : "u1",
          customType,
          data,
        });
      },
    },
    branch,
    calls: () => calls,
  };
  return host;
}

describe("H3 附件证据写入器", () => {
  it("session 与 user 祖先核对后写入，并从公开 branch 复核 custom entry 与祖先关系", () => {
    const host = fakeHost();
    const result = writeAttachmentEvidence(host.pi, host.session, entry(), "session-1");
    expect(result).toEqual({ ok: true });
    expect(host.calls()).toBe(1);
    expect(host.branch.at(-1)).toMatchObject({
      type: "custom",
      customType: "pi-prompt.attachments",
      parentId: "u1",
      data: entry(),
    });
  });

  it("session 不符或 userEntryId 不在当前祖先链时不调用 appendEntry", () => {
    const wrongSession = fakeHost();
    expect(writeAttachmentEvidence(wrongSession.pi, wrongSession.session, entry(), "session-2")).toEqual({
      ok: false,
      reason: "session_changed",
    });
    expect(wrongSession.calls()).toBe(0);

    const missingUser = fakeHost();
    expect(writeAttachmentEvidence(missingUser.pi, missingUser.session, entry("u-missing"), "session-1")).toEqual({
      ok: false,
      reason: "user_not_on_branch",
    });
    expect(missingUser.calls()).toBe(0);

  });

  it("写入抛错只返回 append_failed，不抛出也不自动重试", () => {
    const host = fakeHost({ failAppend: true });
    expect(writeAttachmentEvidence(host.pi, host.session, entry(), "session-1")).toEqual({
      ok: false,
      reason: "append_failed",
    });
    expect(host.calls()).toBe(1);
  });

  it("追加后 branch 未出现目标 custom entry 或祖先关系不成立时返回 postcheck_failed", () => {
    const skipped = fakeHost({ skipAppend: true });
    expect(writeAttachmentEvidence(skipped.pi, skipped.session, entry(), "session-1")).toEqual({
      ok: false,
      reason: "postcheck_failed",
    });
    expect(skipped.calls()).toBe(1);

    const wrongParent = fakeHost({ wrongParent: true });
    expect(writeAttachmentEvidence(wrongParent.pi, wrongParent.session, entry(), "session-1")).toEqual({
      ok: false,
      reason: "postcheck_failed",
    });
    expect(wrongParent.calls()).toBe(1);
  });

  it("畸形 entry 在写入前拒绝", () => {
    const host = fakeHost();
    expect(writeAttachmentEvidence(host.pi, host.session, { ...entry(), version: 2 as 1 }, "session-1")).toEqual({
      ok: false,
      reason: "invalid_entry",
    });
    expect(host.calls()).toBe(0);
  });
});
