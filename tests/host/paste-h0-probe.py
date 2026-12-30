#!/usr/bin/env python3
"""H0 真实 Pi 宿主探针：overlay 焦点、pasteToEditor 重入、Undo、纯文本持久化、agentDir 读取。"""
import json
import os
import shlex
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
ENTRY = ROOT / "index.ts"
PROBE = HERE / "paste-h0-probe.ts"


def rows(path):
    return [json.loads(line) for line in path.read_text().splitlines() if line] if path.exists() else []


class Host:
    def __init__(self, pi, shape):
        self.work = Path(tempfile.mkdtemp(prefix="paste-h0-"))
        self.agent = self.work / "agent"
        self.agent.mkdir()
        self.trace = self.work / "events.jsonl"
        self.sessions = self.work / "sessions"
        self.sock = self.work / "tmux.sock"
        self.read_target = self.agent / "attachments" / "pastes" / ("a" * 64) / ("b" * 36 + ".md")
        self.read_target.parent.mkdir(parents=True)
        self.read_target.write_text("H0_READ_CONTENT\n", encoding="utf-8")
        (self.agent / "settings.json").write_text(json.dumps({
            "radiusIntroShown": True, "theme": "dark",
            "terminal": {"images": "auto", "showImages": False},
        }))
        (self.agent / "pi-prompt.json").write_text(json.dumps({
            "shape": shape, "attachments": {"enabled": False}, "paste": {"enabled": False},
            "sessionTitle": {"autoName": False}, "composerPredictions": {"enabled": False},
            "git": {"enabled": False},
        }))
        self.env = dict(
            PATH=os.environ["PATH"], HOME=str(self.work), TERM="xterm-256color",
            PI_CODING_AGENT_DIR=str(self.agent), PI_TELEMETRY="0", PI_HYPERLINKS="0",
            PASTE_H0_LOG=str(self.trace), PASTE_H0_READ=str(self.read_target),
        )
        args = [
            pi, "--offline", "--no-approve", "--no-mcp", "-nc", "-ne", "--no-skills",
            "--no-prompt-templates", "--session-dir", str(self.sessions),
            "-e", str(ENTRY), "-e", str(PROBE),
            "--provider", "paste-h0", "--model", "local", "--tools", "read",
        ]
        self.pi_args = args
        self.tmux("new-session", "-d", "-x", "100", "-y", "30", "/bin/sh", "-c",
                  'read -r start; exec "$@"', "paste-h0", *args)
        self.tmux("send-keys", "Enter")
        self.wait_event("ready")

    def tmux(self, *args, check=True):
        return subprocess.run(
            ["tmux", "-S", str(self.sock), "-f", "/dev/null", *args],
            cwd=self.work, env=self.env, check=check, capture_output=True, text=True, timeout=5,
        ).stdout

    def screen(self):
        return self.tmux("capture-pane", "-p", "-t", "0:0.0")

    def wait_event(self, event, after=0, predicate=lambda row: True, timeout=8):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            rows_now = rows(self.trace)
            for row in rows_now[after:]:
                if row.get("event") == event and predicate(row):
                    return row, rows_now
            time.sleep(0.02)
        raise AssertionError(json.dumps({"missing": event, "events": rows(self.trace)[-20:], "screen": self.screen()}, ensure_ascii=False))

    def send(self, text):
        self.tmux("send-keys", "-l", text)
        self.tmux("send-keys", "Enter")

    def command(self, command, event, predicate=lambda row: True):
        after = len(rows(self.trace))
        self.send(command)
        return self.wait_event(event, after, predicate)[0]

    def key(self, key):
        self.tmux("send-keys", key)

    def close(self):
        self.tmux("send-keys", "C-u", "C-d", check=False)
        self.tmux("kill-server", check=False)
        shutil.rmtree(self.work, ignore_errors=True)


def main():
    pi = shutil.which("pi")
    assert pi, "pi CLI missing"
    result = {"piVersion": subprocess.check_output([pi, "--version"], text=True).strip(), "cases": []}
    host = Host(pi, "band")
    try:
        ready, _ = host.wait_event("ready")
        result["readyBand"] = ready
        after = len(rows(host.trace))
        host.send("/h0-overlay")
        opened, _ = host.wait_event("overlay-open", after)
        host.wait_event("overlay-component", after)
        until = time.monotonic() + 4
        screen = host.screen()
        while "H0_OVERLAY_VISIBLE" not in screen and time.monotonic() < until:
            time.sleep(0.02)
            screen = host.screen()
        assert "H0_OVERLAY_VISIBLE" in screen, screen
        host.key("Down")
        key, _ = host.wait_event("overlay-key", after, lambda row: row.get("data", "").endswith("[B") or row.get("data") == "\x1b[B")
        assert key.get("overlay") is True, key
        host.key("Enter")
        done, _ = host.wait_event("overlay-result", after)
        assert done["result"] == "entered", done
        host.wait_event("overlay-dispose", after)
        after = len(rows(host.trace))
        host.key("Z")
        host.key("Enter")
        typed, _ = host.wait_event("input", after, lambda row: row.get("text") == "Z")
        result["cases"].append({"name": "overlay", "ok": True, "key": key["data"], "result": done["result"], "typedAfterClose": typed["text"]})

        pasted = host.command("/h0-paste 60", "paste-after")
        assert pasted["editorLength"] == pasted["expectedLength"], pasted
        screen = host.screen()
        assert "[paste #1 +60 lines]" in screen, screen
        # 原生 Undo 一次恢复到粘贴前空编辑器
        after = len(rows(host.trace))
        host.tmux("send-keys", "C-_")
        time.sleep(0.2)
        host.command("/h0-state", "state")
        states = [row for row in rows(host.trace) if row.get("event") == "state"]
        result["cases"].append({"name": "pasteToEditor", "ok": True, "after": pasted, "stateAfterUndo": states[-1], "screenHasMarker": True})
        if states[-1]["editorLength"] != 0:
            result["cases"][-1]["undo"] = "TEXT_REMAINS"
        else:
            result["cases"][-1]["undo"] = "OK"

        # 纯文本提交事件时序
        after = len(rows(host.trace))
        host.send("/h0-text")
        host.wait_event("user_end", after, lambda row: "H0_PLAIN_TEXT" in row["content"]["text"])
        host.wait_event("message_start", after, lambda row: row["role"] == "assistant")
        result["cases"].append({"name": "plainTextPersistence", "ok": True, "events": [
            row for row in rows(host.trace)[after:]
            if row.get("event") in ("input", "user_end", "message_start")
        ]})

        # 绝对路径 read 工具调用（agentDir 附件根目录下）
        after = len(rows(host.trace))
        host.send("/h0-read")
        tool = host.wait_event("tool_end", after, lambda row: row.get("toolName") == "read")[0]
        assert tool["isError"] is False and "H0_READ_CONTENT" in tool["result"]["text"], tool
        result["cases"].append({"name": "readOutsideCwd", "ok": True, "tool": tool})
    finally:
        host.close()

    native = Host(pi, "native")
    try:
        ready, _ = native.wait_event("ready")
        assert ready["hasEditor"] is False, ready
        result["cases"].append({"name": "shapeNative", "ok": True, "hasEditor": ready["hasEditor"]})
    finally:
        native.close()
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
