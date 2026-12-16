#!/usr/bin/env python3
"""H1 文本附件：官方 Pi 隔离 PTY，生产入口及命令，不使用附件替身。"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import struct
import subprocess
import tempfile
import time
import zlib

if not __debug__:
    raise RuntimeError('禁止使用 Python -O 跳过验收断言')

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
ENTRY = ROOT / 'index.ts'
FIXTURE = HERE / 'media-h1-text.ts'
ATTACHMENT_ROW = re.compile(r'#\d+[^\n]*(?:ready|failed|queued|preparing)', re.I)
WIDGET_TITLE = '附件 · 编号仅对应导入附件'


def png():
    # 真正生成带 CRC 的 2×2 RGB PNG，不借助 codec 或固定伪 header。
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
    rows = b'\0\xff\0\0\0\xff\0' + b'\0\0\0\xff\xff\xff\xff'
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 2, 2, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(rows)) + chunk(b'IEND', b''))


def rows(path):
    return [json.loads(line) for line in path.read_text().splitlines() if line] if path.exists() else []


class Host:
    def __init__(self, pi, work, enabled, show_images):
        self.work = work
        work.mkdir()
        self.trace = work / 'events.jsonl'
        self.raw = work / 'terminal.bin'
        self.sessions = work / 'sessions'
        self.sock = work / 'tmux.sock'
        self.token = 0
        agent = work / 'agent'
        agent.mkdir()
        (agent / 'settings.json').write_text(json.dumps({
            'radiusIntroShown': True, 'theme': 'dark',
            'terminal': {'images': 'auto', 'showImages': show_images},
        }))
        (agent / 'pi-prompt.json').write_text(json.dumps({
            'attachments': {'enabled': enabled}, 'sessionTitle': {'autoName': False},
            'composerPredictions': {'enabled': False}, 'git': {'enabled': False},
        }))
        self.env = dict(PATH=os.environ['PATH'], HOME=str(work), TERM='xterm-256color',
                        PI_CODING_AGENT_DIR=str(agent), PI_TELEMETRY='0', PI_HYPERLINKS='0',
                        MEDIA_H1_LOG=str(self.trace))
        command = [pi, '--offline', '--no-approve', '--no-mcp', '-nc', '-ne', '--no-skills',
                   '--no-prompt-templates', '--no-tools', '--session-dir', str(self.sessions),
                   '-e', str(ENTRY), '-e', str(FIXTURE), '--provider', 'media-h1-fixture', '--model', 'local']
        # 先装原始字节捕获再启动 Pi，避免遗漏启动期间的 APC/DCS。
        self.tmux('new-session', '-d', '-x', '150', '-y', '42', '/bin/sh', '-c',
                  'read -r start; exec "$@"', 'media-h1', *command)
        self.tmux('pipe-pane', '-t', '0:0.0', 'cat > ' + shlex.quote(str(self.raw)))
        self.tmux('send-keys', 'Enter')
        try:
            self.wait_event('ready')
            self.screen_until(lambda text: 'H1 本地验收' in text or 'local' in text, '原生编辑器初始化')
            self.barrier()
        except Exception:
            self.tmux('kill-server', check=False)
            raise

    def tmux(self, *args, check=True):
        return subprocess.run(['tmux', '-S', str(self.sock), '-f', '/dev/null', *args],
                              cwd=self.work, env=self.env, check=check, capture_output=True,
                              text=True, timeout=3).stdout

    def screen(self):
        return self.tmux('capture-pane', '-p', '-t', '0:0.0')

    def safe(self, value):
        return value.replace(str(self.work), '<workspace>')

    def wait_event(self, event, after=0, predicate=lambda row: True):
        until = time.monotonic() + 7
        while time.monotonic() < until:
            for row in rows(self.trace)[after:]:
                if row['event'] == event and predicate(row):
                    return row
            time.sleep(.02)
        raise AssertionError(self.safe(json.dumps({'missingEvent': event, 'events': rows(self.trace)[-10:],
                                                   'screen': self.screen()}, ensure_ascii=False)))

    def screen_until(self, predicate, label):
        until = time.monotonic() + 4
        while time.monotonic() < until:
            screen = self.screen()
            if predicate(screen):
                return screen
            time.sleep(.02)
        raise AssertionError(self.safe(label + '\n' + screen))

    def send(self, text):
        self.tmux('send-keys', '-l', text)
        self.tmux('send-keys', 'Enter')

    def barrier(self):
        self.token += 1
        token = str(self.token)
        offset = len(rows(self.trace))
        self.send('/media-h1-barrier ' + token)
        return self.wait_event('barrier', offset, lambda row: row['token'] == token)

    def command(self, args):
        self.send('/prompt-attach ' + args)
        self.barrier()

    def ready(self, filename, ordinal=None):
        pattern = re.compile(r'#' + (str(ordinal) if ordinal is not None else r'\d+') + r' ' + re.escape(filename) + r'[^\n]*ready', re.I)
        # ready 状态与文件名必须出现在同一真实 Widget/通知行，而非命令回显。
        return self.screen_until(lambda text: WIDGET_TITLE in text and bool(pattern.search(text.split(WIDGET_TITLE)[-1])), '未显示 ready 附件 ' + filename)

    def empty(self):
        self.command('list')
        return self.screen_until(lambda text: '当前没有附件。' in text and WIDGET_TITLE not in text, '清空后 list 未报告空列表或 Widget 未消失')

    def graphics(self):
        raw = self.raw.read_bytes() if self.raw.exists() else b''
        return {'bytes': len(raw), 'sha256': hashlib.sha256(raw).hexdigest(),
                'kittyApc': len(re.findall(rb'\x1b_G', raw)),
                'dcs': len(re.findall(rb'\x1bP', raw)),
                'kittyPlaceholder': raw.count(chr(0x10eeee).encode())}

    def close(self):
        # 真实原生退出；kill-server 仅用于清理失败用例的隔离进程。
        self.tmux('send-keys', 'C-u', 'C-d', check=False)
        self.tmux('kill-server', check=False)


def exercise(pi, root, result):
    image = png()
    assert zlib.decompress(image[41:-16]) == b'\0\xff\0\0\0\xff\0\0\0\0\xff\xff\xff\xff'
    result['fixture'] = {'format': 'PNG', 'width': 2, 'height': 2, 'bytes': len(image),
                         'sha256': hashlib.sha256(image).hexdigest(), 'unicodeAndSpaces': True}
    for name, enabled, show_images in [('enabled', True, True), ('showImages-false', True, False), ('disabled', False, False)]:
        case = {'name': name, 'attachmentsEnabled': enabled, 'showImages': show_images, 'checks': []}
        result['scenarios'].append(case)
        host = None

        def check(label, action):
            item = {'name': label, 'status': 'RUNNING'}
            case['checks'].append(item)
            try:
                detail = action()
                if detail is not None:
                    item['detail'] = detail
                item['status'] = 'PASS'
            except Exception:
                item['status'] = 'FAIL'
                raise

        try:
            host = Host(pi, root / name, enabled, show_images)
            fixtures = host.work / '中文 路径'
            fixtures.mkdir()
            first = fixtures / '小图 一.png'
            retry = fixtures / '稍后 图片.png'
            first.write_bytes(image)
            quoted = json.dumps(str(first), ensure_ascii=False)
            if not enabled:
                def disabled():
                    host.command('status')
                    host.screen_until(lambda text: re.search(r'disabled|已禁用|未启用', text, re.I), '没有禁用状态')
                    host.command('add ' + quoted)
                    host.command('list')
                    screen = host.screen_until(lambda text: re.search(r'disabled|已禁用|未启用', text, re.I), '禁用后命令未拒绝')
                    assert not ATTACHMENT_ROW.search(screen) and WIDGET_TITLE not in screen, screen
                    assert first.name not in screen, screen
                    return {'visibleAttachmentRows': 0, 'scope': '真实界面未出现附件 Widget；不反射检查内部 API 调用'}
                check('disabled-rejects-add-no-visible-widget', disabled)
            else:
                def add():
                    host.command('add ' + quoted)
                    host.ready(first.name, 1)
                    return {'ordinal': 1, 'state': 'ready', 'filename': first.name}
                check('production-add-quoted-unicode-path', add)

                def listed():
                    host.command('list')
                    screen = host.ready(first.name, 1)
                    assert str(fixtures) not in screen, host.safe(screen)
                    host.command('status')
                    host.screen_until(lambda text: '附件' in text and '纯文本模式' in text, 'status 未显示文本附件模式')
                    host.ready(first.name, 1)
                    return {'readyVisible': True, 'absolutePathVisible': False, 'textModeVisible': True}
                check('production-list-status-ready', listed)

                if name == 'enabled':
                    def failed_retry():
                        host.command('add ' + json.dumps(str(retry), ensure_ascii=False))
                        screen = host.screen_until(lambda text: WIDGET_TITLE in text and bool(re.search(r'#2 ' + re.escape(retry.name) + r'[^\n]*failed', text.split(WIDGET_TITLE)[-1], re.I)), '无 failed 条目')
                        assert str(fixtures) not in screen, host.safe(screen)
                        retry.write_bytes(image)
                        host.command('retry #2')
                        host.ready(retry.name, 2)
                        return {'ordinal': 2, 'before': 'failed', 'after': 'ready'}
                    check('missing-file-failed-real-file-retry', failed_retry)

                    def invalid_file():
                        host.command('add ' + json.dumps(str(fixtures), ensure_ascii=False))
                        host.screen_until(lambda text: bool(re.search(r'#3[^\n]*failed', text, re.I)), '目录未显示 failed')
                        host.command('remove #3')
                        host.screen_until(lambda text: WIDGET_TITLE in text and not re.search(r'#3[^\n]*failed', text.split(WIDGET_TITLE)[-1], re.I), '失败目录条目未移除')
                        return {'directory': 'failed', 'removed': True}
                    check('directory-rejected-and-failed-item-removable', invalid_file)

                    def remove():
                        host.command('remove #1')
                        host.screen_until(lambda text: WIDGET_TITLE in text and not re.search(r'#1[^\n]*ready', text.split(WIDGET_TITLE)[-1], re.I) and bool(re.search(r'#2[^\n]*ready', text.split(WIDGET_TITLE)[-1], re.I)), '删除不是仅影响指定附件')
                        return {'removed': 1, 'remaining': 2, 'stableOrdinal': True}
                    check('production-remove-stable-ordinal', remove)
                    host.command('add ' + quoted)
                    host.ready(first.name)

                def native_enter():
                    text = 'H4 原生 Enter：保留  双空格 + 中文🙂 并发送 ready 图片'
                    expected_images = 2 if name == 'enabled' else 1
                    offset = len(rows(host.trace))
                    host.send(text)
                    host.wait_event('settled', offset)
                    observed = rows(host.trace)[offset:]
                    inputs = [row for row in observed if row['event'] == 'input']
                    users = [row for row in observed if row['event'] == 'user']
                    providers = [row for row in observed if row['event'] == 'provider']
                    assert len(inputs) == len(users) == len(providers) == 1, observed
                    assert inputs[0]['source'] == 'interactive' and inputs[0]['text'] == text and inputs[0]['imageCount'] == expected_images, inputs
                    assert users[0]['text'] == text and users[0]['imageCount'] == expected_images, users
                    assert providers[0]['users'][-1] == {'text': text, 'imageCount': expected_images}, providers
                    host.barrier()
                    disk = [json.loads(line) for path in host.sessions.rglob('*.jsonl') for line in path.read_text().splitlines()]
                    persisted = [row['message'] for row in disk if row.get('type') == 'message' and row['message']['role'] == 'user']
                    assert len(persisted) == 1, persisted
                    content = persisted[0]['content']
                    blocks = [{'type': 'text', 'text': content}] if isinstance(content, str) else content
                    assert ''.join(block['text'] for block in blocks if block['type'] == 'text') == text, blocks
                    assert sum(block['type'] == 'image' for block in blocks) == expected_images, blocks
                    host.empty()
                    return {'text': text, 'inputImages': inputs[0]['imageCount'], 'providerImages': providers[0]['users'][-1]['imageCount'],
                            'diskImages': sum(block['type'] == 'image' for block in blocks), 'userMessages': len(persisted), 'draftRetained': False}
                check('native-enter-preserves-text-sends-ready-images-clears', native_enter)

                def cleared():
                    host.command('clear')
                    host.empty()
                    return {'activeRows': 0}
                check('production-clear', cleared)

                if name == 'enabled':
                    for command in ('/new', '/reload'):
                        def lifecycle(command=command):
                            host.command('add ' + quoted)
                            host.ready(first.name)
                            before = host.barrier()['session']
                            offset = len(rows(host.trace))
                            host.send(command)
                            ready = host.wait_event('ready', offset)
                            host.barrier()
                            host.empty()
                            assert (ready['session'] != before) if command == '/new' else (ready['session'] == before)
                            return {'command': command, 'sessionChanged': ready['session'] != before, 'activeRows': 0}
                        check('production-lifecycle-' + command[1:], lifecycle)
            case['events'] = rows(host.trace)
            case['status'] = 'PASS'
        except Exception as error:
            case['status'] = 'FAIL'
            case['error'] = host.safe(str(error)) if host else str(error).replace(str(root), '<workspace>')
            if host:
                case['events'] = rows(host.trace)
                case['screen'] = host.safe(host.screen())
        finally:
            if host:
                host.close()
                case['terminal'] = host.graphics()
                graphics = case['terminal']
                case['checks'].append({'name': 'no-kitty-apc-dcs-or-placeholder',
                                       'status': 'PASS' if not (graphics['kittyApc'] or graphics['dcs'] or graphics['kittyPlaceholder']) else 'FAIL'})
                if case['checks'][-1]['status'] == 'FAIL':
                    case['status'] = 'FAIL'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('pi', nargs='?', default=shutil.which('pi'))
    parser.add_argument('output', nargs='?', type=Path, default=ROOT / 'docs/evidence/media-h1-text.json')
    args = parser.parse_args()
    if not args.pi:
        parser.error('未找到官方 pi 可执行文件')
    result = {'schema': 1, 'scope': 'H1_TEXT_ONLY', 'recordedAt': datetime.now(timezone.utc).isoformat(),
              'productionEntry': 'index.ts',
              'fixtureExtension': 'tests/host/media-h1-text.ts',
              'command': f'python3 tests/host/media-h1-text.py {args.pi} docs/evidence/media-h1-text.json',
              'host': subprocess.run([args.pi, '--version'], capture_output=True, text=True, check=True, timeout=4).stdout.strip(),
              'sourceSha256': {str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest()
                               for path in [ENTRY, *sorted((ROOT / 'src').rglob('*.ts'))]},
              'scenarios': [], 'limitations': ['合成 PTY 仅验证生产文本命令与字节，不签收 Ghostty 像素图形门禁',
                                               '禁用场景通过真实界面验证无附件面板，内部未调用 setWidget 由单元测试覆盖',
                                               'H1 驱动随当前 H4 发送语义更新；完整故障/来源/排队矩阵见 media-h4-text.py，不验收视频']}
    try:
        with tempfile.TemporaryDirectory(prefix='pi-media-h1-') as work:
            exercise(args.pi, Path(work), result)
    except Exception as error:
        result['fatal'] = str(error)
    result['gate'] = {'status': 'PASS' if not result.get('fatal') and len(result['scenarios']) == 3
                      and all(case['status'] == 'PASS' for case in result['scenarios']) else 'FAIL',
                      'graphicGate': 'BLOCKED_UNCHANGED'}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({'host': result['host'], 'gate': result['gate'],
                      'scenarios': [{key: value for key, value in case.items() if key not in ('events', 'screen')}
                                    for case in result['scenarios']],
                      **({'fatal': result['fatal']} if 'fatal' in result else {})}, ensure_ascii=False, indent=2))
    return 0 if result['gate']['status'] == 'PASS' else 1


if __name__ == '__main__':
    raise SystemExit(main())
