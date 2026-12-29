#!/usr/bin/env python3
"""H4：官方 Pi 1.9.1 + 真正 index.ts；摘要 provider/独立 JSONL 双证据。"""
import argparse
import base64
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import zlib

if not __debug__:
    raise RuntimeError('禁止 Python -O 跳过验收')
HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
ENTRY = ROOT / 'index.ts'
FIXTURE = HERE / 'media-h4-text.ts'
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('h1', HERE / 'media-h1-text.py')
h1 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h1)
rows = h1.rows


def png(seed):
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
    pixels = b''.join(b'\0' + bytes((seed, 10, 240, 40, seed, 100)) for _ in range(2))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 2, 2, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(pixels)) + chunk(b'IEND', b''))


def digest(data):
    return {'mime': 'image/png', 'sha256': hashlib.sha256(data).hexdigest()}


def summarize(content):
    blocks = [{'type': 'text', 'text': content}] if isinstance(content, str) else content
    return {'text': ''.join(b['text'] for b in blocks if b['type'] == 'text'),
            'images': [{'mime': b['mimeType'], 'sha256': hashlib.sha256(base64.b64decode(b['data'])).hexdigest()}
                       for b in blocks if b['type'] == 'image']}


class Host(h1.Host):
    def __init__(self, pi, work, enabled=True, show_images=False, no_auth=False, extra_extensions=(), extra_env=None,
                 video_config=None, keybindings=None, skip_barrier=False, pre_extensions=(), sources_entry=None,
                 sources_before=False, session_file=None, prompt_entry=None):
        self.work = work
        work.mkdir()
        self.trace, self.raw = work / 'events.jsonl', work / 'terminal.bin'
        self.sessions, self.sock = work / 'sessions', work / 'tmux.sock'
        self.release, self.token = work / 'release', 0
        self.a, self.b, self.native = png(20), png(70), png(120)
        self.files = [work / '中文 小图一.png', work / '小图二.png']
        for path, data in zip(self.files, (self.a, self.b)):
            path.write_bytes(data)
        agent = work / 'agent'
        agent.mkdir()
        (agent / 'settings.json').write_text(json.dumps({'radiusIntroShown': True, 'theme': 'dark',
            'terminal': {'images': 'auto', 'showImages': show_images}}))
        if keybindings:
            (agent / 'keybindings.json').write_text(json.dumps(keybindings))
        if sources_entry:
            (agent / 'pi-sources.json').write_text(json.dumps({}))
        attachments_config = {'enabled': enabled}
        if video_config:
            attachments_config['video'] = video_config
        (agent / 'pi-prompt.json').write_text(json.dumps({'attachments': attachments_config,
            'sessionTitle': {'autoName': False}, 'composerPredictions': {'enabled': False}, 'git': {'enabled': False}}))
        self.env = dict(PATH=os.environ['PATH'], HOME=str(work), TERM='xterm-256color',
            PI_CODING_AGENT_DIR=str(agent), PI_TELEMETRY='0', PI_HYPERLINKS='0', MEDIA_H4_LOG=str(self.trace),
            MEDIA_H4_RELEASE=str(self.release), MEDIA_H4_IMAGE=base64.b64encode(self.a).decode(),
            MEDIA_H4_NATIVE=base64.b64encode(self.native).decode())
        if no_auth:
            self.env['MEDIA_H4_NO_AUTH'] = '1'
        if extra_env:
            self.env.update(extra_env)
        # 实际独立前置模块，然后生产入口，然后独立后置模块。均由官方加载器加载。
        before = work / 'before.ts'
        before.write_text('export { before as default } from ' + json.dumps(str(FIXTURE)) + ';\n')
        source_args = ['-e', str(sources_entry)] if sources_entry else []
        entry_args = ['-e', str(prompt_entry or ENTRY)]
        session_args = ['--session', str(session_file)] if session_file else ['--session-dir', str(self.sessions)]
        command = [pi, '--offline', '--no-approve', '--no-mcp', '-nc', '-ne', '--no-skills',
            '--no-prompt-templates', '--no-tools', *session_args, '-e', str(before),
            *[argument for extension in pre_extensions for argument in ('-e', str(extension))],
            *(source_args if sources_before else []),
            *entry_args, '-e', str(FIXTURE),
            *[argument for extension in extra_extensions for argument in ('-e', str(extension))],
            *([] if sources_before else source_args),
            '--provider', 'media-h4-fixture', '--model', 'local']
        self.tmux('new-session', '-d', '-x', '150', '-y', '42', '/bin/sh', '-c',
            'read -r start; exec "$@"', 'media-h4', *command)
        self.tmux('pipe-pane', '-t', '0:0.0', 'cat > ' + shlex.quote(str(self.raw)))
        self.tmux('send-keys', 'Enter')
        try:
            self.wait_event('ready')
            self.screen_until(lambda text: 'H4 本地验收' in text or 'local' in text, '原生编辑器初始化')
            if not skip_barrier:
                self.barrier()
        except Exception:
            self.close()
            raise

    def barrier(self):
        self.token += 1
        offset = len(rows(self.trace))
        self.send('/media-h4-barrier ' + str(self.token))
        return self.wait_event('barrier', offset, lambda row: row['token'] == str(self.token))

    def ready(self, filename, ordinal=None):
        pattern = re.compile(r'#' + (str(ordinal) if ordinal is not None else r'\d+') + r' ' + re.escape(filename) + r'[^\n]*ready', re.I)
        return self.screen_until(lambda text: h1.WIDGET_TITLE in text and bool(pattern.search(text.split(h1.WIDGET_TITLE)[-1])), '未显示 ready ' + filename)

    def add(self, index=0):
        self.command('add ' + json.dumps(str(self.files[index]), ensure_ascii=False))
        self.ready(self.files[index].name)

    def empty(self):
        self.command('list')
        return self.screen_until(lambda text: '当前没有附件。' in text and h1.WIDGET_TITLE not in text, '附件未释放')

    def pending(self):
        self.command('status')
        return self.screen_until(lambda text: h1.WIDGET_TITLE in text and bool(re.search('未确认|预留', text.split(h1.WIDGET_TITLE)[-1])), '没有未确认/预留状态')

    def disk(self):
        users = []
        for path in sorted(self.sessions.rglob('*.jsonl')):
            for row in rows(path):
                if row.get('type') == 'message' and row['message']['role'] == 'user':
                    users.append({'id': row['id'], **summarize(row['message']['content'])})
        return users

    def counts(self):
        events = rows(self.trace)
        return {'provider': sum(r['event'] == 'provider' for r in events),
                'user': sum(r['event'] == 'user' for r in events), 'disk': len(self.disk())}

    def mark(self):
        return (len(rows(self.trace)), {row['id'] for row in self.disk()}, self.counts())

    def assert_delivery(self, mark, expected, providers=None):
        self.barrier()
        events = rows(self.trace)[mark[0]:]
        actual_provider = [r['latest'] for r in events if r['event'] == 'provider']
        actual_user = [{key: r[key] for key in ('text', 'images')} for r in events if r['event'] == 'user']
        actual_disk = [{key: r[key] for key in ('text', 'images')} for r in self.disk() if r['id'] not in mark[1]]
        assert actual_provider == (expected if providers is None else providers), ('provider', actual_provider, expected)
        assert actual_user == expected, ('user', actual_user, expected)
        assert actual_disk == expected, ('disk', actual_disk, expected)
        return {'before': mark[2], 'after': self.counts(), 'provider': actual_provider, 'disk': actual_disk}

    def discard(self, cancel=False):
        self.send('/prompt-attach discard-unconfirmed')
        self.screen_until(lambda text: 'Yes' in text and ('丢弃' in text or '放弃' in text), '未显示真实人工确认')
        if cancel:
            self.tmux('send-keys', 'Escape')
        else:
            self.tmux('send-keys', 'Up', 'Enter')
        self.screen_until(lambda text: 'enter select  escape/ctrl+c cancel' not in text, '原生确认选择器未关闭')
        self.barrier()
        if cancel:
            self.pending()
        else:
            self.empty()

    def submit(self, text, key='Enter'):
        offset = len(rows(self.trace))
        self.tmux('send-keys', '-l', text)
        self.tmux('send-keys', key)
        self.wait_event('settled', offset)


def exercise(pi, root, result):
    for mode in ('enabled', 'showImages-false', 'disabled', 'no-auth'):
        case = {'name': mode, 'checks': []}
        result['scenarios'].append(case)
        host = None

        def check(name, action):
            entry = {'name': name, 'status': 'RUNNING'}
            case['checks'].append(entry)
            try:
                entry['evidence'] = action()
                entry['status'] = 'PASS'
            except Exception:
                entry['status'] = 'FAIL'
                raise

        try:
            host = Host(pi, root / mode, enabled=mode != 'disabled', show_images=mode == 'enabled', no_auth=mode == 'no-auth')
            a, b, native = map(digest, (host.a, host.b, host.native))
            value = lambda text, images: {'text': text, 'images': images}
            if mode == 'disabled':
                def disabled():
                    mark = host.mark()
                    host.command('add ' + json.dumps(str(host.files[0]), ensure_ascii=False))
                    screen = host.screen_until(lambda text: '禁用' in text or '未启用' in text or 'disabled' in text.lower(), '禁用命令没有拒绝')
                    assert h1.WIDGET_TITLE not in screen, screen
                    host.submit('H4_DISABLED')
                    return host.assert_delivery(mark, [value('H4_DISABLED', [])])
                check('disabled-native-text-unchanged-no-attachment', disabled)
            elif mode == 'no-auth':
                def no_auth():
                    host.add()
                    mark = host.mark()
                    host.send('H4_NO_AUTH')
                    host.wait_event('after_input', mark[0], lambda row: row['text'] == 'H4_NO_AUTH')
                    host.screen_until(lambda text: 'API key' in text or 'auth' in text.lower(), '无授权未显示宿主错误')
                    host.pending()
                    detail = host.assert_delivery(mark, [])
                    host.barrier()
                    assert host.counts() == mark[2]
                    host.discard(cancel=True)
                    host.discard()
                    assert host.counts() == mark[2]
                    return detail
                check('interactive-no-auth-retains-no-resend', no_auth)
            elif mode == 'showImages-false':
                def no_images():
                    host.add()
                    mark = host.mark()
                    host.submit('H4_SHOW_IMAGES_FALSE')
                    host.empty()
                    return host.assert_delivery(mark, [value('H4_SHOW_IMAGES_FALSE', [a])])
                check('showImages-false-normal-submission', no_images)
            else:
                def merged():
                    host.add(0)
                    host.add(1)
                    mark = host.mark()
                    host.submit('H4_NATIVE')
                    host.empty()
                    detail = host.assert_delivery(mark, [value('H4_NATIVE', [native, a, b])])
                    before = [r for r in rows(host.trace)[mark[0]:] if r['event'] == 'before_input']
                    after = [r for r in rows(host.trace)[mark[0]:] if r['event'] == 'after_input']
                    assert len(before) == len(after) == 1 and after[0]['source'] == 'interactive'
                    return detail
                check('native-plus-two-imports-ordered-transform-once', merged)

                def pure():
                    host.add()
                    mark = host.mark()
                    offset = len(rows(host.trace))
                    host.command('send')
                    host.wait_event('settled', offset)
                    host.empty()
                    detail = host.assert_delivery(mark, [value('', [a])])
                    incoming = [r for r in rows(host.trace)[mark[0]:] if r['event'] == 'after_input']
                    assert len(incoming) == 1 and incoming[0]['source'] == 'extension'
                    return detail
                check('production-image-only-send-confirmed-cleared', pure)

                def empty():
                    host.add()
                    mark = host.mark()
                    host.tmux('send-keys', 'Enter')
                    detail = host.assert_delivery(mark, [])
                    host.ready(host.files[0].name)
                    host.command('clear')
                    host.empty()
                    return detail
                check('empty-enter-does-not-send-ready-draft', empty)

                def conflict():
                    host.add()
                    host.send('/media-h4-editor-conflict')
                    host.wait_event('editor_armed')
                    mark = host.mark()
                    host.send('/prompt-attach send')
                    host.wait_event('editor_injected', mark[0])
                    host.screen_until(lambda text: '未提交草稿' in text, '已有原生编辑器草稿被覆盖')
                    host.tmux('send-keys', 'C-u')
                    host.ready(host.files[0].name)
                    detail = host.assert_delivery(mark, [])
                    host.command('clear')
                    host.empty()
                    return detail
                check('existing-editor-draft-rejects-explicit-send', conflict)

                for text, expected in [('H4_HANDLED', []), ('H4_STRIP', [value('H4_STRIP', [])]),
                                       ('H4_REPLACE', [value('H4_REPLACE', [native])]),
                                       ('H4_PRE_HANDLED', [value('H4_PRE_HANDLED', [a])]),
                                       ('H4_AMBIGUOUS', [value('H4_AMBIGUOUS', [a])])]:
                    def unconfirmed(text=text, expected=expected):
                        host.add()
                        mark = host.mark()
                        host.send(text)
                        if expected:
                            host.wait_event('settled', mark[0])
                        else:
                            host.wait_event('handled', mark[0])
                        screen = host.pending()
                        ordinal = re.search(r'#(\d+) [^\n]* · reserved', screen.split(h1.WIDGET_TITLE)[-1]).group(1)
                        detail = host.assert_delivery(mark, expected)
                        after = host.counts()
                        host.command('send')
                        host.command('retry #' + ordinal)
                        host.command('clear')
                        host.command('remove #' + ordinal)
                        host.pending()
                        host.barrier()
                        assert host.counts() == after, (text, after, host.counts())
                        host.discard(cancel=True)
                        assert host.counts() == after
                        host.discard()
                        assert host.counts() == after
                        return detail
                    check(text.lower() + '-retains-no-resend-discard-cancel-confirm', unconfirmed)

                for mutation in ('clone', 'text', 'interleave'):
                    def source(mutation=mutation):
                        # 新会话清除上一用例外来来源歧义；不直接重置生产内部状态。
                        offset = len(rows(host.trace))
                        host.send('/new')
                        host.wait_event('ready', offset)
                        host.barrier()
                        host.add()
                        host.send('/media-h4-pre ' + mutation)
                        host.barrier()
                        mark = host.mark()
                        host.command('send')
                        host.wait_event('settled', mark[0])
                        host.pending()
                        expected = ([value('前置改写文字', [a])] if mutation == 'text' else
                                    [value('', [a])] * (2 if mutation == 'interleave' else 1))
                        detail = host.assert_delivery(mark, expected)
                        count = host.counts()
                        host.discard()
                        assert host.counts() == count
                        return detail
                    check('async-pre-source-' + mutation + '-unconfirmed', source)

                for behavior, key in [('steer', 'Enter'), ('followUp', 'M-Enter'), ('abort', 'Enter')]:
                    def queued(behavior=behavior, key=key):
                        host.release.unlink(missing_ok=True)
                        offset = len(rows(host.trace))
                        host.send('HOLD_' + behavior)
                        host.wait_event('provider', offset)
                        host.add()
                        mark = host.mark()
                        text = 'H4_QUEUE_' + behavior
                        host.tmux('send-keys', '-l', text)
                        host.tmux('send-keys', key)
                        hook = host.wait_event('after_input', mark[0], lambda row: row['text'] == text)
                        assert hook['streamingBehavior'] == ('steer' if behavior == 'abort' else behavior), hook
                        if behavior == 'abort':
                            host.tmux('send-keys', 'Escape')
                            host.wait_event('settled', mark[0])
                            host.screen_until(lambda screen: text in screen, '中断未恢复排队编辑器草稿')
                            host.tmux('send-keys', 'C-u')
                            host.pending()
                            detail = host.assert_delivery(mark, [])
                            host.discard()
                        else:
                            host.release.touch()
                            host.wait_event('settled', mark[0])
                            host.empty()
                            detail = host.assert_delivery(mark, [value(text, [a])])
                        return detail
                    check('native-streaming-' + behavior, queued)

                def old():
                    offset = len(rows(host.trace))
                    host.send('/media-h4-old')
                    host.wait_event('settled', offset)
                    host.add()
                    mark = host.mark()
                    host.send('H4_OLD')
                    host.wait_event('handled', mark[0])
                    host.pending()
                    detail = host.assert_delivery(mark, [])
                    host.discard()
                    return detail
                check('old-identical-jsonl-record-does-not-confirm-new-attempt', old)

                for command in ('/media-h4-tree', '/new', '/reload'):
                    def lifecycle(command=command):
                        host.add()
                        mark = host.mark()
                        host.send('H4_HANDLED')
                        host.wait_event('handled', mark[0])
                        host.pending()
                        count = host.counts()
                        offset = len(rows(host.trace))
                        host.send(command)
                        if command == '/media-h4-tree':
                            event = host.wait_event('tree_result', offset)
                            assert not event['cancelled'], event
                            host.tmux('send-keys', 'C-u')
                        else:
                            host.wait_event('ready', offset)
                        host.barrier()
                        host.empty()
                        assert host.counts() == count, (command, count, host.counts())
                        return {'counts': count, 'after': host.counts()}
                    check('production-lifecycle-' + command[1:] + '-clears-pending', lifecycle)
            case['status'] = 'PASS'
        except Exception as error:
            case['status'] = 'FAIL'
            case['error'] = host.safe(str(error)) if host else str(error).replace(str(root), '<workspace>')
            if host:
                case['screen'] = host.safe(host.screen())
        finally:
            if host:
                case['events'] = rows(host.trace)
                case['sessionDiskUsers'] = host.disk()
                host.close()
                case['terminal'] = host.graphics()
                graphics = case['terminal']
                case['textOnlyTerminal'] = not (graphics['kittyApc'] or graphics['dcs'] or graphics['kittyPlaceholder'])
                if not case['textOnlyTerminal']:
                    case['status'] = 'FAIL'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('pi', nargs='?', default=shutil.which('pi'))
    parser.add_argument('output', nargs='?', type=Path, default=ROOT / 'docs/evidence/media-h4-text.json')
    args = parser.parse_args()
    if not args.pi:
        parser.error('未找到官方 Pi')
    host = subprocess.run([args.pi, '--version'], capture_output=True, text=True, check=True, timeout=4).stdout.strip()
    result = {'schema': 1, 'scope': 'H4_PRODUCTION_TEXT_ONLY', 'recordedAt': datetime.now(timezone.utc).isoformat(),
        'host': host, 'productionEntry': 'index.ts', 'fixtureExtension': str(FIXTURE.relative_to(ROOT)),
        'command': f'python3 tests/host/media-h4-text.py {args.pi} docs/evidence/media-h4-text.json',
        'sourceSha256': {str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest() for path in
                        [ENTRY, FIXTURE, Path(__file__).resolve(), HERE / 'media-h1-text.py', ROOT / 'src/attachments/submission.ts', ROOT / 'src/attachments/commands.ts', ROOT / 'src/attachments/store.ts', ROOT / 'src/integration/pi.ts'] if path.exists()},
        'scenarios': [], 'limitations': ['仅官方1.9.1本地离线模型；不签收图形/视频/其他版本',
            'native已有图由独立前置input transform提供；未实测操作系统Ctrl+V',
            '后置handled/strip/replace不承诺fail-closed，验收保留不重发',
            'sendUserMessage返回void由官方公开API及H0证明；本生产验收以extension input、provider和独立JSONL确认，不拦截生产API',
            '已有草稿拒绝用公开onTerminalInput+setEditorText注入真实编辑器冲突；不宣称普通slash命令自然保留草稿']}
    try:
        assert host == '1.9.1', ('只签收官方 Pi 1.9.1', host)
        with tempfile.TemporaryDirectory(prefix='pi-media-h4-') as work:
            exercise(args.pi, Path(work), result)
    except Exception as error:
        result['fatal'] = str(error)
    expected_checks = {'enabled': 19, 'showImages-false': 1, 'disabled': 1, 'no-auth': 1}
    result['gate'] = {'status': 'PASS' if not result.get('fatal') and len(result['scenarios']) == len(expected_checks)
        and all(case['status'] == 'PASS' and len(case['checks']) == expected_checks[case['name']]
                and all(check['status'] == 'PASS' for check in case['checks']) for case in result['scenarios']) else 'FAIL',
        'graphicGate': 'BLOCKED_UNCHANGED'}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({key: value if key != 'scenarios' else [{k: v for k, v in case.items() if k not in ('events', 'screen', 'sessionDiskUsers')} for case in value]
                      for key, value in result.items() if key in ('host', 'scenarios', 'gate', 'fatal')}, ensure_ascii=False, indent=2))
    return 0 if result['gate']['status'] == 'PASS' else 1


if __name__ == '__main__':
    raise SystemExit(main())
