"""用本地假 Pi 验证入口，不访问模型或账号。"""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


class RunnerTests(unittest.TestCase):
    def test_deepseek_entry_freeze_output_and_normal_cleanup(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            fake = root / 'pi'
            fake.write_text('#!' + sys.executable + '\nimport sys,os,json\nif "--version" in sys.argv: print("1.9.1");sys.exit(0)\np=os.environ["DEEPSEEK_SMOKE_LOG"]\nwith open(p,"x") as f:f.write(json.dumps({"event":"end","status":"complete","batchComplete":True})+"\\n")\nsys.stdin.read()\n')
            fake.chmod(0o700)
            reference = json.loads((ROOT / 'tests/fixtures/prediction-quality-v2-reference.json').read_text())
            reference['model'] = {'provider': 'deepseek', 'model': 'deepseek-flash', 'api': 'openai-completions'}
            for group, paths in [('sourceHashes', ['src/prediction/context.ts', 'src/prediction/parser.ts', 'src/prediction/provider.ts']), ('harnessHashes', ['tests/pty/prediction-deepseek-smoke.ts', 'tests/pty/prediction-live-smoke.ts'])]:
                reference[group] = {p: hashlib.sha256((ROOT / p).read_bytes()).hexdigest() for p in paths}
            ref = root / 'reference.json'
            ref.write_text(json.dumps(reference))
            out = root / 'events.jsonl'
            command = [sys.executable, str(HERE / 'prediction-deepseek-smoke.py'), '--pi', './pi', '--out', str(out), '--reference', str(ref), '--approved-max-requests', '30']
            result = subprocess.run(command, cwd=root, capture_output=True, timeout=5)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(json.loads(out.with_suffix('.supervisor.json').read_text())['cleaned'])
            original = out.read_bytes()
            self.assertNotEqual(subprocess.run(command, capture_output=True, timeout=5).returncode, 0)
            self.assertEqual(out.read_bytes(), original)
            reference['sourceHashes']['src/prediction/context.ts'] = '0' * 64
            ref.write_text(json.dumps(reference))
            other = root / 'other.jsonl'
            command[command.index('--out') + 1] = str(other)
            self.assertNotEqual(subprocess.run(command, capture_output=True, timeout=5).returncode, 0)
            self.assertFalse(other.exists())


if __name__ == '__main__':
    unittest.main()
