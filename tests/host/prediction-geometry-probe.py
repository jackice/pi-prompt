"""仅验证公开 Node 构造 API 的 PTY 几何、资源和局部 BandEditor 接受门禁。"""
import argparse
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def save(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_prior():
    spec = importlib.util.spec_from_file_location('geometry_prior', ROOT / 'tests/pty/prediction-probe.py')
    prior = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(prior)
    return prior


def ioctl_then_right(terminal, rows, columns):
    # 同一父进程调用序列：先完成内核 ioctl，再马上写 Right；不等待 SIGWINCH 或重绘。
    started = time.perf_counter_ns()
    fcntl.ioctl(terminal.master, termios.TIOCSWINSZ, struct.pack('HHHH', rows, columns, 0, 0))
    actual = struct.unpack('HHHH', fcntl.ioctl(terminal.master, termios.TIOCGWINSZ, bytes(8)))[:2]
    assert actual == (rows, columns)
    os.write(terminal.master, b'\x1b[C')
    written = time.perf_counter_ns()
    # 独立会话 PTY 不一定自动投递 SIGWINCH；在键入后显式通知，覆盖最坏顺序。
    terminal.proc.send_signal(signal.SIGWINCH)
    return dict(kernelRows=actual[0], kernelColumns=actual[1], ioctlToWriteNs=written - started)


def editor_case(terminal):
    observations = []
    terminal.event('geometry-frame', lambda e: e['width'] == 80)

    def offer():
        output_start = len(terminal.output)
        before = len(terminal.log.read_text().splitlines())
        terminal.send(b'/geometry-offer')
        terminal.event('geometry-input', lambda e: e['text'] == '/geometry-offer', after=before)
        terminal.send(b'\r')
        terminal.event('geometry-frame', lambda e: e['visible'] and e['width'] == 80, after=before)
        terminal.until(lambda _: True if '请检查合成改动并重新审阅当前本地夹具'.encode() in terminal.output[output_start:] else None, '本轮完整候选原始输出')

    for index in range(36):
        offer()
        before = len(terminal.log.read_text().splitlines())
        rows, columns = (12, 80) if index % 4 == 3 else (28, 20)
        kernel = ioctl_then_right(terminal, rows, columns)
        key = terminal.event('geometry-input', lambda e: e['right'], after=before)
        assert not key['accepted'] and not key['text'], key
        assert key.get('dimensions') in (None, [columns, rows]), key
        observations.append(dict(index=index, phase='shrink-before-right', **kernel, input=key))
        terminal.event('geometry-frame', lambda e: e['width'] == columns and e['height'] == rows, after=before)

        before = len(terminal.log.read_text().splitlines())
        kernel = ioctl_then_right(terminal, 28, 80)
        restored = terminal.event('geometry-input', lambda e: e['right'], after=before)
        assert not restored['accepted'] and not restored['text'], restored
        observations.append(dict(index=index, phase='restore-before-new-proof', **kernel, input=restored))
        terminal.event('geometry-frame', lambda e: e['width'] == 80 and e['height'] == 28, after=before)

        offer()
        before = len(terminal.log.read_text().splitlines())
        terminal.send(b'\x1b[C')
        accepted = terminal.event('geometry-input', lambda e: e['right'], after=before)
        assert accepted['accepted'] and accepted['text'] == '请检查合成改动并重新审阅当前本地夹具', accepted
        before = len(terminal.log.read_text().splitlines())
        terminal.send(b'\x1b[C')
        repeated = terminal.event('geometry-input', lambda e: e['right'], after=before)
        assert not repeated['accepted'] and repeated['text'] == accepted['text'], repeated
        before = len(terminal.log.read_text().splitlines())
        terminal.send(b'\x15')
        terminal.event('geometry-input', lambda e: not e['text'], after=before)
    stale = [e for e in observations if e['phase'] == 'shrink-before-right' and
             e['input']['cached'] != [e['kernelColumns'], e['kernelRows']] and e['input'].get('proof')]
    assert stale, '未实际命中按键早于宿主尺寸刷新，不签本次竞态'
    save(terminal.target.parent / 'resize-observations.json', dict(status='PASS', staleCacheHits=len(stale), observations=observations))
    terminal.quit()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pi', type=Path, required=True)
    parser.add_argument('--evidence', type=Path, required=True)
    args = parser.parse_args()
    output = args.evidence.resolve()
    output.mkdir(parents=True, exist_ok=False)
    cli = args.pi.resolve(strict=True)
    host = cli.parents[2]
    assert json.loads((host / 'package.json').read_text())['version'] == '1.9.1'
    node = Path(shutil.which('node')).resolve()
    prior = load_prior()
    commands, results = [], {}
    sources = [*HERE.glob('prediction-geometry-*'), ROOT / 'tests/pty/prediction-probe.py',
               ROOT / 'tests/pty/prediction-registry.ts', ROOT / 'src/composer/native-editor.ts', ROOT / 'src/composer/frame.ts']
    save(output / 'source-hashes.json', {str(path.relative_to(ROOT)): sha(path) for path in sources if path.is_file()})
    save(output / 'runtime.json', dict(node=str(node), nodeSha256=sha(node), cli=str(cli), cliSha256=sha(cli),
         hostVersion='1.9.1', platform=sys.platform, terminalSha256=sha(host.parent / 'pi-tui/dist/terminal.js')))
    with tempfile.TemporaryDirectory(prefix='f3_geometry_', dir='/tmp') as temporary:
        sandbox = Path(temporary)
        deny = sandbox / 'deny.mjs'
        deny.write_text(prior.DENY_NETWORK + '''
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
globalThis.WebSocket = function() { throw new Error('network forbidden by geometry probe'); };
const root = fs.realpathSync(process.env.HOME);
const guard = value => {
  const name = value instanceof URL ? value.pathname : String(value);
  if (/(?:^|\\/)(?:auth|credentials|oauth)(?:\\.[^/]*)?$/i.test(name)) {
    const resolved = path.resolve(name);
    if (!resolved.startsWith(root + path.sep) && !resolved.startsWith(path.resolve(process.env.HOME) + path.sep))
      throw new Error('account file outside sandbox forbidden');
  }
};
for (const name of ['readFileSync', 'readFile', 'openSync', 'open']) {
  const original = fs[name]; fs[name] = function(value, ...args) { guard(value); return original.call(this, value, ...args); };
}
for (const name of ['readFile', 'open']) {
  const original = fsp[name]; fsp[name] = function(value, ...args) { guard(value); return original.call(this, value, ...args); };
}
syncBuiltinESMExports();
''')
        env = dict(HOME=str(sandbox), PATH=str(node.parent) + os.pathsep + os.defpath, TERM='xterm-256color',
                   LANG='en_US.UTF-8', PYTHONDONTWRITEBYTECODE='1', NODE_OPTIONS=f'--import={deny}',
                   PI_CODING_AGENT_DIR=str(sandbox / 'empty-agent'), PI_PREDICTION_PROBE_KEY='isolated fixture only', PI_TELEMETRY='0')

        def run(command, name):
            commands.append(dict(argv=[str(x) for x in command], cwd=str(sandbox), envKeys=sorted(env)))
            process = subprocess.run(command, cwd=sandbox, env=env, capture_output=True, text=True, timeout=20)
            save(output / name, dict(exit=process.returncode, stdout=process.stdout, stderr=process.stderr))
            return process

        safety = run([node, '--input-type=module', '-e', """
import assert from 'node:assert/strict'; import fs from 'node:fs'; import net from 'node:net'; import tls from 'node:tls'; import dgram from 'node:dgram';
for (const call of [() => fetch('https://invalid.example'), () => new WebSocket('wss://invalid.example'), () => net.connect(1), () => tls.connect(1), () => dgram.createSocket('udp4')]) assert.throws(call, /network forbidden/);
assert.throws(() => fs.readFileSync('/forbidden-fixture/auth.json'), /outside sandbox forbidden/);
console.log(JSON.stringify({networkDeny:true,accountPathGuard:true}));
"""], 'safety-selftest.json')
        assert safety.returncode == 0
        save(output / 'network-preload.json', dict(source=deny.read_text(), sha256=sha(deny), scope='Node 进程级拒绝，不是 OS 防火墙'))
        for name in ('resource', 'editor'):
            case = sandbox / name
            case.mkdir()
            agent = case / 'agent'
            agent.mkdir()
            save(agent / 'settings.json', dict(quietStartup=False, showHardwareCursor=True, radiusIntroShown=True))
            log = case / 'events.jsonl'
            current = {**env, 'HOME': str(case), 'PI_CODING_AGENT_DIR': str(agent), 'PI_PREDICTION_PROBE_LOG': str(log)}
            command = [node, HERE / 'prediction-geometry-resource.mjs'] if name == 'resource' else [
                node, cli, '--offline', '--no-mcp', '-nc', '-ne', '--no-skills', '--no-prompt-templates',
                '-e', ROOT / 'tests/pty/prediction-registry.ts', '-e', HERE / 'prediction-geometry-editor.ts',
                '--model', 'prediction-probe/local', '--thinking', 'low', '--session-dir', case / 'sessions']
            commands.append(dict(argv=[str(x) for x in command], cwd=str(case), envKeys=sorted(current)))
            started = time.monotonic()
            try:
                with prior.Terminal(command, case, current, log, output / f'{name}.ansi') as terminal:
                    if name == 'resource':
                        terminal.event('resource-ready')
                        kernel = ioctl_then_right(terminal, 28, 20)
                        result = terminal.event('resource-result')
                        assert terminal.proc.wait(timeout=2) == 0
                        assert b'GEOMETRY_STDOUT_STILL_WRITABLE' in terminal.output
                        save(output / 'resource-result.json', dict(**result, kernel=kernel))
                    else:
                        editor_case(terminal)
                    results[name] = dict(status='PASS', exit=terminal.proc.returncode, elapsedSeconds=time.monotonic() - started)
            except Exception as error:
                results[name] = dict(status='FAIL', error=str(error), elapsedSeconds=time.monotonic() - started)
            finally:
                if log.exists():
                    shutil.copyfile(log, output / f'{name}.jsonl')
        config = sandbox / 'geometry-tsconfig.json'
        save(config, dict(compilerOptions=dict(noEmit=True, strict=True, skipLibCheck=True, exactOptionalPropertyTypes=True,
             noUncheckedIndexedAccess=True, noImplicitOverride=True, noUnusedLocals=True, target='es2024', module='nodenext',
             allowImportingTsExtensions=True, typeRoots=[str(ROOT / 'node_modules/@types')],
             paths={f'@earendil-works/{name}': [str(host.parent / name / 'dist/index.d.ts')] for name in ('pi-coding-agent', 'pi-tui', 'pi-ai')}),
             files=[str(HERE / 'prediction-geometry-editor.ts'), str(HERE / 'prediction-geometry-query.ts')]))
        shutil.copyfile(config, output / 'geometry-tsconfig.json')
        checked = run([ROOT / 'node_modules/.bin/tsc', '-p', config], 'targeted-typecheck.json')
        results['typecheck'] = dict(status='PASS' if checked.returncode == 0 else 'FAIL', exit=checked.returncode)
    save(output / 'commands.json', dict(invocation=sys.argv, commands=commands))
    save(output / 'result.json', dict(results=results, scope='仅本地 Node 25.9.0 / Pi 1.9.1 的几何子门禁；不签 IME、生产接线、支持组合或发布'))
    print(json.dumps(results, ensure_ascii=False))
    return 0 if all(row['status'] == 'PASS' for row in results.values()) else 1


if __name__ == '__main__':
    raise SystemExit(main())
