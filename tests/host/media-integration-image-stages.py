"""真实宿主官方图像API：合成拼图，无模型请求，不代表终端可见。"""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import tempfile

if not __debug__:
    raise RuntimeError('禁止 Python -O 跳过验收')

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location('host', HERE / 'media-h4-text.py')
HOST = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(HOST)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--iterations', type=int, choices=range(1, 21), default=20)
    parser.add_argument('--process-mode', choices=('reuse', 'restart'), default='reuse')
    parser.add_argument('--warmup', type=int, choices=range(0, 6), default=0)
    args = parser.parse_args()
    if args.warmup and args.process_mode != 'reuse':
        parser.error('预热仅支持复用进程模式')
    if args.output.exists():
        parser.error('报告已存在')
    executable = shutil.which('pi')
    if executable is None:
        parser.error('找不到Pi宿主')
    executable = str(Path(executable).resolve(strict=True))
    version = subprocess.run([executable, '--version'], stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, check=True, timeout=3).stdout.decode().strip()
    driver_hash = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    fixture_hash = hashlib.sha256((HERE / 'media-integration-image-stages.ts').read_bytes()).hexdigest()
    preview_source = HERE.parents[1] / 'src/attachments/preview.ts'
    preview_hash = hashlib.sha256(preview_source.read_bytes()).hexdigest()
    cli_hash = hashlib.sha256(Path(executable).read_bytes()).hexdigest()
    with tempfile.TemporaryDirectory(prefix='host-image-stages-') as temporary:
        root = Path(temporary).resolve()
        image = root / 'synthetic.png'
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=960x360:d=0.1',
                        '-frames:v', '1', '-threads', '1', str(image)], check=True, timeout=3)
        expected = hashlib.sha256(image.read_bytes()).hexdigest()
        host = HOST.Host(executable, root / 'host', extra_extensions=[HERE / 'media-integration-image-stages.ts'])
        try:
            counts = host.counts()
            samples = []
            warmup_samples = []
            for index in range(args.iterations + args.warmup):
                if index and args.process_mode == 'restart':
                    host.close()
                    host = HOST.Host(executable, root / f'host-{index}', extra_extensions=[HERE / 'media-integration-image-stages.ts'])
                    counts = host.counts()
                offset = len(HOST.rows(host.trace))
                host.send('/media-h0-image-stages ' + json.dumps(str(image), ensure_ascii=False))
                row = host.wait_event('host-image-stages', offset)
                assert row['inputSha256'] == expected
                assert row['fixtureSha256'] == fixture_hash
                assert (row['modelWidth'], row['modelHeight']) == (960, 360)
                assert row['previewWidth'] <= 384 and row['previewHeight'] <= 160
                assert row['firstUploadObserved'] and not row['cachedUploadObserved']
                host.barrier()
                assert host.counts() == counts
                row['sampleIndex'] = index - args.warmup
                row['processClass'] = 'new-isolated-process' if args.process_mode == 'restart' or index == 0 else 'reused-process'
                if index < args.warmup:
                    warmup_samples.append(row)
                else:
                    samples.append(row)
            summary = {}
            for metric in ('normalizeMs', 'previewResizeMs', 'previewConvertMs', 'budgetPrepareMs', 'firstRenderMs', 'cachedRenderMs'):
                values = sorted(row[metric] for row in samples)
                summary[metric] = dict(p50=values[(len(values)-1)//2], p95=values[18] if len(values)==20 else None)
            summary_by_process = {}
            for process_class in sorted({row['processClass'] for row in samples}):
                selected = [row for row in samples if row['processClass'] == process_class]
                metrics = {}
                for metric in summary:
                    values = sorted(row[metric] for row in selected)
                    metrics[metric] = dict(p50=values[(len(values)-1)//2],
                                           p95=values[18] if len(values) == 20 else None)
                summary_by_process[process_class] = dict(sampleCount=len(selected), metrics=metrics)
            assert driver_hash == hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
            assert fixture_hash == hashlib.sha256((HERE / 'media-integration-image-stages.ts').read_bytes()).hexdigest()
            assert preview_hash == hashlib.sha256(preview_source.read_bytes()).hexdigest()
            assert cli_hash == hashlib.sha256(Path(executable).read_bytes()).hexdigest()
            report = dict(scope='host APIs and production preview class offscreen, synthetic contact-sheet; not terminal visibility',
                          cacheClass='OS-cache-uncontrolled', processMode=args.process_mode,
                          warmupCount=args.warmup, warmupSamples=warmup_samples,
                          samples=samples, summary=summary,
                          summaryClass='mixed-process-classes' if len(summary_by_process) > 1 else 'single-process-class',
                          summaryByProcess=summary_by_process, noModelRequests=True,
                          hostVersion=version, fixtureSha256=fixture_hash, driverSha256=driver_hash,
                          previewSourceSha256=preview_hash, cliEntrySha256=cli_hash)
            with args.output.open('x') as output:
                json.dump(report, output, ensure_ascii=False, indent=2)
                output.write('\n')
            print(json.dumps(summary))
        finally:
            host.close()


if __name__ == '__main__':
    main()
