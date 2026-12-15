"""准备 Ghostty + 独立 tmux 的真实中文输入法对照；不签收人工结果。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pi', type=Path, required=True)
    parser.add_argument('--evidence', type=Path, required=True)
    args = parser.parse_args()
    cli = args.pi.resolve(strict=True)
    output = args.evidence.resolve()
    output.mkdir(parents=True, exist_ok=False)
    node = shutil.which('node')
    tmux = shutil.which('tmux')
    assert node and tmux
    sandbox = Path(tempfile.mkdtemp(prefix='f3-ime-', dir='/tmp'))
    source = ROOT / 'docs/evidence/conversation-ux/f3-2026-12-11/offline-1.9.1/network-preload.json'
    preload = json.loads(source.read_text())
    assert hashlib.sha256(preload['source'].encode()).hexdigest() == preload['sha256']
    deny = sandbox / 'deny-network.mjs'
    deny.write_text(preload['source'])
    version = subprocess.check_output([node, cli, '--version'], text=True,
        env=dict(HOME=str(sandbox), PATH=os.defpath, NODE_OPTIONS=f'--import={deny}',
                 PI_CODING_AGENT_DIR=str(sandbox / 'empty-agent'), PI_TELEMETRY='0')).strip()
    assert version == '1.9.1', version
    cases = {}
    for name in ('off', 'on'):
        case = sandbox / name
        case.mkdir()
        agent = case / 'agent'
        agent.mkdir()
        (agent / 'settings.json').write_text(json.dumps(dict(radiusIntroShown=True, showHardwareCursor=True)))
        log = output / f'{name}.jsonl'
        env = dict(HOME=str(case), PATH=str(Path(node).parent) + os.pathsep + os.defpath,
                   TERM='xterm-256color', LANG='en_US.UTF-8', NODE_OPTIONS=f'--import={deny}',
                   PI_CODING_AGENT_DIR=str(agent), PI_TELEMETRY='0',
                   PI_PREDICTION_PROBE_KEY='isolated fixture only', PI_PREDICTION_PROBE_ENABLE='0',
                   PI_IME_FIXTURE_ENABLED='1' if name == 'on' else '0',
                   PI_PREDICTION_PROBE_LOG=str(log), PI_PREDICTION_PROBE_LEDGER=str(case / 'usage.jsonl'))
        command = ['env', '-i', *(f'{key}={value}' for key, value in env.items()), node, str(cli), '--offline', '--no-mcp', '-nc', '-ne',
                   '--no-skills', '--no-prompt-templates', '-e', str(ROOT / 'tests/pty/prediction-registry.ts'),
                   '-e', str(ROOT / 'tests/host/prediction-ime-observer.ts'), '--model', 'prediction-probe/local', '--thinking', 'low',
                   '--session-dir', str(case / 'sessions')]
        launcher = case / 'pi.sh'
        launcher.write_text('#!/bin/bash\nset -eu\ncd ' + shlex.quote(str(case)) + '\nexec ' + shlex.join(command) + '\n')
        socket = 'f3-ime-' + sandbox.name + '-' + name
        terminal = case / 'terminal.sh'
        terminal.write_text('#!/bin/bash\nset -eu\nexec ' + shlex.join([tmux, '-L', socket, '-f', '/dev/null', 'new-session', '-s', 'f3ime', '-x', '120', '-y', '30', '/bin/bash ' + shlex.quote(str(launcher))]) + '\n')
        cases[name] = dict(terminal=str(terminal), socket=socket, log=str(log), home=str(case), argv=command)
    manifest = dict(version=1, hostVersion=version, sandbox=str(sandbox), cases=cases,
                    productionInstall=False, realProvider=False, manualIME='NOT-RUN', nativeKeyboardInjection=False,
                    note='仅准备隔离会话，由人工在 Ghostty + tmux 操作；fixture 的 on/off 不是产品开关；不是候选包签收。')
    (output / 'profile.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps(manifest, ensure_ascii=False))


if __name__ == '__main__':
    main()
