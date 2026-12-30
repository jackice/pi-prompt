import { describe, expect, it } from "vitest";

import { decideAttachmentGate } from "../../src/attachments/gate.ts";
import { AttachmentStore } from "../../src/attachments/store.ts";

const image = { mimeType: "image/png", imageData: "aGVsbG8=", width: 2, height: 3 };

function store(maxCount = 8) {
  return new AttachmentStore({ maxCount, prepare: async () => image });
}

const file = (text = "a\nb") => ({
  title: "Pasted 2 lines",
  lines: 2,
  bytes: Buffer.byteLength(text, "utf8"),
  previewLines: ["a", "b"],
});

describe("AttachmentStore text-file entries", () => {
  it("文本文件与媒体共享 ordinal，但不进入图片快照或预览源", async () => {
    const s = store();
    const mediaId = s.add("image.png");
    for (let i = 0; i < 8; i++) await Promise.resolve();
    const begun = s.beginTextFile(file());
    expect(begun.ordinal).toBe(2);
    expect(s.list().find(item => item.id === begun.id)).toMatchObject({ kind: "text-file", status: "preparing", ordinal: 2 });
    expect(s.completeTextFile(begun.id, {
      path: "/tmp/pastes/11111111-1111-4111-8111-111111111111.md",
      sha256: "a".repeat(64),
      reference: "[Local attachment: paste-11111111-1111-4111-8111-111111111111.md; read path: \"/tmp/pastes/11111111-1111-4111-8111-111111111111.md\"]",
      title: "Pasted 2 lines",
      lines: 2,
      bytes: 3,
      previewLines: ["a", "b"],
    })).toBe(true);
    const snapshot = s.snapshotReady()!;
    expect(snapshot.attachmentIds).toEqual([mediaId, begun.id]);
    expect(snapshot.mediaIds).toEqual([mediaId]);
    expect(snapshot.fileIds).toEqual([begun.id]);
    expect(snapshot.images).toHaveLength(1);
    expect(snapshot.files).toEqual([expect.objectContaining({ id: begun.id, title: "Pasted 2 lines", lines: 2, bytes: 3 })]);
    expect(s.previewSources().map(source => source.id)).toEqual([mediaId]);
    expect(s.list().every(item => item.status === "reserved")).toBe(true);
    expect(s.settle(snapshot, "confirmed")).toBe(true);
    expect(s.list()).toEqual([]);
  });

  it("仅文本文件可生成快照，媒体数量上限不阻止 32 个文本文件", async () => {
    const s = store(1);
    s.add("one.png");
    for (let i = 0; i < 8; i++) await Promise.resolve();
    for (let i = 0; i < 32; i++) {
      const begun = s.beginTextFile(file());
      expect(s.completeTextFile(begun.id, {
        path: `/tmp/${begun.id}.md`, sha256: "b".repeat(64), reference: "ref", title: "Pasted 2 lines", lines: 2, bytes: 3, previewLines: [],
      }).valueOf()).toBe(true);
    }
    expect(() => s.beginTextFile(file())).toThrow();
    expect(() => s.add("two.png")).toThrow();
    const only = store();
    const begun = only.beginTextFile(file());
    only.completeTextFile(begun.id, {
      path: `/tmp/${begun.id}.md`, sha256: "b".repeat(64), reference: "ref", title: "Pasted 2 lines", lines: 2, bytes: 3, previewLines: [],
    });
    const snapshot = only.snapshotReady()!;
    expect(snapshot.images).toEqual([]);
    expect(snapshot.files).toHaveLength(1);
    expect(snapshot.fileIds).toEqual([begun.id]);
  });

  it("写入期间 marker 被移除后不能通过 Undo 恢复为无任务的 Preparing", () => {
    const s = store();
    const begun = s.beginTextFile(file());
    expect(s.remove(begun.id)).toBe(true);
    expect(s.completeTextFile(begun.id, {
      path: "/tmp/attachments/pastes/" + "a".repeat(64) + `/${begun.id}.md`,
      sha256: "a".repeat(64), reference: "ref", title: "Pasted 2 lines", lines: 2, bytes: 3, previewLines: [],
    })).toBe(false);
    expect(s.discard(begun.id)).toBe(true);
    expect(s.restore(begun.id)).toBe(false);
    expect(s.list()).toEqual([]);
  });

  it("写入失败后 discard 永久移除，不进入 Undo 归档", () => {
    const s = store();
    const begun = s.beginTextFile(file());
    expect(s.failTextFile(begun.id, "写入失败")).toBe(true);
    expect(s.discard(begun.id)).toBe(true);
    expect(s.list()).toEqual([]);
    expect(s.restore(begun.id)).toBe(false);
  });

  it("decideAttachmentGate 只对媒体检查视觉能力", () => {
    const readyFile = { status: "ready", kind: "text-file" as const };
    const readyImage = { status: "ready", kind: "image" as const };
    const base = { attempt: false, modelSupportsImages: false, idle: true, mode: "text" as const, hasText: true, hasMarkers: true };
    expect(decideAttachmentGate({ ...base, items: [readyFile] })).toEqual({ allow: true, mode: "text" });
    expect(decideAttachmentGate({ ...base, items: [readyFile, readyImage] })).toMatchObject({ allow: false, reason: "no_vision" });
  });
});
