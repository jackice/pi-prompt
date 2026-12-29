"""真实生产入口：纯图命令 send 与重复 send 的三方载荷核对。"""
import argparse
import importlib.util
import json
from pathlib import Path
import shutil
import tempfile

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('media_h4', Path(__file__).with_name('media-h4-text.py'))
h4 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h4)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--inline', action='store_true')
    parser.add_argument('--text', default='')
    args = parser.parse_args()
    if args.text and not args.inline:
        parser.error('--text 仅用于 --inline')
    with tempfile.TemporaryDirectory(prefix='media-inline-ready-') as temporary:
        host = h4.Host(shutil.which('pi'), Path(temporary).resolve() / 'host')
        try:
            if args.inline:
                host.tmux('send-keys', '-l', '\x1b[200~' + json.dumps(str(host.files[0]), ensure_ascii=False) + '\x1b[201~')
            else:
                host.command('add ' + json.dumps(str(host.files[0]), ensure_ascii=False))
            host.screen_until(lambda text: '2×2' in text, '附件未准备完成')
            if args.inline:
                host.screen_until(lambda text: '╰─ ▧ #1' in text, '媒体导入没有在编辑器生成内联标记')
            if args.text:
                host.tmux('send-keys', '-l', args.text)
            mark = host.mark()
            if args.inline:
                host.tmux('send-keys', 'Enter')
            else:
                host.command('send')
            host.wait_event('settled', mark[0])
            host.empty()
            delivery = host.assert_delivery(mark, [{'text': args.text, 'images': [h4.digest(host.a)]}])
            repeated = host.mark()
            if args.inline:
                host.tmux('send-keys', 'Enter')
            else:
                host.command('send')
            duplicate = host.assert_delivery(repeated, [])
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(json.dumps({'status': 'PASS', 'scope': 'production ready bracketed path paste and Enter' if args.inline else 'production ready command send only, not inline Enter or preflight acceptance', 'delivery': delivery, 'repeatedSend': duplicate}, ensure_ascii=False, indent=2) + '\n')
            print(json.dumps({'status': 'PASS', 'delivery': delivery, 'repeatedSend': duplicate}, ensure_ascii=False))
        finally:
            host.close()


if __name__ == '__main__':
    main()
