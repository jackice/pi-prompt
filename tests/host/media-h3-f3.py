#!/usr/bin/env python3
"""H3 生产 metadata 写入与 F3 同轮/下一轮共存真实宿主验证。"""
import argparse
import base64
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import zlib

if not __debug__:
    raise RuntimeError("禁止 Python -O 跳过验收")

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
FIXTURE = HERE / "media-h3-f3.ts"
spec = importlib.util.spec_from_file_location("media_f3_terminal", HERE.parent / "pty/composer-predictions.py")
terminal = importlib.util.module_from_spec(spec)
spec.loader.exec_module(terminal)


def png(seed: int) -> bytes:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    pixels = b"".join(b"\0" + bytes((seed, 10, 240, 40, seed, 100)) for _ in range(2))
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", 2, 2, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(pixels))
        + chunk(b"IEND", b"")
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists():
        parser.error("输出已存在；必须使用唯一文件名")
    started = time.monotonic()
    pi_bin = shutil.which("pi")
    version = subprocess.run([pi_bin, "--version"], capture_output=True, text=True, timeout=10).stdout.strip()
    if version != "1.9.1":
        raise RuntimeError(f"需要 Pi 1.9.1，实际 {version!r}")
    report = {
        "scope": "production H3 message_start metadata + F3 same-turn/next-turn coexistence",
        "hostVersion": version,
        "status": "FAIL",
        "startedAt": datetime.now(timezone.utc).isoformat(),
        "scriptSha256": {str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest()
                         for path in (Path(__file__).resolve(), FIXTURE)},
    }
    with tempfile.TemporaryDirectory(prefix="pi-h3-f3-", dir="/tmp") as temporary:
        case = Path(temporary)
        agent = case / "agent"
        sessions = case / "sessions"
        for directory in (agent, sessions):
            directory.mkdir(parents=True)
        (agent / "settings.json").write_text(json.dumps({"quietStartup": True, "radiusIntroShown": True}))
        (agent / "pi-prompt.json").write_text(json.dumps({
            "attachments": {"enabled": True},
            "composerPredictions": {"enabled": True},
            "sessionTitle": {"autoName": False},
            "git": {"enabled": False},
        }))
        image_path = case / "shot.png"
        image = png(20)
        image_path.write_bytes(image)
        log = case / "events.jsonl"
        env = dict(
            PATH=os.environ["PATH"], HOME=str(case), PI_CODING_AGENT_DIR=str(agent), TERM="xterm-256color",
            PI_TELEMETRY="0", MEDIA_H3_F3_LOG=str(log),
        )
        command = [
            shutil.which("pi"), "--offline", "--no-mcp", "--no-approve", "-nc", "-ne",
            "--no-skills", "--no-prompt-templates", "--no-tools",
            "-e", str(FIXTURE), "--provider", "media-h3-f3", "--model", "local",
            "--session-dir", str(sessions),
        ]
        process = terminal.Terminal(command, case, env, log, 120)
        try:
            process.event("ready")
            process.screen(lambda text: "╰─" in text or "❯" in text or "> " in text, "原生输入框就绪")
            paste = "\x1b[200~" + json.dumps(str(image_path), ensure_ascii=False) + "\x1b[201~"
            process.send(paste.encode())
            process.screen(lambda text: "▧ #1" in text and "2×2" in text, "附件未准备完成")
            offset = len(terminal.records(log))
            process.send(b"H3_F3_IMAGE")
            process.screen(lambda text: "H3_F3_IMAGE" in text, "正文未进入编辑器")
            process.send(b"\r")
            settled1 = process.event("settled", lambda row: row["turn"] == 1, offset)
            prediction1 = process.event("prediction-request", lambda row: row["turn"] == 1, offset)
            events = terminal.records(log)
            main_requests = [row for row in events if row["event"] == "main-request"]
            assert len(main_requests) == 1, "first main request count"
            assert main_requests[0]["users"] == [{"text": "H3_F3_IMAGE", "imageCount": 1}], "first payload mismatch"
            assert len([row for row in events if row["event"] == "prediction-request"]) == 1, "first prediction count"
            assert prediction1["assistant"], "prediction assistant anchor missing"
            session_files = list(sessions.rglob("*.jsonl"))
            assert session_files, "missing session file"
            disk = [json.loads(line) for path in session_files for line in path.read_text().splitlines() if line]
            users = [row for row in disk if row.get("type") == "message" and row.get("message", {}).get("role") == "user"]
            customs = [row for row in disk if row.get("type") == "custom" and row.get("customType") == "pi-prompt.attachments"]
            assert len(users) == 1 and len(customs) == 1, "user/metadata counts"
            expected_sha = hashlib.sha256(image).hexdigest()
            assert customs[0]["data"]["userEntryId"] == users[0]["id"], "metadata binding"
            assert customs[0]["data"]["attachments"][0]["imageSha256"] == expected_sha, "metadata hash"
            assert any(entry.get("type") == "custom" and entry.get("customType") == "pi-prompt.attachments"
                       for entry in settled1["branch"]), "metadata missing from settled branch"
            time.sleep(10.2)
            offset2 = len(terminal.records(log))
            process.send(b"H3_F3_NEXT")
            process.screen(lambda text: "H3_F3_NEXT" in text, "第二轮正文未进入编辑器")
            process.send(b"\r")
            settled2 = process.event("settled", lambda row: row["turn"] == 2, offset2)
            prediction2 = process.event("prediction-request", lambda row: row["turn"] == 2, offset2)
            events = terminal.records(log)
            assert sum(row["event"] == "main-request" for row in events) == 2, "second main request count"
            assert sum(row["event"] == "prediction-request" for row in events) == 2, "next-turn prediction recovery"
            disk2 = [json.loads(line) for path in session_files for line in path.read_text().splitlines() if line]
            assert sum(1 for row in disk2 if row.get("customType") == "pi-prompt.attachments") == 1, "metadata duplicated"
            report.update(
                status="PASS",
                firstTurn={"main": main_requests[0], "prediction": prediction1, "settledLeaf": settled1["leaf"]},
                nextTurn={"prediction": prediction2, "settledLeaf": settled2["leaf"]},
                metadataCount=1,
                nextNormalTurnRecovered=True,
            )
        except Exception as error:
            report["error"] = type(error).__name__ + ": " + str(error)[:500]
            report["terminalTail"] = bytes(process.raw[-4000:]).decode(errors="replace")
            raise
        finally:
            report["events"] = terminal.records(log)
            report["elapsedSeconds"] = round(time.monotonic() - started, 3)
            process.close()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({key: value for key, value in report.items() if key != "events"}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
