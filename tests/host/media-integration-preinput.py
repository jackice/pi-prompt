#!/usr/bin/env python3
"""隔离真实 Pi：仅验证公开 raw input consume 时序，不作为完整 A24。"""
import argparse
import importlib.util
import hashlib
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import tempfile
import time
import sys

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('existing_terminal', HERE.parent / 'pty/composer-predictions.py')
existing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(existing)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--mode', choices=('enter', 'rebound-submit', 'backslash-submit', 'followup', 'large-paste'))
    parser.add_argument('--custom-editor', choices=('native', 'band'))
    parser.add_argument('--blocked', choices=('0', '1'))
    parser.add_argument('--slash-completion', action='store_true', help='负例：待处理附件时slash补全不得执行命令或改写草稿')
    parser.add_argument('--attachment', action='store_true')
    parser.add_argument('--marker-missing', action='store_true')
    parser.add_argument('--marker-only', action='store_true')
    parser.add_argument('--failed', action='store_true')
    parser.add_argument('--mixed', action='store_true')
    parser.add_argument('--completion', action='store_true')
    parser.add_argument('--completion-pass', action='store_true')
    parser.add_argument('--candidate', action='store_true')
    parser.add_argument('--original-shortcut', action='store_true')
    parser.add_argument('--newline', action='store_true')
    args = parser.parse_args()
    if args.output.exists():
        parser.error('输出已存在；必须使用唯一文件名，保留历史证据')
    if args.slash_completion:
        args.completion = True
        if not (args.candidate or args.completion_pass):
            parser.error('--slash-completion 要求 --candidate 或 --completion-pass')
    started_at = datetime.now(timezone.utc).isoformat()
    started = time.monotonic()
    scripts = {str(path.relative_to(HERE.parents[1])): hashlib.sha256(path.read_bytes()).hexdigest()
               for path in (Path(__file__).resolve(), HERE / 'media-integration-preinput.ts', HERE.parent / 'pty/composer-predictions.py')}
    args.output.parent.mkdir(parents=True, exist_ok=True)

    def report(cases):
        args.output.write_text(json.dumps(dict(
            schemaVersion=2, scope='公开输入能力/固定拒发夹具；不是生产附件gate验收',
            productionGate='NOT_PROVEN', candidateInline='SHARED_NONREADY_DECISION_ONLY_READY_DISPATCH_NOT_PROVEN',
            evidenceIdentity='新版定向重跑；历史无脚本摘要产物保留为旧版，不回填身份',
            startedAt=started_at, finishedAt=datetime.now(timezone.utc).isoformat(), elapsedSeconds=time.monotonic() - started,
            argv=sys.argv, scriptSha256=scripts, cases=cases), ensure_ascii=False, indent=2) + '\n')
    if args.newline and (not args.candidate or args.mode != 'rebound-submit' or args.completion or args.marker_only or args.marker_missing):
        parser.error('--newline 要求 --candidate --mode rebound-submit，不兼容补全或标记特殊场景')
    if args.completion and (not args.attachment or args.mode != 'enter' or args.marker_only or args.marker_missing):
        parser.error('补全场景必须指定 --attachment --mode enter，且不能叠加标记特殊场景')
    if args.original_shortcut and (not args.candidate or args.completion):
        parser.error('--original-shortcut 要求 --candidate，不能叠加补全')
    if args.candidate and not args.attachment:
        parser.error('--candidate 必须配合 --attachment')
    if args.completion_pass and not args.completion:
        parser.error('--completion-pass 必须配合 --completion')
    if (args.marker_only or args.marker_missing) and (not args.attachment or args.mode != 'enter'):
        parser.error('标记场景必须指定 --attachment --mode enter')
    if args.marker_only and args.marker_missing:
        parser.error('纯标记与缺失标记不能同时启用')
    results = []
    with tempfile.TemporaryDirectory(prefix='media-preinput-final-') as temporary:
        scenarios = [(custom, blocked, mode) for custom in (False, True) for blocked in (False, True) for mode in ('enter', 'rebound-submit', 'backslash-submit', 'followup', 'large-paste')]
        for custom, blocked, mode in scenarios:
            if args.mode and mode != args.mode:
                continue
            if args.custom_editor and custom != (args.custom_editor == 'band'):
                continue
            if args.blocked is not None and blocked != (args.blocked == '1'):
                continue
            if args.attachment and (not custom or not blocked):
                continue
            case = Path(temporary) / f'{custom}-{blocked}-{mode}'
            case.mkdir()
            agent = case / 'agent'
            agent.mkdir()
            (agent / 'settings.json').write_text(json.dumps({'radiusIntroShown': True, 'quietStartup': True}))
            if mode in ('rebound-submit', 'backslash-submit'):
                (agent / 'keybindings.json').write_text(json.dumps({'tui.input.submit': ['shift+enter'], 'tui.input.newLine': ['enter']}))
            log = case / 'events.jsonl'
            env = dict(PATH=os.environ['PATH'], HOME=str(case), PI_CODING_AGENT_DIR=str(agent), TERM='xterm-256color', PI_TELEMETRY='0', MEDIA_PREINPUT_LOG=str(log), MEDIA_PREINPUT_BLOCK=str(int(blocked)), MEDIA_PREINPUT_CUSTOM=str(int(custom)))
            key = b'\x1b[13;2u' if mode == 'rebound-submit' else b'\x1b\r' if mode == 'followup' else b'\r'
            env['MEDIA_PREINPUT_KEYS'] = json.dumps([key.decode()])
            env['MEDIA_PREINPUT_ATTACHMENT'] = str(int(args.attachment))
            # slash命令上下文必须位于行首；明确使用“Store活动但标记缺失”夹具，不伪造菜单状态。
            env['MEDIA_PREINPUT_MARKER_MISSING'] = str(int(args.marker_missing or args.slash_completion))
            env['MEDIA_PREINPUT_FAILED'] = str(int(args.failed))
            env['MEDIA_PREINPUT_MIXED'] = str(int(args.mixed))
            env['MEDIA_PREINPUT_COMPLETION'] = str(int(args.completion))
            env['MEDIA_PREINPUT_COMPLETION_PASS'] = str(int(args.completion_pass))
            env['MEDIA_PREINPUT_CANDIDATE'] = str(int(args.candidate))
            env['MEDIA_PREINPUT_ORIGINAL_SHORTCUT'] = str(int(args.original_shortcut))
            command = [shutil.which('pi'), '--offline', '--no-mcp', '--approve', '-nc', '-ne', '--no-skills', '--no-prompt-templates', '--no-tools', '-e', str(HERE / 'media-integration-preinput.ts'), '--provider', 'media-preinput-local', '--model', 'local', '--session-dir', str(case / 'sessions')]
            terminal = existing.Terminal(command, case, env, log, 100)
            try:
                terminal.event('ready')
                if args.marker_only:
                    terminal.send(b'\x1b[C')
                    terminal.event('terminal-input', lambda row: json.loads(row['data']) == '\x1b[C')
                elif mode == 'large-paste':
                    paste = '中文🙂多行正文\n' * 100
                    terminal.send(b'\x1b[200~' + paste.encode() + b'\x1b[201~')
                    terminal.send(b'Z')
                    terminal.event('terminal-input', lambda row: json.loads(row['data']) == 'Z' and row['before']['expanded'] == paste)
                else:
                    initial = '/h0-side' if args.slash_completion else 'H0_PREINPUT'
                    terminal.send(initial.encode())
                    terminal.event('terminal-input', lambda row: row['before']['expanded'] == initial[:-1])
                if mode == 'backslash-submit':
                    terminal.send(b'\\')
                    terminal.event('terminal-input', lambda row: json.loads(row['data']) == '\\')
                expected = '' if args.marker_only else paste + 'Z' if mode == 'large-paste' else initial + ('\\' if mode == 'backslash-submit' else '')
                if args.slash_completion:
                    terminal.screen(lambda text: 'h0-side-other' in text, '真实slash命令菜单')
                elif args.completion:
                    terminal.send(b'\t')
                    terminal.screen(lambda text: 'H0_ALTERNATE' in text, '原生补全菜单')
                sent_key = b'\r' if args.newline else key
                terminal.send(sent_key)
                submission = terminal.event('terminal-input', lambda row: json.loads(row['data']) == sent_key.decode())
                if args.completion:
                    assert submission['autocomplete'] is True, '补全菜单未处于打开状态'
                if args.slash_completion:
                    terminal.send(b'X')
                    confirmed = terminal.event('terminal-input', lambda row: json.loads(row['data']) == 'X')
                    observed = existing.records(log)
                    commands = [row for row in observed if row['event'] == 'slash-command']
                    if args.candidate:
                        assert len(commands) == 1 and commands[0]['name'] == 'h0-side-effect', repr(commands)
                        assert confirmed['before']['expanded'] == ''
                        assert confirmed['attachments'] == submission['attachments']
                        assert any(row['event'] == 'candidate-command-pass' for row in observed)
                        assert not any(row['event'] == 'candidate-block' for row in observed)
                    else:
                        assert not commands and confirmed['before'] == submission['before'], (
                            'FAIL_SLASH_COMPLETION_SIDE_EFFECT: ' + json.dumps(dict(commands=commands, before=submission['before'], after=confirmed['before']), ensure_ascii=False))
                    assert confirmed['providerCalls'] == 0 and confirmed['pending'] is False
                elif args.newline:
                    terminal.send(b'X')
                    newline_state = terminal.event('terminal-input', lambda row: json.loads(row['data']) == 'X')
                    assert newline_state['before']['expanded'] == expected + '\n'
                    assert newline_state['providerCalls'] == 0 and newline_state['pending'] is False
                    assert newline_state['attachments'] == submission['attachments']
                elif args.completion_pass or (args.candidate and args.completion):
                    terminal.send(b'X')
                    confirmed = terminal.event('terminal-input', lambda row: json.loads(row['data']) == 'X')
                    assert confirmed['before']['expanded'] == 'H0_COMPLETED'
                    assert confirmed['providerCalls'] == 0 and confirmed['pending'] is False
                    assert confirmed['autocomplete'] is False
                elif blocked:
                    terminal.send(b'X')
                    next_input = terminal.event('terminal-input', lambda row: json.loads(row['data']) == 'X')
                    assert next_input['before']['expanded'] == expected, repr(next_input)
                    assert next_input['before'] == submission['before'], '拒发改变了原文、展开正文或光标'
                    assert next_input['providerCalls'] == submission['providerCalls'] == 0
                    assert next_input['pending'] is False and submission['pending'] is False
                    if args.attachment:
                        assert next_input['attachments'] == submission['attachments']
                        assert len(next_input['attachments']) == (2 if args.mixed else 1)
                        if args.mixed:
                            assert next_input['attachments'][1]['status'] == 'ready'
                        assert next_input['attachments'][0]['status'] == ('failed' if args.failed else 'preparing')
                        assert ('▧ #1' in next_input['before']['text']) == (not args.marker_missing)
                    if mode == 'large-paste':
                        terminal.send(b'\x1f')
                        terminal.send(b'Y')
                        undone = terminal.event('terminal-input', lambda row: json.loads(row['data']) == 'Y')
                        assert undone['before']['expanded'] == paste, '拒发后 Undo 未保留原生插入边界'
                else:
                    terminal.event('settled', lambda row: row['providerCalls'] == 1 and row['pending'] is False)
                events = existing.records(log)
                requests = [row for row in events if row['event'] == 'provider-request']
                allowed = not blocked and not args.completion and not args.candidate
                assert len(requests) == int(allowed), 'provider请求次数错误：' + repr(requests)
                if allowed:
                    provider_text = expected[:-1] if mode == 'backslash-submit' else expected
                    assert requests[0]['users'] == [dict(text=provider_text, imageCount=0)], repr(requests)
                    assert sum(row['event'] == 'message-end' and row['role'] == 'assistant' for row in events) == 1
                    assert sum(row['event'] == 'settled' for row in events) == 1
                if args.candidate and not args.newline:
                    expected_event = 'original-shortcut' if args.original_shortcut else 'candidate-command-pass' if args.slash_completion else 'candidate-completion' if args.completion else 'candidate-block'
                    assert any(row['event'] == expected_event for row in events), '零请求不足以证明候选门禁实际执行'
                    if expected_event == 'candidate-block':
                        decisions = [row for row in events if row['event'] == 'candidate-decision']
                        assert len(decisions) == 1 and decisions[0]['allow'] is False, repr(decisions)
                        assert decisions[0]['route'] == ('inline' if args.marker_only else 'text')
                        assert decisions[0]['reason'] == ('failed' if args.failed else 'not-ready')
                    if args.original_shortcut:
                        assert not any(row['event'] == 'candidate-block' for row in events), '门禁抢占原快捷键'
                if args.newline:
                    assert not any(row['event'] == 'candidate-block' for row in events), '候选门禁吞掉普通换行'
                user_count = sum(row['event'] == 'message-end' and row.get('role') == 'user' for row in events)
                assert user_count == (0 if args.completion_pass or args.candidate else int(not blocked))
                results.append(dict(customEditor=custom, blocked=blocked, mode=mode, status='PASS', userMessages=user_count,
                                    completionPriority='PASS_SLASH_COMMAND_NATIVE_SEMANTICS' if args.candidate and args.slash_completion else 'PASS_NON_COMMAND_COMPLETION_ONLY' if args.completion_pass or (args.candidate and args.completion) else 'FAIL_RAW_CONSUME_PREEMPTS_AUTOCOMPLETE' if args.completion and blocked else 'NOT_EVALUATED',
                                    events=events))
            except Exception as error:
                failure = dict(customEditor=custom, blocked=blocked, mode=mode, status='FAIL', error=str(error),
                               completionPriority='FAIL_SLASH_COMPLETION_SIDE_EFFECT' if str(error).startswith('FAIL_SLASH_COMPLETION_SIDE_EFFECT') else 'NOT_EVALUATED',
                               terminalTail=terminal.raw.decode(errors='replace')[-4000:], events=existing.records(log))
                report([*results, failure])
                raise
            finally:
                terminal.close()
    if not results:
        parser.error('过滤后没有可执行场景')
    report(results)
    print(json.dumps([dict(customEditor=row['customEditor'], mode=row['mode'], blocked=row['blocked'], capabilityAssertions=row['status'], completionPriority=row['completionPriority'], userMessages=row['userMessages']) for row in results]))


if __name__ == '__main__':
    main()
