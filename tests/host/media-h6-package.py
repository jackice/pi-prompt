#!/usr/bin/env python3
"""H6：真实 npm tarball → 隔离 npm install → pi install 目录 → 配置发现加载与公开包回滚。"""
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
import subprocess
import sys
import tarfile
import tempfile
import traceback

if not __debug__:
    raise RuntimeError('禁止 Python -O 跳过验收')
sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
FIXTURE = HERE / 'media-h6-package.ts'


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


h5 = module('h6_h5', HERE / 'media-h5-text.py')
h4, h1, rows = h5.h4, h5.h1, h5.rows
pty = module('h6_pty', HERE.parent / 'pty/composer-predictions.py')
sha = lambda data: hashlib.sha256(data).hexdigest()


def member_hashes(archive):
    members = {}
    with tarfile.open(archive, 'r:gz') as tar:
        for member in tar.getmembers():
            assert member.isfile() and member.name.startswith('package/'), member.name
            name = member.name.removeprefix('package/')
            assert '..' not in Path(name).parts and not Path(name).is_absolute() and name not in members
            data = tar.extractfile(member).read()
            members[name] = {'bytes': len(data), 'sha256': sha(data)}
    return members


def installed_hashes(root):
    return {str(path.relative_to(root)): {'bytes': path.stat().st_size, 'sha256': sha(path.read_bytes())}
            for path in sorted(root.rglob('*')) if path.is_file()}


def messages(data):
    return {row['id']: line for line in data.splitlines() if (row := json.loads(line)).get('type') == 'message'
            and row['message']['role'] in ('user', 'assistant')}


class Host(h5.Host):
    def __init__(self, pi, sandbox, stage, env, report, session=None):
        self.work = sandbox / stage
        self.work.mkdir()
        self.trace, self.raw = self.work / 'events.jsonl', self.work / 'terminal.bin'
        self.sessions, self.scratch = sandbox / 'sessions', sandbox / 'tmp'
        self.sock = sandbox / (stage + '.sock')
        self.files, self.token = [], 0
        self.env = {**env, 'MEDIA_H6_STAGE': stage, 'MEDIA_H6_LOG': str(self.trace)}
        command = [pi, '--offline', '--no-approve', '--no-mcp', '-nc', '--no-skills', '--no-prompt-templates',
                   '--no-tools', '-e', str(FIXTURE), '--provider', 'media-h6-package', '--model', 'local']
        command += ['--session', str(session)] if session else ['--session-dir', str(self.sessions)]
        # 不传 -ne，不传生产 -e。生产入口唯一来源是 pi install 写入的 packages 配置。
        self.command_record = {'label': stage + '-official-pi', 'argv': command, 'cwd': str(self.work),
                               'exit': None, 'productionEntryViaExplicitExtension': False}
        report['commands'].append(self.command_record)
        self.tmux('new-session', '-d', '-x', '150', '-y', '42', '/bin/sh', '-c',
                  'read -r start; exec "$@"', 'media-h6', *command)
        self.tmux('set-option', '-w', 'remain-on-exit', 'on')
        self.tmux('pipe-pane', '-t', '0:0.0', 'cat > ' + shlex.quote(str(self.raw)))
        self.tmux('send-keys', 'Enter')
        try:
            self.ready_event = self.wait_event('ready')
            self.screen_until(lambda text: 'H6 安装回滚验收' in text or 'local' in text, '原生编辑器初始化')
            self.barrier()
        except Exception:
            self.close()
            raise

    def barrier(self):
        self.token += 1
        offset = len(rows(self.trace))
        self.send('/media-h6-barrier ' + str(self.token))
        return self.wait_event('barrier', offset, lambda row: row['token'] == str(self.token))

    def close(self):
        if hasattr(self, 'ready_event'):
            self.tmux('send-keys', 'C-u', 'C-d', check=False)
            self.wait_event('shutdown')
            h5.process_exited(self.ready_event['pid'])
            code = self.tmux('display-message', '-p', '-t', '0:0.0', '#{pane_dead_status}').strip()
            self.command_record['exit'] = int(code)
            assert code == '0', ('Pi 非正常退出', code)
        self.tmux('kill-server', check=False)

    def delivery(self, text, image_count, *, pure=False, video=False):
        mark = self.mark()
        if pure:
            offset = len(rows(self.trace))
            self.send('/prompt-attach send')
            self.wait_event('settled', offset)
        else:
            self.submit(text)
        self.empty()
        events = rows(self.trace)[mark[0]:]
        providers = [r['latest'] for r in events if r['event'] == 'provider']
        users = [{k: r[k] for k in ('text', 'blockTypes', 'images')} for r in events if r['event'] == 'user']
        disk = [{k: r[k] for k in ('text', 'blockTypes', 'images')} for r in self.disk() if r['id'] not in mark[1]]
        assert len(providers) == 1 and providers == users == disk, (providers, users, disk)
        value = providers[0]
        assert value['text'] == text and len(value['images']) == image_count, value
        assert all(kind in ('text', 'image') for kind in value['blockTypes'])
        if video:
            assert value['images'][0]['mime'] == 'image/png'
            assert (value['images'][0]['width'], value['images'][0]['height']) == (960, 360)
        inputs = [r for r in events if r['event'] == 'input']
        assert len(inputs) == 1 and inputs[0]['source'] == ('extension' if pure else 'interactive'), inputs
        return {'providerUserSessionEqual': True, 'message': value, 'providerCalls': 1, 'inputSource': inputs[0]['source']}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('pi', nargs='?', default=shutil.which('pi'))
    parser.add_argument('output', nargs='?', type=Path, default=ROOT / 'docs/evidence/media-h6-package.json')
    args = parser.parse_args()
    result = {'schema': 1, 'recordedAt': datetime.now(timezone.utc).isoformat(), 'scope': 'H6_REAL_PACKAGE_INSTALL_AND_PROCESS_RESTART_ROLLBACK',
              'commands': [], 'checks': [], 'gate': {'status': 'FAIL', 'graphicGate': 'BLOCKED_UNCHANGED'},
              'limitations': ['仅官方Pi1.9.1；本地无网络provider，不覆盖真实远端服务',
                  'npm允许访问公开registry下载包；Pi运行阶段使用Node网络/外部凭据读取拒绝预加载，非操作系统防火墙',
                  'pi install公开帮助只列目录/npm/git；选正常两步npm本地tgz安装再pi install安装目录，不声称直接tgz不受支持',
                  '同prefix同agent同session的正常进程退出后回滚，不是同进程热替换或崩溃恢复',
                  '只验证文本附件；无Ghostty像素签收，G0-V维持BLOCKED；未验证npm签名，不发布/提交/修改用户目录']}
    sandbox = None
    host = None
    try:
        assert args.pi and shutil.which('ffmpeg') and shutil.which('ffprobe')
        with tempfile.TemporaryDirectory(prefix='h6pkg-', dir='/tmp') as temp:
            sandbox = Path(temp).resolve()
            for part in ('home', 'agent', 'tmp', 'sessions', 'prefix', 'cache', 'archives', 'cwd'):
                (sandbox / part).mkdir(mode=0o700)
            env = {'PATH': os.environ['PATH'], 'HOME': str(sandbox / 'home'), 'PI_CODING_AGENT_DIR': str(sandbox / 'agent'),
                   'TMPDIR': str(sandbox / 'tmp'), 'TERM': 'xterm-256color', 'LANG': 'en_US.UTF-8', 'PI_OFFLINE': '1',
                   'PI_TELEMETRY': '0', 'PI_HYPERLINKS': '0', 'npm_config_cache': str(sandbox / 'cache'),
                   'npm_config_userconfig': str(sandbox / 'user.npmrc'), 'npm_config_globalconfig': str(sandbox / 'global.npmrc')}
            (sandbox / 'user.npmrc').touch()
            (sandbox / 'global.npmrc').touch()
            result['isolation'] = {'root': str(sandbox), 'home': env['HOME'], 'agent': env['PI_CODING_AGENT_DIR'],
                                   'prefix': str(sandbox / 'prefix'), 'inheritedKeys': ['PATH'], 'credentialEnvironmentInherited': False}

            def run(label, argv, cwd=None, guarded=False, timeout=45, expected_exit=(0,)):
                current = {**env, **({'NODE_OPTIONS': '--import=' + str(sandbox / 'deny.mjs')} if guarded else {})}
                proc = subprocess.run(list(map(str, argv)), cwd=cwd or sandbox / 'cwd', env=current,
                                      capture_output=True, text=True, timeout=timeout)
                result['commands'].append({'label': label, 'argv': list(map(str, argv)), 'cwd': str(cwd or sandbox / 'cwd'),
                    'exit': proc.returncode, 'stdout': proc.stdout, 'stderr': proc.stderr, 'networkGuard': guarded})
                assert proc.returncode in expected_exit, (label, proc.returncode, proc.stderr)
                return proc.stdout

            (sandbox / 'deny.mjs').write_text(pty.DENY)
            guard_check = "import net from 'node:net'; import fs from 'node:fs'; let n=0; for(const f of [()=>net.connect(1,'127.0.0.1'),()=>fetch('https://example.invalid'),()=>fs.readFileSync('/outside/auth.json')]) {try{f()}catch{n++}} if(n!==3)process.exit(1);console.log('3/3 blocked')"
            run('guard-selftest', ['node', '--input-type=module', '-e', guard_check], guarded=True)
            result['hostVersion'] = run('host-version', [args.pi, '--version'], guarded=True).strip()
            assert result['hostVersion'] == '1.9.1'
            run('pi-install-public-help', [args.pi, 'install', '--help'], guarded=True)
            run('node-version', ['node', '--version'])
            run('npm-version', ['npm', '--version'])
            source = [ROOT / 'index.ts', ROOT / 'package.json', *sorted((ROOT / 'src').rglob('*.ts'))]
            result['sourceSha256'] = {str(p.relative_to(ROOT)): sha(p.read_bytes()) for p in source}
            result['harnessSha256'] = {str(p.relative_to(ROOT)): sha(p.read_bytes()) for p in
                (Path(__file__), FIXTURE, HERE / 'media-h5-text.py', HERE / 'media-h4-text.py', HERE / 'media-h1-text.py', HERE.parent / 'pty/composer-predictions.py')}
            packed = json.loads(run('npm-pack-candidate', ['npm', 'pack', '--json', '--ignore-scripts', '--pack-destination', sandbox / 'archives'], ROOT))[0]
            archive = sandbox / 'archives' / packed['filename']
            candidate_members = member_hashes(archive)
            actual_sri = 'sha512-' + base64.b64encode(hashlib.sha512(archive.read_bytes()).digest()).decode()
            assert actual_sri == packed['integrity'] and hashlib.sha1(archive.read_bytes()).hexdigest() == packed['shasum']
            for name, item in candidate_members.items():
                assert sha((ROOT / name).read_bytes()) == item['sha256'], name
            assert all(str(p.relative_to(ROOT)) in candidate_members for p in source)
            forbidden = [name for name in candidate_members if name.startswith(('tests/', 'docs/evidence/'))
                         or re.search(r'(?:probe|media-h[0-6]|ghostty|kitty)', name, re.I)]
            assert not forbidden, forbidden
            result['candidate'] = {'manifestVersion': packed['version'], 'sha256': sha(archive.read_bytes()), 'integrity': actual_sri,
                'npmPack': packed, 'members': candidate_members, 'allMembersMatchWorkingSource': True,
                'allProductionMediaIncluded': True, 'testsEvidenceGraphicsProbesAbsent': True, 'forbiddenMembers': forbidden}
            prefix = sandbox / 'prefix'
            installed = prefix / 'node_modules/@jackice/pi-prompt'
            install_args = ['npm', 'install', '--prefix', prefix, '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', '--save-exact']
            run('npm-install-candidate-tarball', [*install_args, archive])
            assert installed_hashes(installed) == candidate_members
            run('pi-install-installed-candidate-directory', [args.pi, 'install', installed], guarded=True)
            settings = sandbox / 'agent/settings.json'
            settings_data = json.loads(settings.read_text())
            assert installed in [(settings.parent / item).resolve() for item in settings_data['packages']], settings_data
            result['candidate']['piInstallSettingsPackages'] = settings_data['packages']
            settings_data.update({'radiusIntroShown': True, 'quietStartup': True, 'theme': 'dark',
                                  'terminal': {'images': 'auto', 'showImages': False}})
            settings.write_text(json.dumps(settings_data))
            config = sandbox / 'agent/pi-prompt.json'
            decoder_log = sandbox / 'decoder-pids'
            paths = {}
            for tool in ('ffmpeg', 'ffprobe'):
                wrapper = sandbox / tool
                wrapper.write_text('#!/bin/sh\nprintf "%s\\n" "$$" >> ' + shlex.quote(str(decoder_log)) + '\nexec '
                                   + shlex.quote(shutil.which(tool)) + ' "$@"\n')
                wrapper.chmod(0o700)
                paths[tool + 'Path'] = str(wrapper)
            config.write_text(json.dumps({'attachments': {'enabled': True, 'video': {'enabled': True, **paths}},
                'sessionTitle': {'autoName': False}, 'composerPredictions': {'enabled': False}, 'git': {'enabled': False}}))
            config_bytes = config.read_bytes()
            result['candidate']['installedEntry'] = str(installed / 'index.ts')
            result['candidate']['installedMembersMatchTarball'] = True
            def version_tree(stage):
                tree = json.loads(run(stage + '-version-tree', ['npm', 'ls', '--prefix', prefix, '--all', '--json'], expected_exit=(1,)))
                problems = tree.get('problems', [])
                assert len(problems) == 2 and all(problem.startswith('missing: @earendil-works/pi-') for problem in problems), tree
                return tree
            result['candidate']['versionTree'] = version_tree('candidate')
            cli = Path(args.pi).resolve()
            host_manifest = json.loads((cli.parents[2] / 'package.json').read_text())
            result['officialHost'] = {'entrySha256': sha(cli.read_bytes()), 'version': host_manifest['version'],
                'declaredPiTuiVersion': host_manifest['dependencies']['@earendil-works/pi-tui'],
                'peerBoundary': '隔离prefix以legacy-peer-deps安装，npm ls按实记录exit=1及两个missing宿主peer；Pi公共加载器提供已安装宿主peer，不另装另一套宿主。'}
            run('pi-list-candidate', [args.pi, 'list'], guarded=True)
            runtime_env = {**env, 'NODE_OPTIONS': '--import=' + str(sandbox / 'deny.mjs')}
            host = Host(args.pi, sandbox, 'candidate', runtime_env, result)
            candidate_ready = host.ready_event
            assert any(row['name'] == 'prompt-attach' for row in candidate_ready['commands'])
            result['candidate']['publicCommandRegistry'] = candidate_ready['commands']
            images = []
            for i in range(8):
                path = sandbox / ('小图 ' + str(i + 1) + '.png')
                path.write_bytes(h4.png(10 + i * 20))
                images.append(path)
            host.files = images
            for i in range(8):
                host.add(i)
            host.command('list')
            managed = host.screen()
            assert all(path.name in managed.split(h1.WIDGET_TITLE)[-1] for path in images), managed
            host.command('remove #4')
            screen = host.screen()
            assert images[3].name not in screen.split(h1.WIDGET_TITLE)[-1], screen
            host.command('clear')
            host.empty()
            result['checks'].append({'name': 'eight-real-image-management-remove-clear', 'status': 'PASS', 'readyCount': 8})
            host.add(0)
            result['checks'].append({'name': 'installed-text-image', 'status': 'PASS', 'evidence': host.delivery('H6_TEXT_IMAGE', 1)})
            host.add(1)
            result['checks'].append({'name': 'installed-pure-image', 'status': 'PASS', 'evidence': host.delivery('', 1, pure=True)})
            videos, video_evidence = h5.generate_videos(sandbox, shutil.which('ffmpeg'), shutil.which('ffprobe'))
            result['videoFixtures'] = video_evidence
            for path in videos:
                host.add_video(path)
                result['checks'].append({'name': 'installed-video-single-png-' + path.suffix[1:], 'status': 'PASS',
                                         'evidence': host.delivery('H6_VIDEO_' + path.suffix[1:], 1, video=True)})
            # 留一个未发附件后正常退出；回滚后它既不能变成消息，也不能保留Widget。
            host.add(2)
            session = Path(host.barrier()['sessionFile'])
            first_session_id = candidate_ready['session']
            host.close()
            result['candidate']['terminal'] = host.graphics()
            assert not any(result['candidate']['terminal'][key] for key in ('kittyApc', 'dcs', 'kittyPlaceholder'))
            host = None
            original_bytes = session.read_bytes()
            original_messages = messages(original_bytes)
            saved_settings = settings.read_bytes()
            def scratch_state():
                top = sorted(path.name for path in (sandbox / 'tmp').iterdir())
                assert set(top) <= {'jiti', 'node-compile-cache'}, top
                media = [str(path.relative_to(sandbox / 'tmp')) for path in (sandbox / 'tmp').rglob('*')
                         if path.suffix.lower() in ('.png', '.jpg', '.jpeg', '.webp', '.mp4', '.mov', '.webm')]
                assert not media, media
                return {'mediaEntries': media, 'hostRuntimeCacheDirectories': top,
                        'hostCacheFileCount': sum(path.is_file() for path in (sandbox / 'tmp').rglob('*'))}
            candidate_scratch = scratch_state()
            pids = [int(pid) for pid in decoder_log.read_text().splitlines()]
            for pid in pids:
                h5.process_exited(pid)
            result['candidate']['resourceCleanup'] = {'decoderPids': pids, 'allDecoderProcessesExited': True,
                                                      'scratch': candidate_scratch, 'leftPendingAttachmentBeforeShutdown': True}
            metadata = json.loads(run('npm-view-published-0.5.3', ['npm', 'view', '@jackice/pi-prompt@0.5.3', '--json']))
            public_dir = sandbox / 'archives/published'
            public_dir.mkdir()
            published_pack = json.loads(run('npm-pack-published-0.5.3', ['npm', 'pack', '@jackice/pi-prompt@0.5.3', '--json',
                '--ignore-scripts', '--pack-destination', public_dir]))[0]
            published_archive = public_dir / published_pack['filename']
            published_data = published_archive.read_bytes()
            published_sri = 'sha512-' + base64.b64encode(hashlib.sha512(published_data).digest()).decode()
            assert published_sri == metadata['dist']['integrity'] == published_pack['integrity']
            assert hashlib.sha1(published_data).hexdigest() == metadata['dist']['shasum']
            published_members = member_hashes(published_archive)
            assert not any(name.startswith('src/attachments/') for name in published_members)
            run('npm-replace-same-prefix-with-published-tarball', [*install_args, published_archive])
            assert installed_hashes(installed) == published_members
            assert config.read_bytes() == config_bytes and settings.read_bytes() == saved_settings
            result['published'] = {'name': metadata['name'], 'version': metadata['version'], 'gitHead': metadata.get('gitHead'),
                'dist': metadata['dist'], 'sha256': sha(published_data), 'integrity': published_sri, 'members': published_members,
                'installedEntry': str(installed / 'index.ts'), 'installedMembersMatchTarball': True,
                'versionTree': version_tree('published')}
            run('pi-list-published', [args.pi, 'list'], guarded=True)
            host = Host(args.pi, sandbox, 'published', runtime_env, result, session=session)
            assert host.ready_event['session'] == first_session_id
            assert not any(row['name'] == 'prompt-attach' for row in host.ready_event['commands'])
            assert h1.WIDGET_TITLE not in host.screen()
            opened_messages = messages(session.read_bytes())
            assert all(opened_messages[key] == line for key, line in original_messages.items())
            result['published']['publicCommandRegistry'] = host.ready_event['commands']
            assert h1.WIDGET_TITLE not in host.screen()
            host.tmux('send-keys', '-l', '回滚后原编辑器输入')
            screen = host.screen_until(lambda text: '回滚后原编辑器输入' in text, '旧包编辑器输入不可见')
            host.tmux('send-keys', 'C-u')
            mark = host.mark()
            host.submit('H6_ROLLBACK_TEXT')
            host.barrier()
            events = rows(host.trace)[mark[0]:]
            latest = [row['latest'] for row in events if row['event'] == 'provider']
            assert latest == [{'text': 'H6_ROLLBACK_TEXT', 'blockTypes': ['text'], 'images': []}], latest
            final_messages = messages(session.read_bytes())
            assert all(final_messages[key] == line for key, line in original_messages.items())
            assert len(final_messages) == len(original_messages) + 2
            assert config.read_bytes() == config_bytes and settings.read_bytes() == saved_settings
            host.close()
            result['published']['terminal'] = host.graphics()
            assert not any(result['published']['terminal'][key] for key in ('kittyApc', 'dcs', 'kittyPlaceholder'))
            host = None
            rollback_scratch = scratch_state()
            for pid in pids:
                h5.process_exited(pid)
            result['rollback'] = {'samePrefixAgentSession': True, 'sessionId': first_session_id,
                'preservedMessageCount': len(original_messages), 'originalMessageLineSha256': {key: sha(line) for key, line in original_messages.items()},
                'originalUserImageAndAssistantLinesByteIdenticalAtOpenAndAfterText': True,
                'retainedMediaConfigSha256': sha(config_bytes), 'configAndInstallSettingsByteIdentical': True,
                'promptAttachCommandAbsent': True, 'attachmentWidgetAbsent': True, 'nativeEditorTextVisible': True,
                'newTextDelivery': latest, 'unsubmittedAttachmentNotSent': True, 'scratch': rollback_scratch, 'decoderProcessesExited': True}
            result['checks'].append({'name': 'published-0.5.3-same-session-config-native-editor-resource-rollback', 'status': 'PASS'})
            result['gate']['status'] = 'PASS'
    except Exception as error:
        result['fatal'] = str(error)
        result['traceback'] = traceback.format_exc()
        if host:
            try:
                result['failureScreen'] = host.screen()
                host.close()
            except Exception as cleanup_error:
                result['cleanupError'] = str(cleanup_error)
    finally:
        result['temporaryRootRemoved'] = sandbox is not None and not sandbox.exists()
        if not result['temporaryRootRemoved']:
            result['gate']['status'] = 'FAIL'
        # 不落盘媒体原路径/原字节；仅将隔离安装与实际命令路径归一到可复现占位符。
        rendered = json.dumps(result, ensure_ascii=False, indent=2)
        if sandbox:
            rendered = rendered.replace(str(sandbox), '<sandbox>')
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(rendered + '\n')
    print(json.dumps({'gate': result['gate'], 'checks': result['checks'], **({'fatal': result['fatal']} if 'fatal' in result else {})}, ensure_ascii=False, indent=2))
    return 0 if result['gate']['status'] == 'PASS' else 1


if __name__ == '__main__':
    raise SystemExit(main())
