#!/usr/bin/env python3
"""授权慢例真实 Ghostty/tmux 首次可见配对测量。

不保存用户视频截图、终端原始字节或用户路径；截图只写入临时目录并在内存比较后立即删除。
"""
import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import shutil
import statistics
import subprocess
import sys
import tarfile
import tempfile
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


GRAPHICS = load_module("graphics_visible_pair", HERE / "media-graphics.py")
LATENCY = load_module("latency_visible_pair", HERE / "media-video-latency.py")
WIDGET = GRAPHICS.WIDGET


def sha(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def nearest_rank(values, percentile):
    if not values:
        return None
    ordered = sorted(values)
    rank = math.ceil(percentile / 100 * len(ordered))
    return ordered[min(max(rank, 1), len(ordered)) - 1]


def window_rectangle(title):
    swift = '''import CoreGraphics; import Foundation
let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String:Any]] ?? []
let matches = windows.filter { ($0[kCGWindowOwnerName as String] as? String) == "Ghostty" && ($0[kCGWindowName as String] as? String) == CommandLine.arguments.last! }
guard matches.count == 1, let bounds = matches[0][kCGWindowBounds as String] as? [String:Any] else { exit(2) }
print(["X","Y","Width","Height"].map { String(describing:bounds[$0]!) }.joined(separator:","))'''
    return subprocess.check_output(["swift", "-e", swift, title], text=True, timeout=8).strip()


def capture_scaled(rect, temp_dir):
    path = Path(temp_dir) / "screen-sample.png"
    started = time.monotonic()
    subprocess.run(["/usr/sbin/screencapture", "-x", "-R" + rect, str(path)], check=True, timeout=5)
    raw = subprocess.check_output([
        shutil.which("ffmpeg"), "-v", "error", "-i", str(path),
        "-vf", "scale=756:-1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
    ], timeout=5)
    path.unlink(missing_ok=True)
    return raw, started, time.monotonic()


def changed_pixels(base, current):
    if len(base) != len(current):
        return None
    count = 0
    for offset in range(0, len(base) - 2, 3):
        if abs(base[offset] - current[offset]) + abs(base[offset + 1] - current[offset + 1]) + abs(base[offset + 2] - current[offset + 2]) > 45:
            count += 1
    return count


def make_old_root(repo, commit):
    root = Path(tempfile.mkdtemp(prefix="pi-media-h1-old-full-"))
    archive = subprocess.run(["git", "-C", str(repo), "archive", commit], capture_output=True, timeout=30)
    if archive.returncode != 0:
        raise RuntimeError("无法导出旧版整包")
    with tarfile.open(fileobj=__import__("io").BytesIO(archive.stdout), mode="r:") as tar:
        tar.extractall(path=root, filter="data")
    os.symlink(repo / "node_modules", root / "node_modules")
    return root


def run_version(args, label, entry, work, video):
    run = GRAPHICS.Run(args.pi_bin, args.output, entry)
    run.video = video
    temp_dir = Path(tempfile.mkdtemp(prefix=f"visible-{label}-"))
    try:
        host = run.host(f"visible-{label}-regular", "regular")
        rect = window_rectangle(run.title)
        samples = []
        for index in range(args.iterations):
            if index > 0:
                offset = len(host.rows())
                host.send("/new")
                host.wait_event("ready", offset)
                time.sleep(0.05)
            start_offset = host.offset()
            t0 = time.monotonic()
            run.tmux("send-keys", "-t", host.target, "-l", "\x1b[200~" + json.dumps(str(video)) + "\x1b[201~")
            first_feedback = None
            ready = None
            upload = None
            visible = None
            visible_capture_start = None
            changed = None
            baseline = None
            baseline_capture_ms = None
            last_screen = ""
            deadline = t0 + 15.0
            while time.monotonic() < deadline:
                last_screen = host.screen()
                now = time.monotonic()
                if first_feedback is None and re.search(r"[▧▷] #1|准备中", last_screen):
                    first_feedback = now
                    if baseline is None:
                        baseline, base_start, base_end = capture_scaled(rect, temp_dir)
                        baseline_capture_ms = (base_end - base_start) * 1000
                if ready is None and LATENCY.ready_in_screen(last_screen):
                    ready = now
                if upload is None:
                    try:
                        ids = GRAPHICS.upload_ids(host.output(start_offset))
                    except Exception:
                        ids = set()
                    if ids:
                        upload = now
                if upload is not None and baseline is not None and visible is None:
                    current, cap_start, cap_end = capture_scaled(rect, temp_dir)
                    diff = changed_pixels(baseline, current)
                    if diff is not None and diff >= 2000:
                        visible = cap_end
                        visible_capture_start = cap_start
                        changed = diff
                if ready is not None and upload is not None and visible is not None:
                    break
                time.sleep(0.008)
            samples.append({
                "iteration": index,
                "firstFeedbackMs": (first_feedback - t0) * 1000 if first_feedback is not None else None,
                "readyMs": (ready - t0) * 1000 if ready is not None else None,
                "uploadObservedMs": (upload - t0) * 1000 if upload is not None else None,
                "firstVisibleCaptureStartMs": (visible_capture_start - t0) * 1000 if visible_capture_start is not None else None,
                "firstVisibleConfirmedMs": (visible - t0) * 1000 if visible is not None else None,
                "baselineCaptureMs": baseline_capture_ms,
                "changedPixels": changed,
            })
            if ready is None or upload is None or visible is None:
                raise AssertionError(json.dumps({"label": label, "iteration": index + 1, "firstFeedback": first_feedback, "ready": ready, "upload": upload, "visible": visible, "changed": changed, "baselineCaptureMs": baseline_capture_ms}))
        return samples
    finally:
        run.close()
        shutil.rmtree(run.work, ignore_errors=True)
        shutil.rmtree(temp_dir, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pi-bin", default="/Users/jackice/.bun/bin/pi")
    parser.add_argument("--video", type=Path, required=True)
    parser.add_argument("--old-commit", default="HEAD")
    parser.add_argument("--iterations", type=int, default=20)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if not (1 <= args.iterations <= 20):
        parser.error("--iterations 必须在 1 至 20 之间")
    args.output = args.output.resolve()
    if args.output.exists():
        parser.error("输出已存在，禁止覆盖")
    args.video = args.video.resolve(strict=True)
    if not args.video.is_file():
        parser.error("视频不存在")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    old_commit = subprocess.run(["git", "-C", str(ROOT), "rev-parse", args.old_commit], capture_output=True, text=True, check=True).stdout.strip()
    old_root = make_old_root(ROOT, old_commit)
    link_dir = Path(tempfile.mkdtemp(prefix="pi-media-h1-auth-link-"))
    link = link_dir / "authorized.mp4"
    os.symlink(args.video, link)
    try:
        candidate_samples = run_version(args, "candidate", ROOT / "index.ts", ROOT, link)
        old_samples = run_version(args, "old", old_root / "index.ts", old_root, link)
        def summarize(samples):
            vis = [s["firstVisibleConfirmedMs"] for s in samples]
            ready = [s["readyMs"] for s in samples]
            return {
                "count": len(samples),
                "firstVisibleP50Ms": nearest_rank(vis, 50),
                "firstVisibleP95Ms": nearest_rank(vis, 95),
                "readyP50Ms": nearest_rank(ready, 50),
                "readyP95Ms": nearest_rank(ready, 95),
            }
        candidate_summary = summarize(candidate_samples)
        old_summary = summarize(old_samples)
        median_reduction = (1 - candidate_summary["firstVisibleP50Ms"] / old_summary["firstVisibleP50Ms"]) if old_summary["firstVisibleP50Ms"] else None
        p95_no_regression = candidate_summary["firstVisibleP95Ms"] <= old_summary["firstVisibleP95Ms"] if old_summary["firstVisibleP95Ms"] is not None else False
        report = {
            "schemaVersion": 1,
            "status": "PASS" if (median_reduction is not None and median_reduction >= 0.5 and p95_no_regression) else "FAIL",
            "scope": "authorized slow-example real Ghostty/tmux first-visible paired measurement; no user screenshot or raw bytes saved; not full H1 acceptance",
            "recordedAt": datetime.now(timezone.utc).isoformat(),
            "iterations": args.iterations,
            "order": "candidate block then old block (sequential, not fully interleaved; recorded as limitation)",
            "oldCommit": old_commit,
            "candidateEntrySha256": sha(ROOT / "index.ts"),
            "candidateSourceSha256": {name: sha(ROOT / "src/attachments" / name) for name in ("video.ts", "input.ts", "store.ts")},
            "oldSourceSha256": {name: sha(old_root / "src/attachments" / name) for name in ("video.ts", "input.ts", "store.ts")},
            "driverScriptSha256": sha(Path(__file__).resolve()),
            "graphicsHarnessSha256": sha(HERE / "media-graphics.py"),
            "videoSha256": sha(args.video),
            "videoBytes": args.video.stat().st_size,
            "method": "screencapture window sample scaled to 756px width, ffmpeg rgb24 decode, compare with preparing baseline; threshold 2000 changed pixels; screenshot files deleted immediately; first visible latency includes screenshot capture overhead (~hundreds ms)",
            "candidate": {"summary": candidate_summary, "samples": candidate_samples},
            "old": {"summary": old_summary, "samples": old_samples},
            "comparison": {
                "firstVisibleMedianReductionPct": median_reduction * 100 if median_reduction is not None else None,
                "firstVisibleP95NoRegression": p95_no_regression,
                "threshold": "median reduction >= 50% and P95 not regress",
            },
            "limits": [
                "真实屏幕截图只在临时目录读取后删除，不保存用户截图或终端原始字节",
                "可见确认时间是截图完成的保守时间，包含 screencapture/ffmpeg 开销",
                "顺序执行 candidate 再 old，非逐样本交错；记录为限制",
                "只覆盖 regular 模式合成授权慢例；完整准备性能见 h1-authorized-pair-20-1798443092.json",
            ],
            "h1FinalAcceptance": False,
        }
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        os.chmod(args.output, 0o600)
        print(json.dumps({"status": report["status"], "comparison": report["comparison"], "candidate": candidate_summary, "old": old_summary}, ensure_ascii=False))
        return 0 if report["status"] == "PASS" else 1
    finally:
        shutil.rmtree(old_root, ignore_errors=True)
        shutil.rmtree(link_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
