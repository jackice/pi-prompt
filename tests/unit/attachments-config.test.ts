import { expect, test } from "vitest";
import { defaultConfig, resolveConfig } from "../../src/config.ts";

test("预览默认受限且可独立关闭，不关闭附件", () => {
  expect(defaultConfig().attachments).toMatchObject({ preview: { enabled: true, maxWidthCells: 24, maxHeightCells: 8, columns: 2, maxWidgetRows: 10 } });
  const result = resolveConfig({ attachments: { preview: { enabled: false, columns: 3 } } });
  expect(result.hardError).toBe(false);
  expect(result.config.attachments).toMatchObject({ enabled: true, preview: { enabled: false, columns: 3 } });
});

test.each([null, [], { enabled: "true" }, { maxWidthCells: Infinity }, { maxWidthCells: 0 },
  { maxHeightCells: 9 }, { columns: 5 }, { columns: 1.5 }, { maxWidgetRows: 11 }])("预览配置拒绝无界输入 %j", preview => {
  const result = resolveConfig({ attachments: { preview } });
  expect(result.hardError).toBe(true);
  expect(result.errors.join(" ")).toContain("attachments.preview");
});

test.each([null, [], { enabled: "true" }, { frameCount: 13 }, { columns: 0 }, { timeoutMs: Infinity },
  { timeoutMs: 120001 }, { maxDurationSeconds: 1801 }, { maxFileBytes: 1073741825 }, { ffmpegPath: "bad\npath" },
  { cellWidth: 640, columns: 4 }, { frameCount: 1.2 }])("拒绝无界视频配置%j", video => {
  const result = resolveConfig({ attachments: { video } });
  expect(result.hardError).toBe(true);
  expect(result.errors.join(" ")).toContain("attachments.video");
});

test("视频必须显式开启且几何和可执行路径可配置", () => {
  expect(resolveConfig({ attachments: { video: { enabled: true, frameCount: 4, columns: 2, ffmpegPath: "/opt/bin/ffmpeg" } } }).config.attachments.video)
    .toMatchObject({ enabled: true, frameCount: 4, columns: 2, ffmpegPath: "/opt/bin/ffmpeg" });
});

test("附件默认启用且预算有界，可显式禁用", () => {
  expect(defaultConfig().attachments).toMatchObject({ enabled: true, maxCount: 8, maxImageBytes: 20 * 1024 * 1024, video: { enabled: false, frameCount: 6, columns: 3, cellWidth: 320, cellHeight: 180 } });
  expect(resolveConfig({ attachments: { enabled: false, maxCount: 2, maxImageBytes: 1024 } }).config.attachments)
    .toMatchObject({ enabled: false, maxCount: 2, maxImageBytes: 1024 });
});

test.each([null, true, [], { enabled: "true" }, { maxCount: 0 }, { maxCount: 9 }, { maxCount: 1.5 },
  { maxImageBytes: -1 }, { maxImageBytes: Infinity }, { maxImageBytes: NaN }, { maxImageBytes: 1.5 }])(
  "附件配置 %j 错误时安全回退", attachments => {
    const result = resolveConfig({ attachments });
    expect(result.hardError).toBe(true);
    expect(result.errors.join(" ")).toContain("attachments");
    expect(result.config.attachments.maxCount).toBe(8);
  },
);
