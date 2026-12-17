#!/usr/bin/env python3
"""官方 Pi + 独立 Ghostty 的内联附件鼠标/按键验收；仅收到 freeze 后运行。"""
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

if not __debug__:
    raise RuntimeError('禁止 -O 跳过验收')
sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SPEC = importlib.util.spec_from_file_location('inline_cards', HERE / 'media-cards.py')
CARDS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CARDS)
GRAPHICS = CARDS.GRAPHICS
MARKER = re.compile(r'▧ #\d+\b')


def observer_source(cli, release):
    """只用官方公开扩展/provider/UI API；预期图片由官方 resizeImage 独立计算。"""
    ai = cli.parents[3] / 'pi-ai/dist/index.js'
    public = cli.parents[1] / 'index.js'
    return '''import {appendFileSync,readFileSync,existsSync} from "node:fs";
import {createHash} from "node:crypto";
import {createAssistantMessageEventStream,fauxAssistantMessage} from AI_IMPORT;
import {resizeImage} from PI_IMPORT;
const log=(event,data={})=>appendFileSync(process.env.MEDIA_GRAPHICS_LOG,JSON.stringify({event,pid:process.pid,...data})+"\\n");
const summarize=content=>(Array.isArray(content)?content:[]).filter(b=>b.type==="image").map(b=>({mimeType:b.mimeType,sha256:createHash("sha256").update(Buffer.from(b.data,"base64")).digest("hex"),bytes:Buffer.from(b.data,"base64").length}));
export default function(pi){
 pi.registerProvider("media-graphics",{api:"media-graphics",apiKey:"local-only",baseUrl:"http://127.0.0.1:1",models:[{id:"local",input:["text","image"],reasoning:false,cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:16384,maxTokens:64}],streamSimple(model,context){
  const stream=createAssistantMessageEventStream();const users=context.messages.filter(m=>m.role==="user");const user=users.at(-1);
  log("provider",{userCount:users.length,images:summarize(user?.content),text:typeof user?.content==="string"?user.content:(user?.content??[]).filter(b=>b.type==="text").map(b=>b.text).join("")});
  const finish=()=>{const message=fauxAssistantMessage("MEDIA_INLINE_DONE");Object.assign(message,{api:model.api,provider:model.provider,model:model.id});stream.push({type:"done",reason:message.stopReason,message});stream.end();};
  const text=typeof user?.content==="string"?user.content:(user?.content??[]).filter(b=>b.type==="text").map(b=>b.text).join("");
  if(text==="MEDIA_INLINE_HOLD"){const deadline=Date.now()+7000;const timer=setInterval(()=>{if(existsSync(RELEASE_GATE)){clearInterval(timer);log("hold-released");finish();}else if(Date.now()>deadline){clearInterval(timer);log("hold-timeout");finish();}},20);}else finish();return stream;
 }});
 pi.on("session_start",(event,ctx)=>{log("ready",{reason:event.reason,session:ctx.sessionManager.getSessionId(),term:process.env.TERM,termProgram:process.env.TERM_PROGRAM});ctx.ui.onTerminalInput(data=>{if(data.includes("\\x1b[<")||["\\x7f","\\x1b[3~"].includes(data))log("raw-key",{hex:Buffer.from(data).toString("hex")});});});
 pi.on("session_shutdown",event=>log("shutdown",{reason:event.reason}));
 pi.on("agent_settled",()=>log("settled"));
 pi.on("input",event=>{log("input-observed",{text:event.text,source:event.source,streamingBehavior:event.streamingBehavior,images:summarize(event.images)});});
 pi.on("message_end",({message})=>{if(message.role==="user")log("user",{images:summarize(message.content)});});
 pi.registerShortcut("f8",{description:"只读内联标记草稿快照",handler:async ctx=>log("editor-observed",{text:ctx.ui.getEditorText()})});
 pi.registerCommand("media-graphics-barrier",{handler:async(token,ctx)=>log("barrier",{token,editor:ctx.ui.getEditorText()})});
 pi.registerCommand("media-graphics-quit",{handler:async(_args,ctx)=>{log("quit-request");ctx.shutdown();}});
 pi.registerCommand("media-inline-expected",{handler:async()=>{const images=[];for(const path of JSON.parse(readFileSync(process.env.MEDIA_GRAPHICS_FILES,"utf8"))){const image=await resizeImage(readFileSync(path),"image/png",{maxWidth:2000,maxHeight:2000,maxBytes:4.5*1024*1024});images.push({mimeType:image.mimeType,sha256:createHash("sha256").update(Buffer.from(image.data,"base64")).digest("hex"),bytes:Buffer.from(image.data,"base64").length});}log("expected",{images});}});
}
'''.replace('AI_IMPORT', json.dumps(str(ai))).replace('PI_IMPORT', json.dumps(str(public))).replace('RELEASE_GATE', json.dumps(str(release)))


# CGEvent 只投向本轮标题/进程唯一匹配的窗口。无系统剪贴板/输入法修改。
NATIVE = '''import AppKit
import ApplicationServices
import Foundation
func fail(_ message:String)->Never{FileHandle.standardError.write(Data((message+"\\n").utf8));exit(2)}
let args=Array(CommandLine.arguments.dropFirst())
guard args.count>=2 else{fail("missing action/title")}
let windows=CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements],kCGNullWindowID) as? [[String:Any]] ?? []
let matches=windows.filter{($0[kCGWindowOwnerName as String] as? String)=="Ghostty" && ($0[kCGWindowName as String] as? String)==args[1]}
guard matches.count==1,let window=matches.first,let id=window[kCGWindowNumber as String] as? UInt32,let pid=window[kCGWindowOwnerPID as String] as? Int32,let bounds=window[kCGWindowBounds as String] as? [String:Double],let app=NSRunningApplication(processIdentifier:pid),app.bundleIdentifier=="com.mitchellh.ghostty" else{fail("isolated Ghostty window not uniquely found")}
var result:[String:Any]=["windowId":id,"pid":pid,"bounds":bounds]
if args[0]=="click"{
 guard args.count==6,CGPreflightPostEventAccess(),let columns=Double(args[2]),let rows=Double(args[3]),let column=Double(args[4]),let row=Double(args[5]),column>=0,column<columns,row>=0,row<rows else{fail("invalid cell or event permission denied")}
 guard let x=bounds["X"],let y=bounds["Y"],let width=bounds["Width"],let height=bounds["Height"] else{fail("invalid window bounds")}
 guard app.activate(options:[]) else{fail("cannot activate isolated Ghostty")}
 let deadline=Date(timeIntervalSinceNow:1)
 while NSWorkspace.shared.frontmostApplication?.processIdentifier != pid && Date()<deadline{RunLoop.current.run(until:Date(timeIntervalSinceNow:0.02))}
 guard NSWorkspace.shared.frontmostApplication?.processIdentifier==pid else{fail("isolated Ghostty is not frontmost")}
 let point=CGPoint(x:x+(column+0.5)*width/columns,y:y+(row+0.5)*height/rows)
 guard let moved=CGEvent(mouseEventSource:nil,mouseType:.mouseMoved,mouseCursorPosition:point,mouseButton:.left),let down=CGEvent(mouseEventSource:nil,mouseType:.leftMouseDown,mouseCursorPosition:point,mouseButton:.left),let up=CGEvent(mouseEventSource:nil,mouseType:.leftMouseUp,mouseCursorPosition:point,mouseButton:.left) else{fail("cannot create mouse events")}
 moved.post(tap:.cghidEventTap);down.post(tap:.cghidEventTap);up.post(tap:.cghidEventTap)
 RunLoop.current.run(until:Date(timeIntervalSinceNow:0.15))
 result["point"]=["x":point.x,"y":point.y];result["cell"]=["column":column,"row":row];result["delivery"]="real CGEvent HID mouse down/up; no injected terminal escape"
}
let data=try JSONSerialization.data(withJSONObject:result,options:[.sortedKeys]);print(String(data:data,encoding:.utf8)!)
'''


class Run(CARDS.Run):

    def __init__(self, cli, destination, entry, media):
        self.cli, self.entry, self.destination = cli, entry, destination
        self.work = Path(tempfile.mkdtemp(prefix='pi-media-inline-')).resolve()
        self.result = dict(status='FAIL', allAssertionsPass=False, artifactDirectory=str(self.work),
            recordedAt=datetime.now(timezone.utc).isoformat(), command=sys.argv, screenshots=[], boundedCommands=[])
        self.socket = self.work / 'tmux.sock'
        self.title = 'MEDIA_INLINE_' + self.work.name.rsplit('-', 1)[-1]
        self.env = {key: value for key, value in os.environ.items()
                    if key not in ('TMUX', 'TMUX_PANE', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION')}
        self.env.update(HOME=str(self.work), PI_TELEMETRY='0', PI_OFFLINE='1', PI_HYPERLINKS='0')
        self.fixture = self.work / 'observer.ts'
        self.release = self.work / 'release-provider'
        self.fixture.write_text(observer_source(cli, self.release))
        self.native = self.work / 'mouse.swift'
        self.native.write_text(NATIVE)
        self.native_binary = self.work / 'mouse'
        subprocess.run(['swiftc', str(self.native), '-o', str(self.native_binary)], check=True, capture_output=True, timeout=20)
        self.fixtures, media_facts = [], []
        from PIL import Image
        for index, path in enumerate(media):
            with Image.open(path) as image:
                assert image.format == 'PNG' and image.width >= 300 and image.height >= 200, '使用已确认无敏感内容的真实PNG截图'
                assert len(image.convert('RGB').getcolors(image.width * image.height)) > 100, '拒绝纯色占位图'
                dimensions = list(image.size)
            target = self.work / ('第' + str(index + 1) + '张 中文 界面截图.png')
            shutil.copyfile(path, target)
            self.fixtures.append(target)
            media_facts.append(dict(source=str(path), temporaryCopy=str(target), sha256=GRAPHICS.sha(path), dimensions=dimensions))
        self.read_image, self.video = self.fixtures[0], self.work / 'unused.mp4'
        self.video_options = dict(enabled=False)
        manifest = json.loads((cli.parents[2] / 'package.json').read_text())
        assert manifest['name'] == '@earendil-works/pi-coding-agent', '只允许官方Pi'
        self.result = dict(recordedAt=datetime.now(timezone.utc).isoformat(), status='FAIL', allAssertionsPass=False,
            scope='OFFICIAL_PI_REAL_GHOSTTY_INLINE_MARKERS', productionFrozenAcknowledged=True,
            command=sys.argv, productionEntry=str(entry), artifactDirectory=str(self.work), sourceSha256=CARDS.source_hashes(),
            harnessSha256={str(path.relative_to(ROOT)): GRAPHICS.sha(path) for path in
                (Path(__file__), HERE / 'media-cards.py', HERE / 'media-graphics.py', HERE / 'media-widget.py')},
            officialHost=dict(cli=str(cli), version=manifest['version'], cliSha256=GRAPHICS.sha(cli),
                runtimeSha256=GRAPHICS.sha(cli.parent / 'cli-runtime.js')), media=media_facts,
            cases=[], screenshots=[], boundedCommands=[], limits=[
                '独立真实Ghostty/tmux；生产index.ts单独加载；不替换Editor/Store/图形实现',
                '只用公开provider/事件/只读getEditorText/barrier及官方resizeImage计算独立图片hash',
                '自然bracketed paste不写剪贴板；鼠标由CGEvent真实窗口点击，tmux原始SGR日志证明交付',
                '无边框零padding固定字体窗口便于公开终端cell到屏幕坐标转换；regular/fullscreen指Pi布局',
                'raw terminal/JSONL/ANSI pane/未裁剪窗口截图全部留本地；每个等待有界',
                '图片placement删除和干净pane不能代替人工像素复核；不自动签收、不发布'])
        terminal_launch = self.work / 'terminal-launch.sh'
        terminal_launch.write_text('#!/bin/sh\ncd ' + shlex.quote(str(self.work)) + '\nexec ' + shlex.join([
            shutil.which('tmux'), '-vv', '-S', str(self.socket), '-f', '/dev/null',
            'new-session', '-s', 'probe', '/bin/zsh', '-f']) + '\n')
        command = ['open', '-na', 'Ghostty.app', '--args', '--config-default-files=false', '--term=xterm-256color',
            '--title=' + self.title, '--window-decoration=false', '--window-padding-x=0', '--window-padding-y=0',
            '--window-width=110', '--window-height=42', '--font-size=13', '--mouse-hide-while-typing=false',
            '-e', '/bin/sh', str(terminal_launch)]
        self.result['boundedCommands'].append(dict(argv=command, timeoutSeconds=5))
        subprocess.run(command, check=True, timeout=5)
        self.wait(lambda: bool(self.tmux('list-clients', check=False)), '真实Ghostty未附着')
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
            raise AssertionError(('没有真实Ghostty祖先', chain))
        self.result['realTerminalOrigin'] = dict(clients=clients, processAncestors=chain, termProgramOverridden=False)

    def tmux(self, *args, check=True):
        command = ['tmux', '-S', str(self.socket), *args]
        self.result['boundedCommands'].append(dict(argv=command, timeoutSeconds=4))
        value = subprocess.run(command, env=self.env, cwd=self.work, capture_output=True,
            text=True, timeout=4, check=check).stdout
        # .strip()会删fullscreen顶部空行，令真实鼠标命中上方状态栏而不是编辑行。
        return value.rstrip('\n') if args and args[0] == 'capture-pane' else value.strip()

    def window(self, *arguments):
        command = [str(self.native_binary), *arguments[:1], self.title, *map(str, arguments[1:])]
        self.result['boundedCommands'].append(dict(argv=command, timeoutSeconds=4))
        return json.loads(subprocess.check_output(command, text=True, timeout=4))

    def shot(self, label):
        window = self.window('state')
        path = self.destination.parent / ('media-inline-' + label + '.png')
        command = ['/usr/sbin/screencapture', '-x', '-o', '-l', str(window['windowId']), str(path)]
        subprocess.run(command, check=True, timeout=5)
        self.result['boundedCommands'].append(dict(argv=command, timeoutSeconds=5))
        item = dict(path=str(path), sha256=GRAPHICS.sha(path), window=window, capture='未裁剪独立Ghostty原始窗口')
        self.result['screenshots'].append(item)
        return item


class Host(CARDS.Host):
    def observe(self):
        # 官方getEditorText读取getExpandedText：修复后它正确返回clean正文，
        # 可视marker和原生paste折叠token必须从真实pane独立观察，不能改回私有Editor。
        expanded = super().observe()
        styled = self.run.tmux('capture-pane', '-p', '-e', '-t', self.target)
        lines = CARDS.SGR.sub('', styled).splitlines()
        candidates = [line.split('╰─ ', 1)[1].rstrip() for line in lines if line.startswith('╰─ ')]
        assert len(candidates) == 1, ('真实编辑行不是唯一可见行', candidates, expanded)
        self.last_expanded_observation = expanded
        return candidates[0]

    def capture(self, phase, case):
        styled = self.run.tmux('capture-pane', '-p', '-e', '-t', self.target)
        path = self.work / (phase + '.ansi.txt')
        path.write_text(styled)
        block = CARDS.cards(styled)
        case['phases'][phase] = dict(pane=str(path), editor=self.observe(), cards=block,
            expandedEditor=self.last_expanded_observation, screenshot=self.run.shot(self.label + '-' + phase))
        return block

    def paste_image(self, path, count):
        start = self.offset()
        payload = str(path).replace(' ', '\\ ')
        self.type('\x1b[200~' + payload + '\x1b[201~')
        self.run.wait(lambda: bool(GRAPHICS.upload_ids(self.output(start))), '自然截图缩略图未上传')
        self.run.wait(lambda: len(CARDS.cards(self.run.tmux('capture-pane', '-p', '-e', '-t', self.target))) == count,
                      '自然截图卡片数量不符')
        observed = self.observe()
        return dict(payload=payload, observed=observed, ownedIds=sorted(GRAPHICS.upload_ids(self.output(start))))

    def locate_marker(self, marker, after, case, keyboard):
        if not keyboard:
            return self.click_marker(marker, after, case)
        # regular宿主不路由鼠标；只独立验证键盘，不把键盘结果记成鼠标PASS。
        text = self.observe()
        assert text.count(marker) == 1, ('键盘定位标记必须唯一', marker, text)
        prefix = text[:text.index(marker) + (len(marker) if after else 0)]
        self.run.tmux('send-keys', '-t', self.target, 'Home')
        for _ in prefix:
            self.run.tmux('send-keys', '-t', self.target, 'Right')
        case.setdefault('keyboardLocations', []).append(dict(marker=marker, after=after, text=text,
            rightKeys=len(prefix), source='真实Home/Right按键；非鼠标替代PASS'))

    def click_marker(self, marker, after, case):
        """只从实际pane找编辑器marker，排除卡片标题；不读取Editor私有布局。"""
        text = self.observe()
        styled = self.run.tmux('capture-pane', '-p', '-e', '-t', self.target)
        lines = CARDS.styled_lines(styled)
        blocks = CARDS.cards(styled)
        card_rows = {row for block in blocks.values() for row in range(block['row'], block['row'] + (block['height'] or 1))}
        candidates = [(row, match.start()) for row, (plain, _) in enumerate(lines) if row not in card_rows
                      for match in re.finditer(re.escape(marker) + r'(?!\d)', plain)]
        assert len(candidates) == 1, ('编辑区标记不是唯一可见命中', marker, candidates, text)
        row, column = candidates[0]
        column += len(marker) if after else 0
        width, height = map(int, self.run.tmux('display-message', '-p', '-t', self.target, '#{pane_width}\t#{pane_height}').split('\t'))
        logs = list(self.run.work.glob('tmux-server-*.log'))
        assert len(logs) == 1, ('没有唯一tmux原始日志', logs)
        offset = logs[0].stat().st_size
        receipt = self.run.window('click', width, height, column, row)
        item = dict(marker=marker, after=after, receipt=receipt, rawLog=str(logs[0]), logOffset=offset)
        case.setdefault('mouse', []).append(item)
        # fullscreen先于扩展监听器consume鼠标，使用tmux自身原始接收日志而非私有Editor。
        def ingress():
            with logs[0].open('rb') as handle:
                handle.seek(offset)
                return handle.read().decode(errors='replace')
        expected = 'writing mouse \\033[<0;' + str(column + 1) + ';' + str(row + 1) + 'M to %0'
        self.run.wait(lambda: expected in ingress(), 'tmux未把真实鼠标目标cell送达Pi')
        item['receivedLog'] = ingress()
        item['expectedMouseDelivery'] = expected
        return receipt

    def command_with_markers(self, command):
        # 不能调用传统send()：其C-u会先删marker/附件，伪造生命周期清理成功。
        # 在真实标记前输入slash命令；生产按公开提交路径剥离绑定标记后交官方命令分发。
        self.run.tmux('send-keys', '-t', self.target, 'Home')
        self.run.tmux('send-keys', '-t', self.target, '-l', command + ' ')
        before = self.observe()
        self.run.tmux('send-keys', '-t', self.target, 'Enter')
        return before

    def new_session(self):
        offset = len(self.rows())
        self.send('/new')
        self.wait_event('ready', offset)
        self.barrier()

    def paste_text(self, text):
        return self.type('\x1b[200~' + text + '\x1b[201~')

    def submit(self):
        offset = len(self.rows())
        self.run.tmux('send-keys', '-t', self.target, 'Enter')
        provider = self.wait_event('provider', offset)
        self.wait_event('settled', offset)
        self.barrier()
        rows = self.rows()[offset:]
        return provider, [row for row in rows if row['event'] == 'provider'], [row for row in rows if row['event'] == 'user']


def exercise(run, mode, keyboard=False):
    host = Host(run, mode)
    case = dict(name=mode, checks={}, phases={}, imports=[], cleanup={}, terminalFacts=host.terminal_facts)
    run.result['cases'].append(case)
    checks = case['checks']
    if keyboard:
        case['mouseAcceptance'] = dict(status='BLOCKED', reason='官方Pi 1.9.1 regular不路由鼠标；键盘路径不代替鼠标PASS',
            source=str(run.cli.parents[2] / 'docs/tui.md'))
    offset = len(host.rows())
    host.send('/media-inline-expected')
    expected = host.wait_event('expected', offset)['images']
    host.barrier()
    prefix, middle, suffix = '前文中文🙂', '中段中文🧪', '尾文中文🚀'
    host.type(prefix)
    first = host.paste_image(run.fixtures[0], 1)
    host.type(middle)
    second = host.paste_image(run.fixtures[1], 2)
    host.type(suffix)
    case['imports'].extend([first, second])
    draft = prefix + '▧ #1' + middle + '▧ #2' + suffix
    block = host.capture('double-inline', case)
    checks['自然粘贴光标处出现两个编号'] = host.observe() == draft and set(block) == {1, 2}
    checks['原始文件路径不进入草稿'] = all(item['payload'] not in host.observe() for item in case['imports'])
    start = host.offset()
    host.locate_marker('▧ #1', True, case, keyboard)
    after_backspace = host.key('BSpace', observe=True)
    host.wait_cards([2])
    host.capture('mouse-backspace-first', case)
    checks['键盘定位一次Backspace删第一图' if keyboard else '真实鼠标第一标记后一次Backspace删第一图'] = (after_backspace == prefix + middle + '▧ #2' + suffix
        and CARDS.assert_owned(host.output(start), set(first['ownedIds']) | set(second['ownedIds']), first['ownedIds']))
    checks['中文emoji原样保留'] = all(value in after_backspace for value in (prefix, middle, suffix))
    # 在剩余图之后另一个位置导入，再在标记左侧一次Delete；剩余第二图用于真实provider验证。
    host.key('End')
    third = host.paste_image(run.fixtures[0], 2)
    case['imports'].append(third)
    third_marker = MARKER.findall(host.observe())[-1]
    start = host.offset()
    host.locate_marker(third_marker, False, case, keyboard)
    after_delete = host.key('DC', observe=True)
    host.wait_cards([2])
    host.capture('mouse-delete-other-position', case)
    checks['另一位置一次Delete删整图'] = (after_delete == prefix + middle + '▧ #2' + suffix
        and CARDS.assert_owned(host.output(start), set(second['ownedIds']) | set(third['ownedIds']), third['ownedIds']))
    host.key('End')
    start = host.offset()
    typed = host.type('#1')
    one = host.key('BSpace', observe=True)
    two = host.key('BSpace', observe=True)
    host.capture('handwritten-marker-native-delete', case)
    checks['手写编号不绑定附件'] = (typed == after_delete + '#1' and one == after_delete + '#'
        and two == after_delete and not host.output(start)['deletes'])
    literal = ' 手写#1'
    host.type(literal)
    provider, providers, users = host.submit()
    case['remainingSubmission'] = dict(provider=provider, providers=providers, users=users)
    clean = prefix + middle + suffix + literal
    checks['剩余图片provider哈希准确'] = provider['images'] == [expected[1]]
    checks['提交正文仅剥离绑定编号且保留中文emoji手写编号'] = provider['text'] == clean
    checks['剩余图片仅提交一条用户消息'] = len(providers) == len(users) == 1
    checks['发送后草稿无编号'] = host.observe() == ''
    host.wait_cards([])
    host.capture('sent-clean', case)
    # 与上一轮明确隔离的纯标记Enter，覆盖官方宿主空文本门禁。
    offset = len(host.rows())
    host.send('/new')
    host.wait_event('ready', offset)
    host.barrier()
    image_only = host.paste_image(run.fixtures[0], 1)
    marker_only = host.observe()
    checks['纯图发送前仅有真实绑定标记'] = MARKER.fullmatch(marker_only) is not None
    host.capture('image-only-before-enter', case)
    provider, providers, users = host.submit()
    case['imageOnlySubmission'] = dict(before=marker_only, provider=provider, providers=providers, users=users)
    checks['纯标记Enter发送一条纯图'] = (provider['text'] == '' and provider['images'] == [expected[0]]
        and len(providers) == len(users) == 1)
    checks['纯图发送后无标记'] = host.observe() == ''
    host.wait_cards([])
    host.capture('image-only-sent-clean', case)
    for action in ('clear', 'reload'):
        item = host.paste_image(run.fixtures[1], 1)
        before = host.observe()
        start, offset = host.offset(), len(host.rows())
        command_draft = host.command_with_markers('/prompt-attach clear' if action == 'clear' else '/reload')
        if action == 'reload':
            host.wait_event('ready', offset)
        host.wait_cards([])
        host.barrier()
        block = host.capture(action + '-clean', case)
        output = host.output(start)
        case['cleanup'][action] = dict(before=before, commandDraft=command_draft, ownedIds=item['ownedIds'], output=output)
        checks[action + '命令前保留真实标记'] = (MARKER.fullmatch(before) is not None
            and command_draft.endswith(before) and bool(item['ownedIds']))
        checks[action + '定向释放所有图形'] = CARDS.assert_owned(output, item['ownedIds'], item['ownedIds'])
        checks[action + '无卡片无marker'] = not block and host.observe() == ''
    exercise_regressions(host, case, expected)
    host.quit()
    case['events'], case['output'] = host.rows(), host.output()
    checks['无意外重复provider调用'] = len([row for row in case['events'] if row['event'] == 'provider']) == 6
    checks['扩展不使用全局图形删除'] = not any(row.get('a') == 'd' and row.get('d') in ('A', 'a') for row in case['output']['commands'])
    case['hostBareDeletes'] = [row for row in case['output']['bareCommands'] if row.get('a') == 'd']
    run.tmux('pipe-pane', '-t', host.target)


def exercise_regressions(host, case, expected):
    run, checks = host.run, case['checks']
    # 原生大paste由官方Editor自行折叠/重编号；不读写其pastes Map。
    host.new_session()
    first, second = '甲' * 1100, '乙' * 1200
    first_view = host.paste_text(first)
    second_view = host.paste_text(second)
    item = host.paste_image(run.fixtures[0], 1)
    host.capture('large-paste-two-before-delete', case)
    run.tmux('send-keys', '-t', host.target, 'Home', 'Right', 'BSpace')
    after = host.observe()
    host.capture('large-paste-first-deleted', case)
    provider, providers, users = host.submit()
    case['largePasteSubmission'] = dict(firstLength=len(first), secondLength=len(second), firstView=first_view,
        secondView=second_view, afterDelete=after, attachment=item, provider=provider, providers=providers, users=users)
    checks['大paste真实折叠两段'] = ('1100 chars' in first_view and '1100 chars' in second_view and '1200 chars' in second_view)
    checks['删第一个大paste后Enter保留第二段完整1200字'] = provider['text'] == second
    checks['大paste重编号后附件图片哈希准确'] = provider['images'] == [expected[0]]
    checks['大paste提交无折叠标记且仅一条消息'] = (len(providers) == len(users) == 1
        and '[paste #' not in provider['text'] and '▧' not in provider['text'])
    host.wait_cards([])
    # 更关键的交错来源：paste1→图片→paste2，删paste1会让paste2原生重编号。
    # 附件位于两个折叠token中间，不能将重编号字符串diff误判为附件被删。
    host.new_session()
    first_view = host.paste_text(first)
    item = host.paste_image(run.fixtures[0], 1)
    second_view = host.paste_text(second)
    host.capture('interleaved-paste-two-before-delete', case)
    start = host.offset()
    run.tmux('send-keys', '-t', host.target, 'Home', 'Right', 'BSpace')
    after = host.observe()
    block = host.capture('interleaved-paste-first-deleted', case)
    checks['交错paste重编号不误删图片'] = (set(block) == {1} and MARKER.search(after) is not None
        and not host.output(start)['deletes'])
    provider, providers, users = host.submit()
    case['interleavedPasteSubmission'] = dict(firstLength=len(first), secondLength=len(second),
        firstView=first_view, secondView=second_view, afterDelete=after, attachment=item,
        provider=provider, providers=providers, users=users)
    checks['交错paste删首段后正文完整1200字'] = provider['text'] == second
    checks['交错paste删首段后图片hash准确且一条消息'] = (provider['images'] == [expected[0]]
        and len(providers) == len(users) == 1)
    host.wait_cards([])
    # 真正流式期间AltEnter followUp；只有本地provider受公开文件gate控制。
    host.new_session()
    run.release.unlink(missing_ok=True)
    offset = len(host.rows())
    host.type('MEDIA_INLINE_HOLD')
    run.tmux('send-keys', '-t', host.target, 'Enter')
    host.wait_event('provider', offset, lambda row: row['text'] == 'MEDIA_INLINE_HOLD')
    draft = 'AltEnter跟随中文🙂'
    host.type(draft)
    item = host.paste_image(run.fixtures[1], 1)
    host.capture('alt-enter-followup-before', case)
    offset = len(host.rows())
    run.tmux('send-keys', '-t', host.target, 'M-Enter')
    observed = host.wait_event('input-observed', offset, lambda row: row.get('text') == draft)
    run.release.touch()
    provider = host.wait_event('provider', offset, lambda row: row.get('text') == draft)
    host.wait_event('settled', offset)
    host.barrier()
    rows = host.rows()[offset:]
    case['altEnterSubmission'] = dict(attachment=item, input=observed, provider=provider,
        providers=[row for row in rows if row['event'] == 'provider'], users=[row for row in rows if row['event'] == 'user'])
    checks['AltEnter真实followUp正文无marker'] = observed.get('streamingBehavior') == 'followUp' and provider['text'] == draft
    checks['AltEnter跟随图片hash准确且仅一次'] = (provider['images'] == [expected[1]]
        and len(case['altEnterSubmission']['providers']) == len(case['altEnterSubmission']['users']) == 1)
    checks['AltEnter无gate超时'] = not any(row['event'] == 'hold-timeout' for row in host.rows())
    host.wait_cards([])
    host.capture('alt-enter-followup-clean', case)
    # reload候选Enter直接提交；clear先Tab补全slash命令，再输入公开子命令。
    host.new_session()
    case['autocompleteCleanup'] = {}
    for action in ('clear', 'reload'):
        item = host.paste_image(run.fixtures[0], 1)
        marker = host.observe()
        prefix = '/prompt-att' if action == 'clear' else '/reloa'
        run.tmux('send-keys', '-t', host.target, 'Home')
        run.tmux('send-keys', '-t', host.target, '-l', prefix)
        # 末尾是真实附件标记；光标停在命令prefix尾部触发官方autocomplete。
        target = '/prompt-attach' if action == 'clear' else '/reload'
        # 输入本身可能已自动打开候选；先原生Escape取消，再Tab明确只打开不应用。
        run.tmux('send-keys', '-t', host.target, 'Escape', 'Tab')
        # 官方候选label不带slash；必须看到箭头候选行，不能把已完成正文误当菜单。
        candidate = re.compile(r'→\s+' + re.escape(target[1:]) + r'\b')
        run.wait(lambda: candidate.search(host.screen()) is not None, '真实slash候选未出现:' + target)
        host.capture('autocomplete-' + action + '-suggestions', case)
        if action == 'clear':
            # 再次Tab应用可见候选；不将这个路径谎称为Enter直接确认候选。
            run.tmux('send-keys', '-t', host.target, 'Tab')
        completed = host.observe()
        if action == 'clear':
            assert completed.startswith(target), ('Tab没有完成公开slash命令', completed)
        else:
            assert completed.startswith(prefix) and not completed.startswith(target), ('Enter前候选已被Tab应用，不能验收Enter确认', completed)
        start, offset = host.offset(), len(host.rows())
        if action == 'clear':
            # 保留后面的marker，在命令名后的当前光标处输入clear参数。
            run.tmux('send-keys', '-t', host.target, '-l', ' clear ')
        before = host.observe()
        run.tmux('send-keys', '-t', host.target, 'Enter')
        if action == 'reload':
            host.wait_event('ready', offset)
        host.wait_cards([])
        host.barrier()
        block = host.capture('autocomplete-' + action + '-clean', case)
        output = host.output(start)
        case['autocompleteCleanup'][action] = dict(marker=marker, prefix=prefix, completed=completed,
            beforeEnter=before, ownedIds=item['ownedIds'], output=output)
        label = 'slashTab补全后clear' if action == 'clear' else 'reload候选Enter确认'
        checks[label + '仍保留真实marker至Enter'] = marker in before
        checks[label + '定向删图无marker残留'] = (not block and host.observe() == ''
            and CARDS.assert_owned(output, item['ownedIds'], item['ownedIds']))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pi-cli', type=Path, default=Path('/Users/jackice/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'))
    parser.add_argument('--entry', type=Path, default=ROOT / 'index.ts')
    parser.add_argument('--out', type=Path, default=ROOT / 'docs/evidence/inline-markers-local/result.json')
    parser.add_argument('--media', type=Path, nargs=2, default=[ROOT / 'docs/evidence/media-graphics-regular-on-read-expanded.png', ROOT / 'docs/evidence/media-graphics-regular-on-dual.png'])
    parser.add_argument('--mode', choices=['regular', 'fullscreen', 'both'], default='both')
    parser.add_argument('--regular-keyboard', action='store_true', help='regular鼠标仍BLOCKED；独立运行键盘和provider清理路径')
    parser.add_argument('--production-frozen', action='store_true', required=True, help='仅在主会话freeze通知后使用')
    args = parser.parse_args()
    args.out = args.out.resolve()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    run, result = None, dict(status='FAIL', allAssertionsPass=False)
    try:
        cli, entry, media = args.pi_cli.resolve(strict=True), args.entry.resolve(strict=True), [path.resolve(strict=True) for path in args.media]
        run = Run.__new__(Run)
        run.__init__(cli, args.out, entry, media)
        for mode in (['regular', 'fullscreen'] if args.mode == 'both' else [args.mode]):
            exercise(run, mode, keyboard=args.regular_keyboard and mode == 'regular')
        run.result['sourceUnchangedDuringRun'] = CARDS.source_hashes() == run.result['sourceSha256']
        run.result['allAssertionsPass'] = (run.result['sourceUnchangedDuringRun'] and bool(run.result['cases'])
            and all(all(case['checks'].values()) for case in run.result['cases']))
        blocked = any(case.get('mouseAcceptance', {}).get('status') == 'BLOCKED' for case in run.result['cases'])
        run.result['nonMouseAssertionsPass'] = run.result['allAssertionsPass']
        if blocked:
            run.result['allAssertionsPass'] = False
        run.result['status'] = ('BLOCKED_REGULAR_MOUSE' if blocked and run.result['nonMouseAssertionsPass'] else
            'CAPTURED_REQUIRES_REVIEW' if run.result['allAssertionsPass'] else 'FAIL')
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
