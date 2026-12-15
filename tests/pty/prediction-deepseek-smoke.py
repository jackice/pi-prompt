"""显式授权后的 DeepSeek 合成批次；不重试、不自动续跑。"""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import shutil
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
spec = importlib.util.spec_from_file_location('prediction_supervisor', HERE / 'prediction-batch-supervisor.py')
supervisor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(supervisor)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pi', required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--reference', type=Path, required=True)
    parser.add_argument('--approved-max-requests', choices=['1', '5', '30'], required=True)
    parser.add_argument('--sample-id', choices=['en15'])
    parser.add_argument('--use-configured-proxy', action='store_true')
    args = parser.parse_args()
    if (args.sample_id is None) != (args.approved_max_requests != '1'):
        parser.error('单样本授权必须且只能用于显式 --sample-id en15')
    args = parser.parse_args()
    reference_path = args.reference.resolve(strict=True)
    raw = reference_path.read_bytes()
    reference = json.loads(raw)
    if reference.get('model') != {'provider': 'deepseek', 'model': 'deepseek-flash', 'api': 'openai-completions'}:
        parser.error('冻结模型组合不符')
    if reference.get('dataset') != 'tests/fixtures/prediction-quality-v2.jsonl':
        parser.error('冻结样本路径不符')
    digest = lambda path: hashlib.sha256(path.read_bytes()).hexdigest()
    if digest(ROOT / reference['dataset']) != reference.get('datasetSha256'):
        parser.error('冻结样本哈希不符')
    for group, required in (
        ('sourceHashes', ['src/prediction/context.ts', 'src/prediction/parser.ts', 'src/prediction/provider.ts']),
        ('harnessHashes', ['tests/pty/prediction-deepseek-smoke.ts', 'tests/pty/prediction-live-smoke.ts']),
    ):
        hashes = reference.get(group, {})
        if not isinstance(hashes, dict) or any(key not in hashes for key in required):
            parser.error('缺少冻结源码或探针哈希')
        for relative, expected in hashes.items():
            path = (ROOT / relative).resolve(strict=True)
            if not path.is_relative_to(ROOT) or digest(path) != expected:
                parser.error('冻结源码或探针已变化')
    out = args.out.resolve()
    if out.exists() or out.with_suffix('.supervisor.json').exists():
        parser.error('不能覆盖已有批次；中断不等于重新授权')
    out.parent.mkdir(parents=True, exist_ok=True)
    host = shutil.which(args.pi)
    if host is None:
        parser.error('找不到宿主')
    args.pi = str(Path(host).resolve())
    if subprocess.check_output([args.pi, '--version'], text=True, timeout=5).strip() != '1.9.1':
        parser.error('宿主必须为1.9.1')
    with tempfile.TemporaryDirectory(prefix='prediction-deepseek-batch-') as directory:
        root = Path(directory)
        bootstrap = root / 'bootstrap.ts'
        bootstrap.write_text('import extension from ' + json.dumps((HERE / 'prediction-deepseek-smoke.ts').as_uri()) + ';\nexport default pi => extension(pi, new URL(' + json.dumps(reference_path.as_uri()) + '));\n')
        env = {'PATH': os.environ['PATH'], 'HOME': str(Path.home()), 'TERM': 'xterm-256color',
               'PI_TELEMETRY': '0', 'DEEPSEEK_SMOKE_LOG': str(out),
               'DEEPSEEK_SMOKE_APPROVAL': 'deepseek/deepseek-flash:' + args.approved_max_requests + ':' + hashlib.sha256(raw).hexdigest()}
        if args.sample_id:
            env['DEEPSEEK_SMOKE_SAMPLE_ID'] = args.sample_id
        if 'PI_CODING_AGENT_DIR' in os.environ:
            env['PI_CODING_AGENT_DIR'] = os.environ['PI_CODING_AGENT_DIR']
        if args.use_configured_proxy:
            env.update({key: os.environ[key] for key in ('http_proxy', 'https_proxy', 'no_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY') if key in os.environ})
            env['NODE_USE_ENV_PROXY'] = '1'
        command = [args.pi, '--mode', 'rpc', '--offline', '--no-extensions', '--no-context-files', '--no-mcp',
                   '--no-tools', '--no-skills', '--no-prompt-templates', '--no-session', '--model',
                   'deepseek/deepseek-flash', '-e', str(bootstrap)]
        return supervisor.run_batch(command, cwd=root, env=env, log_path=out,
                                    timeout=650 if args.approved_max_requests == '30' else 120)


if __name__ == '__main__':
    raise SystemExit(main())
