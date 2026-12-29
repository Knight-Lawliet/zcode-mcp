// Local Codex helper. No MCP endpoint exposes session logs.
import {readFileSync,writeFileSync,renameSync,readdirSync,createReadStream} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const keys=['input_tokens','cached_input_tokens','output_tokens'];

async function counters(thread,root){
  if(!uuid.test(thread)) throw Error('缺少 Codex 线程编号');
  const files=[];
  for(const year of readdirSync(root).filter(v=>/^\d{4}$/.test(v))){
    for(const f of readdirSync(path.join(root,year),{recursive:true})){
      if(f.endsWith('-'+thread+'.jsonl')) files.push(path.join(root,year,f));
    }
  }
  if(files.length!==1) throw Error('无法唯一定位当前线程');
  let last;
  for await(const line of createInterface({input:createReadStream(files[0]),crlfDelay:Infinity})){
    if(!line.includes('"token_count"')) continue;
    let p;
    try{p=JSON.parse(line).payload}catch{continue}
    if(p?.type==='token_count' && p.info?.total_token_usage) last=p.info.total_token_usage;
  }
  if(!keys.every(k=>Number.isSafeInteger(last?.[k]))) throw Error('没有可用用量');
  return Object.fromEntries(keys.map(k=>[k,last[k]]));
}

export async function record(id,action,{
  root=process.env.ZCODE_JOB_DIR||path.join(homedir(),'.zcode-mcp','jobs'),
  sessions=path.join(process.env.CODEX_HOME||path.join(homedir(),'.codex'),'sessions'),
  thread=process.env.CODEX_THREAD_ID
}={}){
  if(!uuid.test(id)||!['accepted','takeover','rework','done'].includes(action)) throw Error('参数应为 job_id 和 accepted/rework/takeover/done');
  const file=path.join(root,id+'.json');
  const job=JSON.parse(readFileSync(file,'utf8'));
  if(job.job_id!==id||!job.finished_at||job.redirect) throw Error('请先确认任务已结束并使用原任务编号');
  const prev=job.handoff;
  if(action==='done'){
    if(!prev?.baseline||prev.thread!==thread) throw Error('缺少同线程起点');
    const end=await counters(thread,sessions);
    const delta=Object.fromEntries(keys.map(k=>[k,end[k]-prev.baseline[k]]));
    if(Object.values(delta).some(v=>v<0)||delta.cached_input_tokens>delta.input_tokens) throw Error('用量计数器发生重置');
    job.handoff={kind:prev.kind,started_at:prev.started_at,finished_at:Date.now(),codex_window:delta};
  }else{
    if(prev) throw Error('该任务已登记');
    job.handoff=action==='accepted'?{kind:action,finished_at:Date.now()}:
      {kind:action,started_at:Date.now(),thread,baseline:await counters(thread,sessions)};
  }
  const tmp=file+'.handoff-'+process.pid;
  writeFileSync(tmp,JSON.stringify(job),{flag:'wx',mode:0o600});
  renameSync(tmp,file);
  return {kind:job.handoff.kind,finished:!!job.handoff.finished_at,codex_window:job.handoff.codex_window};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{console.log(await record(process.argv[2],process.argv[3]))}
  catch(e){console.error(e.message);process.exitCode=1}
}
