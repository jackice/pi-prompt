"""一次隔离批次的有限监管；SIGKILL 无法捕获，不保证回收脱离进程组的子孙。"""
import json
import os
from pathlib import Path
import signal
import subprocess
import time


def _events(path):
    rows = []
    valid = True
    for line in path.read_bytes().splitlines(keepends=True) if path.exists() else []:
        if not line.endswith(b'\n'):
            valid = False
            continue
        try:
            row = json.loads(line)
            if not isinstance(row, dict):
                raise ValueError()
            rows.append(row)
        except (UnicodeError, ValueError):
            valid = False
    return rows, valid


def run_batch(command, *, cwd, env, log_path, timeout, shutdown_timeout=2):
    """监督自己创建的进程组，原始事件只读；状态另写 sidecar。"""
    path = Path(log_path)
    if path.exists() or path.with_suffix('.supervisor.json').exists():
        raise FileExistsError(path)
    received = []
    handlers = {}
    process = None
    status = 'incomplete'
    forced = False
    def interrupted(signum, _frame):
        received.append(signum)
    def send_group(signum):
        try:
            os.killpg(process.pid, signum)
        except ProcessLookupError:
            pass
    try:
        for sig in (signal.SIGINT, signal.SIGTERM):
            handlers[sig] = signal.signal(sig, interrupted)
        process = subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.PIPE,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                   start_new_session=True)
        deadline = time.monotonic() + timeout
        while True:
            rows, valid = _events(path)
            if received:
                status = 'interrupted'
                break
            if process.poll() is not None:
                break
            if rows and rows[-1].get('event') == 'end':
                break
            if time.monotonic() >= deadline:
                status = 'timeout'
                break
            time.sleep(0.02)
    except KeyboardInterrupt:
        received.append(signal.SIGINT)
        status = 'interrupted'
    finally:
        try:
            if process is not None:
                if process.stdin and not process.stdin.closed:
                    try:
                        process.stdin.close()
                    except BrokenPipeError:
                        pass
                if received or status == 'timeout':
                    forced = True
                    send_group(signal.SIGTERM)
                try:
                    process.wait(timeout=shutdown_timeout)
                except subprocess.TimeoutExpired:
                    forced = True
                    send_group(signal.SIGTERM)
                    try:
                        process.wait(timeout=shutdown_timeout)
                    except subprocess.TimeoutExpired:
                        send_group(signal.SIGKILL)
                        try:
                            process.wait(timeout=shutdown_timeout)
                        except subprocess.TimeoutExpired:
                            pass
                # 即使直接子进程已退出，也不能遗留继承同组的 RPC 子孙。
                send_group(signal.SIGKILL)
                rows, valid = _events(path)
                end = rows[-1] if rows and rows[-1].get('event') == 'end' else {}
                if received:
                    status = 'interrupted'
                elif status != 'timeout' and valid and not forced and process.returncode == 0 and end.get('status') in ('complete', 'passed'):
                    status = 'complete'
                dispatch = [r.get('scenario') for r in rows if r.get('event') == 'dispatch']
                results = [r.get('scenario') for r in rows if r.get('event') == 'result']
                state = {'status': status, 'returncode': process.returncode,
                         'dispatched': len(dispatch), 'results': len(results),
                         'pendingScenarios': [x for x in dispatch if x not in results],
                         'timedOut': status == 'timeout', 'signals': received,
                         'cleaned': process.returncode is not None, 'forcedTermination': forced}
                path.with_suffix('.supervisor.json').write_text(json.dumps(state, indent=2) + '\n')
        finally:
            for sig, handler in handlers.items():
                signal.signal(sig, handler)
    return 0 if status == 'complete' else 1
