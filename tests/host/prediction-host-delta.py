"""只运行隔离 HOME、本地 provider 与内存传输的 Pi 1.9.1 差异探针。"""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent
LEGACY = ROOT / 'tests/pty'


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def save(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def manifest(path):
    rows = []
    for line in path.read_text().splitlines():
        expected, name = line.split(maxsplit=1)
        source = ROOT / name
        actual = sha(source) if source.is_file() else None
        rows.append(dict(path=name, expected=expected, actual=actual, matches=expected == actual))
    return dict(manifest=str(path.relative_to(ROOT)), sha256=sha(path), files=rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pi', type=Path, required=True)
    parser.add_argument('--evidence', type=Path, required=True)
    args = parser.parse_args()
    cli = args.pi.resolve(strict=True)
    host = cli.parents[2]
    assert json.loads((host / 'package.json').read_text())['version'] == '1.9.1'
    output = args.evidence.resolve()
    output.mkdir(parents=True, exist_ok=False)
    spec = importlib.util.spec_from_file_location('prior_prediction_probe', LEGACY / 'prediction-probe.py')
    prior = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(prior)
    save(output / 'prior-hash-audit.json', [manifest(ROOT / 'docs/evidence/conversation-ux/h0/prediction-artifacts.sha256'),
                                         manifest(ROOT / 'docs/evidence/conversation-ux/h0/ghost/SHA256SUMS')])
    sources = [HERE / 'prediction-host-delta.py', HERE / 'prediction-host-delta.ts',
               *(LEGACY / name for name in ('prediction-probe.py', 'prediction-registry.ts', 'prediction-editor.ts', 'prediction-ghost.ts', 'prediction-codex.mjs')),
               ROOT / 'src/composer/native-editor.ts', ROOT / 'src/composer/frame.ts']
    save(output / 'probe-source-hashes.json', {str(p.relative_to(ROOT)): sha(p) for p in sources})
    fixture = ROOT / 'tests/fixtures/prediction-quality-v1.jsonl'
    samples = [json.loads(line) for line in fixture.read_text().splitlines()]
    save(output / 'frozen-quality-fixture.json', dict(path=str(fixture.relative_to(ROOT)), sha256=sha(fixture),
         total=len(samples), positive=sum('accept' in row for row in samples), negative=sum('skip' in row for row in samples),
         languages={lang: sum(row['lang'] == lang for row in samples) for lang in sorted({row['lang'] for row in samples})},
         status='NOT-RUN：仅核验冻结样本，无模型质量请求'))
    packages = host.parent
    provenance = {}
    for name in ('pi-coding-agent', 'pi-tui', 'pi-ai'):
        package = packages / name
        info = json.loads((package / 'package.json').read_text())
        provenance[name] = dict(path=str(package.resolve()), version=info['version'], packageSha256=sha(package / 'package.json'))
    host_files = [cli, host / 'dist/bundle/cli-runtime.js', host / 'dist/core/model-registry.d.ts',
                  host / 'dist/core/extensions/types.d.ts', host / 'dist/core/model-runtime.js',
                  host / 'dist/core/settings-schema.js', host / 'dist/modes/interactive/interactive-mode.js',
                  packages / 'pi-tui/dist/keys.js', packages / 'pi-tui/dist/terminal.d.ts',
                  packages / 'pi-tui/dist/tui.d.ts', packages / 'pi-ai/dist/api/openai-codex-responses.js']
    save(output / 'host-paths-hashes.json', dict(packages=provenance, files={str(p): sha(p) for p in host_files},
         development={name: json.loads((ROOT / 'node_modules/@earendil-works' / name / 'package.json').read_text())['version'] for name in ('pi-coding-agent', 'pi-tui')},
         baseline=subprocess.check_output(['git', '-C', str(ROOT), 'rev-parse', 'HEAD'], text=True).strip()))
    commands = []
    results = {}
    with tempfile.TemporaryDirectory(prefix='f3_', dir='/tmp') as workspace:
        sandbox = Path(workspace)
        deny = sandbox / 'deny-network.mjs'
        # 在旧网络拒绝机制外，明确拒绝隔离目录以外的常见账号文件。
        deny.write_text(prior.DENY_NETWORK + '''
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
const roots = [fs.realpathSync(process.env.HOME), path.resolve(process.env.HOME)];
const guard = value => {
  const name = value instanceof URL ? value.pathname : String(value);
  if (/(?:^|\\/)(?:auth|credentials|oauth)(?:\\.[^/]*)?$/i.test(name)) {
    const resolved = path.resolve(name);
    if (!roots.some(root => resolved.startsWith(root + path.sep))) throw new Error('account file outside sandbox forbidden');
  }
};
for (const name of ['readFileSync', 'readFile', 'openSync', 'open']) {
  const original = fs[name];
  fs[name] = function(value, ...args) { guard(value); return original.call(this, value, ...args); };
}
for (const name of ['readFile', 'open']) {
  const original = fsp[name];
  fsp[name] = function(value, ...args) { guard(value); return original.call(this, value, ...args); };
}
syncBuiltinESMExports();
''')
        node = shutil.which('node')
        assert node
        env = dict(HOME=str(sandbox), PATH=str(Path(node).parent) + os.pathsep + os.defpath,
                   TERM='xterm-256color', LANG='en_US.UTF-8', PYTHONDONTWRITEBYTECODE='1',
                   NODE_OPTIONS=f'--import={deny}', PI_CODING_AGENT_DIR=str(sandbox / 'empty-agent'),
                   PI_PREDICTION_PROBE_KEY='isolated fixture only', PI_TELEMETRY='0')
        def run(command, sink, cwd=sandbox):
            commands.append(dict(argv=[str(x) for x in command], cwd=str(cwd), envKeys=sorted(env)))
            process = subprocess.run(command, cwd=cwd, env=env, capture_output=True, text=True, timeout=20)
            save(output / sink, dict(exit=process.returncode, stdout=process.stdout, stderr=process.stderr))
            return process
        safety = run([node, '--input-type=module', '-e', """
import assert from 'node:assert/strict';
import fs from 'node:fs'; import net from 'node:net'; import tls from 'node:tls'; import dgram from 'node:dgram';
for (const call of [() => fetch('https://invalid.example'), () => WebSocket('wss://invalid.example'),
 () => net.connect(1, '127.0.0.1'), () => tls.connect(1), () => dgram.createSocket('udp4')]) assert.throws(call, /network forbidden/);
assert.throws(() => fs.readFileSync('/forbidden-fixture/auth.json'), /outside sandbox forbidden/);
console.log(JSON.stringify({networkDeny: true, accountPathGuard: true}));
"""], 'safety-selftest.json')
        assert safety.returncode == 0
        version = run([node, cli, '--version'], 'host-version.json')
        assert version.returncode == 0 and version.stdout.strip() == '1.9.1'
        for name, extension, exercise in [('off', 'prediction-registry.ts', prior.main_case), ('on', 'prediction-registry.ts', prior.main_case),
                                          ('editor', 'prediction-editor.ts', prior.editor_case), ('ghost', 'prediction-ghost.ts', prior.ghost_case),
                                          ('ghost-race', 'prediction-ghost.ts', ghost_race_case),
                                          ('delta', 'prediction-host-delta.ts', delta_case)]:
            case = sandbox / name
            case.mkdir()
            agent = case / 'agent'
            agent.mkdir()
            (agent / 'settings.json').write_text(json.dumps(dict(quietStartup=False, showHardwareCursor=True, radiusIntroShown=True)))
            log = case / 'events.jsonl'
            current = {**env, 'HOME': str(case), 'PI_CODING_AGENT_DIR': str(agent), 'PI_PREDICTION_PROBE_LOG': str(log),
                       'PI_PREDICTION_PROBE_LEDGER': str(case / 'usage.jsonl'), 'PI_PREDICTION_PROBE_ENABLE': '1' if name == 'on' else '0'}
            extensions = ['-e', HERE / extension] if name == 'delta' else ['-e', LEGACY / 'prediction-registry.ts']
            if name in ('off', 'on'):
                extensions += ['-e', HERE / 'prediction-host-delta.ts']
            if name in ('editor', 'ghost', 'ghost-race'):
                extensions += ['-e', LEGACY / extension]
            model = 'h0-delta/local' if name == 'delta' else 'prediction-probe/local'
            command = [node, cli, '--offline', '--no-mcp', '-nc', '-ne', '--no-skills', '--no-prompt-templates',
                       *extensions, '--model', model, '--thinking', 'low', '--session-dir', case / 'sessions']
            if name in ('off', 'on'):
                command.append('FIRST_SYNTHETIC_PROMPT')
            commands.append(dict(argv=[str(x) for x in command], cwd=str(case), envKeys=sorted(current)))
            try:
                with prior.Terminal(command, case, current, log, output / f'prediction-{name}.ansi') as terminal:
                    exercise(terminal)
                    results[name] = dict(status='PASS', exit=terminal.proc.returncode)
            except Exception as error:
                results[name] = dict(status='FAIL', error=str(error))
            finally:
                if log.exists():
                    shutil.copyfile(log, output / f'prediction-{name}.jsonl')
                if (case / 'usage.jsonl').exists():
                    shutil.copyfile(case / 'usage.jsonl', output / 'prediction-usage.jsonl')
        try:
            prior.verify_isolation(sandbox / 'off', sandbox / 'on', output)
            results['registry-isolation'] = dict(status='PASS')
        except Exception as error:
            results['registry-isolation'] = dict(status='FAIL', error=str(error))
        codex = run([node, LEGACY / 'prediction-codex.mjs', host.parents[2]], 'codex-wire.json')
        results['codex-wire'] = dict(status='PASS' if codex.returncode == 0 else 'FAIL', exit=codex.returncode)
        config = sandbox / 'host-tsconfig.json'
        save(config, dict(compilerOptions=dict(noEmit=True, skipLibCheck=True, strict=True, exactOptionalPropertyTypes=True,
             noUncheckedIndexedAccess=True, noImplicitOverride=True, noUnusedLocals=True, target='es2024', module='nodenext',
             allowImportingTsExtensions=True, typeRoots=[str(ROOT / 'node_modules/@types')],
             paths={f'@earendil-works/{name}': [str(packages / name / 'dist/index.d.ts')] for name in ('pi-coding-agent', 'pi-tui', 'pi-ai')}),
             files=[str(HERE / 'prediction-host-delta.ts'), *(str(LEGACY / name) for name in ('prediction-registry.ts', 'prediction-editor.ts', 'prediction-ghost.ts'))]))
        shutil.copyfile(config, output / 'host-tsconfig.json')
        checked = run([ROOT / 'node_modules/.bin/tsc', '-p', config], 'host-targeted-typecheck.json')
        results['host-targeted-typecheck'] = dict(status='PASS' if checked.returncode == 0 else 'FAIL', exit=checked.returncode)
        save(output / 'network-preload.json', dict(sha256=sha(deny), source=deny.read_text(), scope='Node 进程级拦截，不是操作系统防火墙'))
    save(output / 'commands.json', dict(invocation=sys.argv, commands=commands))
    save(output / 'result.json', dict(results=results, manualIME='BLOCKED', resizeBeforeKey='BLOCKED', productionAllowlist=[],
         scope='只签本地公开契约；未授权真实 provider，未接生产 F3', h2F3b='BLOCKED',
         blockers=['真实中文 IME 未测', 'resize 后按键可先于宿主更新几何；旧可见证明不能可靠失效',
                   '切模型/切树/排队/编辑器接管的完整时序未覆盖']))
    print(json.dumps(results, ensure_ascii=False))
    return 0 if all(row['status'] == 'PASS' for row in results.values()) else 1


def ghost_race_case(terminal):
    terminal.event('ghost-frame', lambda e: e['width'] == 80 and not e['visible'])
    terminal.send(b'/probe-ghost')
    terminal.event('ghost-input', lambda e: e['text'] == '/probe-ghost')
    terminal.send(b'\r')
    terminal.event('ghost-frame', lambda e: e['visible'] and e['width'] == 80)
    suggestion = '请检查合成改动并重新审阅当前本地夹具'
    terminal.until(lambda _: True if suggestion.encode() in terminal.output else None, '原宽度完整候选已输出')
    before = len(terminal.log.read_text().splitlines())
    terminal.resize(28, 20)
    terminal.send(b'\x1b[C')
    key = terminal.event('ghost-input', lambda e: e['right'], after=before)
    save(terminal.target.parent / 'ghost-resize-race.json', dict(status='BLOCKED', kernelWidthBeforeRight=20,
         priorVisibleWidth=80, suggestionCells=len(suggestion) * 2, accepted=key['accepted'], draft=key['text'],
         scope='旧离线 Ghost 探针 + 真实 BandEditor；不是生产 F3',
         conclusion='立即缩窄后仍可能接受旧可见候选；不以等待 resize 重绘的用例签收本竞态'))
    if key['text']:
        before = len(terminal.log.read_text().splitlines())
        terminal.send(b'\x15')
        terminal.event('ghost-input', lambda e: e['key'] == '15' and not e['text'], after=before)
    terminal.quit()


def send_command(terminal, text):
    before = len(terminal.log.read_text().splitlines())
    terminal.send(text.encode())
    terminal.event('delta-input-after', lambda e: e['text'] == text, after=before)
    terminal.send(b'\r')


def delta_case(terminal):
    terminal.event('delta-frame', lambda e: e['width'] == 80)
    terminal.send(b'SYNTHETIC_DELTA_TURN\r')
    anchor = terminal.event('delta-turn-anchor')
    assert anchor['type'] == 'message' and anchor['role'] == 'assistant' and anchor['anchor'] == anchor['leaf'] and anchor['outcome'] == 'completed', anchor
    settled = terminal.event('delta-settled')
    delayed = terminal.event('delta-delayed-anchor')
    assert settled['idle'] and not settled['pending'] and not settled['aborted'], settled
    assert delayed['present'] and delayed['anchor'] == delayed['leaf'] == anchor['anchor'] and delayed['delayMs'] >= 150, delayed
    send_command(terminal, '/h0-hold')
    terminal.event('delta-side-aborted', lambda e: e['active'])
    send_command(terminal, '/reload')
    shutdown = terminal.event('delta-shutdown', lambda e: e['reason'] == 'reload')
    restarted = terminal.event('delta-start', lambda e: e['reason'] == 'reload')
    assert restarted['instance'] > shutdown['instance'] and restarted['active'], (shutdown, restarted)
    before = len(terminal.log.read_text().splitlines())
    send_command(terminal, '/h0-release')
    terminal.event('delta-release', lambda e: e['active'] and e['hasRelease'], after=before)
    terminal.event('delta-side-ended', lambda e: e['oldContextRejected'] and not e['active'], after=before)
    # 立即连续 resize + Right；若帧先更新，只记录为未命中竞态，不伪称覆盖。
    observations = []
    for width in (20, 80, 40, 80):
        before = len(terminal.log.read_text().splitlines())
        terminal.resize(28, width)
        terminal.send(b'\x1b[C')
        key = terminal.event('delta-input-before', lambda e: e['right'], after=before)
        frame = terminal.event('delta-frame', lambda e: e['width'] == width, after=before)
        observations.append(dict(requestedWidth=width, inputColumns=key['columns'], lastRenderedWidth=key['lastWidth'],
                                 inputAt=key['at'], resizedFrameAt=frame['at'], staleGeometry=key['columns'] != width))
    save(terminal.target.parent / 'resize-order.json', dict(status='BLOCKED', observations=observations,
         conclusion='公共 terminal.columns 可能在内核尺寸已变且 Right 到达时仍为旧值；只比对该值不能证明安全接受'))
    terminal.quit()


if __name__ == '__main__':
    raise SystemExit(main())
