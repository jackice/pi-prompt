#!/usr/bin/env python3
"""生产 index.ts 的真实 Ghostty 验收；只读观察夹具，不替换生产组件/准备器/图形协议。"""
import argparse
from datetime import datetime, timezone
import hashlib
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

if not __debug__:
    raise RuntimeError('禁止 -O 跳过验收')
HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.dont_write_bytecode = True
SPEC = importlib.util.spec_from_file_location('media_widget_evidence', HERE / 'media-widget.py')
WIDGET = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WIDGET)
COLORS = {'red': (240, 30, 20), 'blue': (20, 30, 240), 'green': (20, 240, 20)}


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def observer_source():
    # 临时扩展只提供本地模型、公开事件/命令与独立模型输入基准；生产入口单独 -e index.ts。
    imports = json.dumps(str(ROOT / 'node_modules/@earendil-works/pi-ai/dist/index.js'))
    prepare = json.dumps(str(ROOT / 'src/attachments/input.ts'))
    video = json.dumps(str(ROOT / 'src/attachments/video.ts'))
    return '''import { appendFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall } from AI_IMPORT;
import { prepareLocalAttachment } from PREPARE_IMPORT;
import { prepareVideoContactSheet } from VIDEO_IMPORT;
const log = (event, data={}) => appendFileSync(process.env.MEDIA_GRAPHICS_LOG, JSON.stringify({event,pid:process.pid,...data})+"\\n");
const files = JSON.parse(readFileSync(process.env.MEDIA_GRAPHICS_FILES,"utf8"));
const summarize = content => (Array.isArray(content)?content:[]).filter(b=>b.type==="image").map(b=>({mimeType:b.mimeType,sha256:createHash("sha256").update(Buffer.from(b.data,"base64")).digest("hex"),bytes:Buffer.from(b.data,"base64").length}));
export default function(pi) {
 let reading=false;
 pi.registerProvider("media-graphics", {api:"media-graphics",apiKey:"local-only",baseUrl:"http://127.0.0.1:1",models:[{id:"local",input:["text","image"],reasoning:false,cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:16384,maxTokens:64}],
 streamSimple(model,context) {
  const stream=createAssistantMessageEventStream();
  const user=context.messages.filter(m=>m.role==="user").at(-1);
  log("provider",{images:summarize(user?.content),text:typeof user?.content==="string"?user.content:(user?.content??[]).filter(b=>b.type==="text").map(b=>b.text).join("")});
  const message=reading?fauxAssistantMessage(fauxToolCall("read",{path:process.env.MEDIA_GRAPHICS_READ},{id:"graphics-read"}),{stopReason:"toolUse"}):fauxAssistantMessage("MEDIA_GRAPHICS_DONE");
  reading=false; Object.assign(message,{api:model.api,provider:model.provider,model:model.id});
  stream.push({type:"done",reason:message.stopReason,message});stream.end();return stream;
 }});
 pi.on("session_start",(event,ctx)=>log("ready",{reason:event.reason,session:ctx.sessionManager.getSessionId(),commands:pi.getCommands().map(c=>c.name)}));
 pi.on("session_shutdown",event=>log("shutdown",{reason:event.reason}));
 pi.on("agent_settled",()=>log("settled"));
 pi.on("message_end",({message})=>{if(message.role==="user")log("user",{images:summarize(message.content)});});
 pi.registerCommand("media-graphics-barrier",{handler:async(token,ctx)=>log("barrier",{token,editor:ctx.ui.getEditorText()})});
 pi.registerCommand("media-graphics-read",{handler:async()=>{reading=true;pi.sendUserMessage("MEDIA_GRAPHICS_REAL_READ");log("read-request");}});
 pi.registerCommand("media-graphics-quit",{handler:async(_args,ctx)=>{log("quit-request");ctx.shutdown();}});
 pi.registerCommand("media-graphics-theme",{handler:async(name,ctx)=>{const result=ctx.ui.setTheme(name);log("theme",{name,...result});}});
 pi.registerCommand("media-graphics-scroll",{handler:async()=>{pi.sendMessage({customType:"graphics-scroll",content:Array.from({length:90},(_,i)=>"SCROLL_FIXTURE_"+i).join("\\n"),display:true},{triggerTurn:false});log("scroll-fixture");}});
 pi.registerCommand("media-graphics-video-expected",{handler:async()=>{const options=JSON.parse(process.env.MEDIA_GRAPHICS_VIDEO_OPTIONS);const image=await prepareVideoContactSheet(process.env.MEDIA_GRAPHICS_VIDEO,new AbortController().signal,options);log("video-expected",{images:[{mimeType:image.mimeType,sha256:createHash("sha256").update(Buffer.from(image.imageData,"base64")).digest("hex"),bytes:Buffer.from(image.imageData,"base64").length}],width:image.width,height:image.height,frames:image.video.frameCount});}});
 pi.registerCommand("media-graphics-expected",{handler:async()=>{
  const expected=[];for(const path of files.slice(0,2)){const image=await prepareLocalAttachment(path,new AbortController().signal,20*1024*1024);expected.push({mimeType:image.mimeType,sha256:createHash("sha256").update(Buffer.from(image.imageData,"base64")).digest("hex"),bytes:Buffer.from(image.imageData,"base64").length});}
  log("expected",{images:expected});
 }});
}
'''.replace('AI_IMPORT', imports).replace('PREPARE_IMPORT', prepare).replace('VIDEO_IMPORT', video)


class Run:
    def __init__(self, pi, destination, entry):
        self.pi = pi
        self.entry = entry
        self.destination = destination
        self.work = Path(tempfile.mkdtemp(prefix='pi-media-graphics-'))
        self.socket = self.work / 'tmux.sock'
        self.title = 'MEDIA_GRAPHICS_' + self.work.name.rsplit('-', 1)[-1]
        self.env = {key: value for key, value in os.environ.items() if key not in ['TMUX', 'TMUX_PANE']}
        self.env.update(HOME=str(self.work), TERM_PROGRAM='ghostty', PI_TELEMETRY='0', PI_HYPERLINKS='0')
        self.fixture = self.work / 'observer.ts'
        self.fixture.write_text(observer_source())
        self.fixtures = []
        for index in range(8):
            path = self.work / f'fixture-{index + 1}.png'
            path.write_bytes(WIDGET.png(240, 20) if index % 2 == 0 else WIDGET.png(20, 240))
            self.fixtures.append(path)
        self.video = self.work / 'six-color-video.mp4'
        ffmpeg, ffprobe = shutil.which('ffmpeg'), shutil.which('ffprobe')
        if not ffmpeg or not ffprobe:
            raise RuntimeError('视频实机验收需要已安装ffmpeg和ffprobe')
        video_command = [ffmpeg, '-hide_banner', '-loglevel', 'error']
        for color in ['red', 'lime', 'blue', 'yellow', 'cyan', 'magenta']:
            video_command += ['-f', 'lavfi', '-i', 'color=c=' + color + ':s=160x90:r=12:d=1']
        video_command += ['-filter_complex', ''.join('[' + str(i) + ':v]' for i in range(6)) + 'concat=n=6:v=1:a=0[out]',
                          '-map', '[out]', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-y', str(self.video)]
        subprocess.run(video_command, check=True, capture_output=True, timeout=6)
        self.video_options = dict(enabled=True, ffmpegPath=ffmpeg, ffprobePath=ffprobe, frameCount=6, columns=3,
                                  cellWidth=320, cellHeight=180, maxDurationSeconds=1800, maxFileBytes=1073741824, timeoutMs=8000)
        self.read_image = self.work / 'read-green.png'
        self.read_image.write_bytes(WIDGET.png(20, 20, 240))
        self.result = dict(recordedAt=datetime.now(timezone.utc).isoformat(), scope='PRODUCTION_INDEX_REAL_GHOSTTY',
            productionEntry=str(entry), entrySha256=sha(entry), artifactDirectory=str(self.work), cases=[], screenshots=[],
            sourceSha256={str(path.relative_to(ROOT)): sha(path) for path in [ROOT / 'index.ts', HERE / 'media-graphics.py', *sorted((ROOT / 'src/attachments').glob('*.ts')), ROOT / 'src/integration/pi.ts', ROOT / 'src/config.ts']},
            versions={'pi': subprocess.check_output([pi, '--version'], text=True, timeout=5).strip(),
                      'tmux': subprocess.check_output(['tmux', '-V'], text=True, timeout=5).strip()},
            limits=['截图精确源色统计独立于组件日志，仍需人工打开截图复核；不自动签收',
                    '真实非嵌套独立tmux夹具；不覆盖非Ghostty、真实嵌套、强杀/信号、终端ACK及鼠标精确命中',
                    'fallback只要求生产扩展零图形；宿主裸全局delete单独记录，不删减源流'])
        self.tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'probe', '-x', '120', '-y', '42', '/bin/zsh')
        self.tmux('set-option', '-g', 'status', 'off')
        self.tmux('set-option', '-g', 'allow-passthrough', 'on')
        subprocess.run(['open', '-na', 'Ghostty.app', '--args', '--config-default-files=false', '--title=' + self.title,
                        '-e', shutil.which('tmux'), '-S', str(self.socket), 'attach-session', '-t', 'probe'], check=True, timeout=5)
        self.wait(lambda: bool(self.tmux('list-clients')), 'Ghostty client未附着')

    def tmux(self, *args, check=True):
        return subprocess.run(['tmux', '-S', str(self.socket), *args], env=self.env, cwd=self.work,
                              capture_output=True, text=True, timeout=4, check=check).stdout.strip()

    def wait(self, predicate, label, timeout=8):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(.04)
        raise AssertionError(label)

    def facts(self, target):
        panes = self.tmux('display-message', '-p', '-t', target, '#{window_active}\t#{pane_width}\t#{pane_height}').split('\t')
        clients = self.tmux('list-clients', '-F', '#{client_termname}\t#{client_cell_width}\t#{client_cell_height}').splitlines()
        return dict(windowActive=panes[0] == '1', width=int(panes[1]), height=int(panes[2]), clients=len(clients),
                    clientFacts=clients, passthrough=self.tmux('show-option', '-gv', 'allow-passthrough'),
                    passthroughPane=self.tmux('show-options', '-pAv', '-t', target, 'allow-passthrough', check=False),
                    attachmentIdentity=self.tmux('display-message', '-p', '-t', target, '#{socket_path}\t#{start_time}\t#{session_id}\t#{window_id}\t#{pane_id}'),
                    clientsIdentity=self.tmux('list-clients', '-F', '#{client_name}\t#{client_created}\t#{client_session}\t#{client_termname}'))

    def shot(self, label):
        swift = '''import CoreGraphics; import Foundation
let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String:Any]] ?? []
let matches = windows.filter { ($0[kCGWindowOwnerName as String] as? String) == "Ghostty" && ($0[kCGWindowName as String] as? String) == CommandLine.arguments.last! }
guard matches.count == 1, let bounds = matches[0][kCGWindowBounds as String] as? [String:Any] else { exit(2) }
print(["X","Y","Width","Height"].map { String(describing:bounds[$0]!) }.joined(separator:","))'''
        rectangle = subprocess.check_output(['swift', '-e', swift, self.title], text=True, timeout=8).strip()
        path = self.destination.parent / ('media-graphics-' + label + '.png')
        subprocess.run(['/usr/sbin/screencapture', '-x', '-R' + rectangle, str(path)], check=True, timeout=5)
        raw = subprocess.check_output([shutil.which('ffmpeg'), '-v', 'error', '-i', str(path), '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], timeout=5)
        counts = {}
        for offset in range(0, len(raw) - 2, 3):
            rgb = (raw[offset], raw[offset + 1], raw[offset + 2])
            counts[rgb] = counts.get(rgb, 0) + 1
        item = dict(path=str(path.relative_to(ROOT)), sha256=sha(path), pixels={color: counts.get(rgb, 0) for color, rgb in COLORS.items()})
        if label.endswith('-video-six-frame'):
            targets = [(255, 0, 0), (0, 255, 0), (0, 0, 255), (255, 255, 0), (0, 255, 255), (255, 0, 255)]
            item['videoSixColors'] = [sum(count for rgb, count in counts.items() if all(abs(a - b) <= 15 for a, b in zip(rgb, target))) for target in targets]
        self.result['screenshots'].append(item)
        return item['pixels']

    def host(self, label, mode, target='probe:0.0', terminal=None, preview=True):
        return Host(self, label, mode, target, terminal, preview)

    def close(self):
        self.tmux('kill-server', check=False)


class Host:
    def __init__(self, run, label, mode, target, terminal, preview):
        self.run, self.label, self.target = run, label, target
        self.work = run.work / label
        self.work.mkdir()
        self.trace = self.work / 'events.jsonl'
        self.raw = self.work / 'terminal.bin'
        self.agent = self.work / 'agent'
        self.agent.mkdir()
        settings = {'radiusIntroShown': True, 'terminal': terminal or {'images': 'auto', 'showImages': True},
                    'toolUi': {'enabled': True, 'images': {'enabled': True, 'maxWidthCells': 18, 'maxHeightCells': 4}, 'tools': {'read': {'enabled': True, 'layout': 'omp'}}}}
        (self.agent / 'settings.json').write_text(json.dumps(settings))
        (self.agent / 'pi-prompt.json').write_text(json.dumps({'attachments': {'enabled': True, 'preview': {'enabled': preview}, 'video': run.video_options},
            'sessionTitle': {'autoName': False}, 'composerPredictions': {'enabled': False}, 'git': {'enabled': False}}))
        filelist = self.work / 'files.json'
        filelist.write_text(json.dumps([str(path) for path in run.fixtures]))
        self.env = {'MEDIA_GRAPHICS_LOG': str(self.trace), 'MEDIA_GRAPHICS_FILES': str(filelist), 'MEDIA_GRAPHICS_READ': str(run.read_image),
                    'MEDIA_GRAPHICS_VIDEO': str(run.video), 'MEDIA_GRAPHICS_VIDEO_OPTIONS': json.dumps(run.video_options),
                    'PI_CODING_AGENT_DIR': str(self.agent)}
        command = ['env', *[key + '=' + value for key, value in self.env.items()], run.pi, '--agent-dir', str(self.agent),
                   '--offline', '-ne', '-nc', '-na', '--no-mcp', '-ns', '-np', '--tools', 'read',
                   '--model', 'media-graphics/local', '--tui-mode', mode, '-e', str(run.entry),
                   '-e', str(run.fixture), '-e', str(ROOT.parent / 'pi-tool-ui/dist/index.js')]
        launch = self.work / 'launch.sh'
        launch.write_text('#!/bin/sh\nexec ' + shlex.join(command) + '\n')
        run.tmux('pipe-pane', '-t', target, 'cat > ' + shlex.quote(str(self.raw)))
        # 环境/视频参数增加后长命令超过新shell的canonical行预算；只输入短脚本路径。
        run.tmux('send-keys', '-t', target, '-l', '/bin/sh ' + shlex.quote(str(launch)))
        run.tmux('send-keys', '-t', target, 'Enter')
        self.wait_event('ready')
        self.barrier()
        self.terminal_facts = run.facts(target)

    def rows(self):
        return [json.loads(line) for line in self.trace.read_text().splitlines()] if self.trace.exists() else []

    def wait_event(self, event, offset=0, predicate=lambda row: True):
        self.run.wait(lambda: any(row['event'] == event and predicate(row) for row in self.rows()[offset:]), event + '未到达:' + self.label)
        return next(row for row in self.rows()[offset:] if row['event'] == event and predicate(row))

    def send(self, text):
        self.run.tmux('send-keys', '-t', self.target, 'C-e', 'C-u')
        self.run.tmux('send-keys', '-t', self.target, '-l', text)
        self.run.tmux('send-keys', '-t', self.target, 'Enter')

    def barrier(self):
        token = str(time.monotonic_ns())
        offset = len(self.rows())
        self.send('/media-graphics-barrier ' + token)
        self.wait_event('barrier', offset, lambda row: row['token'] == token)
        time.sleep(.12)

    def command(self, args):
        self.send('/prompt-attach ' + args)
        self.barrier()

    def screen(self):
        return self.run.tmux('capture-pane', '-p', '-t', self.target)

    def current_attachment_ordinals(self):
        lines = self.screen().splitlines()
        prompt = max((index for index, line in enumerate(lines) if line.startswith('φ >')), default=None)
        if prompt is None:
            return []
        block = []
        for line in reversed(lines[:prompt]):
            if not line.strip() and not block:
                continue
            if re.search(r'[╭╰│]|[▧▷] #\d+|准备中|准备失败|等待提交确认', line):
                block.append(line)
            else:
                break
        if any(state in '\n'.join(block) for state in ('准备中', '准备失败', '等待提交确认')):
            return []
        return sorted({int(value) for line in block for value in re.findall(r'[▧▷] #(\d+)', line)})

    def ready_items(self):
        return len(self.current_attachment_ordinals())

    def add(self, count, blue=False):
        for index in range(count):
            path = self.run.fixtures[1 if blue and count == 1 else index]
            self.command('add ' + json.dumps(str(path)))
        self.run.wait(lambda: self.ready_items() >= count, '附件未ready:' + self.label)
        # 生产异步缩略图与模型准备是独立工作；等待当前卡片/列表状态而非固定长睡眠。

    def output(self, start=0):
        return WIDGET.capture(self.raw.read_bytes()[start:])

    def offset(self):
        return self.raw.stat().st_size

    def wait_images(self, count, start=0):
        self.run.wait(lambda: len(upload_ids(self.output(start))) >= count, '生产缩略图未上传:' + self.label)
        self.barrier()

    def quit(self, keyboard=False, kitty=False, modify=False):
        offset, event = self.offset(), len(self.rows())
        if modify:
            self.run.tmux('send-keys', '-t', self.target, '-l', '\x1b[27;5;100~')
        elif kitty:
            self.run.tmux('send-keys', '-t', self.target, '-l', '\x1b[100;5u')
        elif keyboard:
            self.run.tmux('send-keys', '-t', self.target, 'C-d')
        else:
            self.send('/media-graphics-quit')
        self.wait_event('shutdown', event, lambda row: row['reason'] == 'quit')
        time.sleep(.25)
        return self.output(offset)

    def snapshot(self):
        return dict(label=self.label, terminalFacts=self.terminal_facts, events=self.rows(), output=self.output())


def upload_ids(output):
    return {int(row['i']) for row in output['commands'] if row.get('a') == 't' and 'i' in row}


def no_colors(colors):
    return all(value == 0 for value in colors.values())


def exercise_main(run, mode, passthrough):
    label = mode + '-' + passthrough
    run.tmux('set-option', '-g', 'allow-passthrough', passthrough)
    host = run.host(label, mode)
    case = {'name': label, 'checks': {}, 'phases': {}}
    run.result['cases'].append(case)
    checks = case['checks']
    for count in [1, 2, 8]:
        host.command('clear')
        start = host.offset()
        host.add(count)
        run.wait(lambda: len(upload_ids(host.output(start))) >= count, f'{count}张生产缩略图未上传')
        host.barrier()
        colors = run.shot(label + '-' + str(count))
        output = host.output(start)
        case['phases'][str(count)] = output
        checks[f'uploads{count}'] = len(upload_ids(output)) == count
        checks[f'pixels{count}'] = colors['red'] > 100 and (count == 1 or colors['blue'] > 100)
        checks[f'noLargePreview{count}'] = all(int(row.get('c', 0)) <= 24 and int(row.get('r', 0)) <= 8 for row in output['commands'] if row.get('a') == 'p')
        cell = host.terminal_facts['clientFacts'][0].split('\t')
        cell_width, cell_height = int(cell[1]), int(cell[2])
        placements = [row for row in output['commands'] if row.get('a') == 'p']
        # 网格ceil会引入至多一个cell的letterbox；不是仅检查最大列数。
        checks[f'aspectPreserved{count}'] = bool(placements) and all(
            abs(int(row['c']) * cell_width - int(row['r']) * cell_height * (192 / 72))
            <= cell_width + cell_height * (192 / 72) for row in placements)
        if count == 2:
            ids = upload_ids(output)
            start = host.offset()
            run.tmux('send-keys', '-t', host.target, '-l', 'VISIBLE_DRAFT_REPAINT')
            time.sleep(.2)
            colors = run.shot(label + '-ordinary-input')
            checks['ordinaryInputKeepsBoth'] = colors['red'] > 100 and colors['blue'] > 100
            run.tmux('send-keys', '-t', host.target, 'C-e', 'C-u')
            run.tmux('send-keys', '-t', host.target, 'C-o')
            time.sleep(.2)
            colors = run.shot(label + '-ordinary-ctrl-o')
            checks['ordinaryCtrlOKeepsBoth'] = colors['red'] > 100 and colors['blue'] > 100
            run.tmux('send-keys', '-t', host.target, 'C-o')
            width = int(run.tmux('display-message', '-p', '-t', host.target, '#{window_width}'))
            height = int(run.tmux('display-message', '-p', '-t', host.target, '#{window_height}'))
            run.tmux('resize-window', '-t', 'probe:0', '-x', str(max(60, width - 8)), '-y', str(height))
            time.sleep(.3)
            colors = run.shot(label + '-ordinary-resize')
            checks['ordinaryResizeKeepsBoth'] = colors['red'] > 100 and colors['blue'] > 100
            run.tmux('resize-window', '-t', 'probe:0', '-x', str(width), '-y', str(height))
            offset = len(host.rows())
            host.send('/media-graphics-scroll')
            host.wait_event('scroll-fixture', offset)
            host.barrier()
            run.tmux('send-keys', '-t', host.target, 'PPage')
            time.sleep(.2)
            colors = run.shot(label + '-ordinary-scroll-up')
            checks['scrollKeepsBoth'] = colors['red'] > 100 and colors['blue'] > 100
            run.tmux('send-keys', '-t', host.target, 'NPage')
            for theme in ['light', 'dark']:
                offset = len(host.rows())
                host.send('/media-graphics-theme ' + theme)
                themed = host.wait_event('theme', offset, lambda row: row['name'] == theme)
                host.barrier()
                colors = run.shot(label + '-theme-' + theme)
                checks['theme-' + theme] = themed.get('success') is True and colors['red'] > 100 and colors['blue'] > 100
            for _ in range(3):
                host.barrier()
            checks['redrawNoUpload'] = host.output(start)['uploads'] == 0
            ordinals = host.current_attachment_ordinals()
            if len(ordinals) < 2:
                raise AssertionError('找不到生产列表中两张附件的真实编号')
            # 当前控件在底部且只统计当前块，取第一项移除红色附件。
            host.command('remove #' + str(ordinals[0]))
            colors = run.shot(label + '-remove')
            checks['removeKeepsBlue'] = colors['red'] == 0 and colors['blue'] > 100
            checks['removeTargetsOwned'] = set(host.output(start)['deletes']) <= ids and len(set(host.output(start)['deletes'])) == 1
    host.command('clear')
    checks['clearNoColors'] = no_colors(run.shot(label + '-clear'))
    for action in ['reload', 'new']:
        start = host.offset()
        host.add(2)
        run.wait(lambda: len(upload_ids(host.output(start))) == 2, action + '前图片未上传')
        offset = len(host.rows())
        host.send('/' + action)
        host.wait_event('ready', offset)
        host.barrier()
        checks[action + 'NoColors'] = no_colors(run.shot(label + '-' + action))
    # 离线provider驱动真实内置read；先无附件请求read，避免该请求消费待发附件。
    offset, read_start = len(host.rows()), host.offset()
    host.send('/media-graphics-read')
    host.wait_event('settled', offset)
    start = host.offset()
    host.add(1)
    host.wait_images(1, start)
    widget_ids = upload_ids(host.output(start))
    expand_start = host.offset()
    run.tmux('send-keys', '-t', host.target, 'C-o')
    time.sleep(.2)
    colors = run.shot(label + '-read-expanded')
    checks['readWidgetCoexist'] = colors['green'] > 100 and colors['red'] > 100
    # read图片直到真实展开才上传；不能把它误归入此前Widget准备区间。
    read_ids = upload_ids(host.output(expand_start)) - widget_ids
    checks['readAndWidgetIdsDisjoint'] = bool(read_ids) and widget_ids.isdisjoint(read_ids)
    case['coexistOwnership'] = {'readIds': sorted(read_ids), 'widgetIds': sorted(widget_ids)}
    start = host.offset()
    host.command('clear')
    colors = run.shot(label + '-widget-clear-read-kept')
    checks['widgetClearKeepsRead'] = colors['red'] == 0 and colors['green'] > 100
    checks['clearNotGlobal'] = bool(host.output(start)['deletes']) and set(host.output(start)['deletes']) == widget_ids
    checks['widgetDeleteExcludesRead'] = set(host.output(start)['deletes']).isdisjoint(read_ids)
    start = host.offset()
    host.add(1)
    host.wait_images(1, start)
    run.tmux('send-keys', '-t', host.target, 'C-o')
    time.sleep(.2)
    colors = run.shot(label + '-read-collapsed')
    checks['collapseKeepsWidget'] = colors['green'] == 0 and colors['red'] > 100
    run.tmux('send-keys', '-t', host.target, 'C-o')
    time.sleep(.2)
    colors = run.shot(label + '-read-reopened')
    checks['reopenReadKeepsWidget'] = colors['green'] > 100 and colors['red'] > 100
    run.tmux('send-keys', '-t', host.target, 'C-o')
    time.sleep(.2)
    # 默认随机ID双pane：没有MEDIA_WIDGET_START_ID，也没有预算参数注入。
    run.tmux('split-window', '-h', '-t', 'probe:0.0', '/bin/zsh')
    right = run.host(label + '-right', mode, 'probe:0.1')
    right.add(1, blue=True)
    right.wait_images(1)
    left_ids, right_ids = upload_ids(host.output()), upload_ids(right.output())
    checks['randomIdsDisjoint'] = bool(right_ids) and left_ids.isdisjoint(right_ids)
    colors = run.shot(label + '-dual')
    checks['dualRedBlue'] = colors['red'] > 100 and colors['blue'] > 100
    start = host.offset()
    host.command('clear')
    colors = run.shot(label + '-dual-left-clear')
    checks['leftClearKeepsRight'] = colors['red'] == 0 and colors['blue'] > 100
    checks['leftDeleteDoesNotTargetRight'] = bool(host.output(start)['deletes']) and set(host.output(start)['deletes']).isdisjoint(right_ids)
    start = host.offset()
    host.add(1)
    host.wait_images(1, start)
    right_quit = right.quit()
    colors = run.shot(label + '-dual-right-quit')
    checks['rightQuitKeepsLeft'] = colors['red'] > 100 and colors['blue'] == 0
    checks['rightQuitOwnedOnly'] = set(right_quit['deletes']) == right_ids and WIDGET.cleanup_only(right_quit)
    case['right'] = right.snapshot()
    run.tmux('pipe-pane', '-t', right.target)
    run.tmux('kill-pane', '-t', right.target)
    # 直接观测模型调用输入等于独立生产准备基准；不是缩略图上传payload。
    host.command('clear')
    offset = len(host.rows())
    host.send('/media-graphics-expected')
    expected = host.wait_event('expected', offset)['images']
    submit_start = host.offset()
    host.add(2)
    host.wait_images(2, submit_start)
    model_widget_ids = upload_ids(host.output(submit_start))
    offset, submit_start = len(host.rows()), host.offset()
    host.send('MEDIA_GRAPHICS_SUBMIT_UNCHANGED')
    provider = host.wait_event('provider', offset, lambda row: row['text'] == 'MEDIA_GRAPHICS_SUBMIT_UNCHANGED')
    host.wait_event('settled', offset)
    host.command('status')
    checks['modelImagesUnchanged'] = provider['images'] == expected
    case['modelComparison'] = {'expected': expected, 'actual': provider['images']}
    run.shot(label + '-sent')
    checks['sentWidgetIdsDeleted'] = bool(model_widget_ids) and model_widget_ids <= set(host.output(submit_start)['deletes'])
    checks['sentDraftRowsCleared'] = re.search(r'#\d+\s+fixture-\d+\.png', host.screen()) is None
    # 提交后的宿主用户消息可能合法显示模型图片；不把整窗源色误算作草稿残影。
    offset = len(host.rows())
    host.send('/new')
    host.wait_event('ready', offset)
    host.barrier()
    checks['postSubmitNewNoColors'] = no_colors(run.shot(label + '-submitted-new'))
    offset = len(host.rows())
    host.send('/media-graphics-video-expected')
    expected_video = host.wait_event('video-expected', offset)
    start = host.offset()
    host.command('add ' + json.dumps(str(run.video)))
    run.wait(lambda: '▷ #1' in host.screen() and host.ready_items() >= 1, '视频拼图未ready')
    host.wait_images(1, start)
    video_output = host.output(start)
    video_ids = upload_ids(video_output)
    run.shot(label + '-video-six-frame')
    checks['videoSixColorsVisible'] = all(count > 100 for count in run.result['screenshots'][-1]['videoSixColors'])
    video_placements = [row for row in video_output['commands'] if row.get('a') == 'p']
    checks['videoAspectPreserved'] = bool(video_placements) and all(
        abs(int(row['c']) * cell_width - int(row['r']) * cell_height * (960 / 360))
        <= cell_width + cell_height * (960 / 360) for row in video_placements)
    checks['videoOnePreview'] = len(video_ids) == 1
    checks['videoDefaultSheetGeometry'] = expected_video['width'] == 960 and expected_video['height'] == 360 and expected_video['frames'] == 6
    case['video'] = {'expected': expected_video, 'preview': video_output, 'sourceSha256': sha(run.video)}
    offset = len(host.rows())
    host.send('MEDIA_GRAPHICS_VIDEO_UNCHANGED')
    video_provider = host.wait_event('provider', offset, lambda row: row['text'] == 'MEDIA_GRAPHICS_VIDEO_UNCHANGED')
    host.wait_event('settled', offset)
    host.command('status')
    checks['videoModelOneImageUnchanged'] = len(video_provider['images']) == 1 and video_provider['images'] == expected_video['images']
    case['video']['provider'] = video_provider
    offset = len(host.rows())
    host.send('/new')
    host.wait_event('ready', offset)
    host.barrier()
    start = host.offset()
    host.add(2)
    host.wait_images(2, start)
    owned = upload_ids(host.output(start))
    quit_output = host.quit()
    checks['quitOwnedExactlyOnce'] = set(quit_output['deletes']) == owned and len(quit_output['deletes']) == len(owned)
    checks['quitCleanupDeleteOnly'] = WIDGET.cleanup_only(quit_output)
    checks['quitNoColors'] = no_colors(run.shot(label + '-quit'))
    case['quit'] = quit_output
    case['host'] = host.snapshot()
    run.tmux('pipe-pane', '-t', host.target)


def exercise_keyboard(run, mode, passthrough, kitty=False, modify=False):
    label = ('modify-keyboard-' if modify else 'kitty-keyboard-' if kitty else 'keyboard-') + mode + '-' + passthrough
    run.tmux('set-option', '-g', 'allow-passthrough', passthrough)
    host = run.host(label, mode)
    host.add(2)
    host.wait_images(2)
    ids = upload_ids(host.output())
    before = run.shot(label + '-before')
    output = host.quit(keyboard=True, kitty=kitty, modify=modify)
    colors = run.shot(label + '-ctrl-d')
    run.result['cases'].append({'name': label, 'checks': {'beforeBoth': before['red'] > 100 and before['blue'] > 100,
        'ctrlDNoColors': no_colors(colors), 'ctrlDOwnedExactlyOnce': set(output['deletes']) == ids and len(output['deletes']) == len(ids),
        'cleanupDeleteOnly': WIDGET.cleanup_only(output)}, 'quit': output, 'host': host.snapshot()})
    run.tmux('pipe-pane', '-t', host.target)


def exercise_fallback(run, mode, kind):
    label = 'fallback-' + kind + '-' + mode
    run.tmux('set-option', '-g', 'allow-passthrough', 'off' if kind == 'passthrough-off' else 'on')
    target, extra, extra_file = 'probe:0.0', None, None
    try:
        if kind == 'hidden':
            run.tmux('new-window', '-d', '-t', 'probe:1', '/bin/zsh')
            target = 'probe:1.0'
        if kind == 'multiclient':
            extra_file = (run.work / (label + '-client.txt')).open('w')
            extra = subprocess.Popen(['tmux', '-S', str(run.socket), '-C', 'attach-session', '-t', 'probe'], env=run.env,
                                     stdin=subprocess.PIPE, stdout=extra_file, stderr=extra_file)
            run.wait(lambda: len(run.tmux('list-clients').splitlines()) == 2, '第二client未附着', 4)
        terminal = {'images': 'off' if kind == 'images-off' else 'auto', 'showImages': kind != 'showImages-false'}
        host = run.host(label, mode, target, terminal, preview=kind != 'preview-off')
        host.add(2)
        host.barrier()
        colors = run.shot(label)
        output = host.output()
        checks = {'zeroProductionDcs': output['commands'] == [], 'zeroPlaceholders': output['placeholders'] == 0, 'zeroVisibleSourceColors': no_colors(colors)}
        if kind == 'hidden':
            checks['reallyHidden'] = host.terminal_facts['windowActive'] is False
        if kind == 'multiclient':
            checks['reallyTwoClients'] = host.terminal_facts['clients'] == 2
        if kind == 'passthrough-off':
            checks['reallyOff'] = host.terminal_facts['passthrough'] == 'off'
        quit_output = host.quit()
        checks['quitZeroProductionDcs'] = quit_output['commands'] == []
        run.result['cases'].append({'name': label, 'checks': checks, 'host': host.snapshot(), 'quit': quit_output})
        run.tmux('pipe-pane', '-t', target)
    finally:
        if extra is not None:
            extra.terminate()
            try:
                extra.wait(timeout=2)
            except subprocess.TimeoutExpired:
                extra.kill()
                extra.wait(timeout=2)
            extra.stdin.close()
        if extra_file is not None:
            extra_file.close()
        if kind == 'hidden':
            run.tmux('kill-window', '-t', 'probe:1', check=False)


def exercise_dynamic(run, mode, kind, direct_quit=False):
    label = ('dynamic-direct-quit-' if direct_quit else 'dynamic-') + kind + '-' + mode
    run.tmux('set-option', '-g', 'allow-passthrough', 'on')
    host = run.host(label, mode)
    host.add(2)
    host.wait_images(2)
    before = run.shot(label + '-before')
    owned = upload_ids(host.output())
    extra, extra_file = None, None
    try:
        if kind == 'passthrough-off':
            run.tmux('set-option', '-g', 'allow-passthrough', 'off')
        elif kind == 'multiclient':
            extra_file = (run.work / (label + '-client.txt')).open('w')
            extra = subprocess.Popen(['tmux', '-S', str(run.socket), '-C', 'attach-session', '-t', 'probe'], env=run.env,
                                     stdin=subprocess.PIPE, stdout=extra_file, stderr=extra_file)
            run.wait(lambda: len(run.tmux('list-clients').splitlines()) == 2, '动态第二client未附着', 4)
        else:
            # 同一server真实切走可见window；原生产pane保持存活但不可见。
            run.tmux('new-window', '-t', 'probe:1', '/bin/zsh')
        changed = run.facts(host.target)
        if direct_quit:
            # 不先运行生产command刷新facts；直接真实Ctrl+D，观察旧facts退出路径。
            quit_output = host.quit(keyboard=True)
            colors = run.shot(label + '-quit')
            run.result['cases'].append(dict(name=label, checks=dict(beforeBoth=before['red'] > 100 and before['blue'] > 100,
                quitZeroProductionGraphics=quit_output['commands'] == [] and quit_output['placeholders'] == 0,
                noUnownedDelete=all(image_id in owned for image_id in quit_output['deletes'])),
                factsAfterTransition=changed, unsafePixels=colors, phases={'quit': quit_output}, host=host.snapshot()))
            run.tmux('pipe-pane', '-t', host.target)
            return
        offset = host.offset()
        run.tmux('send-keys', '-t', host.target, '-l', 'DYNAMIC_SAME_WIDTH_DRAFT')
        time.sleep(.2)
        input_output = host.output(offset)
        offset = host.offset()
        host.command('status')
        command_output = host.output(offset)
        colors = run.shot(label + '-unsafe')
        quit_output = host.quit()
        checks = dict(beforeBoth=before['red'] > 100 and before['blue'] > 100,
                      inputZeroProductionGraphics=input_output['commands'] == [] and input_output['placeholders'] == 0,
                      commandZeroProductionGraphics=command_output['commands'] == [] and command_output['placeholders'] == 0,
                      quitZeroProductionGraphics=quit_output['commands'] == [] and quit_output['placeholders'] == 0,
                      noUnownedDelete=all(image_id in owned for image_id in [*input_output['deletes'], *command_output['deletes'], *quit_output['deletes']]))
        run.result['cases'].append(dict(name=label, checks=checks, factsAfterTransition=changed, unsafePixels=colors,
                                       phases={'input': input_output, 'command': command_output, 'quit': quit_output}, host=host.snapshot()))
        run.tmux('pipe-pane', '-t', host.target)
    finally:
        if extra is not None:
            extra.terminate()
            try:
                extra.wait(timeout=2)
            except subprocess.TimeoutExpired:
                extra.kill()
                extra.wait(timeout=2)
            extra.stdin.close()
        if extra_file is not None:
            extra_file.close()
        if kind == 'hidden':
            run.tmux('kill-window', '-t', 'probe:1', check=False)
            run.tmux('select-window', '-t', 'probe:0')
        run.tmux('set-option', '-g', 'allow-passthrough', 'on')


def exercise_video(run, mode, passthrough):
    label = 'video-' + mode + '-' + passthrough
    run.tmux('set-option', '-g', 'allow-passthrough', passthrough)
    host = run.host(label, mode)
    case = {'name': label, 'checks': {}, 'phases': {}}
    run.result['cases'].append(case)
    checks = case['checks']
    offset = len(host.rows())
    host.send('/media-graphics-video-expected')
    expected_video = host.wait_event('video-expected', offset)
    start = host.offset()
    host.run.tmux('send-keys', '-t', host.target, '-l', '\x1b[200~' + json.dumps(str(run.video)) + '\x1b[201~')
    run.wait(lambda: '▷ #1' in host.screen() and host.ready_items() >= 1, '视频拼图未ready')
    run.wait(lambda: len(upload_ids(host.output(start))) >= 1, '视频预览未上传')
    time.sleep(.2)
    video_output = host.output(start)
    video_ids = upload_ids(video_output)
    run.shot(label + '-video-six-frame')
    checks['videoSixColorsVisible'] = all(count > 100 for count in run.result['screenshots'][-1]['videoSixColors'])
    cell = host.terminal_facts['clientFacts'][0].split('\t')
    cell_width, cell_height = int(cell[1]), int(cell[2])
    video_placements = [row for row in video_output['commands'] if row.get('a') == 'p']
    checks['videoAspectPreserved'] = bool(video_placements) and all(
        abs(int(row['c']) * cell_width - int(row['r']) * cell_height * (960 / 360))
        <= cell_width + cell_height * (960 / 360) for row in video_placements)
    checks['videoOnePreview'] = len(video_ids) == 1
    checks['videoDefaultSheetGeometry'] = expected_video['width'] == 960 and expected_video['height'] == 360 and expected_video['frames'] == 6
    offset = len(host.rows())
    host.run.tmux('send-keys', '-t', host.target, 'Enter')
    video_provider = host.wait_event('provider', offset, lambda row: row['text'] == '')
    host.wait_event('settled', offset)
    checks['videoModelOneImageUnchanged'] = len(video_provider['images']) == 1 and video_provider['images'] == expected_video['images']
    case['video'] = {'expected': expected_video, 'preview': video_output, 'provider': video_provider, 'sourceSha256': sha(run.video)}
    case['host'] = host.snapshot()
    run.tmux('pipe-pane', '-t', host.target)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pi-bin', default='/Users/jackice/.bun/bin/pi')
    parser.add_argument('--entry', type=Path, default=ROOT / 'index.ts', help='真实生产入口；可指定隔离npm安装的候选index.ts/dist入口')
    parser.add_argument('--out', type=Path, default=ROOT / 'docs/evidence/media-graphics.json')
    parser.add_argument('--cases', choices=['all', 'main', 'video', 'keyboard', 'kitty-keyboard', 'modify-keyboard', 'fallback', 'dynamic', 'dynamic-quit'], default='all')
    parser.add_argument('--mode', choices=['all', 'regular', 'fullscreen'], default='all')
    parser.add_argument('--passthrough', choices=['both', 'on', 'all'], default='both')
    args = parser.parse_args()
    args.out = args.out.resolve()
    args.entry = args.entry.resolve(strict=True)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    run = None
    try:
        run = Run(args.pi_bin, args.out, args.entry)
        modes = ['regular', 'fullscreen'] if args.mode == 'all' else [args.mode]
        passthroughs = ['on', 'all'] if args.passthrough == 'both' else [args.passthrough]
        for mode in modes:
            for passthrough in passthroughs:
                if args.cases in ['all', 'main']:
                    exercise_main(run, mode, passthrough)
                if args.cases in ['all', 'video']:
                    exercise_video(run, mode, passthrough)
                if args.cases in ['all', 'keyboard']:
                    exercise_keyboard(run, mode, passthrough)
                if args.cases in ['all', 'kitty-keyboard']:
                    exercise_keyboard(run, mode, passthrough, kitty=True)
                if args.cases in ['all', 'modify-keyboard']:
                    exercise_keyboard(run, mode, passthrough, modify=True)
            if args.cases in ['all', 'fallback']:
                for kind in ['showImages-false', 'images-off', 'preview-off', 'passthrough-off', 'multiclient', 'hidden']:
                    exercise_fallback(run, mode, kind)
            if args.cases in ['dynamic', 'dynamic-quit']:
                for kind in ['passthrough-off', 'multiclient', 'hidden']:
                    exercise_dynamic(run, mode, kind, direct_quit=args.cases == 'dynamic-quit')
        run.result['status'] = 'CAPTURED_REQUIRES_REVIEW' if all(all(case['checks'].values()) for case in run.result['cases']) else 'FAIL'
        run.result['allAssertionsPass'] = run.result['status'] != 'FAIL'
    except Exception as error:
        if run is None:
            result = {'status': 'BLOCKED', 'error': repr(error)}
        else:
            run.result.update(status='FAIL', error=repr(error))
    finally:
        if run is not None:
            run.close()
            result = run.result
            archive = args.out.with_suffix('.raw.tar.gz')
            with tarfile.open(archive, 'w:gz') as handle:
                handle.add(run.work, arcname='raw')
            result['rawArchive'] = {'path': str(archive.relative_to(ROOT)), 'sha256': sha(archive)}
        args.out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({key: result.get(key) for key in ['status', 'allAssertionsPass', 'error', 'artifactDirectory', 'rawArchive']}, ensure_ascii=False, indent=2))
    return 0 if result.get('allAssertionsPass') else 1


if __name__ == '__main__':
    raise SystemExit(main())
