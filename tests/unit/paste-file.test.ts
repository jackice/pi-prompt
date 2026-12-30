import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  PASTE_FILE_MAX_BYTES,
  parsePasteReference,
  pastePreviewLines,
  resolvePasteFilePath,
  savePasteFile,
  serializePasteReference,
  sessionPasteRoot,
  verifyPasteFile,
} from "../../src/attachments/paste-file.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "paste-file-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const UUID = "11111111-1111-4111-8111-111111111111";
const PATH = "/Users/me/.pi/agent/attachments/pastes/" + "a".repeat(64) + `/${UUID}.md`;

describe("paste reference", () => {
  it("唯一序列化函数生成固定格式并可由相同解析函数验证", () => {
    const reference = serializePasteReference(UUID, PATH);
    expect(reference).toBe(`[Local attachment: paste-${UUID}.md; read path: ${JSON.stringify(PATH)}]`);
    expect(parsePasteReference(reference)).toEqual({ id: UUID, path: PATH });
    expect(parsePasteReference(reference + "x")).toBeUndefined();
    expect(parsePasteReference(reference.replace(JSON.stringify(PATH), JSON.stringify("/tmp/a.md")))).toBeUndefined();
    expect(() => serializePasteReference(UUID, "/tmp/../etc/passwd")).toThrow();
  });
});

describe("paste preview", () => {
  it("最多三行；省略符占一行并保留空行；有界 4096 UTF-8 字节", () => {
    expect(pastePreviewLines("a\n\nb\nc\nd")).toEqual(["a", "", "…"]);
    expect(pastePreviewLines("a\n\nb", 3)).toEqual(["a", "", "b"]);
    expect(pastePreviewLines("a\n", 3)).toEqual(["a"]);
    const huge = "中".repeat(2000);
    const lines = pastePreviewLines(huge);
    expect(lines.length).toBeLessThanOrEqual(3);
    expect(Buffer.byteLength(lines.join("\n"), "utf8")).toBeLessThanOrEqual(4096 + 3);
    expect(lines.join("")).not.toContain("\ufffd");
  });
});

describe("savePasteFile", () => {
  it("在 agentDir 派生目录独占发布原文，0700/0600，返回真实路径与哈希", async () => {
    const agentDir = await tempDir();
    const text = "第一行\r\n第二行 & <tag>\n";
    const saved = await savePasteFile({
      agentDir,
      sessionId: "session/with spaces",
      text,
      now: () => 0,
    });
    expect(saved.path).toBe(resolvePasteFilePath(saved.id, sessionPasteRoot(agentDir, "session/with spaces")));
    expect(saved.path.startsWith(join(agentDir, "attachments", "pastes"))).toBe(true);
    expect(await readFile(saved.path, "utf8")).toBe(text);
    expect(saved.bytes).toBe(Buffer.byteLength(text, "utf8"));
    expect(saved.lines).toBe(2);
    expect(saved.title).toBe("Pasted 2 lines");
    expect(saved.reference).toBe(serializePasteReference(saved.id, saved.path));
    const fileStat = await lstat(saved.path);
    expect(fileStat.isFile()).toBe(true);
    expect(fileStat.mode & 0o777).toBe(0o600);
    const rootStat = await lstat(sessionPasteRoot(agentDir, "session/with spaces"));
    expect(rootStat.mode & 0o777).toBe(0o700);
    expect((await lstat(join(agentDir, "attachments", "pastes"))).mode & 0o777).toBe(0o700);
  });

  it("verifyPasteFile 接受受控文件并拒绝 attachments 上级目录符号链接", async () => {
    const agentDir = await tempDir();
    const saved = await savePasteFile({ agentDir, sessionId: "s1", text: "hello" });
    expect(await verifyPasteFile({ ...saved, agentDir })).toBe(true);
    const evil = await tempDir();
    await symlink(join(agentDir, "attachments"), join(evil, "attachments"));
    const hash = saved.path.split("/").at(-2)!;
    const evilPath = join(evil, "attachments", "pastes", hash, `${saved.id}.md`);
    expect(await verifyPasteFile({ ...saved, path: evilPath, agentDir: evil })).toBe(false);
  });

  it.skipIf(process.platform === "win32")("verifyPasteFile 不阻塞在特殊文件 FIFO 上", async () => {
    const agentDir = await tempDir();
    const saved = await savePasteFile({ agentDir, sessionId: "s1", text: "hello" });
    await unlink(saved.path);
    execFileSync("mkfifo", [saved.path]);
    const started = Date.now();
    expect(await verifyPasteFile({ ...saved, agentDir })).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("拒绝 symlink 根目录、超限文本与非法会话 id", async () => {
    const agentDir = await tempDir();
    const outside = await tempDir();
    await mkdir(join(agentDir, "attachments"), { recursive: true });
    await symlink(outside, join(agentDir, "attachments", "pastes"));
    await expect(savePasteFile({ agentDir, sessionId: "s1", text: "x" })).rejects.toMatchObject({ code: "PASTE_UNSAFE_ROOT" });

    const agent2 = await tempDir();
    await expect(savePasteFile({ agentDir: agent2, sessionId: "", text: "x" })).rejects.toMatchObject({ code: "PASTE_INVALID_SESSION" });
    await expect(savePasteFile({ agentDir: agent2, sessionId: "s", text: "x".repeat(PASTE_FILE_MAX_BYTES + 1) }))
      .rejects.toMatchObject({ code: "PASTE_TOO_LARGE" });
  });
});
