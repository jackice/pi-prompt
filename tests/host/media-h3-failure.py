#!/usr/bin/env python3
"""H3 真实宿主 appendEntry 写失败：发送不重试、无 metadata、诊断提示、附件清理。"""
import argparse
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time

if not __debug__:
    raise RuntimeError("禁止 Python -O 跳过验收")

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("h3_fail_host", HERE / "media-h4-text.py")
existing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(existing)
rows = existing.rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pi", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    version = subprocess.run([args.pi, "--version"], capture_output=True, text=True, timeout=10).stdout.strip()
    assert version == "1.9.1", ("需要 Pi 1.9.1", version)
    result = {"scope": "H3 production appendEntry failure isolation", "hostVersion": version, "status": "FAIL"}
    with tempfile.TemporaryDirectory(prefix="pi-h3-fail-", dir="/tmp") as temporary:
        host = existing.Host(
            args.pi,
            Path(temporary) / "host",
            pre_extensions=(HERE / "media-h3-append-fail.ts",),
            extra_env={"MEDIA_H3_APPEND_FAIL": "1"},
        )
        try:
            host.command("add " + json.dumps(str(host.files[0]), ensure_ascii=False))
            host.screen_until(lambda text: "2×2" in text, "附件未准备完成")
            mark = host.mark()
            host.tmux("send-keys", "-l", "H3_WRITE_FAIL")
            host.tmux("send-keys", "Enter")
            host.wait_event("settled", mark[0], lambda row: row.get("event") == "settled")
            host.barrier()
            screen = host.screen()
            assert "来源记录写入失败" in screen, "missing write failure warning"
            assert "不会重发" in screen, "missing no-resend warning"
            counts = host.counts()
            assert counts == {"provider": 1, "user": 1, "disk": 1}, ("failure counts", counts)
            session_files = sorted(host.sessions.rglob("*.jsonl"))
            entries = []
            for path in session_files:
                entries.extend(rows(path))
            users = [row for row in entries if row.get("type") == "message" and row.get("message", {}).get("role") == "user"]
            customs = [row for row in entries if row.get("type") == "custom" and row.get("customType") == "pi-prompt.attachments"]
            assert len(users) == 1 and len(customs) == 0, ("persisted counts", len(users), len(customs))
            host.command("list")
            assert "当前没有附件" in host.screen(), "attachment not cleared after confirmed send"
            result.update(
                status="PASS",
                warningObserved=True,
                noResend=True,
                counts=counts,
                userCount=len(users),
                metadataCount=len(customs),
                attachmentCleared=True,
            )
        except Exception as error:
            result["error"] = str(error)[:500]
            raise
        finally:
            result["events"] = json.loads(json.dumps(rows(host.trace)).replace(str(host.work), "<workspace>"))
            host.close()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({key: value for key, value in result.items() if key != "events"}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
