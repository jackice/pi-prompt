"""检查 Pi 1.8.0 的 F1/F2 配置回滚是否保留合成草稿和会话。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import tempfile
import time


FIXTURE = '''
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default function (pi: ExtensionAPI) {
  pi.registerCommand("probe-rollback", {
    description: "Rollback the isolated fixture configuration",
    async handler(_args, ctx) {
      ctx.ui.setEditorText("保留合成草稿");
      writeFileSync(join(getAgentDir(), "pi-prompt.json"), '{"conversationTimer":{"enabled":false}}');
      writeFileSync(join(getAgentDir(), "pi-message-metrics.json"), '{"enabled":false}');
      await ctx.reload();
    },
  });
}
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--install', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    packages = args.install.resolve() / 'node_modules'
    pi = packages / '.bin/pi'
    assert subprocess.check_output([pi, '--version'], text=True).strip() == '1.8.0'
    with tempfile.TemporaryDirectory(prefix='pi-conversation-rollback-') as directory:
        root = Path(directory)
        (root / 'node_modules').symlink_to(packages, target_is_directory=True)
        provider = root / 'conversation-timer-provider.ts'
        shutil.copyfile(Path(__file__).with_name(provider.name), provider)
        fixture = root / 'rollback.ts'
        fixture.write_text(FIXTURE)
        event_log = root / 'events.jsonl'
        agent = root / 'agent'
        sessions = root / 'sessions'
        agent.mkdir()
        sessions.mkdir()
        env = ['env', '-i', f'PATH={os.environ["PATH"]}', f'HOME={root}', 'TERM=xterm-256color', 'PI_TELEMETRY=0',
               f'PI_CODING_AGENT_DIR={agent}', f'TIMER_PROBE_LOG={event_log}', 'TIMER_PROBE_CASE=tools']
        command = [*env, str(pi), '--offline', '--no-approve', '--no-mcp', '-ne', '-nc', '--no-skills', '--no-prompt-templates',
                   '--session-dir', str(sessions), '-e', str(packages / '@jackice/pi-prompt/index.ts'),
                   '-e', str(packages / '@jackice/pi-message-metrics/dist/index.js'), '-e', str(provider), '-e', str(fixture),
                   '--model', 'timer-probe/local', '--tools', 'bash', 'RUN_SYNTHETIC_ROLLBACK']
        socket = str(root / 'tmux.sock')

        def tmux(*argv, check=True):
            result = subprocess.run(['tmux', '-S', socket, '-f', '/dev/null', *argv], cwd=root,
                                    check=check, capture_output=True, text=True)
            return result.stdout

        def capture(predicate):
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                screen = tmux('capture-pane', '-p').replace(str(root), '<ROOT>')
                if predicate(screen):
                    return screen
                time.sleep(.05)
            raise AssertionError(screen)

        try:
            tmux('new-session', '-d', '-x', '120', '-y', '42', shlex.join(command))
            before = capture(lambda text: 'TIMER_DONE' in text and '◷ 3s' in text and text.count('⇤') == 3)
            session, = sessions.glob('*.jsonl')
            persisted = session.read_bytes()
            entries = [json.loads(row) for row in persisted.splitlines()]
            assistants = [row['id'] for row in entries if row.get('message', {}).get('role') == 'assistant']
            metrics = [row['data']['messageEntryId'] for row in entries if row.get('customType') == 'jackice.message-metrics.v1']
            assert len(assistants) == 3 and metrics == assistants
            assert '保留合成草稿' not in before
            tmux('send-keys', '-l', '/probe-rollback')
            tmux('send-keys', 'Enter')
            after = capture(lambda text: '保留合成草稿' in text and '◷ 3s' not in text and '⇤' not in text)
            current = session.read_bytes()
            assert current.startswith(persisted), '回滚改写了已经落盘的会话历史'
            suffix = [json.loads(row) for row in current[len(persisted):].splitlines()]
            # 夹具在 session_start 重设合成标题。
            assert len(suffix) <= 1 and all(row.get('type') == 'session_info' and row.get('name') == '计时探针标题'
                                            for row in suffix), suffix
            events = [json.loads(row) for row in event_log.read_text().splitlines()]
            assert sum(event['event'] == 'provider_request' for event in events) == 3
            assert sum(event['event'] == 'agent_settled' for event in events) == 1
        finally:
            tmux('kill-server', check=False)
        report = {'pi': '1.8.0', 'width': 120, 'rows': 42, 'modelRequests': 3, 'metricsRecords': 3,
                  'historySha256': hashlib.sha256(persisted).hexdigest(), 'preservedDraft': True, 'historyUnchanged': True,
                  'before': before.splitlines(), 'after': after.splitlines(), 'exit': 0}
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
        print('F1/F2 同装回滚：关闭两个表面，保留草稿和原 session，未增加模型请求')


if __name__ == '__main__':
    main()
