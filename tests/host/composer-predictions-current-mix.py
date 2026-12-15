"""当前公开混装有界metadata定向验收；只使用隔离安装候选和本地合成provider。"""
import argparse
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
import time

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('composer_pty', HERE.parent / 'pty/composer-predictions.py')
pty = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pty)
FIXTURE = HERE / 'composer-predictions-current-mix.ts'
FROZEN = Path('/private/tmp/pi-prompt-v12-final.ju0ytd')
PUBLIC = HERE.parents[1] / 'docs/evidence/conversation-ux/f3-v1.2/public-packages-2026-12-13/packages'
CANDIDATE = '继续复核合成结果'
METRICS = 'jackice.message-metrics.v1'
PRIVATE_METADATA = 'synthetic metadata private body only'
SCENARIOS = ['tab', 'right', 'off', 'unknown', 'wrong-binding', 'second-metadata', 'late-result', 'late-visible']


def digest(data):
    return hashlib.sha256(data).hexdigest()


def package_files(root):
    return {str(p.relative_to(root)): pty.sha(p) for p in root.rglob('*')
            if p.is_file() and 'node_modules' not in p.relative_to(root).parts}


def source_files(root):
    files = [root / 'index.ts', root / 'package.json']
    files.extend(path for path in (root / 'src').rglob('*') if path.is_file())
    return {str(path.relative_to(root)): pty.sha(path) for path in files}


def provenance(parser, args):
    explicit = args.prompt_entry is not None
    if explicit != (args.prompt_tarball is not None) or explicit != (args.prompt_source is not None):
        parser.error('--prompt-entry、--prompt-tarball、--prompt-source 必须一起指定')
    entry = (args.prompt_entry or FROZEN / 'install/node_modules/@jackice/pi-prompt/index.ts').resolve()
    archive = (args.prompt_tarball or FROZEN / 'jackice-pi-prompt-0.4.3.tgz').resolve()
    source = (args.prompt_source or entry.parent).resolve()
    if not entry.is_file() or entry.name != 'index.ts':
        parser.error('--prompt-entry 必须指向已安装候选的 index.ts 文件')
    root = entry.parent
    if root.name != 'pi-prompt' or root.parent.name != '@jackice' or root.parent.parent.name != 'node_modules':
        parser.error('--prompt-entry 必须位于 node_modules/@jackice/pi-prompt/index.ts')
    if not archive.is_file() or not source.is_dir():
        parser.error('候选 tarball 或源码目录不存在')
    try:
        manifest = json.loads((root / 'package.json').read_text())
        assert manifest['name'] == '@jackice/pi-prompt'
        assert manifest['main'] in ['index.ts', './index.ts']
        assert manifest['pi']['extensions'] == ['./index.ts']
        with tarfile.open(archive, 'r:gz') as tar:
            packed = {member.name.removeprefix('package/'): digest(tar.extractfile(member).read())
                      for member in tar.getmembers() if member.isfile() and member.name.startswith('package/')}
        installed = package_files(root)
        assert packed == installed, '已安装候选与tarball文件/字节不一致'
        selected = {name: value for name, value in packed.items()
                    if name in ['index.ts', 'package.json'] or name.startswith('src/')}
        assert selected == source_files(source), 'index/package/src与所声明源码不一致'
        assert 'src/integration/pi.ts' in selected and 'src/prediction/provider.ts' in selected
        if not explicit:
            assert pty.sha(archive) == '977bbc867f00102ae76ee6d17d4a3a1839393a136b18c3f7a06244fcd41e0fb6'
    except (OSError, ValueError, KeyError, AssertionError, tarfile.TarError) as error:
        parser.error('候选来源校验失败: ' + str(error))
    return root, archive, {'explicitCandidate': explicit, 'entry': str(entry), 'source': str(source),
                           'tarball': str(archive), 'tarballSha256': pty.sha(archive), 'version': manifest['version'],
                           'installedFiles': installed, 'sourceFiles': selected, 'sourceArchiveInstalledEqual': True}


def observe(t, seconds=.45):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        t.read()


def count(log, name):
    return sum(row['event'] == name for row in pty.records(log))


def assert_leaf(entry, assistant):
    assert entry['type'] == 'custom' and entry['customType'] == METRICS
    assert entry['parentId'] == assistant and entry['messageEntryId'] == assistant and entry['version'] == 1


def exercise(t, mode, scenario, case, agent):
    log = t.log
    t.event('ready')
    t.key('合成主回合'.encode(), '合成主回合')
    t.send(b'\r')
    settled = t.event('settled')
    support = t.event('default-supports')
    assert support['supported'] is False and support['allowlistSize'] == 0
    assistant = settled['assistant']
    assert assistant
    result = {'settled': settled, 'defaultProvider': support}
    positive = mode == 'injected' and scenario in ['tab', 'right', 'late-visible']
    dispatched = positive or (mode == 'injected' and scenario == 'late-result')
    if scenario in ['unknown', 'wrong-binding', 'second-metadata']:
        appended = t.event('leaf-appended', lambda r: r['phase'] == 'before-dispatch')
        assert_leaf(appended['before']['entry'], assistant)
        assert settled['leaf'] == appended['after']['leaf']
        assert appended['after']['entry']['parentId'] == appended['before']['leaf']
        assert appended['after']['entry']['messageEntryId'] == ('synthetic-wrong-assistant' if scenario == 'wrong-binding' else assistant)
        assert appended['after']['entry']['customType'] == ('mix.synthetic-unknown.v1' if scenario == 'unknown' else METRICS)
        result['mutation'] = appended
    else:
        assert_leaf(settled['entry'], assistant)
    if dispatched:
        request = t.event('prediction-request')
        assert request['sourceAssistant'] == assistant and request['leaf'] == settled['leaf']
        assert_leaf(request['entry'], assistant)
        assert request['payloadClean'] is True and request['transcriptRoles'] == ['user', 'assistant']
        assert t.event('prediction-supports')['supported'] is True
        t.event('prediction-result')
        result['request'] = request
    if positive:
        t.screen(lambda text: CANDIDATE in text, '同包真实灰字候选')
        if scenario == 'late-visible':
            offset = len(pty.records(log))
            t.send(b'\x07')
            result['mutation'] = t.event('leaf-appended', lambda r: r['phase'] == 'after-result-visible', after=offset)
            assert result['mutation']['before']['leaf'] == settled['leaf']
            observe(t, .1)
            t.key(b'\x1b[C', '')
            t.key(b'\t', '')
        else:
            t.key('继续'.encode(), '继续')
            t.key(b'\t' if scenario == 'tab' else b'\x1b[C', CANDIDATE)
            result['fullAcceptance'] = {'key': scenario, 'text': CANDIDATE, 'submitted': False}
    else:
        if scenario == 'late-result':
            result['mutation'] = t.event('leaf-appended', lambda r: r['phase'] == 'after-dispatch-before-result')
            assert result['mutation']['before']['leaf'] == settled['leaf']
        # Cover the 150ms debounce and asynchronous result windows before testing non-acceptance.
        observe(t)
        t.key(b'\x1b[C', '')
        t.key(b'\t', '')
    observe(t, .2)
    rows = pty.records(log)
    assert count(log, 'main-request') == 1, '接受或失效按键不得submit'
    assert count(log, 'prediction-request') == int(dispatched), '必须精确一次或零派发'
    assert all(row['scope'] == 'local-injection-only' for row in rows if row['event'] == 'prediction-supports')
    session = pty.records(Path(settled['session']))
    metrics = [row for row in session if row.get('customType') == METRICS]
    assert len(metrics) == (2 if scenario in ['wrong-binding', 'second-metadata', 'late-result', 'late-visible'] else 1)
    # Persist structural public-API evidence, never a raw session, payload, or metadata body.
    result['sessionStructure'] = [{k: row[k] for k in ['id', 'parentId', 'type', 'customType'] if k in row} for row in session]
    result['metricsCount'] = len(metrics)
    ledgers = sorted((agent / 'pi-prompt/prediction-usage').glob('*.jsonl'))
    ledger = [row for path in ledgers for row in pty.records(path)]
    ledger_text = ''.join(path.read_text() for path in ledgers)
    assert all(value not in ledger_text for value in [PRIVATE_METADATA, METRICS, 'privateSynthetic', '合成主回合', '合成检查完成', CANDIDATE])
    assert not any(key in row for row in ledger for key in ['payload', 'transcript', 'messages', 'text', 'data'])
    assert bool(ledger) == dispatched
    result['ledger'] = {'records': len(ledger), 'metadataAndBodyAbsent': True, 'fileSha256': {path.name: pty.sha(path) for path in ledgers}}
    result['predictionCalls'] = count(log, 'prediction-request')
    result['mainCalls'] = count(log, 'main-request')
    result['oneOwner'] = {'defaultEntry': mode == 'default', 'injectedFactory': mode == 'injected', 'fixtureEditorFactory': False}
    result['featureCoexist'] = 'PASS' if positive and scenario != 'late-visible' else 'NOT-APPLICABLE'
    t.quit()
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--evidence', required=True, type=Path)
    parser.add_argument('--pilot', action='store_true', help='仅injected/prompt-first/Tab，不是完整矩阵')
    parser.add_argument('--prompt-entry', type=Path, help='显式已安装新候选index.ts；缺省仅旧冻结证据')
    parser.add_argument('--prompt-tarball', type=Path, help='与已安装候选逐文件一致的tgz')
    parser.add_argument('--prompt-source', type=Path, help='与候选index/package/src逐文件一致的源码根')
    parser.add_argument('--scenario', choices=[*SCENARIOS, 'unsupported'], help='仅跑指定行为，结果标PARTIAL')
    parser.add_argument('--order', choices=['prompt-first', 'prompt-last'], help='仅跑指定加载顺序，结果标PARTIAL')
    args = parser.parse_args()
    root, archive, identity = provenance(parser, args)
    archives = [PUBLIC / 'jackice-pi-message-metrics-0.2.2.tgz', PUBLIC / 'jackice-pi-tool-ui-1.3.4.tgz']
    expected = ['ba1de5cc6ffc63c7694432a4cc99321b1694545f6011f28c14ebd96bdb78b341', 'da439b2ce1a13ae2449c06dc4cecd81e2d6c16f87a4f7c9c2e4b0f53add331bb']
    for path, value in zip(archives, expected):
        assert pty.sha(path) == value
    output = args.evidence.resolve()
    output.mkdir(parents=True, exist_ok=False)
    report = {'scope': '当前公开metrics0.2.2/tool-ui1.3.4 + 指定安装候选；本地合成支持不签真实供应商',
              'candidate': identity, 'cases': [], 'overall': 'NOT-RUN', 'supportedRealProviders': [],
              'hashes': {str(path): pty.sha(path) for path in [FIXTURE, Path(__file__), archive, *archives]},
              'notRun': ['真实provider授权与质量', '完整F1/F2/F4矩阵', '本runner不签PTY全尺寸或原生IME', '发布/生产安装']}
    try:
        with tempfile.TemporaryDirectory(prefix='composer-current-mix-', dir='/tmp') as temp:
            sandbox = Path(temp).resolve()
            for part in ['home', 'agent', 'sessions', 'cwd', 'prefix', 'cache']:
                (sandbox / part).mkdir()
            user, glob = sandbox / 'user.npmrc', sandbox / 'global.npmrc'
            user.touch()
            glob.touch()
            env = {'PATH': os.environ.get('PATH', os.defpath), 'TERM': 'xterm-256color', 'LANG': 'en_US.UTF-8',
                   'HOME': str(sandbox / 'home'), 'PI_CODING_AGENT_DIR': str(sandbox / 'agent'),
                   'NPM_CONFIG_USERCONFIG': str(user), 'NPM_CONFIG_GLOBALCONFIG': str(glob), 'NPM_CONFIG_CACHE': str(sandbox / 'cache')}
            shutil.copytree(root.parent.parent, sandbox / 'prefix/node_modules', symlinks=True)
            dependencies = {}
            modules = sandbox / 'prefix/node_modules'
            for manifest in [*modules.glob('*/package.json'), *modules.glob('@*/*/package.json')]:
                data = json.loads(manifest.read_text())
                dependencies[data['name']] = data['version']
            dependencies['@jackice/pi-prompt'] = 'file:' + str(archive)
            (sandbox / 'prefix/package.json').write_text(json.dumps({'private': True, 'dependencies': dependencies}))
            command = [shutil.which('npm'), 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', str(sandbox / 'prefix'), *map(str, archives)]
            installed = subprocess.run(command, cwd=sandbox / 'cwd', env=env, capture_output=True, text=True, timeout=40)
            (output / 'install.stdout.txt').write_text(installed.stdout)
            (output / 'install.stderr.txt').write_text(installed.stderr)
            report.update(installExit=installed.returncode, installCommand=command)
            assert installed.returncode == 0
            root = modules / '@jackice/pi-prompt'
            assert package_files(root) == identity['installedFiles'], '混装改变候选文件/字节'
            report['resolvedPackages'] = {}
            for name in ['@jackice/pi-prompt', '@jackice/pi-message-metrics', '@jackice/pi-tool-ui', '@jackice/pi-ui', '@earendil-works/pi-coding-agent', '@earendil-works/pi-tui']:
                manifest = modules / name / 'package.json'
                report['resolvedPackages'][name] = {'path': str(manifest.resolve()), 'version': json.loads(manifest.read_text())['version'], 'sha256': pty.sha(manifest)}
            report['piUiCopies'] = [str(p.resolve()) for p in modules.rglob('@jackice/pi-ui/package.json')]
            assert len(report['piUiCopies']) == 1
            for name, version in [('@earendil-works/pi-coding-agent', '1.9.1'), ('@earendil-works/pi-tui', '1.9.1'), ('@jackice/pi-message-metrics', '0.2.2'), ('@jackice/pi-tool-ui', '1.3.4')]:
                assert report['resolvedPackages'][name]['version'] == version
            lock = sandbox / 'prefix/package-lock.json'
            shutil.copyfile(lock, output / 'installed-package-lock.json')
            cli = modules / '@earendil-works/pi-coding-agent/dist/bundle/cli.js'
            report['hashes'][str(cli)] = pty.sha(cli)
            deny = sandbox / 'deny.mjs'
            deny.write_text(pty.DENY)
            env['NODE_OPTIONS'] = '--import=' + str(deny)
            check = "import fs from 'node:fs';import net from 'node:net';let n=0;for(const f of [()=>fs.readFileSync('/outside/auth.json'),()=>net.connect(1,'127.0.0.1'),()=>fetch('https://example.invalid')])try{f()}catch{n++}if(n!==3)process.exit(1);"
            guard = subprocess.run([shutil.which('node'), '--input-type=module', '-e', check], cwd=sandbox / 'cwd', env=env, capture_output=True, text=True, timeout=5)
            report['guardExit'] = guard.returncode
            assert guard.returncode == 0
            report['isolation'] = {part: str(sandbox / part) for part in ['home', 'agent', 'cwd', 'sessions']}
            matrix = [('injected', 'prompt-first', 'tab')] if args.pilot else [(mode, order, scenario) for order in ['prompt-first', 'prompt-last'] for mode, scenarios in [('default', ['unsupported']), ('injected', SCENARIOS)] for scenario in scenarios]
            matrix = [item for item in matrix if (args.scenario is None or item[2] == args.scenario) and (args.order is None or item[1] == args.order)]
            assert matrix, '没有匹配的定向用例'
            for mode, order, scenario in matrix:
                name = '-'.join([mode, order, scenario])
                case = output / name
                case.mkdir()
                log = case / 'events.jsonl'
                agent = sandbox / 'agent' / name
                agent.mkdir()
                (agent / 'pi-prompt.json').write_text(json.dumps({'shape': 'band', 'composerPredictions': {'enabled': scenario != 'off'}, 'sessionTitle': {'autoName': False}}))
                (agent / 'settings.json').write_text(json.dumps({'quietStartup': True, 'radiusIntroShown': True}))
                owner = [str(root / 'index.ts'), str(FIXTURE)] if mode == 'default' else [str(FIXTURE)]
                others = [str(modules / '@jackice/pi-message-metrics/dist/index.js'), str(modules / '@jackice/pi-tool-ui/dist/index.js')]
                entries = owner + others if order == 'prompt-first' else others + owner
                assert entries.count(str(root / 'index.ts')) == int(mode == 'default') and entries.count(str(FIXTURE)) == 1
                command = [shutil.which('node'), str(cli), '--offline', '--no-mcp', '-nc', '-ne', '--no-skills', '--no-prompt-templates']
                for entry in entries:
                    command += ['-e', entry]
                command += ['--model', 'mix-local/local', '--session-dir', str(sandbox / 'sessions' / name)]
                t = pty.Terminal(command, sandbox / 'cwd', {**env, 'PI_CODING_AGENT_DIR': str(agent), 'MIX_LOG': str(log), 'MIX_MODE': mode, 'MIX_SCENARIO': scenario, 'MIX_PACKAGE': str(root)}, log, 120)
                result = {'id': name, 'status': 'FAIL', 'command': command}
                try:
                    result.update(exercise(t, mode, scenario, case, agent))
                    result['status'] = 'PASS'
                except Exception as error:
                    result['error'] = str(error)
                finally:
                    t.close()
                    (case / 'raw.ansi').write_bytes(t.raw)
                    result['hostExit'] = t.proc.returncode
                    report['cases'].append(result)
            passed = all(case['status'] == 'PASS' for case in report['cases'])
            report['overall'] = 'PASS' if passed and not (args.pilot or args.scenario or args.order) else 'PARTIAL' if passed else 'FAIL'
            positives = [case for case in report['cases'] if case.get('featureCoexist') == 'PASS']
            report['featureCoexist'] = 'PASS' if passed and positives else 'NOT-APPLICABLE' if passed else 'FAIL'
    except Exception as error:
        report['overall'] = 'FAIL'
        report['error'] = str(error)
    finally:
        report['evidenceSha256'] = {str(p.relative_to(output)): pty.sha(p) for p in output.rglob('*') if p.is_file()}
        (output / 'result.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    return 0 if report['overall'] in ['PASS', 'PARTIAL'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
