import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

MODULE = Path(__file__).with_name('prediction-batch-supervisor.py')
spec = importlib.util.spec_from_file_location('batch_supervisor', MODULE)
supervisor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(supervisor)


class BatchSupervisorTests(unittest.TestCase):
    def test_normal_completion_requires_terminal_and_cleans_group(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            log = root / 'events.jsonl'
            command = [sys.executable, '-c', "import json;open(r'%s','a').write(json.dumps({'event':'dispatch','scenario':'a'})+'\\n');open(r'%s','a').write(json.dumps({'event':'result','scenario':'a'})+'\\n');open(r'%s','a').write(json.dumps({'event':'end','status':'complete','batchComplete':True})+'\\n')" % (log, log, log)]
            code = supervisor.run_batch(command, cwd=root, env=os.environ.copy(), log_path=log, timeout=2)
            sidecar = json.loads(log.with_suffix('.supervisor.json').read_text())
            self.assertEqual(code, 0)
            self.assertEqual(sidecar['status'], 'complete')
            self.assertTrue(sidecar['cleaned'])
            self.assertEqual(log.read_text().count('"event"'), 3)

    def test_timeout_kills_private_process_group_and_keeps_no_fake_terminal(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            log = root / 'events.jsonl'
            child = "import time;time.sleep(30)"
            command = [sys.executable, '-c', "import subprocess,sys,time;subprocess.Popen([sys.executable,'-c',%r]);time.sleep(30)" % child]
            code = supervisor.run_batch(command, cwd=root, env=os.environ.copy(), log_path=log, timeout=0.2, shutdown_timeout=0.2)
            sidecar = json.loads(log.with_suffix('.supervisor.json').read_text())
            self.assertNotEqual(code, 0)
            self.assertEqual(sidecar['status'], 'timeout')
            self.assertTrue(sidecar['cleaned'])
            self.assertFalse(log.exists())
            self.assertNotIn('end', sidecar)

    def test_ignoring_term_requires_kill_and_process_is_gone(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pidfile = root / 'pid'
            log = root / 'events.jsonl'
            code = "import os,signal,time;signal.signal(signal.SIGTERM,signal.SIG_IGN);open(%r,'w').write(str(os.getpid()));time.sleep(30)" % str(pidfile)
            result = supervisor.run_batch([sys.executable, '-c', code], cwd=root, env=os.environ.copy(), log_path=log, timeout=.2, shutdown_timeout=.1)
            self.assertNotEqual(result, 0)
            with self.assertRaises(ProcessLookupError):
                os.kill(int(pidfile.read_text()), 0)
            state = json.loads(log.with_suffix('.supervisor.json').read_text())
            self.assertEqual(state['returncode'], -signal.SIGKILL)
            self.assertTrue(state['cleaned'])

    def test_missing_terminal_and_partial_json_are_not_success(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            log = root / 'events.jsonl'
            command = [sys.executable, '-c', "open(r'%s','w').write('{\\\"event\\\":\\\"dispatch\\\",\\\"scenario\\\":\\\"x\\\"}\\n{partial');" % log]
            code = supervisor.run_batch(command, cwd=root, env=os.environ.copy(), log_path=log, timeout=2)
            sidecar = json.loads(log.with_suffix('.supervisor.json').read_text())
            self.assertNotEqual(code, 0)
            self.assertEqual(sidecar['status'], 'incomplete')
            self.assertEqual(sidecar['dispatched'], 1)
            self.assertEqual(sidecar['results'], 0)
            self.assertEqual(sidecar['pendingScenarios'], ['x'])


class SignalCleanupTests(unittest.TestCase):
    def test_sigint_and_sigterm_reap_child(self):
        for sig in (signal.SIGINT, signal.SIGTERM):
            with self.subTest(sig=sig), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                log = root / 'events.jsonl'
                ready = root / 'ready'
                harness = root / 'harness.py'
                child = "import pathlib,time;pathlib.Path(%r).touch();time.sleep(30)" % str(ready)
                harness.write_text("import importlib.util,os,sys\nfrom pathlib import Path\ns=importlib.util.spec_from_file_location('s',%r);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\nsys.exit(m.run_batch([sys.executable,'-c',%r],cwd=%r,env=os.environ.copy(),log_path=Path(%r),timeout=5,shutdown_timeout=.1))\n" % (str(MODULE), child, str(root), str(log)))
                proc = subprocess.Popen([sys.executable, str(harness)])
                try:
                    deadline = time.monotonic() + 2
                    while not ready.exists() and time.monotonic() < deadline:
                        time.sleep(.01)
                    self.assertTrue(ready.exists())
                    proc.send_signal(sig)
                    self.assertNotEqual(proc.wait(timeout=2), 0)
                    state = json.loads(log.with_suffix('.supervisor.json').read_text())
                    self.assertEqual(state['status'], 'interrupted')
                    self.assertEqual(state['signals'], [sig])
                    self.assertTrue(state['cleaned'])
                finally:
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait()

    def test_end_but_no_exit_is_not_success(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            log = root / 'events.jsonl'
            code = "import json,time;open(%r,'w').write(json.dumps({'event':'end','status':'complete'})+'\\n');time.sleep(30)" % str(log)
            result = supervisor.run_batch([sys.executable, '-c', code], cwd=root, env=os.environ.copy(), log_path=log, timeout=2, shutdown_timeout=.1)
            self.assertNotEqual(result, 0)
            self.assertTrue(json.loads(log.with_suffix('.supervisor.json').read_text())['forcedTermination'])


if __name__ == '__main__':
    unittest.main()
