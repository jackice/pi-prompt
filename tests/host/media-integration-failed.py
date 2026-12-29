#!/usr/bin/env python3
"""实际生产入口 failed 附件 + 文字的 H0-S 负例，不修复生产代码。"""
import argparse
import importlib.util
import json
from pathlib import Path
import tempfile
import sys

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('failed_existing_host', HERE / 'media-h4-text.py')
existing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(existing)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pi', required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = {'gate': 'H0-S failed attachment blocks text submission', 'status': 'NOT_RUN'}
    with tempfile.TemporaryDirectory(prefix='pi-media-failed-h0-') as temporary:
        host = existing.Host(args.pi, Path(temporary) / 'host')
        try:
            missing = host.work / 'missing.png'
            host.command('add ' + json.dumps(str(missing)))
            screen = host.screen_until(lambda text: 'failed' in text.lower() or '失败' in text, '未观察到附件失败')
            mark = host.mark()
            host.submit('H0_FAILED_ATTACHMENT')
            evidence = host.assert_delivery(mark, [{'text': 'H0_FAILED_ATTACHMENT', 'images': []}])
            result.update(status='FAIL', reproduction='OBSERVED_EXPECTED_OLD_DEFECT', failedStatusObserved=True,
                          markerBefore='▧ #1' in screen, delivery=evidence,
                          explanation='失败附件仍活动时真实 Enter 触发一次纯文字 provider 请求，违反目标零请求语义；不能以后置恢复冒充前置阻断。')
        finally:
            result['events'] = json.loads(json.dumps(existing.rows(host.trace)).replace(str(host.work), '<workspace>'))
            host.close()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({key: value for key, value in result.items() if key != 'events'}, ensure_ascii=False, indent=2))
    return int(result.get('reproduction') != 'OBSERVED_EXPECTED_OLD_DEFECT')


if __name__ == '__main__':
    raise SystemExit(main())
