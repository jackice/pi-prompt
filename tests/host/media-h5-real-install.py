#!/usr/bin/env python3
"""H5 真实隔离依赖安装：npm install 两个候选 tarball 后跑联合真实宿主。"""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile

if not __debug__:
    raise RuntimeError("禁止 Python -O 跳过验收")

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SOURCES_ROOT = ROOT.parent / "pi-sources"
spec = importlib.util.spec_from_file_location("h5_installed", HERE / "media-h5-installed.py")
installed = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installed)


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pi", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = {"scope": "H5 actual npm-installed tarballs joint Pi host", "status": "FAIL"}
    with tempfile.TemporaryDirectory(prefix="pi-h5real-", dir="/tmp") as temporary:
        root = Path(temporary)
        packs = root / "packs"
        packs.mkdir()
        subprocess.run(["pnpm", "build"], cwd=SOURCES_ROOT, check=True, capture_output=True, text=True)
        subprocess.run(["npm", "pack", "--pack-destination", str(packs), "--ignore-scripts"], cwd=ROOT, check=True,
                       capture_output=True, text=True)
        subprocess.run(["npm", "pack", "--pack-destination", str(packs), "--ignore-scripts"], cwd=SOURCES_ROOT, check=True,
                       capture_output=True, text=True)
        tarballs = sorted(packs.glob("*.tgz"))
        prompt_tgz = next(path for path in tarballs if "pi-prompt" in path.name)
        sources_tgz = next(path for path in tarballs if "pi-sources" in path.name)
        prefix = root / "prefix"
        prefix.mkdir()
        run = subprocess.run(
            ["npm", "install", "--prefix", str(prefix), "--ignore-scripts", "--no-audit", "--no-fund",
             str(prompt_tgz), str(sources_tgz)],
            capture_output=True, text=True, timeout=90,
        )
        assert run.returncode == 0, ("npm install failed", run.stderr[-1000:])
        prompt_pkg = prefix / "node_modules" / "@jackice" / "pi-prompt"
        sources_pkg = prefix / "node_modules" / "@jackice" / "pi-sources"
        prompt_entry = prompt_pkg / "index.ts"
        sources_entry = sources_pkg / "dist" / "index.js"
        assert prompt_entry.exists() and sources_entry.exists(), "missing installed entries"
        assert prompt_pkg / "node_modules" / "@jackice" / "pi-ui" and sources_pkg / "node_modules" / "@jackice" / "pi-ui", "dependencies not isolated"
        result["packages"] = {
            "prompt": {
                "tarballSha256": sha(prompt_tgz),
                "version": json.loads((prompt_pkg / "package.json").read_text())["version"],
                "entryMatchesWorktree": sha(prompt_entry) == sha(ROOT / "index.ts"),
            },
            "sources": {
                "tarballSha256": sha(sources_tgz),
                "version": json.loads((sources_pkg / "package.json").read_text())["version"],
                "entryMatchesWorktree": sha(sources_entry) == sha(SOURCES_ROOT / "dist" / "index.js"),
            },
        }
        cases = root / "cases"
        cases.mkdir()
        result["scenarios"] = [
            installed.run_case(args.pi, cases, prompt_entry, sources_entry, False, "prompt-first"),
            installed.run_case(args.pi, cases, prompt_entry, sources_entry, True, "sources-first"),
        ]
        result["status"] = "PASS"
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
