import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { buildMediaAttachmentEntry } from "../../src/attachments/source-record.ts";
import type { AttachmentSnapshot, DraftAttachment } from "../../src/attachments/store.ts";

const PNG_A = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII=";
const PNG_B = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGNgYPgPhCAEJAAa8wP9N/j2EgAAAABJRU5ErkJggg==";
const SHA_A = createHash("sha256").update(Buffer.from(PNG_A, "base64")).digest("hex");

function draft(id: string, overrides: Partial<DraftAttachment> = {}): DraftAttachment {
  return {
    id,
    ordinal: 1,
    kind: "image",
    status: "reserved",
    name: "clip.png",
    generation: 1,
    width: 2,
    height: 2,
    mimeType: "image/png",
    ...overrides,
  };
}

function snapshot(ids: string[], images: Array<{ mimeType?: string; data: string }>): AttachmentSnapshot {
  return {
    attachmentIds: ids,
    images: images.map((image) => ({ type: "image" as const, mimeType: image.mimeType ?? "image/png", data: image.data })),
  };
}

function content(images: Array<{ mimeType?: string; data: string }>, text = "hello") {
  return [
    { type: "text", text },
    ...images.map((image) => ({ type: "image", mimeType: image.mimeType ?? "image/png", data: image.data })),
  ];
}

function build(overrides: Partial<Parameters<typeof buildMediaAttachmentEntry>[0]> = {}) {
  return buildMediaAttachmentEntry({
    userEntryId: "u1",
    snapshot: snapshot(["a1"], [{ data: PNG_A }]),
    drafts: [draft("a1")],
    finalContent: content([{ data: PNG_A }]),
    ...overrides,
  });
}

describe("H3 附件证据纯构造", () => {
  it("原生图片在前时只映射扩展快照后缀，imageIndex 按最终 image block 顺序", () => {
    const entry = build({
      snapshot: snapshot(["a1", "a2"], [{ data: PNG_A }, { data: PNG_B }]),
      drafts: [
        draft("a1", { name: "one.png" }),
        draft("a2", { name: "two.png", ordinal: 2 }),
      ],
      finalContent: content([{ data: PNG_B }, { data: PNG_A }, { data: PNG_B }]),
    });
    expect(entry).toEqual({
      version: 1,
      userEntryId: "u1",
      attachments: [
        { imageIndex: 1, kind: "image", title: "one.png", mimeType: "image/png", imageSha256: SHA_A, width: 2, height: 2 },
        {
          imageIndex: 2,
          kind: "image",
          title: "two.png",
          mimeType: "image/png",
          imageSha256: createHash("sha256").update(Buffer.from(PNG_B, "base64")).digest("hex"),
          width: 2,
          height: 2,
        },
      ],
    });
  });

  it("视频拼图映射为 video 并带时长/帧数", () => {
    const entry = build({
      drafts: [draft("a1", { kind: "video-contact-sheet", name: "clip.mp4", video: { durationSeconds: 4.5, frameCount: 6 } })],
    });
    expect(entry?.attachments[0]).toEqual({
      imageIndex: 0,
      kind: "video",
      title: "clip.mp4",
      mimeType: "image/png",
      imageSha256: SHA_A,
      width: 2,
      height: 2,
      video: { durationSeconds: 4.5, frameCount: 6 },
    });
  });

  it("最终图片变换、缺失、顺序变化或多余模糊对应时拒绝生成记录", () => {
    expect(build({ finalContent: content([{ data: PNG_B }]) })).toBeUndefined();
    expect(build({ finalContent: [{ type: "text", text: "no image" }] })).toBeUndefined();
    expect(
      build({
        snapshot: snapshot(["a1", "a2"], [{ data: PNG_A }, { data: PNG_B }]),
        drafts: [draft("a1"), draft("a2", { ordinal: 2 })],
        finalContent: content([{ data: PNG_B }, { data: PNG_A }]),
      }),
    ).toBeUndefined();
    expect(
      build({
        snapshot: snapshot(["a1", "a2"], [{ data: PNG_A }, { data: PNG_A }]),
        drafts: [draft("a1"), draft("a2", { ordinal: 2 })],
        finalContent: content([{ data: PNG_A }]),
      }),
    ).toBeUndefined();
  });

  it("草稿缺失/未就绪、非法 userEntryId、超长或控制标题、缺少视频字段均拒绝", () => {
    expect(build({ userEntryId: "bad id" })).toBeUndefined();
    expect(build({ drafts: [] })).toBeUndefined();
    expect(build({ drafts: [draft("a1", { status: "preparing" })] })).toBeUndefined();
    expect(build({ drafts: [draft("a1", { name: "\u001b[31mclip" })] })).toBeUndefined();
    expect(build({ drafts: [draft("a1", { name: "x".repeat(300) })] })).toBeUndefined();
    expect(build({ drafts: [draft("a1", { kind: "video-contact-sheet" })] })).toBeUndefined();
    expect(build({ drafts: [draft("a1", { width: 9000 })] })).toBeUndefined();
  });

  it("空快照或超过 8 项不生成记录", () => {
    expect(build({ snapshot: snapshot([], []), drafts: [], finalContent: content([]) })).toBeUndefined();
    const ids = Array.from({ length: 9 }, (_, index) => `a${index}`);
    const images = ids.map(() => ({ data: PNG_A }));
    expect(
      build({
        snapshot: snapshot(ids, images),
        drafts: ids.map((id, index) => draft(id, { ordinal: index + 1 })),
        finalContent: content(images),
      }),
    ).toBeUndefined();
  });
});
