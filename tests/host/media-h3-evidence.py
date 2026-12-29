#!/usr/bin/env python3
"""H3 生产证据：真实 Pi 宿主 + 生产 index.ts 提交 ready 图片/视频并核对 custom entry。"""
import argparse
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

if not __debug__:
    raise RuntimeError("禁止 Python -O 跳过验收")

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('h3_existing_host', HERE / 'media-h4-text.py')
existing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(existing)
rows = existing.rows


def session_entries(host):
    session_files = sorted(host.sessions.rglob('*.jsonl'))
    assert session_files, 'missing session jsonl'
    entries = []
    for path in session_files:
        entries.extend(rows(path))
    return entries


def check_binding(entries, provider_latest, expected_sha):
    users = [row for row in entries if row.get('type') == 'message' and row.get('message', {}).get('role') == 'user']
    customs = [row for row in entries if row.get('type') == 'custom' and row.get('customType') == 'pi-prompt.attachments']
    assert len(users) == 1, ('user count', len(users))
    assert len(customs) == 1, ('metadata count', len(customs))
    user = users[0]
    meta = customs[0]['data']
    assert meta['version'] == 1 and meta['userEntryId'] == user['id'], 'user binding mismatch'
    assert len(meta['attachments']) == 1, 'attachment count'
    attachment = meta['attachments'][0]
    assert attachment['imageIndex'] == 0, 'imageIndex mismatch'
    assert attachment['imageSha256'] == expected_sha, 'hash mismatch'
    assert provider_latest['images'][0]['sha256'] == expected_sha, 'provider hash mismatch'
    return len(customs), meta, user['id']


def text_case(pi, root):
    root.mkdir(parents=True, exist_ok=True)
    host = existing.Host(pi, root / 'host')
    try:
        host.command('add ' + json.dumps(str(host.files[0]), ensure_ascii=False))
        host.screen_until(lambda text: '2×2' in text, '附件未准备完成')
        mark = host.mark()
        host.tmux('send-keys', '-l', 'H3_EVIDENCE')
        host.tmux('send-keys', 'Enter')
        host.wait_event('settled', mark[0], lambda row: row.get('event') == 'settled')
        host.barrier()
        entries = session_entries(host)
        trace_events = rows(host.trace)[mark[0]:]
        provider_rows = [row for row in trace_events if row.get('event') == 'provider']
        assert len(provider_rows) == 1, 'provider count'
        assert provider_rows[0]['latest']['text'] == 'H3_EVIDENCE'
        metadata_count, meta, user_id = check_binding(entries, provider_rows[0]['latest'], existing.digest(host.a)['sha256'])
        assert meta['attachments'][0]['kind'] == 'image'
        assert meta['attachments'][0]['title'] == host.files[0].name
        assert meta['attachments'][0]['width'] == 2 and meta['attachments'][0]['height'] == 2
        return {
            'name': 'text-image', 'status': 'PASS', 'userEntryId': user_id, 'metadata': meta,
            'provider': provider_rows[0]['latest'], 'metadataCount': metadata_count,
            'sessionEntries': json.loads(json.dumps(entries).replace(str(host.work), '<workspace>')),
        }
    finally:
        host.close()


def pure_image_case(pi, root):
    root.mkdir(parents=True, exist_ok=True)
    host = existing.Host(pi, root / 'host')
    try:
        host.command('add ' + json.dumps(str(host.files[0]), ensure_ascii=False))
        host.screen_until(lambda text: '2×2' in text, '附件未准备完成')
        mark = host.mark()
        host.command('send')
        host.wait_event('settled', mark[0], lambda row: row.get('event') == 'settled')
        host.empty()
        entries = session_entries(host)
        trace_events = rows(host.trace)[mark[0]:]
        provider_rows = [row for row in trace_events if row.get('event') == 'provider']
        assert len(provider_rows) == 1, 'pure provider count'
        assert provider_rows[0]['latest']['text'] == '' and len(provider_rows[0]['latest']['images']) == 1
        metadata_count, meta, user_id = check_binding(entries, provider_rows[0]['latest'], existing.digest(host.a)['sha256'])
        assert meta['attachments'][0]['kind'] == 'image'
        return {
            'name': 'pure-image-send', 'status': 'PASS', 'userEntryId': user_id, 'metadata': meta,
            'provider': provider_rows[0]['latest'], 'metadataCount': metadata_count,
            'sessionEntries': json.loads(json.dumps(entries).replace(str(host.work), '<workspace>')),
        }
    finally:
        host.close()


def video_case(pi, root, video_fixture):
    root.mkdir(parents=True, exist_ok=True)
    host = existing.Host(pi, root / 'host', video_config={
        'enabled': True,
        'ffmpegPath': shutil.which('ffmpeg') or 'ffmpeg',
        'ffprobePath': shutil.which('ffprobe') or 'ffprobe',
    })
    try:
        host.command('add ' + json.dumps(str(video_fixture), ensure_ascii=False))
        host.screen_until(lambda text: '960×360' in text, '视频拼图未准备完成')
        mark = host.mark()
        host.tmux('send-keys', '-l', 'H3_VIDEO')
        host.tmux('send-keys', 'Enter')
        host.wait_event('settled', mark[0], lambda row: row.get('event') == 'settled')
        host.barrier()
        entries = session_entries(host)
        trace_events = rows(host.trace)[mark[0]:]
        provider_rows = [row for row in trace_events if row.get('event') == 'provider']
        assert len(provider_rows) == 1, 'video provider count'
        latest = provider_rows[0]['latest']
        assert latest['text'] == 'H3_VIDEO' and len(latest['images']) == 1
        metadata_count, meta, user_id = check_binding(entries, latest, latest['images'][0]['sha256'])
        attachment = meta['attachments'][0]
        assert attachment['kind'] == 'video', 'video kind mismatch'
        assert attachment['mimeType'] == 'image/png', 'video sheet mime'
        assert attachment['width'] == 960 and attachment['height'] == 360, 'video sheet dimensions'
        video = attachment.get('video')
        assert video and 0 < video['durationSeconds'] <= 5 and 1 <= video['frameCount'] <= 12, 'video metadata'
        return {
            'name': 'video-contact-sheet', 'status': 'PASS', 'userEntryId': user_id, 'metadata': meta,
            'provider': latest, 'metadataCount': metadata_count,
            'sessionEntries': json.loads(json.dumps(entries).replace(str(host.work), '<workspace>')),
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
    result = {'scope': 'production H3 attachment evidence custom entry', 'hostVersion': version, 'status': 'FAIL', 'scenarios': []}
    with tempfile.TemporaryDirectory(prefix='pi-h3-', dir='/tmp') as temporary:
        root = Path(temporary) / 'cases'
        root.mkdir(parents=True)
        result['scenarios'].append(text_case(args.pi, root / 'text'))
        result['scenarios'].append(pure_image_case(args.pi, root / 'pure'))
        if args.video_fixture.exists():
            result['scenarios'].append(video_case(args.pi, root / 'video', args.video_fixture))
        else:
            result['scenarios'].append({'name': 'video-contact-sheet', 'status': 'NOT_RUN', 'reason': 'missing video fixture'})
    result['status'] = 'PASS' if all(s['status'] == 'PASS' for s in result['scenarios']) else 'FAIL'
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({'status': result['status'], 'scenarios': [
        {key: value for key, value in scenario.items() if key != 'sessionEntries'} for scenario in result['scenarios']
    ]}, ensure_ascii=False, indent=2))
    return 0 if result['status'] == 'PASS' else 1


if __name__ == '__main__':
    raise SystemExit(main())
