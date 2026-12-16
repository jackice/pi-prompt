#!/usr/bin/env python3
"""有界自然 bracketed paste：官方 Pi + 独立真实 Ghostty/tmux，不更改用户 pane/剪贴板。"""
import argparse
from datetime import datetime, timezone
import importlib.util
import json
import os
from pathlib import Path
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
SPEC = importlib.util.spec_from_file_location('natural_graphics', HERE / 'media-graphics.py')
GRAPHICS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GRAPHICS)


def source_hashes():
    return {str(path.relative_to(ROOT)): GRAPHICS.sha(path) for path in [ROOT / 'index.ts', *sorted((ROOT / 'src').rglob('*.ts'))]}


class Run(GRAPHICS.Run):
    def __init__(self, cli, destination, entry, reload_baseline=False):
        self.cli, self.entry, self.destination = cli, entry, destination
        self.reload_baseline = reload_baseline
        self.work = Path(tempfile.mkdtemp(prefix='pi-natural-paste-')).resolve()
        self.socket = self.work / 'tmux.sock'
        self.title = 'NATURAL_PASTE_' + self.work.name.rsplit('-', 1)[-1]
        # Do not invent TERM_PROGRAM. The real Ghostty supplies its own terminal environment.
        self.env = {key: value for key, value in os.environ.items() if key not in ['TMUX', 'TMUX_PANE', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION']}
        self.env.update(HOME=str(self.work), PI_TELEMETRY='0', PI_OFFLINE='1', PI_HYPERLINKS='0')
        self.fixture = self.work / 'observer.ts'
        observer = GRAPHICS.observer_source()
        observer = observer.replace('pi.on("session_start",(event,ctx)=>log("ready",{reason:event.reason,session:ctx.sessionManager.getSessionId(),commands:pi.getCommands().map(c=>c.name)}));', '''pi.on("session_start",(event,ctx)=>log("ready",{reason:event.reason,session:ctx.sessionManager.getSessionId(),commands:pi.getCommands().map(c=>c.name),term:process.env.TERM,termProgram:process.env.TERM_PROGRAM}));
 pi.registerShortcut("f8",{description:"Read-only natural paste draft snapshot",handler:async ctx=>log("editor-observed",{text:ctx.ui.getEditorText()})});''')
        self.fixture.write_text(observer)
        self.fixtures = [self.work / '截图 中文 空格.png', self.work / '第二张 中文.png']
        for index, path in enumerate(self.fixtures):
            path.write_bytes(GRAPHICS.WIDGET.png(240, 20) if index == 0 else GRAPHICS.WIDGET.png(20, 240))
        self.read_image = self.fixtures[0]
        self.video = self.work / '短视频 中文 空格.mp4'
        ffmpeg, ffprobe = shutil.which('ffmpeg'), shutil.which('ffprobe')
        assert ffmpeg and ffprobe, '需要已安装ffmpeg/ffprobe'
        command = [ffmpeg, '-hide_banner', '-loglevel', 'error']
        for color in ['red', 'lime', 'blue', 'yellow', 'cyan', 'magenta']:
            command += ['-f', 'lavfi', '-i', 'color=c=' + color + ':s=160x90:r=12:d=1']
        command += ['-filter_complex', ''.join('[' + str(i) + ':v]' for i in range(6)) + 'concat=n=6:v=1:a=0[out]', '-map', '[out]', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-y', str(self.video)]
        subprocess.run(command, check=True, capture_output=True, timeout=6)
        self.video_options = dict(enabled=True, ffmpegPath=ffmpeg, ffprobePath=ffprobe, frameCount=6, columns=3, cellWidth=320, cellHeight=180, maxDurationSeconds=1800, maxFileBytes=1073741824, timeoutMs=6000)
        manifest = json.loads((cli.parents[2] / 'package.json').read_text())
        assert manifest['name'] == '@earendil-works/pi-coding-agent', '只允许官方Pi入口'
        self.result = dict(recordedAt=datetime.now(timezone.utc).isoformat(), status='FAIL', scope='OFFICIAL_PI_REAL_GHOSTTY_NATURAL_BRACKETED_PASTE', command=sys.argv,
            artifactDirectory=str(self.work), productionEntry=str(entry), sourceSha256=source_hashes(), screenshots=[], cases=[],
            officialHost=dict(cli=str(cli), version=manifest['version'], cliSha256=GRAPHICS.sha(cli), runtimeSha256=GRAPHICS.sha(cli.parent / 'cli-runtime.js')),
            harnessSha256={str(path.relative_to(ROOT)): GRAPHICS.sha(path) for path in [Path(__file__), HERE / 'media-graphics.py', HERE / 'media-widget.py']},
            limits=['No publish/install/global configuration edits; isolated tmux socket and genuine Ghostty window only',
                    'Local provider observes actual latest user image hashes, not graphical thumbnail payloads',
                    'No prompt-attach add, no Store replacement, no clipboard mutation, no synthetic terminal-origin facts',
                    'Each subprocess/wait is bounded at 8 seconds; no old full matrix',
                    'Screenshots/pixel counts do not constitute terminal ACK; manual screenshot review required'])
        # Start the server inside Ghostty, so its TERM_PROGRAM is genuinely inherited,
        # rather than copied from the agent's unrelated terminal session.
        term = 'xterm-ghostty' if reload_baseline else 'xterm-256color'
        subprocess.run(['open', '-na', 'Ghostty.app', '--args', '--config-default-files=false', '--term=' + term, '--title=' + self.title,
                        '-e', shutil.which('tmux'), '-S', str(self.socket), '-f', '/dev/null', 'new-session', '-s', 'probe', '/bin/zsh', '-f'], check=True, timeout=5)
        self.wait(lambda: bool(self.tmux('list-clients', check=False)), '真实Ghostty client未附着')
        self.tmux('set-option', '-g', 'status', 'off')
        self.tmux('set-option', '-g', 'allow-passthrough', 'on')
        facts = self.tmux('list-clients', '-F', '#{client_pid}\t#{client_termname}\t#{client_tty}').splitlines()
        assert len(facts) == 1 and facts[0].split('\t')[1] == term, facts
        pid = int(facts[0].split('\t')[0])
        chain = []
        for _ in range(16):
            row = subprocess.check_output(['/bin/ps', '-p', str(pid), '-o', 'pid=,ppid=,tty=,ucomm=,comm='], text=True, timeout=2).strip()
            chain.append(row)
            if '/Ghostty.app/Contents/MacOS/ghostty' in row and 'ghostty' in row:
                break
            pid = int(row.split()[1])
        else:
            raise AssertionError(('真实Ghostty祖先未找到', chain))
        self.result['realTerminalOrigin'] = dict(clients=facts, processAncestors=chain, termProgramOverridden=False)
        if reload_baseline:
            self.result['scope'] = 'PUBLISHED_060_RELOAD_OWNED_DELETE_BASELINE_ONLY'
            self.result['limits'] = ['Baseline only: old published package lacks natural paste, so this isolated control uses its public add command',
                                     'Real Ghostty default xterm-ghostty is required because the old package rejects xterm-256color',
                                     'No main natural-paste assertions can be inferred from this comparison']
            self.result['baselineSourceSha256'] = {str(path.relative_to(entry.parent)): GRAPHICS.sha(path) for path in [entry, *sorted((entry.parent / 'src').rglob('*.ts'))]}
            if entry.parent.name == 'pi-prompt' and entry.parent.parent.name == '@jackice':
                archive = entry.parents[4] / 'archives/jackice-pi-prompt-0.6.0.tgz'
                if archive.is_file():
                    members = 0
                    with tarfile.open(archive) as packed:
                        for member in packed.getmembers():
                            if member.isfile():
                                installed = entry.parent / Path(member.name).relative_to('package')
                                assert installed.read_bytes() == packed.extractfile(member).read(), str(installed)
                                members += 1
                    self.result['baselinePackageProvenance'] = dict(archive=str(archive), sha256=GRAPHICS.sha(archive), installedRoot=str(entry.parent), archiveMembersByteIdentical=members)


class Host(GRAPHICS.Host):
    def __init__(self, run, label, video_enabled):
        self.run, self.label, self.target = run, label, 'probe:0.0'
        self.work = run.work / label
        self.work.mkdir()
        self.trace, self.raw = self.work / 'events.jsonl', self.work / 'terminal.bin'
        self.agent = self.work / 'agent'
        self.agent.mkdir()
        (self.agent / 'settings.json').write_text(json.dumps({'radiusIntroShown': True, 'quietStartup': True, 'theme': 'dark', 'terminal': {'images': 'auto', 'showImages': True}}))
        attachments = {'enabled': True, 'preview': {'enabled': True}}
        if video_enabled:
            attachments['video'] = run.video_options
        (self.agent / 'pi-prompt.json').write_text(json.dumps({'attachments': attachments, 'sessionTitle': {'autoName': False}, 'composerPredictions': {'enabled': False}, 'git': {'enabled': False}}))
        files = self.work / 'files.json'
        files.write_text(json.dumps([str(path) for path in run.fixtures]))
        env = dict(HOME=str(run.work), PI_TELEMETRY='0', PI_HYPERLINKS='0', PI_CODING_AGENT_DIR=str(self.agent), MEDIA_GRAPHICS_LOG=str(self.trace), MEDIA_GRAPHICS_FILES=str(files), MEDIA_GRAPHICS_READ=str(run.read_image), MEDIA_GRAPHICS_VIDEO=str(run.video), MEDIA_GRAPHICS_VIDEO_OPTIONS=json.dumps(run.video_options))
        command = ['env', *[key + '=' + value for key, value in env.items()], shutil.which('node'), str(run.cli), '--offline', '--no-approve', '--no-mcp', '-nc', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-tools', '--provider', 'media-graphics', '--model', 'local', '-e', str(run.entry), '-e', str(run.fixture)]
        run.result.setdefault('launchCommands', []).append(command)
        launch = self.work / 'launch.sh'
        launch.write_text('#!/bin/sh\ncd ' + shlex.quote(str(run.work)) + '\nexec ' + shlex.join(command) + '\n')
        run.tmux('pipe-pane', '-t', self.target, 'cat > ' + shlex.quote(str(self.raw)))
        run.tmux('send-keys', '-t', self.target, '-l', '/bin/sh ' + shlex.quote(str(launch)))
        run.tmux('send-keys', '-t', self.target, 'Enter')
        self.wait_event('ready')
        self.barrier()
        self.terminal_facts = run.facts(self.target)

    def type(self, text):
        offset = len(self.rows())
        self.run.tmux('send-keys', '-t', self.target, '-l', text)
        self.run.tmux('send-keys', '-t', self.target, 'F8')
        return self.wait_event('editor-observed', offset)

    def paste(self, text):
        return self.type('\x1b[200~' + text + '\x1b[201~')

    def clear_editor(self):
        self.run.tmux('send-keys', '-t', self.target, 'C-e', 'C-u')

    def ready_paste(self, path):
        start = self.offset()
        # Shell-escaped spaces and unquoted Unicode match terminal file-drop payloads.
        payload = str(path).replace(' ', '\\ ')
        observed = self.paste(payload)
        self.run.wait(lambda: re_ready(self.screen(), path.name), '自然粘贴附件未ready:' + self.label)
        self.run.wait(lambda: bool(GRAPHICS.upload_ids(self.output(start))), '自然粘贴预览未上传:' + self.label)
        return observed, GRAPHICS.upload_ids(self.output(start)), payload


def re_ready(screen, name):
    return any(name in line and 'ready' in line for line in screen.splitlines())


def exercise(run, video_enabled):
    label = 'enabled' if video_enabled else 'default-video-disabled'
    host = Host(run, label, video_enabled)
    case = dict(name=label, checks={}, terminalFacts=host.terminal_facts, pastes=[], cleanup={})
    run.result['cases'].append(case)
    checks = case['checks']
    if video_enabled:
        offset = len(host.rows())
        host.send('/media-graphics-expected')
        expected = host.wait_event('expected', offset)['images'][0]
        offset = len(host.rows())
        host.send('/media-graphics-video-expected')
        expected_video = host.wait_event('video-expected', offset)['images']
        for kind, path, images in [('png', run.fixtures[0], [expected]), ('video', run.video, expected_video)]:
            draft = '保留原草稿_' + kind
            host.type(draft)
            observed, owned, payload = host.ready_paste(path)
            case['pastes'].append(dict(kind=kind, payload=payload, observed=observed))
            checks[kind + 'DraftPreserved'] = observed['text'] == draft
            run.shot('natural-' + kind + ('-video-six-frame' if kind == 'video' else '-preview'))
            pixels = run.result['screenshots'][-1]
            checks[kind + 'PreviewVisible'] = pixels['pixels']['red'] > 100 if kind == 'png' else all(count > 100 for count in pixels['videoSixColors'])
            offset, start = len(host.rows()), host.offset()
            run.tmux('send-keys', '-t', host.target, 'Enter')
            provider = host.wait_event('provider', offset)
            host.wait_event('settled', offset)
            host.barrier()
            checks[kind + 'EnterTextUnchanged'] = provider['text'] == draft
            checks[kind + 'ProviderImagesCorrect'] = provider['images'] == images
            checks[kind + 'ProviderNoSourcePath'] = str(path) not in provider['text'] and payload not in provider['text']
            checks[kind + 'SentPreviewDeleted'] = owned <= set(host.output(start)['deletes'])
            case[kind + 'Provider'] = provider
            offset = len(host.rows())
            host.send('/new')
            host.wait_event('ready', offset)
            host.barrier()
        for action in ['clear', 'new', 'reload']:
            _, owned, _ = host.ready_paste(run.fixtures[0])
            start, offset = host.offset(), len(host.rows())
            if action == 'clear':
                host.command('clear')
            else:
                host.send('/' + action)
                host.wait_event('ready', offset)
                host.barrier()
            checks[action + 'PreviewClean'] = GRAPHICS.no_colors(run.shot('natural-' + action))
            cleanup = host.output(start)
            case['cleanup'][action] = dict(ownedIds=sorted(owned), output=cleanup)
            checks[action + 'OwnedDeleted'] = owned <= set(cleanup['deletes'])
            checks[action + 'DraftAttachmentGone'] = not re_ready(host.screen(), run.fixtures[0].name)
        draft = '混合草稿:'
        host.type(draft)
        mixed = '解释这张图 ' + str(run.fixtures[0]).replace(' ', '\\ ')
        start = host.offset()
        observed = host.paste(mixed)
        checks['mixedTextFallsBackExactly'] = observed['text'] == draft + mixed
        checks['mixedTextNoAttachment'] = not GRAPHICS.upload_ids(host.output(start)) and not re_ready(host.screen(), run.fixtures[0].name)
        case['mixedFallback'] = dict(payload=mixed, observed=observed)
        run.shot('natural-mixed-text-fallback')
        host.clear_editor()
        host.type('!echo ')
        payload = str(run.fixtures[0]).replace(' ', '\\ ')
        start = host.offset()
        observed = host.paste(payload)
        checks['bashDraftFallsBackExactly'] = observed['text'] == '!echo ' + payload
        checks['bashDraftNoAttachment'] = not GRAPHICS.upload_ids(host.output(start)) and not re_ready(host.screen(), run.fixtures[0].name)
        case['bashFallback'] = dict(payload=payload, observed=observed)
        host.clear_editor()
    else:
        draft = '视频默认关闭草稿:'
        host.type(draft)
        payload = str(run.video).replace(' ', '\\ ')
        start = host.offset()
        observed = host.paste(payload)
        checks['disabledVideoFallsBackExactly'] = observed['text'] == draft + payload
        checks['disabledVideoNoAttachment'] = not GRAPHICS.upload_ids(host.output(start)) and not re_ready(host.screen(), run.video.name)
        case['disabledFallback'] = dict(payload=payload, observed=observed)
        run.shot('natural-default-video-disabled')
        host.clear_editor()
    host.quit()
    case['events'] = host.rows()
    case['output'] = host.output()
    run.tmux('pipe-pane', '-t', host.target)


def exercise_reload_baseline(run):
    host = Host(run, 'published-060-reload-only', False)
    case = dict(name=host.label, checks={}, terminalFacts=host.terminal_facts)
    run.result['cases'].append(case)
    start = host.offset()
    host.command('add ' + json.dumps(str(run.fixtures[0]), ensure_ascii=False))
    run.wait(lambda: re_ready(host.screen(), run.fixtures[0].name), '基线附件未ready')
    host.wait_images(1, start)
    owned = GRAPHICS.upload_ids(host.output(start))
    case['checks']['baselinePreviewVisible'] = run.shot('published-060-reload-before')['red'] > 100
    start, offset = host.offset(), len(host.rows())
    host.send('/reload')
    host.wait_event('ready', offset)
    host.barrier()
    cleanup = host.output(start)
    case['ownedIds'] = sorted(owned)
    case['reloadOutput'] = cleanup
    case['checks']['reloadOwnedDeleted'] = owned <= set(cleanup['deletes'])
    case['checks']['reloadPreviewClean'] = GRAPHICS.no_colors(run.shot('published-060-reload-after'))
    case['checks']['reloadDraftAttachmentGone'] = not re_ready(host.screen(), run.fixtures[0].name)
    host.quit()
    case['events'] = host.rows()
    run.tmux('pipe-pane', '-t', host.target)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pi-cli', type=Path, default=Path('/Users/jackice/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'))
    parser.add_argument('--entry', type=Path, default=ROOT / 'index.ts')
    parser.add_argument('--out', type=Path, default=ROOT / 'docs/evidence/natural-paste/result.json')
    parser.add_argument('--published-reload-baseline', action='store_true', help='Only compare published 0.6.0 reload; public add is allowed solely for this explicit control')
    args = parser.parse_args()
    args.out = args.out.resolve()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    run = None
    result = dict(status='BLOCKED', allAssertionsPass=False)
    try:
        run = Run(args.pi_cli.resolve(strict=True), args.out, args.entry.resolve(strict=True), args.published_reload_baseline)
        if args.published_reload_baseline:
            exercise_reload_baseline(run)
        else:
            for enabled in [True, False]:
                exercise(run, enabled)
        run.result['sourceUnchangedDuringRun'] = source_hashes() == run.result['sourceSha256']
        run.result['allAssertionsPass'] = run.result['sourceUnchangedDuringRun'] and all(all(case['checks'].values()) for case in run.result['cases'])
        run.result['status'] = 'CAPTURED_REQUIRES_REVIEW' if run.result['allAssertionsPass'] else 'FAIL'
    except Exception as error:
        (run.result if run else result).update(status='FAIL', error=repr(error), traceback=traceback.format_exc())
    finally:
        if run:
            run.close()
            result = run.result
            archive = args.out.with_suffix('.raw.tar.gz')
            with tarfile.open(archive, 'w:gz') as handle:
                handle.add(run.work, arcname='raw')
            result['rawArchive'] = dict(path=str(archive.relative_to(ROOT)), sha256=GRAPHICS.sha(archive))
        args.out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({key: result.get(key) for key in ['status', 'allAssertionsPass', 'error', 'artifactDirectory', 'rawArchive']}, ensure_ascii=False, indent=2))
    return 0 if result.get('allAssertionsPass') else 1


if __name__ == '__main__':
    raise SystemExit(main())
