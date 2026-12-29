#!/usr/bin/env python3
"""官方Pi TUI + 生产入口的大历史确认上限探针，只用合成会话。"""
import argparse
import importlib.util
import json
from pathlib import Path
import shutil
import tempfile

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('long_existing', HERE / 'media-h4-text.py')
existing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(existing)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = dict(scope='production official Pi TUI 65MiB synthetic history', status='FAIL')
    with tempfile.TemporaryDirectory(prefix='media-long-production-') as temporary:
        host = existing.Host(shutil.which('pi'), Path(temporary).resolve() / 'host', extra_extensions=[HERE / 'media-integration-long.ts'])
        try:
            host.submit('H0_LONG_BOOTSTRAP')
            host.barrier()
            host.command('add ' + json.dumps(str(host.files[0]), ensure_ascii=False))
            host.screen_until(lambda text: '2×2' in text, '图片未ready')
            host.send('/media-h0-long-prefix')
            prefix = host.wait_event('long-prefix')
            assert prefix['bytes'] > 64 * 1024 * 1024
            mark = host.mark()
            host.submit('H0_LONG_HISTORY')
            result['delivery'] = host.assert_delivery(mark, [{'text': 'H0_LONG_HISTORY', 'images': [existing.digest(host.a)]}])
            host.command('status')
            screen = host.screen_until(lambda text: '未确认' in text and ('大小' in text or '限制' in text), '未观察到大历史保守未确认提示')
            before = host.counts()
            host.barrier()
            assert host.counts() == before
            result.update(status='PASS', sessionBytes=prefix['bytes'], retainedUnconfirmed=True, automaticResend=False, limitReasonObserved='大小' in screen or '限制' in screen)
        finally:
            host.close()
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
