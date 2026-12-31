import { describe, expect, it } from "vitest";

import { serializePasteReference } from "../../src/attachments/paste-file.ts";
import {
  buildPasteAttachmentEntry,
  isPasteAttachmentEntry,
} from "../../src/attachments/paste-record.ts";
import type { AttachmentSnapshot, DraftAttachment } from "../../src/attachments/store.ts";

const ID = "11111111-1111-4111-8111-111111111111";
const PATH = `/Users/me/.pi/agent/attachments/pastes/${"a".repeat(64)}/${ID}.md`;
const HASH = "b".repeat(64);
const REF = serializePasteReference(ID, PATH);

function draft(overrides: Partial<DraftAttachment> = {}): DraftAttachment {
  return {
    id: ID, ordinal: 1, kind: "text-file", status: "reserved", name: "paste-1.md", generation: 1,
    title: "Pasted 2 lines", lines: 2, bytes: 3, path: PATH, sha256: HASH, reference: REF,
    previewLines: ["a", "b"], ...overrides,
  };
}

function entry(overrides: Record<string, unknown> = {}, file: Record<string, unknown> = {}): unknown {
  return {
    version: 1,
    userEntryId: "user-1",
    files: [{ id: ID, path: PATH, title: "Pasted 2 lines", sha256: HASH, bytes: 3, lines: 2, reference: REF, ...file }],
    ...overrides,
  };
}

describe("pi-prompt.pastes v1 validation", () => {
  it("接受规范 entry 并拒绝未知字段、坏版本、坏哈希、坏引用与重复项", () => {
    expect(isPasteAttachmentEntry(entry())).toBe(true);
    expect(isPasteAttachmentEntry(entry({ version: 2 }))).toBe(false);
    expect(isPasteAttachmentEntry(entry({ userEntryId: "../bad" }))).toBe(false);
    expect(isPasteAttachmentEntry(entry({}, { sha256: "A".repeat(64) }))).toBe(false);
    expect(isPasteAttachmentEntry(entry({}, { reference: REF + "x" }))).toBe(false);
    expect(isPasteAttachmentEntry(entry({}, { path: "/tmp/other.md" }))).toBe(false);
    expect(isPasteAttachmentEntry(entry({}, { bytes: 0 }))).toBe(false);
    expect(isPasteAttachmentEntry(entry({}, { lines: 0 }))).toBe(false);
    expect(isPasteAttachmentEntry(entry({}, { extra: true }))).toBe(false);
    expect(isPasteAttachmentEntry(entry({}, { title: "bad\nline" }))).toBe(false);
    const second = { id: "22222222-2222-4222-8222-222222222222", path: PATH.replace(ID, "22222222-2222-4222-8222-222222222222") };
    expect(isPasteAttachmentEntry(entry({}, second))).toBe(false);
    expect(isPasteAttachmentEntry(entry({ files: [{ id: ID, path: PATH, title: "x", sha256: HASH, bytes: 1, lines: 1, reference: REF }] }, {}))).toBe(true);
  });

  it("R07: 接受 2048 字节内中文长路径引用并拒绝超过路径预算", () => {
    const longRoot = `/tmp/${"中文目录/".repeat(60)}agent/attachments/pastes`;
    const longPath = `${longRoot}/${"a".repeat(64)}/${ID}.md`;
    expect(Buffer.byteLength(longPath, "utf8")).toBeLessThanOrEqual(2048);
    const longRef = serializePasteReference(ID, longPath);
    const longEntry = entry({}, { path: longPath, reference: longRef });
    expect(isPasteAttachmentEntry(longEntry)).toBe(true);
    expect(buildPasteAttachmentEntry({
      userEntryId: "user-1",
      snapshot: { attachmentIds: [ID], mediaIds: [], fileIds: [ID], images: [], files: [] },
      drafts: [draft({ path: longPath, reference: longRef })],
      finalContent: `分析 ${longRef}`,
    })).toBeDefined();
    const overPath = `/tmp/${"中".repeat(700)}/${ID}.md`;
    expect(Buffer.byteLength(overPath, "utf8")).toBeGreaterThan(2048);
    expect(() => serializePasteReference(ID, overPath)).toThrow();
  });

  it("拒绝 >32 文件、>64KiB 记录与错误 userEntryId", () => {
    const files = Array.from({ length: 33 }, (_, index) => {
      const id = `${String(index + 1).padStart(8, "0")}-1111-4111-8111-111111111111`;
      const path = PATH.replace(ID, id);
      return { id, path, title: "Pasted 1 lines", sha256: HASH, bytes: 1, lines: 1, reference: serializePasteReference(id, path) };
    });
    expect(isPasteAttachmentEntry(entry({ files }))).toBe(false);
    expect(isPasteAttachmentEntry({ ...(entry() as object), padding: "x".repeat(70 * 1024) })).toBe(false);
    expect(isPasteAttachmentEntry(entry({ userEntryId: "" }))).toBe(false);
  });
});

describe("buildPasteAttachmentEntry", () => {
  const snapshot: AttachmentSnapshot = {
    attachmentIds: [ID], mediaIds: [], fileIds: [ID], images: [], files: [],
  };

  it("从最终持久化文本的精确引用单元构建元数据，支持字符串和 text blocks", () => {
    const built = buildPasteAttachmentEntry({
      userEntryId: "user-1", snapshot, drafts: [draft()],
      finalContent: [{ type: "text", text: `请分析\n${REF}\n谢谢` }],
    });
    expect(built).toEqual({
      version: 1, userEntryId: "user-1",
      files: [{ id: ID, path: PATH, title: "Pasted 2 lines", sha256: HASH, bytes: 3, lines: 2, reference: REF }],
    });
    expect(isPasteAttachmentEntry(built)).toBe(true);
    expect(buildPasteAttachmentEntry({ userEntryId: "user-2", snapshot, drafts: [draft()], finalContent: `plain ${REF}` }))
      .toMatchObject({ userEntryId: "user-2" });
  });

  it("拒绝跨 text block 拼接引用，必须单个 block 包含完整引用", () => {
    const split = Math.floor(REF.length / 2);
    expect(buildPasteAttachmentEntry({
      userEntryId: "u", snapshot, drafts: [draft()],
      finalContent: [
        { type: "text", text: REF.slice(0, split) },
        { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
        { type: "text", text: REF.slice(split) },
      ],
    })).toBeUndefined();
    expect(buildPasteAttachmentEntry({
      userEntryId: "u", snapshot, drafts: [draft()],
      finalContent: [
        { type: "text", text: REF.slice(0, split) },
        { type: "text", text: REF.slice(split) },
      ],
    })).toBeUndefined();
  });

  it("引用缺失、草稿元数据不一致或无文本文件时不生成记录", () => {
    expect(buildPasteAttachmentEntry({ userEntryId: "u", snapshot, drafts: [draft()], finalContent: "no reference" })).toBeUndefined();
    expect(buildPasteAttachmentEntry({ userEntryId: "u", snapshot, drafts: [draft({ path: PATH + ".x" })], finalContent: REF })).toBeUndefined();
    expect(buildPasteAttachmentEntry({ userEntryId: "u", snapshot, drafts: [draft({ reference: "fake" })], finalContent: REF })).toBeUndefined();
    expect(buildPasteAttachmentEntry({ userEntryId: "u", snapshot: { ...snapshot, fileIds: [], attachmentIds: [] }, drafts: [], finalContent: REF })).toBeUndefined();
    expect(buildPasteAttachmentEntry({ userEntryId: "u", snapshot, drafts: [draft({ status: "preparing" })], finalContent: REF })).toBeUndefined();
  });
});
