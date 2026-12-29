#!/usr/bin/env python3
"""H2 生产入口真实系统 IME：failed 附件下组字、提交中文与 Enter 阻断。"""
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

if not __debug__:
    raise RuntimeError("禁止 Python -O 跳过验收")

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
ENTRY = ROOT / "index.ts"
FIXTURE = HERE / "media-h2-ime-fixture.ts"
DRIVER = HERE / "media-ime-driver.swift"
SOURCE = HERE / "media-ime-input-source.swift"
WINDOWS = HERE / "media-ime-windows.swift"
PINYIN = "com.apple.inputmethod.SCIM.ITABC"


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run(command, *, timeout=8, **kwargs):
    return subprocess.run(command, capture_output=True, text=True, errors="replace", timeout=timeout, **kwargs)


def records(log: Path):
    if not log.exists():
        return []
    return [json.loads(line) for line in log.read_text().splitlines() if line.strip()]


def wait_record(log: Path, predicate, timeout=10.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for row in records(log):
            if predicate(row):
                return row
        time.sleep(0.05)
    raise TimeoutError("等待宿主事件超时")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists():
        parser.error("输出已存在；必须使用唯一文件名")
    started = time.monotonic()
    report = {
        "schemaVersion": 1,
        "status": "FAIL",
        "scope": "production index.ts + isolated Ghostty + real macOS Pinyin IME + failed attachment",
        "startedAt": datetime.now(timezone.utc).isoformat(),
        "scriptSha256": {str(path.relative_to(ROOT)): sha(path) for path in (Path(__file__).resolve(), FIXTURE, DRIVER, SOURCE, WINDOWS, ENTRY)},
        "hostVersion": run([shutil.which("pi"), "--version"], timeout=5).stdout.strip(),
    }
    tools = Path(tempfile.mkdtemp(prefix="h2-ime-tools-", dir="/tmp")).resolve()
    sandbox = Path(tempfile.mkdtemp(prefix="h2-ime-", dir="/tmp")).resolve()
    socket = sandbox.name + "-ime"
    ghostty_pid = None
    original_source = None
    pinyin_selected = False
    try:
        driver, source_tool, windows_tool = tools / "driver", tools / "source", tools / "windows"
        for src, target in ((DRIVER, driver), (SOURCE, source_tool), (WINDOWS, windows_tool)):
            compiled = run(["swiftc", str(src), "-o", str(target)], timeout=40)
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
        (case / "agent/pi-prompt.json").write_text(json.dumps({
            "attachments": {"enabled": True},
            "sessionTitle": {"autoName": False},
            "composerPredictions": {"enabled": False},
            "git": {"enabled": False},
        }))
        log = case / "events.jsonl"
        env = dict(
            PATH=os.environ["PATH"], HOME=str(case / "home"), PI_CODING_AGENT_DIR=str(case / "agent"),
            TERM="xterm-256color", PI_TELEMETRY="0", MEDIA_H2_IME_LOG=str(log),
        )
        command = [
            shutil.which("pi"), "--offline", "--no-mcp", "--approve", "-nc", "-ne",
            "--no-skills", "--no-prompt-templates", "--no-tools",
            "-e", str(ENTRY), "-e", str(FIXTURE),
            "--provider", "media-h2-ime", "--model", "local",
            "--session-dir", str(case / "sessions"),
        ]
        launcher = case / "launch.sh"
        launcher_log = case / "launch.log"
        launcher.write_text(
            "#!/bin/bash\nset -eu\ncd " + shlex.quote(str(case / "cwd")) + "\nexec " + shlex.join([
                shutil.which("tmux"), "-L", socket, "-f", "/dev/null", "new-session", "-s", "ime",
                "env", "-i", *(key + "=" + value for key, value in env.items()), *command,
            ]) + " 2>>" + shlex.quote(str(launcher_log)) + "\n"
        )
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
        try:
            wait_record(log, lambda row: row.get("event") == "ready", timeout=15)
        except TimeoutError as error:
            tmux_bin = shutil.which("tmux")
            pane = run([tmux_bin, "-L", socket, "capture-pane", "-p", "-t", "ime"], timeout=4)
            listed = run([tmux_bin, "-L", socket, "list-sessions"], timeout=4)
            launch_text = launcher_log.read_text(errors="replace") if launcher_log.exists() else ""
            raise RuntimeError(
                "宿主未就绪 pane=" + (pane.stdout + pane.stderr)[-400:].replace("\n", " | ") +
                " sessions=" + (listed.stdout + listed.stderr)[-300:].replace("\n", " | ") +
                " launch=" + launch_text[-400:].replace("\n", " | ")
            ) from error
        activated = run(["/usr/bin/osascript", "-e", 'tell application "System Events" to set frontmost of (first application process whose unix id is ' + str(ghostty_pid) + ') to true'], timeout=5)
        if activated.returncode != 0:
            raise RuntimeError("隔离窗口激活失败")
        deadline = time.monotonic() + 4
        state = {}
        while time.monotonic() < deadline:
            state = json.loads(run([str(driver), "state", str(ghostty_pid), PINYIN], timeout=5).stdout)
            front = run(["/usr/bin/osascript", "-e", 'tell application "System Events" to get unix id of first application process whose frontmost is true'], timeout=5).stdout.strip()
            state["front"] = front == str(ghostty_pid)
            if state.get("front"):
                break
            time.sleep(0.1)
        if not state.get("front"):
            raise RuntimeError("隔离 Ghostty 未取得前台焦点")

        tmux = shutil.which("tmux")

        def screen():
            return run([tmux, "-L", socket, "capture-pane", "-p", "-t", "ime"], timeout=4).stdout

        def wait_screen(predicate, label, timeout=6):
            deadline = time.monotonic() + timeout
            last = ""
            while time.monotonic() < deadline:
                last = screen()
                if predicate(last):
                    return last
                time.sleep(0.05)
            raise RuntimeError(label + "\n" + last)

        def keys(*items):
            front = run(["/usr/bin/osascript", "-e", 'tell application "System Events" to get unix id of first application process whose frontmost is true'], timeout=5).stdout.strip()
            if front != str(ghostty_pid):
                raise RuntimeError("隔离窗口失去前台焦点")
            sent = run([str(driver), "keys", str(ghostty_pid), PINYIN, *items], timeout=5)
            if sent.returncode != 0:
                raise RuntimeError("原生按键投递失败")

        missing = case / "cwd" / "h2-ime-missing.png"
        run([tmux, "-L", socket, "send-keys", "-t", "ime", "-l", '/prompt-attach add "' + str(missing) + '"'], timeout=4)
        run([tmux, "-L", socket, "send-keys", "-t", "ime", "Enter"], timeout=4)
        wait_screen(lambda text: "准备失败" in text and "▧ #1" in text, "failed 附件未出现")

        before_windows = json.loads(run([str(windows_tool)], timeout=5).stdout)
        before_ids = {row["id"] for row in before_windows}
        keys("n", "i")
        time.sleep(0.5)
        composing_windows = [row for row in json.loads(run([str(windows_tool)], timeout=5).stdout) if row["id"] not in before_ids]
        keys("space")
        wait_screen(lambda text: "你" in text, "真实拼音未提交中文")
        keys("return")
        blocked_screen = wait_screen(lambda text: "准备失败" in text and "你" in text, "IME 后 Enter 未阻断或草稿丢失")
        time.sleep(0.4)
        rows = records(log)
        if any(row.get("event") in ("provider-request", "user") for row in rows):
            raise RuntimeError("IME Enter 阻断后出现模型请求或用户消息")
        keys("right")
        time.sleep(0.3)
        after_screen = screen()
        if "你" not in after_screen:
            raise RuntimeError("阻断后继续输入导致草稿丢失")
        if any(row.get("event") in ("provider-request", "user") for row in rows):
            raise RuntimeError("后续按键产生模型请求")
        report.update(
            status="PASS",
            inputSource={"original": original_source, "attempted": PINYIN, "restored": original_source},
            focus=state,
            composingWindows=composing_windows,
            events={"providerRequests": 0, "userMessages": 0, "draftPreserved": True},
            screens={"blockedContainsChineseAndWarning": True, "afterRightArrowContainsChinese": True},
        )
    except Exception as error:
        report["error"] = type(error).__name__ + ": " + str(error)[:400]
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
