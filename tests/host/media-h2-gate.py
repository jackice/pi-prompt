#!/usr/bin/env python3
"""H2 生产前置门禁：真实 Pi 宿主 + 生产 index.ts 的 failed 与 reserved 负例。"""
import argparse
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

if not __debug__:
    raise RuntimeError('禁止 Python -O 跳过验收')

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('h2_existing_host', HERE / 'media-h4-text.py')
existing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(existing)
rows = existing.rows


def failed_case(pi, root):
    host = existing.Host(pi, root)
    try:
        missing = host.work / 'missing.png'
        host.command('add ' + json.dumps(str(missing)))
        host.screen_until(lambda text: 'failed' in text.lower() or '失败' in text, '未观察到附件失败')
        mark = host.mark()
        host.tmux('send-keys', '-l', 'H2_BLOCKED')
        host.tmux('send-keys', 'Enter')
        screen = host.screen_until(
            lambda text: ('不提交' in text or '准备失败' in text) and 'H2_BLOCKED' in text,
            '未观察到门禁阻断提示与原草稿保留',
        )
        time.sleep(0.5)
        counts = host.counts()
        assert counts == mark[2], ('counts changed', mark[2], counts)
        assert 'H2_BLOCKED' in screen and '▧ #1' in screen, 'draft or marker lost after block'
        return {
            'name': 'failed', 'status': 'PASS', 'failedStatusObserved': True, 'blocked': True,
            'editorAfter': 'H2_BLOCKED', 'markerStillVisible': True, 'counts': counts,
            'events': json.loads(json.dumps(rows(host.trace)).replace(str(host.work), '<workspace>')),
        }
    finally:
        host.close()


def reserved_case(pi, root):
    host = existing.Host(pi, root)
    try:
        host.command('add ' + json.dumps(str(host.files[0]), ensure_ascii=False))
        host.screen_until(lambda text: '2×2' in text, '附件未准备完成')
        start = len(rows(host.trace))
        host.tmux('send-keys', '-l', 'HOLD_RESERVED')
        host.tmux('send-keys', 'Enter')
        provider = host.wait_event('provider', start, lambda row: row.get('latest', {}).get('text') == 'HOLD_RESERVED')
        assert len(provider['latest']['images']) == 1, 'first submission missing extension image'
        mark = host.mark()
        host.tmux('send-keys', '-l', 'H2_NEW_DRAFT')
        host.tmux('send-keys', 'Enter')
        screen = host.screen_until(
            lambda text: '待确认' in text and 'H2_NEW_DRAFT' in text and 'HOLD_RESERVED' in text,
            '未观察到 reserved 期间阻断与新草稿保留',
        )
        counts = host.counts()
        assert counts == mark[2], ('reserved counts changed', mark[2], counts)
        assert counts['provider'] == 1, ('reserved provider count', counts)
        host.release.write_text('1')
        host.wait_event('settled', start, lambda row: row.get('event') == 'settled')
        return {
            'name': 'reserved', 'status': 'PASS', 'blocked': True, 'editorAfter': 'H2_NEW_DRAFT',
            'providerCount': counts['provider'], 'counts': counts,
            'screenContainsOldAndNew': 'HOLD_RESERVED' in screen and 'H2_NEW_DRAFT' in screen,
            'events': json.loads(json.dumps(rows(host.trace)).replace(str(host.work), '<workspace>')),
        }
    finally:
        host.close()


def followup_case(pi, root):
    host = existing.Host(pi, root)
    try:
        host.command('add ' + json.dumps(str(host.files[0]), ensure_ascii=False))
        host.screen_until(lambda text: '2×2' in text, '附件未准备完成')
        mark = host.mark()
        host.tmux('send-keys', '-l', 'H2_FOLLOWUP')
        host.tmux('send-keys', '-l', '\x1b\r')
        screen = host.screen_until(
            lambda text: '暂不支持 Alt+Enter' in text and 'H2_FOLLOWUP' in text,
            'followUp 未被阻断或草稿丢失',
        )
        time.sleep(0.4)
        counts = host.counts()
        assert counts == mark[2], ('followup counts changed', mark[2], counts)
        assert '▧ #1' in screen, 'followup marker missing'
        return {
            'name': 'followUp', 'status': 'PASS', 'blocked': True, 'editorAfter': 'H2_FOLLOWUP',
            'markerStillVisible': True, 'counts': counts,
            'events': json.loads(json.dumps(rows(host.trace)).replace(str(host.work), '<workspace>')),
        }
    finally:
        host.close()


def third_party_case(pi, root, mode, load):
    root.mkdir(parents=True, exist_ok=True)
    third_party = HERE / 'media-h2-third-party.ts'
    third_log = root / 'third-party.jsonl'
    env = {'MEDIA_H2_THIRD_PARTY_MODE': mode, 'MEDIA_H2_THIRD_PARTY_LOG': str(third_log)}
    if load == 'before':
        host = existing.Host(pi, root / 'host', pre_extensions=(third_party,), extra_env=env)
    else:
        host = existing.Host(pi, root / 'host', extra_extensions=(third_party,), extra_env=env)
    try:
        host.command('add ' + json.dumps(str(host.files[0]), ensure_ascii=False))
        host.screen_until(lambda text: '2×2' in text, '附件未准备完成')
        mark = host.mark()
        text = 'H2_TP_' + mode
        host.tmux('send-keys', '-l', text)
        host.tmux('send-keys', 'Enter')
        if mode == 'propagate':
            host.wait_event('settled', mark[0], lambda row: row.get('event') == 'settled')
            events = rows(host.trace)[mark[0]:]
            provider = [row for row in events if row.get('event') == 'provider']
            assert len(provider) == 1, 'propagate provider count'
            latest = provider[0]['latest']
            assert latest['text'] == text and len(latest['images']) == 1, 'propagate payload mismatch'
            assert latest['images'][0]['sha256'] == existing.digest(host.a)['sha256'], 'propagate image hash mismatch'
            assert host.counts()['provider'] == 1 and host.counts()['disk'] == 1
            host.empty()
            result = {'name': f'third-party-{mode}-{load}', 'status': 'PASS', 'delivered': True,
                      'payload': latest, 'counts': host.counts(),
                      'events': json.loads(json.dumps(rows(host.trace)).replace(str(host.work), '<workspace>'))}
            return result
        time.sleep(0.6)
        counts = host.counts()
        if mode == 'strip':
            events = rows(host.trace)[mark[0]:]
            provider = [row for row in events if row.get('event') == 'provider']
            assert len(provider) == 1 and provider[0]['latest']['text'] == text, 'strip provider mismatch'
            expected_images = 1 if load == 'before' else 0
            assert len(provider[0]['latest']['images']) == expected_images, (
                'strip images mismatch', load, len(provider[0]['latest']['images']))
            assert counts['provider'] == 1 and counts['disk'] == 1, 'strip counts'
            if expected_images == 1:
                host.empty()
                delivered = True
                unconfirmed = False
            else:
                host.command('status')
                screen = host.screen()
                assert '未确认' in screen or '待确认' in screen, 'strip should remain unconfirmed/reserved'
                delivered = False
                unconfirmed = True
            return {
                'name': f'third-party-{mode}-{load}', 'status': 'PASS', 'delivered': delivered,
                'providerSawImages': expected_images, 'unconfirmedRetained': unconfirmed, 'counts': counts,
                'events': json.loads(json.dumps(rows(host.trace)).replace(str(host.work), '<workspace>')),
            }
        if mode == 'handled':
            assert counts['provider'] == 0 and counts['user'] == 0 and counts['disk'] == 0, ('handled counts', counts)
            host.command('status')
            screen = host.screen()
            expected = '未确认' if load == 'after' else '空闲'
            assert expected in screen, f'handled {load} status missing {expected}'
            return {
                'name': f'third-party-{mode}-{load}', 'status': 'PASS', 'delivered': False,
                'blocked': True, 'statusExpected': expected, 'counts': counts,
                'events': json.loads(json.dumps(rows(host.trace)).replace(str(host.work), '<workspace>')),
            }
        raise AssertionError(mode)
    finally:
        host.close()


def no_marker_case(pi, root):
    host = existing.Host(pi, root)
    try:
        host.command('add ' + json.dumps(str(host.files[0]), ensure_ascii=False))
        host.screen_until(lambda text: '2×2' in text, '附件未准备完成')
        screen = host.screen()
        assert '╰─ ▧' not in screen, 'command add unexpectedly created inline marker'
        mark = host.mark()
        host.tmux('send-keys', 'Enter')
        blocked = host.screen_until(lambda text: '没有可提交的正文或附件标记' in text, '无 marker 空 Enter 未拒绝')
        time.sleep(0.3)
        counts = host.counts()
        assert counts == mark[2], ('no-marker counts changed', mark[2], counts)
        assert '▧ #1' in blocked, 'ready attachment widget missing'
        return {
            'name': 'no-marker-ready-store', 'status': 'PASS', 'blocked': True,
            'markerAbsent': True, 'counts': counts,
            'events': json.loads(json.dumps(rows(host.trace)).replace(str(host.work), '<workspace>')),
        }
    finally:
        host.close()


def large_paste_undo_case(pi, root):
    host = existing.Host(pi, root)
    try:
        missing = host.work / 'missing.png'
        host.command('add ' + json.dumps(str(missing)))
        host.screen_until(lambda text: 'failed' in text.lower() or '失败' in text, '未观察到附件失败')
        mark = host.mark()
        paste = 'PASTE_LINE_ONE\nPASTE_LINE_TWO\n'
        host.tmux('send-keys', '-l', '\x1b[200~' + paste + '\x1b[201~')
        host.tmux('send-keys', '-l', 'Q')
        before = host.screen_until(lambda text: 'PASTE_LINE_ONE' in text and 'Q' in text, '大粘贴未进入草稿')
        host.tmux('send-keys', 'Enter')
        blocked = host.screen_until(
            lambda text: '准备失败' in text and 'PASTE_LINE_ONE' in text and 'Q' in text,
            '大粘贴 Enter 未阻断',
        )
        time.sleep(0.2)
        assert host.counts() == mark[2], 'large paste blocked request'
        host.tmux('send-keys', '-l', '\x1f')
        host.tmux('send-keys', '-l', 'W')
        undone = host.screen_until(
            lambda text: 'PASTE_LINE_ONE' in text and 'W' in text and 'Q' not in text,
            '拒发后 Undo 未恢复原生插入边界',
        )
        assert 'PASTE_LINE_TWO' in undone, 'Undo 丢失大粘贴内容'
        assert host.counts() == mark[2], 'large paste undo request'
        return {
            'name': 'large-paste-undo', 'status': 'PASS', 'blocked': True,
            'undoPreservedPaste': True, 'counts': host.counts(),
            'events': json.loads(json.dumps(rows(host.trace)).replace(str(host.work), '<workspace>')),
        }
    finally:
        host.close()


def paste_enter_case(pi, root):
    host = existing.Host(pi, root)
    try:
        missing = host.work / 'missing.png'
        host.command('add ' + json.dumps(str(missing)))
        host.screen_until(lambda text: 'failed' in text.lower() or '失败' in text, '未观察到附件失败')
        mark = host.mark()
        host.tmux('send-keys', '-l', '\x1b[200~H2_PASTE_LINE\n\x1b[201~')
        screen = host.screen_until(lambda text: 'H2_PASTE_LINE' in text, '粘贴文本未进入草稿')
        time.sleep(0.3)
        counts = host.counts()
        assert counts == mark[2], ('paste trailing enter submitted', mark[2], counts)
        host.tmux('send-keys', 'Enter')
        screen = host.screen_until(
            lambda text: '准备失败' in text and 'H2_PASTE_LINE' in text,
            '粘贴后 Enter 未阻断或草稿丢失',
        )
        time.sleep(0.3)
        counts = host.counts()
        assert counts == mark[2], ('post-paste enter counts changed', mark[2], counts)
        assert '▧ #1' in screen, 'paste marker missing'
        return {
            'name': 'paste-trailing-enter', 'status': 'PASS', 'blocked': True,
            'pasteDidNotSubmit': True, 'editorAfter': 'H2_PASTE_LINE', 'counts': counts,
            'events': json.loads(json.dumps(rows(host.trace)).replace(str(host.work), '<workspace>')),
        }
    finally:
        host.close()


def shortcut_case(pi, root):
    host = existing.Host(pi, root, extra_env={'MEDIA_H2_SHORTCUT': '1'})
    try:
        missing = host.work / 'missing.png'
        host.command('add ' + json.dumps(str(missing)))
        host.screen_until(lambda text: 'failed' in text.lower() or '失败' in text, '未观察到附件失败')
        mark = host.mark()
        offset = len(rows(host.trace))
        host.tmux('send-keys', '-l', 'H2_SHORTCUT')
        host.tmux('send-keys', 'F2')
        fired = host.wait_event('shortcut_fired', offset, lambda row: 'H2_SHORTCUT' in row.get('editor', ''))
        time.sleep(0.3)
        fired_rows = [row for row in rows(host.trace)[offset:] if row.get('event') == 'shortcut_fired']
        assert len(fired_rows) == 1, ('shortcut fired count', len(fired_rows))
        counts = host.counts()
        assert counts == mark[2], ('shortcut counts changed', mark[2], counts)
        assert fired.get('editor') == 'H2_SHORTCUT', 'shortcut saw wrong editor draft'
        return {
            'name': 'extension-shortcut', 'status': 'PASS', 'fired': True, 'firedCount': len(fired_rows),
            'editor': fired.get('editor'), 'counts': counts,
            'events': json.loads(json.dumps(rows(host.trace)).replace(str(host.work), '<workspace>')),
        }
    finally:
        host.close()


def rebound_case(pi, root, backslash=False):
    keybindings = {'tui.input.submit': ['shift+enter'], 'tui.input.newLine': ['enter']}
    host = existing.Host(pi, root, keybindings=keybindings, skip_barrier=True)
    try:
        missing = host.work / 'missing.png'
        host.tmux('send-keys', '-l', '/prompt-attach add ' + json.dumps(str(missing)))
        host.tmux('send-keys', '-l', '\x1b[13;2u')
        host.screen_until(lambda text: 'failed' in text.lower() or '失败' in text, '未观察到附件失败')
        mark = host.mark()
        draft = 'H2_BS\\' if backslash else 'H2_REBOUND'
        host.tmux('send-keys', '-l', draft)
        host.tmux('send-keys', '-l', '\r' if backslash else '\x1b[13;2u')
        needle = draft.rstrip('\\')
        screen = host.screen_until(
            lambda text: '准备失败' in text and needle in text,
            '重绑/反斜杠提交未阻断或草稿丢失',
        )
        time.sleep(0.3)
        counts = host.counts()
        assert counts == mark[2], ('rebound counts changed', mark[2], counts)
        assert '▧ #1' in screen, 'rebound marker missing'
        return {
            'name': 'backslash-submit' if backslash else 'rebound-shift-enter',
            'status': 'PASS', 'blocked': True, 'editorAfter': draft,
            'markerStillVisible': True, 'counts': counts,
            'events': json.loads(json.dumps(rows(host.trace)).replace(str(host.work), '<workspace>')),
        }
    finally:
        host.close()


def autocomplete_case(pi, root):
    host = existing.Host(pi, root, extra_env={'MEDIA_H2_COMPLETION': '1'})
    try:
        missing = host.work / 'missing.png'
        host.command('add ' + json.dumps(str(missing)))
        host.screen_until(lambda text: 'failed' in text.lower() or '失败' in text, '未观察到附件失败')
        mark = host.mark()
        host.tmux('send-keys', '-l', 'H2_COMP')
        host.tmux('send-keys', 'Tab')
        host.screen_until(lambda text: 'H2_COMPLETED' in text, '未出现补全菜单')
        host.tmux('send-keys', 'Enter')
        screen = host.screen_until(
            lambda text: 'H2_COMPLETED' in text and '▧ #1' in text and '准备失败' in text,
            'autocomplete 确认后草稿/附件丢失',
        )
        time.sleep(0.3)
        counts = host.counts()
        assert counts == mark[2], ('autocomplete counts changed', mark[2], counts)
        return {
            'name': 'autocomplete', 'status': 'PASS', 'completed': True,
            'editorAfter': 'H2_COMPLETED', 'counts': counts,
            'events': json.loads(json.dumps(rows(host.trace)).replace(str(host.work), '<workspace>')),
        }
    finally:
        host.close()


def nonvision_case(pi, root):
    host = existing.Host(pi, root, extra_env={'MEDIA_H2_MODEL_INPUT': 'text'})
    try:
        host.command('add ' + json.dumps(str(host.files[0]), ensure_ascii=False))
        host.screen_until(lambda text: '2×2' in text, '附件未准备完成')
        mark = host.mark()
        host.tmux('send-keys', '-l', 'H2_NO_VISION')
        host.tmux('send-keys', 'Enter')
        screen = host.screen_until(
            lambda text: '不支持图片' in text and 'H2_NO_VISION' in text,
            '非视觉模型未阻断并保留草稿',
        )
        time.sleep(0.5)
        counts = host.counts()
        assert counts == mark[2], ('nonvision counts changed', mark[2], counts)
        assert '▧ #1' in screen, 'nonvision marker missing'
        return {
            'name': 'nonvision', 'status': 'PASS', 'blocked': True, 'editorAfter': 'H2_NO_VISION',
            'markerStillVisible': True, 'counts': counts,
            'events': json.loads(json.dumps(rows(host.trace)).replace(str(host.work), '<workspace>')),
        }
    finally:
        host.close()


def preparing_case(pi, root, video_fixture):
    root.mkdir(parents=True, exist_ok=True)
    wrapper = root / 'slow-ffmpeg.sh'
    wrapper.write_text('#!/bin/sh\nsleep 0.6\nexec ' + (shutil.which('ffmpeg') or 'ffmpeg') + ' "$@"\n')
    wrapper.chmod(0o755)
    host = existing.Host(pi, root / 'host', video_config={
        'enabled': True,
        'ffmpegPath': str(wrapper),
        'ffprobePath': shutil.which('ffprobe') or 'ffprobe',
    })
    try:
        host.command('add ' + json.dumps(str(host.files[0]), ensure_ascii=False))
        host.screen_until(lambda text: '2×2' in text, '图片附件未准备完成')
        mark = host.mark()
        host.tmux('send-keys', '-l', '/prompt-attach add ' + json.dumps(str(video_fixture), ensure_ascii=False))
        host.tmux('send-keys', 'Enter')
        host.screen_until(lambda text: '准备中' in text and '已加入准备队列' in text, '视频未进入 preparing')
        host.tmux('send-keys', '-l', 'H2_PREPARING')
        host.tmux('send-keys', 'Enter')
        screen = host.screen_until(
            lambda text: '附件仍在准备中' in text and 'H2_PREPARING' in text,
            'preparing/部分 ready 未阻断并保留草稿',
        )
        time.sleep(0.3)
        blocked_counts = host.counts()
        assert blocked_counts == mark[2], ('preparing counts changed', mark[2], blocked_counts)
        assert '▧ #1' in screen and '▧ #2' in screen, 'markers missing during preparing block'
        host.screen_until(lambda text: '960×360' in text, '视频拼图未准备完成')
        offset = len(rows(host.trace))
        host.tmux('send-keys', 'Enter')
        host.wait_event('settled', offset)
        events = rows(host.trace)[offset:]
        provider_rows = [row for row in events if row.get('event') == 'provider']
        user_rows = [row for row in events if row.get('event') == 'user']
        assert len(provider_rows) == 1 and provider_rows[0]['latest']['text'] == 'H2_PREPARING', 'ready retry provider mismatch'
        assert len(provider_rows[0]['latest']['images']) == 2, 'ready retry must include image + video contact sheet'
        assert provider_rows[0]['latest']['images'][0]['sha256'] == existing.digest(host.a)['sha256'], 'image order/hash mismatch'
        assert len(user_rows) == 1 and len(user_rows[0]['images']) == 2, 'disk/user payload mismatch'
        return {
            'name': 'preparing-partial-ready', 'status': 'PASS', 'blocked': True,
            'editorAfter': 'H2_PREPARING', 'markersVisible': True,
            'blockedCounts': blocked_counts, 'readySubmission': {
                'text': provider_rows[0]['latest']['text'],
                'images': provider_rows[0]['latest']['images'],
            },
            'events': json.loads(json.dumps(rows(host.trace)).replace(str(host.work), '<workspace>')),
        }
    finally:
        host.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pi', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--video-fixture', type=Path, default=Path('/tmp/pi-media-dp-fixtures/short.mp4'))
    args = parser.parse_args()
    version = subprocess.run([args.pi, '--version'], capture_output=True, text=True, timeout=10).stdout.strip()
    if version != '1.9.1':
        raise RuntimeError(f'需要 Pi 1.9.1，实际 {version!r}')
    result = {'gate': 'H2 production attachment gate', 'hostVersion': version, 'status': 'FAIL', 'scenarios': []}
    with tempfile.TemporaryDirectory(prefix='pi-h2-', dir='/tmp') as temporary:
        root = Path(temporary) / 'host'
        root.mkdir(parents=True, exist_ok=True)
        result['scenarios'].append(failed_case(args.pi, root / 'failed'))
        result['scenarios'].append(reserved_case(args.pi, root / 'reserved'))
        result['scenarios'].append(nonvision_case(args.pi, root / 'nonvision'))
        result['scenarios'].append(autocomplete_case(args.pi, root / 'autocomplete'))
        result['scenarios'].append(paste_enter_case(args.pi, root / 'paste'))
        result['scenarios'].append(no_marker_case(args.pi, root / 'no-marker'))
        result['scenarios'].append(large_paste_undo_case(args.pi, root / 'large-paste'))
        for mode in ('propagate', 'strip', 'handled'):
            for load in ('before', 'after'):
                result['scenarios'].append(third_party_case(args.pi, root / f'tp-{mode}-{load}', mode, load))
        result['scenarios'].append(shortcut_case(args.pi, root / 'shortcut'))
        result['scenarios'].append(rebound_case(args.pi, root / 'rebound'))
        result['scenarios'].append(rebound_case(args.pi, root / 'backslash', backslash=True))
        result['scenarios'].append(followup_case(args.pi, root / 'followup'))
        if args.video_fixture.exists():
            result['scenarios'].append(preparing_case(args.pi, root / 'preparing', args.video_fixture))
        else:
            result['scenarios'].append({'name': 'preparing-partial-ready', 'status': 'NOT_RUN', 'reason': 'missing video fixture'})
    result['status'] = 'PASS' if all(scenario['status'] == 'PASS' for scenario in result['scenarios']) else 'FAIL'
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({
        'status': result['status'],
        'scenarios': [{key: value for key, value in scenario.items() if key != 'events'} for scenario in result['scenarios']],
    }, ensure_ascii=False, indent=2))
    return 0 if result['status'] == 'PASS' else 1


if __name__ == '__main__':
    raise SystemExit(main())
