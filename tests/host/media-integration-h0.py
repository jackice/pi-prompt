#!/usr/bin/env python3
"""复用现有隔离 Pi 驱动，采集生产入口 ready 附件到 provider 的基线。"""
import argparse
import importlib.util
import json
from pathlib import Path
import tempfile
import sys

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('media_h0_existing', HERE / 'media-h4-text.py')
host_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host_module)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pi', required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = {'scope': 'production-index-ready-image-only-baseline', 'status': 'FAIL',
              'notCovered': ['A24 未就绪及完整按键矩阵', 'H0-F F3/Metrics', 'fork/compact', '生产 Workflow 加载顺序']}
    with tempfile.TemporaryDirectory(prefix='pi-media-integration-h0-') as temporary:
        host = None
        try:
            host = host_module.Host(args.pi, Path(temporary) / 'host')
            host.command('add ' + json.dumps(str(host.files[0]), ensure_ascii=False))
            screen = host.screen_until(lambda text: '▧ #1' in text and 'preparing' not in text.lower(), '未观察到内联标记')
            host.command('list')
            host.screen_until(lambda text: 'ready' in text.lower(), '未观察到 ready 状态')
            mark = host.mark()
            host.submit('H0_READY_IMAGE')
            expected = {'text': 'H0_READY_IMAGE', 'images': [host_module.digest(host.a)]}
            result['delivery'] = host.assert_delivery(mark, [expected])
            result['markerObserved'] = '▧ #1' in screen
            result['status'] = 'PASS'
        except Exception as error:
            result['error'] = str(error)
            if host:
                result['screen'] = host.safe(host.screen())
        finally:
            if host:
                result['events'] = json.loads(json.dumps(host_module.rows(host.trace)).replace(str(host.work), '<workspace>'))
                host.close()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({key: value for key, value in result.items() if key not in ('events', 'screen')}, ensure_ascii=False, indent=2))
    return int(result['status'] != 'PASS')


if __name__ == '__main__':
    raise SystemExit(main())
