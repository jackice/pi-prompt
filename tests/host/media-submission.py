"""官方 Pi H0：本地 fixture、真实交互 Enter/RPC 与独立 session 文件证据。"""
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII='
NATIVE_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGNgYPgPhCAEJAAa8wP9N/j2EgAAAABJRU5ErkJggg=='


def run(pi):
    with tempfile.TemporaryDirectory(prefix='pi-media-h0-') as workspace:
        root = Path(workspace)
        trace = root / 'events.jsonl'
        agent = root / 'agent'
        agent.mkdir()
        (agent / 'settings.json').write_text(json.dumps({'radiusIntroShown': True, 'theme': 'dark'}))
        env = dict(HOME=workspace, PATH=os.environ['PATH'], TERM='xterm-256color',
                   PI_CODING_AGENT_DIR=str(agent), PI_TELEMETRY='0', MEDIA_PROBE_LOG=str(trace),
                   MEDIA_PROBE_RELEASE=str(root / 'release'))
        extension = str(Path(__file__).with_suffix('.ts').resolve())
        downstream = str(Path(__file__).with_name('media-submission-after.ts').resolve())
        scenarios = []
        preceding = os.environ.get('MEDIA_PROBE_PRECEDING') == '1'
        edges = os.environ.get('MEDIA_PROBE_EDGES') == '1'
        assert not edges or preceding, '边缘矩阵需要独立前置扩展'

        def tmux(*args, check=True):
            return subprocess.run(['tmux', '-S', str(root / 'tmux.sock'), '-f', '/dev/null', *args],
                                  cwd=root, env=env, check=check, capture_output=True, text=True, timeout=3).stdout

        def records():
            text = trace.read_text() if trace.exists() else ''
            return [json.loads(line) for line in text.splitlines() if line.endswith('}')]

        def wait(event, count=1):
            until = time.monotonic() + 8
            while time.monotonic() < until:
                rows = records()
                if sum(row['event'] == event for row in rows) >= count:
                    return rows
                time.sleep(0.02)
            raise AssertionError({'event': event, 'count': count, 'rows': rows,
                                  'screen': tmux('capture-pane', '-p', '-S', '-100', check=False)})

        def count(event):
            return sum(row['event'] == event for row in records())

        def send(text, key='Enter'):
            tmux('send-keys', '-l', text)
            tmux('send-keys', key)

        def command(text, event):
            before = count(event)
            send(text)
            wait(event, before + 1)

        def barrier():
            command('/media-barrier', 'barrier')

        def delivery_counts():
            data = records()
            inspection = [r for r in data if r['event'] == 'inspection']
            return {'providerCalls': sum(r['event'] == 'provider' for r in data),
                    'userEvents': sum(r['event'] == 'user_end' for r in data),
                    'sessionUsers': len(inspection[-1]['diskUsers']) if inspection else 0}

        def discard(cancel=False):
            command('/prompt-attach discard-unconfirmed', 'discard_prompt')
            until = time.monotonic() + 3
            while time.monotonic() < until:
                screen = tmux('capture-pane', '-p')
                if '人工放弃附件跟踪？' in screen and 'Yes' in screen:
                    break
                time.sleep(0.02)
            else:
                raise AssertionError(('未显示人工确认', screen))
            event = 'discard_cancelled' if cancel else 'discard'
            before = count(event)
            if cancel:
                tmux('send-keys', 'Escape')
            else:
                # 真实选择器的第一项 Yes；向上定位再 Enter，不注入应用状态。
                tmux('send-keys', 'Up', 'Enter')
            wait(event, before + 1)
            row = [r for r in records() if r['event'] == event][-1]
            assert row['retained'] if cancel else row['confirmed']

        def finish(label, expected):
            barrier()
            rows = records()
            result = [r for r in rows if r['event'] == 'reconcile'][-1]
            assert result['state'] == expected, (label, result, rows[-15:])
            assert result['retained'] == (expected == 'unconfirmed'), (label, result)
            if label == 'branch_changed':
                assert not [r for r in rows if r['event'] == 'branch_changed'][-1]['cancelled']
                assert not result['sameEpoch'], result
            scenarios.append({'name': label, 'state': result['state'], 'retained': result['retained'],
                              'diskConfirmed': result['diskConfirmed'], 'eventIdentity': result['eventIdentity'],
                              'ambiguous': result['ambiguous']})
            before = delivery_counts()
            # 第二个真实命令屏障及取消人工丢弃均不能触发重发。
            barrier()
            assert delivery_counts() == before, (label, before, delivery_counts())
            if expected == 'persisted':
                command('/media-release-confirmed', 'released')
            else:
                if label == 'MEDIA_HANDLED':
                    discard(cancel=True)
                    command('/prompt-attach retry', 'retry_rejected')
                discard()
            barrier()
            after = delivery_counts()
            assert after == before, (label, before, after)
            scenarios[-1]['noAutomaticResend'] = {'before': before, 'after': after, 'equal': before == after}

        try:
            tmux('new-session', '-d', '-x', '120', '-y', '35', pi, '--offline', '--no-approve', '--no-mcp',
                 '-nc', '-ne', '--no-skills', '--no-prompt-templates', '--session-dir', str(root / 'sessions'),
                 *(['-e', str(Path(__file__).with_name('media-submission-before.ts').resolve())]
                   if preceding else []),
                 '-e', extension, '-e', downstream, '--provider', 'media-probe', '--model', 'local')
            wait('ready')
            # ready 是 session_start，不是编辑器可提交屏障；等原生编辑器真实显示。
            until = time.monotonic() + 5
            while time.monotonic() < until:
                screen = tmux('capture-pane', '-p')
                if 'Select authentication method for Radius:' in screen:
                    tmux('send-keys', 'Escape')
                    break
                if '媒体本地探针' in screen:
                    break
                time.sleep(0.02)
            barrier()
            for text in ('MEDIA_TEXT', 'MEDIA_NATIVE'):
                n = count('settled')
                send(text)
                wait('settled', n + 1)
                finish(text, 'persisted')
            n = count('settled')
            command('/prompt-attach send', 'explicit')
            wait('settled', n + 1)
            finish('explicit_image_only', 'persisted')
            # 空 Enter 后用真实命令作屏障，不把等待超时推断成失败。
            before = count('user_end')
            tmux('send-keys', 'Enter')
            barrier()
            assert count('user_end') == before
            scenarios.append({'name': 'empty_enter', 'newUsers': 0})
            before_retry = delivery_counts()
            command('/media-editor-conflict', 'editor_preserved')
            assert [r for r in records() if r['event'] == 'editor_preserved'][-1]['text'] == '未提交文字'
            barrier()
            ready = [r for r in records() if r['event'] == 'reconcile'][-1]
            assert ready['state'] == 'ready' and ready['retained']
            assert delivery_counts() == before_retry
            scenarios.append({'name': 'proven_local_rejection_ready', 'state': 'ready',
                              'proof': '本地编辑器冲突，sendUserMessage未调用', 'counts': before_retry})
            n = count('settled')
            command('/prompt-attach retry', 'user_retry')
            wait('settled', n + 1)
            finish('user_retry_after_ready', 'persisted')
            after_retry = delivery_counts()
            assert all(after_retry[k] == before_retry[k] + 1 for k in before_retry), (before_retry, after_retry)
            if edges:
                n = count('settled')
                send('MEDIA_PRE_HANDLED')
                wait('settled', n + 1)
                finish('preceding_same_content_before_reserve_handled', 'unconfirmed')
                # 前置扩展的同文同图 followUp 与原生 steer 均处于真实流式队列。
                (root / 'release').unlink(missing_ok=True)
                n = count('provider')
                send('HOLD_preceding')
                wait('provider', n + 1)
                n = count('transform')
                send('MEDIA_PRE_QUEUE')
                wait('transform', n + 1)
                (root / 'release').touch()
                n = count('settled')
                wait('settled', n + 1)
                finish('preceding_same_content_queued', 'unconfirmed')
                command('/media-interleave-image', 'interleave_armed')
                n = count('settled')
                command('/prompt-attach send', 'explicit')
                wait('settled', n + 1)
                finish('image_only_interleaved_foreign_send', 'unconfirmed')
                for mode in ('clone', 'text'):
                    command('/media-mutate-image ' + mode, 'mutation_armed')
                    association_start = len(records())
                    n = count('settled')
                    command('/prompt-attach send', 'explicit')
                    wait('settled', n + 1)
                    associations = [r for r in records()[association_start:] if r['event'] == 'extension_association']
                    assert len(associations) == 1 and not associations[0]['own'], (mode, associations)
                    finish('image_only_preceding_' + mode, 'unconfirmed')
                # 前一批人工丢弃不能清除其他来源历史；下一批同内容仍保守未确认。
                n = count('settled')
                command('/prompt-attach send', 'explicit')
                wait('settled', n + 1)
                finish('foreign_history_survives_discard', 'unconfirmed')
            for text, state, event in (
                    ('MEDIA_HANDLED', 'unconfirmed', 'handled'),
                    ('MEDIA_STRIP', 'unconfirmed', 'settled'),
                    ('MEDIA_REPLACE', 'unconfirmed', 'settled'),
                    ('MEDIA_THROW', 'persisted', 'settled'),
                    ('MEDIA_AMBIGUOUS', 'unconfirmed', 'settled'),
                    ('MEDIA_PROVIDER_ERROR', 'persisted', 'settled')):
                n = count(event)
                send(text)
                wait(event, n + 1)
                finish(text, state)
            # 宿主流式期间原生 Enter / Alt+Enter；provider gate 由文件显式释放。
            for mode, key in (('steer', 'Enter'), ('followUp', 'M-Enter')):
                (root / 'release').unlink(missing_ok=True)
                n = count('provider')
                send('HOLD_' + mode)
                wait('provider', n + 1)
                n = count('transform')
                send('MEDIA_QUEUE_' + mode, key)
                wait('transform', n + 1)
                row = [r for r in records() if r['event'] == 'transform'][-1]
                assert row.get('streamingBehavior') == mode, row
                (root / 'release').touch()
                n = count('settled')
                wait('settled', n + 1)
                finish('queue_' + mode, 'persisted')
            # 在 provider 尚未结束时真正 Escape；之后核对已入历史与模型接收。
            (root / 'release').unlink(missing_ok=True)
            n = count('provider')
            send('HOLD_abort')
            wait('provider', n + 1)
            n = count('transform')
            send('MEDIA_ABORT', 'Enter')
            wait('transform', n + 1)
            n = count('settled')
            tmux('send-keys', 'Escape')
            wait('settled', n + 1)
            abort_screen = tmux('capture-pane', '-p')
            # Escape 将未消费队列恢复为原生编辑器草稿；先记录，再清空以运行命令。
            assert 'MEDIA_ABORT' in abort_screen, abort_screen
            tmux('send-keys', 'C-u')
            finish('abort_queued', 'unconfirmed')
            command('/media-reserve-old', 'old_reserved')
            finish('old_same_content_not_new', 'unconfirmed')
            command('/media-reserve-old', 'old_reserved')
            command('/media-change-branch', 'branch_changed')
            tmux('send-keys', 'C-u')
            finish('branch_changed', 'unconfirmed')
            command('/media-reserve-old', 'old_reserved')
            old_session = [r for r in records() if r['event'] == 'reserved'][-1]['session']
            command('/media-change-session', 'session_changed')
            n = len(records())
            barrier()
            new_rows = records()[n:]
            new_state = [r for r in new_rows if r['event'] == 'inspection'][-1]
            assert new_state['session'] != old_session and new_state['users'] == [], new_state
            assert not any(r['event'] == 'reconcile' for r in new_rows), new_rows
            assert not [r for r in records() if r['event'] == 'session_changed'][-1]['cancelled']
            scenarios.append({'name': 'session_changed', 'newSession': True, 'oldAttemptPresent': False,
                              'state': 'extension_reloaded', 'newBranchUsers': 0})
            rows = records()
            disk_rows = []
            for path in (root / 'sessions').rglob('*.jsonl'):
                disk_rows.extend(json.loads(line) for line in path.read_text().splitlines() if line)
            disk_users = [dict(id=r['id'], content=r['message']['content']) for r in disk_rows
                          if r.get('type') == 'message' and r['message']['role'] == 'user']
            # 第二个隔离交互宿主：确实无凭据，仍须保留已 reserved 的附件。
            trace = root / 'interactive-no-auth.jsonl'
            tmux('new-session', '-d', '-s', 'noauth', '-x', '120', '-y', '35', 'env',
                 'MEDIA_PROBE_NO_AUTH=1', 'MEDIA_PROBE_LOG=' + str(trace),
                 pi, '--offline', '--no-approve', '--no-mcp', '-nc', '-ne', '--no-skills',
                 '--no-prompt-templates', '-e', extension, '--provider', 'media-probe', '--model', 'local',
                 '--session-dir', str(root / 'interactive-no-auth-sessions'))
            tmux('select-window', '-t', 'noauth:0')
            wait('ready')
            barrier()
            send('MEDIA_NO_AUTH')
            wait('transform')
            finish('interactive_no_auth', 'unconfirmed')
            interactive_no_auth_rows = records()
            assert not any(r['event'] == 'provider' for r in interactive_no_auth_rows), interactive_no_auth_rows
        finally:
            tmux('kill-server', check=False)

        # RPC 是官方原生 images 输入：不允许非互动源读取交互草稿。
        rpc_trace = root / 'rpc-events.jsonl'
        rpc_env = {**env, 'MEDIA_PROBE_LOG': str(rpc_trace)}
        rpc = subprocess.Popen([pi, '--mode', 'rpc', '--offline', '--no-approve', '--no-mcp', '-nc', '-ne',
                                '--no-skills', '--no-prompt-templates', '-e', extension, '--provider', 'media-probe',
                                '--model', 'local', '--session-dir', str(root / 'rpc-sessions')],
                               cwd=root, env=rpc_env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            rpc.stdin.write(json.dumps({'id': 'native', 'type': 'prompt', 'message': 'RPC_NATIVE',
                                        'images': [{'type': 'image', 'mimeType': 'image/png', 'data': PNG[:40] + '\n' + PNG[40:]}]}) + '\n')
            rpc.stdin.flush()
            until = time.monotonic() + 8
            while time.monotonic() < until:
                rpc_rows = [json.loads(line) for line in rpc_trace.read_text().splitlines()] if rpc_trace.exists() else []
                if any(r['event'] == 'settled' for r in rpc_rows):
                    break
                time.sleep(0.02)
            assert any(r['event'] == 'provider' and len(r['latest']['images']) == 1 for r in rpc_rows), rpc_rows
            assert not any(r['event'] == 'reserved' for r in rpc_rows), rpc_rows
            rpc_provider = next(r for r in rpc_rows if r['event'] == 'provider')
            assert rpc_provider['latest']['images'][0]['sha256'] == hashlib.sha256(base64.b64decode(PNG)).hexdigest()
            scenarios.append({'name': 'rpc_native_images', 'providerImageCount': 1, 'interactiveDraftAttached': False})
        finally:
            rpc.terminate()
            rpc.communicate(timeout=5)

        no_auth_trace = root / 'no-auth.jsonl'
        no_auth_env = {**env, 'MEDIA_PROBE_LOG': str(no_auth_trace), 'MEDIA_PROBE_NO_AUTH': '1'}
        no_auth = subprocess.run([pi, '--mode', 'json', '-p', '--offline', '--no-approve', '--no-mcp', '-nc', '-ne',
                                  '--no-skills', '--no-prompt-templates', '-e', extension, '--provider', 'media-probe',
                                  '--model', 'local', '--session-dir', str(root / 'no-auth-sessions'), 'NO_AUTH'],
                                 cwd=root, env=no_auth_env, capture_output=True, text=True, timeout=8)
        no_auth_rows = [json.loads(line) for line in no_auth_trace.read_text().splitlines()] if no_auth_trace.exists() else []
        assert not any(r['event'] == 'provider' for r in no_auth_rows), no_auth_rows
        assert 'API key' in no_auth.stderr or 'auth' in no_auth.stderr.lower(), (no_auth.returncode, no_auth.stdout, no_auth.stderr)
        scenarios.append({'name': 'no_auth', 'providerCalls': 0, 'exitCode': no_auth.returncode,
                          'stderr': no_auth.stderr.strip(), 'interactiveRetentionTested': False})

        # 双重证据：落盘文件独立解析，不用 message_end 或内存 entries 代替。
        providers = [r for r in rows if r['event'] == 'provider']
        latest = {r['latest']['text']: r['latest'] for r in providers}
        image_digest = lambda data: {'mime': 'image/png', 'sha256': hashlib.sha256(base64.b64decode(data)).hexdigest()}
        assert latest['MEDIA_NATIVE']['images'] == [image_digest(NATIVE_PNG), image_digest(PNG)]
        assert latest['MEDIA_STRIP']['images'] == []
        assert latest['MEDIA_REPLACE']['images'] == latest['MEDIA_NATIVE']['images'][:1]
        assert 'MEDIA_HANDLED' not in latest
        assert any(r['event'] == 'input' and r['source'] == 'extension' and r['text'] == 'MEDIA_AMBIGUOUS' for r in rows), rows
        ambiguous_result = next(r for r in rows if r['event'] == 'reconcile' and r['ambiguous'])
        assert ambiguous_result['state'] == 'unconfirmed' and ambiguous_result['retained']
        assert all(r['returned'] == 'undefined' for r in rows if r['event'] == 'explicit')
        observed = [r for r in rows if r['event'] == 'user_end']
        assert len(observed) == len(disk_users)
        assert all(len(r['visibleUserIds']) == index for index, r in enumerate(observed)), observed
        for text in ('MEDIA_TEXT', 'MEDIA_NATIVE', 'MEDIA_QUEUE_steer', 'MEDIA_QUEUE_followUp'):
            assert sum(r['text'] == text for r in observed) == 1, (text, observed)
        assert not any(r['text'] == 'MEDIA_ABORT' for r in observed)
        digest = lambda b: hashlib.sha256(base64.b64decode(b['data'])).hexdigest()
        disk_summary = [{'id': r['id'], 'text': ''.join(b['text'] for b in r['content'] if b['type'] == 'text'),
                         'images': [{'mime': b['mimeType'], 'sha256': digest(b)} for b in r['content'] if b['type'] == 'image']}
                        for r in disk_users]
        for text in ('MEDIA_TEXT', 'MEDIA_NATIVE', '', 'MEDIA_QUEUE_steer', 'MEDIA_QUEUE_followUp', 'MEDIA_PROVIDER_ERROR'):
            disk = next(r for r in disk_summary if r['text'] == text)
            assert latest[text] == {k: disk[k] for k in ('text', 'images')}, (text, latest[text], disk)
        assert all(r['retainedImageCount'] > 0 for r in rows + interactive_no_auth_rows
                   if r['event'] == 'reconcile' and r['retained'])
        assert sum(r['text'] == '' for r in observed) == (6 if edges else 2), observed
        if edges:
            assert any(r['event'] == 'extension_association' and not r['own'] and not r['value']['text'] for r in rows)
            for text, expected_count in (('MEDIA_PRE_QUEUE', 2), ('MEDIA_PRE_HANDLED', 1)):
                assert sum(r['text'] == text for r in observed) == expected_count
                assert sum(r['latest']['text'] == text for r in providers) == expected_count
                assert sum(r['text'] == text for r in disk_summary) == expected_count
                # 独立前置发送确实已在 reserve 之前通过公共 input 被观察，不只检查最终状态。
                foreign = next(i for i, r in enumerate(rows) if r['event'] == 'extension_association' and r['value']['text'] == text)
                reserved = next(i for i, r in enumerate(rows) if r['event'] == 'reserved' and r['expected']['text'] == text)
                assert foreign < reserved, (text, foreign, reserved)
            assert sum(r['latest']['text'] == '' for r in providers) == 6
            assert sum(r['text'] == '' for r in disk_summary) == 6
            changed = [r for r in rows if r['event'] == 'extension_association' and r['value']['text'] == '前置扩展改写纯图文字']
            assert len(changed) == 1 and not changed[0]['own'], changed
        assert sum(r['event'] == 'discard_cancelled' for r in rows) == 1
        return {'schema': 3, 'command': f'MEDIA_PROBE_PRECEDING={int(preceding)} MEDIA_PROBE_EDGES={int(edges)} python3 tests/host/media-submission.py {pi}',
                'host': subprocess.run([pi, '--version'], capture_output=True, text=True, check=True).stdout.strip(),
                'baseline': {'result': 'failed', 'reason': '旧探针显示 Radius 首次启动认证选择，未触发 input；隔离 settings.radiusIntroShown 后可运行'},
                'abortEditorRestored': 'MEDIA_ABORT' in abort_screen,
                'scenarios': scenarios, 'providerRequests': providers, 'sessionDiskUsers': disk_summary,
                'events': rows, 'rpcEvents': rpc_rows, 'noAuthEvents': no_auth_rows, 'interactiveNoAuthEvents': interactive_no_auth_rows,
                'gate': {'status': 'AWAITING_MAIN_REVIEW', 'requiredScenarioFailures': [],
                         'untested': ['native Ctrl+V 操作系统剪贴板路径未实测（不启用自动识别）'],
                         'capabilityLimitations': ['已调用sendUserMessage或返回input transform后，公开API无逐次未送达回执；不提供该类自动回ready',
                                                   '前置扩展若handled且隐藏其自身发送，后置观察器看不到input；公共API无全局来源事务ID'],
                         'recovery': {'localPreflightReadyAndUserRetry': True,
                                      'afterHostDispatchReady': 'UNSUPPORTED：无公开逐次未送达回执；handled/中断/无授权保留unconfirmed，不能以队列空或无记录假ready'},
                         'supportedBoundary': ['同内容其他来源歧义进入unconfirmed，保留payload、不重发，人工discard',
                                               '后置handled/替换/剥图保留；剥图组合明确不支持，不宣称阻止纯文本提交'],
                         'attributionCaveat': '唯一归因使用本发行包实测的user事件对象身份、session/branch epoch、游标和独立JSONL；无公开attempt事务回执，不保证未来发行版对象身份'}}


if __name__ == '__main__':
    result = run(sys.argv[1] if len(sys.argv) > 1 else shutil.which('pi'))
    encoded = json.dumps(result, ensure_ascii=False, indent=2) + '\n'
    if len(sys.argv) > 2:
        Path(sys.argv[2]).write_text(encoded)
        print(json.dumps({k: result[k] for k in ('host', 'scenarios', 'gate')}, ensure_ascii=False, indent=2))
    else:
        print(encoded)
