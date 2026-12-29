import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { RpcClient } from "@earendil-works/pi-coding-agent";

const root = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const work = mkdtempSync(join(tmpdir(), "pi-h5-rpc-"));
const agent = join(work, "agent");
const sessions = join(work, "sessions");
const cwd = join(work, "cwd");
for (const directory of [agent, sessions, cwd]) mkdirSync(directory, { recursive: true });
writeFileSync(join(agent, "pi-prompt.json"), JSON.stringify({
  attachments: { enabled: true },
  sessionTitle: { autoName: false },
  composerPredictions: { enabled: false },
  git: { enabled: false },
}));
writeFileSync(join(agent, "pi-sources.json"), "{}");
const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII=";
const native = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGNgYPgPhCAEJAAa8wP9N/j2EgAAAABJRU5ErkJggg==";
const report = { scope: "H5 non-TUI RPC", status: "FAIL" };
const cli = process.env.H5_PI_BIN || "pi";
const client = new RpcClient({
  cliPath: cli,
  cwd,
  env: {
    ...process.env,
    HOME: work,
    PI_CODING_AGENT_DIR: agent,
    PI_TELEMETRY: "0",
    MEDIA_H4_LOG: join(work, "events.jsonl"),
    MEDIA_H4_RELEASE: join(work, "release"),
    MEDIA_H4_IMAGE: png,
    MEDIA_H4_NATIVE: native,
  },
  provider: "media-h4-fixture",
  model: "local",
  args: [
    "--offline",
    "--no-mcp",
    "--no-approve",
    "-nc",
    "-ne",
    "--no-skills",
    "--no-prompt-templates",
    "--no-tools",
    "--agent-dir",
    agent,
    "--session-dir",
    sessions,
    "-e",
    join(root, "tests/host/media-h4-text.ts"),
    "-e",
    join(root, "index.ts"),
    "-e",
    resolve(root, "../pi-sources/dist/index.js"),
    "--provider",
    "media-h4-fixture",
    "--model",
    "local",
  ],
});
try {
  await client.start();
  const commands = await client.getCommands();
  await client.promptAndWait("H5_RPC_MODE", undefined, 30_000);
  const entries = await client.getEntries();
  const users = entries.entries.filter(entry => entry.type === "message" && entry.message?.role === "user");
  const lastUser = users.at(-1);
  const text = typeof lastUser?.message?.content === "string"
    ? lastUser.message.content
    : Array.isArray(lastUser?.message?.content)
      ? lastUser.message.content.filter(block => block?.type === "text").map(block => block.text).join("")
      : "";
  if (text !== "H5_RPC_MODE") throw new Error(`RPC user text mismatch: ${JSON.stringify(text)}`);
  report.status = "PASS";
  report.commands = Array.isArray(commands) ? commands.length : 0;
  report.entryCount = entries.entries.length;
  report.userText = text;
} catch (error) {
  report.error = String(error?.stack || error).slice(0, 1200);
  throw error;
} finally {
  try {
    await client.stop?.();
  } catch {
    // 已关闭
  }
  rmSync(work, { recursive: true, force: true });
}
console.log(JSON.stringify(report));
process.exit(0);
