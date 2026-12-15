"""同包混装及公开 reload 探针；真实供应商支持与已验基线回滚独立阻断。"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import re

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('composer_pty', HERE.parent / 'pty/composer-predictions.py')
pty = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pty)
FIXTURE = HERE / 'composer-predictions-rollback.ts'
EXPECTED = '977bbc867f00102ae76ee6d17d4a3a1839393a136b18c3f7a06244fcd41e0fb6'

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--evidence', required=True, type=Path)
    parser.add_argument('--drain-only', action='store_true', help='只运行两个无metrics actual-drain加载顺序；每组仍必测跨10s、reload、第二真实回合、关闭保稿、晚结果及JSONL计量，不跳hardcases')
    args = parser.parse_args()
    output = args.evidence.resolve(); output.mkdir(parents=True, exist_ok=False)
    report = {'contract':'v1.2','cases':[], 'rollback':{'status':'BLOCKED','reason':'没有找到绑定先前已验状态与字节哈希的0.4.3基线；版本号不能替代。'},'supportedRealProviders':[]}
    source = Path('/private/tmp/pi-prompt-v12-final.ju0ytd')
    tgz = source / 'jackice-pi-prompt-0.4.3.tgz'
    assert pty.sha(tgz) == EXPECTED
    node = shutil.which('node'); npm = shutil.which('npm')
    cli = Path('/Users/jackice/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')
    report.update(candidateSha256=EXPECTED, hostCliSha256=pty.sha(cli), runnerSha256=pty.sha(Path(__file__)), fixtureSha256=pty.sha(FIXTURE))
    report['drainOnly']=args.drain_only
    report['drainHardcases']=['pending-over-10s-under-15s','reload-abort-without-physical-end','second-real-turn-settled-no-second-prediction','off-reload-preserves-draft','late-result-no-revival','same-request-single-cancelled-known-input2-output3']
    frozen_root=(source/'install/node_modules/@jackice/pi-prompt').resolve()
    frozen={str(p.relative_to(frozen_root)):pty.sha(p) for p in frozen_root.rglob('*') if p.is_file()}
    if args.drain_only:
      report['targetManifestPackages']={'status':'BLOCKED','reason':'既有0.2.2/1.3.4离线缓存缺失保留；drain-only不重试npm或混装矩阵。'}
    try:
      with tempfile.TemporaryDirectory(prefix='composer-rollback-',dir='/tmp') as temp:
        sandbox=Path(temp).resolve()
        for part in ('home','agent','sessions','cwd','prefix','packs'): (sandbox/part).mkdir()
        deny=sandbox/'deny.mjs'; deny.write_text(pty.DENY)
        env={'PATH':os.environ.get('PATH',os.defpath),'TERM':'xterm-256color','LANG':'en_US.UTF-8','HOME':str(sandbox/'home'),'PI_CODING_AGENT_DIR':str(sandbox/'agent'),'NODE_OPTIONS':'--import='+str(deny)}
        check="import fs from 'node:fs'; import net from 'node:net'; let count=0; for (const action of [()=>fs.readFileSync('/outside/auth.json'),()=>net.connect(1,'127.0.0.1'),()=>fetch('https://example.invalid')]) {try{action()}catch{count++}} if(count!==3) process.exit(1); console.log('network/account guards: 3/3');"
        tested=subprocess.run([node,'--input-type=module','-e',check],cwd=sandbox,env=env,capture_output=True,text=True,timeout=8)
        (output/'guard-selftest.txt').write_text(tested.stdout+tested.stderr)
        report['guardSelftestExit']=tested.returncode
        assert tested.returncode==0
        # npm cache read uses explicit path only; no user npmrc or account config is loaded.
        cache=Path('/Users/jackice/.npm')
        shutil.copytree(source/'install/node_modules',sandbox/'prefix/node_modules',symlinks=True)
        if not args.drain_only:
          command=[npm,'--userconfig','/dev/null','--cache',str(cache),'pack','--offline','--ignore-scripts','--json','--pack-destination',str(sandbox/'packs'),'@jackice/pi-message-metrics@0.2.2','@jackice/pi-tool-ui@1.3.4']
          packed=subprocess.run(command,cwd=sandbox,env=env,capture_output=True,text=True,timeout=30)
          (output/'offline-pack.stdout.txt').write_text(packed.stdout); (output/'offline-pack.stderr.txt').write_text(packed.stderr)
          report['packCommand']=command; report['packExit']=packed.returncode
          if packed.returncode:
            report['targetManifestPackages']={'status':'BLOCKED','reason':'0.2.2/1.3.4 tgz不在离线缓存；后续仅验证已冻结0.2.0/1.3.3混装。'}
            archives=[tgz,Path('/private/tmp/h0-packs/jackice-pi-message-metrics-0.2.0.tgz'),Path('/private/tmp/h0-packs/jackice-pi-tool-ui-1.3.3.tgz')]
          else:
            archives=[tgz]+[sandbox/'packs'/row['filename'] for row in json.loads(packed.stdout)]
          report['archiveSha256']={str(path):pty.sha(path) for path in archives}
          command=[npm,'--userconfig','/dev/null','--cache',str(cache),'install','--offline','--ignore-scripts','--no-audit','--no-fund','--prefix',str(sandbox/'prefix')]+list(map(str,archives))
          installed=subprocess.run(command,cwd=sandbox,env=env,capture_output=True,text=True,timeout=40)
          (output/'install.stdout.txt').write_text(installed.stdout); (output/'install.stderr.txt').write_text(installed.stderr)
          report['installCommand']=command; report['installExit']=installed.returncode
          assert installed.returncode==0
        modules=sandbox/'prefix/node_modules'; root=modules/'@jackice/pi-prompt'
        report['packages']={}
        for name in (('pi-prompt','pi-ui') if args.drain_only else ('pi-prompt','pi-message-metrics','pi-tool-ui','pi-ui')):
          path=modules/'@jackice'/name; manifest=json.loads((path/'package.json').read_text())
          assert not path.is_symlink()
          report['packages'][name]={'manifest':manifest,'manifestSha256':pty.sha(path/'package.json')}
        report['isolation']={part:str((sandbox/part).resolve()) for part in ('home','agent','sessions','cwd')}
        for mode in (('drain',) if args.drain_only else ('default','injected','drain')):
          for order in ('prompt-first','prompt-last'):
            name=mode+'-'+order; case=output/name; case.mkdir(); log=case/'events.jsonl'
            previous_ledgers=set((sandbox/'agent/pi-prompt/prediction-usage').glob('*.jsonl'))
            (sandbox/'agent/pi-prompt.json').write_text(json.dumps({'shape':'band','composerPredictions':{'enabled':True},'sessionTitle':{'autoName':False}}))
            (sandbox/'agent/settings.json').write_text(json.dumps({'quietStartup':True,'radiusIntroShown':True}))
            extensions=[str(modules/'@jackice/pi-message-metrics/dist/index.js'),str(modules/'@jackice/pi-tool-ui/dist/index.js')]
            if mode=='drain': extensions=[]
            owner=[str(root/'index.ts'),str(FIXTURE)] if mode=='default' else [str(FIXTURE)]
            entries=owner+extensions if order=='prompt-first' else extensions+owner
            command=[node,str(cli),'--offline','--no-mcp','-nc','-ne','--no-skills','--no-prompt-templates']
            for entry in entries: command+=['-e',entry]
            command+=['--model','rollback-local/local','--session-dir',str(sandbox/'sessions')]
            current={**env,'ROLLBACK_PACKAGE':str(root),'ROLLBACK_MODE':mode,'ROLLBACK_LOG':str(log),'ROLLBACK_INTERVAL_FIFO':str(sandbox/'interval.fifo')}
            t=pty.Terminal(command,sandbox/'cwd',current,log,120); status='FAIL'
            try:
              t.event('ready'); t.screen(lambda s:'╰' in s,'原生输入框')
              t.key('合成回滚检查'.encode(),'合成回滚检查'); t.send(b'\r'); t.event('settled')
              if mode!='default':
                deadline=__import__('time').monotonic()+.5
                while __import__('time').monotonic()<deadline: t.read()
                if mode=='drain': t.event('prediction-request')
                if mode=='drain':
                  first=next(r for r in pty.records(log) if r['event']=='prediction-request')
                  offset=len(pty.records(log)); t.send(b'/rollback-reload\r'); new=t.event('ready',after=offset)
                  assert new['instance']>first['instance']
                  # One timer, one blocking event wait. No sleep/log polling during the 11s interval.
                  import select
                  current_fifo=sandbox/'interval.fifo'
                  os.mkfifo(current_fifo)
                  fifo=os.open(current_fifo,os.O_RDWR|os.O_NONBLOCK)
                  t.send(b'/rollback-interval\r')
                  # Drain PTY with one deadline; the timer signals completion through a FIFO.
                  deadline=__import__('time').monotonic()+13
                  while True:
                    remaining=deadline-__import__('time').monotonic()
                    assert remaining>0, '单一截止事件等待超时'
                    readable=select.select([t.fd,fifo],[],[],remaining)[0]
                    assert readable, '截止前无interval事件'
                    if t.fd in readable: t.read()
                    if fifo in readable:
                      assert os.read(fifo,64)==b'interval-ended'
                      break
                  os.close(fifo); current_fifo.unlink()
                  interval=next(r for r in pty.records(log) if r['event']=='interval-ended')
                  assert 10000<interval['at']-first['at']<15000
                  offset=len(pty.records(log))
                  t.key('第二轮合成检查'.encode(),'第二轮合成检查'); t.send(b'\r'); settled=t.event('settled',after=offset)
                  deadline=__import__('time').monotonic()+.5
                  while __import__('time').monotonic()<deadline: t.read()
                  assert 10000<settled['at']-first['at']<15000
                  assert sum(r['event']=='prediction-request' for r in pty.records(log))==1, '旧物理任务仍在途时新实例重复派发'
                  assert not any(r['event']=='late-result' for r in pty.records(log))
                  assert any(r['event']=='prediction-abort' for r in pty.records(log))
                  report.setdefault('drainIntervals',[]).append({'case':name,'firstRequestAt':first['at'],'intervalEndedAt':interval['at'],'secondSettledAt':settled['at'],'elapsedMs':settled['at']-first['at']})
              offset=len(pty.records(log)); t.send(b'/rollback-off\r'); t.event('off-written',after=offset)
              ready=t.event('ready',after=offset)
              assert ready['text']=='保留草稿', 'reload没有保留公开setEditorText草稿'
              session=Path(ready['session']); before=next(r['sha256'] for r in pty.records(log)[offset:] if r['event']=='session-before-reload')
              report.setdefault('sessionReloadHashes',[]).append({'case':name,'before':before,'after':pty.sha(session),'equal':before==pty.sha(session)})
              offset=len(pty.records(log)); t.send(b'\x15/rollback-state\r'); state=t.event('state',after=offset)
              if mode!='default' and any(r['event']=='prediction-request' for r in pty.records(log)):
                offset=len(pty.records(log)); t.send(b'/rollback-release\r'); t.event('released',after=offset)
                offset=len(pty.records(log)); t.send(b'/rollback-state\r'); late=t.event('state',after=offset)
                assert late['text']=='', '旧任务晚结果复活草稿'
              t.send(b'/prompt-ui status\r'); t.screen(lambda s:'off' in s or 'unsupported' in s,'关闭状态')
              rows=pty.records(log)
              assert sum(r['event']=='prediction-request' for r in rows)<=1
              assert sum(r['event']=='main-request' for r in rows)==(2 if mode=='drain' else 1)
              report.setdefault('observations',[]).append({'case':name,'anchor':[r for r in rows if r['event']=='anchor'],'settled':[r for r in rows if r['event']=='settled'],'predictionCalls':sum(r['event']=='prediction-request' for r in rows)})
              t.quit(); status='PASS' if mode=='default' else 'PARTIAL'
            finally:
              t.close(); (case/'raw.ansi').write_bytes(t.raw)
              report['cases'].append({'id':name,'status':status,'hostExit':t.proc.returncode,'command':command})
              for file in set((sandbox/'agent/pi-prompt/prediction-usage').glob('*.jsonl'))-previous_ledgers: (case/file.name).write_bytes(file.read_bytes())
              if mode=='drain' and status!='FAIL':
                ledger=[row for file in case.glob('*.jsonl') if file.name!='events.jsonl' for row in pty.records(file)]
                starts=[row for row in ledger if row['status']=='started']
                terminals=[row for row in ledger if row['status']!='started']
                assert len(starts)==len(terminals)==1, '必须恰好一次started及终态'
                terminal=terminals[0]
                assert terminal['requestId']==starts[0]['requestId']
                assert terminal['status']=='cancelled' and terminal['usageKnown'] is True
                assert terminal['usage']=={'input':2,'output':3}
                report.setdefault('ledgerAssertions',[]).append({'case':name,'requestId':terminal['requestId'],'terminalCount':len(terminals),'status':terminal['status'],'usage':terminal['usage']})
    finally:
      assert pty.sha(tgz)==EXPECTED
      assert frozen=={str(p.relative_to(frozen_root)):pty.sha(p) for p in frozen_root.rglob('*') if p.is_file()}, '冻结候选安装字节变化'
      report['frozenCandidateUnchanged']=True
      report['evidenceSha256']={str(p.relative_to(output)):pty.sha(p) for p in output.rglob('*') if p.is_file()}
      (output/'result.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
    return 0

if __name__=='__main__': raise SystemExit(main())
