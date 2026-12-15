"""官方未修改 Pi 的 resize-return→立即 Right/Tab；仅隔离 PTY/本地 provider。"""
import importlib.util
import os
from pathlib import Path
import tempfile
import time
import traceback

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('runtime_performance', HERE / 'composer-predictions-performance.py')
perf = importlib.util.module_from_spec(spec)
spec.loader.exec_module(perf)
pty = perf.pty
CANDIDATE = '继续检查合成测试结果并复核修改🙂'


class RecordedTerminal(pty.Terminal):
    def __init__(self, *args):
        self.timeline = []
        super().__init__(*args)

    def read(self):
        offset = len(self.raw)
        super().read()
        if len(self.raw) != offset:
            self.timeline.append({'event': 'ansi-read', 'monotonicNs': time.monotonic_ns(), 'offset': offset, 'bytes': len(self.raw) - offset})

    def send(self, data):
        before = time.monotonic_ns()
        os.write(self.fd, data)
        self.timeline.append({'event': 'input-write', 'beforeNs': before, 'afterNs': time.monotonic_ns(), 'hex': data.hex()})

    def immediate(self, width, key):
        # 故意不调用 read/event/screen，不截图、不等帧、不轮询、不 sleep。
        before = time.monotonic_ns()
        self.resize(width)
        returned = time.monotonic_ns()
        os.write(self.fd, key)
        written = time.monotonic_ns()
        receipt = {'event': 'resize-return-immediate-key', 'width': width, 'resizeStartNs': before,
                   'resizeReturnNs': returned, 'keyWrittenNs': written, 'returnToWriteUs': (written - returned) / 1000,
                   'hex': key.hex(), 'rawAnsiBytesBefore': len(self.raw), 'waitedForFrame': False}
        self.timeline.append(receipt)
        return receipt


def main():
    args = perf.arguments(__doc__)
    output = args.evidence.resolve(); output.mkdir(parents=True, exist_ok=False)
    report = {'status': 'FAIL', 'samples': []}; code = 1
    try:
        assert __debug__, '禁止 -O'
        root, report = perf.identity(args, output)
        report['runnerSha256'] = pty.sha(Path(__file__))
        report['performanceHelperSha256'] = pty.sha(HERE / 'composer-predictions-performance.py')
        report['guiGhostty'] = {'status': 'NOT-RUN', 'reason': '本次只操作本 runner 新建的 PTY。Ghostty/OS IME 的人工缩放按键仍需独立目标/用户操作；没有注入日常窗口。'}
        report['width2'] = {'status': 'FAIL', 'releaseException': '../../f3-metrics-anchor-2026-12-13/ime-manual-followup-02/release-exception.json',
                            'reason': '已批准发布例外：官方 Pi 1.9.1 两列中文 wordWrapLine 栈溢出；本轮未重跑、未改 PASS。'}
        report['limitations'] = ['resize 返回到 PTY write 不等待任何帧；宿主是否抢先处理某一帧不是公开事件，故不声称宿主输入前绝无重绘。',
                                 'UTF-8 注入不是系统中文输入法组字；Ghostty/tmux/IME 人工证据不在本次 PTY 签核范围。']
        with tempfile.TemporaryDirectory(prefix='composer-resize-', dir='/tmp') as directory:
            sandbox = Path(directory).resolve()
            node, envbase = perf.environment(sandbox, report)
            for enabled in [False, True]:
                for width in [4, 12]:
                    for keyname, key in [('right', b'\x1b[C'), ('tab', b'\t')]:
                        name = f'{width}-{keyname}-' + ('on' if enabled else 'off')
                        t, row = perf.launch(sandbox, root, args, node, envbase, name, enabled, 'resize', RecordedTerminal)
                        report['samples'].append(row)
                        row['width'] = width; row['key'] = keyname
                        try:
                            t.event('ready'); t.screen(lambda s: '╰─' in s, '真实输入框')
                            t.key(b'synthetic review', 'synthetic review'); t.send(b'\r'); t.event('settled')
                            if enabled:
                                t.event('prediction-result'); t.screen(lambda s: '继续' in s, '真实 offered 灰字')
                            t.key('继续'.encode(), '继续')
                            offset = len(pty.records(t.log))
                            row['immediateReceipt'] = t.immediate(width, key)
                            event = t.event('handleInput', lambda r: r['data'] == key.decode(), offset)
                            expected = event['text']
                            # 内核已修改尺寸，不代表 Pi 在按键前已收到 resize 通知或完成重绘。
                            assert expected in (('继续', CANDIDATE) if enabled else ('继续',))
                            row['acceptedText'] = expected; row['hostInputEvent'] = event
                            assert row['immediateReceipt']['returnToWriteUs'] < 1000, 'runner 未及时发送按键'
                            # 先回到119列并观察真实正文，再恢复120；避免窄→原宽合并后
                            # diff renderer 无需重写同样正文，导致“新ANSI必须含全文”的假阴性。
                            recovery_offset = len(t.raw); t.resize(119)
                            t.screen(lambda s: expected in s, '119列恢复后的完整正文', after=recovery_offset)
                            if enabled and expected == '继续':
                                t.screen(lambda s: '检查合成测试结果' in s, '宽屏候选可见', after=recovery_offset)
                                t.key(key, CANDIDATE)
                                expected = CANDIDATE
                            recovery_offset = len(t.raw); t.resize(120)
                            recovered = t.screen(lambda s: expected in s, '恢复120列后的完整正文', after=recovery_offset)
                            row['recoveredScreen'] = recovered
                            # 另测已确认的窄帧，而不是用 resize 与按键的竞争来猜是否可见。
                            frame_end = b'\x1b[?2026l'
                            ghost = b'\x1b[2m' + '继'.encode()
                            offset = len(t.raw); t.key(b'\x15', '')
                            if enabled:
                                t.screen(lambda _: ghost in t.raw[offset:], '空草稿的宽屏灰字', after=offset)
                            offset = len(t.raw); events_offset = len(pty.records(t.log))
                            t.resize(6)
                            t.event('terminal-resize', lambda r: r['columns'] == 6, after=events_offset)
                            t.screen(lambda _: frame_end in t.raw[offset:], '6 列重绘', after=offset)
                            narrow_frame = bytes(t.raw[offset:]).split(frame_end, 1)[0]
                            assert ghost not in narrow_frame, '测试前提：6 列无可见候选'
                            events_offset = len(pty.records(t.log)); t.send(key)
                            hidden = t.event('handleInput', lambda r: r['data'] == key.decode(), after=events_offset)
                            assert hidden['text'] == '', '隐藏候选不应填入草稿'
                            row['hiddenFrameInputEvent'] = hidden
                            offset = len(t.raw); t.resize(120)
                            if enabled:
                                t.screen(lambda _: ghost in t.raw[offset:], '恢复 120 列的灰字', after=offset)
                                t.key(key, CANDIDATE)
                            events = pty.records(t.log)
                            assert sum(e['event'] == 'main-request' for e in events) == 1, '接受不得自动提交'
                            assert sum(e['event'] == 'prediction-request' for e in events) == int(enabled)
                            # 同候选来源已失效：公开 setModel 后立刻缩窄和按键必须拒绝旧 suffix。
                            t.key(b'\x15', '')
                            offset = len(pty.records(t.log)); t.send(b'/runtime-model\r'); t.event('model-changed', after=offset)
                            t.key('继续'.encode(), '继续')
                            offset = len(pty.records(t.log))
                            row['invalidSourceReceipt'] = t.immediate(width, key)
                            stale = t.event('handleInput', lambda r: r['data'] == key.decode() and r['text'] == '继续', offset)
                            row['invalidSourceInputEvent'] = stale
                            recovery_offset = len(t.raw); t.resize(119)
                            t.screen(lambda s: '继续' in s, '来源失效后恢复119列', after=recovery_offset)
                            recovery_offset = len(t.raw); t.resize(120)
                            t.screen(lambda s: '继续' in s, '来源失效后恢复120列', after=recovery_offset)
                            events = pty.records(t.log)
                            assert sum(e['event'] == 'main-request' for e in events) == 1
                            assert sum(e['event'] == 'prediction-request' for e in events) == int(enabled)
                            row['sourceInvalidationStatus'] = 'PASS'
                            row['noSubmitStatus'] = 'PASS'
                            t.quit(); row['status'] = 'PASS'
                        except Exception:
                            row['error'] = traceback.format_exc()
                        finally:
                            perf.preserve(t, output, row)
                            perf.save(output / (name + '-timeline.json'), t.timeline)
            assert len(report['samples']) == 8 and all(r['status'] == 'PASS' for r in report['samples'])
        report['sandboxRemoved'] = not sandbox.exists()
        report['status'] = 'PASS-PTY-ONLY'; code = 0
    except Exception:
        report['error'] = traceback.format_exc()
    finally:
        report['exit'] = code
        report['evidenceSha256'] = {p.name: pty.sha(p) for p in output.iterdir() if p.is_file()}
        perf.save(output / 'result.json', report)
    return code


if __name__ == '__main__':
    raise SystemExit(main())
