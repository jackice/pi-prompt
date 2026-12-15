"""仅在明确授权后运行 Pi 已存储订阅 OAuth 的合成请求冒烟。"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import shutil
import tempfile
import importlib.util

_spec = importlib.util.spec_from_file_location('prediction_supervisor', Path(__file__).with_name('prediction-batch-supervisor.py'))
_supervisor = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_supervisor)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pi', required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--approved-model', choices=['gpt-6-luna'], required=True)
    parser.add_argument('--approved-max-requests', choices=['3', '30'], required=True)
    parser.add_argument('--prior-log', type=Path, help='质量批次必须提供通过的三请求冒烟日志')
    parser.add_argument('--use-configured-proxy', action='store_true', help='仅继承已有的 HTTP(S) 代理路由')
    parser.add_argument('--resume-quality', type=Path, help='仅续跑同候选已结算前缀之后的未派发样本；失败样本不重试')
    args = parser.parse_args()
    quality = args.approved_max_requests == '30'
    if quality and not args.prior_log:
        parser.error('质量批次必须先通过三请求冒烟')
    host = shutil.which(args.pi)
    if host is None:
        parser.error('找不到宿主')
    args.pi = str(Path(host).resolve())
    if subprocess.check_output([args.pi, '--version'], text=True, timeout=5).strip() != '1.9.1':
        parser.error('宿主必须为1.9.1')
    out = args.out.resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    prior = [json.loads(line) for line in args.prior_log.read_text().splitlines()] if args.prior_log else []
    if quality and (not prior or prior[-1].get('status') != 'passed' or
                    [row.get('scenario') for row in prior if row.get('event') == 'dispatch'] != ['cancel', 'recover', 'main']):
        parser.error('前序冒烟没有完整通过；停止，不重试')
    if not quality and args.prior_log:
        parser.error('冒烟不允许重试或继续旧批次')
    remaining = int(args.approved_max_requests)
    if args.resume_quality and not quality:
        parser.error('仅质量批次可续跑')
    if args.resume_quality:
        original = args.resume_quality.resolve(strict=True)
        authorization = json.loads(original.with_name('authorization.json').read_text())
        reference = json.loads((Path(__file__).resolve().parents[2] / 'docs/evidence/conversation-ux/f3-metrics-anchor-2026-12-13/quality-reference.json').read_text())
        if any(authorization.get(key) != reference.get(key) for key in ('candidateSha256', 'datasetSha256')):
            parser.error('续跑候选或数据集与原授权不符')
    if out.exists():
        parser.error('不能覆盖已有批次日志')
    with tempfile.TemporaryDirectory(prefix='pi-prediction-live-') as directory:
        root = Path(directory)
        env = {'PATH': os.environ['PATH'], 'HOME': str(Path.home()), 'TERM': 'xterm-256color', 'PI_TELEMETRY': '0',
               'PI_CODING_AGENT_DIR': os.environ.get('PI_CODING_AGENT_DIR', str(Path.home() / '.pi/agent')),
               'PI_PREDICTION_LIVE_APPROVAL': f'codex-{args.approved_model}-{args.approved_max_requests}',
               'PI_PREDICTION_LIVE_LOG': str(out)}
        command = [args.pi, '--mode', 'rpc', '--offline', '--no-extensions', '--no-context-files', '--no-mcp',
                   '--no-tools', '--no-skills', '--no-prompt-templates', '--no-session', '--model', f'openai-codex/{args.approved_model}',
                   '-e', str(Path(__file__).with_suffix('.ts'))]
        env['PI_PREDICTION_LIVE_REMAINING'] = str(remaining)
        if args.resume_quality:
            env['PI_PREDICTION_QUALITY_RESUME'] = str(args.resume_quality.resolve(strict=True))
        if quality:
            env['PI_PREDICTION_QUALITY_FIXTURE'] = str(Path(__file__).resolve().parents[1] / 'fixtures/prediction-quality-v1.jsonl')
        if args.use_configured_proxy:
            env.update({name: os.environ[name] for name in ('http_proxy', 'https_proxy', 'no_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY')
                        if name in os.environ})
            env['NODE_USE_ENV_PROXY'] = '1'
        result = _supervisor.run_batch(command, env=env, cwd=root, log_path=out,
                                       timeout=650 if quality else 90)
    if not quality:
        print(out.read_text() if out.exists() else '', end='')
    return result


if __name__ == '__main__':
    raise SystemExit(main())
