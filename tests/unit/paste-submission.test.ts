import { mkdtemp, rm, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, InputEventResult } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { savePasteFile } from "../../src/attachments/paste-file.ts";
import { AttachmentStore } from "../../src/attachments/store.ts";
import {
  AttachmentSubmission,
  type SubmissionDraftPort,
  type SubmissionDraftSnapshot,
} from "../../src/attachments/submission.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

const image = { type: "image" as const, mimeType: "image/png", data: "aGVsbG8=" };

async function fixture(options: {
  verifyFile?: (file: { readonly path: string; readonly sha256: string; readonly bytes: number }) => Promise<boolean>;
} = {}) {
  const agentDir = await mkdtemp(join(tmpdir(), "paste-submission-"));
  const sessionFile = join(agentDir, "session.jsonl");
  await writeFile(sessionFile, "");
  cleanups.push(() => rm(agentDir, { recursive: true, force: true }));
  const branch: Array<{ type: string; id: string; parentId: string | null; message?: unknown; customType?: string; data?: unknown }> = [];
  const ctx = {
    hasUI: true, isIdle: () => true, model: { input: ["text", "image"] },
    ui: { notify: vi.fn(), confirm: vi.fn(async () => true), getEditorText: vi.fn(() => ""), setEditorText: vi.fn() },
    sessionManager: {
      getSessionId: () => "session-1", getLeafId: () => branch.at(-1)?.id ?? null,
      getEntries: () => [...branch], getBranch: () => [...branch], getSessionFile: () => sessionFile,
    },
  } as unknown as ExtensionContext;
  const appendEntry = vi.fn((customType: string, data: unknown) => {
    branch.push({ type: "custom", id: `c${branch.length + 1}`, parentId: branch.at(-1)?.id ?? null, customType, data });
  });
  const pi = { sendUserMessage: vi.fn(), appendEntry } as unknown as ExtensionAPI;
  const store = new AttachmentStore({
    maxCount: 8,
    prepare: async () => ({ mimeType: "image/png", imageData: image.data, width: 2, height: 3 }),
  });
  let draftSnapshot: SubmissionDraftSnapshot | undefined;
  const restoreDraft = vi.fn(() => true);
  const draft: SubmissionDraftPort = {
    take: expandedText => {
      const snapshot = draftSnapshot;
      draftSnapshot = undefined;
      return snapshot?.expandedText === expandedText ? snapshot : undefined;
    },
    restore: restoreDraft,
  };
  const submission = new AttachmentSubmission(store, pi, vi.fn(), {
    agentDir, draft, ...(options.verifyFile ? { verifyFile: options.verifyFile } : {}),
  });
  cleanups.push(async () => { submission.dispose(); store.dispose(); });
  async function addFile(text = "line 1\nline 2", sessionId = "session-1") {
    const begun = store.beginTextFile({ title: "Pasted 2 lines", lines: 2, bytes: Buffer.byteLength(text), previewLines: ["line 1", "line 2"] });
    const saved = await savePasteFile({ agentDir, sessionId, text, id: begun.id });
    store.completeTextFile(begun.id, {
      path: saved.path, sha256: saved.sha256, reference: saved.reference,
      title: saved.title, lines: saved.lines, bytes: saved.bytes, previewLines: saved.previewLines,
    });
    return { id: begun.id, saved };
  }
  async function persist(content: unknown) {
    const message = { role: "user" as const, content };
    submission.observeMessage(message, ctx);
    const entry = { type: "message" as const, id: String(branch.length + 1), parentId: branch.at(-1)?.id ?? null, message };
    branch.push(entry);
    await appendFile(sessionFile, JSON.stringify(entry) + "\n");
    return entry;
  }
  return {
    agentDir, ctx, pi, store, submission, branch, addFile, persist, appendEntry,
    setDraft: (snapshot: SubmissionDraftSnapshot) => { draftSnapshot = snapshot; }, restoreDraft,
  };
}

function transformed(result: InputEventResult | void | undefined) {
  if (result?.action !== "transform") throw new Error("expected transform");
  return { text: result.text, images: result.images ?? [] };
}

describe("text-file attachment submission", () => {
  it("纯文本文件正常 transform，持久化后写入 pi-prompt.pastes 元数据并释放", async () => {
    const f = await fixture();
    const { saved } = await f.addFile();
    const result = transformed(await f.submission.input({ type: "input", source: "interactive", text: `分析\n${saved.reference}` }, f.ctx));
    expect(result).toEqual({ text: `分析\n${saved.reference}`, images: [] });
    expect(f.store.list()[0]?.status).toBe("reserved");
    const entry = await f.persist([{ type: "text", text: result.text }]);
    f.submission.onAssistantMessageStart(f.ctx);
    expect(f.appendEntry).toHaveBeenCalledWith("pi-prompt.pastes", {
      version: 1, userEntryId: entry.id,
      files: [{
        id: saved.id, path: saved.path, title: saved.title, sha256: saved.sha256,
        bytes: saved.bytes, lines: saved.lines, reference: saved.reference,
      }],
    });
    await f.submission.reconcile(f.ctx);
    expect(f.store.list()).toEqual([]);
    expect(f.submission.status()).toContain("空闲");
  });

  it("媒体与文本文件混合时只附加媒体 Image[]，并分别写两份元数据", async () => {
    const f = await fixture();
    f.store.add("image.png");
    for (let i = 0; i < 8; i++) await Promise.resolve();
    const { saved } = await f.addFile();
    const eventText = `混合 ${saved.reference}`;
    const result = transformed(await f.submission.input({ type: "input", source: "interactive", text: eventText }, f.ctx));
    expect(result.images).toEqual([image]);
    const entry = await f.persist([{ type: "text", text: result.text }, image]);
    f.submission.onAssistantMessageStart(f.ctx);
    expect(f.appendEntry.mock.calls.map(call => call[0])).toEqual(["pi-prompt.attachments", "pi-prompt.pastes"]);
    expect(f.appendEntry.mock.calls[1]![1]).toMatchObject({ version: 1, userEntryId: entry.id, files: [expect.objectContaining({ id: saved.id })] });
    await f.submission.reconcile(f.ctx);
    expect(f.store.list()).toEqual([]);
  });

  it("提交前文件缺失或内容变化时恢复原始草稿与 marker 身份", async () => {
    const f = await fixture();
    const { saved } = await f.addFile("original");
    await writeFile(saved.path, "tampered");
    const text = `分析 ${saved.reference}`;
    const snapshot: SubmissionDraftSnapshot = {
      text: "分析▧ #1",
      expandedText: text,
      ranges: [{ id: saved.id, start: 2, end: 6, kind: "text-file" }],
      observedIds: [saved.id],
      cursor: 6,
    };
    f.setDraft(snapshot);
    expect(await f.submission.input({ type: "input", source: "interactive", text }, f.ctx)).toEqual({ action: "handled" });
    expect(f.restoreDraft).toHaveBeenCalledExactlyOnceWith(snapshot);
    expect(f.ctx.ui.setEditorText).not.toHaveBeenCalled();
    expect(f.ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("缺失或已变化"), "warning");
    expect(f.store.list()[0]).toMatchObject({ kind: "text-file", status: "ready" });
  });

  it("异步文件校验期间会话重置后返回 handled，不通知也不恢复旧草稿", async () => {
    const started = Promise.withResolvers<void>();
    const decision = Promise.withResolvers<boolean>();
    const f = await fixture({ verifyFile: async () => { started.resolve(); return decision.promise; } });
    const { saved } = await f.addFile();
    const text = `分析 ${saved.reference}`;
    const pending = f.submission.input({ type: "input", source: "interactive", text }, f.ctx);
    await started.promise;
    f.submission.reset();
    decision.resolve(true);
    expect(await pending).toEqual({ action: "handled" });
    expect(f.ctx.ui.notify).not.toHaveBeenCalled();
    expect(f.ctx.ui.setEditorText).not.toHaveBeenCalled();
    expect(f.restoreDraft).not.toHaveBeenCalled();
    expect(f.store.list()).toEqual([]);
  });

  it("32 个文件导致 pi-prompt.pastes 超过 64 KiB 时提交前阻止并提示预算", async () => {
    const f = await fixture({ verifyFile: async () => true });
    const refs: string[] = [];
    const longDir = "/" + "a".repeat(2000);
    for (let index = 0; index < 32; index++) {
      const begun = f.store.beginTextFile({ title: "Pasted 2 lines", lines: 2, bytes: 3, previewLines: ["x"] });
      const path = `${longDir}/${begun.id}.md`;
      const reference = `[Local attachment: paste-${begun.id}.md; read path: ${JSON.stringify(path)}]`;
      f.store.completeTextFile(begun.id, {
        path, sha256: "a".repeat(64), reference, title: "Pasted 2 lines", lines: 2, bytes: 3, previewLines: ["x"],
      });
      refs.push(reference);
    }
    const text = refs.join(" ");
    const snapshot: SubmissionDraftSnapshot = {
      text, expandedText: text, ranges: [], observedIds: [], cursor: text.length,
    };
    f.setDraft(snapshot);
    expect(await f.submission.input({ type: "input", source: "interactive", text }, f.ctx)).toEqual({ action: "handled" });
    expect(f.ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringMatching(/64 KiB|预算/), "warning");
    expect(f.restoreDraft).toHaveBeenCalledExactlyOnceWith(snapshot);
    expect(f.store.list().every(item => item.status === "ready")).toBe(true);
  });
});
