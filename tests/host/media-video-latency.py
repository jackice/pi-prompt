#!/usr/bin/env python3
"""真实 Ghostty/tmux/Pi 视频准备期间的首次反馈与输入延迟观测。

使用合成视频，不保存截图、终端原始字节或用户媒体路径。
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
import sys
import time

if not __debug__:
    raise RuntimeError("禁止 Python -O 跳过验收")

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SPEC = importlib.util.spec_from_file_location("media_graphics_latency", HERE / "media-graphics.py")
GRAPHICS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GRAPHICS)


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


def ready_in_screen(screen: str) -> bool:
    lines = screen.splitlines()
    prompt = max((index for index, line in enumerate(lines) if line.startswith("φ >")), default=None)
    if prompt is None:
        return False
    block = []
    for line in reversed(lines[:prompt]):
        if not line.strip() and not block:
            continue
        if re.search(r"[╭╰│]|[▧▷] #\d+|准备中|准备失败|等待提交确认", line):
            block.append(line)
        else:
            break
    if any(state in "\n".join(block) for state in ("准备中", "准备失败", "等待提交确认")):
        return False
    return any(re.search(r"[▧▷] #\d+", line) for line in block)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pi-bin", default="/Users/jackice/.bun/bin/pi")
    parser.add_argument("--entry", type=Path, default=ROOT / "index.ts")
    parser.add_argument("--video", type=Path, default=Path("/tmp/pi-media-dp-fixtures/five_min.mp4"))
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
        parser.error("合成视频不存在")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    run = None
    started_at = datetime.now(timezone.utc).isoformat()
    try:
        run = GRAPHICS.Run(args.pi_bin, args.output, args.entry)
        run.video = args.video
        host = run.host("video-latency-regular", "regular")
        samples = []
        for index in range(args.iterations):
            if index > 0:
                offset = len(host.rows())
                host.send("/new")
                host.wait_event("ready", offset)
                time.sleep(0.05)
            t0 = time.monotonic()
            run.tmux("send-keys", "-t", host.target, "-l", "\x1b[200~" + json.dumps(str(args.video)) + "\x1b[201~")
            paste_done = time.monotonic()
            first_feedback = None
            key_sent = None
            key_echo = None
            ready = None
            deadline = t0 + 8.0
            last_screen = ""
            while time.monotonic() < deadline:
                last_screen = host.screen()
                now = time.monotonic()
                if first_feedback is None and re.search(r"[▧▷] #1|准备中", last_screen):
                    first_feedback = now
                    # 只有观察到准备反馈后才注入按键，真正测量准备持续期间的输入延迟。
                    run.tmux("send-keys", "-t", host.target, "-l", "z")
                    key_sent = time.monotonic()
                if key_sent is not None and key_echo is None:
                    for line in last_screen.splitlines():
                        if "z" in line and ("#1" in line or "准备中" in line or line.startswith("╰─")):
                            key_echo = now
                            break
                if ready is None and ready_in_screen(last_screen):
                    ready = now
                if ready is not None and key_echo is not None:
                    break
                time.sleep(0.005)
            key_preparing = bool(first_feedback is not None and key_sent is not None and key_echo is not None and ready is not None and first_feedback < key_echo < ready)
            samples.append({
                "iteration": index,
                "firstFeedbackMs": (first_feedback - t0) * 1000 if first_feedback is not None else None,
                "keyInterceptedAfterFirstFeedbackMs": (key_sent - first_feedback) * 1000 if first_feedback is not None and key_sent is not None else None,
                "keyEchoMs": (key_echo - key_sent) * 1000 if key_echo is not None and key_sent is not None else None,
                "readyMs": (ready - t0) * 1000 if ready is not None else None,
                "pasteSendMs": (paste_done - t0) * 1000,
                "keySentAfterPasteMs": (key_sent - t0) * 1000 if key_sent is not None else None,
                "keyEchoBeforeReady": bool(key_echo is not None and ready is not None and key_echo < ready),
                "keyEchoWhilePreparing": key_preparing,
            })
            if ready is None:
                raise AssertionError(f"第 {index + 1} 轮视频未 ready")
        first_values = [sample["firstFeedbackMs"] for sample in samples if sample["firstFeedbackMs"] is not None]
        key_values = [sample["keyEchoMs"] for sample in samples if sample["keyEchoMs"] is not None]
        during_values = [sample["keyEchoMs"] for sample in samples if sample["keyEchoWhilePreparing"]]
        report = {
            "schemaVersion": 1,
            "status": "PASS" if (
                len(first_values) == args.iterations and len(key_values) == args.iterations and len(during_values) == args.iterations
                and nearest_rank(first_values, 95) <= 100 and nearest_rank(key_values, 95) <= 50
            ) else "FAIL",
            "scope": "real Ghostty/tmux + official Pi production index.ts; synthetic video; latency probe only",
            "startedAt": started_at,
            "finishedAt": datetime.now(timezone.utc).isoformat(),
            "iterations": args.iterations,
            "entrySha256": sha(args.entry),
            "driverScriptSha256": sha(Path(__file__).resolve()),
            "graphicsHarnessSha256": sha(HERE / "media-graphics.py"),
            "productionSourceSha256": {
                name: sha(args.entry.parent / "src/attachments" / name)
                for name in ("video.ts", "input.ts", "store.ts")
            } if (args.entry.parent / "src/attachments/video.ts").is_file() else None,
            "videoSha256": sha(args.video),
            "videoBytes": args.video.stat().st_size,
            "sampling": "tmux capture-pane polling (~5ms sleep + capture overhead); screen observation not in-process event",
            "samples": samples,
            "summary": {
                "firstFeedbackP50Ms": nearest_rank(first_values, 50),
                "firstFeedbackP95Ms": nearest_rank(first_values, 95),
                "keyEchoP50Ms": nearest_rank(key_values, 50),
                "keyEchoP95Ms": nearest_rank(key_values, 95),
                "keyEchoBeforeReadyCount": sum(1 for sample in samples if sample["keyEchoBeforeReady"]),
            },
            "limits": [
                "仅观测屏幕文本与回显延迟，不保存截图或终端原始字节；不证明像素质量",
                "首反馈为屏幕指示出现时间，不是 Store 订阅事件或像素可见确认",
                "轮询间隔和 tmux capture 开销计入延迟，属于保守观测",
                "使用冻结合成 five_min 视频，不代表授权慢例或真实录屏；不替代 H1 全部验收",
            ],
            "h1FinalAcceptance": False,
        }
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        os.chmod(args.output, 0o600)
        print(json.dumps({"status": report["status"], "summary": report["summary"]}, ensure_ascii=False))
        return 0 if report["status"] == "PASS" else 1
    finally:
        if run is not None:
            try:
                run.close()
            finally:
                shutil.rmtree(run.work, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
