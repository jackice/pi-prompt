#!/usr/bin/env python3
"""H5 实际安装扩展组合：生产 Prompt + Sources + 实际 Workflow，两种加载顺序。"""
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
spec = importlib.util.spec_from_file_location("h5_wf_host", HERE / "media-h4-text.py")
existing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(existing)
rows = existing.rows


def run_case(pi, root, prompt_entry, sources_entry, workflow_entry, workflow_first):
    root.mkdir(parents=True, exist_ok=True)
    if workflow_first:
        host = existing.Host(
            pi, root / "host", prompt_entry=prompt_entry, sources_entry=sources_entry,
            pre_extensions=(workflow_entry,),
        )
    else:
        host = existing.Host(
            pi, root / "host", prompt_entry=prompt_entry, sources_entry=sources_entry,
            extra_extensions=(workflow_entry,),
        )
    try:
        host.command("add " + json.dumps(str(host.files[0]), ensure_ascii=False))
        host.screen_until(lambda text: "2×2" in text, "附件未准备完成")
        mark = host.mark()
        host.tmux("send-keys", "-l", "H5_WORKFLOW")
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
        meta = customs[0]["data"]
        expected_sha = existing.digest(host.a)["sha256"]
        assert meta["userEntryId"] == users[0]["id"] and meta["attachments"][0]["imageSha256"] == expected_sha
        trace_events = rows(host.trace)[mark[0]:]
        provider = [row for row in trace_events if row.get("event") == "provider"]
        assert len(provider) == 1
        assert provider[0]["latest"]["text"] == "H5_WORKFLOW"
        assert len(provider[0]["latest"]["images"]) == 1
        assert provider[0]["latest"]["images"][0]["sha256"] == expected_sha
        host.screen_until(lambda text: "1 attached" in text and "Sources 1" in text, "Sources HUD 未显示 attached")
        host.tmux("send-keys", "-l", "/sources status")
        host.tmux("send-keys", "Enter")
        host.screen_until(lambda text: "Attached: 1" in text, "Sources status 未显示 Attached: 1")
        return {
            "name": "workflow-first" if workflow_first else "workflow-after-prompt",
            "status": "PASS",
            "counts": counts,
            "metadata": meta,
            "provider": provider[0]["latest"],
            "hudAttached": True,
            "sourcesStatusAttached": True,
        }
    finally:
        host.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pi", required=True)
    parser.add_argument("--sources-entry", type=Path, required=True)
    parser.add_argument("--workflow-entry", type=Path,
                        default=Path("/Users/jackice/.pi/agent/npm/node_modules/@jackice/pi-workflow/bundle/index.js"))
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    sources_entry = args.sources_entry.resolve()
    workflow_entry = args.workflow_entry.resolve()
    assert sources_entry.exists() and workflow_entry.exists(), "missing installed extension entry"
    # Use repository Prompt entry to avoid requiring an installed prompt tarball for this extension combo check.
    prompt_entry = Path(__file__).resolve().parents[2] / "index.ts"
    result = {
        "scope": "H5 actual Workflow extension combination",
        "workflow": {"path": str(workflow_entry), "version": json.loads((workflow_entry.parent.parent / "package.json").read_text()).get("version")},
        "status": "FAIL",
        "scenarios": [],
    }
    with tempfile.TemporaryDirectory(prefix="pi-h5wf-", dir="/tmp") as temporary:
        root = Path(temporary) / "cases"
        root.mkdir()
        result["scenarios"].append(run_case(args.pi, root / "wf-first", prompt_entry, sources_entry, workflow_entry, True))
        result["scenarios"].append(run_case(args.pi, root / "wf-after", prompt_entry, sources_entry, workflow_entry, False))
    result["status"] = "PASS"
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
