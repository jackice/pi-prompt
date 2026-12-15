"""仅运行 Pi 1.9.1 公开编辑器合同；隔离 HOME 并拒绝网络与外部账号路径。"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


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
    prior = load(ROOT / 'tests/pty/prediction-probe.py', 'editor_prior')
    with tempfile.TemporaryDirectory(prefix='f3_editor_', dir='/tmp') as temporary:
        sandbox = Path(temporary)
        deny = sandbox / 'deny.mjs'
        deny.write_text(prior.DENY_NETWORK + r"""
import fs from 'node:fs';
import fsp from 'node:fs/promises';
globalThis.WebSocket = function() { throw new Error('network forbidden by editor probe'); };
import path from 'node:path';
const root = fs.realpathSync(process.env.HOME);
const guard = value => {
  const name = value instanceof URL ? value.pathname : String(value);
  if (/(?:^|\/)(?:auth|credentials|oauth)(?:\.[^/]*)?$/i.test(name) && !path.resolve(name).startsWith(root + path.sep))
    throw new Error('account file outside sandbox forbidden');
};
for (const name of ['readFileSync', 'readFile', 'openSync', 'open']) {
  const original = fs[name]; fs[name] = function(value, ...args) { guard(value); return original.call(this, value, ...args); };
}
for (const name of ['readFile', 'open']) {
  const original = fsp[name]; fsp[name] = function(value, ...args) { guard(value); return original.call(this, value, ...args); };
}
syncBuiltinESMExports();
""")
        node = Path(shutil.which('node')).resolve()
        log = sandbox / 'events.jsonl'
        agent = sandbox / 'agent'
        agent.mkdir()
        (agent / 'settings.json').write_text(json.dumps(dict(quietStartup=True, radiusIntroShown=True)))
        env = dict(HOME=str(sandbox), PATH=str(node.parent) + os.pathsep + os.defpath,
                   TERM='xterm-256color', LANG='en_US.UTF-8', NODE_OPTIONS=f'--import={deny}',
                   PI_CODING_AGENT_DIR=str(agent), PI_PREDICTION_PROBE_LOG=str(log), PI_TELEMETRY='0')
        command = [str(node), str(cli), '--offline', '--no-mcp', '-nc', '-ne', '--no-skills', '--no-prompt-templates',
                   '-e', str(HERE / 'composer-prediction-editor-probe.ts'), '--session-dir', str(sandbox / 'sessions')]
        result = dict(hostVersion='1.9.1', argv=command, network='Node 进程级拒绝；非 OS 防火墙', account='隔离 HOME；拒绝外部账号路径')
        try:
            safety = subprocess.run([str(node), '--input-type=module', '-e', """
import assert from 'node:assert/strict'; import fs from 'node:fs'; import net from 'node:net'; import tls from 'node:tls'; import dgram from 'node:dgram';
for (const call of [() => fetch('https://invalid.example'), () => new WebSocket('wss://invalid.example'), () => net.connect(1), () => tls.connect(1), () => dgram.createSocket('udp4')]) assert.throws(call, /network forbidden/);
assert.throws(() => fs.readFileSync('/forbidden-fixture/auth.json'), /outside sandbox forbidden/);
console.log('网络与账号路径拒绝自检通过');
"""], cwd=sandbox, env=env, capture_output=True, text=True, timeout=5)
            (output / 'safety.json').write_text(json.dumps(dict(exit=safety.returncode, stdout=safety.stdout, stderr=safety.stderr), ensure_ascii=False, indent=2) + '\n')
            assert safety.returncode == 0
            with prior.Terminal(command, sandbox, env, log, output / 'public-api.ansi') as terminal:
                terminal.event('suite-pass')
                terminal.quit()
                result.update(status='PASS', exit=terminal.proc.returncode)
        except Exception as error:
            result.update(status='FAIL', error=str(error))
        finally:
            if log.exists(): shutil.copyfile(log, output / 'public-api.jsonl')
            import hashlib
            result['sha256'] = {str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest()
                                for path in [HERE / 'composer-prediction-editor-probe.ts', Path(__file__), ROOT / 'tests/pty/prediction-probe.py',
                                             ROOT / 'src/composer/native-editor.ts', ROOT / 'src/composer/frame.ts', ROOT / 'src/prediction/draft.ts']}
            result['hostSha256'] = {str(path): hashlib.sha256(path.read_bytes()).hexdigest()
                                   for path in [cli, host / 'package.json', host / 'dist/modes/interactive/components/custom-editor.js',
                                                host.parent / 'pi-tui/dist/components/editor.js']}
            (output / 'result.json').write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
        return 0 if result['status'] == 'PASS' else 1


if __name__ == '__main__':
    raise SystemExit(main())
