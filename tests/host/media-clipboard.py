#!/usr/bin/env python3
"""真实 NSPasteboard + 原始 Ctrl+V 验收；独立官方 Pi/Ghostty，本地 provider，finally 恢复完整剪贴板。"""
import argparse
import importlib.util
import json
from pathlib import Path
import select
import shutil
import subprocess
import sys
import tarfile
import tempfile
import traceback

if not __debug__:
    raise RuntimeError('禁止 -O 跳过验收')
sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SPEC = importlib.util.spec_from_file_location('clipboard_natural', HERE / 'media-natural-paste.py')
NATURAL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(NATURAL)
GRAPHICS = NATURAL.GRAPHICS


class Clipboard:
    def __init__(self, run):
        self.run = run
        executable = run.work / 'pasteboard-guardian'
        subprocess.run(['swiftc', str(HERE / 'media-clipboard.swift'), '-o', str(executable)], check=True, capture_output=True, timeout=30)
        # stderr 不收集用户数据；助手仅输出布尔值/计数，所有原剪贴板数据留在 Swift 内存。
        self.process = subprocess.Popen([str(executable)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, bufsize=1)
        self.backup = self.receive()
        run.result['clipboard'] = dict(backup=self.backup, restore=dict(verified=False))
        assert self.backup.get('complete'), '完整剪贴板备份失败；未修改剪贴板'

    def receive(self):
        assert select.select([self.process.stdout], [], [], 8)[0], '剪贴板助手等待超时'
        line = self.process.stdout.readline()
        assert line, '剪贴板助手提前退出'
        return json.loads(line)

    def write(self, kind, value):
        key = 'text' if kind == 'text' else 'path'
        self.process.stdin.write(json.dumps(dict(op=kind, **{key: str(value)})) + '\n')
        self.process.stdin.flush()
        result = self.receive()
        assert result.get('ok'), '测试剪贴板写入失败'

    def close(self):
        try:
            self.process.stdin.write('{"op":"restore"}\n')
            self.process.stdin.flush()
            result = self.receive()
        except (BrokenPipeError, AssertionError):
            # EOF 也触发 Swift defer；不终止持有唯一备份的进程。
            self.process.stdin.close()
            result = self.receive()
        self.run.result['clipboard']['restore'] = result
        self.process.wait(timeout=8)
        assert result.get('verified') is True, '原剪贴板全部 items/types/data 恢复未签收'


class Run(NATURAL.Run):
    def __init__(self, cli, destination, entry):
        super().__init__(cli, destination, entry)
        observer = self.fixture.read_text()
        # 只读公共接口观察原始 Ctrl+V，不包裹/替换任何生产编辑器或官方回调。
        observer = observer.replace('let reading=false;', '''let reading=false;
 pi.on("session_start",(_event,ctx)=>ctx.ui.onTerminalInput(data=>{if(data==="\\x16")log("raw-ctrl-v",{hex:Buffer.from(data).toString("hex")});}));
 pi.registerCommand("media-clipboard-expected",{handler:async(path)=>{
  const image=await prepareLocalAttachment(path,new AbortController().signal,20*1024*1024);
  log("clipboard-expected",{images:[{mimeType:image.mimeType,sha256:createHash("sha256").update(Buffer.from(image.imageData,"base64")).digest("hex"),bytes:Buffer.from(image.imageData,"base64").length}]});
 }});''')
        self.fixture.write_text(observer)
        self.result.update(scope='OFFICIAL_PI_REAL_NSPASTEBOARD_RAW_CTRL_V', productionFrozenAcknowledged=True,
                           harnessSha256={str(path.relative_to(ROOT)): GRAPHICS.sha(path) for path in [Path(__file__), HERE / 'media-clipboard.swift', HERE / 'media-natural-paste.py', HERE / 'media-graphics.py', HERE / 'media-widget.py']})
        self.result['limits'] = [
            '真实 macOS NSPasteboard，原生 PNG 表示/文件 URL 表示/普通文本；所有原剪贴板 items/types/data 仅在 Swift 内存备份并逐字节恢复验证',
            '独立真实 Ghostty/tmux；tmux send-keys -H 16 发送单字节 Ctrl+V，并由公开 onTerminalInput 只读证明；不使用 bracketed paste、主动 insertText 或模拟官方回调',
            '复用公共观察扩展提供本地 provider/草稿快照/独立 prepareLocalAttachment 基准；生产 Store、编辑器、onPasteImage 和官方 clipboard 模块未替换',
            'clear/reload 验证 Kitty owned image ID delete 和屏幕预览清空，不承诺官方临时文件由生产删除；夹具结束仅移除本次官方创建的文件',
            '单次运行等待最多8秒，Swift编译最多30秒，助手失联120秒自动恢复；不覆盖用户物理按键、其他终端/操作系统或终端ACK',
            '截图和像素检查需人工复核；raw只含测试夹具数据，不记录用户剪贴板类型名、内容或摘要',
        ]
        self.generated = set()


class Host(NATURAL.Host):
    def snapshot(self):
        offset = len(self.rows())
        self.run.tmux('send-keys', '-t', self.target, 'F8')
        return self.wait_event('editor-observed', offset)

    def ctrl_v(self, clipboard, kind, value, ready=None):
        clipboard.write(kind, value)
        offset, start = len(self.rows()), self.offset()
        # 真正发送原始 0x16；不把剪贴板内容传给终端输入或生产 insertText。
        self.run.tmux('send-keys', '-t', self.target, '-H', '16')
        raw = self.wait_event('raw-ctrl-v', offset)
        if ready:
            self.run.wait(lambda: NATURAL.re_ready(self.screen(), ready), 'Ctrl+V 附件未ready:' + ready)
            self.run.wait(lambda: bool(GRAPHICS.upload_ids(self.output(start))), 'Ctrl+V 预览未上传')
        else:
            # F8 可早于官方异步剪贴板读取完成；等待只读草稿状态达到预期。
            self.run.wait(lambda: self.snapshot()['text'] == value, 'Ctrl+V 普通文本未回退')
        return self.snapshot(), GRAPHICS.upload_ids(self.output(start)), raw


def expected(host, command):
    offset = len(host.rows())
    host.send(command)
    return host.wait_event('clipboard-expected', offset)['images']


def exercise(run, clipboard, video_enabled):
    host = Host(run, 'enabled' if video_enabled else 'default-video-disabled', video_enabled)
    case = dict(name=host.label, terminalFacts=host.terminal_facts, checks={}, pastes=[], cleanup={})
    run.result['cases'].append(case)
    checks = case['checks']
    if video_enabled:
        for kind in ['native-png', 'png-file', 'video-file']:
            path = run.video if kind == 'video-file' else run.fixtures[0]
            if kind == 'video-file':
                offset = len(host.rows())
                host.send('/media-graphics-video-expected')
                images = host.wait_event('video-expected', offset)['images']
            else:
                images = expected(host, '/media-clipboard-expected ' + str(path))
            draft = '保留已有中文草稿_' + kind
            host.type(draft)
            if kind == 'native-png':
                temporary = Path(tempfile.gettempdir())
                before = set(temporary.glob('pi-clipboard-*'))
                observed, owned, raw = host.ctrl_v(clipboard, 'png', run.fixtures[0], ready='pi-clipboard-')
                created = set(temporary.glob('pi-clipboard-*')) - before
                run.generated.update(created)
                assert len(created) == 1, '官方未生成恰好一个剪贴板临时文件'
                path = created.pop()
                # 官方可能重编码 PNG：独立验证解码像素，并保留本次生成文件供 raw 复核。
                from PIL import Image
                with Image.open(path) as actual, Image.open(run.fixtures[0]) as fixture:
                    checks['nativePngPixelsMatch'] = actual.convert('RGBA').tobytes() == fixture.convert('RGBA').tobytes() and actual.size == fixture.size
                evidence = host.work / 'official-clipboard.png'
                shutil.copyfile(path, evidence)
                case['officialTemporaryFile'] = dict(path=str(path), sha256=GRAPHICS.sha(path), rawEvidence='raw/' + host.label + '/official-clipboard.png', generatedBy='official handleClipboardPaste after raw 0x16 and NSPasteboard public.png')
            else:
                observed, owned, raw = host.ctrl_v(clipboard, 'file', path, ready=path.name)
            checks[kind + 'DraftPreserved'] = observed['text'] == draft
            checks[kind + 'RawCtrlV'] = raw['hex'] == '16'
            run.shot('clipboard-' + kind + ('-video-six-frame' if kind == 'video-file' else '-preview'))
            shot = run.result['screenshots'][-1]
            checks[kind + 'PreviewVisible'] = all(count > 100 for count in shot['videoSixColors']) if kind == 'video-file' else shot['pixels']['red'] > 100
            offset, start = len(host.rows()), host.offset()
            run.tmux('send-keys', '-t', host.target, 'Enter')
            provider = host.wait_event('provider', offset)
            host.wait_event('settled', offset)
            host.barrier()
            checks[kind + 'EnterTextUnchanged'] = provider['text'] == draft
            checks[kind + 'ExactlyOneImageHash'] = provider['images'] == images and len(provider['images']) == 1
            checks[kind + 'NoAbsolutePathInText'] = str(path) not in provider['text'] and str(run.work) not in provider['text'] and 'pi-clipboard-' not in provider['text']
            checks[kind + 'SentOwnedDeleted'] = bool(owned) and owned <= set(host.output(start)['deletes'])
            case['pastes'].append(dict(kind=kind, raw=raw, observed=observed, expectedImages=images, provider=provider, ownedIds=sorted(owned)))
            offset = len(host.rows())
            host.send('/new')
            host.wait_event('ready', offset)
            host.barrier()
        for action in ['clear', 'reload']:
            observed, owned, raw = host.ctrl_v(clipboard, 'file', run.fixtures[0], ready=run.fixtures[0].name)
            start, offset = host.offset(), len(host.rows())
            if action == 'clear':
                host.command('clear')
            else:
                host.send('/reload')
                host.wait_event('ready', offset)
                host.barrier()
            output = host.output(start)
            checks[action + 'OwnedDeleted'] = bool(owned) and owned <= set(output['deletes'])
            checks[action + 'PreviewClean'] = GRAPHICS.no_colors(run.shot('clipboard-' + action))
            checks[action + 'AttachmentGone'] = not NATURAL.re_ready(host.screen(), run.fixtures[0].name)
            case['cleanup'][action] = dict(ownedIds=sorted(owned), output=output, raw=raw)
        draft, text = '原有普通草稿:', '普通文本 CtrlV 回退，不是附件'
        host.type(draft)
        # 只写待粘贴后缀；ctrl_v 等待参数是完整预期草稿。
        clipboard.write('text', text)
        offset, start = len(host.rows()), host.offset()
        run.tmux('send-keys', '-t', host.target, '-H', '16')
        raw = host.wait_event('raw-ctrl-v', offset)
        run.wait(lambda: host.snapshot()['text'] == draft + text, '普通文本 CtrlV 未精确保留草稿')
        observed = host.snapshot()
        checks['plainTextFallsBackExactly'] = observed['text'] == draft + text and raw['hex'] == '16'
        checks['plainTextNoAttachment'] = not GRAPHICS.upload_ids(host.output(start))
        case['plainText'] = dict(observed=observed, raw=raw)
        run.shot('clipboard-plain-text-fallback')
        host.clear_editor()
    else:
        draft = '视频默认关闭保留草稿:'
        host.type(draft)
        clipboard.write('file', run.video)
        offset, start = len(host.rows()), host.offset()
        run.tmux('send-keys', '-t', host.target, '-H', '16')
        raw = host.wait_event('raw-ctrl-v', offset)
        # 官方复制文件分支在现有非空草稿之后补一个空格；关闭视频必须完整保留官方结果。
        expected_text = draft + ' ' + str(run.video)
        run.wait(lambda: host.snapshot()['text'] == expected_text, '默认关闭视频未原样回退官方路径')
        observed = host.snapshot()
        checks['disabledVideoFallsBackExactly'] = observed['text'] == expected_text and raw['hex'] == '16'
        checks['disabledVideoNoAttachment'] = not GRAPHICS.upload_ids(host.output(start)) and not NATURAL.re_ready(host.screen(), run.video.name)
        case['disabledVideo'] = dict(observed=observed, raw=raw)
        run.shot('clipboard-default-video-disabled')
        host.clear_editor()
    host.quit()
    case['events'], case['output'] = host.rows(), host.output()
    run.tmux('pipe-pane', '-t', host.target)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pi-cli', type=Path, default=Path('/Users/jackice/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'))
    parser.add_argument('--entry', type=Path, default=ROOT / 'index.ts')
    parser.add_argument('--out', type=Path, default=ROOT / 'docs/evidence/clipboard/result.json')
    parser.add_argument('--production-frozen', action='store_true', required=True, help='主会话明确冻结生产后才能运行')
    args = parser.parse_args()
    # 在创建窗口、备份或写入剪贴板之前检查截图运行时依赖。
    from PIL import Image
    args.out = args.out.resolve()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    run, clipboard = None, None
    result = dict(status='FAIL', allAssertionsPass=False)
    try:
        run = Run(args.pi_cli.resolve(strict=True), args.out, args.entry.resolve(strict=True))
        clipboard = Clipboard(run)
        for enabled in [True, False]:
            exercise(run, clipboard, enabled)
    except Exception as error:
        (run.result if run else result).update(status='FAIL', error=repr(error), traceback=traceback.format_exc())
    finally:
        if clipboard:
            try:
                clipboard.close()
            except Exception as error:
                run.result.update(status='FAIL', clipboardRestoreError=repr(error))
        if run:
            run.close()
            run.result['sourceUnchangedDuringRun'] = NATURAL.source_hashes() == run.result['sourceSha256']
            for path in run.generated:
                path.unlink(missing_ok=True)
            result = run.result
            result['allAssertionsPass'] = 'error' not in result and 'clipboardRestoreError' not in result and result['sourceUnchangedDuringRun'] and result.get('clipboard', {}).get('restore', {}).get('verified') is True and len(result['cases']) == 2 and all(all(case['checks'].values()) for case in result['cases'])
            result['status'] = 'CAPTURED_REQUIRES_REVIEW' if result['allAssertionsPass'] else 'FAIL'
            archive = args.out.with_suffix('.raw.tar.gz')
            with tarfile.open(archive, 'w:gz') as handle:
                # 二进制助手不含用户数据，但无需进入可复核原始终端/事件证据。
                for path in sorted(run.work.iterdir()):
                    if path.name != 'pasteboard-guardian' and not path.is_socket():
                        handle.add(path, arcname='raw/' + path.name)
            result['rawArchive'] = dict(path=str(archive.relative_to(ROOT)), sha256=GRAPHICS.sha(archive))
        args.out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({key: result.get(key) for key in ['status', 'allAssertionsPass', 'error', 'clipboard', 'artifactDirectory', 'rawArchive']}, ensure_ascii=False, indent=2))
    return 0 if result.get('allAssertionsPass') else 1


if __name__ == '__main__':
    raise SystemExit(main())
