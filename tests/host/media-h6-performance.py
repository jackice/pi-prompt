#!/usr/bin/env python3
"""H6：生产 Runtime A/B、秒级真图片微基准、独立 Ghostty 文本像素证据。"""
import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import tempfile
import time

if not __debug__:
    raise RuntimeError('禁止使用 -O 跳过验收')
HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
import sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('h1', HERE / 'media-h1-text.py')
h1 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h1)


def p95(values):
    return sorted(values)[math.ceil(len(values) * .95) - 1]


class Host(h1.Host):
    def __init__(self, pi, work, enabled, files, mode='regular'):
        self.work, self.trace, self.raw = work, work / 'events.jsonl', work / 'terminal.bin'
        self.sock, self.token = work / 'tmux.sock', 0
        work.mkdir()
        agent = work / 'agent'
        agent.mkdir()
        (agent / 'settings.json').write_text(json.dumps({'radiusIntroShown': True, 'theme': 'dark', 'terminal': {'images': 'auto', 'showImages': False}, 'toolUi': {'enabled': True}}))
        (agent / 'pi-prompt.json').write_text(json.dumps({'attachments': {'enabled': enabled}, 'sessionTitle': {'autoName': False}, 'composerPredictions': {'enabled': False}, 'git': {'enabled': False}}))
        filelist = work / 'files.json'
        filelist.write_text(json.dumps([str(path) for path in files]))
        readfile = work / 'h6-tool-result.txt'
        readfile.write_text('H6_TOOL_UI_READ_RESULT\n独立真实 read 工具结果；附件与原生输入同屏。\n')
        self.env = dict(PATH=os.environ['PATH'], HOME=str(work), TERM='xterm-256color', TERM_PROGRAM='ghostty', PI_CODING_AGENT_DIR=str(agent), PI_TELEMETRY='0', PI_HYPERLINKS='0', MEDIA_H6_LOG=str(self.trace), MEDIA_H6_FILES=str(filelist), MEDIA_H6_READ=str(readfile))
        command = [pi, '--offline', '--no-approve', '--no-mcp', '-nc', '-ne', '--no-skills', '--no-prompt-templates', '--tools', 'read', '--no-session', '-e', str(HERE / 'media-h6-performance.ts'), '--model', 'media-h6/local', '--tui-mode', mode]
        if mode != 'regular' or os.environ.get('MEDIA_H6_VISUAL'):
            command += ['-e', str(ROOT.parent / 'pi-tool-ui/dist/index.js')]
        self.tmux('new-session', '-d', '-s', 'probe', '-x', '132', '-y', '48', '/bin/sh', '-c', 'read -r start; exec "$@"', 'h6', *command)
        self.tmux('set-option', '-g', 'status', 'off')
        self.tmux('set-option', '-g', 'set-titles', 'on')
        self.tmux('set-option', '-g', 'set-titles-string', 'MEDIA_H6_' + mode.upper())
        self.tmux('pipe-pane', '-t', 'probe:0.0', 'cat > ' + shlex.quote(str(self.raw)))
        start = time.perf_counter()
        self.tmux('send-keys', 'Enter')
        try:
            self.startup = self.wait_event('ready')
            self.startup['processReadyMs'] = (time.perf_counter() - start) * 1000
            self.screen_until(lambda text: 'local' in text, '原生输入初始化')
            self.barrier()
        except Exception:
            self.tmux('kill-server', check=False)
            raise

    def send(self, text):
        # 独立验收会话中只发送命令；清除终端握手残片，避免误作普通模型请求。
        self.tmux('send-keys', 'C-e', 'C-u')
        self.tmux('send-keys', '-l', text)
        self.tmux('send-keys', 'Enter')

    def screen(self):
        return self.tmux('capture-pane', '-p', '-t', 'probe:0.0')

    def barrier(self):
        self.token += 1
        offset = len(h1.rows(self.trace))
        self.send('/media-h6-barrier ' + str(self.token))
        return self.wait_event('barrier', offset, lambda row: row['token'] == str(self.token))


def versions(pi):
    return {name: subprocess.check_output(command, text=True).strip() for name, command in {
        'pi': [pi, '--version'], 'node': ['node', '--version'], 'tmux': ['tmux', '-V'],
        'ghostty': ['/Applications/Ghostty.app/Contents/MacOS/ghostty', '--version'],
    }.items()}


def baseline(pi):
    files = [ROOT / 'index.ts', *sorted((ROOT / 'src').rglob('*.ts')), HERE / 'media-h6-performance.ts', HERE / 'media-h6-performance.py']
    return {'recordedAt': datetime.now(timezone.utc).isoformat(), 'command': 'python3 tests/host/media-h6-performance.py' + (' --visual' if os.environ.get('MEDIA_H6_VISUAL') else ''), 'versions': versions(pi),
            'sourceHead': subprocess.check_output(['git', '-C', str(ROOT), 'rev-parse', 'HEAD'], text=True).strip(),
            'sourceSha256': {str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest() for path in files},
            'piToolUiVersion': json.loads((ROOT.parent / 'pi-tool-ui/package.json').read_text())['version'],
            'piToolUiEntrySha256': hashlib.sha256((ROOT.parent / 'pi-tool-ui/dist/index.js').read_bytes()).hexdigest()}


def performance(pi, work, files, destination):
    result = baseline(pi)
    result.update(scope='H6_TEXT_PRODUCTION_RUNTIME_MICROBENCH', fixture={'kind': 'generated-valid-PNG', 'width': 2, 'height': 2, 'count': len(files), 'bytesPerFile': files[0].stat().st_size, 'sha256': hashlib.sha256(files[0].read_bytes()).hexdigest()}, startupSamples=[], benchmarks=[],
                  limits=['1/2/4/8 张 2×2 小 PNG，不代表大图峰值或延迟上限', 'RSS 为进程采样，不强制 GC，不把回落作为释放判据', '启动为同进程预加载生产模块后 Runtime session_start 自耗时，另列真实进程 ready 时间', '空列表与规模 render 直接调用真实宿主 factory 返回的生产组件；非 requestRender 耗时', '无图形预览，prepared preview budget 不适用，uploadBytes=0', 'V8 对宿主转译 async 函数计入恢复执行，计数不是解码次数；只用于验证真实准备路径被执行和 render 阶段零执行', '禁用仍会静态求值已知 ESM 模块；仅签收启动窗口未调用生产准备函数、未创建 WORKER/PROCESSWRAP、就绪时无直属子进程，不声称模块未加载或原生 codec 内部线程已被穷尽观察'])
    try:
        # 交错 A/B，避免把顺序缓存或机器热状态当作附件成本。
        for index in range(12):
            enabled = index % 2 == 1
            host = Host(pi, work / f'start-{index}', enabled, files)
            try:
                row = {**host.startup, 'enabled': enabled}
                descendants = subprocess.run(['pgrep', '-P', str(row['pid'])], capture_output=True, text=True, timeout=2)
                row['directChildPids'] = descendants.stdout.split()
                row['graphics'] = host.graphics()
                result['startupSamples'].append(row)
            finally:
                host.close()
        host = Host(pi, work / 'microbenchmark', True, files)
        try:
            host.send('/media-h6-bench')
            host.wait_event('benchmark-done')
            result['benchmarks'] = [row for row in h1.rows(host.trace) if row['event'] == 'benchmark']
            result['graphics'] = host.graphics()
        finally:
            host.close()
        disabled = p95([row['startupMs'] for row in result['startupSamples'] if not row['enabled']])
        enabled = p95([row['startupMs'] for row in result['startupSamples'] if row['enabled']])
        wall_disabled = p95([row['processReadyMs'] for row in result['startupSamples'] if not row['enabled']])
        wall_enabled = p95([row['processReadyMs'] for row in result['startupSamples'] if row['enabled']])
        empty = result['benchmarks'][0]['renderP95Ms']
        checks = {'startupRelative': enabled <= disabled * 1.5 + 50,
                  'processStartupRelative': wall_enabled <= wall_disabled * 1.5 + 50,
                  'smallImageRenderRelative': all(row['renderP95Ms'] <= empty * 5 + .5 for row in result['benchmarks']),
                  'noRenderPrepare': all(sum(fn['calls'] for fn in row['renderCalls']) == 0 for row in result['benchmarks']),
                  'exactPreparationCount': all(row['prepareCount'] == row['preparedBeforeRender'] == row['count'] for row in result['benchmarks']),
                  'storeAndWidgetReleased': all(row['storeReleased'] and row['widgetEmpty'] for row in result['benchmarks']),
                  'disabledNoImagePrepareOrWorkerOrProcess': all(not row['resources'] and not row['directChildPids'] and sum(fn['calls'] for fn in row['preparationCalls']) == 0 for row in result['startupSamples'] if not row['enabled']),
                  'noGraphics': result['graphics']['kittyApc'] == result['graphics']['dcs'] == result['graphics']['kittyPlaceholder'] == 0}
        result['thresholds'] = {'startup': {'disabledP95Ms': disabled, 'enabledP95Ms': enabled, 'limitMs': disabled * 1.5 + 50, 'samplesPerArm': 6}, 'processReady': {'disabledP95Ms': wall_disabled, 'enabledP95Ms': wall_enabled, 'limitMs': wall_disabled * 1.5 + 50}, 'render': {'emptyP95Ms': empty, 'limitMs': empty * 5 + .5}}
        result['checks'] = checks
        result['status'] = 'PASS' if all(checks.values()) else 'FAIL'
    except Exception as error:
        result.update(status='FAIL', error=repr(error).replace(str(work), '<workspace>'))
    destination.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({key: result.get(key) for key in ['status', 'checks', 'thresholds', 'error']}, ensure_ascii=False, indent=2))
    return result['status'] == 'PASS'


def visual(pi, work, files, destination):
    os.environ['MEDIA_H6_VISUAL'] = '1'
    result = baseline(pi)
    result.update(scope='H6_REAL_GHOSTTY_TEXT_ONLY', cases=[], screenshots=[], limits=['G0-V 仍 BLOCKED；不进行 Kitty 图形验收', '原生鼠标命中与 IME 合成输入无可信自动化能力，明确未验', '截图必须另行读取目视；自动断言仅为屏幕文本和原始字节'], pixelReview='PENDING')
    try:
        for mode in ['regular', 'fullscreen']:
            host = Host(pi, work / mode, True, files, mode)
            case = {'mode': mode, 'checks': {}}
            result['cases'].append(case)
            def shot(stage):
                # 验证新窗口标题后只截该窗口区域，不归档用户桌面或其它窗口。
                script = '''tell application "System Events"
repeat with p in (every process whose name is "Ghostty")
repeat with w in every window of p
if name of w contains "MEDIA_H6_''' + mode.upper() + '''" then
set frontmost of p to true
perform action "AXRaise" of w
return {position, size} of w
end if
end repeat
end repeat
return ""
end tell'''
                deadline = time.monotonic() + 5
                bounds = ''
                while not bounds:
                    bounds = subprocess.check_output(['osascript', '-e', script], text=True).strip()
                    if time.monotonic() > deadline:
                        raise AssertionError('找不到隔离 H6 窗口，拒绝截图')
                    if not bounds:
                        time.sleep(.05)
                rectangle = ','.join(part.strip() for part in bounds.split(','))
                target = destination.parent / f'media-h6-visual-{mode}-{stage}.png'
                subprocess.run(['/usr/sbin/screencapture', '-x', '-R' + rectangle, str(target)], check=True, timeout=5)
                result['screenshots'].append({'path': str(target.relative_to(ROOT)), 'sha256': hashlib.sha256(target.read_bytes()).hexdigest(), 'mode': mode, 'stage': stage})
            try:
                subprocess.run(['open', '-na', 'Ghostty.app', '--args', '--config-default-files=false', '--title=MEDIA_H6_' + mode.upper(), '-e', shutil.which('tmux'), '-S', str(host.sock), 'attach-session', '-t', 'probe'], check=True, timeout=5)
                deadline = time.monotonic() + 8
                while not host.tmux('list-clients').strip():
                    if time.monotonic() > deadline:
                        raise AssertionError('隔离 Ghostty 未附着')
                    time.sleep(.05)
                for path in files:
                    host.command('add ' + json.dumps(str(path)))
                screen = host.ready(files[-1].name, 8)
                case['checks']['eightReadyRows'] = all(re.search(r'#' + str(index) + r' .*ready', screen) for index in range(1, 9))
                shot('eight')
                # 输入文本但不 Enter；状态带和附件列表不应吞掉原生草稿。
                host.tmux('send-keys', '-l', 'H6_NATIVE_DRAFT 中文')
                draft_screen = host.screen_until(lambda text: 'H6_NATIVE_DRAFT 中文' in text, '原生草稿不可见')
                case['checks']['nativeDraftVisible'] = 'H6_NATIVE_DRAFT 中文' in draft_screen
                # 原生光标左移及插入，公开 barrier 会读取仍未提交的 editor 内容。
                host.tmux('send-keys', 'Left')
                host.tmux('send-keys', '-l', 'X')
                case['checks']['nativeCursorInsertion'] = 'H6_NATIVE_DRAFT 中X文' in host.screen_until(lambda text: 'H6_NATIVE_DRAFT 中X文' in text, '原生光标插入失效')
                shot('draft')
                # 光标刚左移过，先到行尾再删除至行首，避免残留最后一个汉字拼接命令。
                host.tmux('send-keys', 'C-e', 'C-u')
                # read 提交前清空，防止附件被这条请求发送；工具完成后再添加新草稿附件。
                host.command('clear')
                host.send('/media-h6-read')
                host.wait_event('settled')
                for path in files[:2]:
                    host.command('add ' + json.dumps(str(path)))
                host.ready(files[1].name)
                host.tmux('send-keys', 'C-o')
                coexist = host.screen_until(lambda text: 'H6_TOOL_UI_READ_RESULT' in text and h1.WIDGET_TITLE in text, 'read 与附件未同屏')
                case['checks']['toolUiReadAndAttachments'] = 'H6_TOOL_UI_READ_RESULT' in coexist and h1.WIDGET_TITLE in coexist and '#9 ' in coexist and '#10 ' in coexist
                shot('tool-ui-read')
                host.command('clear')
                host.empty()
                case['checks']['clearNoOldWidget'] = h1.WIDGET_TITLE not in host.screen()
                shot('clear')
                host.command('add ' + json.dumps(str(files[0])))
                host.ready(files[0].name)
                before = len(h1.rows(host.trace))
                host.send('/reload')
                host.wait_event('ready', before)
                host.barrier()
                host.command('list')
                host.empty()
                case['checks']['reloadNoOldWidget'] = h1.WIDGET_TITLE not in host.screen()
                shot('reload')
                case['graphics'] = host.graphics()
                case['checks']['noGraphics'] = all(case['graphics'][key] == 0 for key in ['kittyApc', 'dcs', 'kittyPlaceholder'])
                case['status'] = 'PASS_TEXT_CHECKS' if all(case['checks'].values()) else 'FAIL'
            except Exception as error:
                case.update(status='FAIL', error=repr(error).replace(str(work), '<workspace>'))
            finally:
                host.close()
        result['status'] = 'CAPTURED_REQUIRES_PIXEL_REVIEW' if all(case['status'] == 'PASS_TEXT_CHECKS' for case in result['cases']) else 'FAIL'
    except Exception as error:
        result.update(status='FAIL', error=repr(error).replace(str(work), '<workspace>'))
    destination.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({key: result.get(key) for key in ['status', 'cases', 'error']}, ensure_ascii=False, indent=2))
    return result['status'] != 'FAIL'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pi-bin', default=shutil.which('pi'))
    parser.add_argument('--visual', action='store_true')
    args = parser.parse_args()
    # Darwin Unix socket 路径有长度上限；使用短隔离目录而非系统长 TMPDIR。
    with tempfile.TemporaryDirectory(prefix='pi-h6-', dir='/tmp') as temporary:
        work = Path(temporary)
        files = []
        for index in range(8):
            path = work / f'h6-image-{index + 1}.png'
            path.write_bytes(h1.png())
            files.append(path)
        destination = ROOT / ('docs/evidence/media-h6-visual.json' if args.visual else 'docs/evidence/media-h6-performance.json')
        return 0 if (visual if args.visual else performance)(args.pi_bin, work, files, destination) else 1


if __name__ == '__main__':
    raise SystemExit(main())
