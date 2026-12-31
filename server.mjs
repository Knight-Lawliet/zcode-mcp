import {quota} from './quota.mjs';
import {useRuntime} from './runtime.mjs';
import {project,applyPolicy,readonlyDefaultLevel,readonlyShellWarning} from './report.mjs';
import {page} from './output.mjs';
import {capacity} from './scheduler.mjs';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {stat,realpath} from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';
import {checkRepo,verifier} from './audit.mjs';
import {inspect,list,submit} from './jobs.mjs';
import {paths,run,execute} from './runner.mjs';

// Keep the optional credential out of worker and CLI environments.
const quotaKey=process.env.ZCODE_BIGMODEL_QUOTA_KEY;
delete process.env.ZCODE_BIGMODEL_QUOTA_KEY;
const server=new McpServer({name:'zcode',version:'1.9.1'});
function reply(data) {
  // Keep old structured fields. Avoid repeating raw streams in the text fallback.
  const view={...data};
  const field=data.result?'result':data.doctor?'doctor':null;
  const body=field?(view[field]={...data[field]}):view;
  if(body.parsed && body.ok) delete body.stdout;
  const text=JSON.stringify(view);
  return {isError:!data.ok,structuredContent:data,content:[{type:'text',text}]};
}
server.registerTool('zcode_status',{
  description:'检查 CLI 环境，不调用模型。',
  inputSchema:{include_runtime:z.boolean().optional().describe('探测当前模型、档位及上下文，不发提示词'),include_quota:z.boolean().optional().describe('查询独立配置的智谱套餐额度')},annotations:{readOnlyHint:true}
},async (opts,ctx)=>{
  const p=paths();
  if(!p.node_exists || !p.entry_exists) return reply({...p,ok:false,error:'Check NODE_BIN and ZCODE_ENTRY'});
  const check=await run(['doctor','--json'],path.dirname(p.entry),20,ctx.signal);
  const extra={};
  if(opts.include_runtime){
    const probe=await run([],path.dirname(p.entry),25,ctx.signal,{task:{probe:true,native_progress:true},onChange:()=>{},release:{setChildPid(){}}});
    if(probe.ok) Object.assign(extra,{runtime:probe.parsed.runtime,models:probe.parsed.models});
    else extra.runtime_error=probe.error||'探测超时';
  }
  if(opts.include_quota) extra.quota=await quota(ctx.signal,fetch,quotaKey);
  return reply({...p,...extra,ok:check.ok && !!check.parsed?.cli?.version,
    server_version:"1.9.1",default_edit_mode:process.env.ZCODE_EDIT_MODE==='yolo'?'yolo':'edit',default_readonly_level:readonlyDefaultLevel()||'cli',max_concurrency:capacity,node_version:check.parsed?.runtime?.node,cli_version:check.parsed?.cli?.version,doctor:check});
});

const wait=z.number().int().min(0).max(240).optional();
const common={
  wait_sec:wait,force:z.boolean().default(false).describe('相同后台任务仍新建'),
  profile:z.enum(['simple_code','general','data_cleaning','regression','code_module','paper_audit','backtest']).default('general').describe('简单独立编辑用 simple_code，默认 low。复杂编程用 code_module。'),
  verify_cmd:z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/).optional().describe('已登记的验收器名称'),
  quality:z.object({files:z.array(z.string().min(1)).min(1).max(8),keys:z.array(z.string()).min(1).max(8),columns:z.array(z.string()).min(1).max(12),time:z.string().optional()}).optional().describe('按步骤排列的相对 CSV 路径和质检字段')
};
const backgroundOptions={
  ...common,isolate_worktree:z.boolean().default(false).describe('从 Git 根目录 HEAD 建独立工作树'),
  report:z.boolean().default(true).describe('后台自检摘要。严格格式可关闭。'),
  idle_timeout_sec:z.number().int().min(0).max(86400).optional().describe('编辑型 code_module/backtest 默认空闲 600 秒，其余 240 秒。0 关闭。'),
  retry_once:z.boolean().default(false).describe('临时网络错误重试一次。')
};
const taskSchema={
    prompt:z.string().trim().min(1).max(28000).describe('必填，任务和验收标准。'),
    cwd:z.string().min(1).describe('必填，现有目录绝对路径。'),
    timeout_sec:z.number().int().min(1).max(86400).default(300).describe('执行秒数上限。'),
    model:z.string().trim().min(1).max(100).nullish().describe('新任务可指定当前提供商的模型 ID'),
    reasoning_level:z.enum(['low','high','max']).optional().describe('仅本次新任务生效，覆盖场景默认值'),
    native_progress:z.boolean().optional().describe('新任务使用原生进度，默认走 CLI'),
    edit_mode:z.enum(['edit','yolo']).optional().describe('仅已授权编辑可用，省略沿用本机设置。yolo 可直接执行命令。'),
    allow_edits:z.boolean().default(false).describe('编辑或受限 plan 模式。')
};

async function directory(cwd){
  if(!path.isAbsolute(cwd) || !(await stat(cwd).catch(()=>null))?.isDirectory())
    throw Error('cwd 必须是已存在的绝对目录路径');
  return realpath(cwd);
}

function tool(name,description,inputSchema,handler){
  server.registerTool(name,{description,inputSchema},async (args,ctx)=>{
    try {return reply(await handler(args,ctx.signal))}
    catch(e){return reply({ok:false,error:e.message})}
  });
}

async function dispatch(task,signal,background=false){
  task.cwd=await directory(task.cwd);
  if(task.isolate_worktree && (!task.allow_edits||task.session_id)) throw Error('仅新建编辑任务支持隔离');
  if(task.verify_cmd && !task.allow_edits) throw Error('独立验收脚本需编辑授权');
  if(task.profile==='paper_audit' && task.allow_edits) throw Error('论文复核仅支持只读');
  const warnings=[];
  if(task.session_id && useRuntime(task)) throw Error('续问沿用原会话，请省略 model、reasoning_level 和 native_progress');
  if(!background && (task.wait_sec || task.force || task.verify_cmd || task.quality || (task.profile && task.profile!=='general')))
    throw Error('续问使用验收或场景参数时请传 background=true');
  if(task.profile && task.profile!=='general' && !task.report) throw Error('场景模式需要 report=true');
  task.background=background;
  applyPolicy(task);
  const roWarn=readonlyShellWarning(task);
  if(roWarn) warnings.push(roWarn);
  task.timeout_sec ??= background?(task.allow_edits?3600:600):300;
  if(background){
    task.idle_timeout_sec ??= task.allow_edits && ['code_module','backtest'].includes(task.profile)?600:240;
    if(task.retry_once && (task.allow_edits || task.session_id)) throw Error('只支持新建只读任务重试');
    if(task.verify_cmd) verifier(task);
    if(task.isolate_worktree) await checkRepo(task.cwd);
    const job=await submit(task,warnings);
    if(!job.ok || !task.wait_sec) return job;
    const result=project(await inspect(job.job_id,'result',task.wait_sec,signal),'digest');
    return {...result,reused:job.reused};
  }
  return {...await execute(task,signal),mode:task.allow_edits?task.edit_mode:useRuntime(task)?'guarded':'plan',warnings};
}

tool('zcode_execute','独立短任务，默认只读。',taskSchema,dispatch);
tool('zcode_submit','后台只读，编辑需授权。提交后先做其他工作，再批量长等 zcode_result，不轮询。',{
  ...taskSchema,...backgroundOptions,
  timeout_sec:z.number().int().min(1).max(86400).optional().describe('运行秒数，默认只读 600、编辑 3600。'),
  allow_edits:z.boolean().default(false).describe('允许编辑时传 true。')
},(task,signal)=>dispatch(task,signal,true));
tool('zcode_continue','用原 cwd 和 parsed.sessionId 续问已结束会话。',{
  ...taskSchema,wait_sec:wait,force:common.force,report:backgroundOptions.report,idle_timeout_sec:backgroundOptions.idle_timeout_sec,
  timeout_sec:z.number().int().min(1).max(86400).optional(),
  prompt:z.string().trim().min(1).max(28000).describe('本轮追问或补充指令。'),
  session_id:z.string().regex(/^sess_[a-zA-Z0-9_-]{1,128}$/).describe('sess_ 会话编号。'),
  allow_edits:z.boolean().default(false).describe('默认使用 plan。'),
  background:z.boolean().default(false).describe('长任务传 true，返回新的 job_id。')
},(task,signal)=>dispatch(task,signal,task.background));

const id={job_id:z.string().uuid()};
const watch={...id,wait_sec:z.number().int().min(0).max(60).default(0).describe('最多等待秒数。')};
tool('zcode_progress','仅异常诊断用。正常等待用 zcode_result。',watch,
  (a,signal)=>inspect(a.job_id,'progress',a.wait_sec,signal));
tool('zcode_result','优先 job_ids 批量长等，省略 wait_sec 按配置等待，完成即返回。健康任务可自动续等。仍在运行时继续等待，勿因未生成文件取消。',{
  job_id:id.job_id.optional(),job_ids:z.array(z.string().uuid()).min(1).max(8).optional(),
  wait_mode:z.enum(['any','all']).default('all'),wait_sec:wait,
  view:z.enum(['digest','summary','checks','evidence','raw']).default('digest')
},async (a,signal)=>{
  if(!!a.job_id===!!a.job_ids) throw Error('请提供 job_id 或 job_ids 其中一个');
  if(a.job_id) return project(await inspect(a.job_id,'result',a.wait_sec,signal),a.view);
  const ids=[...new Set(a.job_ids)];
  if(ids.length>1 && a.view==='raw') throw Error('原始记录请逐项读取');
  const stop=new AbortController();
  const waitSignal=AbortSignal.any([signal,stop.signal]);
  const pending=ids.map(id=>inspect(id,'result',a.wait_sec,waitSignal));
  try {
    if(a.wait_mode==='any'){
      await Promise.race(pending);
      stop.abort();
      const states=await Promise.all(ids.map(id=>inspect(id,'result',0,signal)));
      return {ok:true,jobs:states.map(r=>project(r,a.view))};
    }
    return {ok:true,jobs:(await Promise.all(pending)).map(r=>project(r,a.view))};
  }finally{stop.abort()}
});
tool('zcode_cancel','仅用户要求、需求变化、明确阻塞或已核实停滞时取消。必须给出具体依据，等待结束或未生成文件不足以取消。不回滚文件。',{
  ...id,category:z.enum(['user_request','scope_changed','blocked','stalled']).optional(),
  reason:z.string().trim().max(400).optional().describe('活动任务必填，记录具体事实，勿含敏感内容。')
},(a,signal)=>inspect(a.job_id,'cancel',0,signal,a));
tool('zcode_jobs','找回 cwd 最近 30 个后台任务。',{cwd:taskSchema.cwd},
  async a=>list(await directory(a.cwd)));

tool('zcode_read_output','按 next_offset 翻页或检索。',{
  output_id:z.string().uuid(),stream:z.enum(['response','stdout','stderr']).default('response'),
  query:z.string().min(1).max(120).optional().describe('定位关键词，按 next_offset 继续'),offset:z.number().int().nonnegative().default(0),limit:z.number().int().min(1).max(8000).default(3000)
},page);

await server.connect(new StdioServerTransport());
