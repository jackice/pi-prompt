"""仅检查显式授权的本地媒体身份；不解码、不扫描关键帧。"""
import argparse
from functools import wraps
import hashlib
import json
import math
import os
from pathlib import Path
import signal
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import threading

INPUT_LIMITS = ['-protocol_whitelist', 'file', '-format_whitelist',
                'mov,matroska,webm,avi,mpeg,mpegvideo,ogg,asf',
                '-probesize', '1048576', '-analyzeduration', '5000000']


def resolve_tool(executable):
    resolved = shutil.which(executable)
    if resolved is None:
        raise FileNotFoundError('工具不存在')
    path = Path(resolved).resolve(strict=True)
    value = path.stat()
    if not stat.S_ISREG(value.st_mode):
        raise ValueError('工具不是常规文件')
    return str(path), identity(value)


def identity(value):
    return (value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns)


def wait_tool(process, output, errors, cancel, deadline):
    finished = threading.Event()
    failures = []
    def kill_group():
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    def monitor():
        while not finished.is_set():
            if cancel.is_set() or time.monotonic() >= deadline:
                failures.append(TimeoutError('工具取消或预算耗尽'))
            elif os.fstat(output.fileno()).st_size > 262144 or os.fstat(errors.fileno()).st_size > 65536:
                failures.append(ValueError('工具输出超限'))
            if failures:
                kill_group()
                return
            finished.wait(0.01)
    watcher = threading.Thread(target=monitor)
    watcher.start()
    try:
        process.wait()
        exited_at = time.monotonic()
    finally:
        finished.set()
        kill_group()
        process.wait()
        watcher.join()
    if failures:
        raise failures[0]
    if cancel.is_set() or exited_at >= deadline:
        raise TimeoutError('工具退出时已取消或预算耗尽')
    if process.returncode or os.fstat(output.fileno()).st_size > 262144 or os.fstat(errors.fileno()).st_size > 65536:
        raise ValueError('工具失败或输出超限')
    return exited_at


def cancellable_inspect(function):
    @wraps(function)
    def wrapped(path, tool):
        cancel = threading.Event()
        previous = {}
        def interrupt(_signal, _frame):
            cancel.set()
        try:
            for sig in (signal.SIGINT, signal.SIGTERM):
                previous[sig] = signal.signal(sig, interrupt)
            return function(path, tool, cancel)
        finally:
            for sig, handler in previous.items():
                signal.signal(sig, handler)
    return wrapped


@cancellable_inspect
def tool_version(_path, tool, cancel):
    with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
        if cancel.is_set():
            raise TimeoutError('版本查询已取消')
        process = subprocess.Popen([tool, '-version'], stdout=output, stderr=errors, start_new_session=True)
        wait_tool(process, output, errors, cancel, time.monotonic() + 2)
        output.seek(0)
        return output.readline(4096).decode('utf-8', errors='replace').strip()


@cancellable_inspect
def inspect(path, tool, cancel):
    started = time.monotonic()
    descriptor = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    with os.fdopen(descriptor, 'rb') as source:
        before = os.fstat(source.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size > 1024 ** 3:
            raise ValueError('输入必须是最多1GiB的本地常规文件')
        digest = hashlib.sha256()
        while chunk := source.read(1024 * 1024):
            if cancel.is_set():
                raise TimeoutError('摘要已取消')
            digest.update(chunk)
            if time.monotonic() - started > 6:
                raise TimeoutError('流式摘要超过6秒')
        if identity(before) != identity(os.fstat(source.fileno())):
            raise ValueError('摘要期间源文件变化')
    hash_ms = (time.monotonic() - started) * 1000
    probe_started = time.monotonic()
    with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
        command = [tool, '-v', 'error', *INPUT_LIMITS, '-show_entries',
                   'format=duration,size:stream=index,codec_type,codec_name,width,height,duration,sample_aspect_ratio:stream_disposition=attached_pic:stream_side_data=rotation', '-of', 'json', str(path)]
        if cancel.is_set():
            raise TimeoutError('探测已取消，未启动工具')
        process = subprocess.Popen(command, stdout=output, stderr=errors, start_new_session=True)
        deadline = time.monotonic() + 4
        wait_tool(process, output, errors, cancel, deadline)
        output.seek(0)
        metadata = json.load(output)
    probe_ms = (time.monotonic() - probe_started) * 1000
    videos = [stream for stream in metadata.get('streams', [])
              if stream.get('codec_type') == 'video' and not stream.get('disposition', {}).get('attached_pic')]
    if not videos:
        raise ValueError('没有真实视频流')
    video = videos[0]
    duration = float(video.get('duration') or metadata.get('format', {}).get('duration') or 0)
    width, height = video.get('width'), video.get('height')
    if not math.isfinite(duration) or not 0 < duration <= 1800:
        raise ValueError('视频时长不在预算内')
    if (type(width) is not int or type(height) is not int or not 0 < width <= 8192
            or not 0 < height <= 8192 or width * height > 16777216):
        raise ValueError('视频尺寸不在预算内')
    sar = video.get('sample_aspect_ratio')
    if sar is not None and sar not in ('N/A', '0:1'):
        parts = sar.split(':')
        if len(parts) != 2:
            raise ValueError('视频显示比例无效')
        numerator, denominator = map(float, parts)
        ratio = numerator / denominator if denominator else math.nan
        if (not math.isfinite(ratio) or ratio <= 0 or width * ratio > 8192
                or width * height * ratio > 16777216):
            raise ValueError('视频显示比例超出预算')
    if identity(before) != identity(path.stat()):
        raise ValueError('探测期间源文件变化')
    return dict(schemaVersion=1, scope='bounded metadata and streaming digest only; not performance acceptance',
                sha256=digest.hexdigest(), bytes=before.st_size, metadata=metadata,
                hashMs=hash_ms, probeMs=probe_ms,
                elapsedMs=(time.monotonic() - started) * 1000, sourceIdentityStable=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--input', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--ffprobe', default='ffprobe')
    args = parser.parse_args()
    if args.output.exists():
        parser.error('报告已存在，不覆盖历史证据')
    script_hash = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    tool, tool_identity = resolve_tool(args.ffprobe)
    result = inspect(args.input.resolve(strict=True), tool)
    if identity(Path(tool).stat()) != tool_identity:
        raise ValueError('检查期间工具变化')
    result['toolFileIdentity'] = list(tool_identity)
    if script_hash != hashlib.sha256(Path(__file__).read_bytes()).hexdigest():
        raise ValueError('检查期间脚本变化')
    result['scriptSha256'] = script_hash
    with args.output.open('x') as output:
        json.dump(result, output, ensure_ascii=False, indent=2)
        output.write('\n')
    print(json.dumps(dict(bytes=result['bytes'], sourceIdentityStable=True)))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(json.dumps(dict(status='FAIL', errorType=type(error).__name__)), file=sys.stderr)
        sys.exit(1)
