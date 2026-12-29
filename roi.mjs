// Offline local ROI & coordination audit for ZCode MCP.
// Never exposed via MCP tools; reads local job files, ZCode CLI SQLite, and Codex rollout logs on demand.
import {existsSync,readdirSync,readFileSync,statSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {dbPath as defaultDbPath,resolveUsage,stepUsage} from './activity.mjs';

const uuidRe=/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/ig;
const cellIdRe=/Script running with cell ID ([^\s\\"']+)/;
const norm=p=>p?path.resolve(p.replace(/^\\\\\?\\/,'')).toLowerCase():'';

function walkJsonl(dir,cutoffMs,out=[]){
  if(!existsSync(dir)) return out;
  for(const entry of readdirSync(dir,{withFileTypes:true})){
    const full=path.join(dir,entry.name);
    if(entry.isDirectory()) walkJsonl(full,cutoffMs,out);
    else if(entry.isFile() && entry.name.endsWith('.jsonl')){
      try{
        if(!cutoffMs || statSync(full).mtimeMs>=cutoffMs) out.push(full);
      }catch{}
    }
  }
  return out;
}

function classifyCall(name,arg,zcodeCells){
  const a=String(arg||'').trim();
  if(name==='wait'){
    try{
      const j=JSON.parse(a);
      if(zcodeCells.has(j?.cell_id)) return {pure:true,kind:'wait'};
    }catch{}
    return {pure:false,kind:''};
  }
  if(name.startsWith('mcp__zcode__') || name.startsWith('zcode_')){
    return {pure:true,kind:name.replace(/^mcp__zcode__/,'')};
  }
  if(name!=='exec') return {pure:false,kind:''};
  const body=a.replace(/\/\/[^\n]*/g,'').trim();
  if(!/mcp__zcode__zcode_|ALL_TOOLS\.filter\([^)]*zcode|handoff\.mjs/.test(body)) return {pure:false,kind:''};
  if(/load\(["'](?:file|edit|deploy)["']\)|docs\/guide\.md|efficiency\.test\.mjs|git diff|native\.test\.mjs/.test(body)) return {pure:false,kind:''};
  if(body.includes('handoff.mjs') && !/Copy-Item|python|Get-Content|pytest|unittest|Set-Location/.test(body)) return {pure:true,kind:'handoff'};
  if(/^text\(ALL_TOOLS\.filter\(.*?zcode.*?\)(?:\.map\(.*?\))?\);?$/s.test(body)) return {pure:true,kind:'discover'};
  const others=body.match(/tools\.(?!mcp__zcode__)[a-zA-Z0-9_]+|eval\(load|image\(|view_image|write_stdin/g)||[];
  if(body.includes('mcp__zcode__zcode_submit')){
    if(!others.length || (others.length===1 && others[0]==='tools.exec_command' && body.includes('New-Item -ItemType Directory'))){
      return {pure:true,kind:'zcode_submit'};
    }
    return {pure:false,kind:'mixed_submit'};
  }
  const m=body.match(/mcp__zcode__zcode_(result|progress|cancel)/);
  if(m) return {pure:!others.length,kind:(others.length?'mixed_':'zcode_')+m[1]};
  return {pure:false,kind:'mixed_other'};
}

async function queryGlmUsage(job,dbFile){
  const res=job.result||{};
  const parsed=res.parsed && typeof res.parsed==='object'?res.parsed:{};
  const recorded=res.usage||parsed.usage||null;
  if(process.env.ZCODE_ACTIVITY==='0' || !existsSync(dbFile)) return resolveUsage(recorded,null);
  const start=job.started_at||job.created_at||0;
  const end=job.finished_at||Date.now();
  const sid=parsed.sessionId;
  if(sid){
    const steps=await stepUsage(sid,job.cwd,start-2000,end+5000,true,dbFile);
    return resolveUsage(recorded,steps);
  }
  let db;
  try{
    const {DatabaseSync}=await import('node:sqlite');
    db=new DatabaseSync(dbFile,{readOnly:true,timeout:200});
    const rows=db.prepare('SELECT id,directory FROM session WHERE time_created BETWEEN ? AND ?').all(start-5000,end+5000)
      .filter(r=>norm(r.directory)===norm(job.cwd));
    let steps;
    for(const r of rows){
      const row=db.prepare(`SELECT count(*) modelRequestCount,
        sum(json_extract(data,'$.tokens.input')) inputTokens,
        sum(json_extract(data,'$.tokens.output')) outputTokens,
        sum(json_extract(data,'$.tokens.total')) totalTokens,
        sum(json_extract(data,'$.tokens.cache.read')) cacheReadTokens,
        sum(json_extract(data,'$.tokens.reasoning')) reasoningTokens
        FROM part WHERE session_id=? AND time_created BETWEEN ? AND ?
          AND json_extract(data,'$.type')='step-finish'
          AND json_extract(data,'$.tokens.total')>0`).get(r.id,start-2000,end+5000);
      if(row?.totalTokens>0){
        if(!steps) steps={modelRequestCount:0,inputTokens:0,outputTokens:0,totalTokens:0,cacheReadTokens:0,reasoningTokens:0};
        for(const k of Object.keys(steps)) steps[k]+=(Number.isFinite(row[k])?row[k]:0);
      }
    }
    return resolveUsage(recorded,steps);
  }catch{return resolveUsage(recorded,null)}
  finally{db?.close()}
}

function scanCodex(codexHome,jobIds,cutoffMs){
  const files=[
    ...walkJsonl(path.join(codexHome,'sessions'),cutoffMs),
    ...walkJsonl(path.join(codexHome,'archived_sessions'),cutoffMs)
  ];
  const pure={steps:0,waits:0,input_tokens:0,cached_input_tokens:0,uncached_input_tokens:0,output_tokens:0,sessions:0};
  const perJob=Object.fromEntries([...jobIds].map(id=>[id,{codex_steps:0,waits:0,input_tokens:0,output_tokens:0}]));
  const quotaByModel=new Map();
  const zcodeModels=new Set();

  for(const file of files){
    const raw=readFileSync(file,'utf8');
    const linked=[...new Set((raw.match(uuidRe)||[]).filter(id=>jobIds.has(id)))];
    const hasZcode=linked.length>0 || raw.includes('mcp__zcode__');
    const lines=raw.split(/\r?\n/).filter(Boolean);
    const objs=[];
    for(const l of lines){try{objs.push(JSON.parse(l))}catch{}}

    let model=null,t0=null,t1=null,rl0=null,rl1=null;
    for(const o of objs){
      const p=o.payload||{};
      if(o.type==='turn_context' && p.model) model=p.model;
      else if(o.type==='event_msg' && p.type==='token_count'){
        const tot=p.info?.total_token_usage, rl=p.rate_limits;
        if(tot && rl?.primary){
          if(!t0){t0=tot;rl0=rl}
          t1=tot;rl1=rl;
        }
      }
    }
    if(model && t0 && t1 && rl0.primary.resets_at===rl1.primary.resets_at){
      const dp=(rl1.primary.used_percent??0)-(rl0.primary.used_percent??0);
      const din=(t1.input_tokens||0)-(t0.input_tokens||0);
      const dca=(t1.cached_input_tokens||0)-(t0.cached_input_tokens||0);
      const dout=(t1.output_tokens||0)-(t0.output_tokens||0);
      if(dp>=3 && din>0){
        const w=((din-dca)+0.1*dca+8*dout)/dp;
        if(!quotaByModel.has(model)) quotaByModel.set(model,[]);
        quotaByModel.get(model).push(w);
      }
    }
    if(!hasZcode) continue;
    if(model) zcodeModels.add(model);

    const outputs=new Map();
    for(const o of objs){
      const p=o.payload||{};
      if(o.type==='response_item' && (p.type==='function_call_output'||p.type==='custom_tool_call_output')){
        outputs.set(p.call_id,typeof p.output==='string'?p.output:JSON.stringify(p.output||''));
      }
    }
    const zcodeCells=new Map(); // cell_id -> job_id|null
    let lastJobId=null;
    let pending=[],prevTot=-1,sessionPure=0;
    for(const o of objs){
      const p=o.payload||{};
      if(o.type==='response_item' && (p.type==='function_call'||p.type==='custom_tool_call')){
        const name=p.name||'';
        const arg=String(p.arguments||p.input||'');
        const out=outputs.get(p.call_id)||'';
        const cls=classifyCall(name,arg,zcodeCells);
        const ids=[...new Set([...(arg.match(uuidRe)||[]),...(out.match(uuidRe)||[])].filter(id=>jobIds.has(id)))];
        let jid=ids.length===1?ids[0]:null;
        if(cls.kind==='zcode_submit' && jid) lastJobId=jid;
        else if(!jid && ['zcode_result','zcode_progress','zcode_cancel','handoff','mixed_result','mixed_progress'].includes(cls.kind)) jid=lastJobId;
        if(name==='wait' && cls.pure){
          try{jid=zcodeCells.get(JSON.parse(arg).cell_id)||lastJobId}catch{}
        }
        if(cls.pure || cls.kind.startsWith('mixed_')){
          const cm=out.match(cellIdRe);
          if(cm) zcodeCells.set(cm[1],jid);
        }
        pending.push({...cls,jid});
      }else if(o.type==='event_msg' && p.type==='token_count'){
        const tot=p.info?.total_token_usage, last=p.info?.last_token_usage;
        if(tot && last && tot.total_tokens!==prevTot){
          prevTot=tot.total_tokens;
          if(pending.length && pending.every(c=>c.pure)){
            const lin=last.input_tokens||0, lca=last.cached_input_tokens||0, lout=last.output_tokens||0;
            const waits=pending.filter(c=>c.kind==='wait').length;
            pure.steps++;
            pure.waits+=waits;
            pure.input_tokens+=lin;
            pure.cached_input_tokens+=lca;
            pure.uncached_input_tokens+=Math.max(0,lin-lca);
            pure.output_tokens+=lout;
            sessionPure++;
            const jids=[...new Set(pending.map(c=>c.jid).filter(Boolean))];
            if(jids.length===1 && perJob[jids[0]]){
              perJob[jids[0]].codex_steps++;
              perJob[jids[0]].waits+=waits;
              perJob[jids[0]].input_tokens+=lin;
              perJob[jids[0]].output_tokens+=lout;
            }
          }
          pending=[];
        }
      }
    }
    if(sessionPure>0) pure.sessions++;
  }
  const quotaSamples=[...zcodeModels].flatMap(m=>quotaByModel.get(m)||[]).filter(w=>w>=15000).sort((a,b)=>a-b);
  const wPerPct=quotaSamples.length?quotaSamples[Math.floor(quotaSamples.length/2)]:null;
  const weighted=pure.uncached_input_tokens+0.1*pure.cached_input_tokens+8*pure.output_tokens;
  return {
    codex_pure:pure,
    est_5h_quota_pct:wPerPct?Number((weighted/wPerPct).toFixed(1)):null,
    perJob
  };
}

export async function analyze({
  days=7,
  jobDir=process.env.ZCODE_JOB_DIR||path.join(homedir(),'.zcode-mcp','jobs'),
  codexHome=process.env.CODEX_HOME||path.join(homedir(),'.codex'),
  dbFile=defaultDbPath
}={}){
  const cutoffMs=days>0?Date.now()-days*86400000:0;
  const jobs=[];
  if(existsSync(jobDir)){
    for(const name of readdirSync(jobDir)){
      if(!/^[a-f0-9-]{36}\.json$/i.test(name)) continue;
      let j;
      try{j=JSON.parse(readFileSync(path.join(jobDir,name),'utf8'))}catch{continue}
      if(!j?.job_id || j.redirect) continue;
      if(cutoffMs && (j.created_at||0)<cutoffMs) continue;
      jobs.push(j);
    }
  }
  jobs.sort((a,b)=>(a.created_at||0)-(b.created_at||0));
  const ids=new Set(jobs.map(j=>j.job_id));
  const minJobMs=jobs.length?Math.min(...jobs.map(j=>j.created_at||Date.now())):0;
  const scanCutoff=cutoffMs?cutoffMs-86400000:(minJobMs?minJobMs-2*86400000:0);
  const codex=scanCodex(codexHome,ids,scanCutoff);

  const byStatus={};
  const handoffCounts={accepted:0,rework:0,takeover:0,unmarked:0};
  const glmTotals={steps:0,totalTokens:0,outputTokens:0,wall_sec:0};
  let editDeliveries=0;
  const rows=[];
  for(const j of jobs){
    const st=j.status||'unknown';
    byStatus[st]=(byStatus[st]||0)+1;
    const hk=j.handoff?.kind;
    if(hk && Object.hasOwn(handoffCounts,hk)) handoffCounts[hk]++;
    else handoffCounts.unmarked++;
    const glm=await queryGlmUsage(j,dbFile);
    const dur=Math.round(((j.finished_at||Date.now())-(j.created_at||Date.now()))/1000);
    const chg=j.result?.changes?.count??null;
    if(st==='completed' && chg>0) editDeliveries++;
    glmTotals.steps+=glm.usage?.modelRequestCount||0;
    glmTotals.totalTokens+=glm.usage?.totalTokens||0;
    glmTotals.outputTokens+=glm.usage?.outputTokens||0;
    glmTotals.wall_sec+=Math.max(0,dur);
    const cx=codex.perJob[j.job_id]||{codex_steps:0,waits:0,input_tokens:0,output_tokens:0};
    rows.push({
      job_id:j.job_id,
      created_at:j.created_at,
      status:st,
      timeout_reason:j.timeout_reason||null,
      mode:j.mode||null,
      profile:j.profile||null,
      duration_sec:dur,
      file_changes:chg,
      handoff:hk||null,
      glm_tokens:glm.usage?.totalTokens||0,
      glm_steps:glm.usage?.modelRequestCount||0,
      usage_source:glm.usage_source,
      codex_steps:cx.codex_steps,
      codex_waits:cx.waits,
      codex_input_tokens:cx.input_tokens
    });
  }
  return {
    days,
    total_jobs:jobs.length,
    by_status:byStatus,
    edit_deliveries:editDeliveries,
    handoff:handoffCounts,
    glm:glmTotals,
    codex_pure:codex.codex_pure,
    est_codex_5h_pct:codex.est_5h_quota_pct,
    jobs:rows
  };
}

function format(r){
  const out=[
    `ZCode MCP 离线 ROI 审计（最近 ${r.days>0?r.days+' 天':'全部'}，共 ${r.total_jobs} 条任务）`,
    `状态分布：${Object.entries(r.by_status).map(([k,v])=>`${k}=${v}`).join('，')||'无'} | 有效代码文件交付：${r.edit_deliveries}`,
    `GLM 实际消耗：${r.glm.steps} 步，${r.glm.totalTokens.toLocaleString()} tokens（输出 ${r.glm.outputTokens.toLocaleString()}），累计 ${(r.glm.wall_sec/60).toFixed(1)} 分钟`,
    `Codex 纯协调开销（${r.codex_pure.sessions} 会话）：${r.codex_pure.steps} 步（含 wait ${r.codex_pure.waits} 次），输入 ${r.codex_pure.input_tokens.toLocaleString()}（非缓存 ${r.codex_pure.uncached_input_tokens.toLocaleString()} / 缓存 ${r.codex_pure.cached_input_tokens.toLocaleString()}），输出 ${r.codex_pure.output_tokens.toLocaleString()}${r.est_codex_5h_pct!=null?`，估测约占 5h 额度 ${r.est_codex_5h_pct}%`:''}`,
    ''
  ];
  for(const j of r.jobs){
    const d=new Date(j.created_at||0);
    const ts=`${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
    const st=j.timeout_reason?`${j.status}(${j.timeout_reason})`:j.status;
    out.push(`${ts} | ${j.job_id.slice(0,8)} | ${st.padEnd(18)} | ${(j.mode||'-').padEnd(7)} | ${(j.profile||'-').padEnd(11)} | ${String(j.duration_sec).padStart(4)}s | chg=${j.file_changes??'-'} | GLM=${String(j.glm_tokens).padStart(9)} | cx=${j.codex_steps}st/${j.codex_waits}w`);
  }
  return out.join('\n');
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const args=process.argv.slice(2);
  const asJson=args.includes('--json');
  const rawDay=args.find(a=>!a.startsWith('-'));
  const days=rawDay==='all'||rawDay==='0'?0:(parseInt(rawDay,10)||7);
  const report=await analyze({days});
  console.log(asJson?JSON.stringify(report,null,2):format(report));
}
