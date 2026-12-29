"""阶段测量驱动的合成输入回归，不读取用户媒体。"""
import importlib.util
import hashlib
import json
import os
import shutil
import signal
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest

DRIVER = Path(__file__).with_name('media-h0-stages.py').resolve()
SPEC = importlib.util.spec_from_file_location('stages', DRIVER)
STAGES = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(STAGES)


class StageTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='media-stages-test-')
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.media = self.root / 'input.mp4'
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
                        'color=s=32x32:r=12:d=1', '-threads', '1', str(self.media)], check=True, timeout=3)

    def cli(self, *options):
        return subprocess.run([sys.executable, str(DRIVER), '--input', str(self.media), *options],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=8)

    def test_twenty_samples_and_output_protection(self):
        output = self.root / 'report.json'
        result = self.cli('--output', str(output), '--stage', 'contact-sheet', '--iterations', '20')
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        report = json.loads(output.read_text())
        self.assertEqual(len(report['runs']), 20)
        for path in (DRIVER, DRIVER.with_name('media-h0-input.py')):
            self.assertEqual(report['scriptSha256'][path.name], hashlib.sha256(path.read_bytes()).hexdigest())
        self.assertTrue(report['environment']['tools']['ffmpeg'].startswith('ffmpeg version'))
        self.assertEqual(set(report['toolFileIdentity']), {'ffmpeg', 'ffprobe'})
        self.assertTrue(report['environment']['tools']['ffprobe'].startswith('ffprobe version'))
        self.assertEqual(report['configuration']['workers'], 3)
        self.assertEqual(report['configuration']['percentileMethod'], 'nearest-rank')
        self.assertLessEqual(report['startedAt'], report['samplingFinishedAt'])
        self.assertGreaterEqual(report['samplingWallMs'], sum(run['measuredPipelineMs'] for run in report['runs']))
        for metric, summary in report['summary'].items():
            ordered = sorted(run[metric] for run in report['runs'])
            self.assertEqual(summary['p50'], ordered[9])
            self.assertEqual(summary['p95'], ordered[18])
        for run in report['runs']:
            self.assertEqual((run['width'], run['height'], run['frameCount']), (960, 360, 6))
            self.assertEqual([row['index'] for row in run['samples']], list(range(6)))
            self.assertTrue(run['temporaryDirectoryRemoved'])
            self.assertGreaterEqual(run['elapsedMs'], run['hashMs'] + run['probeMs'])
            self.assertEqual(run['measuredPipelineMs'], run['elapsedMs'] + run['stageTotalMs'])
        saved = output.read_bytes()
        self.assertNotEqual(self.cli('--output', str(output), '--stage', 'inspect').returncode, 0)
        self.assertEqual(output.read_bytes(), saved)
        self.assertEqual(list(self.root.glob('.media-report-*')), [])
        self.assertEqual(output.stat().st_mode & 0o777, 0o600)

    def test_inspect_has_no_extraction_or_ffmpeg_dependency(self):
        output = self.root / 'inspect.json'
        result = self.cli('--output', str(output), '--stage', 'inspect', '--ffmpeg', '/nonexistent')
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        report = json.loads(output.read_text())
        self.assertEqual(set(report['environment']['tools']), {'ffprobe'})
        self.assertNotIn('extractWindowMs', report['runs'][0])
        self.assertIsNone(report['summary']['probeMs']['p95'])
        self.assertEqual(report['runs'][0]['measuredPipelineMs'], report['runs'][0]['elapsedMs'])

    def test_missing_tool_and_timeout_do_not_publish(self):
        for options in (('--ffmpeg', '/nonexistent'), ('--timeout', '0.001')):
            output = self.root / 'failed.json'
            result = self.cli('--output', str(output), '--stage', 'contact-sheet', *options)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(json.loads(result.stderr)['status'], 'FAIL')
            if options[0] == '--timeout':
                self.assertEqual(json.loads(result.stderr)['completedIterations'], 0)
                self.assertEqual(json.loads(result.stderr)['failedIteration'], 1)
            self.assertNotIn(str(self.root), result.stderr.decode())
            self.assertFalse(output.exists())

    def test_second_iteration_failure_reports_completed_count(self):
        count = self.root / 'probe-count'
        tool = self.root / 'probe-tool'
        probe = shutil.which('ffprobe')
        tool.write_text('#!/bin/sh\nif [ "$1" = "-version" ]; then echo "ffprobe version fixture"; exit 0; fi\nif [ -e "' + str(count) + '" ]; then exit 1; fi\n' +
                        'touch "' + str(count) + '"\nexec "' + probe + '" "$@"\n')
        tool.chmod(0o700)
        output = self.root / 'partial.json'
        result = self.cli('--output', str(output), '--stage', 'inspect', '--iterations', '2', '--ffprobe', str(tool))
        self.assertNotEqual(result.returncode, 0)
        failure = json.loads(result.stderr)
        self.assertEqual(failure['requestedIterations'], 2)
        self.assertEqual(failure['completedIterations'], 1)
        self.assertEqual(failure['failedIteration'], 2)
        self.assertFalse(output.exists())

    def test_tool_changed_during_sampling_is_rejected(self):
        tool = self.root / 'changing-probe'
        probe = shutil.which('ffprobe')
        tool.write_text('#!/bin/sh\nif [ "$1" = "-version" ]; then exec "' + probe + '" "$@"; fi\n' +
                        'printf "\\n# changed\\n" >> "$0"\nexec "' + probe + '" "$@"\n')
        tool.chmod(0o700)
        output = self.root / 'changed-tool.json'
        result = self.cli('--output', str(output), '--stage', 'inspect', '--ffprobe', str(tool))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stderr)['status'], 'FAIL')
        self.assertFalse(output.exists())

    def test_input_cli_records_script_identity(self):
        driver = DRIVER.with_name('media-h0-input.py')
        output = self.root / 'input-identity.json'
        result = subprocess.run([sys.executable, str(driver), '--input', str(self.media),
                                 '--output', str(output)], stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, timeout=3)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        report = json.loads(output.read_text())
        self.assertEqual(report['scriptSha256'], hashlib.sha256(driver.read_bytes()).hexdigest())
        self.assertTrue(report['sourceIdentityStable'])
        self.assertEqual(len(report['toolFileIdentity']), 5)

    def test_input_cli_errors_do_not_expose_paths(self):
        driver = DRIVER.with_name('media-h0-input.py')
        for source, options in ((self.root / 'private-missing.mp4', []),
                                (self.media, ['--ffprobe', str(self.root / 'private-missing-tool')])):
            output = self.root / 'input-failed.json'
            result = subprocess.run([sys.executable, str(driver), '--input', str(source),
                                     '--output', str(output), *options],
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=3)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(json.loads(result.stderr)['status'], 'FAIL')
            self.assertNotIn(str(self.root), result.stderr.decode())
            self.assertFalse(output.exists())

    def test_sigint_during_probe_reaps_child(self):
        self.cancel_signal = signal.SIGINT
        self.test_signal_during_probe_reaps_child()

    def test_sigint_during_version_query_reaps_child(self):
        self.cancel_signal = signal.SIGINT
        self.test_signal_during_version_query_reaps_child()

    def test_signal_during_probe_reaps_child(self):
        for driver in (DRIVER, DRIVER.with_name('media-h0-input.py')):
            with self.subTest(driver=driver.name):
                log = self.root / (driver.name + '.pid')
                tool = self.root / (driver.name + '.tool')
                tool.write_text('#!/bin/sh\nif [ "$1" = "-version" ]; then echo "fixture version"; exit 0; fi\necho $$ > "' + str(log) + '"\nexec sleep 10\n')
                tool.chmod(0o700)
                output = self.root / (driver.name + '.json')
                command = [sys.executable, str(driver), '--input', str(self.media),
                           '--output', str(output), '--ffprobe', str(tool)]
                if driver == DRIVER:
                    command += ['--stage', 'inspect']
                process = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
                pid = None
                try:
                    deadline = time.monotonic() + 3
                    while time.monotonic() < deadline:
                        if log.exists() and log.read_text().strip():
                            pid = int(log.read_text().strip())
                            break
                        time.sleep(0.01)
                    self.assertIsNotNone(pid)
                    process.send_signal(getattr(self, 'cancel_signal', signal.SIGTERM))
                    _, error = process.communicate(timeout=2)
                    self.assertNotEqual(process.returncode, 0)
                    self.assertEqual(json.loads(error)['status'], 'FAIL')
                    with self.assertRaises(ProcessLookupError):
                        os.kill(pid, 0)
                    self.assertFalse(output.exists())
                finally:
                    if process.poll() is None:
                        process.kill()
                    process.communicate()
                    if pid is not None:
                        try:
                            os.kill(pid, 9)
                        except ProcessLookupError:
                            pass

    def test_truncated_and_corrupt_png_rejected(self):
        import struct
        import binascii
        def chunk(kind, payload):
            return struct.pack('>I', len(payload)) + kind + payload + struct.pack('>I', binascii.crc32(kind + payload) & 0xffffffff)
        header = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 320, 180, 8, 2, 0, 0, 0))
        for data in (header, header + chunk(b'IEND', b''), header + b'broken'):
            with self.subTest(size=len(data)), self.assertRaises(ValueError):
                STAGES.validate_png(data, (320, 180))

    def test_concat_container_is_rejected(self):
        playlist = self.root / 'input.ffconcat'
        playlist.write_text("ffconcat version 1.0\nfile 'input.mp4'\n")
        with self.assertRaises(ValueError):
            STAGES.INPUT.inspect(playlist, 'ffprobe')

    def test_invalid_thumbnail_does_not_publish(self):
        tool = self.root / 'invalid-tool'
        tool.write_text('#!/bin/sh\nfor target do :; done\nprintf invalid > "$target"\n')
        tool.chmod(0o700)
        output = self.root / 'invalid.json'
        result = self.cli('--output', str(output), '--stage', 'contact-sheet', '--ffmpeg', str(tool))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stderr)['errorType'], 'ValueError')
        self.assertNotIn(str(self.root), result.stderr.decode())
        self.assertFalse(output.exists())

    def test_source_replacement_does_not_publish(self):
        replacement = self.root / 'replacement.mp4'
        replacement.write_bytes(self.media.read_bytes())
        tool = self.root / 'replace-tool'
        ffmpeg = shutil.which('ffmpeg')
        tool.write_text('#!/bin/sh\nif [ "$1" = "-version" ]; then exec "' + ffmpeg + '" "$@"; fi\nif [ -e "' + str(replacement) + '" ]; then mv "' +
                        str(replacement) + '" "' + str(self.media) + '"; fi\nexec "' + ffmpeg + '" "$@"\n')
        tool.chmod(0o700)
        output = self.root / 'changed.json'
        result = self.cli('--output', str(output), '--stage', 'contact-sheet', '--workers', '1', '--ffmpeg', str(tool))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stderr)['errorType'], 'ValueError')
        self.assertNotIn(str(self.root), result.stderr.decode())
        self.assertFalse(output.exists())

    def test_exit_after_deadline_is_not_success(self):
        from unittest.mock import Mock, patch
        process = Mock(pid=12345, returncode=0)
        watcher = Mock()
        with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
            with patch.object(STAGES.INPUT.threading, 'Thread', return_value=watcher), \
                    patch.object(STAGES.INPUT.os, 'killpg'), \
                    patch.object(STAGES.INPUT.time, 'monotonic', return_value=11):
                with self.assertRaises(TimeoutError):
                    STAGES.INPUT.wait_tool(process, output, errors, threading.Event(), 10)

    def test_expired_budget_does_not_spawn(self):
        marker = self.root / 'spawned'
        tool = self.root / 'expired-tool'
        tool.write_text('#!/bin/sh\ntouch "' + str(marker) + '"\n')
        tool.chmod(0o700)
        from unittest.mock import patch
        with patch.object(STAGES.subprocess, 'Popen', side_effect=AssertionError('预算已过期仍启动工具')):
            with self.assertRaises(TimeoutError):
                STAGES.run_tool([str(tool)], threading.Event(), time.monotonic() - 1)
        self.assertFalse(marker.exists())

    def test_signal_cancels_all_active_workers(self):
        log = self.root / 'workers'
        tool = self.root / 'workers-tool'
        tool.write_text('#!/bin/sh\nif [ "$1" = "-version" ]; then echo "fixture version"; exit 0; fi\nfor target do :; done\nprintf "%s %s\\n" "$$" "$target" >> "' +
                        str(log) + '"\nexec sleep 10\n')
        tool.chmod(0o700)
        output = self.root / 'cancelled.json'
        process = subprocess.Popen([sys.executable, str(DRIVER), '--input', str(self.media),
                                    '--output', str(output), '--stage', 'contact-sheet',
                                    '--ffmpeg', str(tool), '--timeout', '10'],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            deadline = time.monotonic() + 5
            workers = []
            while time.monotonic() < deadline:
                if log.exists():
                    workers = [line.split(' ', 1) for line in log.read_text().splitlines()]
                    if len(workers) == 3:
                        break
                if process.poll() is not None:
                    break
                time.sleep(0.01)
            self.assertEqual(len(workers), 3, '未观察到三个实际活动工具')
            process.send_signal(getattr(self, 'cancel_signal', signal.SIGTERM))
            self.assertNotEqual(process.wait(timeout=2), 0)
            self.assertFalse(output.exists())
            for pid, target in workers:
                with self.assertRaises(ProcessLookupError):
                    os.kill(int(pid), 0)
                self.assertFalse(Path(target).parent.exists())
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()

    def test_signal_during_version_query_reaps_child(self):
        log = self.root / 'version.pid'
        tool = self.root / 'version-tool'
        tool.write_text('#!/bin/sh\necho $$ > "' + str(log) + '"\nexec sleep 10\n')
        tool.chmod(0o700)
        output = self.root / 'version.json'
        process = subprocess.Popen([sys.executable, str(DRIVER), '--input', str(self.media),
                                    '--output', str(output), '--stage', 'inspect', '--ffprobe', str(tool)],
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        pid = None
        try:
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                if log.exists() and log.read_text().strip():
                    pid = int(log.read_text().strip())
                    break
                time.sleep(0.01)
            self.assertIsNotNone(pid)
            process.send_signal(getattr(self, 'cancel_signal', signal.SIGTERM))
            _, error = process.communicate(timeout=2)
            self.assertNotEqual(process.returncode, 0)
            self.assertEqual(json.loads(error)['status'], 'FAIL')
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)
            self.assertFalse(output.exists())
        finally:
            if process.poll() is None:
                process.kill()
            process.communicate()
            if pid is not None:
                try:
                    os.kill(pid, 9)
                except ProcessLookupError:
                    pass

    def test_successful_leader_does_not_leave_running_descendant(self):
        log = self.root / 'descendant.pid'
        tool = self.root / 'background-tool'
        tool.write_text('#!/bin/sh\nsleep 30 &\necho $! > "' + str(log) + '"\nexit 0\n')
        tool.chmod(0o700)
        pid = None
        try:
            STAGES.run_tool([str(tool)], threading.Event(), time.monotonic() + 3)
            pid = int(log.read_text().strip())
            deadline = time.monotonic() + 1
            while True:
                observed = subprocess.run(['ps', '-o', 'stat=', '-p', str(pid)],
                                          stdout=subprocess.PIPE, check=False, timeout=1)
                state = observed.stdout.decode().strip()
                if not state or state.startswith('Z'):
                    break
                if time.monotonic() >= deadline:
                    self.fail('正常退出的工具遗留运行中的后代：' + state)
                time.sleep(0.01)
        finally:
            if pid is not None:
                try:
                    os.kill(pid, 9)
                except ProcessLookupError:
                    pass

    def test_active_workers_reaped_after_timeout(self):
        log = self.root / 'pids'
        tool = self.root / 'tool'
        tool.write_text('#!/bin/sh\nprintf "%s\\n" "$$" >> "' + str(log) + '"\nexec sleep 10\n')
        tool.chmod(0o700)
        cancel = threading.Event()
        def cancel_after_start():
            deadline = time.monotonic() + 5
            while not log.exists() and time.monotonic() < deadline:
                if cancel.wait(0.01):
                    return
            cancel.set()
        watcher = threading.Thread(target=cancel_after_start)
        watcher.start()
        try:
            with self.assertRaises(TimeoutError):
                STAGES.run_tool([str(tool)], cancel, time.monotonic() + 6)
        finally:
            cancel.set()
            watcher.join()
        pids = [int(line) for line in log.read_text().splitlines()]
        self.assertGreater(len(pids), 0)
        self.assertLessEqual(len(pids), 3)
        for pid in pids:
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)


if __name__ == '__main__':
    unittest.main()
