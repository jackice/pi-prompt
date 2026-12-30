import { describe, expect, it } from "vitest";

import {
  collapseWrappedPasteMarkdown,
  countPasteLines,
  formatPasteByteSize,
  formatPasteTitle,
  makeTextPasteRequest,
  shouldShowPasteMenu,
  wrappedPasteText,
} from "../../src/attachments/text-paste.ts";

describe("text paste helpers", () => {
  it("按规范化换行计数且末尾单个换行不额外计空行", () => {
    expect(countPasteLines("")).toBe(0);
    expect(countPasteLines("a")).toBe(1);
    expect(countPasteLines("a\n")).toBe(1);
    expect(countPasteLines("a\r\nb\r\n")).toBe(2);
    expect(countPasteLines("a\rb")).toBe(2);
    expect(countPasteLines("a\n\n")).toBe(2);
    expect(countPasteLines("a\n\nb\n")).toBe(3);
  });

  it("大小格式化在 KiB 边界保留一位小数，低于 1024 显示整数 B", () => {
    expect(formatPasteByteSize(0)).toBe("0 B");
    expect(formatPasteByteSize(1)).toBe("1 B");
    expect(formatPasteByteSize(1023)).toBe("1023 B");
    expect(formatPasteByteSize(1024)).toBe("1.0 KiB");
    expect(formatPasteByteSize(8192)).toBe("8.0 KiB");
  });

  it("50 行或 8192 UTF-8 字节达到阈值，49/8191 保持原生", () => {
    expect(shouldShowPasteMenu(makeTextPasteRequest("x".repeat(8191)), { menuThresholdLines: 50, menuThresholdBytes: 8192 })).toBe(false);
    expect(shouldShowPasteMenu(makeTextPasteRequest("x".repeat(8192)), { menuThresholdLines: 50, menuThresholdBytes: 8192 })).toBe(true);
    expect(shouldShowPasteMenu(makeTextPasteRequest(Array.from({ length: 49 }, () => "x").join("\n")), { menuThresholdLines: 50, menuThresholdBytes: 8192 })).toBe(false);
    expect(shouldShowPasteMenu(makeTextPasteRequest(Array.from({ length: 50 }, () => "x").join("\n")), { menuThresholdLines: 50, menuThresholdBytes: 8192 })).toBe(true);
    expect(shouldShowPasteMenu(makeTextPasteRequest("中".repeat(2730)), { menuThresholdLines: 50, menuThresholdBytes: 8192 })).toBe(false);
    expect(shouldShowPasteMenu(makeTextPasteRequest("中".repeat(2731)), { menuThresholdLines: 50, menuThresholdBytes: 8192 })).toBe(true);
  });

  it("标题和 metadata 使用真实行数与 UTF-8 字节", () => {
    const request = makeTextPasteRequest("a\nb\n");
    expect(formatPasteTitle(request)).toBe("Pasted 2 lines");
    expect(formatPasteByteSize(request.bytes)).toBe("4 B");
  });

  it("Wrapped 使用非 XML 随机边界，不实体转义原文且边界独立成行", () => {
    const source = "<tag>&\"'</tag>\nline2";
    const ids = ["11111111-1111-4111-8111-111111111111"];
    const wrapped = wrappedPasteText(source, () => ids.shift() ?? "22222222-2222-4222-8222-222222222222");
    expect(wrapped).toBe(
      "--- BEGIN ATTACHMENT paste-11111111-1111-4111-8111-111111111111 ---\n" +
      source +
      "\n--- END ATTACHMENT paste-11111111-1111-4111-8111-111111111111 ---",
    );
    expect(wrapped).toContain("<tag>&\"'</tag>");
  });

  it("发送后展示将完整 Wrapped 边界块折叠为单行摘要，保留周边正文", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const wrapped = wrappedPasteText("line1\nline2", () => id);
    const markdown = `前文\n\n${wrapped}\n\n后文`;
    expect(collapseWrappedPasteMarkdown(markdown)).toBe(
      "前文\n\n`[wrapped paste · 2 lines · 12 B]`\n\n后文",
    );
  });

  it("发送后折叠只接受完整同 UUID 独立边界，多个块分别折叠", () => {
    const first = "11111111-1111-4111-8111-111111111111";
    const second = "22222222-2222-4222-8222-222222222222";
    const one = wrappedPasteText("alpha", () => first);
    const two = wrappedPasteText("beta\ngamma", () => second);
    expect(collapseWrappedPasteMarkdown(`${one}\n中间\n${two}`)).toBe(
      "`[wrapped paste · 1 lines · 6 B]`\n中间\n`[wrapped paste · 2 lines · 11 B]`",
    );
    const mismatched = one.replace(first, second);
    expect(collapseWrappedPasteMarkdown(mismatched)).toBe(mismatched);
    const fakeId = "not-a-uuid";
    const fake = one.replaceAll(first, fakeId);
    expect(collapseWrappedPasteMarkdown(fake)).toBe(fake);
    const inline = `prefix ${one} suffix`;
    expect(collapseWrappedPasteMarkdown(inline)).toBe(inline);
  });

  it("折叠摘要保留真实空行，不重复扣减末尾换行", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const wrapped = wrappedPasteText("line1\n\n", () => id);
    expect(collapseWrappedPasteMarkdown(wrapped)).toBe("`[wrapped paste · 2 lines · 7 B]`");
  });

  it("Wrapped 在原文已含候选边界时重新生成 UUID；原文末尾已有换行不重复加空行", () => {
    const conflict = "--- BEGIN ATTACHMENT paste-11111111-1111-4111-8111-111111111111 ---\ntext";
    const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    const wrapped = wrappedPasteText(conflict, () => ids.shift()!);
    expect(wrapped.startsWith("--- BEGIN ATTACHMENT paste-22222222-2222-4222-8222-222222222222 ---\n")).toBe(true);
    expect(wrapped.endsWith("\n--- END ATTACHMENT paste-22222222-2222-4222-8222-222222222222 ---")).toBe(true);
    const trailing = wrappedPasteText("a\n", () => "33333333-3333-4333-8333-333333333333");
    expect(trailing).toBe("--- BEGIN ATTACHMENT paste-33333333-3333-4333-8333-333333333333 ---\na\n--- END ATTACHMENT paste-33333333-3333-4333-8333-333333333333 ---");
  });
});
