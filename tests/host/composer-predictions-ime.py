"""准备实际安装候选的 off/on/late 人工IME会话；不注入键盘，不访问真实模型。"""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import tarfile
import tempfile

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('composer_pty', HERE.parent / 'pty/composer-predictions.py')
pty = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pty)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--evidence', type=Path, required=True)
    parser.add_argument('--candidate-identity', type=Path)
    parser.add_argument('--candidate-archive', type=Path)
    args = parser.parse_args()
    output = args.evidence.resolve()
    output.mkdir(parents=True, exist_ok=False)
    assert bool(args.candidate_identity) == bool(args.candidate_archive), '新候选身份与归档必须同时指定'
    identity_path = (args.candidate_identity or HERE.parents[1] / 'docs/evidence/conversation-ux/f3-v1.2/candidate/identity.json').resolve(strict=True)
    identity = json.loads(identity_path.read_text())
    installed = Path(identity['installedRoot']).resolve(strict=True)
    archive = (args.candidate_archive or identity_path.parent / 'jackice-pi-prompt-0.4.3.tgz').resolve(strict=True)
    assert pty.sha(archive) == identity['tarballSha256']
    assert installed.name == 'pi-prompt' and installed.parent.name == '@jackice' and installed.parent.parent.name == 'node_modules'
    with tarfile.open(archive, 'r:gz') as packed:
        for member in packed.getmembers():
            if not member.isfile():
                continue
            relative = Path(member.name).relative_to('package')
            assert '..' not in relative.parts
            stream = packed.extractfile(member)
            assert stream is not None
            with stream:
                assert (installed / relative).read_bytes() == stream.read(), str(relative)
    source_hashes = identity.get('sourceSha256')
    if source_hashes is None:
        source_hashes = json.loads((identity_path.parent.parent / 'pty/final-band/result.json').read_text())['sourceSha256']
    for relative, sha in source_hashes.items():
        assert pty.sha(installed / relative) == sha
    sandbox = Path(tempfile.mkdtemp(prefix='composer-ime-', dir='/tmp')).resolve()
    deny = sandbox / 'deny.mjs'
    deny.write_text(pty.DENY)
    node = shutil.which('node')
    tmux = shutil.which('tmux')
    assert node and tmux
    cli = '/Users/jackice/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
    check_env = dict(HOME=str(sandbox), PI_CODING_AGENT_DIR=str(sandbox), PATH=os.defpath, NODE_OPTIONS='--import=' + str(deny))
    check = "import fs from 'node:fs'; import net from 'node:net'; let n=0; for(const f of [()=>fs.readFileSync('/outside/auth.json'),()=>net.connect(1),()=>fetch('https://example.invalid')]) {try{f()}catch{n++}} if(n!==3)process.exit(1)"
    subprocess.run([node, '--input-type=module', '-e', check], env=check_env, check=True, timeout=5)
    assert subprocess.check_output([node, cli, '--version'], env=check_env, text=True, timeout=5).strip() == '1.9.1'
    cases = {}
    for mode in ('off', 'on', 'late'):
        case = sandbox / mode
        case.mkdir()
        for part in ('home', 'agent', 'sessions', 'cwd'):
            (case / part).mkdir()
        (case / 'agent/settings.json').write_text(json.dumps({'quietStartup': True, 'radiusIntroShown': True}))
        (case / 'agent/pi-prompt.json').write_text(json.dumps({'shape': 'band', 'composerPredictions': {'enabled': mode != 'off'}, 'sessionTitle': {'autoName': False}, 'conversationTimer': {'enabled': False}}))
        log = output / (mode + '.jsonl')
        profile = case / 'profile.json'
        profile.write_text(json.dumps({'mode': mode, 'hostVersion': '1.9.1', 'agentDir': str(case / 'agent'), 'log': str(log)}))
        env = dict(HOME=str(case / 'home'), PI_CODING_AGENT_DIR=str(case / 'agent'), PATH=str(Path(node).parent) + os.pathsep + os.defpath,
                   TERM='xterm-256color', LANG='en_US.UTF-8', NODE_OPTIONS='--import=' + str(deny), COMPOSER_IME_PACKAGE=str(installed), COMPOSER_IME_PROFILE=str(profile))
        command = ['env', '-i', *(key + '=' + value for key, value in env.items()), node, cli, '--offline', '--no-mcp', '-nc', '-ne', '--no-skills', '--no-prompt-templates', '-e', str(HERE / 'composer-predictions-ime.ts'), '--model', 'ime-local/local', '--session-dir', str(case / 'sessions')]
        socket = 'composer-ime-' + sandbox.name + '-' + mode
        launcher = case / 'launch.sh'
        launcher.write_text('#!/bin/bash\nset -eu\ncd ' + shlex.quote(str(case / 'cwd')) + '\nexec ' + shlex.join([tmux, '-L', socket, '-f', '/dev/null', 'new-session', '-s', 'ime', shlex.join(command)]) + '\n')
        subprocess.run(['/bin/bash', '-n', str(launcher)], check=True, timeout=5)
        cases[mode] = dict(launcher=str(launcher), socket=socket, log=str(log), profile=str(profile))
    report = dict(candidateSha256=identity['tarballSha256'], sandbox=str(sandbox), cases=cases, keyboardInjection=False, realProviders=False, manualIME='AWAITING-USER',
                  fixtureSha256=pty.sha(HERE / 'composer-predictions-ime.ts'), preparerSha256=pty.sha(Path(__file__)), guardSelftest=True)
    (output / 'profile.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps(report, ensure_ascii=False))


if __name__ == '__main__':
    main()
