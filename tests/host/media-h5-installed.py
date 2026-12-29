#!/usr/bin/env python3
"""H5 隔离候选包联合验证：同时解包 Prompt/Sources tarball 并跑真实宿主两种加载顺序。"""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile

if not __debug__:
    raise RuntimeError("禁止 Python -O 跳过验收")

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SOURCES_ROOT = ROOT.parent / "pi-sources"
spec = importlib.util.spec_from_file_location("h5_installed_host", HERE / "media-h4-text.py")
existing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(existing)
rows = existing.rows


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def prepare_package(repo: Path, package_name: str, work: Path, node_modules_link: Path) -> tuple[Path, str, dict]:
    subprocess.run(["npm", "pack", "--pack-destination", str(work), "--ignore-scripts"], cwd=repo, check=True,
                   capture_output=True, text=True)
    tarballs = sorted(work.glob("*.tgz"))
    assert tarballs, f"no tarball for {repo.name}"
    tarball = tarballs[-1]
    target = work / package_name
    target.mkdir(parents=True)
    with tarfile.open(tarball, "r:gz") as archive:
        members = archive.getmembers()
        for member in members:
            parts = Path(member.name).parts
            if parts and parts[0] == "package":
                member.name = str(Path(*parts[1:])) if len(parts) > 1 else "."
                if member.name == ".":
                    continue
            archive.extract(member, target)
    (target / "node_modules").symlink_to(node_modules_link, target_is_directory=True)
    files = {
        "package.json": sha(target / "package.json"),
    }
    for relative in ("index.ts", "dist/index.js"):
        candidate = target / relative
        if candidate.exists():
            files[relative] = sha(candidate)
    return target, sha(tarball), files


def run_case(pi: str, root: Path, prompt_entry: Path, sources_entry: Path, sources_before: bool, label: str):
    case_root = root / label
    case_root.mkdir(parents=True, exist_ok=True)
    host = existing.Host(
        pi,
        case_root / "host",
        prompt_entry=prompt_entry,
        sources_entry=sources_entry,
        sources_before=sources_before,
    )
    try:
        host.command("add " + json.dumps(str(host.files[0]), ensure_ascii=False))
        host.screen_until(lambda text: "2×2" in text, "附件未准备完成")
        mark = host.mark()
        host.tmux("send-keys", "-l", "H5_INSTALLED")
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
        assert meta["userEntryId"] == users[0]["id"]
        assert meta["attachments"][0]["imageSha256"] == existing.digest(host.a)["sha256"]
        host.screen_until(lambda text: "1 attached" in text and "Sources 1" in text, "Sources HUD 未显示 attached")
        host.tmux("send-keys", "-l", "/sources status")
        host.tmux("send-keys", "Enter")
        host.screen_until(lambda text: "Attached: 1" in text, "Sources status 未显示 Attached: 1")
        return {
            "name": label, "status": "PASS", "counts": counts, "metadata": meta,
            "hudAttached": True, "sourcesStatusAttached": True,
        }
    finally:
        host.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pi", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = {"scope": "H5 isolated tarballs joint Pi host", "status": "FAIL", "scenarios": []}
    with tempfile.TemporaryDirectory(prefix="pi-h5i-", dir="/tmp") as temporary:
        root = Path(temporary)
        packs = root / "packs"
        packs.mkdir(parents=True)
        subprocess.run(["pnpm", "build"], cwd=SOURCES_ROOT, check=True, capture_output=True, text=True)
        sources_pack = root / "sources-pack"
        prompt_pack = root / "prompt-pack"
        sources_pack.mkdir()
        prompt_pack.mkdir()
        sources_dir, sources_tar_sha, sources_files = prepare_package(
            SOURCES_ROOT, "pi-sources", sources_pack, SOURCES_ROOT / "node_modules")
        # prepare_package extracts flat under work; normalize expected target path
        sources_target = next(path for path in sources_pack.iterdir() if path.is_dir())
        prompt_dir, prompt_tar_sha, prompt_files = prepare_package(
            ROOT, "pi-prompt", prompt_pack, ROOT / "node_modules")
        prompt_target = next(path for path in prompt_pack.iterdir() if path.is_dir())
        sources_entry = sources_target / "dist" / "index.js"
        prompt_entry = prompt_target / "index.ts"
        assert sources_entry.exists() and prompt_entry.exists(), "missing installed entries"
        result["packages"] = {
            "prompt": {"tarballSha256": prompt_tar_sha, "files": prompt_files},
            "sources": {"tarballSha256": sources_tar_sha, "files": sources_files},
        }
        cases = root / "cases"
        cases.mkdir()
        result["scenarios"].append(run_case(args.pi, cases, prompt_entry, sources_entry, False, "prompt-first"))
        result["scenarios"].append(run_case(args.pi, cases, prompt_entry, sources_entry, True, "sources-first"))
    result["status"] = "PASS" if all(item["status"] == "PASS" for item in result["scenarios"]) else "FAIL"
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["status"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
