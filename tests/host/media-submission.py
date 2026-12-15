import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time


def run(pi):
    with tempfile.TemporaryDirectory(prefix='pi-media-h0-') as workspace:
        root = Path(workspace)
        trace = root / 'events.jsonl'
        agent = root / 'agent'
        agent.mkdir()
        env = dict(HOME=workspace, PATH=os.environ['PATH'], TERM='xterm-256color',
                   PI_CODING_AGENT_DIR=str(agent), PI_TELEMETRY='0', MEDIA_PROBE_LOG=str(trace))

        def tmux(*args, check=True):
            return subprocess.run(['tmux', '-S', str(root / 'tmux.sock'), '-f', '/dev/null', *args],
                                  cwd=root, env=env, check=check, capture_output=True, text=True, timeout=3).stdout

        def wait(event, count=1):
            until = time.monotonic() + 7
            while time.monotonic() < until:
                text = trace.read_text() if trace.exists() else ''
                rows = [json.loads(line) for line in text.splitlines() if line.endswith('}')]
                if sum(row['event'] == event for row in rows) >= count:
                    return rows
                time.sleep(0.04)
            raise AssertionError((event, count, rows, tmux('capture-pane', '-p', check=False)))

        def send(text):
            tmux('send-keys', '-l', text)
            tmux('send-keys', 'Enter')

        try:
            tmux('new-session', '-d', '-x', '100', '-y', '30', pi, '--offline', '--no-approve', '--no-mcp',
                 '-nc', '-ne', '--no-skills', '--no-prompt-templates', '--session-dir', str(root / 'sessions'),
                 '-e', str(Path(__file__).with_suffix('.ts').resolve()), '--model', 'media-probe/local')
            wait('ready')
            send('MEDIA_TEXT')
            wait('settled')
            send('/prompt-attach send')
            wait('settled', 2)
            tmux('send-keys', 'Enter')
            send('MEDIA_HANDLED')
            wait('handled')
            send('/media-barrier')
            rows = wait('barrier')
        finally:
            tmux('kill-server', check=False)

        def select(event):
            return [row for row in rows if row['event'] == event]

        expected = select('transform')[0]['images']
        assert len(expected) == 1, rows
        assert len(select('transform')) == 2 and len(select('explicit')) == 1, rows
        assert [row['images'] for row in select('provider')] == [expected, expected], rows
        assert [row['images'] for row in select('user_end')] == [expected, expected], rows
        first, second = [row['users'] for row in select('settled')]
        assert len(first) == 1 and len(second) == 2 and first == second[:1], rows
        assert len({user['id'] for user in second}) == 2 and all(user['images'] == expected for user in second), rows
        assert select('barrier')[0]['entries'] == select('transform')[1]['entries'], rows
        return rows


if __name__ == '__main__':
    print(json.dumps(run(sys.argv[1] if len(sys.argv) > 1 else shutil.which('pi')), indent=2))
