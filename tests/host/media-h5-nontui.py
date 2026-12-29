#!/usr/bin/env python3
"""H5 非 TUI 回归：真实 Pi text/json 模式加载生产 Prompt + Sources。"""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

if not __debug__:
    raise RuntimeError("禁止 Python -O 跳过验收")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pi", default=shutil.which("pi") or "pi")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[2]
    sources = root.parent / "pi-sources" / "dist" / "index.js"
    assert sources.exists(), f"missing sources dist: {sources}"
    image = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII="
    native = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGNgYPgPhCAEJAAa8wP9N/j2EgAAAABJRU5ErkJggg=="
    result = {"scope": "H5 non-TUI text/json", "status": "FAIL", "modes": {}}
    with tempfile.TemporaryDirectory(prefix="pi-h5-nontui-", dir="/tmp") as temporary:
        work = Path(temporary)
        agent, sessions = work / "agent", work / "sessions"
        agent.mkdir()
        sessions.mkdir()
        (agent / "pi-prompt.json").write_text(json.dumps({
            "attachments": {"enabled": True},
            "sessionTitle": {"autoName": False},
            "composerPredictions": {"enabled": False},
            "git": {"enabled": False},
        }))
        (agent / "pi-sources.json").write_text("{}")
        env = dict(
            PATH=os.environ["PATH"], HOME=str(work), TERM="xterm-256color",
            PI_CODING_AGENT_DIR=str(agent), PI_TELEMETRY="0",
            MEDIA_H4_LOG=str(work / "events.jsonl"), MEDIA_H4_RELEASE=str(work / "release"),
            MEDIA_H4_IMAGE=image, MEDIA_H4_NATIVE=native,
        )
        common = [
            args.pi, "--offline", "--no-mcp", "--no-approve", "-nc", "-ne",
            "--no-skills", "--no-prompt-templates", "--no-tools",
            "--agent-dir", str(agent), "--session-dir", str(sessions),
            "-e", str(root / "tests/host/media-h4-text.ts"),
            "-e", str(root / "index.ts"),
            "-e", str(sources),
            "--provider", "media-h4-fixture", "--model", "local",
        ]
        text = subprocess.run([*common, "-p", "H5_TEXT_MODE"], cwd=root, env=env, capture_output=True, text=True, timeout=60)
        assert text.returncode == 0 and text.stdout.strip() == "H4_DONE", ("text mode", text.returncode, text.stdout, text.stderr)
        result["modes"]["text"] = {"exit": text.returncode, "output": text.stdout.strip(), "stderr": text.stderr.strip()}
        json_run = subprocess.run([*common, "--mode", "json", "-p", "H5_JSON_MODE"], cwd=root, env=env, capture_output=True, text=True, timeout=60)
        assert json_run.returncode == 0, ("json mode", json_run.returncode, json_run.stderr)
        rows = [json.loads(line) for line in json_run.stdout.splitlines() if line.strip()]
        assert rows and all(isinstance(row, dict) for row in rows) and any(row.get("type") == "agent_end" for row in rows), "json stream invalid"
        result["modes"]["json"] = {
            "exit": json_run.returncode,
            "rows": len(rows),
            "types": sorted({row.get("type") for row in rows if isinstance(row.get("type"), str)}),
            "stderr": json_run.stderr.strip(),
        }
        result["status"] = "PASS"
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
