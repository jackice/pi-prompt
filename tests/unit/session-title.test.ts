import { displayWidth } from "@jackice/pi-ui";
import { describe, expect, it } from "vitest";

import {
  cleanSessionTitle,
  deriveSessionTitle,
  fitTitleColumns,
  sessionTitleText,
} from "../../src/session-title.ts";

describe("deriveSessionTitle", () => {
  it.each(["你好！", "ok", "/model", "!ls", "https://example.com", "src/build.ts", "ls -la", "123", "[\"only JSON\"]", "\u0000"])("跳过非任务 %j", (text) => {
    expect(deriveSessionTitle(text)).toBeUndefined();
  });

  it.each([
    ["请帮我修复登录接口 Bug", "修复登录接口 Bug"],
    ["你好，请帮我修复登录 Bug", "修复登录 Bug"],
    ["Please review the auth module", "review the auth module"],
    ["Fix login without changing API", "Fix login without changing API"],
    ["Make the parser faster", "Make the parser faster"],
    ["```ts\nconst a = 1;\n```\n[ERROR] Build failed\nFix the build", "Fix the build"],
    ["\u001b[31m修复\u001b[0m\t登录\u202e", "修复 登录"],
  ])("从 %j 得到 %j", (input, title) => {
    expect(deriveSessionTitle(input)).toBe(title);
  });

  it.each([
    "-----BEGIN PRIVATE KEY-----",
    "Authorization: Bearer synthetic",
    '{"api_key":"synthetic"}',
    "密码＝synthetic",
    "password=synthetic",
    "https://user:synthetic@example.com",
  ])("跳过含明显凭证的输入，包括候选之后 (%j)", (secret) => {
    expect(deriveSessionTitle(`Fix the build\n${secret}`)).toBeUndefined();
  });

  it("只从 4096 个 UTF-16 单元内的完整行选标题", () => {
    expect(deriveSessionTitle("Fix the build" + "x".repeat(4096))).toBeUndefined();
    expect(deriveSessionTitle(`Fix the build\n${"x".repeat(10 * 1024 * 1024)}`)).toBe("Fix the build");
    expect(deriveSessionTitle(`Fix the build\npassword=${"x".repeat(1024 * 1024)}`)).toBeUndefined();
    expect(deriveSessionTitle("~~~sh\nFix the build")).toBeUndefined();
    expect(deriveSessionTitle("\u001b]0;Fix the build")).toBeUndefined();
  });

  it("在 48 列内保留完整字素且清理孤立 surrogate", () => {
    const title = deriveSessionTitle(`\ud800a${"👩‍💻".repeat(30)}`);
    expect(title).toBe(`a${"👩‍💻".repeat(23)}…`);
    expect(displayWidth(title ?? "")).toBe(48);
  });
});

describe("cleanSessionTitle", () => {
  it("无名、空白名与纯控制字符返回空串", () => {
    expect(cleanSessionTitle(undefined)).toBe("");
    expect(cleanSessionTitle("")).toBe("");
    expect(cleanSessionTitle("   ")).toBe("");
    expect(cleanSessionTitle("\u0000\u0007\u001b[31m\r\n")).toBe("");
    expect(cleanSessionTitle("\u009b2J\u009d0;title\u009c")).toBe("");
    expect(cleanSessionTitle("\u200e\u202e")).toBe("");
  });

  it("删除 7 位与 C1 转义序列，未闭合序列丢弃尾部", () => {
    expect(cleanSessionTitle("\u001b[31m修复\u001b[0m")).toBe("修复");
    expect(cleanSessionTitle("\u009b1m修复\u009b0m")).toBe("修复");
    expect(cleanSessionTitle("\u001b]0;窗口标题\u0007任务甲")).toBe("任务甲");
    expect(cleanSessionTitle("\u001b]0;窗口标题\u001b\\任务甲")).toBe("任务甲");
    expect(cleanSessionTitle("\u009d0;窗口标题\u009c任务甲")).toBe("任务甲");
    expect(cleanSessionTitle("\u001bPq#0;2;0;0;0\u001b\\任务甲")).toBe("任务甲");
    expect(cleanSessionTitle("\u001bXdata\u001b\\任务甲")).toBe("任务甲");
    expect(cleanSessionTitle("\u001b^data\u001b\\任务甲")).toBe("任务甲");
    expect(cleanSessionTitle("\u001b_data\u001b\\任务甲")).toBe("任务甲");
    expect(cleanSessionTitle("任务甲\u001b]0;未闭合标题")).toBe("任务甲");
    expect(cleanSessionTitle("任务甲\u001b[38;5;196")).toBe("任务甲");
    expect(cleanSessionTitle("任务甲\u001b(B")).toBe("任务甲");
    expect(cleanSessionTitle("任务甲\u001b7")).toBe("任务甲");
  });

  it("换行类分隔符转空格，tab 转空格，其余控制字符删除", () => {
    expect(cleanSessionTitle("修复\n登录")).toBe("修复 登录");
    expect(cleanSessionTitle("修复\r\n登录")).toBe("修复 登录");
    expect(cleanSessionTitle("修复\u2028登录\u0085接口")).toBe("修复 登录 接口");
    expect(cleanSessionTitle("Fix\tBug")).toBe("Fix Bug");
  });

  it("保留终端控制串的正确终止边界，不显示载荷", () => {
    expect(cleanSessionTitle("任务甲\u001bP前段\u0007后段\u001b\\完成")).toBe("任务甲完成");
    expect(cleanSessionTitle("任务甲\u009f前段\u0007后段")).toBe("任务甲");
    expect(cleanSessionTitle("修复\u001b[38;\n5;196m登录")).toBe("修复登录");
    expect(cleanSessionTitle("任务甲\u001b[")).toBe("任务甲");
    expect(cleanSessionTitle("任务甲\u001b(")).toBe("任务甲");
  });

  it("删除双向控制字符并保留零宽连接符与组合字符", () => {
    expect(cleanSessionTitle("abc\u202Edef\u202Cghi")).toBe("abcdefghi");
    expect(cleanSessionTitle("\u200Fمهمة\u200E")).toBe("مهمة");
    expect(cleanSessionTitle("👩\u200D💻 任务")).toBe("👩\u200D💻 任务");
    expect(cleanSessionTitle("e\u0301tude")).toBe("e\u0301tude");
    expect(cleanSessionTitle("❤\uFE0F")).toBe("❤\uFE0F");
  });
});

describe("fitTitleColumns", () => {
  const samples = ["中文会话标题", "e\u0301te\u0301", "👩\u200D💻 结对", "long-session-name-for-a-fix"];
  const widths = [1, 2, 20, 40, 80, 120, 200];

  it("任意宽度下不超过可用列数", () => {
    for (const sample of samples) {
      for (const width of widths) {
        const result = sessionTitleText(sample, width);
        expect(displayWidth(result)).toBeLessThanOrEqual(width);
      }
    }
  });

  it("放得下时原样返回", () => {
    expect(fitTitleColumns("中文会话标题", 20)).toBe("中文会话标题");
    expect(fitTitleColumns("👩\u200D💻 结对", 40)).toBe("👩\u200D💻 结对");
    expect(fitTitleColumns("e\u0301te\u0301", 80)).toBe("e\u0301te\u0301");
  });

  it("截断时计入省略号并保留完整字素簇", () => {
    expect(fitTitleColumns("abcdefghij", 4)).toBe("abc…");
    expect(fitTitleColumns("中文会话标题", 5)).toBe("中文…");
    expect(fitTitleColumns("👩\u200D💻👩\u200D💻", 3)).toBe("👩\u200D💻…");
    expect(fitTitleColumns("e\u0301e\u0301e\u0301", 2)).toBe("e\u0301…");
    expect(fitTitleColumns("中文会话标题", 40)).toBe("中文会话标题");
  });

  it("没有可见宽度或列数非正时返回空串", () => {
    expect(fitTitleColumns("", 40)).toBe("");
    expect(fitTitleColumns("中文", 0)).toBe("");
    expect(fitTitleColumns("中文", -1)).toBe("");
    expect(fitTitleColumns("中文", Number.NaN)).toBe("");
    expect(fitTitleColumns("中文", 1)).toBe("");
  });

  it("清洗与裁剪组合应用", () => {
    expect(sessionTitleText("\u001b[2m修复登录接口 Bug\u001b[0m", 8)).toBe("修复登…");
    expect(sessionTitleText("任务\u0000甲", 40)).toBe("任务甲");
  });
});
