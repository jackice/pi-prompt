#!/usr/bin/env python3
"""H2/H3 真实 Pi PTY：菜单、Inline/Wrapped/Editable、Local file 与持久化证据。"""
import json
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
ENTRY = ROOT / "index.ts"
PROBE = HERE / "paste-h0-probe.ts"
START = "\x1b[200~"
END = "\x1b[201~"


def rows(path):
    return [json.loads(line) for line in path.read_text().splitlines() if line] if path.exists() else []


class Host:
    def __init__(self, sources=False):
        self.work = Path(tempfile.mkdtemp(prefix="paste-pty-")).resolve()
        self.agent = self.work / "agent"
        self.agent.mkdir()
        self.trace = self.work / "events.jsonl"
        self.sessions = self.work / "sessions"
        self.sock = self.work / "tmux.sock"
        (self.agent / "settings.json").write_text(json.dumps({
            "radiusIntroShown": True, "theme": "dark",
            "terminal": {"images": "auto", "showImages": False},
        }))
        (self.agent / "pi-prompt.json").write_text(json.dumps({
            "shape": "band", "attachments": {"enabled": True},
            "sessionTitle": {"autoName": False}, "composerPredictions": {"enabled": False},
            "git": {"enabled": False},
        }))
        self.env = dict(
            PATH=os.environ["PATH"], HOME=str(self.work), TERM="xterm-256color",
            PI_CODING_AGENT_DIR=str(self.agent), PI_TELEMETRY="0", PI_HYPERLINKS="0",
            PASTE_H0_LOG=str(self.trace), PASTE_H0_READ=str(self.work / "unused.md"),
        )
        pi = shutil.which("pi")
        assert pi, "pi CLI missing"
        self.version = subprocess.check_output([pi, "--version"], text=True).strip()
        args = [
            pi, "--offline", "--no-approve", "--no-mcp", "-nc", "-ne", "--no-skills",
            "--no-prompt-templates", "--session-dir", str(self.sessions),
            "-e", str(ENTRY), "-e", str(PROBE), "--provider", "paste-h0", "--model", "local",
            *(["-e", str(ROOT.parent / "pi-sources" / "src" / "index.ts")] if sources else []),
        ]
        self.tmux("new-session", "-d", "-x", "100", "-y", "30", "/bin/sh", "-c",
                  'read -r start; exec "$@"', "paste-pty", *args)
        self.tmux("send-keys", "Enter")
        self.wait_event("ready", timeout=15)
        self.ids = set(row.get("id") for row in rows(self.trace))

    def tmux(self, *args, check=True):
        return subprocess.run(
            ["tmux", "-S", str(self.sock), "-f", "/dev/null", *args],
            cwd=self.work, env=self.env, check=check, capture_output=True, text=True, timeout=8,
        ).stdout

    def screen(self):
        return self.tmux("capture-pane", "-p", "-t", "0:0.0")

    def wait_event(self, event, after=0, predicate=lambda row: True, timeout=10):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            current = rows(self.trace)
            for row in current[after:]:
                if row.get("event") == event and predicate(row):
                    return row, current
            time.sleep(0.02)
        raise AssertionError(json.dumps({"missing": event, "events": rows(self.trace)[-25:], "screen": self.screen()}, ensure_ascii=False))

    def paste(self, text):
        after = len(rows(self.trace))
        self.tmux("send-keys", "-l", START + text + END)
        return after

    def observe(self):
        after = len(rows(self.trace))
        self.tmux("send-keys", "F8")
        row, _ = self.wait_event("editor-observed", after)
        return row["text"]

    def wait_menu(self, after):
        until = time.monotonic() + 5
        while time.monotonic() < until:
            screen = self.screen()
            if "Attach as a wrapped block" in screen and "Pasted" in screen:
                return screen
            time.sleep(0.02)
        raise AssertionError("menu not shown\n" + self.screen())

    def wait_menu_closed(self):
        until = time.monotonic() + 5
        while time.monotonic() < until:
            if "Attach as a wrapped block" not in self.screen():
                return
            time.sleep(0.02)
        raise AssertionError("menu did not close\n" + self.screen())

    def enter(self):
        self.tmux("send-keys", "Enter")

    def submit(self, after):
        before = len(rows(self.trace))
        self.tmux("send-keys", "Enter")
        row, _ = self.wait_event("user_end", before, timeout=10)
        self.wait_event("settled", before, timeout=10)
        return row

    def jsonl(self):
        files = list(self.sessions.rglob("*.jsonl"))
        assert files, "session jsonl missing"
        return [json.loads(line) for line in files[0].read_text().splitlines() if line]

    def close(self):
        self.tmux("send-keys", "C-u", "C-d", check=False)
        self.tmux("kill-server", check=False)
        shutil.rmtree(self.work, ignore_errors=True)


def main():
    host = Host()
    result = {"piVersion": host.version, "cases": []}
    try:
        lines = "\n".join(f"line {index + 1}" for index in range(50))

        # Inline via Esc
        host.paste(lines)
        host.wait_menu(0)
        host.tmux("resize-window", "-t", "0:0", "-x", "39", "-y", "20")
        until = time.monotonic() + 5
        compact = ""
        while time.monotonic() < until:
            compact = host.screen()
            if "Wrapped block" in compact and "Attach as a wrapped block" not in compact:
                break
            time.sleep(0.05)
        assert "Wrapped block" in compact and "Attach as a wrapped block" not in compact, compact
        host.tmux("resize-window", "-t", "0:0", "-x", "100", "-y", "30")
        until = time.monotonic() + 5
        while time.monotonic() < until and "Attach as a wrapped block" not in host.screen():
            time.sleep(0.05)
        assert "Attach as a wrapped block" in host.screen(), host.screen()
        host.tmux("resize-window", "-t", "0:0", "-x", "100", "-y", "8")
        until = time.monotonic() + 5
        scroll = ""
        while time.monotonic() < until:
            scroll = host.screen()
            if "Pasted 50 lines" in scroll and "Wrapped block" in scroll:
                break
            time.sleep(0.05)
        assert "Pasted 50 lines" in scroll and "Wrapped block" in scroll, scroll
        assert "Attach as a wrapped block" not in scroll, scroll
        assert "Wrap text with boundaries" not in scroll, scroll
        host.tmux("resize-window", "-t", "0:0", "-x", "100", "-y", "5")
        until = time.monotonic() + 5
        single = ""
        while time.monotonic() < until:
            single = host.screen()
            if "Wrapped block" in single and "Pasted 50 lines" not in single:
                break
            time.sleep(0.05)
        assert "Wrapped block" in single and "Pasted 50 lines" not in single, single
        host.tmux("resize-window", "-t", "0:0", "-x", "100", "-y", "30")
        until = time.monotonic() + 5
        while time.monotonic() < until and "Attach as a wrapped block" not in host.screen():
            time.sleep(0.05)
        assert "Attach as a wrapped block" in host.screen(), host.screen()
        host.tmux("send-keys", "Escape")
        host.wait_menu_closed()
        time.sleep(0.25)
        screen = host.screen()
        assert "[paste #1 +50 lines]" in screen, screen
        draft = host.observe()
        assert draft == lines, draft[:200]
        user = host.submit(0)
        assert user["content"]["text"] == lines, user
        result["cases"].append({"name": "inline-esc", "ok": True, "screenMarker": "[paste #1 +50 lines]"})

        # Wrapped via default Enter
        host.paste(lines)
        host.wait_menu(0)
        host.enter()
        host.wait_menu_closed()
        until = time.monotonic() + 5
        while time.monotonic() < until and "[paste #" not in host.screen():
            time.sleep(0.05)
        assert "[paste #" in host.screen(), host.screen()
        draft = host.observe()
        user = host.submit(0)
        text = user["content"]["text"]
        assert "--- BEGIN ATTACHMENT paste-" in text and "--- END ATTACHMENT paste-" in text, text[:200]
        assert lines in text, "original text missing"
        until = time.monotonic() + 5
        while time.monotonic() < until and "[wrapped paste · 50 lines · 391 B]" not in host.screen():
            time.sleep(0.05)
        screen = host.screen()
        assert "[wrapped paste · 50 lines · 391 B]" in screen, screen
        assert "--- BEGIN ATTACHMENT" not in screen, screen
        result["cases"].append({"name": "wrapped", "ok": True, "draft": draft, "submittedLength": len(text)})

        # Editable: down 3 then Enter
        host.paste(lines)
        host.wait_menu(0)
        for _ in range(3):
            host.tmux("send-keys", "Down")
        host.enter()
        host.wait_menu_closed()
        time.sleep(0.25)
        draft = host.observe()
        assert draft == lines, f"editable draft mismatch: {draft[:80]}"
        user = host.submit(0)
        assert user["content"]["text"] == lines, "editable model text changed"
        result["cases"].append({"name": "editable", "ok": True, "draftLength": len(draft)})

        # Local file: down 1 then Enter
        host.paste(lines)
        host.wait_menu(0)
        host.tmux("send-keys", "Down")
        host.enter()
        host.wait_menu_closed()
        draft = ""
        until = time.monotonic() + 5
        while time.monotonic() < until:
            draft = host.observe()
            if "[Local attachment: paste-" in draft:
                break
            time.sleep(0.05)
        assert "[Local attachment: paste-" in draft, draft
        until = time.monotonic() + 5
        while time.monotonic() < until and not ("▧ #1" in host.screen() or "[file #1]" in host.screen()):
            time.sleep(0.05)
        assert "▧ #1" in host.screen() or "[file #1]" in host.screen(), host.screen()
        until = time.monotonic() + 5
        card = ""
        while time.monotonic() < until:
            card = host.screen()
            if "#1 · File" in card and "paste-1.md" in card:
                break
            time.sleep(0.05)
        assert "#1 · File" in card and "paste-1.md" in card, card
        host.tmux("resize-window", "-t", "0:0", "-x", "29", "-y", "20")
        until = time.monotonic() + 5
        narrow = ""
        while time.monotonic() < until:
            narrow = host.screen()
            if "#1 · File · 50 lines" in narrow and "paste-1.md" not in narrow:
                break
            time.sleep(0.05)
        assert "#1 · File · 50 lines" in narrow and "paste-1.md" not in narrow, narrow
        host.tmux("resize-window", "-t", "0:0", "-x", "100", "-y", "30")
        until = time.monotonic() + 5
        while time.monotonic() < until and "paste-1.md" not in host.screen():
            time.sleep(0.05)
        assert "#1 · File" in host.screen() and "paste-1.md" in host.screen(), host.screen()
        user = host.submit(0)
        text = user["content"]["text"]
        assert text.strip() == draft.strip(), (text, draft)
        # Wait for assistant message_start custom entry
        deadline = time.monotonic() + 8
        entries = []
        while time.monotonic() < deadline:
            entries = host.jsonl()
            if any(entry.get("customType") == "pi-prompt.pastes" for entry in entries):
                break
            time.sleep(0.05)
        paste_entries = [entry for entry in entries if entry.get("customType") == "pi-prompt.pastes"]
        assert paste_entries, json.dumps(entries[-5:], ensure_ascii=False)
        data = paste_entries[0]["data"]
        assert data["version"] == 1 and len(data["files"]) == 1, data
        file_item = data["files"][0]
        assert file_item["reference"] == draft.strip(), (file_item["reference"], draft)
        path = Path(file_item["path"])
        assert path.is_file() and path.read_text() == lines, path
        assert oct(path.stat().st_mode & 0o777) == "0o600", oct(path.stat().st_mode & 0o777)
        result["cases"].append({"name": "local-file", "ok": True, "draft": draft, "file": str(path), "entry": data})
    finally:
        host.close()
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
