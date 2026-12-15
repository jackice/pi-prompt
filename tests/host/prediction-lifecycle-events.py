"""隔离 Pi 1.9.1 真实 PTY 生命周期补证；仅本地确定性 provider。"""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent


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
    cli = args.pi.resolve(strict=True)
    host = cli.parents[2]
    assert json.loads((host / 'package.json').read_text())['version'] == '1.9.1'
    out = args.evidence.resolve()
    out.mkdir(parents=True, exist_ok=False)
    prior = load(ROOT / 'tests/pty/prediction-probe.py', 'prior')
    save = lambda name, value: (out / name).write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')
    results = {}
    with tempfile.TemporaryDirectory(prefix='f3-lifecycle-') as tmp:
        root = Path(tmp)
        agent = root / 'agent'
        agent.mkdir()
        (agent / 'settings.json').write_text(json.dumps(dict(quietStartup=False, radiusIntroShown=True)))
        deny = root / 'deny.mjs'
        # 延用已有网络拒绝 plumbing；隔离 HOME 且不继承任何认证环境。
        # 复用已审阅 delta 的网络与账号路径拒绝；不执行旧探针 main。
        deny.write_text(json.loads((ROOT / 'docs/evidence/conversation-ux/f3-2026-12-11/offline-1.9.1/network-preload.json').read_text())['source'])
        node = shutil.which('node')
        env = dict(HOME=str(root), PATH=str(Path(node).parent) + os.pathsep + os.defpath, TERM='xterm-256color', LANG='en_US.UTF-8', NODE_OPTIONS=f'--import={deny}', PI_CODING_AGENT_DIR=str(agent), PI_PREDICTION_PROBE_KEY='isolated fixture only', PI_PREDICTION_PROBE_LOG=str(root / 'events.jsonl'), PI_TELEMETRY='0')
        safety = subprocess.run([node, '--input-type=module', '-e', "import assert from 'node:assert/strict'; import net from 'node:net'; import fs from 'node:fs'; assert.throws(()=>fetch('https://invalid.example'), /network forbidden/); assert.throws(()=>net.connect(1), /network forbidden/); assert.throws(()=>fs.readFileSync('/forbidden-fixture/auth.json'), /outside sandbox forbidden/); console.log('network denied; account path guarded');"], env=env, cwd=root, capture_output=True, text=True, timeout=5)
        assert safety.returncode == 0
        save('safety.json', dict(exit=safety.returncode, stdout=safety.stdout, envKeys=sorted(env), scope='Node 进程网络拦截；非 OS 防火墙'))
        cmd = [node, str(cli), '--offline', '--no-mcp', '-nc', '-ne', '--no-skills', '--no-prompt-templates', '-e', str(HERE / 'prediction-lifecycle-events.ts'), '--model', 'lifecycle/a', '--thinking', 'low', '--session-dir', str(root / 'sessions')]
        save('command.json', dict(argv=cmd, hostVersion='1.9.1', hostPath=str(host)))
        log = root / 'events.jsonl'
        try:
            with prior.Terminal(cmd, root, env, log, out / 'lifecycle.ansi') as t:
                t.event('frame')
                def command(name):
                    start = len(prior.records(log))
                    t.send(b'\x15')
                    t.event('input-after', lambda e: e['text'] == '', after=start)
                    t.send(('/' + name).encode())
                    t.event('input-after', lambda e: e['text'] == '/' + name, after=start)
                    t.send(b'\r')
                    return start
                t.send('合成首轮\r'.encode())
                t.event('agent_settled')
                for cmdname, event in [('lc-model', 'model_select'), ('lc-effort', 'thinking_level_select'), ('lc-tree', 'session_tree'), ('lc-fork', 'fork-return'), ('lc-new', 'new-return')]:
                    start = command(cmdname)
                    t.event(event, after=start)
                    results[cmdname] = 'PASS'
                start = command('lc-overlay')
                t.event('overlay-frame', after=start)
                t.send(b'x')
                t.event('overlay-after', after=start)
                results['overlay'] = 'PASS'
                start = command('lc-queue')
                t.event('provider', lambda e: e['hold'], after=start)
                t.send('合成排队消息\r'.encode())
                t.event('input-after', lambda e: e['text'] == '合成排队消息', after=start)
                command('lc-release')
                t.event('released', after=start)
                t.until(lambda es: True if len([e for e in es[start:] if e['event'] == 'provider']) >= 2 and any(e['event'] == 'agent_settled' for e in es[start:]) else None, 'queued continuation')
                results['queue'] = 'PASS'
                start = command('lc-text')
                t.event('setText-before', lambda e: e['text'] == '宿主草稿', after=start)
                t.event('frame', lambda e: e['text'] == '宿主草稿', after=start)
                t.send(b'\x15')
                t.event('input-after', lambda e: e['text'] == '', after=start)
                results['setText-queued-render'] = 'PASS'
                start = command('lc-owner')
                t.event('owner-after', after=start)
                t.quit()
                results['owner'] = 'PASS'
                events = prior.records(log)
                def index(name):
                    return next(i for i, e in enumerate(events) if e['event'] == name)
                assert index('model_select') < index('model-return')
                assert index('thinking_level_select') < index('effort-return')
                assert index('tree-call') < index('session_before_tree') < index('session_tree') < index('tree-return')
                assert index('fork-call') < index('session_before_fork') < index('fork-return')
                assert index('new-call') < index('session_before_switch') < index('new-return')
                tree = events[index('session_tree')]
                assert tree['detail']['oldLeafId'] != tree['detail']['newLeafId']
                queued = events[index('released'):]
                turns = [e for e in queued if e['event'] == 'turn_end']
                assert len(turns) == 2 and turns[0]['pending'] and not turns[1]['pending']
                assert len([e for e in queued if e['event'] == 'agent_settled']) == 1
                text = next(e for e in events if e['event'] == 'setText-before' and e['text'] == '宿主草稿')
                assert text['at'] < events[index('text-return')]['at']
                assert any(e['event'] == 'frame' and e.get('text') == '宿主草稿' and e['at'] > text['at'] for e in events)
                assert not any(e['event'] == 'frame' and e['at'] > events[index('owner-after')]['at'] for e in events)
                results['ordering-anchor-assertions'] = 'PASS'
        except Exception as error:
            results['failure'] = str(error)
        if log.exists():
            shutil.copyfile(log, out / 'events.jsonl')
        save('network-preload.json', dict(source=deny.read_text(), sha256=hashlib.sha256(deny.read_bytes()).hexdigest()))
    save('result.json', dict(results=results, h2F3b='BLOCKED', windowFocus='BLOCKED：editor.focused 不代表系统窗口焦点；本探针不模拟系统焦点事件', productionAllowlist=[]))
    save('source-hashes.json', {str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest() for p in [Path(__file__), HERE / 'prediction-lifecycle-events.ts']})
    print(json.dumps(results, ensure_ascii=False))
    return int('failure' in results)


if __name__ == '__main__':
    raise SystemExit(main())
