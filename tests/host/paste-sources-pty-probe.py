#!/usr/bin/env python3
"""H4/H5 联合真实 PTY：Local file 提交后由 Pi read 读取，验证 pi-sources accessed 证据。"""
import importlib.util
import json
import re
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("paste_pty", HERE / "paste-pty-probe.py")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def main():
    host = MODULE.Host(sources=True)
    try:
        lines = "\n".join(f"line {index + 1}" for index in range(50))
        host.paste(lines)
        host.wait_menu(0)
        host.tmux("send-keys", "Down")
        host.enter()
        host.wait_menu_closed()
        draft = ""
        until = time.monotonic() + 6
        while time.monotonic() < until:
            draft = host.observe()
            if "[Local attachment: paste-" in draft:
                break
            time.sleep(0.05)
        assert "[Local attachment: paste-" in draft, draft
        host.submit(0)
        match = re.search(r'read path: "((?:\\.|[^"\\])*)"', draft)
        assert match, draft
        path = json.loads('"' + match.group(1) + '"')
        before = len(MODULE.rows(host.trace))
        host.tmux("send-keys", "-l", "/h0-read " + path)
        host.tmux("send-keys", "Enter")
        host.wait_event("tool_end", before, lambda row: row.get("toolName") == "read", timeout=12)
        host.wait_event("settled", before, timeout=12)
        entries = host.jsonl()
        tool_entries = [
            entry for entry in entries
            if entry.get("type") == "message" and entry.get("message", {}).get("role") == "toolResult"
        ]
        assert tool_entries, entries[-5:]
        details = tool_entries[-1]["message"].get("details", {})
        observations = details.get("pi-sources", {}).get("observations", [])
        assert any(
            item.get("kind") == "document"
            and item.get("evidence") == "accessed"
            and item.get("uri", "").startswith("file://")
            for item in observations
        ), observations
        assert any(entry.get("customType") == "pi-prompt.pastes" for entry in entries), entries[-5:]
        print(json.dumps({"toolDetails": details, "pasteEntry": [
            entry for entry in entries if entry.get("customType") == "pi-prompt.pastes"
        ]}, ensure_ascii=False, indent=2))
    finally:
        host.close()


if __name__ == "__main__":
    main()
