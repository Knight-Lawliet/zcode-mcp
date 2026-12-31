import {interval} from './report.mjs';
import {alive} from './scheduler.mjs';
import {fork} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync,renameSync,linkSync,unlinkSync,readdirSync,existsSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

const root=path.resolve(process.env.ZCODE_JOB_DIR || path.join(homedir(),'.zcode-mcp','jobs'));
const file=(id,suffix='json')=>path.join(root,id+'.'+suffix);
const active=s=>['queued','running'].includes(s.status);
export const cancelled=id=>existsSync(file(id,'cancel'));

export function cancelRecord(id){
  try{return JSON.parse(readFileSync(file(id,'cancel'),'utf8'))}catch{return undefined}
}

export function save(state) {
  state.updated_at=Date.now();
  const tmp=file(state.job_id,'tmp');
  writeFileSync(tmp,JSON.stringify(state),{mode:0o600});
  // Readers on Windows may briefly hold a handle without delete sharing.
  for(let attempt=0;;attempt++){
    try{renameSync(tmp,file(state.job_id));break}
    catch(e){
      if(attempt>=5 || !['EPERM','EBUSY','EACCES'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10*(2**attempt));
    }
  }
}

function read(id) {
  try {return JSON.parse(readFileSync(file(id),'utf8'))}
  catch(e){if(e.code!=='ENOENT') throw e}
}

function summary(state) {
  const {result,worker_pid,cli_pid,handoff,...info}=state;
  if(handoff) info.handoff={kind:handoff.kind,finished:!!handoff.finished_at,codex_window:handoff.codex_window};
  if(['failed','verification_failed','cleanup_failed','timed_out'].includes(state.status)){
    const v=result?.verification;
    info.error=String(result?.error || (v && v.status!=='passed' && (v.error||v.stderr||v.stdout)) ||
      result?.quality?.error || result?.stderr || state.status).trim().slice(-400);
  }
  const measured=result?.usage_source?result.usage:result?.parsed?.usage;
  if(measured) info.usage=usage(measured);
  if(result?.usage_source) info.usage_source=result.usage_source;
  if(result?.changes) info.file_changes={count:result.changes.count,partial:result.changes.partial};
  if(state.finished_at) delete info.locked_write_root;
  if(state.finished_at && !state.started_at) info.run_sec=0;
  if(state.started_at) {
    info.queue_sec=(state.started_at-state.created_at)/1000;
    info.run_sec=Math.round(((state.finished_at||Date.now())-state.started_at)/1000);
  }
  const age=Date.now()-state.updated_at;
  if(active(state) && age>30000){
    info.status=worker_pid && !alive(worker_pid) && !alive(cli_pid)?'interrupted':'unresponsive';
    info.warning='后台心跳中断，请先核对进程和文件，勿自动重跑。';
    if(worker_pid && !alive(worker_pid) && alive(cli_pid)){
      info.orphan_pid=cli_pid;
      info.warning+=' Worker 已退出，请先核实 PID '+cli_pid+' 的进程身份，勿按 PID 自动强杀。';
    }
  }
  else if(active(state) && cancelled(state.job_id)){
    info.status='cancelling';
    info.cancellation=cancelRecord(state.job_id);
  }
  if(active(state)){
    if(state.last_activity_at) info.inactive_sec=Math.max(0,Math.floor((Date.now()-state.last_activity_at)/1000));
    info.next_action=['running','queued','cancelling'].includes(info.status)?'wait':'diagnose';
  }
  return {...info,elapsed_sec:Math.round(((state.finished_at||Date.now())-state.created_at)/1000)};
}

function recent(cwd) {
  if(!existsSync(root)) return [];
  const jobs=[];
  for(const name of readdirSync(root)){
    if(!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
    const id=name.slice(0,-5);
    let s;
    try {s=read(id)} catch {continue}
    if(!s || s.job_id!==id || typeof s.cwd!=='string') continue;
    if((s.finished_at || (active(s) && s.worker_pid && !alive(s.worker_pid) && !alive(s.cli_pid))) && Date.now()-(s.finished_at||s.updated_at)>7*86400000){
      try { unlinkSync(file(id)); } catch {}
      continue;
    }
    if(cwd && s.cwd.toLowerCase()===cwd.toLowerCase()) jobs.push(summary(s));
  }
  return jobs.sort((a,b)=>b.created_at-a.created_at);
}

function usage(u){
  return Object.fromEntries(['inputTokens','outputTokens','reasoningTokens','cacheReadTokens','totalTokens','modelRequestCount'].filter(k=>Number.isFinite(u[k])).map(k=>[k,u[k]]));
}
export function list(cwd) {
  const jobs=recent(cwd).slice(0,30);
  const totals={jobs:jobs.length,with_usage:0,seconds:0,rework:0,takeover:0};
  for(const j of jobs){
    if(['rework','takeover'].includes(j.handoff?.kind)) totals[j.handoff.kind]++;
    if(j.finished_at) totals.seconds+=j.run_sec??j.elapsed_sec;
    if(j.usage){
      totals.with_usage++;
      for(const [k,v] of Object.entries(j.usage)) totals[k]=(totals[k]||0)+v;
    }
  }
  return {ok:true,jobs,totals};
}

let lastSweep=Date.now();
export async function submit(task,warnings) {
  mkdirSync(root,{recursive:true,mode:0o700});
  // Sweep infrequently, never scan all previous answers on every submission.
  if(Date.now()-lastSweep>3600000){
    lastSweep=Date.now();
    setImmediate(()=>{try {recent(null)} catch {}});
  }
  const job_id=randomUUID();
  let reused;
  const state={job_id,profile:task.profile,locked_write_root:task.allow_edits&&!task.isolate_worktree?task.cwd:undefined,status:'queued',created_at:Date.now(),cwd:task.cwd,
    idle_timeout_sec:task.idle_timeout_sec,mode:task.allow_edits?(task.edit_mode??'edit'):(task.model||task.reasoning_level||task.native_progress)?'guarded':'plan',timeout_sec:task.timeout_sec,warnings};
  save(state);
  try {
    // Send the task over a short-lived IPC channel, never via a job input file.
    await new Promise((resolve,reject)=>{
      const worker=fork(path.join(import.meta.dirname,'worker.mjs'),[],{
        detached:true,windowsHide:true,stdio:['ignore','ignore','ignore','ipc'],execArgv:[]
      });
      const alarm=setTimeout(()=>{
        worker.unref();
        if(worker.connected) worker.disconnect();
        resolve();
      },11000);
      alarm.unref();
      worker.on('error',reject);
      worker.once('exit',()=>reject(Error('后台进程未确认启动')));
      worker.once('message',msg=>{
        reused=msg?.reused;
        clearTimeout(alarm);
        if(worker.connected) worker.disconnect();
        worker.unref();
        resolve();
      });
      worker.send({state,task},err=>{if(err) reject(err)});
    });
  } catch(e) {
    const current=read(job_id);
    if(current.status==='queued'){
      save({...state,status:'failed',finished_at:Date.now(),result:{ok:false,error:e.message}});
      return {ok:false,job_id,error:e.message};
    }
  }
  if(reused){
    try{unlinkSync(file(job_id))}catch{}
    return {ok:true,...summary(read(reused)),reused:true};
  }
  const info=summary(read(job_id));
  return {ok:!info.error,...info};
}

export async function inspect(id,action,wait,signal,request={}) {
  let until;
  let renew=action==='result' && wait==null && process.env.ZCODE_AUTO_WAIT==='1';
  let delay=400;
  for(;;){
    const s=read(id);
    if(!s) return {ok:false,job_id:id,error:'找不到任务，请核对 job_id 或检查结果是否已过期。'};
    const info=summary(s);
    until??=Date.now()+1000*(wait??interval(info.elapsed_sec));
    if(s.redirect) return inspect(s.redirect,action,wait,signal,request);
    if(info.status==='interrupted') return {ok:false,...info,error:info.warning};
    if(!active(s)) return {ok:true,...info,...(action==='result'?{result:s.result}:{})};
    if(action==='cancel' && info.status==='unresponsive') return {ok:false,...info,error:info.warning};
    if(action==='cancel'){
      if(info.status==='cancelling') return {ok:true,...info};
      const {category,reason}=request;
      if(!category || !reason?.trim()) return {ok:false,...info,error:'取消需提供 category 和具体 reason。'};
      if(category==='stalled' && (info.status!=='running' || info.monitor_degraded ||
          !(info.inactive_sec >= (s.idle_timeout_sec||600))))
        return {ok:false,...info,error:'尚无足够停滞证据，请继续等待。'};
      const record={category,reason,requested_at:Date.now(),phase:s.phase,last_activity_at:s.last_activity_at};
      const tmp=file(id,randomUUID()+'.tmp');
      writeFileSync(tmp,JSON.stringify(record),{flag:'wx',mode:0o600});
      try{linkSync(tmp,file(id,'cancel'))}
      catch(e){if(e.code!=='EEXIST') throw e}
      finally{unlinkSync(tmp)}
      return {ok:true,...summary(read(id))};
    }
    if(renew && Date.now()>=until && ['running','queued'].includes(info.status)){
      renew=false;
      until+=1000*interval(info.elapsed_sec);
    }
    if(info.status==='unresponsive' || Date.now()>=until) return {ok:true,...info};
    await sleep(Math.min(delay,until-Date.now()),undefined,{signal});
    delay=Math.min(3000,delay*1.6);
  }
}

export function clearCancel(id) {
  try {unlinkSync(file(id,'cancel'))} catch {}
}
