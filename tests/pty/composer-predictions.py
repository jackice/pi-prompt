"""v1.2 安装候选的离线公开输入验收；不访问用户配置或真实供应商。"""
import argparse
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import shutil
import struct
import subprocess
import tempfile
import termios
import time

if not __debug__:
    raise RuntimeError('禁止跳过断言门禁（Python -O）')

HERE = Path(__file__).resolve().parent
FIXTURE = HERE.parent / 'host/composer-predictions-fixture.ts'
IDS = ['prefix-tab', 'prefix-right', 'resize-right', 'undo', 'enter', 'paste', 'completion', 'model', 'source', 'unsupported', 'off']
CANDIDATE = '继续检查合成测试结果并复核修改🙂'
DENY = """
import net from 'node:net'; import tls from 'node:tls'; import dgram from 'node:dgram';
import {syncBuiltinESMExports} from 'node:module';
const deny = () => { throw Error('离线夹具禁止网络'); };
import fs from 'node:fs'; import fsp from 'node:fs/promises'; import path from 'node:path';
const bases = [process.env.HOME, process.env.PI_CODING_AGENT_DIR].filter(Boolean);
const guard = value => {
  if (typeof value !== 'string') return;
  const full = path.resolve(value);
  if (/(?:auth|credentials|accounts|tokens)\\.(?:json|jsonl)$/i.test(full) && !bases.some(base => full.startsWith(base + path.sep))) throw Error('禁止外部账号路径');
};
for (const name of ['readFileSync', 'openSync', 'readFile', 'open']) {
  const original = fs[name]; fs[name] = function(value, ...args) { guard(value); return original.call(this, value, ...args); };
}
for (const name of ['readFile', 'open']) {
  const original = fsp[name]; fsp[name] = function(value, ...args) { guard(value); return original.call(this, value, ...args); };
}
syncBuiltinESMExports();
net.Socket.prototype.connect = deny; net.connect = net.createConnection = tls.connect = deny;
dgram.createSocket = deny; globalThis.fetch = deny; globalThis.WebSocket = deny; syncBuiltinESMExports();
"""


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def records(path):
    if not path.exists():
        return []
    # The PTY writer can still be appending the last UTF-8 JSONL record.
    return [json.loads(row) for row in path.read_bytes().split(b'\n')[:-1]]


class Terminal:
    def __init__(self, command, cwd, env, log, width):
        self.fd, slave = pty.openpty()
        self.raw = bytearray()
        self.log = log
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 28, width, 0, 0))
        self.proc = subprocess.Popen(command, stdin=slave, stdout=slave, stderr=slave, cwd=cwd, env=env, start_new_session=True)
        os.close(slave)

    def read(self):
        if select.select([self.fd], [], [], .03)[0]:
            try:
                self.raw.extend(os.read(self.fd, 65536))
            except OSError as error:
                if error.errno != errno.EIO:
                    raise

    def screen(self, predicate, label, after=0):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            self.read()
            text = re.sub(r'\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))', '', bytes(self.raw[after:]).decode(errors='replace'))
            if predicate(text):
                return text
            if self.proc.poll() is not None:
                break
        raise AssertionError('未观察到真实屏幕：' + label)
    def event(self, name, check=lambda row: True, after=0):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            self.read()
            for row in records(self.log)[after:]:
                if row['event'] == name and check(row):
                    return row
            if self.proc.poll() is not None:
                break
        raise AssertionError('未观察到公开事件或帧：' + name)

    def send(self, data):
        os.write(self.fd, data)

    def key(self, data, expected):
        offset = len(records(self.log))
        self.send(data)
        return self.event('handleInput', lambda row: row['text'] == expected, offset)

    def resize(self, width):
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack('HHHH', 28, width, 0, 0))
        self.proc.send_signal(signal.SIGWINCH)

    def quit(self):
        self.key(b'\x15', '')
        self.send(b'\x04')
        deadline = time.monotonic() + 4
        while self.proc.poll() is None and time.monotonic() < deadline:
            self.read()
        assert self.proc.wait(timeout=1) == 0, '宿主未正常退出'

    def close(self):
        if self.proc.poll() is None:
            self.proc.terminate()
        try:
            self.proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait(timeout=2)
        self.read()
        os.close(self.fd)


def exercise(t, fixture, width, enabled):
    t.event('ready')
    t.screen(lambda text: '╰─' in text or '❯' in text or '> ' in text, '实际原生输入框就绪')
    t.key('合成审阅输入'.encode(), '合成审阅输入')
    t.send(b'\r')
    t.event('public-input', lambda row: row['source'] == 'interactive' and row['text'] == '合成审阅输入')
    t.event('before_agent_start', lambda row: row['prompt'] == '合成审阅输入')
    t.event('turn_end', lambda row: row['outcome'] == 'completed')
    t.event('user-entry-identity', lambda row: row['role'] == 'user' and row['identity'] is True)
    t.event('settled')
    if fixture in ('off', 'unsupported') or not enabled:
        # 观察一个公开命令往返，且覆盖 150ms 调度窗，不靠 sleep 猜测。
        t.resize(200)
        t.key(b'\x1b[C', '')
        t.send(b'/prompt-ui status\r')
        t.screen(lambda text: 'predictions=off' in text or 'predictions=unsupported' in text, '关闭或未支持状态')
        deadline = time.monotonic() + .4
        while time.monotonic() < deadline:
            t.read()
        assert not any(row['event'] == 'prediction-request' for row in records(t.log))
        t.key(b'\x1b[C', '')
        if fixture == 'undo':
            t.key('继续'.encode(), '继续')
            for _ in range(35):
                t.key(b'\x1b[C', '继续')
        return
    t.event('prediction-request')
    t.screen(lambda text: '继续' in text, '真实灰字输出')
    if fixture in ('prefix-tab', 'prefix-right', 'undo', 'resize-right'):
        t.key('继续'.encode(), '继续')
        t.key(b'x', '继续x')
        offset = len(t.raw)
        t.key(b'\x7f', '继续')
        t.screen(lambda text: '检查' in text, '编辑后重新显示灰字', after=offset)
        if fixture == 'resize-right':
            offset = len(t.raw)
            t.resize(20 if width != 20 else 40)
            t.screen(lambda text: '检查' in text, '新宽度的灰字', after=offset)
        t.key(b'\t' if fixture == 'prefix-tab' else b'\x1b[C', CANDIDATE)
        assert sum(row['event'] == 'main-request' for row in records(t.log)) == 1
        if fixture == 'undo':
            # 同一候选、同一来源；五次预热后保留三十次公开输入局部样本。
            for _ in range(35):
                offset = len(t.raw)
                t.key(b'\x1f', '继续')
                t.screen(lambda text: '检查' in text, '撤销后重新显示灰字', after=offset)
                t.key(b'\x1b[C', CANDIDATE)
        if fixture == 'prefix-right':
            t.key(b'\x1f', '继续')
            t.key(b'\x15', '')
            t.resize(20)
            prefix = '继续'
            offset = len(t.raw)
            t.key(prefix.encode(), prefix)
            t.screen(lambda text: '检查' in text, '缩窄后仍可见的灰字', after=offset)
            t.key(b'\x1b[C', CANDIDATE)
            t.resize(width)
            t.screen(lambda text: 'local' in text or '🙂' in text, '恢复宽度后的原生正文')
    elif fixture == 'enter':
        t.key(b'x', 'x')
        t.send(b'\r')
        t.event('public-input', lambda row: row['text'] == 'x')
    elif fixture == 'paste':
        offset = len(records(t.log))
        t.send(b'\x1b[200~x\t\x1b[C\x1b[201~')
        pasted = t.event('handleInput', lambda row: row['data'].startswith('\x1b[200~'), offset)
        assert pasted['text'].startswith('x') and pasted['text'] != CANDIDATE
    elif fixture == 'completion':
        t.key(b'/', '/')
        t.screen(lambda text: ('settings' in text and 'model' in text) or '/prompt-ui' in text or '/fixture' in text, '原生补全菜单')
        offset = len(records(t.log))
        t.send(b'\t')
        t.event('handleInput', lambda row: row['text'] != CANDIDATE, offset)
    elif fixture in ('model', 'source'):
        if fixture == 'model':
            t.send(b'/fixture-model\r')
            t.event('model-changed')
        else:
            t.key(b'x', 'x')
            offset = len(records(t.log))
            t.send(b'\r')
            t.event('public-input', lambda row: row['text'] == 'x')
            t.event('settled', after=offset)
        t.key(b'\x1b[C', '')
    assert sum(row['event'] == 'prediction-request' for row in records(t.log)) == 1
    if fixture not in ('enter', 'source'):
        assert sum(row['event'] == 'main-request' for row in records(t.log)) == 1, '接受或编辑不得自动提交'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('pi', 'prompt-entry', 'profile', 'evidence'):
        parser.add_argument('--' + name, required=True, type=Path)
    args = parser.parse_args()
    profile = json.loads(args.profile.read_text())
    assert profile.get('version') == 1 and profile.get('hostVersion') == '1.9.1'
    assert profile.get('preset') in ('band', 'borderless')
    assert profile.get('loopbackOnly') is True and type(profile.get('enabled')) is bool
    assert profile.get('viewport') == [20, 40, 80, 120, 200]
    assert profile.get('fixtureIds') == IDS, '不允许跳过硬门禁'
    assert set(profile) == {'version', 'hostVersion', 'preset', 'viewport', 'fixtureIds', 'enabled', 'loopbackOnly'}, '禁止外部 provider 或隐藏覆盖参数'
    entry = args.prompt_entry.resolve(strict=True)
    root = entry.parent
    assert entry.name == 'index.ts' and root.name == 'pi-prompt' and root.parent.name == '@jackice' and root.parent.parent.name == 'node_modules', '必须使用真实安装包默认入口'
    package = json.loads((root / 'package.json').read_text())
    assert package['name'] == '@jackice/pi-prompt' and package['pi']['extensions'] == ['./index.ts']
    assert (root / 'src/integration/pi.ts').is_file()
    assert not (root / 'src/integration/pi.ts').is_symlink()
    assert not root.is_symlink() and all(not path.is_symlink() for path in root.rglob('*')), '候选不允许源码软链'
    output = args.evidence.resolve()
    output.mkdir(parents=True, exist_ok=False)
    report = {'contract': 'v1.2', 'packageVersion': package['version'], 'sha256': {str(path.relative_to(root)): sha(path) for path in (entry, root / 'package.json', root / 'src/integration/pi.ts', root / 'src/prediction/usage.ts')}, 'fixtureSha256': sha(FIXTURE), 'profile': profile, 'cases': []}
    report['sourceSha256'] = {str(path.relative_to(root)): sha(path) for path in sorted((root / 'src').rglob('*.ts'))}
    report['hostCliSha256'] = sha(args.pi.resolve(strict=True))
    report['runnerSha256'] = sha(Path(__file__))
    (output / 'profile.json').write_text(json.dumps(profile, ensure_ascii=False, indent=2) + '\n')
    node = shutil.which('node')
    assert node, '缺少 Node'
    try:
        with tempfile.TemporaryDirectory(prefix='composer-v12-', dir='/tmp') as directory:
            sandbox = Path(directory).resolve()
            deny = sandbox / 'deny.mjs'
            deny.write_text(DENY)
            base_env = {'PATH': os.environ.get('PATH', os.defpath), 'TERM': 'xterm-256color', 'LANG': 'en_US.UTF-8', 'NODE_OPTIONS': '--import=' + str(deny)}
            version = subprocess.check_output([node, str(args.pi.resolve(strict=True)), '--version'], cwd=sandbox, env={**base_env, 'HOME': str(sandbox)}, text=True, timeout=8).strip()
            assert version == '1.9.1', '宿主版本不匹配'
            report['hostVersion'] = version
            for width in profile['viewport']:
                for fixture in IDS:
                    name = f'{width}-{fixture}'
                    case = sandbox / name
                    case.mkdir()
                    for part in ('home', 'agent', 'sessions', 'cwd'):
                        (case / part).mkdir()
                    enabled = profile['enabled'] and fixture != 'off'
                    (case / 'agent/pi-prompt.json').write_text(json.dumps({'shape': profile['preset'], 'composerPredictions': {'enabled': enabled}, 'sessionTitle': {'autoName': False}}))
                    (case / 'agent/settings.json').write_text(json.dumps({'quietStartup': True, 'radiusIntroShown': True}))
                    log = case / 'events.jsonl'
                    env = {**base_env, 'HOME': str(case / 'home'), 'PI_CODING_AGENT_DIR': str(case / 'agent'), 'COMPOSER_FIXTURE_PACKAGE': str(root), 'COMPOSER_FIXTURE_PROFILE': str(args.profile.resolve()), 'COMPOSER_FIXTURE_ID': fixture, 'COMPOSER_FIXTURE_LOG': str(log)}
                    command = [node, str(args.pi.resolve()), '--offline', '--no-mcp', '-nc', '-ne', '--no-skills', '--no-prompt-templates', '-e', str(FIXTURE), '--model', 'composer-local/local', '--session-dir', str(case / 'sessions')]
                    t = Terminal(command, case / 'cwd', env, log, width)
                    status = 'FAIL'
                    try:
                        exercise(t, fixture, width, enabled)
                        t.quit()
                        status = 'PASS'
                    finally:
                        t.close()
                        raw = bytes(t.raw).replace(str(sandbox).encode(), b'<SANDBOX>')
                        (output / (name + '.ansi')).write_bytes(raw)
                        (output / (name + '.screen.txt')).write_text(re.sub(r'\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))', '', raw.decode(errors='replace')))
                        if log.exists():
                            (output / (name + '.jsonl')).write_bytes(log.read_bytes())
                        for ledger in (case / 'agent/pi-prompt/prediction-usage').glob('*.jsonl'):
                            content = ledger.read_text()
                            assert CANDIDATE not in content and '合成审阅输入' not in content
                            (output / (name + '-usage.jsonl')).write_text(content)
                        assert raw, '缺少 ANSI 捕获'
                        report['cases'].append({'id': name, 'status': status, 'hostExit': t.proc.returncode})
    finally:
        report['evidenceSha256'] = {path.name: sha(path) for path in output.iterdir() if path.is_file()}
        (output / 'result.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
