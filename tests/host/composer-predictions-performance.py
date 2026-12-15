"""同一安装候选、官方 Pi 1.9.1 的真实 running/offered/stream 微测。"""
import argparse
import importlib.util
import json
import math
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tarfile
import tempfile
import time
import traceback

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('composer_pty', HERE.parent / 'pty/composer-predictions.py')
pty = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pty)
FIXTURE = HERE / 'composer-predictions-performance.ts'
IDENTITY = HERE.parents[1] / 'docs/evidence/conversation-ux/f3-metrics-anchor-2026-12-13/candidate/identity.json'
CLI = Path('/Users/jackice/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')


def percentile(values, p=.95):
    return sorted(values)[math.ceil(len(values) * p) - 1]


def save(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def arguments(description):
    parser = argparse.ArgumentParser(description=description)
    parser.add_argument('--evidence', type=Path, required=True)
    parser.add_argument('--host-archive', type=Path, required=True, help='npm 官方 1.9.1 tgz；逐字节核对实际宿主 bundle')
    parser.add_argument('--candidate-identity', type=Path, default=IDENTITY, help='冻结候选身份；归档须位于同目录candidate.tgz')
    parser.add_argument('--pi', type=Path, default=CLI)
    return parser.parse_args()


def identity(args, output):
    frozen = json.loads(args.candidate_identity.read_text())
    root = Path(frozen['installedRoot']).resolve(strict=True)
    archive = args.candidate_identity.parent / 'candidate.tgz'
    assert pty.sha(archive) == frozen['tarballSha256']
    with tarfile.open(archive) as packed:
        for member in packed.getmembers():
            if member.isfile():
                relative = Path(member.name).relative_to('package')
                assert (root / relative).read_bytes() == packed.extractfile(member).read(), str(relative)
    with tarfile.open(args.host_archive) as packed:
        meta = json.load(packed.extractfile('package/package.json'))
        assert meta['name'] == '@earendil-works/pi-coding-agent' and meta['version'] == '1.9.1'
        host_files = [member for member in packed.getmembers() if member.isfile() and member.name.startswith('package/dist/bundle/')]
        assert host_files, '官方归档没有 bundle 文件'
        for member in host_files:
            relative = Path(member.name).relative_to('package/dist/bundle')
            assert (args.pi.parent / relative).read_bytes() == packed.extractfile(member).read(), str(relative)
    report = {'status': 'FAIL', 'contract': 'v1.2 §6/7.2', 'candidateSha256': frozen['tarballSha256'],
              'installedRoot': str(root), 'archiveAndInstalledBytesVerified': True, 'hostVersion': meta['version'],
              'officialHostBundleByteIdentical': True, 'officialHostBundleFilesVerified': len(host_files),
              'hostCli': str(args.pi), 'hostCliSha256': pty.sha(args.pi),
              'officialHostArchive': str(args.host_archive), 'officialHostArchiveSha256': pty.sha(args.host_archive),
              'machine': platform.platform(), 'command': __import__('sys').argv, 'runnerSha256': pty.sha(Path(__file__)),
              'fixtureSha256': pty.sha(FIXTURE), 'realProviderRequests': 0, 'globalHostModified': False,
              'samples': [], 'limitations': []}
    save(output / 'identity.json', report)
    return root, report


def environment(sandbox, report):
    deny = sandbox / 'deny.mjs'; deny.write_text(pty.DENY)
    env = {'PATH': os.defpath, 'TERM': 'xterm-256color', 'LANG': 'en_US.UTF-8', 'NODE_OPTIONS': '--import=' + str(deny)}
    node = shutil.which('node'); assert node
    checkenv = {**env, 'HOME': str(sandbox), 'PI_CODING_AGENT_DIR': str(sandbox)}
    selftest = "import fs from 'node:fs'; import net from 'node:net'; let n=0; for (const f of [()=>fs.readFileSync('/outside/auth.json'),()=>net.connect(443,'example.invalid'),()=>fetch('https://example.invalid')]) {try { f() } catch { n++ }} if(n!==3)process.exit(2); console.log('denials=3');"
    checked = subprocess.run([node, '--input-type=module', '-e', selftest], env=checkenv, cwd=sandbox, capture_output=True, text=True, timeout=8)
    report['denialSelftest'] = {'exit': checked.returncode, 'stdout': checked.stdout, 'stderr': checked.stderr}
    assert checked.returncode == 0
    report['nodeVersion'] = subprocess.check_output([node, '--version'], text=True).strip()
    return node, env


def launch(sandbox, root, args, node, envbase, name, enabled, kind, terminal_class=pty.Terminal):
    case = sandbox / name; case.mkdir()
    for part in ['home', 'agent', 'sessions', 'cwd']: (case / part).mkdir()
    (case / 'agent/settings.json').write_text(json.dumps({'quietStartup': True, 'radiusIntroShown': True, **({'editorPaddingX': 2} if kind == 'resize' else {})}))
    (case / 'agent/pi-prompt.json').write_text(json.dumps({'composerPredictions': {'enabled': enabled}, 'sessionTitle': {'autoName': False}}))
    log = case / 'events.jsonl'
    env = {**envbase, 'HOME': str(case / 'home'), 'PI_CODING_AGENT_DIR': str(case / 'agent'),
           'COMPOSER_PERF_PACKAGE': str(root), 'COMPOSER_PERF_LOG': str(log),
           'COMPOSER_PERF_ENABLED': str(enabled).lower(), 'COMPOSER_PERF_KIND': kind}
    command = [node, str(args.pi), '--offline', '--no-mcp', '-nc', '-ne', '--no-skills', '--no-prompt-templates',
               '-e', str(FIXTURE), '--model', 'composer-local/local', '--session-dir', str(case / 'sessions')]
    t = terminal_class(command, case / 'cwd', env, log, 120)
    return t, {'id': name, 'enabled': enabled, 'command': command, 'status': 'FAIL'}


def phase(t, name):
    t.key(b'\x15', '')
    offset = len(pty.records(t.log))
    t.send(('/runtime-phase ' + name + '\r').encode())
    t.event('phase-ready', lambda r: r['phase'] == name, offset)


def visible_key(t, data, expected, marker, label):
    events = len(pty.records(t.log)); offset = len(t.raw)
    start = time.perf_counter(); t.send(data)
    t.screen(lambda text: marker in text, label, after=offset)
    elapsed = (time.perf_counter() - start) * 1000
    # 先冻结可见时间，再读公开handler样本，排除观测器后续event/read等待。
    event = t.event('handleInput', lambda row: row['data'] == data.decode() and row['text'] == expected, events)
    return event, elapsed


def preserve(t, output, row):
    t.close()
    row['hostExit'] = t.proc.returncode
    row['resourcesCleaned'] = t.proc.poll() is not None
    (output / (row['id'] + '.ansi')).write_bytes(t.raw)
    if t.log.exists(): (output / (row['id'] + '.jsonl')).write_bytes(t.log.read_bytes())
    ledger_dir = t.log.parent / 'agent/pi-prompt/prediction-usage'
    row['predictionLedgerFiles'] = []
    if ledger_dir.exists():
        for ledger in sorted(ledger_dir.glob('*.jsonl')):
            name = row['id'] + '-ledger-' + ledger.name
            (output / name).write_bytes(ledger.read_bytes())
            row['predictionLedgerFiles'].append(name)


def main():
    args = arguments(__doc__)
    output = args.evidence.resolve(); output.mkdir(parents=True, exist_ok=False)
    report = {'status': 'FAIL', 'samples': []}; code = 1
    try:
        assert __debug__, '禁止 -O'
        root, report = identity(args, output)
        with tempfile.TemporaryDirectory(prefix='composer-runtime-', dir='/tmp') as directory:
            sandbox = Path(directory).resolve()
            node, envbase = environment(sandbox, report)
            report['runtimeScope'] = '真实安装候选+deterministic provider；on 经真实 controller 请求/ledger 进入 running、offered；stream 前新主请求撤销候选。'
            for enabled in [False, True]:
                t, row = launch(sandbox, root, args, node, envbase, 'on' if enabled else 'off', enabled, 'performance')
                report['samples'].append(row)
                try:
                    t.event('ready'); t.screen(lambda s: '╰─' in s, '自有输入框')
                    phase(t, 'running')
                    start = time.perf_counter()
                    t.key(b'synthetic review', 'synthetic review'); t.send(b'\r'); t.event('settled')
                    if enabled:
                        t.event('prediction-request')
                        row['predictionDispatchObservedMs'] = (time.perf_counter() - start) * 1000
                    row['runningInputMs'] = []; row['runningVisibleMs'] = []
                    for i in range(35):
                        event, elapsed = visible_key(t, b'x', 'x' * (i + 1), 'x' * (i + 1), 'running 键入实际 ANSI')
                        if i >= 5:
                            row['runningInputMs'].append(event['elapsedMs']); row['runningVisibleMs'].append(elapsed)
                    if enabled:
                        t.event('prediction-result')
                        t.screen(lambda s: 'continue deterministic checks' in s, 'running 返回后的实际灰字')
                    phase(t, 'offered')
                    row['offeredInputMs'] = []; row['offeredVisibleMs'] = []
                    for i in range(35):
                        event, elapsed = visible_key(t, b'a', 'x' * 35 + 'a', 'x' * 35 + 'a', 'offered 键入实际 ANSI')
                        if i >= 5:
                            row['offeredInputMs'].append(event['elapsedMs']); row['offeredVisibleMs'].append(elapsed)
                        offset = len(t.raw); t.key(b'\x7f', 'x' * 35)
                        t.screen(lambda s: ('continue deterministic checks' if enabled else 'x' * 35) in s, '恢复 offered 前缀', after=offset)
                    phase(t, 'stream')
                    t.key(b'synthetic stream', 'synthetic stream'); t.send(b'\r')
                    t.event('stream-waiting', lambda r: r['i'] == 0)
                    row['streamInputMs'] = []; row['streamVisibleMs'] = []
                    for i in range(35):
                        marker = f'D{i:02d}'
                        event, elapsed = visible_key(t, b'z', 'z' * (i + 1), marker, marker + ' 实际 renderer ANSI')
                        if i >= 5:
                            row['streamInputMs'].append(event['elapsedMs']); row['streamVisibleMs'].append(elapsed)
                        if i < 34: t.event('stream-waiting', lambda r: r['i'] == i + 1)
                    t.event('settled', lambda r: r['mainCalls'] == 2)
                    phase(t, 'end')
                    events = pty.records(t.log)
                    row['coverage'] = [e for e in events if e['event'] == 'renderer-coverage']
                    row['mainCalls'] = sum(e['event'] == 'main-request' for e in events)
                    row['predictionCalls'] = sum(e['event'] == 'prediction-request' for e in events)
                    assert row['mainCalls'] == 2 and row['predictionCalls'] == int(enabled)
                    assert sum(e['event'] == 'stream-delta' for e in events) == 35
                    assert len(row['coverage']) == 3
                    for window in row['coverage']:
                        assert any(f['functionName'] == 'render' and f['url'].endswith('/src/composer/native-editor.ts') for f in window['functions']), '未观察到实际 BandEditor render'
                        assert any(f['functionName'] == 'doRender' for f in window['functions']), '未观察到实际宿主 doRender'
                    row['rendererWindows'] = [{
                        'phase': window['phase'],
                        'bandEditorRenderCalls': sum(f['count'] for f in window['functions'] if f['functionName'] == 'render' and f['url'].endswith('/src/composer/native-editor.ts')),
                        'hostDoRenderCalls': sum(f['count'] for f in window['functions'] if f['functionName'] == 'doRender'),
                    } for window in row['coverage']]
                    t.quit(); row['status'] = 'PASS'
                finally:
                    preserve(t, output, row)
            off, on = report['samples']
            report['summaries'] = []
            for key in ['runningInputMs', 'runningVisibleMs', 'offeredInputMs', 'offeredVisibleMs', 'streamInputMs', 'streamVisibleMs']:
                baseline, candidate = percentile(off[key]), percentile(on[key])
                budget = max(1, baseline * .1)
                report['summaries'].append({'metric': key, 'warmup': 5, 'samplesPerVariant': 30, 'offP95Ms': baseline,
                                            'onP95Ms': candidate, 'increaseMs': candidate - baseline, 'budgetMs': budget,
                                            'status': 'PASS' if candidate - baseline <= budget else 'FAIL'})
            report['rendererCount'] = {'status': 'PASS', 'source': 'V8 precise coverage 的真实函数首 range count；函数源码上下文与调用次数保存在 jsonl',
                                       'windows': [{'id': row['id'], 'windows': row['rendererWindows']} for row in report['samples']],
                                       'windowScope': '每个阶段窗口包含5次预热、30次样本、配对恢复键及阶段退出控制，不是30样本纯重绘数之和。',
                                       'notCountedAsRenderer': ['requestRender', 'ANSI write', 'provider delta']}
            report['rendererCpuDuration'] = {'status': 'NOT-RUN-OPTIONAL', 'reason': '公开 API 不暴露 render 内部 CPU 耗时；原预算使用键入/流式端到端 P95，加实际调用次数，不把本可选细项缺失当作该预算未测。'}
            report['limitations'] = ['未复跑已冻结的启动/RSS/1000-message/60s-idle；本次只补 running/offered/stream 局部运行态。',
                                     'input elapsed 是公开 onTerminalInput 到其排队 microtask 的时间，包含后续同步输入处理，不含后续异步 renderer。',
                                     '覆盖率观察器在 off/on 同样开启；精确计数有观测开销，不能把 streamVisibleMs 当作纯 renderer 性能。',
                                     '本地 provider 通过既有测试依赖注入；不宣称真实供应商或账户已受支持。']
            report['status'] = 'PASS' if all(s['status'] == 'PASS' for s in report['summaries']) else 'FAIL'
            code = 0 if report['status'] == 'PASS' else 1
        report['sandboxRemoved'] = not sandbox.exists()
    except Exception:
        report['error'] = traceback.format_exc()
    finally:
        report['exit'] = code
        report['evidenceSha256'] = {p.name: pty.sha(p) for p in output.iterdir() if p.is_file()}
        save(output / 'result.json', report)
    return code


if __name__ == '__main__':
    raise SystemExit(main())
