#!/usr/bin/env python3
"""隔离 Ghostty + 真实系统拼音输入法：验证 IME 组字提交及附件未就绪时拒发不抢占组字。"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
if not __debug__:
    raise RuntimeError("禁止 Python -O 跳过验收")

DRIVER = HERE / "media-ime-driver.swift"
SOURCE = HERE / "media-ime-input-source.swift"
WINDOWS = HERE / "media-ime-windows.swift"
FIXTURE = HERE / "media-integration-preinput.ts"
PINYIN = "com.apple.inputmethod.SCIM.ITABC"


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run(command, *, timeout=8, **kwargs):
    return subprocess.run(command, capture_output=True, text=True, errors="replace", timeout=timeout, **kwargs)


def records(log: Path):
    if not log.exists():
        return []
    rows = []
    for line in log.read_text().splitlines():
        line = line.strip()
        if line:
            rows.append(json.loads(line))
    return rows


def wait_record(log: Path, predicate, timeout=8.0, start=0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        rows = records(log)
        for index in range(start, len(rows)):
            if predicate(rows[index]):
                return index, rows[index]
        time.sleep(0.05)
    raise TimeoutError("等待宿主事件超时")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists():
        parser.error("输出已存在；必须使用唯一文件名，保留历史证据")
    started = time.monotonic()
    report = {
        "schemaVersion": 1,
        "status": "FAIL",
        "scope": "isolated Ghostty + real macOS Pinyin IME + public extension callbacks; candidate fixture only, not production gate acceptance",
        "startedAt": datetime.now(timezone.utc).isoformat(),
        "scriptSha256": {str(path.relative_to(ROOT)): sha(path) for path in (Path(__file__).resolve(), FIXTURE, DRIVER, SOURCE, WINDOWS)},
        "hostVersion": run([shutil.which("pi"), "--version"], timeout=5).stdout.strip(),
    }
    tools = Path(tempfile.mkdtemp(prefix="media-ime-tools-", dir="/tmp")).resolve()
    sandbox = Path(tempfile.mkdtemp(prefix="composer-ime-media-", dir="/tmp")).resolve()
    socket = sandbox.name + "-ime"
    ghostty_pid = None
    original_source = None
    pinyin_selected = False
    try:
        driver = tools / "driver"
        source_tool = tools / "source"
        windows_tool = tools / "windows"
        for source, target in ((DRIVER, driver), (SOURCE, source_tool), (WINDOWS, windows_tool)):
            compiled = run(["swiftc", str(source), "-o", str(target)], timeout=40)
            if compiled.returncode != 0:
                raise RuntimeError("Swift 驱动编译失败")
        original_source = run([str(source_tool), "current"], timeout=5).stdout.strip()
        if original_source != PINYIN:
            selected = run([str(source_tool), "select", PINYIN], timeout=5)
            if selected.returncode != 0 or selected.stdout.strip() != PINYIN:
                raise RuntimeError("无法选择系统拼音输入源")
            pinyin_selected = True
        case = sandbox / "case"
        for part in ("home", "agent", "sessions", "cwd"):
            (case / part).mkdir(parents=True)
        (case / "agent/settings.json").write_text(json.dumps({"quietStartup": True, "radiusIntroShown": True}))
        log = case / "events.jsonl"
        env = dict(
            PATH=os.environ["PATH"], HOME=str(case / "home"), PI_CODING_AGENT_DIR=str(case / "agent"),
            TERM="xterm-256color", PI_TELEMETRY="0", MEDIA_PREINPUT_LOG=str(log),
            MEDIA_PREINPUT_BLOCK="0", MEDIA_PREINPUT_CUSTOM="1", MEDIA_PREINPUT_CANDIDATE="1",
            MEDIA_PREINPUT_ATTACHMENT="1", MEDIA_PREINPUT_KEYS=json.dumps(["\r"]),
            MEDIA_PREINPUT_MARKER_MISSING="0", MEDIA_PREINPUT_FAILED="0", MEDIA_PREINPUT_MIXED="0",
            MEDIA_PREINPUT_COMPLETION="0", MEDIA_PREINPUT_COMPLETION_PASS="0",
            MEDIA_PREINPUT_ORIGINAL_SHORTCUT="0",
        )
        command = [
            shutil.which("pi"), "--offline", "--no-mcp", "--approve", "-nc", "-ne",
            "--no-skills", "--no-prompt-templates", "--no-tools", "-e", str(FIXTURE),
            "--provider", "media-preinput-local", "--model", "local", "--session-dir", str(case / "sessions"),
        ]
        launcher = case / "launch.sh"
        launcher.write_text("#!/bin/bash\nset -eu\ncd " + shlex.quote(str(case / "cwd")) + "\nexec " + shlex.join([
            shutil.which("tmux"), "-L", socket, "-f", "/dev/null", "new-session", "-s", "ime",
            "env", "-i", *(key + "=" + value for key, value in env.items()), *command,
        ]) + "\n")
        opened = run(["/usr/bin/open", "-na", "/Applications/Ghostty.app", "--args", "--quit-after-last-window-closed=true", "-e", "/bin/bash", str(launcher)], timeout=10)
        if opened.returncode != 0:
            raise RuntimeError("隔离 Ghostty 启动失败")
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            listed = run(["/bin/ps", "-axo", "pid=,comm=,args="], timeout=3).stdout.splitlines()
            matches = []
            for line in listed:
                parts = line.strip().split(None, 2)
                if len(parts) == 3 and "Ghostty.app/Contents/MacOS/ghostty" in parts[2] and str(launcher) in parts[2]:
                    matches.append(int(parts[0]))
            if matches:
                ghostty_pid = matches[0]
                break
            time.sleep(0.05)
        if ghostty_pid is None:
            raise RuntimeError("未找到隔离 Ghostty 进程")
        wait_record(log, lambda row: row.get("event") == "ready", timeout=15)
        activated = run(["/usr/bin/osascript", "-e", 'tell application "System Events" to set frontmost of (first application process whose unix id is ' + str(ghostty_pid) + ') to true'], timeout=5)
        if activated.returncode != 0:
            raise RuntimeError("隔离窗口激活失败")
        deadline = time.monotonic() + 4
        state = {}
        while time.monotonic() < deadline:
            state = json.loads(run([str(driver), "state", str(ghostty_pid), PINYIN], timeout=5).stdout)
            front_osascript = run(["/usr/bin/osascript", "-e", 'tell application "System Events" to get unix id of first application process whose frontmost is true'], timeout=5).stdout.strip()
            state["front"] = front_osascript == str(ghostty_pid)
            if state.get("front"):
                break
            time.sleep(0.1)
        if not state.get("front"):
            raise RuntimeError("隔离 Ghostty 未取得前台焦点：" + json.dumps(state, ensure_ascii=False) + " activate=" + activated.stdout.strip()[:80] + activated.stderr.strip()[:80])
        state["axApiAvailable"] = bool(state.get("axFront"))
        before_windows = json.loads(run([str(windows_tool)], timeout=5).stdout)
        before_ids = {row["id"] for row in before_windows}
        typed = wait_start = len(records(log))

        active_source = PINYIN

        def keys(*items):
            front_pid = run(["/usr/bin/osascript", "-e", 'tell application "System Events" to get unix id of first application process whose frontmost is true'], timeout=5).stdout.strip()
            if front_pid != str(ghostty_pid):
                raise RuntimeError("隔离窗口失去前台焦点")
            sent = run([str(driver), "keys", str(ghostty_pid), active_source, *items], timeout=5)
            if sent.returncode != 0:
                raise RuntimeError("原生按键投递失败：" + sent.stderr.strip()[:120])

        keys("n", "i")
        time.sleep(0.5)
        composing_windows = [row for row in json.loads(run([str(windows_tool)], timeout=5).stdout) if row["id"] not in before_ids]
        composing_rows = records(log)[typed:]
        keys("space")
        commit_index, commit = wait_record(log, lambda row: row.get("event") == "terminal-input" and row.get("data") != "\"\\r\"", timeout=6, start=typed)
        committed = json.loads(commit["data"])
        if not committed or all(char in "ni" for char in committed):
            raise RuntimeError("系统拼音未提交中文文本")
        keys("return")
        block_index, blocked = wait_record(log, lambda row: row.get("event") == "candidate-block", timeout=6, start=commit_index)
        keys("right")
        next_index, after = wait_record(log, lambda row: row.get("event") == "terminal-input", timeout=6, start=block_index + 1)
        if after["before"]["expanded"] != committed:
            raise RuntimeError("IME 提交或拒发后草稿未保留")
        if after.get("providerCalls") != 0 or after.get("pending") is not False:
            raise RuntimeError("拒发产生了模型请求或队列")
        if not any(row.get("status") == "preparing" for row in after.get("attachments", [])):
            raise RuntimeError("未保留 preparing 附件状态")
        report.update(
            status="PASS",
            inputSource={"original": original_source, "attempted": PINYIN, "restored": original_source},
            focus=state,
            composingWindows=composing_windows,
            events={"typedComposingTerminalInputs": len(composing_rows), "committed": committed, "blocked": blocked, "after": after, "afterData": json.loads(after["data"])},
        )
    except Exception as error:
        report["error"] = type(error).__name__ + ": " + str(error)[:300]
        if "log" in locals():
            report["eventsTail"] = records(log)[-12:]
        raise
    finally:
        if pinyin_selected and original_source:
            try:
                run([str(tools / "source"), "select", original_source], timeout=5)
            except Exception:
                report["restoreInputSourceError"] = True
        if shutil.which("tmux"):
            try:
                run([shutil.which("tmux"), "-L", socket, "kill-server"], timeout=5)
            except Exception:
                pass
        if ghostty_pid is not None:
            try:
                run(["/bin/kill", "-TERM", str(ghostty_pid)], timeout=5)
            except Exception:
                pass
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                if run(["/bin/kill", "-0", str(ghostty_pid)], timeout=2).returncode != 0:
                    break
                time.sleep(0.1)
        if "launcher" in locals():
            listed = run(["/bin/ps", "-axo", "pid=,comm=,args="], timeout=3).stdout.splitlines()
            for line in listed:
                parts = line.strip().split(None, 2)
                if len(parts) == 3 and str(launcher) in parts[2]:
                    try:
                        run(["/bin/kill", "-KILL", parts[0]], timeout=3)
                    except Exception:
                        pass
        shutil.rmtree(sandbox, ignore_errors=True)
        shutil.rmtree(tools, ignore_errors=True)
        report["finishedAt"] = datetime.now(timezone.utc).isoformat()
        report["elapsedSeconds"] = round(time.monotonic() - started, 3)
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps({"status": report["status"], "error": report.get("error")}, ensure_ascii=False))
    return 0 if report["status"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
