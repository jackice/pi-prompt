#!/usr/bin/env python3
"""H0 Widget：官方 Pi + 真实 pi-ui/image；合成 PTY 只证字节，不证像素。"""
import argparse
import base64
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import select
import shlex
import signal
import struct
import subprocess
import tempfile
import termios
import time
import zlib

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
DCS = re.compile(rb'\x1bPtmux;((?:\x1b\x1b|[^\x1b])*?)\x1b\\')
APC = re.compile(rb'\x1b_G([^;\x1b]*)(?:;([^\x1b]*))?\x1b\\')
PLACEHOLDER = chr(0x10eeee).encode()
FACTS = dict(controlled=True, tmux=True, nested=False, visible=True, clients=1, passthrough='on', outer='xterm-ghostty')


def png(red, blue, green=30):
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
    rows = b''.join(b'\0' + bytes([red, green, blue]) * 192 for _ in range(72))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 192, 72, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(rows)) + chunk(b'IEND', b'')


def capture(raw):
    commands = []
    for wrapper in DCS.finditer(raw):
        inner = wrapper.group(1).replace(b'\x1b\x1b', b'\x1b')
        for apc in APC.finditer(inner):
            params = dict(item.decode().split('=', 1) for item in apc.group(1).split(b',') if b'=' in item)
            commands.append(dict(offset=wrapper.start(), **params, payloadSha256=hashlib.sha256(apc.group(2) or b'').hexdigest()))
    bare = []
    for match in re.finditer(rb'(?<!\x1b)\x1b_G([^;\x1b]*)(?:;[^\x1b]*)?\x1b\\', raw):
        bare.append(dict(item.decode().split('=', 1) for item in match.group(1).split(b',') if b'=' in item))
    first_delete = next((row['offset'] for row in commands if row.get('a') == 'd'), None)
    cleanup = dict(commands=[row for row in commands if row['offset'] >= first_delete],
                   placeholders=raw[first_delete:].count(PLACEHOLDER)) if first_delete is not None else None
    return dict(bytes=len(raw), sha256=hashlib.sha256(raw).hexdigest(), commands=commands, cleanupTail=cleanup,
                uploads=sum(row.get('a') == 't' for row in commands), placements=sum(row.get('a') == 'p' for row in commands),
                deletes=[int(row['i']) for row in commands if row.get('a') == 'd'], placeholders=raw.count(PLACEHOLDER),
                bareGraphics=len(bare), bareCommands=bare, firstPlaceholderOffset=raw.find(PLACEHOLDER))


# stop() 可在 shutdown 前转存活动 placement/placeholder；只对首个删除之后的清理段断言零图片。
# 完整退出段仍保留，禁止将前面的宿主重绘误归到 terminal.write。
def cleanup_only(output):
    tail = output['cleanupTail']
    return tail is not None and tail['placeholders'] == 0 and all(
        row.get('a') == 'd' and row.get('d') == 'I' and 'i' in row
        and row['payloadSha256'] == hashlib.sha256(b'').hexdigest() for row in tail['commands'])


class Host:
    def __init__(self, pi, work, mode, settings=None, facts=None):
        self.work = work
        work.mkdir()
        self.log = work / 'events.jsonl'
        agent = work / 'agent'
        agent.mkdir()
        (agent / 'settings.json').write_text(json.dumps({'radiusIntroShown': True, 'terminal': settings or {'images': 'auto', 'showImages': True}}))
        fixtures = work / 'fixtures.json'
        fixtures.write_text(json.dumps([base64.b64encode(png(240, 20)).decode(), base64.b64encode(png(20, 240)).decode()]))
        env = dict(PATH=os.environ['PATH'], HOME=str(work), TERM='tmux-256color', TMUX=str(work / 'synthetic.sock') + ',1,0',
                   PI_HYPERLINKS='0', PI_TELEMETRY='0', MEDIA_WIDGET_LOG=str(self.log), MEDIA_WIDGET_FIXTURES=str(fixtures),
                   MEDIA_WIDGET_FACTS=json.dumps(facts or FACTS))
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 36, 100, 0, 0))
        self.master = master
        self.raw = bytearray()
        command = [pi, '--agent-dir', str(agent), '--offline', '-ne', '-nc', '-na', '--no-mcp', '-ns', '-np',
                   '--no-session', '--no-tools', '--model', 'media-widget/local', '--tui-mode', mode, '-e', str(HERE / 'media-widget.ts')]
        self.process = subprocess.Popen(command, env=env, cwd=work, stdin=slave, stdout=slave, stderr=slave)
        os.close(slave)
        self.until(lambda rows: any(row['event'] == 'ready' for row in rows))
        self.drain(0.15)

    def rows(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()] if self.log.exists() else []

    def drain(self, duration):
        until = time.monotonic() + duration
        while time.monotonic() < until and select.select([self.master], [], [], max(0, until - time.monotonic()))[0]:
            try:
                data = os.read(self.master, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not data:
                break
            self.raw.extend(data)

    def until(self, predicate, timeout=7):
        until = time.monotonic() + timeout
        while time.monotonic() < until:
            self.drain(0.03)
            rows = self.rows()
            if predicate(rows):
                return rows
            if self.process.poll() is not None:
                break
        raise AssertionError({'events': self.rows(), 'terminal': bytes(self.raw[-3000:]).decode(errors='replace')})

    def send(self, text, event='command'):
        count = sum(row['event'] == event for row in self.rows())
        start = len(self.raw)
        os.write(self.master, (text + '\r').encode())
        self.until(lambda rows: sum(row['event'] == event for row in rows) > count)
        self.drain(0.12)
        return capture(bytes(self.raw[start:]))

    def close(self):
        if self.process.poll() is None:
            self.process.terminate()
        try:
            self.process.wait(timeout=1)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=2)
        self.drain(0.02)
        (self.work / 'terminal.bin').write_bytes(self.raw)
        os.close(self.master)


def byte_cases(pi, root):
    results = []
    for mode, passthrough in [('regular', 'on'), ('fullscreen', 'on'), ('regular', 'all'), ('fullscreen', 'all')]:
        label = mode if passthrough == 'on' else mode + '-all'
        facts = {**FACTS, 'passthrough': passthrough}
        host = Host(pi, root / label, mode, facts=facts)
        phases = {}
        try:
            phases['single'] = host.send('/media-widget single')
            phases['double'] = host.send('/media-widget double')
            before = len(host.raw)
            for _ in range(20):
                host.send('/media-widget redraw')
            phases['redraw20'] = capture(bytes(host.raw[before:]))
            before = len(host.raw)
            for _ in range(3):
                host.send('/media-widget request')
            phases['independentRequests'] = capture(bytes(host.raw[before:]))
            before = len(host.raw)
            fcntl.ioctl(host.master, termios.TIOCSWINSZ, struct.pack('HHHH', 36, 18, 0, 0))
            host.process.send_signal(signal.SIGWINCH)
            host.drain(0.2)
            phases['narrow18'] = capture(bytes(host.raw[before:]))
            fcntl.ioctl(host.master, termios.TIOCSWINSZ, struct.pack('HHHH', 36, 100, 0, 0))
            host.process.send_signal(signal.SIGWINCH)
            host.drain(0.15)
            phases['remove'] = host.send('/media-widget remove')
            phases['clear'] = host.send('/media-widget clear')
            host.send('/media-widget double')
            phases['replace'] = host.send('/media-widget replace')
            results.append(dict(name=label, phases=phases, events=host.rows()))
        finally:
            host.close()
        host = Host(pi, root / f'{label}-narrow-first', mode, facts=facts)
        try:
            fcntl.ioctl(host.master, termios.TIOCSWINSZ, struct.pack('HHHH', 36, 18, 0, 0))
            host.process.send_signal(signal.SIGWINCH)
            host.drain(0.1)
            first = host.send('/media-widget double')
            before = len(host.raw)
            fcntl.ioctl(host.master, termios.TIOCSWINSZ, struct.pack('HHHH', 36, 100, 0, 0))
            host.process.send_signal(signal.SIGWINCH)
            host.drain(0.2)
            results.append(dict(name=f'{label}-narrow-first', first=first, widened=capture(bytes(host.raw[before:])), events=host.rows()))
        finally:
            host.close()
        for action in ['unmount', 'reload', 'new', 'quit']:
            host = Host(pi, root / f'{label}-{action}', mode, facts=facts)
            try:
                host.send('/media-widget double')
                start = len(host.raw)
                if action in ['reload', 'new']:
                    host.send('/' + action, 'shutdown')
                    host.drain(0.3)
                else:
                    host.send('/media-widget ' + action)
                    host.drain(0.15)
                results.append(dict(name=f'{label}-{action}', output=capture(bytes(host.raw[start:])), events=host.rows()))
            finally:
                host.close()
    disabled = [
        ('showImages-false', {'images': 'auto', 'showImages': False}, FACTS),
        ('forced-kitty', {'images': 'kitty', 'showImages': True}, FACTS),
        ('images-off', {'images': 'off', 'showImages': True}, FACTS),
        ('uncontrolled', None, {**FACTS, 'controlled': False}),
        ('hidden-pane', None, {**FACTS, 'visible': False}), ('nested-tmux', None, {**FACTS, 'nested': True}),
        ('unknown-outer', None, {**FACTS, 'outer': 'unknown'}), ('multiple-clients', None, {**FACTS, 'clients': 2}),
        ('passthrough-off', None, {**FACTS, 'passthrough': 'off'}), ('not-tmux', None, {**FACTS, 'tmux': False}),
    ]
    for name, settings, facts in disabled:
        host = Host(pi, root / name, 'fullscreen', settings, facts)
        try:
            output = host.send('/media-widget double')
            shutdown = host.send('/media-widget quit')
            assert output['commands'] == shutdown['commands'] == [], (output, shutdown)
            assert output['placeholders'] == shutdown['placeholders'] == 0, (output, shutdown)
            assert not next(row for row in host.rows() if row['event'] == 'ready')['enabled']
            results.append(dict(name=name, output=output, shutdown=shutdown, events=host.rows(), terminalFacts='合成测试输入，非真实终端探测验收'))
        finally:
            host.close()
    return results


def visual_cases(pi, out, keyboard_only=False):
    work = Path(tempfile.mkdtemp(prefix='pi-media-widget-visual-'))
    title = 'MEDIA_WIDGET_H0_' + work.name.rsplit('-', 1)[-1]
    socket = str(work / 'tmux.sock')
    agent = work / 'agent'
    agent.mkdir()
    (agent / 'settings.json').write_text(json.dumps({'radiusIntroShown': True, 'terminal': {'images': 'auto', 'showImages': True},
        'toolUi': {'enabled': True, 'images': {'enabled': True, 'maxWidthCells': 18, 'maxHeightCells': 4},
                   'tools': {'read': {'enabled': True, 'layout': 'omp'}}}}))
    read_image = work / 'read-green.png'
    read_image.write_bytes(png(20, 20, 240))
    fixtures = work / 'fixtures.json'
    fixtures.write_text(json.dumps([base64.b64encode(png(240, 20)).decode(), base64.b64encode(png(20, 240)).decode()]))
    trace = work / 'events.jsonl'
    env = {key: value for key, value in os.environ.items() if key not in ['TMUX', 'TMUX_PANE']}
    env.update(MEDIA_WIDGET_ENV='real', MEDIA_WIDGET_LOG=str(trace), MEDIA_WIDGET_FIXTURES=str(fixtures),
               MEDIA_WIDGET_READ=str(read_image), PI_CODING_AGENT_DIR=str(agent), TERM_PROGRAM='ghostty', HOME=str(work))
    def tmux(*args, check=True):
        return subprocess.run(['tmux', '-S', socket, *args], env=env, cwd=work, capture_output=True, text=True, timeout=4, check=check).stdout.strip()
    def rows():
        return [json.loads(line) for line in trace.read_text().splitlines()] if trace.exists() else []
    def wait(predicate):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if predicate(rows()):
                return
            time.sleep(0.04)
        raise AssertionError(rows())
    def command(text, event='command', target='probe:0.0'):
        count = sum(row['event'] == event for row in rows())
        tmux('send-keys', '-t', target, '-l', text)
        tmux('send-keys', '-t', target, 'Enter')
        wait(lambda events: sum(row['event'] == event for row in events) > count)
        time.sleep(0.15)
    def screenshot(name):
        # 只截新建探针窗口；不归档桌面上用户其它窗口。
        # CoreGraphics 按唯一固定标题筛选，避免 System Events 同名多进程选错窗口/辅助权限。
        swift = '''import CoreGraphics; import Foundation
let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
let matches = windows.filter { ($0[kCGWindowOwnerName as String] as? String) == "Ghostty" && ($0[kCGWindowName as String] as? String) == CommandLine.arguments.last! }
guard matches.count == 1, let bounds = matches[0][kCGWindowBounds as String] as? [String: Any] else { exit(2) }
print(["X", "Y", "Width", "Height"].map { String(describing: bounds[$0]!) }.joined(separator: ","))'''
        rectangle = subprocess.check_output(['swift', '-e', swift, title], text=True, timeout=8).strip()
        path = out.parent / f'media-widget-{name}.png'
        subprocess.run(['/usr/sbin/screencapture', '-x', '-R' + rectangle, str(path)], check=True, timeout=5)
        from PIL import Image
        image = Image.open(path).convert('RGB')
        # 精确源色独立于 render 日志；只统计实际截图像素。
        pixels = list(image.get_flattened_data())
        counts = {color: pixels.count(rgb) for color, rgb in [('red', (240, 30, 20)), ('blue', (20, 30, 240)), ('green', (20, 240, 20))]}
        return dict(path=str(path.relative_to(ROOT)), pixels=counts)
    summary = dict(artifactDirectory=str(work), scope='新建独立 Ghostty 窗口 + 独立 tmux server，未触碰用户 pane/配置', screenshots=[])
    try:
        tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'probe', '-x', '120', '-y', '42', '/bin/zsh')
        tmux('set-option', '-g', 'allow-passthrough', 'on')
        tmux('set-option', '-g', 'status', 'off')
        subprocess.run(['open', '-na', 'Ghostty.app', '--args', '--config-default-files=false', '--title=' + title,
                        '-e', '/opt/homebrew/bin/tmux', '-S', socket, 'attach-session', '-t', 'probe'], check=True, timeout=5)
        deadline = time.monotonic() + 8
        while not tmux('list-clients'):
            if time.monotonic() > deadline:
                raise AssertionError('独立 Ghostty client 未附着')
            time.sleep(0.05)
        summary['pixelChecks'] = {}
        summary['sourceCaptures'] = []
        for passthrough in ['on', 'all']:
            tmux('set-option', '-g', 'allow-passthrough', passthrough)
            for mode in ['regular', 'fullscreen']:
                label = mode if passthrough == 'on' else mode + '-all'
                if keyboard_only:
                    label = 'keyboard-' + label
                before = sum(row['event'] == 'ready' for row in rows())
                source = work / (label + '.bin')
                tmux('pipe-pane', '-t', 'probe:0.0', 'cat > ' + shlex.quote(str(source)))
                cmd = [pi, '--agent-dir', str(agent), '--offline', '-ne', '-nc', '-na', '--no-mcp', '-ns', '-np', '--no-session',
                       '--tools', 'read', '--model', 'media-widget/local', '--tui-mode', mode,
                       '-e', str(HERE / 'media-widget.ts'), '-e', str(ROOT.parent / 'pi-tool-ui/dist/index.js')]
                tmux('send-keys', '-t', 'probe:0.0', '-l', shlex.join(cmd))
                tmux('send-keys', '-t', 'probe:0.0', 'Enter')
                wait(lambda events: sum(row['event'] == 'ready' for row in events) > before)
                time.sleep(0.3)
                def shot(stage):
                    item = screenshot(label + '-' + stage)
                    summary['screenshots'].append(item)
                    return item['pixels']
                if keyboard_only:
                    command('/media-widget double')
                    before_colors = shot('double')
                    quit_offset = source.stat().st_size
                    shutdown_count = sum(row['event'] == 'shutdown' for row in rows())
                    # 空编辑器的官方 Ctrl+D；不通过扩展 ctx.shutdown 触发。
                    tmux('send-keys', '-t', 'probe:0.0', 'C-d')
                    wait(lambda events: sum(row['event'] == 'shutdown' for row in events) > shutdown_count)
                    time.sleep(0.3)
                    colors = shot('ctrl-d-quit')
                    tmux('pipe-pane', '-t', 'probe:0.0')
                    output = capture(source.read_bytes()[quit_offset:])
                    summary['sourceCaptures'].append(dict(name=label, output=capture(source.read_bytes()), quit=output))
                    summary['pixelChecks'][label] = dict(beforeBoth=before_colors['red'] > 1000 and before_colors['blue'] > 1000,
                        ctrlDNoColors=all(value == 0 for value in colors.values()), directedOwnedExactlyOnce=sorted(output['deletes']) == [66051, 66052],
                        cleanupDeleteOnly=cleanup_only(output), hostReasonQuit=[row for row in rows() if row['event'] == 'shutdown'][-1]['reason'] == 'quit')
                    continue
                command('/media-widget single')
                single = shot('single')
                command('/media-widget double')
                double = shot('double')
                for _ in range(20):
                    command('/media-widget request')
                redraw = shot('redraw20')
                command('/media-widget remove')
                remove = shot('remove')
                command('/media-widget clear')
                clear = shot('clear')
                checks = dict(singleRed=single['red'] > 1000, doubleBoth=double['red'] > 1000 and double['blue'] > 1000,
                              redrawBoth=redraw['red'] > 1000 and redraw['blue'] > 1000,
                              removeOnlyBlue=remove['red'] == 0 and remove['blue'] > 1000,
                              clearNoColors=clear['red'] == clear['blue'] == 0)
                for action in ['replace', 'unmount', 'reload', 'new']:
                    command('/media-widget double')
                    if action in ['reload', 'new']:
                        command('/' + action, 'shutdown')
                        time.sleep(0.25)
                    else:
                        command('/media-widget ' + action)
                    colors = shot(action)
                    checks[action + 'NoColors'] = colors['red'] == colors['blue'] == 0
                    if action in ['replace', 'unmount']:
                        command('/new', 'shutdown')
                        time.sleep(0.2)
                command('/media-widget single')
                settled = sum(row['event'] == 'agent_settled' for row in rows())
                command('/media-widget read')
                wait(lambda events: sum(row['event'] == 'agent_settled' for row in events) > settled)
                time.sleep(0.4)
                # 宿主公开快捷键展开真实 read，非脚本伪造工具结果。
                tmux('send-keys', '-t', 'probe:0.0', 'C-o')
                time.sleep(0.35)
                coexist = shot('coexist-read')
                tmux('send-keys', '-t', 'probe:0.0', 'C-o')
                time.sleep(0.25)
                collapsed = shot('coexist-collapsed')
                checks['coexistRedGreen'] = coexist['red'] > 1000 and coexist['green'] > 1000
                checks['collapseKeepsWidget'] = collapsed['red'] > 1000 and collapsed['green'] == 0
                tmux('send-keys', '-t', 'probe:0.0', 'C-o')
                time.sleep(0.25)
                colors = shot('coexist-reopened')
                checks['reopenBoth'] = colors['red'] > 1000 and colors['green'] > 1000
                coexist_offset = source.stat().st_size
                command('/media-widget clear')
                colors = shot('coexist-widget-clear')
                checks['widgetClearKeepsRead'] = colors['red'] == 0 and colors['green'] > 1000
                coexist_clear = capture(source.read_bytes()[coexist_offset:])
                checks['widgetClearDirectedOnly'] = bool(coexist_clear['deletes']) and all(66051 <= image_id < 76051 for image_id in coexist_clear['deletes'])
                command('/media-widget single')
                command('/reload', 'shutdown')
                time.sleep(0.3)
                colors = shot('coexist-reload')
                checks['coexistReloadNoColors'] = colors['red'] == colors['green'] == 0
                command('/media-widget single')
                swapped = work / 'right-fixtures.json'
                swapped.write_text(json.dumps([base64.b64encode(png(20, 240)).decode()]))
                tmux('split-window', '-h', '-t', 'probe:0.0', '/bin/zsh')
                before = sum(row['event'] == 'ready' for row in rows())
                right = work / (label + '-right.bin')
                tmux('pipe-pane', '-t', 'probe:0.1', 'cat > ' + shlex.quote(str(right)))
                right_cmd = ['env', 'MEDIA_WIDGET_START_ID=76051', 'MEDIA_WIDGET_FIXTURES=' + str(swapped), *cmd]
                tmux('send-keys', '-t', 'probe:0.1', '-l', shlex.join(right_cmd))
                tmux('send-keys', '-t', 'probe:0.1', 'Enter')
                wait(lambda events: sum(row['event'] == 'ready' for row in events) > before)
                command('/media-widget single', target='probe:0.1')
                colors = shot('dual-both')
                checks['dualBoth'] = colors['red'] > 1000 and colors['blue'] > 1000
                left_offset = source.stat().st_size
                command('/media-widget clear')
                colors = shot('dual-left-clear')
                checks['dualClearKeepsRight'] = colors['red'] == 0 and colors['blue'] > 1000
                left_clear = capture(source.read_bytes()[left_offset:])
                checks['dualDeleteDoesNotTargetRight'] = 76051 not in left_clear['deletes'] and bool(left_clear['deletes'])
                command('/media-widget single')
                tmux('resize-pane', '-t', 'probe:0.0', '-x', '18')
                time.sleep(0.2)
                colors = shot('narrow18')
                checks['narrow18Both'] = colors['red'] > 1000 and colors['blue'] > 1000
                checks['narrow18ActualWidth'] = tmux('display-message', '-p', '-t', 'probe:0.0', '#{pane_width}') == '18'
                tmux('resize-pane', '-t', 'probe:0.0', '-x', '90')
                right_offset = right.stat().st_size
                command('/media-widget quit', target='probe:0.1')
                colors = shot('dual-right-quit')
                checks['rightQuitKeepsLeft'] = colors['red'] > 1000 and colors['blue'] == 0
                right_quit = capture(right.read_bytes()[right_offset:])
                checks['rightQuitDirectedOnly'] = right_quit['deletes'] == [76051] and cleanup_only(right_quit)
                tmux('pipe-pane', '-t', 'probe:0.1')
                summary['sourceCaptures'].append(dict(name=label + '-right', output=capture(right.read_bytes()), leftClear=left_clear, rightQuit=right_quit))
                tmux('kill-pane', '-t', 'probe:0.1')
                command('/media-widget double')
                quit_offset = source.stat().st_size
                command('/media-widget quit')
                time.sleep(0.3)
                colors = shot('quit')
                checks['quitNoColors'] = colors['red'] == colors['blue'] == 0
                tmux('pipe-pane', '-t', 'probe:0.0')
                quit_output = capture(source.read_bytes()[quit_offset:])
                checks['quitDeleteOnly'] = len(set(quit_output['deletes'])) == 2 and cleanup_only(quit_output)
                summary['sourceCaptures'].append(dict(name=label, output=capture(source.read_bytes()), quit=quit_output, coexistClear=coexist_clear))
                summary['pixelChecks'][label] = checks
        summary['fallbackChecks'] = {}
        for name, settings, kind in ([] if keyboard_only else [
            ('showImages-false', {'images': 'auto', 'showImages': False}, 'settings'),
            ('forced-kitty', {'images': 'kitty', 'showImages': True}, 'settings'),
            ('images-off', {'images': 'off', 'showImages': True}, 'settings'),
            ('passthrough-off', {'images': 'auto', 'showImages': True}, 'off'),
            ('hidden-window', {'images': 'auto', 'showImages': True}, 'hidden'),
            ('multiple-clients', {'images': 'auto', 'showImages': True}, 'clients'),
        ]):
            for mode in ['regular', 'fullscreen']:
                label = 'fallback-' + name + '-' + mode
                (agent / 'settings.json').write_text(json.dumps({'radiusIntroShown': True, 'terminal': settings}))
                tmux('set-option', '-g', 'allow-passthrough', 'off' if kind == 'off' else 'on')
                target = 'probe:0.0'
                extra = None
                extra_log = None
                try:
                    if kind == 'hidden':
                        tmux('new-window', '-d', '-t', 'probe:1', '/bin/zsh')
                        target = 'probe:1.0'
                    if kind == 'clients':
                        extra_log = (work / (label + '-client.txt')).open('w')
                        extra = subprocess.Popen(['tmux', '-S', socket, '-C', 'attach-session', '-t', 'probe'], env=env,
                                                 cwd=work, stdin=subprocess.PIPE, stdout=extra_log, stderr=extra_log)
                        deadline = time.monotonic() + 4
                        while len(tmux('list-clients').splitlines()) < 2:
                            if time.monotonic() > deadline:
                                raise AssertionError('第二个独立控制 client 未附着')
                            time.sleep(0.04)
                    start_event = len(rows())
                    source = work / (label + '.bin')
                    tmux('pipe-pane', '-t', target, 'cat > ' + shlex.quote(str(source)))
                    fallback_cmd = [pi, '--agent-dir', str(agent), '--offline', '-ne', '-nc', '-na', '--no-mcp', '-ns', '-np',
                                    '--no-session', '--no-tools', '--model', 'media-widget/local', '--tui-mode', mode,
                                    '-e', str(HERE / 'media-widget.ts')]
                    tmux('send-keys', '-t', target, '-l', shlex.join(fallback_cmd))
                    tmux('send-keys', '-t', target, 'Enter')
                    wait(lambda events: any(row['event'] == 'ready' for row in events[start_event:]))
                    command('/media-widget double', target=target)
                    shot = screenshot(label)
                    summary['screenshots'].append(shot)
                    command('/media-widget quit', target=target)
                    tmux('pipe-pane', '-t', target)
                    output = capture(source.read_bytes())
                    ready = next(row for row in rows()[start_event:] if row['event'] == 'ready')
                    checks = dict(disabled=ready['enabled'] is False, zeroWidgetDcsCommands=output['commands'] == [],
                                  zeroPlaceholders=output['placeholders'] == 0, zeroSourceColors=all(value == 0 for value in shot['pixels'].values()),
                                  noPublicExitWrite=not any(row['event'] == 'exit_terminal_write' for row in rows()[start_event:]))
                    if kind == 'hidden':
                        checks['reallyHidden'] = ready['facts']['visible'] is False
                    if kind == 'clients':
                        checks['reallyMultipleClients'] = ready['facts']['clients'] == 2
                    if kind == 'off':
                        checks['reallyPassthroughOff'] = ready['facts']['passthrough'] == 'off'
                    summary['fallbackChecks'][label] = checks
                    summary['sourceCaptures'].append(dict(name=label, output=output, ready=ready))
                finally:
                    if extra is not None:
                        extra.terminate()
                        try:
                            extra.wait(timeout=2)
                        except subprocess.TimeoutExpired:
                            extra.kill()
                            extra.wait(timeout=2)
                        extra.stdin.close()
                    if extra_log is not None:
                        extra_log.close()
                    if kind == 'hidden':
                        tmux('kill-window', '-t', 'probe:1', check=False)
        summary['unverified'] = ['真实嵌套 tmux、非 tmux、非 Ghostty/未知 outer、不可控终端：仅合成分支，当前真实探针未覆盖',
                                 '信号/强杀退出、终端 ACK、鼠标输入坐标、跨模块绝对 ID 唯一性未验']
        summary['events'] = rows()
        summary['status'] = 'CAPTURED_REQUIRES_PIXEL_REVIEW'
        summary['pixelAssertionsPass'] = all(all(checks.values()) for checks in [*summary['pixelChecks'].values(), *summary['fallbackChecks'].values()])
    except Exception as error:
        summary['status'] = 'BLOCKED'
        summary['error'] = repr(error)
        summary['events'] = rows()
    finally:
        tmux('kill-server', check=False)
    out.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({key: value for key, value in summary.items() if key not in ['events', 'sourceCaptures', 'screenshots']}, ensure_ascii=False, indent=2))
    return 0 if summary.get('pixelAssertionsPass', False) else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pi-bin', default='/Users/jackice/.bun/bin/pi')
    parser.add_argument('--out', type=Path, default=ROOT / 'docs/evidence/media-widget-bytes.json')
    parser.add_argument('--visual', action='store_true', help='新建独立 Ghostty 窗口，不复用用户 pane')
    parser.add_argument('--visual-keyboard', action='store_true', help='独立窗口四组合 Ctrl+D 正常退出补充验收')
    args = parser.parse_args()
    if args.visual or args.visual_keyboard:
        name = 'media-widget-keyboard-visual.json' if args.visual_keyboard else 'media-widget-visual.json'
        return visual_cases(args.pi_bin, args.out.parent / name, args.visual_keyboard)
    artifact = Path(tempfile.mkdtemp(prefix='pi-media-widget-'))
    result = dict(piVersion=subprocess.check_output([args.pi_bin, '--version'], text=True).strip(),
                  command=f'python3 tests/host/media-widget.py --pi-bin {args.pi_bin}', artifactDirectory=str(artifact),
                  scope='官方 Pi 1.9.1 的公开 Widget + 已安装 @jackice/pi-ui/image；合成 PTY，无像素证据', results=[])
    try:
        result['results'] = byte_cases(args.pi_bin, artifact)
        checks = {}
        for case in result['results']:
            if 'phases' not in case:
                continue
            phases = case['phases']
            checks[case['name']] = dict(single=phases['single']['uploads'] == 1 and phases['single']['placeholders'] > 0,
                                       double=phases['double']['uploads'] == 2 and phases['double']['placeholders'] > 0,
                                       redraw20NoUpload=phases['redraw20']['uploads'] == 0,
                                       independentRequestsNoUpload=phases['independentRequests']['uploads'] == 0,
                                       removeDelete=bool(phases['remove']['deletes']), clearDelete=bool(phases['clear']['deletes']))
            for name in ['single', 'double']:
                commands = phases[name]['commands']
                upload_ids = [row['i'] for row in commands if row.get('a') == 't']
                checks[case['name']][name + 'UploadPlacementOrder'] = len(upload_ids) == (1 if name == 'single' else 2) and all(
                    next(row['offset'] for row in commands if row.get('a') == 't' and row['i'] == image_id)
                    < next(row['offset'] for row in commands if row.get('a') == 'p' and row['i'] == image_id) for image_id in upload_ids)
            checks[case['name']]['singlePlacementBeforePlaceholder'] = any(
                row.get('a') == 'p' and row['offset'] < phases['single']['firstPlaceholderOffset'] for row in phases['single']['commands'])
            checks[case['name']]['narrowWidthBound'] = any(row.get('a') == 'p' for row in phases['narrow18']['commands']) and all(
                int(row['c']) <= 18 for row in phases['narrow18']['commands'] if row.get('a') == 'p')
            checks[case['name']]['removeTargetsOnlyFirstImage'] = phases['remove']['deletes'] == [66052]
            checks[case['name']]['clearTargetsOnlySecondImage'] = phases['clear']['deletes'] == [66053]
            checks[case['name']]['replaceDeleteDelivered'] = set(phases['replace']['deletes']) == {66054, 66055}
        for case in result['results']:
            if case['name'].endswith('-narrow-first'):
                checks[case['name']] = dict(firstUploads=case['first']['uploads'] == 2,
                    firstWidthBound=all(int(row['c']) <= 18 for row in case['first']['commands'] if row.get('a') == 'p'),
                    widenedNoUpload=case['widened']['uploads'] == 0, widenedPlacements=case['widened']['placements'] > 0)
            if case['name'].endswith(('-unmount', '-reload', '-new', '-quit')):
                checks[case['name']] = {'directedDeleteDelivered': set(case['output']['deletes']) == {66051, 66052}}
                direct = [row for row in case['events'] if row['event'] == 'exit_terminal_write']
                checks[case['name']]['publicWriteOnlyOnQuit'] = bool(direct) == case['name'].endswith('-quit')
                if case['name'].endswith('-quit'):
                    checks[case['name']]['quitDeleteOnly'] = cleanup_only(case['output'])
                    checks[case['name']]['quitDeletesOwnedExactlyOnce'] = sorted(case['output']['deletes']) == [66051, 66052]
        result['checks'] = checks
        result['knownLimitations'] = ['正常 quit 仅经公开 terminal.write 定向删除，best-effort 无终端 ACK；reload/new 仍经活动组件帧',
                                      '同步 renderNow 仅保证本次活动组件帧走宿主写入，不是终端 ACK；帧缓存不跨调用，不重传 upload',
                                      'regular 重绘的裸 Kitty delete 来自宿主；扩展 DCS 定向删除单独断言',
                                      '安全降级矩阵事实为合成输入，不等于完整生产 terminal probe']
        result['status'] = 'PASS_BYTES' if all(all(row.values()) for row in checks.values()) else 'FAIL_BYTES'
    except Exception as error:
        result['status'] = 'ERROR'
        result['error'] = repr(error)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({key: value for key, value in result.items() if key != 'results'}, ensure_ascii=False, indent=2))
    return 0 if result['status'] == 'PASS_BYTES' else 1


if __name__ == '__main__':
    raise SystemExit(main())
