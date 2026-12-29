import {createInterface} from 'node:readline';
import {setTimeout as pause} from 'node:timers/promises';

const deny=['Bash','Edit','Write','NotebookEdit','Agent'];
const readOnly={toolAllowlist:['Read','Glob','Grep'],toolDenylist:deny};
const mode=t=>t.allow_edits?(t.edit_mode??'edit'):'guarded';
export const useRuntime=t=>!!(t?.model || t?.reasoning_level || t?.native_progress);
export const runtimeArgs=t=>['app-server','--stdio',...(!t.allow_edits?['--disallowed-tools',deny.join(' ')]:[])];

function metadata(s){
  const current=s.settings.model.current;
  const item=s.settings.model.available.find(m=>m.ref.providerId===current.providerId && m.ref.modelId===current.modelId);
  return {provider:current.providerId,model:current.modelId,reasoning_level:s.settings.thoughtLevel?.current??current.options?.reasoningLevel,
    context_window:s.projection.contextWindow,catalog_context:item?.contextWindow,max_output:item?.maxOutputTokens,
    permission_mode:s.settings.mode.current};
}

export function choose(catalog,model,level){
  const ref=catalog.current;
  const matches=catalog.available.filter(({ref:r})=>r.providerId===ref.providerId &&
    r.modelId.toLowerCase()===(model||ref.modelId).toLowerCase());
  if(matches.length!==1) throw Error('当前提供商没有唯一匹配的模型，请用 zcode_status(include_runtime=true) 核对');
  const item=matches[0];
  if(level && !item.reasoning?.levels?.some(l=>l.value===level)) throw Error('此模型不支持所选思考档位');
  return {providerId:ref.providerId,modelId:item.ref.modelId,...(level?{options:{reasoningLevel:level}}:{})};
}

// Private transport per call. Never forward protocol frames, prompts, or reasoning to MCP.
export async function bridge(child,cwd,task,content,update,signal){
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
  const pending=new Map();
  let seq=0,broken,last=Date.now(),sessionId;
  const fail=msg=>{
    broken??=Error(msg);
    for(const p of pending.values()) p.reject(broken);
    pending.clear();
  };
  const send=data=>child.stdin.write(JSON.stringify(data)+'\n');
  const ask=(method,params)=>new Promise((resolve,reject)=>{
    if(broken) return reject(broken);
    if(signal.aborted) return reject(Error("任务已取消"));
    pending.set(++seq,{resolve,reject,method});
    send({id:seq,method,params});
  });
  child.stdin.on('error',()=>fail('ZCode 输入流已关闭'));
  lines.on('close',()=>fail('app-server 提前退出'));
  lines.on('line',line=>{
    if(broken) return;
    let r;
    try{r=JSON.parse(line)}catch{return fail('无法识别 app-server 消息')}
    if(r.method && r.id!=null){
      if(r.method==='session/requestRuntimePreferences') send({id:r.id,result:{nativeSearchEnhancementsEnabled:false}});
      else if(r.method==='session/readReplyLanguage') send({id:r.id,result:{language:null}});
      else if(r.method==='interaction/requestOfficialMcpAuthHeaders') send({id:r.id,result:{ok:false,reason:'official_auth_unavailable'}});
      else {
        send({id:r.id,error:{code:-32601,message:'Unattended operation denied'}});
        fail('运行时请求授权或交互，未自动批准 '+r.method);
      }
      return;
    }
    if(r.method){
      if(sessionId && r.params?.sessionId===sessionId && /operation-event|telemetry\/event|state.updated/.test(r.method)){
        last=Date.now();
        update({phase:'generating',last_activity_at:last});
      }
      return;
    }
    const p=pending.get(r.id);
    if(!p) return;
    pending.delete(r.id);
    if(r.error) p.reject(Error(p.method+' 失败，协议错误 '+Number(r.error.code)));
    else p.resolve(r.result);
  });
  const base={workspace:{workspacePath:cwd,workspaceKey:cwd},titleGenerationEnabled:false,persistence:'deferred',mcpServers:[]};
  const first=await ask('session/create',{...base,mode:'guarded',...readOnly});
  const catalog=first.settings.model;
  if(task.probe) return {response:'runtime',runtime:metadata(first),
    models:catalog.available.filter(m=>m.ref.providerId===catalog.current.providerId).slice(0,25).map(m=>({
      model:m.ref.modelId,levels:m.reasoning?.levels?.map(l=>l.value),catalog_context:m.contextWindow,max_output:m.maxOutputTokens}))};
  const model=choose(catalog,task.model,task.reasoning_level);
  const s=await ask('session/create',{...base,mode:mode(task),...(!task.allow_edits?readOnly:{}),model,thoughtLevel:task.reasoning_level});
  const runtime=metadata(s);
  if(runtime.permission_mode!==mode(task) || runtime.provider!==model.providerId || runtime.model!==model.modelId ||
     (task.reasoning_level && runtime.reasoning_level!==task.reasoning_level)) throw Error('模型、档位或权限与请求不一致，已停止派发');
  sessionId=s.session.sessionId;
  update({runtime,sessionId,phase:'model_request'});
  const toolDenylist=!task.allow_edits?deny:task.profile==='simple_code' && task.edit_mode!=='yolo'?['Bash','Agent']:undefined;
  const sent=await ask('session/send',{sessionId,content,toolDenylist});
  if(!sent.accepted) throw Error('app-server 未接受任务');
  let eventSeq=-1;
  const sentAt=Date.now();
  for(;;){
    await pause(eventSeq<0?900:3000,undefined,{signal});
    const t=await ask('session/read',{sessionId,messageLimit:4});
    if(t.projection.pendingPermissions?.length) throw Error('任务等待授权，未自动批准');
    if(t.runtime.eventSeq!==eventSeq){
      eventSeq=t.runtime.eventSeq;
      last=Date.now();
      update({phase:t.projection.activeToolCalls?.length?'tool':'generating',event_seq:eventSeq,last_activity_at:last});
    }
    if(t.session.status==='idle'){
      const msg=t.messages.at(-1);
      const end=msg?.parts?.findLast(p=>p.type==='step-finish');
      // The first idle snapshot may precede assistant startup. Never resend.
      if((!msg || msg.info?.role==='user') && Date.now()-sentAt<15000) continue;
      if(!msg || msg.info?.role!=='assistant'||msg.info.error||end?.reason!=='stop') throw Error('未取得完整的助手终答');
      const response=msg.parts.filter(p=>p.type==='text'&&!p.synthetic).map(p=>p.text).join('\n');
      if(!response.trim()) throw Error('助手终答为空');
      const u=await ask('session/usage',{sessionId}).catch(()=>null);
      const usage=u?.totalTokens>0?Object.fromEntries(['totalTokens','inputTokens','outputTokens','reasoningTokens','cacheReadTokens','modelRequestCount']
        .filter(k=>Number.isFinite(u[k])).map(k=>[k,u[k]])):undefined;
      return {sessionId,response,runtime:metadata(t),eventCount:eventSeq,usage};
    }
    if(['error','failed','cancelled','stopped'].includes(t.session.status)) throw Error('app-server 任务未正常结束');
  }
}
