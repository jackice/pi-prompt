import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// 只加载一次 owner。default 组由 CLI 加载 index.ts，本夹具不再调用工厂。
const key = Symbol.for('pi-prompt.rollback-probe.v12');
const scope = globalThis as typeof globalThis & { [key]?: { instance: number; release: (() => void) | undefined } };
const shared = scope[key] ??= { instance: 0, release: undefined };
export default async function (pi: ExtensionAPI) {
  const instance = ++shared.instance;
  const root = realpathSync(process.env.ROLLBACK_PACKAGE!);
  const log = (event: string, fields: object = {}) => appendFileSync(process.env.ROLLBACK_LOG!, JSON.stringify({event, instance, at: performance.now(), ...fields}) + '\n');
  const cost = {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0};
  let calls = 0;
  pi.registerProvider('rollback-local', { baseUrl: 'http://127.0.0.1:1', api: 'rollback-local', apiKey: 'synthetic',
    models: [{id:'local', name:'local', input:['text'], reasoning:false, cost, contextWindow:8192, maxTokens:1024}],
    streamSimple(model) {
      log('main-request');
      const stream = createAssistantMessageEventStream();
      const message = {role:'assistant' as const, content:[{type:'text' as const,text:'合成检查发现需要继续复核的改动'}], api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),stopReason:'stop' as const,usage:{input:3,output:4,cacheRead:0,cacheWrite:0,totalTokens:7,cost}};
      stream.push({type:'done',reason:'stop',message}); stream.end(); return stream;
    }});
  if (process.env.ROLLBACK_MODE !== 'default') {
    // 安装根由 runner 选择；静态导入会误载工作区。
    const {createExtension} = await import(pathToFileURL(join(root,'src/integration/pi.ts')).href);
    const {createPredictionLedger} = await import(pathToFileURL(join(root,'src/prediction/usage.ts')).href);
    createExtension(pi, {provider:{supports:()=>true, run: async (request: {signal: AbortSignal}) => {
      request.signal.addEventListener('abort',()=>log('prediction-abort'),{once:true});
      calls++; log('prediction-request',{calls});
      const pending = Promise.withResolvers<{text: string; usage: {input: number; output: number}; usageKnown: boolean}>();
      shared.release = () => { log('late-result'); pending.resolve({text:'继续检查合成结果',usage:{input:2,output:3},usageKnown:true}); };
      return await pending.promise;
    }}, ledger:createPredictionLedger({agentDir:process.env.PI_CODING_AGENT_DIR})});
  }
  pi.on('session_start', (_event,ctx) => {
    ctx.ui.onTerminalInput(data => { queueMicrotask(()=>log('handleInput',{data,text:ctx.ui.getEditorText()})); return undefined; });
    log('ready',{session:ctx.sessionManager.getSessionFile(),leaf:ctx.sessionManager.getLeafId(),text:ctx.ui.getEditorText()});
    const session=ctx.sessionManager.getSessionFile();
    if(session) log('session-open-hash',{sha256:createHash('sha256').update(readFileSync(session)).digest('hex')});
  });
  pi.on('turn_end',(event,ctx)=> log('anchor',{assistant:event.messageEntryId,leaf:ctx.sessionManager.getLeafId(),type:ctx.sessionManager.getEntry(ctx.sessionManager.getLeafId()!)?.type}));
  pi.on('agent_settled', (_event,ctx)=> log('settled',{leaf:ctx.sessionManager.getLeafId(),leafType:ctx.sessionManager.getEntry(ctx.sessionManager.getLeafId()!)?.type,text:ctx.ui.getEditorText()}));
  pi.on('session_shutdown', event=>log('shutdown',{reason:event.reason}));
  pi.registerCommand('rollback-reload',{description:'隔离启用态reload',handler:async (_args,ctx)=>{ await ctx.reload(); }});
  pi.registerCommand('rollback-off',{description:'隔离开关关闭',handler:async (_args,ctx)=>{
    const path=join(process.env.PI_CODING_AGENT_DIR!,'pi-prompt.json');
    const config=JSON.parse(readFileSync(path,'utf8')); config.composerPredictions.enabled=false; writeFileSync(path,JSON.stringify(config));
    log('off-written',{session:ctx.sessionManager.getSessionFile(),leaf:ctx.sessionManager.getLeafId()});
    const session=ctx.sessionManager.getSessionFile();
    if(session) log('session-before-reload',{sha256:createHash('sha256').update(readFileSync(session)).digest('hex')});
    ctx.ui.setEditorText('保留草稿');
    await ctx.reload();
  }});
  pi.registerCommand('rollback-release',{description:'释放忽略 abort 的旧任务',handler:async (_args,ctx)=>{
    assert.ok(shared.release); shared.release(); shared.release=undefined;
    log('released',{text:ctx.ui.getEditorText(),session:ctx.sessionManager.getSessionFile(),leaf:ctx.sessionManager.getLeafId()});
  }});
  pi.registerCommand('rollback-state',{description:'读取公开状态',handler:async (_args,ctx)=>log('state',{text:ctx.ui.getEditorText(),leaf:ctx.sessionManager.getLeafId(),session:ctx.sessionManager.getSessionFile()})});
  pi.registerCommand('rollback-interval',{description:'单一截止事件等待，保持旧物理请求在途',handler:async (_args,ctx)=>{
    const started=performance.now();
    log('interval-start',{deadline:started+11000});
    const timer=Promise.withResolvers<void>();
    setTimeout(timer.resolve,11000);
    await timer.promise;
    log('interval-ended',{started,elapsed:performance.now()-started,text:ctx.ui.getEditorText()});
    writeFileSync(process.env.ROLLBACK_INTERVAL_FIFO!,'interval-ended');
  }});
}
