"""实际官方发行包加载生产图片准备器与Store，无网络、无模型发送。"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile
import zlib


def png(width, height):
    def chunk(kind, data):
        body = kind + data
        return struct.pack('>I', len(data)) + body + struct.pack('>I', zlib.crc32(body))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress((b'\0' + b'\xff\0\0\xff' * width) * height)) + chunk(b'IEND', b''))


if __name__ == '__main__':
    binary = shutil.which('pi')
    version = subprocess.run([binary, '--version'], text=True, capture_output=True, check=True).stdout.strip()
    extension = Path(__file__).with_suffix('.ts').resolve()
    scenarios = []
    with tempfile.TemporaryDirectory(prefix='pi-media-h2-') as workspace:
        root = Path(workspace)
        for width in [2, 2400]:
            image = root / 'image.png'
            image.write_bytes(png(width, 8))
            log = root / f'events-{width}.jsonl'
            env = {**os.environ, 'HOME': workspace, 'PI_CODING_AGENT_DIR': str(root / 'agent'),
                   'MEDIA_H2_INPUT': str(image), 'MEDIA_H2_LOG': str(log), 'PI_TELEMETRY': '0'}
            run = subprocess.run([binary, '--offline', '--no-approve', '--no-mcp', '-nc', '-ne', '--no-skills',
                                  '--no-prompt-templates', '--no-session', '-e', str(extension), '--model', 'media-h2/local', '-p', 'H2'],
                                 cwd=root, env=env, text=True, capture_output=True, timeout=12)
            assert run.returncode == 0, (run.returncode, run.stderr)
            rows = [json.loads(line) for line in log.read_text().splitlines()]
            assert [r['count'] for r in rows] == [1, 2, 8], rows
            assert all(r['released'] and r['order'] and r['base64Bytes'] < 4718592 and r['width'] <= 2000 for r in rows), rows
            if width == 2:
                assert all(r['sha256'] == hashlib.sha256(image.read_bytes()).hexdigest() for r in rows), rows
            else:
                assert all(r['width'] < width for r in rows), rows
            scenarios.append({'sourceWidth': width, 'rows': rows})
    result = {'host': version, 'status': 'PASS', 'scenarios': scenarios,
              'scope': '生产prepareLocalAttachment/Store在官方包运行，未发送模型消息，无预览',
              'sourceSha256': {str(p.relative_to(extension.parents[2])): hashlib.sha256(p.read_bytes()).hexdigest()
                               for p in [extension.parents[2] / 'src/attachments/input.ts', extension.parents[2] / 'src/attachments/store.ts']}}
    destination = extension.parents[2] / 'docs/evidence/media-h2-text.json'
    destination.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps(result, ensure_ascii=False, indent=2))
