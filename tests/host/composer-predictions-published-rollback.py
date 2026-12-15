"""公开 0.4.3 的源码/完整性证明及同 prefix 进程重启回滚；仅合成会话。"""
import argparse
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import traceback

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
spec = importlib.util.spec_from_file_location('composer_pty', HERE.parent / 'pty/composer-predictions.py')
pty = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pty)
FIXTURE = HERE / 'composer-predictions-published-rollback.ts'
BASELINE = '5f54d4fb8a557e7251394e1dca212d001edd8045'
CANDIDATE_SHA = '977bbc867f00102ae76ee6d17d4a3a1839393a136b18c3f7a06244fcd41e0fb6'
PUBLISHED_SHA = '95b76fedf3f93663041ce98dc3df7ac70dad62e899464f8c0718af890ddf287a'
SOURCE = Path('/private/tmp/pi-prompt-v12-final.ju0ytd')
PUBLIC = REPO / 'docs/evidence/conversation-ux/f3-v1.2/public-packages-2026-12-13'
HISTORY = REPO / 'docs/evidence/conversation-ux/f3-2026-12-11'
CLI = Path('/Users/jackice/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')
ANSI = r'\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))'


def save(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def tree_hashes(root):
    return {str(path.relative_to(root)): pty.sha(path) for path in sorted(root.rglob('*')) if path.is_file()}


def message_lines(data):
    # 宿主会持久化可更新的 system/argv 元数据；正文契约只包含真实 user/assistant。
    return {row['id']: line for line in data.splitlines() if (row := json.loads(line)).get('type') == 'message' and row['message']['role'] in ('user', 'assistant')}


def preserved(before, after):
    old, new = message_lines(before), message_lines(after)
    assert old and old.keys() <= new.keys(), '恢复后丢失旧消息 ID'
    assert all(new[key] == line for key, line in old.items()), '旧消息正文、entry ID 或原记录字节改变'
    return {'originalMessageIds': list(old), 'preservedCount': len(old), 'newMessageIds': [key for key in new if key not in old], 'originalMessageLinesByteIdentical': True}


def native_diff(before, after):
    old = {row.get('id', 'header'): row for row in map(json.loads, before.splitlines())}
    new = {row.get('id', 'header'): row for row in map(json.loads, after.splitlines())}
    return {
        'wholeFileByteIdentical': before == after,
        'added': [{'id': key, 'type': row['type']} for key, row in new.items() if key not in old],
        'changed': [{'id': key, 'type': row['type'], 'fields': sorted(name for name in set(old[key]) | set(row) if old[key].get(name) != row.get(name))} for key, row in new.items() if key in old and row != old[key]],
        'removed': [{'id': key, 'type': row['type']} for key, row in old.items() if key not in new],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--evidence', required=True, type=Path)
    parser.add_argument('--candidate-package', type=Path, help='本轮实际安装的 @jackice/pi-prompt 根目录')
    parser.add_argument('--candidate-archive', type=Path, help='与安装源码逐成员核验的候选 tgz')
    parser.add_argument('--candidate-sha256', help='本轮候选 tgz 的显式 SHA-256')
    args = parser.parse_args()
    supplied = (args.candidate_package, args.candidate_archive, args.candidate_sha256)
    if any(value is not None for value in supplied) and not all(value is not None for value in supplied):
        parser.error('candidate-package、candidate-archive、candidate-sha256 必须一起提供')
    candidate_sha = args.candidate_sha256 or CANDIDATE_SHA
    if not re.fullmatch(r'[0-9a-f]{64}', candidate_sha):
        parser.error('candidate-sha256 必须是 64 位小写十六进制 SHA-256')
    output = args.evidence.resolve()
    output.mkdir(parents=True, exist_ok=False)
    commands = []
    report = {
        'status': 'FAIL', 'contract': 'v1.2', 'kind': 'process-restart-published-rollback',
        'scope': '只验证隔离 prefix 的进程退出、公开旧包安装及同合成 session 恢复；不是同进程跨版本在途任务。',
        'supportedRealProviders': [], 'realProviderRequests': 0, 'productionInstall': False, 'publish': False,
        'historicalTarballClaim': '当时实际使用的旧 tarball SHA 未记录。本轮不追认其字节；证明既有已验源码与如今 registry 公开 tgz 逐成员字节相同及当前完整性链。',
        'runnerSha256': pty.sha(Path(__file__)), 'fixtureSha256': pty.sha(FIXTURE),
        'reusedPtyRunnerSha256': pty.sha(HERE.parent / 'pty/composer-predictions.py'),
    }
    candidate = (args.candidate_archive or SOURCE / 'jackice-pi-prompt-0.4.3.tgz').resolve(strict=True)
    published = PUBLIC / 'packages/jackice-pi-prompt-0.4.3.tgz'
    frozen = (args.candidate_package or SOURCE / 'install/node_modules/@jackice/pi-prompt').resolve(strict=True)
    assert frozen.name == 'pi-prompt' and frozen.parent.name == '@jackice' and frozen.parent.parent.name == 'node_modules'
    candidate_install = frozen.parents[2]
    frozen_hashes = tree_hashes(frozen)
    node, npm = shutil.which('node'), shutil.which('npm')
    assert node and npm

    def run(label, argv, cwd, env, timeout=15):
        result = subprocess.run(list(map(str, argv)), cwd=cwd, env=env, capture_output=True, timeout=timeout)
        (output / (label + '.stdout.bin')).write_bytes(result.stdout)
        (output / (label + '.stderr.txt')).write_bytes(result.stderr)
        commands.append({'label': label, 'argv': list(map(str, argv)), 'cwd': str(cwd), 'environmentKeys': sorted(env), 'exit': result.returncode, 'stdoutSha256': hashlib.sha256(result.stdout).hexdigest(), 'stderrSha256': hashlib.sha256(result.stderr).hexdigest()})
        assert result.returncode == 0, label + ' 退出失败：' + result.stderr.decode(errors='replace')
        return result.stdout

    try:
        assert pty.sha(candidate) == candidate_sha and pty.sha(published) == PUBLISHED_SHA
        candidate_members = {}
        with tarfile.open(candidate, 'r:gz') as archive:
            for member in archive.getmembers():
                assert member.isfile() and member.name.startswith('package/')
                relative = member.name.removeprefix('package/')
                assert '..' not in Path(relative).parts and not Path(relative).is_absolute()
                assert relative not in candidate_members, '候选归档不应有重复成员'
                candidate_members[relative] = hashlib.sha256(archive.extractfile(member).read()).hexdigest()
            candidate_manifest = json.loads(archive.extractfile('package/package.json').read())
        assert (candidate_manifest['name'], candidate_manifest['version']) == ('@jackice/pi-prompt', '0.4.3')
        candidate_comparison = {
            'archive': str(candidate), 'expectedSha256': candidate_sha, 'actualSha256': pty.sha(candidate),
            'installedPackage': str(frozen), 'archiveMemberCount': len(candidate_members),
            'archiveMemberSha256': candidate_members, 'installedMemberSha256': frozen_hashes,
            'allMembersByteIdentical': candidate_members == frozen_hashes,
        }
        save(output / 'candidate-source-comparison.json', candidate_comparison)
        report['candidateSourceVerification'] = candidate_comparison
        assert candidate_comparison['allMembersByteIdentical'], '候选归档与实际安装源码不一致'
        with tempfile.TemporaryDirectory(prefix='composer-published-rollback-', dir='/tmp') as temp:
            sandbox = Path(temp).resolve(strict=True)
            for part in ('home', 'agent', 'sessions', 'cwd', 'cache'):
                (sandbox / part).mkdir(mode=0o700)
            paths = {part: str((sandbox / part).resolve(strict=True)) for part in ('home', 'agent', 'sessions', 'cwd')}
            assert all(Path(value).parent == sandbox and str(Path(value).resolve(strict=True)) == value for value in paths.values())
            deny = sandbox / 'deny.mjs'
            deny.write_text(pty.DENY)
            (output / 'network-preload.mjs').write_text(pty.DENY)
            env = {'PATH': os.environ.get('PATH', os.defpath), 'TERM': 'xterm-256color', 'LANG': 'en_US.UTF-8', 'HOME': paths['home'], 'PI_CODING_AGENT_DIR': paths['agent'], 'NODE_OPTIONS': '--import=' + str(deny)}
            report['isolation'] = {'root': str(sandbox), 'realpathWhitelist': paths, 'environment': env, 'boundary': '复用 DENY 的 Node 进程级网络及外部账号文件拒绝；不是操作系统防火墙。'}
            check = "import fs from 'node:fs'; import net from 'node:net'; import tls from 'node:tls'; import dgram from 'node:dgram'; let count=0; for (const action of [()=>fs.readFileSync('/outside/auth.json'),()=>fs.readFileSync('/outside/accounts.json'),()=>net.connect(1,'127.0.0.1'),()=>tls.connect(1,'127.0.0.1'),()=>dgram.createSocket('udp4'),()=>fetch('https://example.invalid'),()=>new WebSocket('wss://example.invalid')]) {try{action()}catch{count++}} if(count!==7) process.exit(1); console.log('network/account guards: 7/7');"
            # DENY 的 WebSocket 是拒绝函数；用调用而非构造检验其实际拒绝语义。
            check = check.replace("new WebSocket('wss://example.invalid')", "WebSocket('wss://example.invalid')")
            run('guard-selftest', [node, '--input-type=module', '-e', check], sandbox / 'cwd', env)
            version = run('host-version', [node, CLI, '--version'], sandbox / 'cwd', env).decode().strip()
            assert version == '1.9.1'
            report['hostVersion'] = version
            previous = json.loads((HISTORY / 'offline-1.9.1/host-paths-hashes.json').read_text())
            assert previous['baseline'] == BASELINE
            report['historicalEvidence'] = {}
            for relative in ('implementation.md', 'report.md', 'offline-1.9.1/host-paths-hashes.json'):
                path = HISTORY / relative
                assert BASELINE in path.read_text()
                report['historicalEvidence'][relative] = pty.sha(path)
            report['hostIdentity'] = [{'path': path, 'historicalSha256': expected, 'actualSha256': pty.sha(Path(path)), 'matches': pty.sha(Path(path)) == expected} for path, expected in previous['files'].items()]
            assert all(row['matches'] for row in report['hostIdentity']), '当前宿主与既有 offline host-pathhash 不同'
            metadata_path = PUBLIC / '_jackice_pi-prompt_0.4.3-metadata.json'
            metadata = json.loads(metadata_path.read_text())
            assert (metadata['name'], metadata['version'], metadata['gitHead']) == ('@jackice/pi-prompt', '0.4.3', BASELINE)
            archive_bytes = published.read_bytes()
            sri = 'sha512-' + base64.b64encode(hashlib.sha512(archive_bytes).digest()).decode()
            sha1 = hashlib.sha1(archive_bytes).hexdigest()
            assert sri == metadata['dist']['integrity'] and sha1 == metadata['dist']['shasum']
            report['publishedIdentity'] = {'metadataPath': str(metadata_path), 'metadataSha256': pty.sha(metadata_path), 'name': metadata['name'], 'version': metadata['version'], 'gitHead': BASELINE, 'tarballUrl': metadata['dist']['tarball'], 'tarballPath': str(published), 'sha256': PUBLISHED_SHA, 'sha1': sha1, 'integrity': sri, 'sriMatches': True, 'sha1Matches': True, 'signatureVerification': 'NOT-RUN；本轮验证 registry 提供的 SRI/sha1，不宣称签名验证。'}
            git_env = {'PATH': env['PATH'], 'HOME': paths['home'], 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null'}
            members = []
            with tarfile.open(published, 'r:gz') as archive:
                for index, member in enumerate(archive.getmembers()):
                    assert member.isfile() and member.name.startswith('package/')
                    relative = member.name.removeprefix('package/')
                    assert '..' not in Path(relative).parts and not Path(relative).is_absolute()
                    archived = archive.extractfile(member).read()
                    historical = run(f'historical-member-{index:02}', ['git', '-C', REPO, 'show', BASELINE + ':' + relative], REPO, git_env)
                    same = historical == archived
                    members.append({'member': member.name, 'source': BASELINE + ':' + relative, 'size': len(archived), 'archiveSha256': hashlib.sha256(archived).hexdigest(), 'historicalSha256': hashlib.sha256(historical).hexdigest(), 'byteIdentical': same})
                manifest = json.loads(archive.extractfile('package/package.json').read())
            save(output / 'source-comparison.json', members)
            assert len(members) == metadata['dist']['fileCount'] == 24
            assert all(row['byteIdentical'] for row in members), '公开 tgz 成员不同于已验精确源码 commit'
            assert (manifest['name'], manifest['version']) == (metadata['name'], metadata['version'])
            report['sourceChain'] = {'status': 'PASS', 'baseline': BASELINE, 'archiveMemberCount': len(members), 'byteIdenticalMembers': len(members), 'currentWorkingTreeGitAudit': False}
            # 复制冻结安装到全新 prefix；不在冻结安装、用户 HOME 或生产位置执行 npm。
            prefix = sandbox / 'prefix'
            shutil.copytree(candidate_install, prefix, symlinks=True)
            root = prefix / 'node_modules/@jackice/pi-prompt'
            assert tree_hashes(root) == frozen_hashes and not root.is_symlink()
            assert all(not path.is_symlink() for path in root.rglob('*'))
            report['candidateIdentity'] = {'tarballPath': str(candidate), 'sha256': candidate_sha, 'originalInstalledPackage': str(frozen), 'installedSourceSha256': tree_hashes(root), 'archiveMemberCount': len(candidate_members), 'archiveMembersMatchInstalled': True, 'mode': '真实候选安装实现；仅注入本地合成 provider 及磁盘账本完成观测。'}
            config = sandbox / 'agent/pi-prompt.json'
            settings = sandbox / 'agent/settings.json'
            config.write_text(json.dumps({'shape': 'band', 'composerPredictions': {'enabled': True}, 'sessionTitle': {'autoName': False}}, ensure_ascii=False) + '\n')
            settings.write_text(json.dumps({'quietStartup': True, 'radiusIntroShown': True}) + '\n')
            initial_config = config.read_bytes()
            config.chmod(0o600)
            settings.chmod(0o600)
            session = None
            stages = []
            for stage in ('candidate', 'published'):
                case = output / stage
                case.mkdir()
                log = case / 'events.jsonl'
                command = [node, str(CLI), '--offline', '--no-mcp', '-nc', '-ne', '--no-skills', '--no-prompt-templates']
                if stage == 'published':
                    command += ['-e', str(root / 'index.ts')]
                command += ['-e', str(FIXTURE), '--model', 'published-rollback-local/local']
                command += ['--session-dir', paths['sessions']] if stage == 'candidate' else ['--session', str(session)]
                current = {**env, 'PUBLISHED_ROLLBACK_PACKAGE': str(root), 'PUBLISHED_ROLLBACK_STAGE': stage, 'PUBLISHED_ROLLBACK_LOG': str(log)}
                t = pty.Terminal(command, sandbox / 'cwd', current, log, 120)
                status = 'FAIL'
                try:
                    ready = t.event('ready')
                    t.screen(lambda text: '╰' in text, '真实原生输入边框')
                    if stage == 'published':
                        opened = t.event('opened')
                        assert opened['sessionId'] == first_session_id and opened['messageIds'] == original_ids
                        assert opened['usage']['totals']['input'] == 3 and opened['usage']['totals']['output'] == 4
                        opened_bytes = session.read_bytes()
                        (case / 'session-opened.jsonl').write_bytes(opened_bytes)
                        report['preservationAtOpen'] = preserved(before, opened_bytes)
                        report['nativeOpenChanges'] = native_diff(before, opened_bytes)
                        assert config.read_bytes() == initial_config and settings.read_bytes() == saved_settings
                        assert {file.name: pty.sha(file) for file in ledgers} == ledger_hashes
                    text = '候选阶段纯合成输入' if stage == 'candidate' else '回滚后普通输入仍然可编辑'
                    t.key(text.encode(), text)
                    # 单独输入普通字符后再走 Enter，证明不是测试命令伪造主轮。
                    t.send(b'\r')
                    settled = t.event('settled')
                    assert settled['idle'] and not settled['pending']
                    session = Path(settled['session']).resolve(strict=True)
                    assert session.parent == Path(paths['sessions'])
                    if stage == 'candidate':
                        t.event('ledger-finished', lambda row: row['status'] == 'finished')
                    offset = len(pty.records(log))
                    t.send(b'/published-rollback-state\r')
                    state = t.event('state', after=offset)
                    assert state['text'] == ''
                    expected = 1 if stage == 'candidate' else 2
                    totals = state['usage']['totals']
                    assert (totals['parts'], totals['input'], totals['output'], totals['totalTokens']) == (expected, 3 * expected, 4 * expected, 7 * expected)
                    t.quit()
                    assert any(row['event'] == 'shutdown' for row in pty.records(log))
                    assert sum(row['event'] == 'main-request' for row in pty.records(log)) == 1
                    status = 'PASS'
                finally:
                    t.close()
                    (case / 'raw.ansi').write_bytes(t.raw)
                    (case / 'screen.txt').write_text(re.sub(ANSI, '', bytes(t.raw).decode(errors='replace')))
                    stages.append({'stage': stage, 'status': status, 'hostExit': t.proc.returncode, 'pid': t.proc.pid, 'command': command, 'environmentKeys': sorted(current)})
                    report['stages'] = stages
                    assert t.raw, '缺失 ANSI 原始证据'
                (case / 'session-after-exit.jsonl').write_bytes(session.read_bytes())
                (case / 'pi-prompt.config.json').write_bytes(config.read_bytes())
                (case / 'native-settings.json').write_bytes(settings.read_bytes())
                assert config.read_bytes() == initial_config
                if stage == 'candidate':
                    before = session.read_bytes()
                    first_session_id = ready['sessionId']
                    original_ids = list(message_lines(before))
                    assert len(original_ids) == 2
                    saved_settings = settings.read_bytes()
                    ledgers = sorted((sandbox / 'agent/pi-prompt/prediction-usage').glob('*.jsonl'))
                    assert len(ledgers) == 1
                    rows = pty.records(ledgers[0])
                    assert len(rows) == 2 and rows[0]['status'] == 'started' and rows[1]['status'] == 'finished'
                    assert rows[0]['requestId'] == rows[1]['requestId'] and rows[1]['usageKnown'] is True
                    assert rows[1]['usage'] == {'input': 101, 'output': 103}
                    assert rows[0]['requestId'].encode() not in before and '继续检查合成回滚结果'.encode() not in before
                    assert '候选阶段纯合成输入' not in ledgers[0].read_text() and '合成候选主轮完成' not in ledgers[0].read_text()
                    assert (ledgers[0].stat().st_mode & 0o777) == 0o600 and (ledgers[0].parent.stat().st_mode & 0o777) == 0o700
                    ledger_hashes = {file.name: pty.sha(file) for file in ledgers}
                    for file in ledgers:
                        (case / ('prediction-usage-' + file.name)).write_bytes(file.read_bytes())
                    report['independentLedger'] = {'files': ledger_hashes, 'requestId': rows[0]['requestId'], 'usage': rows[1]['usage'], 'mainUsage': state['usage'], 'notInMainSession': True, 'mode': '0600 / 0700'}
                    # 同 prefix 安装公开归档。npm 可按授权访问公开 registry；运行 Pi 时始终保留 DENY。
                    userconfig, globalconfig = sandbox / 'user.npmrc', sandbox / 'global.npmrc'
                    userconfig.write_text('')
                    globalconfig.write_text('')
                    ui_root = prefix / 'node_modules/@jackice/pi-ui'
                    ui_version = json.loads((ui_root / 'package.json').read_text())['version']
                    ui_before = tree_hashes(ui_root)
                    install = [npm, '--userconfig', str(userconfig), '--globalconfig', str(globalconfig), '--cache', str(sandbox / 'cache'), '--registry', 'https://registry.npmjs.org', 'install', '--legacy-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', str(prefix), str(published), '@jackice/pi-ui@' + ui_version]
                    install_env = {key: value for key, value in env.items() if key != 'NODE_OPTIONS'}
                    run('install-published-same-prefix', install, sandbox / 'cwd', install_env, timeout=30)
                    assert tree_hashes(ui_root) == ui_before, '回滚不应改变已冻结 pi-ui 依赖字节'
                    (output / 'published-prefix-package-lock.json').write_bytes((prefix / 'package-lock.json').read_bytes())
                    report['registryInstallPolicy'] = {'registry': 'https://registry.npmjs.org', 'isolatedHomeAndCache': True, 'emptyUserAndGlobalNpmrc': True, 'ignoreScripts': True, 'onlyNpmMayAccessPublicRegistry': True, 'piUiVersion': ui_version, 'piUiInstalledBytesUnchanged': True}
                    installed = tree_hashes(root)
                    assert all(installed[row['member'].removeprefix('package/')] == row['archiveSha256'] for row in members)
                    assert not (root / 'src/prediction').exists(), '公开旧包安装留下候选预测源码'
                    report['publishedInstalledIdentity'] = {'prefix': str(prefix), 'samePrefix': True, 'archiveMembersMatchInstalled': True, 'candidatePredictionSourceRemoved': True, 'sourceSha256': installed}
                else:
                    after = session.read_bytes()
                    report['preservationAfterMainTurn'] = preserved(before, after)
                    assert len(message_lines(after)) == 4
                    assert stages[0]['pid'] != stages[1]['pid']
                    assert first_session_id == ready['sessionId']
                    assert settings.read_bytes() == saved_settings
                    assert {file.name: pty.sha(file) for file in ledgers} == ledger_hashes
                    assert sum(row['event'] == 'prediction-request' for row in pty.records(log)) == 0
                    report['nativeAfterTurnChanges'] = native_diff(before, after)
                    report['configPreservation'] = {'piPromptSha256': pty.sha(config), 'nativeSettingsSha256': pty.sha(settings), 'piPromptByteIdentical': True, 'nativeSettingsByteIdenticalAfterCandidateExit': True}
                    report['independentLedger']['byteIdenticalAfterRollback'] = True
                    report['independentLedger']['mainUsageAfterRollbackTurn'] = state['usage']
                    report['status'] = 'PASS'
                    report['conclusion'] = '公开 0.4.3 与既有已验源码 24/24 成员逐字节相同且当前 SRI/sha1 成立；冻结候选退出后，在同一隔离 prefix 回滚并恢复同一合成会话，旧消息正文/ID 与配置字节保留，独立预测账本不进入主统计，原生普通输入及本地主轮可用。此结论不追认历史 tarball SHA，不验证真实 provider/生产安装，也不声称跨版本存活同进程任务。'
    except BaseException as error:
        report['error'] = {'type': type(error).__name__, 'message': str(error), 'traceback': traceback.format_exc()}
        raise
    finally:
        report['frozenCandidateUnchanged'] = pty.sha(candidate) == candidate_sha and tree_hashes(frozen) == frozen_hashes
        assert report['frozenCandidateUnchanged']
        save(output / 'commands.json', commands)
        report['evidenceSha256'] = {str(path.relative_to(output)): pty.sha(path) for path in sorted(output.rglob('*')) if path.is_file() and path.name != 'result.json'}
        save(output / 'result.json', report)
    print(json.dumps({'status': report['status'], 'members': report['sourceChain']['byteIdenticalMembers'], 'stages': report['stages'], 'conclusion': report['conclusion']}, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
