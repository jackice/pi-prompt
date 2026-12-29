#!/usr/bin/env python3
"""H5 重启恢复：真实 Pi 提交 H3 metadata 后，用同一 session 文件重启并验证 Sources。"""
import argparse
import importlib.util
import json
from pathlib import Path
import sys
import tempfile

if not __debug__:
    raise RuntimeError("禁止 Python -O 跳过验收")

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("h5_reopen_host", HERE / "media-h4-text.py")
existing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(existing)
rows = existing.rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pi", required=True)
    parser.add_argument("--sources-entry", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    sources_entry = args.sources_entry.resolve()
    assert sources_entry.exists(), f"missing sources entry: {sources_entry}"
    result = {"scope": "H5 reopen H3 metadata + Sources projection", "status": "FAIL"}
    with tempfile.TemporaryDirectory(prefix="pi-h5r-", dir="/tmp") as temporary:
        root = Path(temporary)
        (root / "first").mkdir(parents=True, exist_ok=True)
        (root / "reopen").mkdir(parents=True, exist_ok=True)
        first = None
        reopened = None
        try:
            first = existing.Host(args.pi, root / "first" / "host", sources_entry=sources_entry)
            first.command("add " + json.dumps(str(first.files[0]), ensure_ascii=False))
            first.screen_until(lambda text: "2×2" in text, "附件未准备完成")
            mark = first.mark()
            first.tmux("send-keys", "-l", "H5_REOPEN")
            first.tmux("send-keys", "Enter")
            first.wait_event("settled", mark[0], lambda row: row.get("event") == "settled")
            first.barrier()
            session_files = sorted(first.sessions.rglob("*.jsonl"))
            assert session_files, "missing session jsonl"
            session_file = session_files[0]
            before_entries = rows(session_file)
            users = [row for row in before_entries if row.get("type") == "message" and row.get("message", {}).get("role") == "user"]
            customs = [row for row in before_entries if row.get("type") == "custom" and row.get("customType") == "pi-prompt.attachments"]
            assert len(users) == 1 and len(customs) == 1, "pre-restart persisted counts"
            first.close()
            first = None

            reopened = existing.Host(args.pi, root / "reopen" / "host", sources_entry=sources_entry, session_file=session_file)
            screen = reopened.screen_until(
                lambda text: "1 attached" in text and "Sources 1" in text,
                "重启后 Sources HUD 未恢复 attached",
            )
            reopened.tmux("send-keys", "-l", "/sources status")
            reopened.tmux("send-keys", "Enter")
            status_screen = reopened.screen_until(lambda text: "Attached: 1" in text, "重启后 Sources status 未显示 Attached: 1")
            after_entries = rows(session_file)
            users_after = [row for row in after_entries if row.get("type") == "message" and row.get("message", {}).get("role") == "user"]
            customs_after = [row for row in after_entries if row.get("type") == "custom" and row.get("customType") == "pi-prompt.attachments"]
            assert len(users_after) == 1 and len(customs_after) == 1, "restart duplicated entries"
            result.update(
                status="PASS",
                sessionFile=session_file.name,
                preRestart={"users": len(users), "metadata": len(customs)},
                postRestart={"users": len(users_after), "metadata": len(customs_after)},
                hudAttached=True,
                sourcesStatusAttached=True,
                screenSnippet=screen[-1000:],
                statusSnippet=status_screen[-1000:],
            )
        except Exception as error:
            result["error"] = type(error).__name__ + ": " + str(error)[:500]
            if reopened is not None:
                result["screen"] = reopened.screen()
            elif first is not None:
                result["screen"] = first.screen()
            raise
        finally:
            if first is not None:
                first.close()
            if reopened is not None:
                reopened.close()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({key: value for key, value in result.items() if key not in ("screenSnippet", "statusSnippet")}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
