const profiles={
  data_cleaning:'报告样本逐步流转与匹配率、主键重复、缺失、异常分位数、单位及时间范围。区分原始和调整值。',
  regression:'报告模型口径、样本筛选、固定效应、聚类层级、样本量与拟合优度。列出回归日志、制表脚本和结果的定位依据。',
  code_module:'核对接口、边界和回归测试，列明变更与未覆盖范围。',
  paper_audit:'独立核查。每条意见须有原始证据、页码或表号、代码行或数值、影响与复核方法。未经验证的标明假设。',
  backtest:'核对信号可用时间和成交日、换月、成本、保证金、现金与净值勾稽及极端交易日，列明发现定位。'
};
const instruction = [
  '【交付约定】仅在原任务授权内独立完成并自检。允许编辑时修正本次改动的问题并复验。不得扩大范围。',
  '原有格式、语言和只回复指定内容的要求优先。否则开头按以下标签分别写一行，随后按需附证据。',
  '【摘要】结论与完成程度，最多300字',
  '【发现】关键事实与定位',
  '【文件】改动文件，未改写无',
  '【验证】实际测试及结果，没做写未执行',
  '【遗留】失败、风险和待确认事项，没有写无',
  '【证据】仅附必要细节，不重复粘贴整份日志'
].join('\n');

const levels=new Set(['low','high','max']);
export function readonlyDefaultLevel(){
  const raw=process.env.ZCODE_READONLY_LEVEL?.trim().toLowerCase();
  return levels.has(raw)?raw:null;
}

export function readonlyShellWarning(task){
  if(task.allow_edits || !task.prompt) return null;
  const cleaned=task.prompt.replace(/(?:不要|勿|禁止|不得|不能|无需|不必|不)\s*(?:尝试)?(?:运行|执行|调用|跑|使用)[^\n，。；,.;]{0,16}/g,'');
  if(/(?:用命令|内存试算|跑一下|实跑|实测运行|运行\s*(?:python|node|脚本|命令|测试|回测|pytest|unittest)|执行\s*(?:python|node|脚本|命令|测试|回测|bash|shell)|调用\s*(?:bash|shell|终端))/i.test(cleaned)){
    return '当前为只读模式（禁用 Bash/终端），提示词疑似要求运行命令或试算；GLM 仅能静态读文件，如需执行计算请改用隔离目录并传 allow_edits=true。';
  }
  return null;
}

export function applyPolicy(task){
  if(!task.allow_edits && task.edit_mode) throw Error('edit_mode 需 allow_edits=true');
  if(task.allow_edits) task.edit_mode??=process.env.ZCODE_EDIT_MODE==='yolo'?'yolo':'edit';
  if(task.profile==='simple_code'){
    if(!task.background || !task.allow_edits || task.session_id) throw Error('simple_code 仅支持新建后台编辑任务');
    task.reasoning_level??='low';
    return;
  }
  if(!task.allow_edits && task.background && !task.session_id && !task.reasoning_level && task.profile!=='paper_audit'){
    const level=readonlyDefaultLevel();
    if(level) task.reasoning_level=level;
  }
}

export function preparePrompt(task){
  if(!task.background || task.report===false) return task.prompt;
  const profile=task.profile==='simple_code'?'code_module':task.profile;
  const stage=task.allow_edits && profile==='code_module'
    ?'先核对必要接口，尽早写出最小可运行实现并核对一个样例，再补边界和回归。仅在有差异时追查依赖实现。遇阻报告具体缺口，不写占位文件。':'';
  const limits=task.profile==='simple_code' && task.edit_mode!=='yolo'
    ?'此档只用文件工具。不要调用 Bash、终端或子代理。用样例手工推演并标明未运行，实际执行测试由主模型或已登记验收器负责。':'';
  const ro=!task.allow_edits
    ?'只读模式无 Bash/终端权限。禁止尝试运行命令、写文件或请求切换权限；直接基于现有文件完成静态核查，若某项必须运行代码才可得结论，直接标明未执行原因。':'';
  const prompt=[task.prompt+'\n',instruction,stage,limits,ro,profiles[profile]].filter(Boolean).join('\n');
  if(prompt.length>28000 && profiles[profile]) throw Error('请为场景说明预留至少 500 字符');
  return prompt.length<=28000?prompt:task.prompt;
}

const clip=(s,n)=>s.length<=n?s:s.slice(0,n).replace(/[\uD800-\uDBFF]$/,'')+'…';
export const interval=(age=0)=>Math.min(240,Math.max(1,parseInt(process.env.ZCODE_WAIT_SEC,10)||(age<45?45:age<135?90:180)));

function reportedRisk(tests){
  const remaining=tests.replace(/\b0\s+(?:failed|failures?|errors?)\b|无(?:错误|失败)|未发现错误|已修复[^\n，。]{0,60}并通过/gi,'');
  return /失败|未通过|未执行|错误|fail|error/i.test(remaining);
}

// Only round the display copy. checks retains the original numbers.
function compactQuality({flags=[],stages=[],stats={}}){
  const display={flags,stages,stats:Object.create(null)};
  const entries=Object.entries(stats).sort(([a],[b])=>Number(flags.includes(b))-Number(flags.includes(a)));
  let included=0;
  for(const [name,values] of entries){
    display.stats[name]=Object.fromEntries(Object.entries(values).map(([k,v])=>
      [k,typeof v==='number'&&!Number.isInteger(v)?Number(v.toPrecision(7)):v]));
    if(JSON.stringify(display).length>1800){delete display.stats[name];break}
    included++;
  }
  if(included<entries.length) display.omitted_columns=entries.length-included;
  const text=JSON.stringify(display);
  if(text.length<=1900) return text;
  return JSON.stringify({flag_count:flags.length,omitted_columns:entries.length,
    stages:stages.map(({step,rows,duplicates,null_keys})=>({step,rows,duplicates,null_keys}))});
}

// Project only at read time. The saved job and legacy raw view remain intact.
export function project(job,view='digest'){
  if(!job.ok) return job;
  if(view==='raw'){
    if(!job.result || !job.validation_failed) return job;
    return {...job,result:{...job.result,execution_ok:job.result.ok,ok:false}};
  }
  const {job_id,status,elapsed_sec,warnings,queue,phase,result:r}=job;
  const base={ok:true,checkpoint:job.checkpoint,handoff:job.handoff,usage_source:job.usage_source,runtime:job.runtime,event_seq:job.event_seq,job_id,status,elapsed_sec,profile:job.profile,locked_write_root:job.locked_write_root,worktree:job.worktree,...(job.timeout_reason?{timeout_reason:job.timeout_reason}:{}),...(warnings?.length?{warnings}:{})};
  if(!r) return {...base,next_action:job.next_action,last_activity_at:job.last_activity_at,inactive_sec:job.inactive_sec,
    completed_requests:job.completed_requests,output_tokens:job.output_tokens,output_bytes:job.output_bytes,
    idle_timeout_sec:job.idle_timeout_sec,cancellation:job.cancellation,monitor_degraded:job.monitor_degraded,orphan_pid:job.orphan_pid,phase,queue:queue||undefined,next_wait_sec:interval(elapsed_sec),warning:job.warning};
  if(!r.ok || !r.parsed?.response) return job;
  const body=r.parsed.response;
  const matches=[...body.matchAll(/^[ \t]*(?:#{1,4} |[*]{2})?(?:【)?(摘要|发现|文件|验证|遗留|证据)(?:】|(?=[:：\r\n*]))(?:[*]{2})?[：: ]*/gm)];
  const fields={};
  for(const [i,m] of matches.entries()){
    fields[m[1]]??=body.slice(m.index+m[0].length,matches[i+1]?.index).trim();
  }
  const summary=fields['摘要']||body;
  const result={ok:true,duration_sec:r.duration_sec,parsed:{sessionId:r.parsed.sessionId,response:clip(summary,600)},
    kind:fields['摘要']?'reported_summary':(body.length>600||r.response_truncated?'excerpt':'answer'),
    output_id:r.output_id,output_streams:r.output_streams};
  if(fields['遗留']) result.open_items=clip(fields['遗留'],220);
  const verificationFailed=!!((r.verification && r.verification.status!=='passed') ||
    (r.quality && r.quality.status!=='computed'));
  if(verificationFailed) result.ok=false;
  if(view==='digest'){
    const v=r.verification;
    result.exit_code=r.exit_code;
    result.usage=job.usage;
    result.verification=v?{status:v.status,exit_code:v.exit_code,
      note:(v.error||v.stderr||v.stdout||'').slice(-200)}:{status:'not_run'};
    result.reported={findings:clip(fields['发现']||'',240),files:clip(fields['文件']||'',140),tests:clip(fields['验证']||'未提供',200)};
    if(r.changes) result.changes={...r.changes,paths:r.changes.paths.slice(0,5).map(([k,f])=>[k,clip(f,96)])};
    if(r.quality) result.quality={status:r.quality.status,error:r.quality.error,summary:compactQuality(r.quality.manifest||{})};
    result.needs_review= v?.status!=='passed'|| !!(r.quality && r.quality.status!=='computed') ||
      reportedRisk(fields["验证"]||"")||!!r.changes?.partial||(['simple_code','code_module'].includes(job.profile)&&r.changes?.count===0);
    if(r.quality?.manifest?.flags?.length) result.needs_review=true;
  }
  if(view==='checks'){
    result.verification=r.verification;
    result.changes=r.changes;
    result.quality=r.quality;
    result.findings=clip(fields['发现']||'未分列',400);
    result.files=clip(fields['文件']||'未分列',400);
    result.tests=clip(fields['验证']||'未分列',400);
    result.usage=job.usage;
  }
  if(view==='evidence'){
    result.parsed.response=body;
    result.kind=r.response_truncated?'excerpt':'answer';
    result.response_truncated=!!r.response_truncated;
  }
  result.more=result.parsed.response!==body || !!r.response_truncated;
  return {...base,result};
}
