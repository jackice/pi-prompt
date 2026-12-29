#!/usr/bin/env python3
"""H5 联合路径：生产 Prompt H3 metadata 写入 + 生产 Sources 投影/HUD。"""
import argparse
import importlib.util
import json
from pathlib import Path
import shutil
import sys
import tempfile

if not __debug__:
    raise RuntimeError("禁止 Python -O 跳过验收")

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("h5_host", HERE / "media-h4-text.py")
existing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(existing)
rows = existing.rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pi", required=True)
    parser.add_argument("--sources-entry", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--sources-before", action="store_true")
    args = parser.parse_args()
    sources_entry = args.sources_entry.resolve()
    assert sources_entry.exists(), f"missing sources entry: {sources_entry}"
    order = "sources-first" if args.sources_before else "prompt-first"
    result = {"scope": "H5 joint H3 metadata + Sources projection", "order": order, "status": "FAIL"}
    with tempfile.TemporaryDirectory(prefix="pi-h5-", dir="/tmp") as temporary:
        root = Path(temporary) / "case"
        root.mkdir(parents=True)
        host = existing.Host(args.pi, root / "host", sources_entry=sources_entry, sources_before=args.sources_before)
        try:
            host.command("add " + json.dumps(str(host.files[0]), ensure_ascii=False))
            host.screen_until(lambda text: "2×2" in text, "附件未准备完成")
            mark = host.mark()
            host.tmux("send-keys", "-l", "H5_JOINT")
            host.tmux("send-keys", "Enter")
            host.wait_event("settled", mark[0], lambda row: row.get("event") == "settled")
            host.barrier()
            counts = host.counts()
            assert counts == {"provider": 1, "user": 1, "disk": 1}, ("counts", counts)
            session_files = sorted(host.sessions.rglob("*.jsonl"))
            entries = [row for path in session_files for row in rows(path)]
            users = [row for row in entries if row.get("type") == "message" and row.get("message", {}).get("role") == "user"]
            customs = [row for row in entries if row.get("type") == "custom" and row.get("customType") == "pi-prompt.attachments"]
            assert len(users) == 1 and len(customs) == 1, "user/metadata counts"
            expected_sha = existing.digest(host.a)["sha256"]
            meta = customs[0]["data"]
            assert meta["userEntryId"] == users[0]["id"] and meta["attachments"][0]["imageSha256"] == expected_sha
            screen = host.screen_until(lambda text: "1 attached" in text and "Sources 1" in text, "Sources HUD 未显示 attached 计数")
            host.tmux("send-keys", "-l", "/sources status")
            host.tmux("send-keys", "Enter")
            status_screen = host.screen_until(lambda text: "Attached: 1" in text, "Sources status 未显示 Attached: 1")
            result.update(
                status="PASS",
                counts=counts,
                metadata=meta,
                hudAttached=True,
                sourcesStatusAttached=True,
                screenSnippet=screen[-1200:],
                statusSnippet=status_screen[-1200:],
            )
        except Exception as error:
            result["error"] = type(error).__name__ + ": " + str(error)[:500]
            if "host" in locals():
                result["screen"] = host.screen()
            raise
        finally:
            if "host" in locals():
                result["events"] = json.loads(json.dumps(rows(host.trace)).replace(str(host.work), "<workspace>"))
                host.close()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({key: value for key, value in result.items() if key not in ("events", "screenSnippet", "statusSnippet")}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
