#!/usr/bin/env python3
"""真实隔离 Pi、源码 Prompt 与 Metrics/Sources 的首轮 F3 叶子兼容性探针。"""
import argparse
import importlib.util
import hashlib
from datetime import datetime, timezone
import sys
import json
import os
from pathlib import Path
import shutil
import tempfile
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
spec = importlib.util.spec_from_file_location('media_f3_terminal', HERE.parent / 'pty/composer-predictions.py')
terminal = importlib.util.module_from_spec(spec)
spec.loader.exec_module(terminal)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--metadata', choices=('0', '1', 'off', 'failure', 'failure-off'))
    parser.add_argument('--sources', choices=('0', '1'))
    parser.add_argument('--order', choices=('prompt-first', 'metrics-first'))
    parser.add_argument('--first-turn-only', action='store_true', help='只检查首轮，跳过metadata=1的冷却和下一轮恢复')
    args = parser.parse_args()
    if args.output.exists():
        parser.error('输出已存在；必须使用唯一文件名，保留历史证据')
    started_at = datetime.now(timezone.utc).isoformat()
    started = time.monotonic()
    scripts = {str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest()
               for path in (Path(__file__).resolve(), HERE / 'media-integration-f3.ts', HERE.parent / 'pty/composer-predictions.py')}
    results = []
    with tempfile.TemporaryDirectory(prefix='media-f3-h0-') as temporary:
        for sources in ([args.sources == '1'] if args.sources is not None else (False, True)):
            for order in ([args.order] if args.order else ('prompt-first', 'metrics-first')):
                for metadata in ([args.metadata] if args.metadata else ('0', '1', 'off')):
                    name = f'{order}-sources-{sources}-metadata-{metadata}'
                    case = Path(temporary) / name
                    case.mkdir()
                    agent = case / 'agent'
                    agent.mkdir()
                    (agent / 'settings.json').write_text(json.dumps({'radiusIntroShown': True}))
                    (agent / 'pi-prompt.json').write_text(json.dumps({'composerPredictions': {'enabled': metadata not in ('off', 'failure-off')}, 'sessionTitle': {'autoName': False}, 'git': {'enabled': False}}))
                    log = case / 'events.jsonl'
                    env = dict(PATH=os.environ['PATH'], HOME=str(case), PI_CODING_AGENT_DIR=str(agent), TERM='xterm-256color', PI_TELEMETRY='0', MEDIA_F3_LOG=str(log), MEDIA_F3_METADATA=metadata)
                    prompt = HERE / 'media-integration-f3.ts'
                    metrics = ROOT.parent / 'pi-message-metrics/dist/index.js'
                    entries = [prompt, metrics] if order == 'prompt-first' else [metrics, prompt]
                    if sources:
                        entries.append(ROOT.parent / 'pi-sources/dist/index.js')
                    command = [shutil.which('pi'), '--offline', '--no-mcp', '--no-approve', '-nc', '-ne', '--no-skills', '--no-prompt-templates', '--no-tools']
                    for entry in entries:
                        command.extend(['-e', str(entry)])
                    command.extend(['--provider', 'media-f3-local', '--model', 'local', '--session-dir', str(case / 'sessions')])
                    process = terminal.Terminal(command, case, env, log, 120)
                    result = {'id': name, 'status': 'FAIL', 'entries': [str(entry) for entry in entries]}
                    try:
                        process.event('ready')
                        process.key('合成主回合'.encode(), '合成主回合')
                        process.send(b'\r')
                        process.event('settled')
                        if metadata in ('off', 'failure-off'):
                            deadline = time.monotonic() + .5
                            while time.monotonic() < deadline:
                                process.read()
                        else:
                            process.event('prediction-request')
                        events = terminal.records(log)
                        assert sum(row['event'] == 'main-request' for row in events) == 1
                        assert [row['users'] for row in events if row['event'] == 'main-request'] == [[dict(text='合成主回合', imageCount=0)]]
                        assert sum(row['event'] == 'prediction-request' for row in events) == int(metadata not in ('off', 'failure-off'))
                        assert sum(row['event'] == 'metadata-probe' for row in events) == int(metadata == '1')
                        assert sum(row['event'] == 'metadata-failure-probe' for row in events) == int(metadata in ('failure', 'failure-off'))
                        if metadata in ('failure', 'failure-off'):
                            failure = next(row for row in events if row['event'] == 'metadata-failure-probe')
                            assert failure['errorCode'] == 'EISDIR'
                            assert failure['before'] == failure['after']
                            assert failure['bytesBefore'] == failure['bytesAfter'] > 0
                            assert failure['shaBefore'] == failure['shaAfter']
                            disk = [json.loads(line) for session in (case / 'sessions').rglob('*.jsonl') for line in session.read_text().splitlines() if line]
                            users = [entry for entry in disk if entry.get('type') == 'message' and entry['message']['role'] == 'user']
                            assert len(users) == 1
                            assert not any(entry.get('customType') == 'pi-prompt.attachments' for entry in disk)
                            result['persistedUserCount'] = len(users)
                            result['failedMetadataAbsent'] = True
                        if metadata == '1':
                            metadata_event = next(row for row in events if row['event'] == 'metadata-probe')
                            assert metadata_event['parent'] == metadata_event['userId']
                        if metadata == '1' and not args.first_turn_only:
                            deadline = time.monotonic() + 10.1
                            while time.monotonic() < deadline:
                                process.read()
                            offset = len(terminal.records(log))
                            process.key('下一轮普通合成消息'.encode(), '下一轮普通合成消息')
                            process.send(b'\r')
                            process.event('settled', lambda row: row['turn'] == 2, offset)
                            process.event('prediction-request', lambda row: row['turn'] == 2, offset)
                            events = terminal.records(log)
                            assert sum(row['event'] == 'main-request' for row in events) == 2
                            assert sum(row['event'] == 'prediction-request' for row in events) == 2
                            assert sum(row['event'] == 'metadata-probe' for row in events) == 1
                            result['nextNormalTurnRecovered'] = True
                        result['status'] = 'PASS'
                    except Exception as error:
                        result['error'] = str(error)
                        result['terminalTail'] = process.raw.decode(errors='replace')[-4000:]
                    finally:
                        result['events'] = terminal.records(log)
                        process.close()
                        results.append(result)
    report = {'schemaVersion': 2, 'scope': 'H0-F叶子与恢复时序夹具；固定本地PredictionProvider；非生产协议验收',
              'productionGate': 'NOT_PROVEN', 'evidenceIdentity': '新版定向重跑；历史无脚本摘要产物保留为旧版，不回填身份',
              'startedAt': started_at, 'finishedAt': datetime.now(timezone.utc).isoformat(), 'elapsedSeconds': time.monotonic() - started,
              'argv': sys.argv, 'scriptSha256': scripts,
              'loadedEntrySha256': {path: hashlib.sha256(Path(path).read_bytes()).hexdigest() for row in results for path in row['entries']},
              'notCovered': ['真实附件载荷绑定', '生产来源写入器故障隔离', '候选隔离安装包'] + (['下一轮恢复（--first-turn-only）'] if args.first_turn_only else []), 'cases': results}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps([{key: value for key, value in row.items() if key not in ('events', 'terminalTail')} for row in results], ensure_ascii=False, indent=2))
    return int(any(row['status'] != 'PASS' for row in results))


if __name__ == '__main__':
    raise SystemExit(main())
