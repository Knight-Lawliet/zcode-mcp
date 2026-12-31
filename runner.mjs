import {PassThrough} from 'node:stream';
import {bridge,useRuntime,runtimeArgs} from './runtime.mjs';
import {audited} from './audit.mjs';
import {preparePrompt} from './report.mjs';
import {spawn, execFile} from 'node:child_process';
import {statSync} from 'node:fs';
import path from 'node:path';

const file = p => !!statSync(p, {throwIfNoEntry:false})?.isFile();
const bin = process.env.NODE_BIN || 'node';
const names = path.extname(bin) ? [bin] : [bin+'.exe', bin];
const dirs = path.isAbsolute(bin) ? [''] : (process.env.PATH || '').split(';').map(d=>d.replaceAll('"','')).filter(path.isAbsolute);
export const node = dirs.flatMap(d=>names.map(n=>path.resolve(d,n))).find(file)
  || (bin==='node' ? process.execPath : bin);
export const entry = path.resolve(process.env.ZCODE_ENTRY || String.raw`D:\ZCode\resources\glm\zcode.cjs`);
const provider = path.resolve(path.dirname(entry),'../config/provider/zcode-builtin.json');

export function paths() {
  return {node, node_exists:path.isAbsolute(node) && file(node), entry, entry_exists:file(entry),
    provider_override:process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE || (file(provider) ? provider : null)};
}

import {randomUUID} from 'node:crypto';
import {collect} from './output.mjs';
import {acquire} from './scheduler.mjs';
import {monitor,stepUsage,resolveUsage} from './activity.mjs';

export async function execute(task,signal,onChange=()=>{},id=randomUUID()){
  const {cwd,prompt,timeout_sec,allow_edits,session_id}=task;
  const args=['--cwd',cwd,'--mode',allow_edits?(task.edit_mode??'edit'):'plan','--json','--no-color'];
  if(session_id) args.push('--resume',session_id);
  if(!allow_edits) args.push('--disallowed-tools','Bash Edit Write NotebookEdit Agent');
  args.push('--prompt',preparePrompt(task));
  const queue=AbortSignal.timeout((task.background?7200:10)*1000);
  let release;
  try {
    release=await acquire(task,{id,signal:AbortSignal.any([signal,queue]),
      onWait:details=>onChange({status:'queued',queue:details})});
  } catch(e){
    if(signal.aborted) return {ok:false,cancelled:true,error:'排队期间取消'};
    if(queue.aborted) return {ok:false,timed_out:true,timeout_reason:'queue',error:'等待排队超时，未执行。长任务请改用 zcode_submit。'};
    throw e;
  }
  try {
    if(signal.aborted) return {ok:false,cancelled:true};
    return await audited(task,signal,id,release,onChange,async dir=>{
    args[1]=dir;
    const started=Date.now();
    onChange({status:'running',queue:null,started_at:started});
    let result;
    for(let attempt=1;attempt<=2;attempt++){
      const left=timeout_sec-(Date.now()-started)/1000;
      if(left<=0 || signal.aborted) break;
      onChange({attempt,phase:'starting'});
      result=await run(args,dir,left,signal,{task:{...task,cwd:dir},onChange,release});
      result.attempts=attempt;
      // Only explicitly opted-in fresh read tasks with a known transient failure.
      if(!task.retry_once || allow_edits || session_id || result.ok || result.stdout ||
         result.cancelled || result.timed_out || !/ECONNRESET|EAI_AGAIN|ETIMEDOUT|HTTP 503/i.test(result.stderr)) break;
    }
    return result || {ok:false,cancelled:signal.aborted,timed_out:!signal.aborted};
    });
  } finally {release()}
}

export async function run(args,cwd,seconds,signal,options={}){
  const {task,onChange,release}=options;
  const start=Date.now();
  const env={...process.env};
  delete env.ZCODE_BIGMODEL_QUOTA_KEY;
  const override=paths().provider_override;
  if(override) env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE=override;
  signal.throwIfAborted();
  const native=useRuntime(task);
  const child=spawn(node,[entry,...(native?runtimeArgs(task):args)],{cwd,env,windowsHide:true,shell:false,stdio:[native?'pipe':'ignore','pipe','pipe']});
  const output=native?new PassThrough():child.stdout;
  const finish=collect(output,child.stderr,randomUUID());
  let timed_out=false,cancelled=false,error=null,killing,timeout_reason,cleanup_failed=false,closed=false;
  let observedSession,hadOutput=false,hadActivity=false;
  function observe({sessionId,...event}){
    if(sessionId) observedSession=sessionId;
    if(event.last_activity_at || event.event_seq>0 || event.phase==='generating' || event.phase==='tool') hadActivity=true;
    if(event.last_activity_at) lastEvent=event.last_activity_at;
    onChange(event);
  }
  // Read only completed steps. A telemetry sample must never refresh the activity clock.
  let sampling=false,lastSample=null,lastEvent=0;
  const metrics=task?.background?setInterval(async()=>{
    if(!observedSession || sampling || closed || lastSample===observedSession+':'+lastEvent) return;
    sampling=true;
    const key=observedSession+':'+lastEvent;
    try{
      const u=await stepUsage(observedSession,cwd,start,Date.now(),!!task.session_id);
      if(!closed){
        if(u) onChange({completed_requests:u.modelRequestCount,output_tokens:u.outputTokens});
        lastSample=key;
      }
    }finally{sampling=false}
  },10000):undefined;
  let probe,checking=false,disabled=false,probeErrors=0;
  const exited=new Promise(resolve=>{
    child.once('error',e=>{error=e.message});
    child.once('close',resolve);
  });
  function stop(reason){
    if(killing || !child.pid || closed || child.exitCode!==null) return;
    cancelled=reason==='cancel';
    timed_out=reason==='total'||reason==='idle'||reason==='startup';
    if(timed_out) timeout_reason=reason;
    const exe=path.join(process.env.SystemRoot||'C:/Windows','System32','taskkill.exe');
    killing=new Promise(done=>execFile(exe,['/PID',String(child.pid),'/T','/F'],
      {windowsHide:true,timeout:10000},failure=>{
        if(failure){
          cleanup_failed=true;
          error='taskkill failed: '+failure.message;
          child.kill();
          child.stdout.destroy();
          child.stderr.destroy();
        }
        done();
      }));
  }
  const cancel=()=>stop('cancel');
  const timer=setTimeout(()=>stop('total'),seconds*1000);
  signal.addEventListener('abort',cancel,{once:true});
  const idleSec=task?.idle_timeout_sec??0;
  const rawStartup=parseInt(process.env.ZCODE_STARTUP_TIMEOUT_SEC,10);
  const startupSec=idleSec>0?Math.min(Number.isFinite(rawStartup)&&rawStartup>0?rawStartup:120,idleSec):0;
  let pulse;
  if(task){
    try {release.setChildPid(child.pid||null)} catch(e){error=e.message;cancel()}
    onChange({cli_pid:child.pid,phase:'waiting'});
    for(const stream of [child.stdout,child.stderr]) stream.on('data',data=>{
      hadOutput=true;
      onChange({last_output_at:Date.now(),bytes:Buffer.byteLength(data)});
    });
    if(task.background && !native){
      const pollMs=startupSec>0?Math.min(3000,Math.max(200,Math.floor(startupSec*250))):3000;
      pulse=setInterval(async ()=>{
        if(closed) return;
        if(!hadActivity && !hadOutput && startupSec>0 && Date.now()-start>startupSec*1000){
          stop('startup');
          return;
        }
        if(disabled || checking) return;
        checking=true;
        try {
          probe ||= await monitor(child.pid,task,start);
          if(!probe){disabled=true;return}
          if(closed){probe.close();return}
          const event=probe.sample();
          probeErrors=0;
          if(!event) return;
          observe(event);
          if(idleSec && Date.now()-event.last_activity_at>idleSec*1000) stop('idle');
        } catch {
          if(++probeErrors>=3){disabled=true;onChange({monitor_degraded:true})}
        } finally {checking=false}
      },pollMs);
    }
  }
  if(signal.aborted) cancel();
  let protocol;
  if(native){
    let activity=Date.now();
    if(idleSec){
      const nativePollMs=startupSec>0?Math.min(1000,Math.max(200,Math.floor(startupSec*250))):1000;
      pulse=setInterval(()=>{
        if(!hadActivity && startupSec>0 && Date.now()-start>startupSec*1000) stop('startup');
        else if(Date.now()-activity>idleSec*1000) stop('idle');
      },nativePollMs);
    }
    protocol=bridge(child,cwd,task,args.at(-1),event=>{
      activity=Date.now();
      observe(event);
    },signal)
      .then(result=>output.write(JSON.stringify(result)))
      .catch(e=>{if(!timed_out&&!cancelled){error=e.message;setTimeout(()=>stop("protocol"),2500).unref()}})
      .finally(()=>{output.end();child.stdin.end()});
  }
  const exit_code=await exited;
  await protocol;
  closed=true;
  clearInterval(metrics);
  clearInterval(pulse);
  clearTimeout(timer);
  signal.removeEventListener('abort',cancel);
  probe?.close();
  await killing;
  const result=await finish({exit_code,timed_out,cancelled,duration_sec:(Date.now()-start)/1000,
    error,doctor:!task,cleanup_failed,timeout_reason});
  if(task?.background){
    const parsed=result.parsed;
    const id=observedSession||parsed?.sessionId||task.session_id;
    const sessionUsage=!task.session_id && parsed?.usage?.totalTokens>0?parsed.usage:null;
    const steps=(!sessionUsage || native)?await stepUsage(id,cwd,start,Date.now(),!!task.session_id):null;
    const resolved=resolveUsage(sessionUsage,steps);
    result.usage_source=resolved.usage_source;
    if(resolved.usage) result.usage=resolved.usage;
  }
  return result;
}
