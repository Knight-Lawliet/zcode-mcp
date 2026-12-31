import {save,cancelled,clearCancel,cancelRecord} from './jobs.mjs';
import {execute} from './runner.mjs';

process.once('message',async ({state,task})=>{
  const control=new AbortController();
  state.worker_pid=process.pid;
  let ready=false;
  function update({bytes,...changes}){
    const previous=state.status;
    Object.assign(state,changes);
    if(bytes) state.output_bytes=(state.output_bytes||0)+bytes;
    if(changes.queue?.reason==='duplicate' && !state.duplicate){
      state.duplicate=true;
      state.warnings.push('相同任务正在运行或排队，本次等待执行。多余提交请取消。');
    }
    if(!ready || previous!==state.status || changes.cli_pid || changes.worktree){
      try {save(state)} catch(e){state.save_error=e.code||'unknown';control.abort()}
      if(!ready && process.connected) process.send('ready',()=>{});
      ready=true;
    }
  }
  const tick=setInterval(()=>{
    if(cancelled(state.job_id)) control.abort();
    if(Date.now()-state.updated_at>=3000){
      try {save(state)} catch(e){state.save_error=e.code||'unknown';control.abort()}
    }
  },400);
  try {
    if(cancelled(state.job_id)) control.abort();
    state.result=await execute(task,control.signal,update,state.job_id);
  } catch(e){
    if(e.reused){
      if(process.connected) await new Promise(done=>process.send({reused:e.reused},done));
      else save({...state,redirect:e.reused,status:'reused',finished_at:Date.now()});
      return;
    }
    state.result={ok:false,error:e.message};
  } finally {clearInterval(tick)}
  const request=cancelRecord(state.job_id);
  if(request) state.cancellation=request;
  const r=state.result;
  if(r.ok && (r.verification && r.verification.status!=='passed' ||
    r.quality && r.quality.status!=='computed')) state.validation_failed=true;
  state.status=r.cleanup_failed?'cleanup_failed':r.timed_out?'timed_out':r.cancelled?'cancelled':state.validation_failed?'verification_failed':r.ok?'completed':'failed';
  state.finished_at=Date.now();
  state.queue=null;
  state.phase=state.status;
  state.timeout_reason=r.timeout_reason;
  save(state);
  if(!ready && process.connected) process.send('ready',()=>{});
  clearCancel(state.job_id);
});
