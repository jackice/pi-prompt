"""授权视频的有界阶段测量；非生产prepare或终端可见基准。"""
import argparse
import binascii
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
import platform
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import threading
import time

SPEC = importlib.util.spec_from_file_location('media_input', Path(__file__).with_name('media-h0-input.py'))
INPUT = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(INPUT)


def run_tool(command, cancel, deadline):
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        if cancel.is_set() or time.monotonic() >= deadline:
            raise TimeoutError('阶段已取消或预算已耗尽，未启动工具')
        started = time.monotonic()
        process = subprocess.Popen(command, stdout=out, stderr=err, start_new_session=True)
        exited_at = INPUT.wait_tool(process, out, err, cancel, deadline)
    return (exited_at - started) * 1000


def validate_png(data, dimensions):
    if len(data) > 3 * 1024 * 1024 or data[:8] != b'\x89PNG\r\n\x1a\n':
        raise ValueError('PNG签名或预算无效')
    offset, chunks, has_data = 8, 0, False
    while offset + 12 <= len(data):
        size = int.from_bytes(data[offset:offset + 4], 'big')
        kind = data[offset + 4:offset + 8]
        end = offset + 12 + size
        if end > len(data):
            raise ValueError('PNG块截断')
        payload = data[offset + 8:offset + 8 + size]
        if binascii.crc32(kind + payload) & 0xffffffff != int.from_bytes(data[end - 4:end], 'big'):
            raise ValueError('PNG块CRC错误')
        if chunks == 0:
            if kind != b'IHDR' or size != 13 or tuple(int.from_bytes(payload[i:i + 4], 'big') for i in (0, 4)) != dimensions:
                raise ValueError('PNG头或几何错误')
        elif kind == b'IHDR':
            raise ValueError('PNG重复头')
        has_data |= kind == b'IDAT' and size > 0
        if kind == b'IEND':
            if size or end != len(data) or not has_data:
                raise ValueError('PNG结尾或图像数据错误')
            return
        offset, chunks = end, chunks + 1
    raise ValueError('PNG缺少结尾')


def measure(path, ffprobe, ffmpeg, stage, workers, timeout):
    baseline = INPUT.identity(path.stat())
    result = INPUT.inspect(path, ffprobe)
    result.update(schemaVersion=1, scope='seek-thumbnail and tile stages only; not production or visible preview',
                  stage=stage, workers=workers, threadsPerTool=1, cacheClass='uncontrolled', samples=[])
    if stage == 'inspect':
        return result
    video = next(s for s in result['metadata']['streams'] if s.get('codec_type') == 'video' and not s.get('disposition', {}).get('attached_pic'))
    duration = float(video.get('duration') or result['metadata']['format']['duration'])
    cancel = threading.Event()
    previous = {}
    def interrupt(_signum, _frame):
        cancel.set()
    for sig in (signal.SIGINT, signal.SIGTERM):
        previous[sig] = signal.signal(sig, interrupt)
    try:
        with tempfile.TemporaryDirectory(prefix='media-h0-stages-') as directory:
            os.chmod(directory, 0o700)
            directory = Path(directory)
            started = time.monotonic()
            deadline = started + timeout
            def extract(index):
                target = directory / f'{index}.png'
                target.touch(mode=0o600, exist_ok=False)
                at = duration * (index + 0.5) / 6
                elapsed = run_tool([ffmpeg, '-nostdin', '-v', 'error', '-threads', '1',
                    *INPUT.INPUT_LIMITS, '-ss', str(at), '-i', str(path), '-map', f"0:{video['index']}",
                    '-frames:v', '1', '-vf', 'scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2',
                    '-threads', '1', '-filter_threads', '1', '-fs', '3145728', '-y', str(target)], cancel, deadline)
                if not target.exists() or target.stat().st_size > 3 * 1024 * 1024:
                    raise ValueError('缩略图缺失或超限')
                validate_png(target.read_bytes(), (320, 180))
                os.chmod(target, 0o600)
                return dict(index=index, timestampSeconds=at, elapsedMs=elapsed)
            with ThreadPoolExecutor(max_workers=workers) as pool:
                futures = [pool.submit(extract, i) for i in range(6)]
                try:
                    for future in as_completed(futures):
                        result['samples'].append(future.result())
                except BaseException:
                    cancel.set()
                    for future in futures:
                        future.cancel()
                    raise
            result['extractWindowMs'] = (time.monotonic() - started) * 1000
            tile_started = time.monotonic()
            target = directory / 'sheet.png'
            target.touch(mode=0o600, exist_ok=False)
            result['tileMs'] = run_tool([ffmpeg, '-nostdin', '-v', 'error', '-threads', '1',
                '-protocol_whitelist', 'file', '-framerate', '1', '-i', str(directory / '%d.png'),
                '-vf', 'tile=3x2', '-frames:v', '1', '-threads', '1', '-filter_threads', '1', '-fs', '3145728', '-y', str(target)], cancel, deadline)
            if target.stat().st_size > 3 * 1024 * 1024:
                raise ValueError('拼图字节预算超限')
            data = target.read_bytes()
            validate_png(data, (960, 360))
            os.chmod(target, 0o600)
            result['tileMs'] = (time.monotonic() - tile_started) * 1000
            result.update(outputSha256=hashlib.sha256(data).hexdigest(), outputBytes=len(data),
                          width=960, height=360, frameCount=6, stageTotalMs=(time.monotonic()-started)*1000)
            result['samples'].sort(key=lambda row: row['index'])
            if INPUT.identity(path.stat()) != baseline:
                raise ValueError('阶段运行期间源文件变化')
        result['temporaryDirectoryRemoved'] = True
        return result
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--input', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--stage', choices=('inspect', 'contact-sheet'), required=True)
    parser.add_argument('--workers', type=int, choices=(1, 3, 6), default=3)
    parser.add_argument('--iterations', type=int, choices=range(1, 21), default=1)
    parser.add_argument('--timeout', type=float, default=10)
    parser.add_argument('--ffmpeg', default='ffmpeg')
    parser.add_argument('--ffprobe', default='ffprobe')
    args = parser.parse_args()
    if not 0 < args.timeout <= 60 or args.output.exists():
        parser.error('超时必须在(0,60]，输出不得已存在')
    scripts = (Path(__file__), Path(INPUT.__file__))
    script_hashes = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in scripts}
    versions = {}
    tools = {'ffprobe': args.ffprobe}
    if args.stage == 'contact-sheet':
        tools['ffmpeg'] = args.ffmpeg
    tool_identities = {}
    for name, executable in tools.items():
        tools[name], tool_identities[name] = INPUT.resolve_tool(executable)
        versions[name] = INPUT.tool_version(None, tools[name])
    args.ffprobe = tools['ffprobe']
    if args.stage == 'contact-sheet':
        args.ffmpeg = tools['ffmpeg']
    started_at = datetime.now(timezone.utc).isoformat()
    sampling_started = time.monotonic()
    path = args.input.resolve(strict=True)
    runs = []
    for index in range(args.iterations):
        try:
            runs.append(measure(path, args.ffprobe, args.ffmpeg, args.stage, args.workers, args.timeout))
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
            print(json.dumps(dict(status='FAIL', scope='incomplete stage sampling; no success report published',
                                  errorType=type(error).__name__, stage=args.stage,
                                  requestedIterations=args.iterations, completedIterations=len(runs),
                                  failedIteration=index + 1)), file=sys.stderr)
            return 1
    if len({run['sha256'] for run in runs}) != 1:
        raise ValueError('采样轮次间源内容变化')
    sampling_ms = (time.monotonic() - sampling_started) * 1000
    for run in runs:
        run['measuredPipelineMs'] = run['elapsedMs'] + run.get('stageTotalMs', 0)
    result = dict(schemaVersion=2, scope='repeated stage-only measurements; uncontrolled cache; not H0 acceptance',
                  stage=args.stage, iterations=args.iterations, runs=runs,
                  startedAt=started_at, samplingFinishedAt=datetime.now(timezone.utc).isoformat(),
                  samplingWallMs=sampling_ms,
                  configuration=dict(workers=args.workers, threadsPerTool=1, stageTimeoutSeconds=args.timeout,
                                     frameCount=6 if args.stage == 'contact-sheet' else 0,
                                     cacheClass='uncontrolled', percentileMethod='nearest-rank',
                                     pipelineScope='identity hash + probe + optional extraction/tile; excludes model normalization and terminal preview'))
    summary = {}
    metrics = ('hashMs', 'probeMs', 'elapsedMs', 'measuredPipelineMs')
    if args.stage == 'contact-sheet':
        metrics += ('extractWindowMs', 'tileMs', 'stageTotalMs')
    for metric in metrics:
        ordered = sorted(run[metric] for run in runs)
        summary[metric] = dict(p50=ordered[(len(ordered) - 1) // 2],
                               p95=ordered[18] if len(ordered) == 20 else None)
    result['summary'] = summary
    if script_hashes != {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in scripts}:
        raise ValueError('采样期间测量脚本变化')
    for name, executable in tools.items():
        if INPUT.identity(Path(executable).stat()) != tool_identities[name]:
            raise ValueError('采样期间工具变化')
    result['toolFileIdentity'] = {name: list(value) for name, value in tool_identities.items()}
    result['environment'] = dict(python=platform.python_version(), system=platform.system(),
                                 release=platform.release(), machine=platform.machine(), tools=versions)
    result['scriptSha256'] = script_hashes
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', dir=args.output.parent, prefix='.media-report-', delete=False) as output:
            temporary = Path(output.name)
            json.dump(result, output, ensure_ascii=False, indent=2)
            output.write('\n')
            output.flush()
            os.fsync(output.fileno())
        os.link(temporary, args.output)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    print(json.dumps(dict(stage=args.stage, iterations=args.iterations, summary=result.get('summary'))))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(json.dumps(dict(status='FAIL', scope='stage measurement, not a successful performance sample',
                              errorType=type(error).__name__)), file=sys.stderr)
        sys.exit(1)
