#!/usr/bin/env python3
"""真实 Pi 宿主准备授权视频期间的离散 RSS/线程/媒体子进程观测。

不保存用户路径、截图或终端原始字节；只记录进程资源下界与时间。
"""
import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time

if not __debug__:
    raise RuntimeError("禁止 Python -O 跳过验收")

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


GRAPHICS = load_module("graphics_host_resources", HERE / "media-graphics.py")
LATENCY = load_module("latency_host_resources", HERE / "media-video-latency.py")
PAIR = load_module("pair_host_resources", ROOT / "scripts/media-h1-pair.py")
RSS_BUDGET = 768 * 1024 * 1024
THREAD_BUDGET = 64
CHILD_BUDGET = 3


def sha(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pi-bin", default="/Users/jackice/.bun/bin/pi")
    parser.add_argument("--entry", type=Path, default=ROOT / "index.ts")
    parser.add_argument("--video", type=Path, required=True)
    parser.add_argument("--iterations", type=int, default=20)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if not (1 <= args.iterations <= 20):
        parser.error("--iterations 必须在 1 至 20 之间")
    args.output = args.output.resolve()
    if args.output.exists():
        parser.error("输出已存在，禁止覆盖")
    args.entry = args.entry.resolve(strict=True)
    args.video = args.video.resolve(strict=True)
    if not args.video.is_file():
        parser.error("视频不存在")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    link_dir = Path(tempfile.mkdtemp(prefix="pi-media-h1-resource-link-"))
    link = link_dir / "authorized.mp4"
    os.symlink(args.video, link)
    run = None
    try:
        run = GRAPHICS.Run(args.pi_bin, args.output, args.entry)
        run.video = link
        host = run.host("video-host-resources-regular", "regular")
        ready_row = next(row for row in host.rows() if row["event"] == "ready")
        host_pid = int(ready_row["pid"])
        samples = []
        for index in range(args.iterations):
            if index > 0:
                offset = len(host.rows())
                host.send("/new")
                host.wait_event("ready", offset)
                time.sleep(0.05)
            stop = threading.Event()
            observations = []

            def monitor():
                while not stop.wait(0.025):
                    tree = PAIR.run_ps_tree(host_pid)
                    if tree and tree.get("present"):
                        observations.append(tree)

            thread = threading.Thread(target=monitor, daemon=True)
            thread.start()
            started = time.monotonic()
            run.tmux("send-keys", "-t", host.target, "-l", "\x1b[200~" + json.dumps(str(link)) + "\x1b[201~")
            deadline = started + 12.0
            while time.monotonic() < deadline:
                if LATENCY.ready_in_screen(host.screen()):
                    break
                time.sleep(0.008)
            stop.set()
            thread.join(timeout=5)
            elapsed_ms = (time.monotonic() - started) * 1000
            if not observations:
                raise AssertionError("未取得真实宿主资源样本")
            samples.append({
                "iteration": index,
                "elapsedMs": elapsed_ms,
                "sampleCount": len(observations),
                "peakCombinedRssBytes": max(item["combinedRssBytes"] for item in observations),
                "peakWorkerRssBytes": max(item["workerRssBytes"] for item in observations),
                "peakDescendantRssBytes": max(item["descendantRssBytes"] for item in observations),
                "peakThreads": max(item["threads"] for item in observations),
                "peakMediaChildren": max(item["mediaChildren"] for item in observations),
            })
        peaks = {
            "peakCombinedRssBytes": max(item["peakCombinedRssBytes"] for item in samples),
            "peakWorkerRssBytes": max(item["peakWorkerRssBytes"] for item in samples),
            "peakDescendantRssBytes": max(item["peakDescendantRssBytes"] for item in samples),
            "peakThreads": max(item["peakThreads"] for item in samples),
            "peakMediaChildren": max(item["peakMediaChildren"] for item in samples),
        }
        budget_checks = {
            "rssWithin768MiB": peaks["peakCombinedRssBytes"] <= RSS_BUDGET,
            "threadsWithin64": peaks["peakThreads"] <= THREAD_BUDGET,
            "mediaChildrenWithin3": peaks["peakMediaChildren"] <= CHILD_BUDGET,
        }
        report = {
            "schemaVersion": 1,
            "status": "PASS" if all(budget_checks.values()) else "FAIL",
            "scope": "real Ghostty/tmux/official Pi host process tree resource observation during authorized video prepare; discrete lower bound; no user path/screenshot/raw bytes",
            "recordedAt": datetime.now(timezone.utc).isoformat(),
            "iterations": args.iterations,
            "entrySha256": sha(args.entry),
            "productionSourceSha256": {name: sha(args.entry.parent / "src/attachments" / name) for name in ("video.ts", "input.ts", "store.ts")},
            "driverScriptSha256": sha(Path(__file__).resolve()),
            "videoSha256": sha(args.video),
            "videoBytes": args.video.stat().st_size,
            "method": "25ms离散ps采样（下界）；父进程=真实Pi宿主进程，媒体后代仅ffmpeg/ffprobe计入；ps采样开销已记录为未单独剥离",
            "budgets": {"rssBytes": RSS_BUDGET, "threads": THREAD_BUDGET, "mediaChildren": CHILD_BUDGET},
            "peaks": peaks,
            "budgetChecks": budget_checks,
            "samples": samples,
            "limits": [
                "离散25ms采样是下界，不证明真实峰值",
                "不统计临时目录字节（已由配对驱动观测）",
                "仅POSIX当前环境；Windows/主动脱组后代不在本证据范围",
                "不保存用户路径、截图或终端原始字节",
            ],
            "h1FinalAcceptance": False,
        }
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        os.chmod(args.output, 0o600)
        print(json.dumps({"status": report["status"], "peaks": peaks, "budgetChecks": budget_checks}, ensure_ascii=False))
        return 0 if report["status"] == "PASS" else 1
    finally:
        if run is not None:
            run.close()
            shutil.rmtree(run.work, ignore_errors=True)
        shutil.rmtree(link_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
