import { mkdirSync, renameSync, rmdirSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function h3AppendFail(pi: ExtensionAPI): void {
  let armed = false;
  let active = false;
  let file: string | undefined;
  pi.on("session_start", (_event, ctx) => {
    armed = process.env.MEDIA_H3_APPEND_FAIL === "1";
    file = ctx.sessionManager.getSessionFile();
  });
  pi.on("message_start", (event, ctx) => {
    if (!armed || active || event.message.role !== "assistant") return;
    const current = ctx.sessionManager.getSessionFile() ?? file;
    if (!current) return;
    armed = false;
    active = true;
    const backup = current + ".h3-backup";
    try {
      renameSync(current, backup);
      mkdirSync(current);
      setTimeout(() => {
        try {
          rmdirSync(current);
          renameSync(backup, current);
        } catch {
          // 测试清理失败不影响被测发送流程。
        }
        active = false;
      }, 20);
    } catch {
      active = false;
    }
  });
}
