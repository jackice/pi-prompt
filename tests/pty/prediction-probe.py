"""Run local F3 spikes; Pi itself gets an isolated HOME and network-denying preload."""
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
import shutil
import signal
import statistics
import struct
import subprocess
import tempfile
import termios
import time

HERE = Path(__file__).resolve().parent

# The custom provider is in-process and the Codex fixture supplies its own never-network fetch.
DENY_NETWORK = '''
import net from 'node:net';
import tls from 'node:tls';
import { syncBuiltinESMExports } from 'node:module';
import datagram from 'node:dgram';
const deny = () => { throw new Error('network forbidden by prediction probe'); };
net.Socket.prototype.connect = deny;
net.connect = net.createConnection = tls.connect = deny;
globalThis.fetch = deny;
globalThis.WebSocket = deny;
datagram.createSocket = deny;
syncBuiltinESMExports();
'''


def records(path):
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line]


class Terminal:
    def __init__(self, cmd, root, env, log, target):
        self.master, slave = pty.openpty()
        self.output = bytearray()
        self.log = log
        self.target = target
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 28, 80, 0, 0))
        self.proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, cwd=root, env=env, start_new_session=True)
        os.close(slave)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        if self.proc.poll() is None:
            self.proc.terminate()
        end = time.monotonic() + 2
        while self.proc.poll() is None and time.monotonic() < end:
            self.read()
        if self.proc.poll() is None:
            self.proc.kill()
        self.proc.wait(timeout=1)
        self.read()
        os.close(self.master)
        # Keep raw ANSI. Replace sandbox paths including fragments clipped by the narrow footer.
        raw = re.sub(rb'(?:/private)?/tmp/f3-[a-z0-9_]*', b'<SANDBOX>', self.output)
        self.target.write_bytes(raw)

    def read(self):
        if select.select([self.master], [], [], 0.03)[0]:
            try:
                self.output.extend(os.read(self.master, 65536))
            except OSError as error:
                if error.errno != errno.EIO:
                    raise

    def until(self, predicate, label):
        finish = time.monotonic() + 5
        while time.monotonic() < finish:
            self.read()
            events = records(self.log)
            failure = next((e for e in events if e['event'] == 'suite-fail'), None)
            if failure:
                raise AssertionError(failure)
            value = predicate(events)
            if value is not None:
                return value
            if self.proc.poll() is not None:
                break
        raise AssertionError((label, events[-8:], self.output[-4000:].decode(errors='replace')))

    def event(self, name, predicate=lambda _: True, after=0):
        return self.until(lambda es: next((e for e in es[after:] if e['event'] == name and predicate(e)), None), name)

    def send(self, data):
        os.write(self.master, data)

    def resize(self, rows, cols):
        fcntl.ioctl(self.master, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
        self.proc.send_signal(signal.SIGWINCH)

    def quit(self):
        self.send(b'\x04')
        end = time.monotonic() + 4
        while self.proc.poll() is None and time.monotonic() < end:
            self.read()
        assert self.proc.wait(timeout=1) == 0


def main_case(terminal):
    if terminal.target.name == 'prediction-on.ansi':
        terminal.event('late-slot', lambda e: e['activePredictions'] == 1 and not e['terminalSeen'])
        terminal.send(b'R')
        terminal.event('late-native-input', lambda e: e['text'] == 'R' and e['activePredictions'] == 1)
        terminal.send(b'\x15')
        terminal.event('late-native-input', lambda e: e['text'] == '' and e['activePredictions'] == 1)
    terminal.event('suite-pass')
    terminal.send(b'SECOND_SYNTHETIC_PROMPT')
    terminal.until(lambda _: True if b'SECOND_SYNTHETIC_PROMPT' in terminal.output else None, 'second draft rendered')
    terminal.send(b'\r')
    terminal.event('agent-settled', after=next(i for i, e in enumerate(records(terminal.log)) if e['event'] == 'suite-pass') + 1)
    terminal.quit()


def editor_case(terminal):
    def key(data, expected, *, right=False, repeat=False, cursor=None):
        before = len(records(terminal.log))
        terminal.send(data)
        event = terminal.event('input', lambda e: e['data'] == data.hex(), after=before)
        assert (event['text'], event['right'], event['repeat']) == (expected, right, repeat), event
        if cursor is not None:
            assert event['cursor']['col'] == cursor, event
        return event

    def type_text(text):
        before = len(records(terminal.log))
        terminal.send(text.encode())
        return terminal.event('input', lambda e: e['text'] == text, after=before)

    for index, width in enumerate((80, 20, 40, 80)):
        since = len(records(terminal.log)) if index else 0
        if index:
            terminal.resize(28, width)
        empty = terminal.event('frame', lambda e: e['width'] == width and e['focused'] and e['text'] == '', after=since)
        assert empty['mapping'] == ['heading', 'status', 'input'], empty
        assert len(empty['rowWidths']) == 3 and max(empty['rowWidths']) == width, empty
        assert empty['cursorMarkers'] == [{'y': 2, 'column': 2, 'count': 1}], empty
    key(b'\x1b[C', '', right=True, cursor=0)
    key(b'\x1bOC', '', right=True, cursor=0)
    key(b'\x1b[1;1:2C', '', right=True, repeat=True, cursor=0)
    key(b'\x1b[1;2C', '', cursor=0)
    key(b'\x1b[57418;1u', '', right=True, cursor=0)
    release_boundary = len(records(terminal.log))
    terminal.send(b'\x1b[1;1:3C\x1b[C')
    terminal.event('input', lambda e: e['data'] == '1b5b43', after=release_boundary)
    assert all(not e.get('release') for e in records(terminal.log)[release_boundary:])
    start = len(records(terminal.log))
    terminal.send(b'\x1b[C' * 35)

    def right_samples(events):
        inputs = [e for e in events[start:] if e['event'] == 'input']
        return inputs if len(inputs) >= 35 else None

    inputs = terminal.until(right_samples, '35 empty native rights')
    assert len(inputs) == 35 and all(e['right'] and e['text'] == '' and e['cursor']['col'] == 0 for e in inputs)
    samples = [e['nativeHandlerMs'] for e in inputs[5:]]
    timing = {'scope': 'BandEditor.handleInput including native key matching, excludes PTY/logging/render',
              'warmup': 5, 'samplesMs': samples, 'medianMs': statistics.median(samples),
              'p95Ms': sorted(samples)[28]}
    (terminal.target.parent / 'prediction-editor-timing.json').write_text(json.dumps(timing, indent=2) + '\n')
    assert type_text('alpha')['cursor']['col'] == 5
    key(b'\x1b[D', 'alpha', cursor=4)
    key(b'\x1b[C', 'alpha', right=True, cursor=5)
    key(b'\x01', 'alpha', cursor=0)
    key(b'\x05', 'alpha', cursor=5)
    key(b'\x15', '', cursor=0)
    # TUI's bracketed paste dispatch is observed below, not assumed to arrive in three calls.
    before = len(records(terminal.log))
    paste = b'\x1b[200~paste\x1b[Cbytes\x1b[201~'
    terminal.send(paste)
    terminal.event('frame', lambda e: 'paste' in e['text'] and 'bytes' in e['text'], after=before)
    pasted = [e for e in records(terminal.log)[before:] if e['event'] == 'input']
    assert pasted and all(not e['right'] for e in pasted), pasted
    assert pasted[0]['data'].startswith('1b5b3230307e') and pasted[-1]['data'].endswith('1b5b3230317e'), pasted
    key(b'\x15', '', cursor=0)
    key(b'/', '/', cursor=1)
    terminal.event('frame', lambda e: 'completion' in (e['mapping'] or []))
    key(b'\x1b[C', '/', right=True, cursor=1)
    key(b'\x1b', '/', cursor=1)
    key(b'\x15', '', cursor=0)
    type_text('/probe-focus')
    terminal.send(b'\r')
    unfocused = terminal.event('frame', lambda e: not e['focused'] and e['text'] == '')
    assert unfocused['cursorMarkers'] == [], unfocused
    terminal.send(b'\x1b[C')
    terminal.event('overlay-input', lambda e: e['right'])
    terminal.send(b'\x1b')
    terminal.event('focus-restored')
    type_text('/probe-set-text')
    terminal.send(b'\r')
    terminal.event('host-set-text', lambda e: e['text'] == '主机草稿')
    chinese = terminal.event('frame', lambda e: e['focused'] and e['text'] == '主机草稿')
    assert chinese['cursorMarkers'] == [{'y': 2, 'column': 10, 'count': 1}], chinese
    key(b'\x15', '', cursor=0)
    assert type_text('中文输入')['cursor']['col'] == 4  # UTF-8 input, not an OS IME composition session.
    typed = terminal.event('frame', lambda e: e['text'] == '中文输入')
    assert typed['cursorMarkers'] == [{'y': 2, 'column': 10, 'count': 1}], typed
    key(b'\x15', '', cursor=0)
    assert type_text('alpha')['cursor']['col'] == 5
    # Use the latest hardware cursor row in the raw terminal stream after rendering the draft.
    cursor = terminal.until(lambda _: next(iter(re.findall(rb'\x1b\[(\d+);8H\x1b\[\?25h', terminal.output)[-1:]), None), 'draft cursor position')
    terminal.send(b'\x1b[<0;5;' + cursor + b'M\x1b[<0;5;' + cursor + b'm')
    terminal.event('mouse', lambda e: e.get('handled') and e['text'] == 'alpha' and e['cursor']['col'] == 2)
    key(b'\x05', 'alpha', cursor=5)
    key(b'\x15', '', cursor=0)
    assert not any(e['event'] in ('main-request', 'tool-call') for e in records(terminal.log))
    terminal.quit()


def ghost_case(terminal):
    suggestion = '请检查合成改动并重新审阅当前本地夹具'
    right = b'\x1b[C'

    def key(data, text, *, accepted=False):
        start = len(records(terminal.log))
        terminal.send(data)
        event = terminal.event('ghost-input', lambda e: e['key'] == data.hex(), after=start)
        assert event['accepted'] == accepted and event['text'] == text, event

    def command(name):
        start = len(records(terminal.log))
        terminal.send(name.encode())
        terminal.event('ghost-input', lambda e: e['text'] == name, after=start)
        start = len(records(terminal.log))
        terminal.send(b'\r')
        return start

    def frame(width, *, shown, after=0, text='', focused=True, offered=None):
        row = terminal.event('ghost-frame', lambda e: e['width'] == width and e['visible'] == shown and
                             e['text'] == text and e['focused'] == focused and
                             (offered is None or e['offered'] == offered), after=after)
        assert row['rows'] == 3 and row['widthPreserved'], row
        if not text and focused:
            assert row['cursorColumn'] == 2, row
        return row

    frame(80, shown=False)
    start = command('/probe-ghost')
    frame(80, shown=True, after=start)
    terminal.until(lambda _: True if suggestion.encode() in terminal.output else None, '完整建议抵达真实 PTY')
    start = len(records(terminal.log))
    terminal.resize(28, 20)
    frame(20, shown=False, after=start, offered=True)
    key(right, '')
    start = len(records(terminal.log))
    terminal.resize(28, 80)
    frame(80, shown=False, after=start, offered=False)

    frame(80, shown=True, after=command('/probe-ghost'))
    key(b'\x1b[1;1:2C', '')
    frame(80, shown=True, after=command('/probe-ghost'))
    key(b'\x1b[1;2C', '')
    frame(80, shown=True, after=command('/probe-ghost'))
    key(right, suggestion, accepted=True)
    key(right, suggestion)
    key(b'\x15', '')

    frame(80, shown=True, after=command('/probe-ghost'))
    key(b'\x1b[200~paste\x1b[Cbytes\x1b[201~', 'paste[Cbytes')
    key(b'\x15', '')
    frame(80, shown=False, text='主机草稿', after=command('/probe-ghost-host'))
    key(right, '主机草稿')
    key(b'\x15', '')

    start = command('/probe-ghost-overlay')
    frame(80, shown=False, focused=False, after=start)
    terminal.send(right)
    event = terminal.event('ghost-overlay-input', lambda e: e['right'], after=start)
    assert event['text'] == '', event
    terminal.send(b'\x1b')
    frame(80, shown=False, after=start, offered=False)
    key(right, '')
    log = records(terminal.log)
    assert sum(bool(e.get('accepted')) for e in log) == 1
    assert not any(e['event'] in ('main-request', 'tool-call') for e in log)
    terminal.quit()


def verify_isolation(off, on, output):
    a, b = records(off / 'events.jsonl'), records(on / 'events.jsonl')
    main = lambda events: [e for e in events if e['event'] == 'main-request']
    assert len(main(a)) == 2 and main(a) == main(b)
    assert all(e['tools'] and e['thinking'] == 'low' for e in main(a)), 'non-vacuous tools/thinking comparison'
    assert all('Synthetic main-system sentinel' in json.dumps(e['messages']) for e in main(a))
    lifecycle = {'before-agent-start', 'agent-start', 'agent-end', 'agent-settled', 'turn-start', 'turn-end',
                 'message-start', 'message-update', 'message-end', 'tool-call', 'tool-execution-start'}
    assert [e for e in a if e['event'] in lifecycle] == [e for e in b if e['event'] in lifecycle]
    assert not any(e['event'] == 'prediction-request' for e in a)
    requests = [e for e in b if e['event'] == 'prediction-request']
    assert len(requests) == len({e['sessionId'] for e in requests}) == 9
    assert any(e['event'] == 'started-write-failed' and e['code'] == 'EISDIR' for e in b)
    assert not any(e['event'] in ('tool-call', 'tool-execution-start') for e in b)
    projections = []
    for case in (off, on):
        sessions = list((case / 'sessions').rglob('*.jsonl'))
        assert len(sessions) == 1, sessions
        session = records(sessions[0])
        roles = [e['message']['role'] for e in session if e.get('type') == 'message']
        assert [role for role in roles if role != 'system'] == ['user', 'assistant', 'user', 'assistant'], roles
        entry_types = [e.get('type') for e in session]
        assert not {'custom', 'usage'}.intersection(entry_types)
        projections.append({'messageRoles': roles, 'entryTypes': entry_types})
    assert projections[0] == projections[1]
    (output / 'prediction-session-projection.json').write_text(json.dumps(projections, indent=2) + '\n')
    assert not (off / 'usage.jsonl').exists()
    ledger = records(on / 'usage.jsonl')
    assert (on / 'usage.jsonl').stat().st_mode & 0o777 == 0o600
    assert len(ledger) == 19
    for request in requests:
        phases = [e for e in ledger if e['requestId'] == request['sessionId']]
        kind = request['kind']
        assert [e['phase'] for e in phases] == (['started', 'finished', 'reconciled'] if kind == 'abort-late' else ['started', 'finished'])
        assert ('usage' in phases[1]) == (kind not in ('missing', 'throw', 'cancel', 'timeout', 'abort-late'))
        assert phases[1]['usageKnown'] == ('usage' in phases[1])
        if kind == 'abort-late':
            assert phases[-1]['usageKnown'] and phases[-1]['usage']['output'] == 6
    assert 'synthetic reply' not in json.dumps(ledger) and 'review the revision' not in json.dumps(ledger)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--pi-root', type=Path, default=Path.home() / '.local/share/pi-h0/pi-1.8.0')
    p.add_argument('--evidence', type=Path, required=True)
    p.add_argument('--case', choices=('all', 'registry', 'editor', 'ghost', 'codex'), default='all')
    args = p.parse_args()
    pi_root = args.pi_root.resolve()
    pi = pi_root / 'node_modules/.bin/pi'
    node = shutil.which('node')
    assert node and pi.exists()
    output = args.evidence.resolve()
    output.mkdir(parents=True, exist_ok=True)
    results = {}
    with tempfile.TemporaryDirectory(prefix='f3-', dir='/tmp') as tmp:
        tmp = Path(tmp)
        deny = tmp / 'deny-network.mjs'
        deny.write_text(DENY_NETWORK)
        tool_dirs = [Path(path).parent for name in ('fd', 'rg') if (path := shutil.which(name))]
        search_path = os.pathsep.join(str(path) for path in dict.fromkeys([Path(node).parent, *tool_dirs]))
        env = {'PATH': f'{search_path}{os.pathsep}{os.defpath}', 'TERM': 'xterm-256color',
               'LANG': 'en_US.UTF-8', 'PYTHONDONTWRITEBYTECODE': '1', 'NODE_OPTIONS': f'--import={deny}',
               'PI_PREDICTION_PROBE_KEY': 'isolated fixture only'}
        assert subprocess.check_output([pi, '--version'], cwd=tmp, env={**env, 'HOME': str(tmp)}, text=True).strip() == '1.8.0'
        cases = (('off', 'registry', main_case), ('on', 'registry', main_case),
                 ('editor', 'editor', editor_case), ('ghost', 'ghost', ghost_case))
        for name, group, exercise in cases:
            if args.case not in ('all', group):
                continue
            case = tmp / name
            case.mkdir()
            home = case / 'home'
            home.mkdir()
            agent = case / 'agent'
            agent.mkdir()
            (agent / 'settings.json').write_text(json.dumps({'quietStartup': False, 'showHardwareCursor': True}))
            log = case / 'events.jsonl'
            current_env = {**env, 'HOME': str(home), 'PI_CODING_AGENT_DIR': str(agent),
                           'PI_PREDICTION_PROBE_LOG': str(log), 'PI_PREDICTION_PROBE_LEDGER': str(case / 'usage.jsonl'),
                           'PI_PREDICTION_PROBE_ENABLE': '1' if name == 'on' else '0'}
            extensions = ['-e', HERE / 'prediction-registry.ts']
            fixture = {'editor': 'prediction-editor.ts', 'ghost': 'prediction-ghost.ts'}.get(name)
            if fixture:
                extensions += ['-e', HERE / fixture]
            cmd = [pi, '--offline', '--no-mcp', '-ne', *extensions, '--model', 'prediction-probe/local', '--thinking', 'low', '--session-dir', case / 'sessions']
            if group == 'registry':
                cmd.append('FIRST_SYNTHETIC_PROMPT')
            with Terminal(cmd, case, current_env, log, output / f'prediction-{name}.ansi') as terminal:
                try:
                    exercise(terminal)
                    results[name] = terminal.proc.returncode
                finally:
                    if log.exists():
                        shutil.copyfile(log, output / f'prediction-{name}.jsonl')
                    if (case / 'usage.jsonl').exists():
                        shutil.copyfile(case / 'usage.jsonl', output / 'prediction-usage.jsonl')
                        (output / 'prediction-usage.jsonl').chmod(0o600)
        if args.case in ('all', 'registry'):
            verify_isolation(tmp / 'off', tmp / 'on', output)
            results['isolation-assertions'] = 0
        if args.case in ('all', 'codex'):
            with (output / 'prediction-codex.jsonl').open('w') as sink:
                process = subprocess.run([node, HERE / 'prediction-codex.mjs', pi_root],
                    cwd=tmp, env={**env, 'HOME': str(tmp)}, stdout=sink, check=True)
            results['codex'] = process.returncode
        if args.case in ('all', 'registry', 'editor', 'ghost'):
            root = HERE.parents[1]
            tsc = root / 'node_modules/.bin/tsc'
            exact_packages = ('pi-coding-agent/dist/core/model-registry.d.ts', 'pi-coding-agent/dist/core/extensions/types.d.ts',
                              'pi-ai/dist/index.d.ts', 'pi-tui/dist/keys.js')
            for file in exact_packages:
                assert (root / 'node_modules/@earendil-works' / file).read_bytes() == (pi_root / 'node_modules/@earendil-works' / file).read_bytes(), file
            check = [tsc, '--noEmit', '--skipLibCheck', '--strict', '--exactOptionalPropertyTypes',
                     '--noUncheckedIndexedAccess', '--noImplicitOverride', '--noUnusedLocals',
                     '--target', 'es2024', '--module', 'nodenext', '--allowImportingTsExtensions',
                     HERE / 'prediction-registry.ts', HERE / 'prediction-editor.ts', HERE / 'prediction-ghost.ts']
            results['targeted-typecheck'] = subprocess.run(check, cwd=root, env={**env, 'HOME': str(tmp)}, check=True).returncode
    packages = pi_root / 'node_modules/@earendil-works'
    provenance = {k: hashlib.sha256((packages / v).read_bytes()).hexdigest() for k, v in {
        'cli-runtime': 'pi-coding-agent/dist/bundle/cli-runtime.js',
        'model-runtime': 'pi-coding-agent/dist/core/model-runtime.js', 'codex-adapter': 'pi-ai/dist/api/openai-codex-responses.js',
        'codex-catalog': 'pi-ai/dist/providers/data/openai-codex.json', 'keys': 'pi-tui/dist/keys.js',
        'registry-types': 'pi-coding-agent/dist/core/model-registry.d.ts',
    }.items()}
    provenance['cli'] = hashlib.sha256(pi.read_bytes()).hexdigest()
    provenance['isolated-lockfile'] = hashlib.sha256((pi_root / 'package-lock.json').read_bytes()).hexdigest()
    summary = {'pi': '1.8.0', 'node': subprocess.check_output([node, '--version'], text=True).strip(), 'sha256': provenance, 'exit_codes': results}
    (output / f'prediction-result-{args.case}.json').write_text(json.dumps(summary, indent=2) + '\n')
    print(json.dumps(summary))


if __name__ == '__main__':
    main()
