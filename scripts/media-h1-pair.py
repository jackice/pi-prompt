#!/usr/bin/env python3
"""H1 同口径配对准备测量：新进程首调用与预热后复用分层，采样父进程及媒体后代资源。

仅测冻结合成夹具的 prepareVideoContactSheet；不测模型规范化、预览或终端可见。
不读取用户媒体，不覆盖已有报告。
"""
import argparse
from datetime import datetime, timezone
import hashlib
import io
import json
import math
import os
from pathlib import Path
import platform
import queue
import select
import shutil
import statistics
import subprocess
import sys
import tarfile
import tempfile
import threading
import time

if not __debug__:
    raise RuntimeError("禁止 Python -O 跳过验收")

RESOURCE_INTERVAL_S = 0.025
RSS_BUDGET_BYTES = 768 * 1024 * 1024
THREAD_BUDGET = 64
MEDIA_CHILDREN_BUDGET = 3
TEMP_DIR_BUDGET_BYTES = 32 * 1024 * 1024
DEFAULT_IDS = "short,hfr60,longgop,five_min,vfr,rotated"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def tool_version(command):
    result = subprocess.run([command, "-version"], capture_output=True, text=True, timeout=5)
    if result.returncode != 0:
        raise RuntimeError(f"{command} 版本读取失败")
    return result.stdout.splitlines()[0] if result.stdout else ""


def scan_temp_dir(root: Path):
    total = 0
    entries = 0
    if not root.exists():
        return 0, 0
    # 只统计生产 prepare 的临时目录；tsx 自身的 TMPDIR 缓存不属于媒体临时预算。
    for child in root.iterdir():
        if not child.name.startswith("pi-video-contact-"):
            continue
        entries += 1
        if child.is_dir():
            for current, dirs, files in os.walk(child):
                entries += len(dirs) + len(files)
                for name in files:
                    try:
                        total += (Path(current) / name).stat().st_size
                    except OSError:
                        pass
        elif child.is_file():
            try:
                total += child.stat().st_size
            except OSError:
                pass
    return total, entries


def nearest_rank(values, percentile):
    if not values:
        return None
    if percentile >= 95 and len(values) < 20:
        return None
    ordered = sorted(values)
    rank = math.ceil(percentile / 100 * len(ordered))
    return ordered[min(max(rank, 1), len(ordered)) - 1]


def read_thread_counts(pids):
    counts = {}
    # macOS ps -M 同时传入多个 PID 会异常缓慢，逐 PID 采样保持总周期可控。
    for pid in pids:
        try:
            result = subprocess.run(
                ["ps", "-M", "-p", str(pid)],
                capture_output=True, text=True, timeout=2,
            )
        except (OSError, subprocess.TimeoutExpired):
            continue
        if result.returncode != 0:
            continue
        lines = [line for line in result.stdout.splitlines() if line.strip()]
        counts[pid] = max(0, len(lines) - 1)
    return counts


def run_ps_tree(worker_pid):
    try:
        result = subprocess.run(
            ["ps", "-axo", "pid=,ppid=,rss=,ucomm="],
            capture_output=True, text=True, timeout=2,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode != 0:
        return None
    processes = {}
    for line in result.stdout.splitlines():
        parts = line.strip().split(None, 3)
        if len(parts) < 4:
            continue
        try:
            pid = int(parts[0])
            ppid = int(parts[1])
        except ValueError:
            continue
        rss = None if parts[2] == "?" else int(parts[2])
        processes[pid] = (ppid, rss, parts[3])
    children = {}
    for pid, (ppid, _rss, _command) in processes.items():
        children.setdefault(ppid, []).append(pid)
    tree = []
    pending = [worker_pid]
    seen = set()
    while pending:
        pid = pending.pop()
        if pid in seen or pid not in processes:
            continue
        seen.add(pid)
        tree.append(pid)
        pending.extend(children.get(pid, []))
    if worker_pid not in seen:
        return {"present": False, "combinedRssBytes": 0, "workerRssBytes": 0, "descendantRssBytes": 0,
                "threads": 0, "mediaChildren": 0}
    media_pids = []
    for pid in tree:
        if pid == worker_pid:
            continue
        name = processes[pid][2].strip("()")
        if name in ("ffmpeg", "ffprobe"):
            media_pids.append(pid)
    counted_pids = [worker_pid, *media_pids]
    thread_counts = read_thread_counts(counted_pids)
    worker_rss = (processes[worker_pid][1] or 0) * 1024
    descendant_rss = sum((processes[pid][1] or 0) * 1024 for pid in media_pids)
    threads = sum(thread_counts.get(pid, 0) for pid in counted_pids)
    return {
        "present": True,
        "combinedRssBytes": worker_rss + descendant_rss,
        "workerRssBytes": worker_rss,
        "descendantRssBytes": descendant_rss,
        "threads": threads,
        "mediaChildren": len(media_pids),
    }


class ResourceMonitor:
    def __init__(self, worker_pid, sandbox):
        self.worker_pid = worker_pid
        self.sandbox = sandbox
        self.stop_event = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.samples = []
        self.intervals_ms = []
        self.cycle_ms = []

    def start(self):
        self.thread.start()

    def stop(self):
        self.stop_event.set()
        self.thread.join(timeout=10)

    def _run(self):
        last_sample_at = None
        while True:
            cycle_started = time.monotonic()
            if last_sample_at is not None:
                self.intervals_ms.append((cycle_started - last_sample_at) * 1000.0)
            last_sample_at = cycle_started
            tree = run_ps_tree(self.worker_pid)
            temp_bytes, _entries = scan_temp_dir(self.sandbox)
            if tree is not None:
                tree["tempDirBytes"] = temp_bytes
                self.samples.append(tree)
            elapsed_ms = (time.monotonic() - cycle_started) * 1000.0
            self.cycle_ms.append(elapsed_ms)
            wait_s = max(0.0, RESOURCE_INTERVAL_S - elapsed_ms / 1000.0)
            if self.stop_event.wait(wait_s):
                break

    def summary(self):
        if not self.samples:
            return {
                "sampleCount": 0,
                "method": "25ms离散ps采样（下界，非真实高水位）",
                "peakCombinedRssBytes": None,
                "peakWorkerRssBytes": None,
                "peakDescendantRssBytes": None,
                "peakThreads": None,
                "peakMediaChildren": None,
                "peakTempDirBytes": None,
                "intervalMsP50": None,
                "intervalMsMax": None,
                "cycleMsP50": None,
                "cycleMsMax": None,
                "observed": False,
            }
        return {
            "sampleCount": len(self.samples),
            "method": "25ms离散ps采样（下界，非真实高水位）；父测量进程+ffmpeg/ffprobe媒体后代RSS/实际线程；TMPDIR中pi-video-contact-*递归字节；tsx/esbuild辅助进程不计入预算",
            "peakCombinedRssBytes": max(s["combinedRssBytes"] for s in self.samples),
            "peakWorkerRssBytes": max(s["workerRssBytes"] for s in self.samples),
            "peakDescendantRssBytes": max(s["descendantRssBytes"] for s in self.samples),
            "peakThreads": max(s["threads"] for s in self.samples),
            "peakMediaChildren": max(s["mediaChildren"] for s in self.samples),
            "peakTempDirBytes": max(s["tempDirBytes"] for s in self.samples),
            "intervalMsP50": statistics.median(self.intervals_ms) if self.intervals_ms else None,
            "intervalMsMax": max(self.intervals_ms) if self.intervals_ms else None,
            "cycleMsP50": statistics.median(self.cycle_ms) if self.cycle_ms else None,
            "cycleMsMax": max(self.cycle_ms) if self.cycle_ms else None,
            "observed": True,
        }


class Worker:
    def __init__(self, repo: Path, root: Path, fixture_id: str, manifest: Path, fixtures: Path, label: str):
        self.label = label
        self.sandbox = Path(tempfile.mkdtemp(prefix=f"pi-media-h1-{label}-"))
        env = os.environ.copy()
        env["TMPDIR"] = str(self.sandbox) + os.sep
        cmd = [
            "node", "--import", "tsx", str(repo / "scripts/media-h1-worker.ts"),
            "--root", str(root), "--manifest", str(manifest), "--fixtures", str(fixtures),
            "--id", fixture_id, "--label", label,
        ]
        self.proc = subprocess.Popen(
            cmd, cwd=str(repo), env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True, bufsize=1,
        )
        self.stderr_tail = []
        self._stderr_thread = threading.Thread(target=self._drain_stderr, daemon=True)
        self._stderr_thread.start()
        self.ready = self._read_json(timeout=30)

    def _drain_stderr(self):
        try:
            for line in self.proc.stderr:
                self.stderr_tail.append(line.rstrip("\n"))
                if len(self.stderr_tail) > 20:
                    self.stderr_tail.pop(0)
        except (OSError, ValueError):
            pass

    def _read_json(self, timeout):
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("worker响应超时")
            ready, _w, _x = select.select([self.proc.stdout], [], [], remaining)
            if not ready:
                continue
            line = self.proc.stdout.readline()
            if line == "":
                raise RuntimeError(f"worker提前退出，stderr尾部: {' | '.join(self.stderr_tail)[-500:]}")
            return json.loads(line)

    def sample(self, request_id: str, timeout: float = 80.0):
        monitor = ResourceMonitor(self.proc.pid, self.sandbox)
        monitor.start()
        try:
            self.proc.stdin.write(json.dumps({"type": "sample", "id": request_id}) + "\n")
            self.proc.stdin.flush()
            response = self._read_json(timeout=timeout)
        finally:
            monitor.stop()
        if response.get("event") != "sample" or response.get("id") != request_id:
            raise RuntimeError("worker返回无效样本事件")
        leftover_bytes, leftover_entries = scan_temp_dir(self.sandbox)
        # 正常情况下生产代码已清理；失败残留时只清理生产前缀目录并如实记录。
        if leftover_entries:
            for child in self.sandbox.iterdir():
                if not child.name.startswith("pi-video-contact-"):
                    continue
                if child.is_dir():
                    shutil.rmtree(child, ignore_errors=True)
                else:
                    child.unlink(missing_ok=True)
        response["resources"] = monitor.summary()
        response["residualTempEntriesAtReturn"] = leftover_entries
        response["residualTempBytesAtReturn"] = leftover_bytes
        return response

    def close(self):
        try:
            if self.proc.poll() is None:
                try:
                    self.proc.stdin.write(json.dumps({"type": "exit"}) + "\n")
                    self.proc.stdin.flush()
                    self.proc.stdin.close()
                except (OSError, ValueError):
                    pass
                try:
                    self.proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    self.proc.terminate()
                    try:
                        self.proc.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        self.proc.kill()
                        self.proc.wait(timeout=2)
        finally:
            try:
                if self.proc.stdin and not self.proc.stdin.closed:
                    self.proc.stdin.close()
            except (OSError, ValueError):
                pass
            if self.proc.stdout:
                self.proc.stdout.close()
            if self.proc.stderr:
                self.proc.stderr.close()
            shutil.rmtree(self.sandbox, ignore_errors=True)


def extract_old_root(repo: Path, commit: str):
    old_root = Path(tempfile.mkdtemp(prefix="pi-media-h1-old-"))
    files = ["src/attachments/video.ts", "src/attachments/input.ts", "src/attachments/store.ts"]
    archive = subprocess.run(
        ["git", "-C", str(repo), "archive", commit, *files],
        capture_output=True, timeout=20,
    )
    if archive.returncode != 0:
        raise RuntimeError("无法导出旧版源码")
    with tarfile.open(fileobj=io.BytesIO(archive.stdout), mode="r:") as tar:
        tar.extractall(path=old_root, filter="data")
    os.symlink(repo / "node_modules", old_root / "node_modules")
    (old_root / "package.json").write_text('{"type":"module"}\n')
    return old_root


def summarize_layer(rows, fixture_id, layer, version, iterations):
    selected = [row for row in rows if row["fixtureId"] == fixture_id and row["layer"] == layer and row["version"] == version]
    ready = [row for row in selected if row["outcome"] == "ready"]
    failed = [row for row in selected if row["outcome"] != "ready"]
    elapsed = [row["elapsedMs"] for row in ready]
    resources = [row["resources"] for row in selected if row.get("resources", {}).get("observed")]
    peaks = {
        "peakCombinedRssBytes": max((r["peakCombinedRssBytes"] for r in resources if r["peakCombinedRssBytes"] is not None), default=None),
        "peakWorkerRssBytes": max((r["peakWorkerRssBytes"] for r in resources if r["peakWorkerRssBytes"] is not None), default=None),
        "peakDescendantRssBytes": max((r["peakDescendantRssBytes"] for r in resources if r["peakDescendantRssBytes"] is not None), default=None),
        "peakThreads": max((r["peakThreads"] for r in resources if r["peakThreads"] is not None), default=None),
        "peakMediaChildren": max((r["peakMediaChildren"] for r in resources if r["peakMediaChildren"] is not None), default=None),
        "peakTempDirBytes": max((r["peakTempDirBytes"] for r in resources if r["peakTempDirBytes"] is not None), default=None),
    }
    budget_checks = {
        "rssWithin768MiB": peaks["peakCombinedRssBytes"] is not None and peaks["peakCombinedRssBytes"] <= RSS_BUDGET_BYTES,
        "threadsWithin64": peaks["peakThreads"] is not None and peaks["peakThreads"] <= THREAD_BUDGET,
        "mediaChildrenWithin3": peaks["peakMediaChildren"] is not None and peaks["peakMediaChildren"] <= MEDIA_CHILDREN_BUDGET,
        "tempDirWithin32MiB": peaks["peakTempDirBytes"] is not None and peaks["peakTempDirBytes"] <= TEMP_DIR_BUDGET_BYTES,
        "noResidualTempEntries": all(row.get("residualTempEntriesAtReturn", 0) == 0 for row in selected),
    }
    return {
        "fixtureId": fixture_id,
        "layer": layer,
        "version": version,
        "requestedIterations": iterations,
        "totalSamples": len(selected),
        "readyCount": len(ready),
        "failedCount": len(failed),
        "failureRate": (len(failed) / len(selected)) if selected else None,
        "failureCodes": sorted({row.get("code") for row in failed if row.get("code")}),
        "elapsedMsP50": nearest_rank(elapsed, 50),
        "elapsedMsP95": nearest_rank(elapsed, 95),
        "elapsedMsMin": min(elapsed) if elapsed else None,
        "elapsedMsMax": max(elapsed) if elapsed else None,
        "resources": peaks,
        "resourceObservedSamples": sum(r["sampleCount"] for r in resources),
        "resourceSampleCountMin": min((r["sampleCount"] for r in resources), default=0),
        "budgetChecks": budget_checks,
        "allResourceBudgetChecksPass": all(budget_checks.values()),
        "residualTempEntriesTotal": sum(row.get("residualTempEntriesAtReturn", 0) for row in selected),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", default=str(Path(__file__).resolve().parent.parent))
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--fixtures", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--old-commit", default="HEAD")
    parser.add_argument("--ids", default=DEFAULT_IDS)
    parser.add_argument("--iterations", type=int, default=20)
    parser.add_argument("--warmup", type=int, default=1)
    parser.add_argument("--layers", default="fresh,reuse")
    args = parser.parse_args()

    repo = Path(args.repo).resolve()
    manifest_path = Path(args.manifest).resolve()
    fixtures_dir = Path(args.fixtures).resolve()
    output_path = Path(args.output).resolve()
    if not (1 <= args.iterations <= 20):
        parser.error("--iterations 必须在 1 至 20 之间")
    if not (0 <= args.warmup <= 5):
        parser.error("--warmup 必须在 0 至 5 之间")
    if output_path.exists():
        parser.error("输出已存在，禁止覆盖")
    layers = [item for item in args.layers.split(",") if item]
    if not layers or any(layer not in ("fresh", "reuse") for layer in layers):
        parser.error("--layers 仅支持 fresh,reuse")
    if "reuse" in layers and args.warmup < 0:
        parser.error("--warmup 无效")
    ids = [item for item in args.ids.split(",") if item]
    manifest = json.loads(manifest_path.read_text())
    fixture_map = {entry["id"]: entry for entry in manifest["fixtures"]}
    for fixture_id in ids:
        if fixture_id not in fixture_map:
            parser.error(f"manifest 缺少夹具：{fixture_id}")
        fixture_path = fixtures_dir / fixture_map[fixture_id]["file"]
        if sha256_file(fixture_path) != fixture_map[fixture_id]["sha256"]:
            parser.error(f"夹具摘要不匹配：{fixture_id}")

    old_commit = subprocess.run(
        ["git", "-C", str(repo), "rev-parse", args.old_commit],
        capture_output=True, text=True, timeout=10, check=True,
    ).stdout.strip()
    old_root = extract_old_root(repo, old_commit)
    rows = []
    warmup_rows = []
    source_hashes = {"candidate": {}, "old": {}}
    workers = []
    started_at = datetime.now(timezone.utc).isoformat()
    try:
        for fixture_id in ids:
            for layer in layers:
                if layer == "fresh":
                    for iteration in range(args.iterations):
                        labels = ["candidate", "old"] if iteration % 2 == 0 else ["old", "candidate"]
                        for order_index, label in enumerate(labels):
                            root = repo if label == "candidate" else old_root
                            request_id = f"fresh-{fixture_id}-{iteration}-{label}"
                            worker = None
                            try:
                                worker = Worker(repo, root, fixture_id, manifest_path, fixtures_dir, label)
                                workers.append(worker)
                                source_hashes[label] = worker.ready["sourceSha256"]
                                response = worker.sample(request_id)
                            except Exception as error:
                                response = {"outcome": "failed", "code": type(error).__name__, "elapsedMs": 0.0,
                                            "resources": {"observed": False, "sampleCount": 0}}
                            finally:
                                if worker is not None:
                                    workers.remove(worker)
                                    worker.close()
                            rows.append({
                                "fixtureId": fixture_id, "layer": layer, "version": label,
                                "iteration": iteration, "orderIndex": order_index, "order": labels,
                                **{key: response.get(key) for key in ("outcome", "code", "elapsedMs", "width", "height", "frameCount", "mimeType", "base64Bytes", "resources", "residualTempEntriesAtReturn", "residualTempBytesAtReturn")},
                            })
                else:
                    pair = {}
                    try:
                        for label in ("candidate", "old"):
                            root = repo if label == "candidate" else old_root
                            pair[label] = Worker(repo, root, fixture_id, manifest_path, fixtures_dir, label)
                            workers.append(pair[label])
                            source_hashes[label] = pair[label].ready["sourceSha256"]
                        warm_labels = ["candidate", "old"] if len(ids) % 2 == 0 else ["old", "candidate"]
                        for order_index, label in enumerate(warm_labels):
                            response = pair[label].sample(f"warmup-{fixture_id}-{label}")
                            warmup_rows.append({
                                "fixtureId": fixture_id, "layer": "reuse-warmup", "version": label,
                                "iteration": -1, "orderIndex": order_index, "order": warm_labels,
                                **{key: response.get(key) for key in ("outcome", "code", "elapsedMs", "width", "height", "frameCount", "mimeType", "base64Bytes", "resources", "residualTempEntriesAtReturn", "residualTempBytesAtReturn")},
                            })
                        for iteration in range(args.iterations):
                            labels = ["candidate", "old"] if iteration % 2 == 0 else ["old", "candidate"]
                            for order_index, label in enumerate(labels):
                                response = pair[label].sample(f"reuse-{fixture_id}-{iteration}-{label}")
                                rows.append({
                                    "fixtureId": fixture_id, "layer": layer, "version": label,
                                    "iteration": iteration, "orderIndex": order_index, "order": labels,
                                    **{key: response.get(key) for key in ("outcome", "code", "elapsedMs", "width", "height", "frameCount", "mimeType", "base64Bytes", "resources", "residualTempEntriesAtReturn", "residualTempBytesAtReturn")},
                                })
                    finally:
                        for label in ("candidate", "old"):
                            worker = pair.get(label)
                            if worker is not None and worker in workers:
                                workers.remove(worker)
                                worker.close()
        summaries = []
        for fixture_id in ids:
            for layer in layers:
                baseline = summarize_layer(rows, fixture_id, layer, "old", args.iterations)
                candidate = summarize_layer(rows, fixture_id, layer, "candidate", args.iterations)
                comparison = {
                    "fixtureId": fixture_id, "layer": layer,
                    "oldP50": baseline["elapsedMsP50"], "candidateP50": candidate["elapsedMsP50"],
                    "oldP95": baseline["elapsedMsP95"], "candidateP95": candidate["elapsedMsP95"],
                    "medianReductionPct": (100 * (1 - candidate["elapsedMsP50"] / baseline["elapsedMsP50"])) if baseline["elapsedMsP50"] and candidate["elapsedMsP50"] else None,
                    "p95LimitFormula": "oldP95 * 1.20 + 100ms",
                    "ordinarySmallVideoP95LimitMs": (baseline["elapsedMsP95"] * 1.20 + 100) if baseline["elapsedMsP95"] is not None else None,
                    "ordinarySmallVideoP95Pass": (candidate["elapsedMsP95"] is not None and baseline["elapsedMsP95"] is not None and candidate["elapsedMsP95"] <= baseline["elapsedMsP95"] * 1.20 + 100) if fixture_id == "short" else None,
                    "pairingOrder": {
                        "candidateFirst": sum(1 for row in rows if row["fixtureId"] == fixture_id and row["layer"] == layer and row["version"] == "candidate" and row["orderIndex"] == 0),
                        "oldFirst": sum(1 for row in rows if row["fixtureId"] == fixture_id and row["layer"] == layer and row["version"] == "old" and row["orderIndex"] == 0),
                    },
                }
                summaries.append({"baseline": baseline, "candidate": candidate, "comparison": comparison})
        all_complete = all(
            item["baseline"]["totalSamples"] == args.iterations and item["candidate"]["totalSamples"] == args.iterations
            and item["baseline"]["failedCount"] == 0 and item["candidate"]["failedCount"] == 0
            for item in summaries
        )
        resources_pass = all(
            item["baseline"]["allResourceBudgetChecksPass"] and item["candidate"]["allResourceBudgetChecksPass"]
            for item in summaries
        )
        report = {
            "schemaVersion": 1,
            "status": "COMPLETE" if all_complete and resources_pass else "FAIL_OR_INCOMPLETE",
            "scope": "paired prepareVideoContactSheet full-preparation timing (includes prepareLocalAttachment model normalization) + discrete resource sampling on frozen fixtures; NOT AttachmentPreview/render/terminal visibility and NOT final H1 acceptance",
            "startedAt": started_at,
            "finishedAt": datetime.now(timezone.utc).isoformat(),
            "repoCommit": subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip(),
            "oldCommit": old_commit,
            "manifestSha256": sha256_file(manifest_path),
            "workerScriptSha256": sha256_file(repo / "scripts/media-h1-worker.ts"),
            "driverScriptSha256": sha256_file(Path(__file__).resolve()),
            "sourceSha256": source_hashes,
            "toolchain": {
                "ffmpeg": tool_version("ffmpeg"),
                "ffprobe": tool_version("ffprobe"),
                "node": subprocess.run(["node", "--version"], capture_output=True, text=True, check=True).stdout.strip(),
                "python": platform.python_version(),
                "platform": platform.platform(),
            },
            "config": {"iterations": args.iterations, "warmup": args.warmup, "layers": layers, "ids": ids,
                       "options": {"frameCount": 6, "columns": 3, "cellWidth": 320, "cellHeight": 180,
                                   "maxDurationSeconds": 1800, "maxFileBytes": 1024 ** 3, "timeoutMs": 60000},
                       "resourceIntervalMs": RESOURCE_INTERVAL_S * 1000},
            "budgets": {"rssBytes": RSS_BUDGET_BYTES, "threads": THREAD_BUDGET, "mediaChildren": MEDIA_CHILDREN_BUDGET,
                        "tempDirBytes": TEMP_DIR_BUDGET_BYTES},
            "resourceMethod": "25ms离散ps采样（下界，非真实高水位）；父测量进程+ffmpeg/ffprobe媒体后代RSS/实际线程；独立TMPDIR中pi-video-contact-*递归字节；tsx/esbuild辅助进程与ps自身不计入媒体预算",
            "limits": [
                "只测prepareVideoContactSheet完整准备（包含prepareLocalAttachment中的模型规范化）；不含AttachmentPreview、render或真实终端可见",
                "OS缓存不受控；fresh=每样本新Node进程首调用，reuse=同进程预热后复用，两者不是OS冷热缓存分类",
                "25ms离散采样只能得到下界，可能漏掉短命FFmpeg进程峰值；ps采样开销影响墙钟",
                "只使用冻结合成夹具；未运行用户授权慢例；普通小视频P95检查仅覆盖short的prepare耗时",
                "H1最终验收仍需完整阈值、真实可见、输入延迟、取消资源门禁及隔离安装包证据",
            ],
            "warmupSamples": warmup_rows,
            "samples": rows,
            "summaries": summaries,
            "resourceBudgetAllPass": resources_pass,
            "allSamplesComplete": all_complete,
            "h1FinalAcceptance": False,
        }
        output_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        os.chmod(output_path, 0o600)
        print(json.dumps({"status": report["status"], "samples": len(rows), "resourceBudgetAllPass": resources_pass}, ensure_ascii=False))
    finally:
        for worker in list(workers):
            try:
                worker.close()
            except Exception:
                pass
        shutil.rmtree(old_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
