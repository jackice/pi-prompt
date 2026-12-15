"""离线入口契约；fake 宿主绝不连接网络。"""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
RUNNER = ROOT / 'tests/pty/prediction-deepseek-smoke.py'


class RunnerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.out = self.directory / 'result.jsonl'
        self.pi = self.directory / 'fake-pi'
        self.pi.write_text('''#!/usr/bin/env python3
import json, os, pathlib, sys
if '--version' in sys.argv:
    print('1.9.1'); sys.exit(0)
bootstrap = pathlib.Path(sys.argv[sys.argv.index('-e') + 1]).read_text()
with open(os.environ['DEEPSEEK_SMOKE_LOG'], 'a') as log:
    log.write(json.dumps({'event': 'dispatch', 'argv': sys.argv[1:], 'cwd': os.getcwd(), 'env': dict(os.environ), 'bootstrap': bootstrap}) + '\\n')
    log.write(json.dumps({'event': 'end', 'status': 'complete'}) + '\\n')
''')
        self.pi.chmod(0o700)
        old = ROOT / 'docs/evidence/conversation-ux/deepseek-quality30-constraints-2026-12-14/reference.json'
        self.reference = json.loads(old.read_text())
        self.reference['sourceHashes'] = {name: self.sha(ROOT / name) for name in self.reference['sourceHashes']}
        self.reference['harnessHashes'] = {f'tests/pty/{name}': self.sha(ROOT / 'tests/pty' / name) for name in ('prediction-deepseek-smoke.ts', 'prediction-live-smoke.ts')}
        self.ref = self.directory / 'reference.json'
        self.ref.write_text(json.dumps(self.reference))

    @staticmethod
    def sha(path):
        return hashlib.sha256(path.read_bytes()).hexdigest()

    def run_cli(self, *extra, limit='5'):
        env = dict(os.environ, SECRET_MUST_NOT_LEAK='secret', HTTPS_PROXY='http://fake.invalid')
        return subprocess.run([sys.executable, str(RUNNER), '--pi', str(self.pi), '--out', str(self.out), '--reference', str(self.ref), '--approved-max-requests', limit, *extra], env=env, capture_output=True, text=True, timeout=5)

    def test_success_is_isolated_and_approval_binds_reference(self):
        result = self.run_cli()
        self.assertEqual(result.returncode, 0, result.stderr)
        row = json.loads(self.out.read_text().splitlines()[0])
        self.assertEqual(row['env']['DEEPSEEK_SMOKE_APPROVAL'], 'deepseek/deepseek-flash:5:' + self.sha(self.ref))
        self.assertNotIn('SECRET_MUST_NOT_LEAK', row['env'])
        self.assertNotIn('HTTPS_PROXY', row['env'])
        for flag in ('--no-tools', '--no-extensions', '--no-mcp', '--no-session', '--offline'):
            self.assertIn(flag, row['argv'])
        self.assertFalse(Path(row['cwd']).exists())
        self.assertIn(self.ref.resolve().as_uri(), row['bootstrap'])

    def test_bad_reference_does_not_dispatch_or_create_log(self):
        self.reference['harnessHashes']['tests/pty/prediction-deepseek-smoke.ts'] = '0' * 64
        self.ref.write_text(json.dumps(self.reference))
        result = self.run_cli()
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.out.exists())

    def test_existing_output_is_never_overwritten(self):
        self.out.write_text('original')
        result = self.run_cli()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.out.read_text(), 'original')

    def test_proxy_is_explicitly_opt_in(self):
        result = self.run_cli('--use-configured-proxy')
        self.assertEqual(result.returncode, 0, result.stderr)
        row = json.loads(self.out.read_text().splitlines()[0])
        self.assertEqual(row['env']['HTTPS_PROXY'], 'http://fake.invalid')
        self.assertEqual(row['env']['NODE_USE_ENV_PROXY'], '1')

    def test_single_sample_resume_requires_explicit_id(self):
        result = self.run_cli('--sample-id', 'en15', limit='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        row = json.loads(self.out.read_text().splitlines()[0])
        self.assertEqual(row['env']['DEEPSEEK_SMOKE_APPROVAL'], 'deepseek/deepseek-flash:1:' + self.sha(self.ref))
        self.assertEqual(row['env']['DEEPSEEK_SMOKE_SAMPLE_ID'], 'en15')


if __name__ == '__main__':
    unittest.main()
