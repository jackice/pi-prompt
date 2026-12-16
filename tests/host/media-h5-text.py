#!/usr/bin/env python3
"""H5 文本视频：官方 Pi + 生产 index.ts + 本地 provider/独立 JSONL 双证据。"""
import argparse
import base64
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import select
import shlex
import shutil
import struct
import subprocess
import sys
import tempfile

if not __debug__:
    raise RuntimeError('禁止 Python -O 跳过验收')
HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
ENTRY = ROOT / 'index.ts'
FIXTURE = HERE / 'media-h5-text.ts'
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('h4', HERE / 'media-h4-text.py')
h4 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h4)
h1, rows = h4.h1, h4.rows


def summarize(content):
    blocks = [{'type': 'text', 'text': content}] if isinstance(content, str) else content
    images = []
    for block in blocks:
        if block['type'] == 'image':
            data = base64.b64decode(block['data'], validate=True)
            image = {'mime': block['mimeType'], 'sha256': hashlib.sha256(data).hexdigest(), 'bytes': len(data)}
            if len(data) >= 24 and data[:8] == b'\x89PNG\r\n\x1a\n':
                image['width'], image['height'] = struct.unpack('>II', data[16:24])
            images.append(image)
    return {'text': ''.join(b['text'] for b in blocks if b['type'] == 'text'),
            'blockTypes': [b['type'] for b in blocks], 'images': images}


def generate_videos(work, ffmpeg, ffprobe):
    paths, evidence = [], []
    for suffix, codec in [('mp4', ['-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac']),
                          ('mov', ['-c:v', 'mpeg4', '-c:a', 'aac']),
                          ('webm', ['-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'libopus'])]:
        path = work / ('中文 短片.' + suffix)
        subprocess.run([ffmpeg, '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
                        'testsrc2=size=160x90:rate=12:duration=1.2', '-f', 'lavfi', '-i',
                        'sine=frequency=660:duration=1.2', *codec, '-pix_fmt', 'yuv420p', '-shortest', '-y', str(path)],
                       check=True, capture_output=True, timeout=5)
        probe = json.loads(subprocess.run([ffprobe, '-v', 'error', '-show_entries',
            'stream=codec_type:format=duration', '-of', 'json', str(path)], check=True, capture_output=True,
            text=True, timeout=3).stdout)
        assert sorted(s['codec_type'] for s in probe['streams']) == ['audio', 'video'], probe
        paths.append(path)
        evidence.append({'format': suffix, 'durationSeconds': float(probe['format']['duration']),
                         'sourceStreams': ['video', 'audio'], 'bytes': path.stat().st_size,
                         'sha256': hashlib.sha256(path.read_bytes()).hexdigest()})
    return paths, evidence


class Host(h4.Host):
    def __init__(self, pi, work, files, ffmpeg, ffprobe, *, enabled=True, show_images=False,
                 video_enabled=True, slow=False):
        self.work, self.files = work, files
        work.mkdir()
        self.trace, self.raw = work / 'events.jsonl', work / 'terminal.bin'
        self.sessions = work / 'sessions'
        # macOS Unix socket 路径上限；场景名不放进 socket 文件名。
        self.sock = work.parent / (hashlib.sha256(work.name.encode()).hexdigest()[:10] + '.sock')
        self.token = 0
        self.scratch = work / 'tmp'
        self.scratch.mkdir()
        self.process_log = work / 'decoder-pids'
        self.slow_active = work / 'slow-active'
        if slow:
            # 透明包装器只为取消用例中的真实 FFmpeg 增加输入限速和公开 PID。
            wrapper = work / 'slow-ffmpeg'
            wrapper.write_text('#!/bin/sh\nprintf "%s\\n" "$$" >> ' + shlex.quote(str(self.process_log))
                + '\nif [ -f ' + shlex.quote(str(self.slow_active)) + ' ]; then\n  exec '
                + shlex.quote(ffmpeg) + ' -re "$@"\nfi\nexec ' + shlex.quote(ffmpeg) + ' "$@"\n')
            wrapper.chmod(0o700)
            ffmpeg = str(wrapper)
        agent = work / 'agent'
        agent.mkdir()
        (agent / 'settings.json').write_text(json.dumps({'radiusIntroShown': True, 'theme': 'dark',
            'terminal': {'images': 'auto', 'showImages': show_images}}))
        attachments = {'enabled': enabled}
        if video_enabled is not None:
            attachments['video'] = {'enabled': video_enabled, 'ffmpegPath': ffmpeg, 'ffprobePath': ffprobe}
        (agent / 'pi-prompt.json').write_text(json.dumps({'attachments': attachments,
            'sessionTitle': {'autoName': False}, 'composerPredictions': {'enabled': False}, 'git': {'enabled': False}}))
        self.env = dict(PATH=os.environ['PATH'], HOME=str(work), TERM='xterm-256color', TMPDIR=str(self.scratch),
            PI_CODING_AGENT_DIR=str(agent), PI_TELEMETRY='0', PI_HYPERLINKS='0', MEDIA_H5_LOG=str(self.trace))
        command = [pi, '--offline', '--no-approve', '--no-mcp', '-nc', '-ne', '--no-skills',
            '--no-prompt-templates', '--no-tools', '--session-dir', str(self.sessions), '-e', str(ENTRY),
            '-e', str(FIXTURE), '--provider', 'media-h5-fixture', '--model', 'local']
        self.tmux('new-session', '-d', '-x', '150', '-y', '42', '/bin/sh', '-c',
            'read -r start; exec "$@"', 'media-h5', *command)
        self.tmux('pipe-pane', '-t', '0:0.0', 'cat > ' + shlex.quote(str(self.raw)))
        self.tmux('send-keys', 'Enter')
        try:
            self.wait_event('ready')
            self.screen_until(lambda text: 'H5 本地验收' in text or 'local' in text, '原生编辑器初始化')
            self.barrier()
        except Exception:
            self.close()
            raise

    def barrier(self):
        self.token += 1
        offset = len(rows(self.trace))
        self.send('/media-h5-barrier ' + str(self.token))
        return self.wait_event('barrier', offset, lambda row: row['token'] == str(self.token))

    def disk(self):
        users = []
        for path in sorted(self.sessions.rglob('*.jsonl')):
            for row in rows(path):
                if row.get('type') == 'message' and row['message']['role'] == 'user':
                    users.append({'id': row['id'], **summarize(row['message']['content'])})
        return users

    def state(self, path, status):
        pattern = re.compile(r'#\d+ ' + re.escape(path.name) + r'[^\n]*\b' + status + r'\b[^\n]*', re.I)
        screen = self.screen_until(lambda text: h1.WIDGET_TITLE in text and
            bool(pattern.search(text.split(h1.WIDGET_TITLE)[-1])), '未显示 ' + status + ' ' + path.name)
        return pattern.search(screen.split(h1.WIDGET_TITLE)[-1]).group(0)

    def add_video(self, path):
        self.command('add ' + json.dumps(str(path), ensure_ascii=False))
        self.state(path, 'ready')
        self.command('list')
        line = self.state(path, 'ready')
        assert 'video-contact-sheet' in line, line
        assert re.search(r'6\s*(?:帧|frames?)', line, re.I), line
        assert '960×360' in line, line
        assert str(path) not in self.screen(), self.safe(self.screen())
        return {'listedKind': 'video-contact-sheet', 'sampledFrames': 6, 'width': 960, 'height': 360}

    def delivery(self, mark, text, source, *, dimensions=(960, 360)):
        self.barrier()
        events = rows(self.trace)[mark[0]:]
        providers = [r['latest'] for r in events if r['event'] == 'provider']
        users = [{k: r[k] for k in ('text', 'blockTypes', 'images')} for r in events if r['event'] == 'user']
        disk = [{k: r[k] for k in ('text', 'blockTypes', 'images')} for r in self.disk() if r['id'] not in mark[1]]
        assert len(providers) == 1 and providers == users == disk, ('ordered-provider-user-jsonl', providers, users, disk)
        message = providers[0]
        assert message['text'] == text, message
        assert all(kind in ('text', 'image') for kind in message['blockTypes']), message
        assert message['blockTypes'].count('image') == 1 and len(message['images']) == 1, message
        image = message['images'][0]
        assert image['mime'] == 'image/png' and (image.get('width'), image.get('height')) == dimensions, image
        inputs = [r for r in events if r['event'] == 'input']
        assert len(inputs) == 1 and inputs[0]['source'] == source, inputs
        assert {k: inputs[0][k] for k in ('text', 'images')} == {k: message[k] for k in ('text', 'images')}, inputs
        # 模型/独立会话只含原文字与一张 PNG，绝无源路径、音轨或六张独立图片。
        assert not any(str(path) in json.dumps(message, ensure_ascii=False) for path in self.files), message
        return {'provider': message, 'sessionDisk': disk, 'inputSource': source,
                'onePngOnly': True, 'sourcePathInModel': False, 'audioBlocks': 0}

    def plain_delivery(self, mark, text):
        self.barrier()
        events = rows(self.trace)[mark[0]:]
        providers = [r['latest'] for r in events if r['event'] == 'provider']
        disk = [{k: r[k] for k in ('text', 'blockTypes', 'images')} for r in self.disk() if r['id'] not in mark[1]]
        expected = {'text': text, 'blockTypes': ['text'], 'images': []}
        assert providers == disk == [expected], (providers, disk)
        return {'provider': providers, 'sessionDisk': disk}

    def scratch_entries(self):
        return {str(path.relative_to(self.scratch)) for path in self.scratch.rglob('*')}

    def wait_decoder(self, before):
        # 真实 preparing UI 加 tmux 的有限等待；不探测生产私有状态。
        self.screen_until(lambda _text: self.process_log.exists() and len(self.process_log.read_text().splitlines()) > before,
                          '真实 FFmpeg 未启动')
        return [int(pid) for pid in self.process_log.read_text().splitlines()[before:]]


def process_exited(pid):
    # 内核进程退出通知，不循环 kill(0)/ps 检查。
    queue = select.kqueue()
    try:
        event = select.kevent(pid, filter=select.KQ_FILTER_PROC,
                             flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT, fflags=select.KQ_NOTE_EXIT)
        try:
            done = queue.control([event], 1, 3)
        except ProcessLookupError:
            return
        assert done and done[0].fflags & select.KQ_NOTE_EXIT, 'FFmpeg 未在取消后退出'
    finally:
        queue.close()


def exercise(pi, root, result, files, ffmpeg, ffprobe):
    modes = [('enabled-showImages-true', True, True, True, False),
             ('enabled-showImages-false', True, False, True, False),
             ('disabled-showImages-true', False, True, True, False),
             ('disabled-showImages-false', False, False, True, False),
             ('video-default-disabled', True, False, None, False),
             ('ffmpeg-missing', True, False, True, False),
             ('cancel-clear-reload', True, False, True, True)]
    for name, enabled, show_images, video_enabled, slow in modes:
        case = {'name': name, 'attachmentsEnabled': enabled, 'showImages': show_images,
                'videoEnabled': video_enabled, 'checks': []}
        result['scenarios'].append(case)
        host = None

        def check(label, action):
            item = {'name': label, 'status': 'RUNNING'}
            case['checks'].append(item)
            try:
                item['evidence'] = action()
                item['status'] = 'PASS'
            except Exception:
                item['status'] = 'FAIL'
                raise

        try:
            host = Host(pi, root / name, files, str(root / 'missing-ffmpeg') if name == 'ffmpeg-missing' else ffmpeg,
                        ffprobe, enabled=enabled, show_images=show_images, video_enabled=video_enabled, slow=slow)
            if not enabled:
                def disabled():
                    mark = host.mark()
                    host.command('add ' + json.dumps(str(files[0]), ensure_ascii=False))
                    screen = host.screen_until(lambda text: bool(re.search('禁用|未启用|disabled', text, re.I)), '禁用未拒绝')
                    assert h1.WIDGET_TITLE not in screen, screen
                    host.submit('H5_GLOBAL_DISABLED')
                    return host.plain_delivery(mark, 'H5_GLOBAL_DISABLED')
                check('global-disable-refuses-video-native-text-unchanged', disabled)
            elif video_enabled is None:
                def default_disabled():
                    mark = host.mark()
                    host.command('add ' + json.dumps(str(files[0]), ensure_ascii=False))
                    host.screen_until(lambda text: bool(re.search('视频[^\n]*(?:未启用|禁用)|video[^\n]*disabled', text, re.I)), '默认视频未明确拒绝')
                    host.command('list')
                    screen = host.screen()
                    assert not re.search(r'#[0-9]+[^\n]*ready', screen), screen
                    host.submit('H5_VIDEO_DEFAULT_DISABLED')
                    return host.plain_delivery(mark, 'H5_VIDEO_DEFAULT_DISABLED')
                check('video-default-disabled-refuses-no-model-image', default_disabled)
            elif name == 'ffmpeg-missing':
                def missing():
                    mark = host.mark()
                    host.command('add ' + json.dumps(str(files[0]), ensure_ascii=False))
                    failed = host.state(files[0], 'failed')
                    image = host.work / '仍可发送.png'
                    image.write_bytes(h4.png(20))
                    host.command('add ' + json.dumps(str(image), ensure_ascii=False))
                    host.state(image, 'ready')
                    # failed 不参与发送；移除失败条目后独立验证图片仍可发。
                    ordinal = re.match(r'#(\d+)', failed).group(1)
                    host.command('remove #' + ordinal)
                    host.submit('H5_IMAGE_WITHOUT_FFMPEG')
                    detail = host.delivery(mark, 'H5_IMAGE_WITHOUT_FFMPEG', 'interactive', dimensions=(2, 2))
                    assert detail['provider']['images'][0]['sha256'] == hashlib.sha256(image.read_bytes()).hexdigest()
                    host.empty()
                    return {'videoState': 'failed', 'imageState': 'ready', **detail}
                check('missing-ffmpeg-fails-video-image-remains-sendable', missing)
            elif slow:
                for command in ('clear', '/reload'):
                    def cancel(command=command):
                        mark, baseline = host.mark(), host.scratch_entries()
                        host.slow_active.touch()
                        before = len(host.process_log.read_text().splitlines()) if host.process_log.exists() else 0
                        host.command('add ' + json.dumps(str(files[0]), ensure_ascii=False))
                        host.state(files[0], 'preparing')
                        pids = host.wait_decoder(before)
                        offset = len(rows(host.trace))
                        if command == 'clear':
                            host.command('clear')
                        else:
                            host.send('/reload')
                            host.wait_event('ready', offset)
                        for pid in pids:
                            process_exited(pid)
                        host.empty()
                        assert host.scratch_entries() == baseline, ('临时目录残留', host.scratch_entries() - baseline)
                        assert host.counts() == mark[2], (mark[2], host.counts())
                        assert len(host.process_log.read_text().splitlines()) == before + len(pids), '取消后启动了新的解码进程'
                        # 取消后恢复真实 FFmpeg 原速，重新导入以验证未被旧任务复活/阻塞。
                        host.slow_active.unlink()
                        listed = host.add_video(files[1])
                        host.command('clear')
                        host.empty()
                        assert host.scratch_entries() == baseline, '完成后临时目录残留'
                        return {'cancelDuring': 'real-ffmpeg-preparing', 'command': command,
                                'decoderProcessesExited': len(pids), 'temporaryResidueBeyondBaseline': 0,
                                'modelCallsAfterCancel': 0, 'reimport': listed}
                    check('cancel-' + command.lstrip('/') + '-no-resurrection-no-process-or-temp-residue', cancel)
            else:
                for index, path in enumerate(files):
                    def submit_video(index=index, path=path):
                        listed = host.add_video(path)
                        mark = host.mark()
                        pure = index == 1
                        text = '' if pure else 'H5_' + path.suffix[1:].upper() + '_中文  双空格'
                        if pure:
                            host.command('send')
                            host.wait_event('settled', mark[0])
                        else:
                            host.submit(text)
                        host.empty()
                        return {'fixture': path.suffix[1:], **listed,
                                **host.delivery(mark, text, 'extension' if pure else 'interactive')}
                    check('production-' + path.suffix[1:] + ('-pure-send' if index == 1 else '-native-enter'), submit_video)
                def boundary():
                    host.command('status')
                    host.screen_until(lambda text: bool(re.search('均匀|uniform', text, re.I))
                        and bool(re.search('遗漏|漏掉|miss', text, re.I)), '未告知均匀采样遗漏边界')
                    return {'uniformSamplingLimitDisclosed': True}
                check('text-status-discloses-uniform-sampling-limit', boundary)
            case['status'] = 'PASS'
        except Exception as error:
            case['status'] = 'FAIL'
            case['error'] = str(error).replace(str(root), '<workspace>')
            if host:
                case['screen'] = host.safe(host.screen()).replace(str(root), '<workspace>')
        finally:
            if host:
                # 只归档摘要；JSONL 图片原文、源绝对路径与临时运行文件均不出隔离目录。
                case['events'] = rows(host.trace)
                case['sessionDiskUsers'] = host.disk()
                host.close()
                case['terminal'] = host.graphics()
                graphic = case['terminal']
                case['textOnlyTerminal'] = not (graphic['kittyApc'] or graphic['dcs'] or graphic['kittyPlaceholder'])
                if not case['textOnlyTerminal']:
                    case['status'] = 'FAIL'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('pi', nargs='?', default=shutil.which('pi'))
    parser.add_argument('output', nargs='?', type=Path, default=ROOT / 'docs/evidence/media-h5-text.json')
    args = parser.parse_args()
    if not args.pi:
        parser.error('未找到官方 Pi')
    ffmpeg, ffprobe = shutil.which('ffmpeg'), shutil.which('ffprobe')
    if not ffmpeg or not ffprobe:
        parser.error('fixture 生成需要本机真实 ffmpeg/ffprobe')
    version = subprocess.run([args.pi, '--version'], check=True, capture_output=True, text=True, timeout=4).stdout.strip()
    sources = [ENTRY, FIXTURE, Path(__file__).resolve(), HERE / 'media-h4-text.py', HERE / 'media-h1-text.py',
        ROOT / 'src/attachments/video.ts', ROOT / 'src/attachments/input.ts', ROOT / 'src/attachments/store.ts',
        ROOT / 'src/attachments/commands.ts', ROOT / 'src/attachments/submission.ts', ROOT / 'src/integration/pi.ts', ROOT / 'src/config.ts']
    result = {'schema': 1, 'scope': 'H5_PRODUCTION_VIDEO_CONTACT_SHEET_TEXT_ONLY',
        'recordedAt': datetime.now(timezone.utc).isoformat(), 'host': version, 'productionEntry': 'index.ts',
        'fixtureExtension': str(FIXTURE.relative_to(ROOT)),
        'command': 'python3 tests/host/media-h5-text.py pi docs/evidence/media-h5-text.json',
        'sourceSha256': {str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest() for p in sources},
        'scenarios': [], 'limitations': ['仅官方 Pi 1.9.1 离线本地 provider；不签收其他宿主/版本/真实远端服务',
            'G0-V 保持 BLOCKED；仅捕获终端字节排除图形协议，不作像素或图形质量验收',
            '短片固定1.2秒160×90且包含音轨；不覆盖长片/极端比例/VFR/旋转等单元测试范围',
            '取消仅观察公开命令、真实FFmpeg进程退出与隔离TMPDIR，无生产私有状态访问',
            '透明FFmpeg包装器仅加-re输入限速/PID记录，实际解码拼图与提交均由生产入口执行']}
    try:
        assert version == '1.9.1', ('仅签收官方 Pi 1.9.1', version)
        with tempfile.TemporaryDirectory(prefix='pi-media-h5-') as work:
            root = Path(work)
            files, result['fixtures'] = generate_videos(root, ffmpeg, ffprobe)
            exercise(args.pi, root, result, files, ffmpeg, ffprobe)
    except Exception as error:
        result['fatal'] = str(error)
    expected = {'enabled-showImages-true': 4, 'enabled-showImages-false': 4,
                'disabled-showImages-true': 1, 'disabled-showImages-false': 1,
                'video-default-disabled': 1, 'ffmpeg-missing': 1, 'cancel-clear-reload': 2}
    result['gate'] = {'status': 'PASS' if not result.get('fatal') and len(result['scenarios']) == len(expected)
        and all(case['status'] == 'PASS' and len(case['checks']) == expected[case['name']]
            and all(item['status'] == 'PASS' for item in case['checks']) for case in result['scenarios']) else 'FAIL',
        'graphicGate': 'BLOCKED_UNCHANGED'}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({k: ([{key: value for key, value in case.items() if key not in ('events', 'screen', 'sessionDiskUsers')}
        for case in v] if k == 'scenarios' else v) for k, v in result.items() if k in ('host', 'scenarios', 'gate', 'fatal')},
        ensure_ascii=False, indent=2))
    return 0 if result['gate']['status'] == 'PASS' else 1


if __name__ == '__main__':
    raise SystemExit(main())
