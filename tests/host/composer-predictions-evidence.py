"""只读核验冻结 F3 候选及同包证据，不启动 Pi 或请求网络。"""
import argparse
import hashlib
import json
from pathlib import Path
import tarfile


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--evidence', type=Path, required=True)
    args = parser.parse_args()
    root = args.evidence.resolve(strict=True)
    identity = json.loads((root / 'candidate/identity.json').read_text())
    tarball = root / 'candidate/jackice-pi-prompt-0.4.3.tgz'
    if digest(tarball) != identity['tarballSha256']:
        raise ValueError('候选 tarball 哈希不一致')
    source_hashes = {}
    with tarfile.open(tarball, 'r:gz') as archive:
        for member in archive.getmembers():
            if member.isfile() and member.name.startswith('package/src/') and member.name.endswith('.ts'):
                file = archive.extractfile(member)
                if file is None:
                    raise ValueError('候选成员不可读取')
                with file:
                    source_hashes[member.name.removeprefix('package/')] = hashlib.sha256(file.read()).hexdigest()
    if not source_hashes:
        raise ValueError('候选没有生产源码')
    count = 0
    for name in ('final-band', 'final-off', 'final-borderless'):
        folder = root / 'pty' / name
        result = json.loads((folder / 'result.json').read_text())
        if result['sourceSha256'] != source_hashes:
            raise ValueError('PTY 记录源码与冻结候选不同')
        if len(result['cases']) != 55 or any(case['status'] != 'PASS' or case['hostExit'] != 0 for case in result['cases']):
            raise ValueError('PTY 必测项缺失或失败')
        for filename, expected in result['evidenceSha256'].items():
            path = folder / filename
            if path.parent != folder or not path.is_file() or digest(path) != expected:
                raise ValueError('PTY 原始证据路径或哈希不一致')
        count += len(result['cases'])
    print(json.dumps({'tarballSha256': identity['tarballSha256'], 'sourceFiles': len(source_hashes),
                      'verifiedPtyCases': count, 'networkRequests': 0, 'status': 'PASS'}, ensure_ascii=False))


if __name__ == '__main__':
    main()
