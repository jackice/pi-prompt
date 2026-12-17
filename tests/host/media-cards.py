#!/usr/bin/env python3
"""0.6.2 历史卡片交互验收；0.6.3 起请使用 media-inline.py 验收内联编号交互。"""
import argparse
from datetime import datetime, timezone
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import traceback
import unicodedata

if not __debug__:
    raise RuntimeError('禁止 -O 跳过验收')
sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SPEC = importlib.util.spec_from_file_location('cards_graphics', HERE / 'media-graphics.py')
GRAPHICS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GRAPHICS)
SGR = re.compile(r'\x1b\[([0-9;]*)m')
ORDINAL = re.compile(r'#(\d+)\b')


def source_hashes():
    return {str(path.relative_to(ROOT)): GRAPHICS.sha(path)
            for path in [ROOT / 'index.ts', *sorted((ROOT / 'src').rglob('*.ts'))]}


def styled_lines(text):
    """按可见字符记录 SGR 状态；选择证据来自真实 pane，不访问私有组件状态。"""
    state = {}
    lines = []

    def append_segment(segment, chars, styles):
        for char in segment:
            if unicodedata.combining(char) or unicodedata.category(char) in ('Mn', 'Me', 'Cf'):
                continue
            chars.append(char)
            styles.append(dict(state))
            if unicodedata.east_asian_width(char) in ('W', 'F'):
                chars.append(' ')
                styles.append(dict(state))

    for line in text.splitlines():
        chars, styles, cursor = [], [], 0
        for match in SGR.finditer(line):
            append_segment(line[cursor:match.start()], chars, styles)
            values = [int(value or '0') for value in match.group(1).split(';')]
            index = 0
            while index < len(values):
                code = values[index]
                if code == 0:
                    state.clear()
                elif code in (38, 48) and index + 1 < len(values):
                    length = 3 if values[index + 1] == 2 else 1
                    state['fg' if code == 38 else 'bg'] = values[index + 1:index + 2 + length]
                    index += 2 + length
                    continue
                elif code in (39, 49):
                    state.pop('fg' if code == 39 else 'bg', None)
                elif 30 <= code <= 37 or 90 <= code <= 97:
                    state['fg'] = code
                elif 40 <= code <= 47 or 100 <= code <= 107:
                    state['bg'] = code
                elif code in (22, 23, 24, 25, 27, 28, 29):
                    for key in ({22: (1, 2), 23: (3,), 24: (4,), 25: (5,), 27: (7,), 28: (8,), 29: (9,)}[code]):
                        state.pop(str(key), None)
                else:
                    state[str(code)] = True
                index += 1
            cursor = match.end()
        append_segment(line[cursor:], chars, styles)
        lines.append((''.join(chars), styles))
    return lines


def cards(text):
    result = {}
    lines = styled_lines(text)
    for row, (plain, styles) in enumerate(lines):
        for match in ORDINAL.finditer(plain):
            left = max(plain.rfind('╭', 0, match.start()), plain.rfind('┌', 0, match.start()))
            right_candidates = [value for value in (plain.find('╮', match.end()), plain.find('┐', match.end())) if value >= 0]
            if left < 0 or not right_candidates:
                continue
            right = min(right_candidates)
            bottom = next((index for index in range(row + 1, min(len(lines), row + 10))
                           if len(lines[index][0]) > left and lines[index][0][left] in '╰└'), None)
            result[int(match.group(1))] = dict(row=row, column=left, title=plain[left:right + 1],
                borderStyle=styles[left], height=None if bottom is None else bottom - row + 1,
                block='\n'.join(value[0][left:right + 1] for value in lines[row:(bottom + 1 if bottom is not None else row + 1)]))
    return result


def observer_source():
    source = GRAPHICS.observer_source()
    anchor = 'pi.on("session_start",(event,ctx)=>log("ready",{reason:event.reason,session:ctx.sessionManager.getSessionId(),commands:pi.getCommands().map(c=>c.name)}));'
    assert anchor in source, '公共观察扩展入口已改变，需要同步驱动'
    return source.replace(anchor, '''pi.on("session_start",(event,ctx)=>{
  log("ready",{reason:event.reason,session:ctx.sessionManager.getSessionId(),term:process.env.TERM,termProgram:process.env.TERM_PROGRAM});
  ctx.ui.onTerminalInput(data=>{if(["\\x7f","\\x1b[3~","\\x1b[D","\\x1b[C","\\x1bOD","\\x1bOC","\\x1b"].includes(data))log("raw-key",{hex:Buffer.from(data).toString("hex")});});
 });
 pi.registerShortcut("f8",{description:"只读卡片验收草稿快照",handler:async ctx=>log("editor-observed",{text:ctx.ui.getEditorText()})});''')


class Run(GRAPHICS.Run):
    def __init__(self, cli, destination, entry, media):
        self.cli, self.entry, self.destination = cli, entry, destination
        self.work = Path(tempfile.mkdtemp(prefix='pi-media-cards-')).resolve()
        self.socket = self.work / 'tmux.sock'
        self.title = 'MEDIA_CARDS_' + self.work.name.rsplit('-', 1)[-1]
        self.env = {key: value for key, value in os.environ.items()
                    if key not in ('TMUX', 'TMUX_PANE', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION')}
        self.env.update(HOME=str(self.work), PI_TELEMETRY='0', PI_OFFLINE='1', PI_HYPERLINKS='0')
        self.fixture = self.work / 'observer.ts'
        self.fixture.write_text(observer_source())
        self.fixtures = []
        media_facts = []
        from PIL import Image
        for index, path in enumerate(media):
            with Image.open(path) as image:
                assert image.width >= 300 and image.height >= 200, '必须使用真实截图媒体，不能使用旧纯色小图'
                assert len(image.convert('RGB').getcolors(image.width * image.height)) > 100, '拒绝纯色或低颜色数占位图'
                dimensions = list(image.size)
            target = self.work / ('第一张 界面截图.png' if index == 0 else '第二张 界面截图.png')
            shutil.copyfile(path, target)
            self.fixtures.append(target)
            media_facts.append(dict(source=str(path), sha256=GRAPHICS.sha(path), dimensions=dimensions,
                                    temporaryCopy=str(target), provenance='现存验收界面截图；不读取用户剪贴板或用户图片'))
        self.read_image = self.fixtures[0]
        self.video = self.work / '未使用视频.mp4'
        self.video_options = dict(enabled=False)
        manifest = json.loads((cli.parents[2] / 'package.json').read_text())
        assert manifest['name'] == '@earendil-works/pi-coding-agent', '只允许官方 Pi'
        self.result = dict(recordedAt=datetime.now(timezone.utc).isoformat(), status='FAIL', allAssertionsPass=False,
            scope='OFFICIAL_PI_REAL_GHOSTTY_SCREENSHOT_CARDS', command=sys.argv,
            productionFrozenAcknowledged=True, productionEntry=str(entry), artifactDirectory=str(self.work),
            sourceSha256=source_hashes(), harnessSha256={str(path.relative_to(ROOT)): GRAPHICS.sha(path)
                for path in (Path(__file__), HERE / 'media-graphics.py', HERE / 'media-widget.py')},
            officialHost=dict(cli=str(cli), version=manifest['version'], cliSha256=GRAPHICS.sha(cli),
                              runtimeSha256=GRAPHICS.sha(cli.parent / 'cli-runtime.js')),
            media=media_facts, cases=[], screenshots=[], boundedCommands=[],
            limits=['独立官方 Pi + 真实 Ghostty/tmux，生产 index.ts 单独加载；不替换 Store/编辑器/图形协议',
                    '自然 bracketed paste 导入真实界面截图；不写剪贴板，不拷贝用户敏感图片到仓库',
                    '只读公共 F8 草稿快照与 onTerminalInput；选中态以真实 pane 的边框 SGR 和截图取证',
                    '每个子进程和等待均有界；不运行旧全矩阵；未覆盖用户物理按键/IME/终端 ACK',
                    '原始 tmux DCS 和宿主裸图形命令全部保留；不隐藏或放宽全局删除失败',
                    '图片哈希、截图和自动检查不能替代人工视觉复核；不自动签收外观，不发布'])
        command = ['open', '-na', 'Ghostty.app', '--args', '--config-default-files=false', '--term=xterm-256color',
                   '--title=' + self.title, '-e', shutil.which('tmux'), '-S', str(self.socket), '-f', '/dev/null',
                   'new-session', '-s', 'probe', '/bin/zsh', '-f']
        self.result['boundedCommands'].append(dict(argv=command, timeoutSeconds=5))
        subprocess.run(command, check=True, timeout=5)
        self.wait(lambda: bool(self.tmux('list-clients', check=False)), '真实 Ghostty 未附着')
        self.tmux('set-option', '-g', 'status', 'off')
        self.tmux('set-option', '-g', 'allow-passthrough', 'on')
        clients = self.tmux('list-clients', '-F', '#{client_pid}\t#{client_termname}\t#{client_tty}').splitlines()
        assert len(clients) == 1 and clients[0].split('\t')[1] == 'xterm-256color', clients
        pid, chain = int(clients[0].split('\t')[0]), []
        for _ in range(16):
            row = subprocess.check_output(['/bin/ps', '-p', str(pid), '-o', 'pid=,ppid=,tty=,ucomm=,comm='], text=True, timeout=2).strip()
            chain.append(row)
            if '/Ghostty.app/Contents/MacOS/ghostty' in row:
                break
            pid = int(row.split()[1])
        else:
            raise AssertionError(('找不到真实 Ghostty 祖先', chain))
        self.result['realTerminalOrigin'] = dict(clients=clients, processAncestors=chain, termProgramOverridden=False)

    def tmux(self, *args, check=True):
        self.result['boundedCommands'].append(dict(argv=['tmux', '-S', str(self.socket), *args], timeoutSeconds=4))
        return super().tmux(*args, check=check)

    def shot(self, label):
        # 直接捕获独立窗口 ID；区域截图会把用户鼠标唤出的 Dock 一起拍入，遮住左侧卡片。
        swift = '''import CoreGraphics; import Foundation
let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String:Any]] ?? []
let matches = windows.filter { ($0[kCGWindowOwnerName as String] as? String) == "Ghostty" && ($0[kCGWindowName as String] as? String) == CommandLine.arguments.last! }
guard matches.count == 1, let id = matches[0][kCGWindowNumber as String] as? UInt32 else { exit(2) }
print(id)'''
        lookup = ['swift', '-e', swift, self.title]
        window_id = subprocess.check_output(lookup, text=True, timeout=8).strip()
        path = self.destination.parent / ('media-cards-' + label + '.png')
        command = ['/usr/sbin/screencapture', '-x', '-o', '-l', window_id, str(path)]
        subprocess.run(command, check=True, timeout=5)
        self.result['boundedCommands'].extend([dict(argv=lookup, timeoutSeconds=8), dict(argv=command, timeoutSeconds=5)])
        item = dict(path=str(path.relative_to(ROOT)), sha256=GRAPHICS.sha(path), windowId=window_id,
                    capture='标题唯一匹配的 Ghostty 窗口；原始窗口截图，不裁剪、不去除内容')
        self.result['screenshots'].append(item)
        return item


class Host(GRAPHICS.Host):
    def __init__(self, run, mode):
        self.run, self.label, self.target = run, mode, 'probe:0.0'
        self.work = run.work / mode
        self.work.mkdir()
        self.trace, self.raw = self.work / 'events.jsonl', self.work / 'terminal.bin'
        self.agent = self.work / 'agent'
        self.agent.mkdir()
        (self.agent / 'settings.json').write_text(json.dumps(dict(radiusIntroShown=True, quietStartup=True, theme='dark',
            terminal=dict(images='auto', showImages=True))))
        (self.agent / 'pi-prompt.json').write_text(json.dumps(dict(attachments=dict(enabled=True, preview=dict(enabled=True)),
            sessionTitle=dict(autoName=False), composerPredictions=dict(enabled=False), git=dict(enabled=False))))
        files = self.work / 'files.json'
        files.write_text(json.dumps([str(path) for path in run.fixtures]))
        env = dict(HOME=str(run.work), PI_TELEMETRY='0', PI_HYPERLINKS='0', PI_CODING_AGENT_DIR=str(self.agent),
            MEDIA_GRAPHICS_LOG=str(self.trace), MEDIA_GRAPHICS_FILES=str(files), MEDIA_GRAPHICS_READ=str(run.read_image),
            MEDIA_GRAPHICS_VIDEO=str(run.video), MEDIA_GRAPHICS_VIDEO_OPTIONS=json.dumps(run.video_options))
        command = ['env', *[key + '=' + value for key, value in env.items()], shutil.which('node'), str(run.cli),
            '--offline', '--no-approve', '--no-mcp', '-nc', '--no-extensions', '--no-skills', '--no-prompt-templates',
            '--no-tools', '--provider', 'media-graphics', '--model', 'local', '--tui-mode', mode,
            '-e', str(run.entry), '-e', str(run.fixture)]
        run.result.setdefault('launchCommands', []).append(command)
        launch = self.work / 'launch.sh'
        launch.write_text('#!/bin/sh\ncd ' + shlex.quote(str(run.work)) + '\nexec ' + shlex.join(command) + '\n')
        run.tmux('pipe-pane', '-t', self.target, 'cat > ' + shlex.quote(str(self.raw)))
        run.tmux('send-keys', '-t', self.target, '-l', '/bin/sh ' + shlex.quote(str(launch)))
        run.tmux('send-keys', '-t', self.target, 'Enter')
        self.wait_event('ready')
        self.barrier()
        self.terminal_facts = run.facts(self.target)

    def observe(self):
        offset = len(self.rows())
        self.run.tmux('send-keys', '-t', self.target, 'F8')
        return self.wait_event('editor-observed', offset)['text']

    def type(self, value):
        self.run.tmux('send-keys', '-t', self.target, '-l', value)
        return self.observe()

    def key(self, key, observe=False):
        offset = len(self.rows())
        self.run.tmux('send-keys', '-t', self.target, key)
        if key in ('BSpace', 'DC', 'Left', 'Right', 'Escape'):
            self.wait_event('raw-key', offset)
        # 选择步骤不发 F8 或 slash 屏障，避免额外按键取消选择；给真实帧一个短有界绘制窗口。
        time.sleep(.08)
        return self.observe() if observe else None

    def capture(self, phase, case):
        styled = self.run.tmux('capture-pane', '-p', '-e', '-t', self.target)
        path = self.work / (phase + '.ansi.txt')
        path.write_text(styled)
        block = cards(styled)
        case['phases'][phase] = dict(pane=str(path), cards=block, screenshot=self.run.shot(self.label + '-' + phase))
        return block

    def wait_cards(self, ordinals):
        expected = set(ordinals)
        self.run.wait(lambda: set(cards(self.run.tmux('capture-pane', '-p', '-e', '-t', self.target))) == expected,
                      '卡片编号未达到预期: ' + str(sorted(expected)))

    def paste_image(self, path, count):
        start = self.offset()
        payload = str(path).replace(' ', '\\ ')
        observed = self.type('\x1b[200~' + payload + '\x1b[201~')
        self.run.wait(lambda: bool(GRAPHICS.upload_ids(self.output(start))), '真实截图缩略图未上传')
        self.run.wait(lambda: len(cards(self.run.tmux('capture-pane', '-p', '-e', '-t', self.target))) == count,
                      '真实截图卡片未呈现')
        return dict(payload=payload, observed=observed, ownedIds=sorted(GRAPHICS.upload_ids(self.output(start))))


def assert_owned(output, owned, deleted):
    commands = output['commands']
    return (set(output['deletes']) == set(deleted) and set(deleted) <= set(owned)
            and all(row.get('d') == 'I' and 'i' in row for row in commands if row.get('a') == 'd')
            and not any(row.get('a') == 'd' and row.get('d') in ('A', 'a')
                        for row in commands + output['bareCommands']))


def exercise(run, mode):
    host = Host(run, mode)
    case = dict(name=mode, checks={}, phases={}, imports=[], cleanup={}, terminalFacts=host.terminal_facts)
    run.result['cases'].append(case)
    checks = case['checks']
    for count, path in enumerate(run.fixtures, 1):
        item = host.paste_image(path, count)
        case['imports'].append(item)
        block = host.capture('single' if count == 1 else 'double', case)
        checks[f'自然导入{count}不污染草稿'] = item['observed'] == ''
        checks[f'卡片{count}边框与尺寸'] = len(block) == count and all(
            value['height'] is not None and value['height'] <= 10 and re.search(r'\d+\s*[×x]\s*\d+', value['block'])
            for value in block.values())
        checks[f'卡片{count}无调试文案'] = all(not any(token in re.sub(r'\s+', '', value['block']) for token in
            ('ready', '空闲', '附件预览：', 'prompt-attach', '.png', str(run.work))) for value in block.values())
        checks[f'导入{count}无常驻成功通知'] = not any(token in host.screen() for token in ('已添加', '附件已添加', '已导入'))
    initial = case['phases']['double']['cards']
    first, last = sorted(initial)
    owned_first = set(case['imports'][0]['ownedIds'])
    owned_last = set(case['imports'][1]['ownedIds'])
    owned = owned_first | owned_last
    checks['双图并列'] = initial[first]['row'] == initial[last]['row'] and initial[first]['column'] < initial[last]['column']
    static_start = host.offset()
    host.key('BSpace')
    selected_last = host.capture('select-last', case)
    checks['空输入退格先选择末项'] = (set(selected_last) == {first, last}
        and selected_last[last]['borderStyle'] != initial[last]['borderStyle']
        and selected_last[first]['borderStyle'] == initial[first]['borderStyle']
        and not host.output(static_start)['deletes'])
    host.key('Left')
    selected_first = host.capture('select-left', case)
    checks['左键切换选择'] = (selected_first[first]['borderStyle'] != initial[first]['borderStyle']
        and selected_first[last]['borderStyle'] == initial[last]['borderStyle'])
    host.key('Right')
    selected_again = host.capture('select-right', case)
    checks['右键切换选择'] = (selected_again[last]['borderStyle'] == selected_last[last]['borderStyle']
        and selected_again[first]['borderStyle'] == initial[first]['borderStyle'])
    host.key('Escape')
    escaped = host.capture('escape', case)
    checks['Esc只取消选择'] = (set(escaped) == {first, last}
        and all(escaped[key]['borderStyle'] == initial[key]['borderStyle'] for key in initial)
        and not host.output(static_start)['deletes'])
    # 非空中文草稿：在中间 Delete 和末尾 Backspace 各删一个字符，不得吞键或删除附件。
    draft = '保留中文草稿甲乙'
    host.type(draft)
    host.key('Left')
    after_delete = host.key('DC', observe=True)
    host.key('End')
    after_backspace = host.key('BSpace', observe=True)
    draft_block = host.capture('chinese-draft-native-delete', case)
    checks['非空中文Delete保持原生'] = after_delete == draft[:-1]
    checks['非空中文Backspace保持原生'] = after_backspace == draft[:-2]
    checks['中文编辑不删附件'] = set(draft_block) == {first, last} and not host.output(static_start)['deletes']
    case['draftEvidence'] = dict(before=draft, afterDelete=after_delete, afterBackspace=after_backspace)
    run.tmux('send-keys', '-t', host.target, 'C-e', 'C-u')
    checks['清空草稿'] = host.observe() == ''
    checks['纯选择和草稿重绘不重传'] = host.output(static_start)['uploads'] == 0
    start = host.offset()
    host.key('BSpace')
    host.key('BSpace')
    host.wait_cards([first])
    removed_last = host.capture('backspace-removes-last', case)
    checks['再次Backspace只删末项'] = set(removed_last) == {first} and assert_owned(host.output(start), owned, owned_last)
    # 删除后生产会自动选择相邻卡片；先显式 Esc 取消，独立验证首次退格选择 + Delete 删除。
    host.key('Escape')
    start = host.offset()
    host.key('BSpace')
    selected_remaining = host.capture('select-remaining', case)
    host.key('DC')
    host.wait_cards([])
    host.capture('delete-removes-selected', case)
    checks['Delete删除所选剩余项'] = (set(selected_remaining) == {first}
        and assert_owned(host.output(start), owned_first, owned_first))
    checks['直接删除保持空草稿'] = host.observe() == ''
    # 普通输入退出选择且原样交宿主，再按 Backspace 应当删文字而非卡片。
    item = host.paste_image(run.fixtures[0], 1)
    start = host.offset()
    host.key('BSpace')
    checks['普通输入原样退出选择'] = host.type('中文') == '中文' and host.key('BSpace', observe=True) == '中'
    checks['普通输入后不删附件'] = not host.output(start)['deletes']
    host.capture('typing-cancels-selection', case)
    run.tmux('send-keys', '-t', host.target, 'C-e', 'C-u')
    for action in ('clear', 'reload'):
        if action == 'reload':
            item = host.paste_image(run.fixtures[1], 1)
        ids = set(item['ownedIds'])
        start, offset = host.offset(), len(host.rows())
        if action == 'clear':
            host.command('clear')
        else:
            host.send('/reload')
            host.wait_event('ready', offset)
            host.barrier()
        host.wait_cards([])
        host.capture(action + '-clean', case)
        output = host.output(start)
        case['cleanup'][action] = dict(ownedIds=sorted(ids), output=output)
        checks[action + '定向清理资源'] = bool(ids) and assert_owned(output, ids, ids)
        checks[action + '清空卡片和草稿'] = host.observe() == ''
    checks['无意外模型调用'] = not any(row['event'] == 'provider' for row in host.rows())
    raw_keys = {row['hex'] for row in host.rows() if row['event'] == 'raw-key'}
    checks['公开输入观察到真实删除取消按键'] = {'7f', '1b5b337e', '1b'} <= raw_keys
    checks['公开输入观察到真实左右按键'] = bool({'1b5b44', '1b4f44'} & raw_keys) and bool({'1b5b43', '1b4f43'} & raw_keys)
    host.quit()
    case['events'], case['output'] = host.rows(), host.output()
    checks['扩展无全局删除'] = not any(row.get('a') == 'd' and row.get('d') in ('A', 'a') for row in case['output']['commands'])
    # 官方宿主裸 delete 与扩展包装 DCS 分开保留，不伪称生产拥有宿主全局行为。
    case['hostBareDeletes'] = [row for row in case['output']['bareCommands'] if row.get('a') == 'd']
    run.tmux('pipe-pane', '-t', host.target)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pi-cli', type=Path, default=Path('/Users/jackice/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'))
    parser.add_argument('--entry', type=Path, default=ROOT / 'index.ts')
    parser.add_argument('--out', type=Path, default=ROOT / 'docs/evidence/cards/result.json')
    parser.add_argument('--media', type=Path, nargs=2, default=[ROOT / 'docs/evidence/media-graphics-regular-on-read-expanded.png',
        ROOT / 'docs/evidence/media-graphics-regular-on-dual.png'], help='恰好两张已确认无敏感内容的真实界面截图')
    parser.add_argument('--mode', choices=['regular', 'fullscreen', 'both'], default='both')
    parser.add_argument('--production-frozen', action='store_true', required=True, help='仅在主会话 freeze 通知后传入')
    args = parser.parse_args()
    args.out = args.out.resolve()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    run, result = None, dict(status='FAIL', allAssertionsPass=False)
    try:
        run = Run(args.pi_cli.resolve(strict=True), args.out, args.entry.resolve(strict=True), [path.resolve(strict=True) for path in args.media])
        for mode in (['regular', 'fullscreen'] if args.mode == 'both' else [args.mode]):
            exercise(run, mode)
        run.result['sourceUnchangedDuringRun'] = source_hashes() == run.result['sourceSha256']
        run.result['allAssertionsPass'] = (run.result['sourceUnchangedDuringRun'] and bool(run.result['cases'])
            and all(all(case['checks'].values()) for case in run.result['cases']))
        run.result['status'] = 'CAPTURED_REQUIRES_REVIEW' if run.result['allAssertionsPass'] else 'FAIL'
    except Exception as error:
        (run.result if run else result).update(status='FAIL', allAssertionsPass=False, error=repr(error), traceback=traceback.format_exc())
        if run:
            try:
                (run.work / 'failure-pane.ansi.txt').write_text(run.tmux('capture-pane', '-p', '-e', '-t', 'probe:0.0'))
                run.shot('failure')
            except Exception as capture_error:
                run.result['failureCaptureError'] = repr(capture_error)
    finally:
        if run:
            try:
                run.close()
            except Exception as error:
                run.result.update(status='FAIL', allAssertionsPass=False, cleanupError=repr(error))
            result = run.result
            archive = args.out.with_suffix('.raw.tar.gz')
            with tarfile.open(archive, 'w:gz') as handle:
                handle.add(run.work, arcname='raw')
            result['rawArchive'] = dict(path=str(archive), sha256=GRAPHICS.sha(archive))
        args.out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({key: result.get(key) for key in ('status', 'allAssertionsPass', 'error', 'artifactDirectory', 'rawArchive')}, ensure_ascii=False, indent=2))
    return 0 if result.get('allAssertionsPass') else 1


if __name__ == '__main__':
    raise SystemExit(main())
