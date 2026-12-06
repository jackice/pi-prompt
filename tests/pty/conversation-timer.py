import argparse
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import tempfile
import time


CASENAMES = ('tools', 'retry', 'compaction', 'queue', 'approval-yes', 'approval-no', 'abort')
TITLE = '计时探针标题'
REPO = Path(__file__).resolve().parents[2]


def run_case(scenario, pi, prompt_entry, width, evidence, timer, idle):
    with tempfile.TemporaryDirectory(prefix='pi-timer-h0-') as workspace:
        root = Path(workspace)
        agent = root / 'agent'
        agent.mkdir()
        trace = root / 'events.jsonl'
        ansi = root / 'terminal.ansi'
        socket = root / 'tmux.sock'
        config = {'shape': 'band', 'sessionTitle': {'autoName': False}}
        if timer == 'off':
            config['conversationTimer'] = {'enabled': False}
        (agent / 'pi-prompt.json').write_text(json.dumps(config))
        (agent / 'settings.json').write_text(json.dumps({
            'retry': {'enabled': True, 'maxRetries': 1, 'baseDelayMs': 1500},
            'compaction': {'enabled': True, 'keepRecentTokens': 0},
        }))
        args = ['env', '-i', f'HOME={root}', f'PATH={os.environ["PATH"]}', 'TERM=xterm-256color', 'PI_TELEMETRY=0',
                f'PI_CODING_AGENT_DIR={agent}', f'TIMER_PROBE_LOG={trace}', f'TIMER_PROBE_CASE={scenario}',
                pi, '--offline', '--no-approve', '--no-mcp', '-nc', '-ne', '--no-skills', '--no-prompt-templates',
                '--session-dir', str(root / 'sessions'), '-e', str(prompt_entry),
                '-e', str(Path(__file__).with_name('conversation-timer-provider.ts')), '--model', 'timer-probe/local', '--tools', 'bash']

        def tmux(*args, check=True):
            return subprocess.run(['tmux', '-S', str(socket), '-f', '/dev/null', *args], cwd=root,
                                  capture_output=True, check=check, text=True).stdout

        def events():
            return [json.loads(line) for line in trace.read_text().splitlines()] if trace.exists() else []

        def screen():
            return tmux('capture-pane', '-p').replace(str(root), '<ROOT>').splitlines()

        def wait_for(read, accepts):
            expires = time.monotonic() + 10
            while time.monotonic() < expires:
                value = read()
                if accepts(value):
                    return value
                time.sleep(0.04)
            raise AssertionError((scenario, '等待超时', events(), screen()))

        def occurrence(event, number=1):
            wait_for(events, lambda rows: sum(row['event'] == event for row in rows) >= number)

        def key(name):
            tmux('send-keys', name)

        def prompt(text):
            tmux('send-keys', '-l', text)
            key('Enter')

        frames = []

        def headings(lines):
            return [lines[i - 2] for i, line in enumerate(lines) if i >= 2 and line.rstrip() == '╰─']

        def sample(label):
            lines = screen()
            frames.append({'label': label, 'eventsSeen': len(events()), 'lines': lines})
            return lines

        try:
            tmux('new-session', '-d', '-x', str(width), '-y', '37', *args)
            tmux('pipe-pane', f'cat > {shlex.quote(str(ansi))}')
            wait_for(screen, lambda lines: bool(headings(lines)) or (width < 40 and any('╰' in line for line in lines)))
            sample('idle_before')
            if scenario == 'compaction':
                prompt('TIMER_SEED_INPUT')
                occurrence('agent_settled')
                wait_for(screen, lambda lines: any('TIMER_SEED' in line for line in lines))
            prompt('TIMER_TEST_INPUT')
            occurrence('provider_request', 2 if scenario == 'compaction' else 1)
            if scenario == 'tools':
                occurrence('tool_execution_start')
                for label in ('tool_first', 'tool_second', 'tool_third'):
                    time.sleep(0.85)
                    sample(label)
            elif scenario.startswith('approval'):
                occurrence('ui_prompt_start')
                wait_for(screen, lambda lines: any('TIMER_APPROVAL' in line for line in lines))
                time.sleep(1.15)
                sample('waiting_for_confirmation')
                key('Enter' if scenario == 'approval-yes' else 'Escape')
            elif scenario == 'abort':
                sample('before_abort')
                key('Escape')
            elif scenario == 'retry':
                wait_for(screen, lambda lines: any('Retrying' in line for line in lines))
                sample('retry_countdown')
            elif scenario == 'compaction':
                occurrence('session_before_compact')
                sample('compact_wait')
            occurrence('agent_settled', 2 if scenario == 'compaction' else 1)
            if scenario != 'abort':
                wait_for(screen, lambda lines: any('TIMER_DONE' in line for line in lines))
            time.sleep(0.2)
            sample('settled')
            if idle:
                time.sleep(idle)
                sample('idle_after')
            rows = events()
            tool_ran = (root / 'timer-approved').is_file()
        finally:
            tmux('kill-server', check=False)

        if evidence is not None:
            evidence.mkdir(parents=True, exist_ok=True)
            if ansi.exists():
                raw = ansi.read_bytes().replace(os.fsencode(root), b'<ROOT>')
                (evidence / f'timer-{scenario}.ansi').write_bytes(raw)
            (evidence / f'timer-{scenario}.json').write_text(json.dumps({
                'scenario': scenario, 'width': width, 'timer': timer, 'idleSeconds': idle,
                'events': rows, 'frames': frames,
            }, ensure_ascii=False, indent=2) + '\n')

        settled = [i for i, row in enumerate(rows) if row['event'] == 'agent_settled']
        assert len(settled) == (2 if scenario == 'compaction' else 1), rows
        run = rows[settled[-2] + 1:] if len(settled) == 2 else rows
        event_names = [row['event'] for row in run]
        assert event_names[0] == 'agent_start' and event_names[-1] == 'agent_settled', rows
        assert run[-1]['aborted'] == (scenario == 'abort'), rows
        expected_requests = {'tools': 3, 'retry': 2, 'compaction': 2, 'queue': 2,
                             'approval-yes': 2, 'approval-no': 2, 'abort': 1}
        assert event_names.count('provider_request') == expected_requests[scenario], rows
        if scenario == 'tools':
            assert event_names.count('tool_execution_start') == event_names.count('tool_execution_end') == 2, rows
            assert sum('Working' in line for line in frames[1]['lines']) == 1, frames
        if scenario == 'compaction':
            assert event_names.index('session_before_compact') < event_names.index('session_compact'), rows
            assert next(row['willRetry'] for row in run if row['event'] == 'session_compact'), rows
        if scenario == 'queue':
            assert event_names.index('agent_end') < event_names.index('enqueue_follow_up') < event_names.index('agent_settled'), rows
        if scenario.startswith('approval'):
            answer = scenario == 'approval-yes'
            assert next(row['allowed'] for row in run if row['event'] == 'approval_answer') == answer, rows
            start = event_names.index('ui_prompt_start')
            end = event_names.index('ui_prompt_end')
            assert run[end]['ms'] - run[start]['ms'] >= 1000, rows
            assert tool_ran == answer, rows
        if width >= 40:
            editor_frames = [frame for frame in frames if frame['label'] != 'waiting_for_confirmation']
            assert all(sum(TITLE in line for line in headings(frame['lines'])) == 1 for frame in editor_frames), editor_frames
        if timer is not None:
            def values(frame):
                return [int(value) for line in frame['lines'] for value in re.findall(r'◷ (\d+)s\b', line)]

            def timer_lines(frame):
                return [line for line in frame['lines'] if re.search(r'◷ \d+s\b', line)]

            assert all(TITLE not in line for frame in frames for line in timer_lines(frame)), frames
            assert values(frames[0]) == [], frames[0]
            if timer == 'on':
                assert all('φ' not in line for frame in frames for line in timer_lines(frame)), frames
                assert all(not values(frame) for frame in frames if frame['label'] in ('settled', 'idle_after')), frames
                settled = [frame for frame in frames if frame['label'] == 'settled']
                assert all(any('φ' in line for line in frame['lines']) for frame in settled), settled
                if scenario == 'tools':
                    actual = [values(frame) for frame in frames if frame['label'].startswith('tool_')]
                    assert actual == [[0], [1], [2]], actual
            else:
                assert all(not values(frame) for frame in frames), frames
        print(f'{scenario}: start={event_names.count("agent_start")}, settled=1, wall={run[-1]["ms"] - run[0]["ms"]:.0f}ms')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--pi', default=shutil.which('pi'))
    parser.add_argument('--prompt-entry', type=Path, default=REPO / 'index.ts')
    parser.add_argument('--width', type=int, default=120)
    parser.add_argument('--evidence', type=Path)
    parser.add_argument('--timer', choices=('on', 'off'))
    parser.add_argument('--idle', type=int, default=0, help='结算后再观察的秒数')
    parser.add_argument('cases', nargs='*')
    args = parser.parse_args()
    assert args.pi and subprocess.check_output([args.pi, '--version'], text=True).strip() == '1.8.0'
    for scenario in args.cases or CASENAMES:
        assert scenario in CASENAMES, scenario
        run_case(scenario, args.pi, args.prompt_entry.resolve(), args.width, args.evidence, args.timer, args.idle)


if __name__ == '__main__':
    main()
