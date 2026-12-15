import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { loadConfig } from "../../src/config.ts";

describe("预测配置加载", () => {
  it("非法预测字段的诊断包含实际配置路径", () => {
    const dir = mkdtempSync(join(tmpdir(), "prediction-config-"));
    const path = join(dir, "pi-prompt.json");
    try {
      writeFileSync(path, JSON.stringify({ composerPredictions: { enabled: "true" }, brand: { text: "ok" } }));
      const loaded = loadConfig(path);
      expect(loaded.errors).toEqual([expect.stringContaining(path)]);
      expect(loaded.config.composerPredictions.enabled).toBe(false);
      expect(loaded.config.brand.text).toBe("ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
