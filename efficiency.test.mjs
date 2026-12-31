import {applyPolicy,preparePrompt,project,readonlyDefaultLevel,readonlyShellWarning} from './report.mjs';
import {stepUsage,resolveUsage} from './activity.mjs';
import {record} from './handoff.mjs';
import {analyze} from './roi.mjs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
process.env.ZCODE_EDIT_MODE='yolo';
const edit={allow_edits:true};
applyPolicy(edit);
assert.equal(edit.edit_mode,'yolo');
const limited={allow_edits:true,edit_mode:'edit'};
applyPolicy(limited);
assert.equal(limited.edit_mode,'edit');
assert.throws(()=>applyPolicy({allow_edits:false,edit_mode:'yolo'}));
const simple={background:true,allow_edits:true,profile:'simple_code',prompt:'demo'};
applyPolicy(simple);
assert.equal(simple.reasoning_level,'low');
const high={...simple,reasoning_level:'high'};
applyPolicy(high);
assert.equal(high.reasoning_level,'high');
assert.throws(()=>applyPolicy({...simple,allow_edits:false}));
assert.match(preparePrompt(simple),/最小可运行/);
assert.doesNotMatch(preparePrompt({...simple,profile:'code_module',allow_edits:false}),/最小可运行/);
assert.match(preparePrompt({...simple,profile:'general',allow_edits:false}),/只读模式无 Bash/);
assert.ok(readonlyShellWarning({allow_edits:false,prompt:'请运行 python 并在内存试算结果'}));
assert.equal(readonlyShellWarning({allow_edits:false,prompt:'仅静态核查源码，不运行服务，不要执行命令'}),null);
assert.equal(readonlyShellWarning({allow_edits:true,prompt:'运行 python 试算'}),null);
process.env.ZCODE_READONLY_LEVEL='high';
assert.equal(readonlyDefaultLevel(),'high');
const roGeneral={background:true,allow_edits:false,profile:'general',prompt:'check'};
applyPolicy(roGeneral);
assert.equal(roGeneral.reasoning_level,'high');
const roExplicit={background:true,allow_edits:false,profile:'general',reasoning_level:'max',prompt:'check'};
applyPolicy(roExplicit);
assert.equal(roExplicit.reasoning_level,'max');
const roPaper={background:true,allow_edits:false,profile:'paper_audit',prompt:'audit'};
applyPolicy(roPaper);
assert.equal(roPaper.reasoning_level,undefined);
const roResume={background:true,allow_edits:false,profile:'general',session_id:'sess_1',prompt:'next'};
applyPolicy(roResume);
assert.equal(roResume.reasoning_level,undefined);
process.env.ZCODE_READONLY_LEVEL='cli';
assert.equal(readonlyDefaultLevel(),null);
const roCli={background:true,allow_edits:false,profile:'backtest',prompt:'check'};
applyPolicy(roCli);
assert.equal(roCli.reasoning_level,undefined);
delete process.env.ZCODE_READONLY_LEVEL;
assert.deepEqual(resolveUsage({totalTokens:49590,cacheReadTokens:0},{totalTokens:307109,cacheReadTokens:231104}),{usage:{totalTokens:307109,cacheReadTokens:231104},usage_source:'completed_steps'});
assert.deepEqual(resolveUsage({totalTokens:113325,cacheReadTokens:58944},undefined),{usage:{totalTokens:113325,cacheReadTokens:58944},usage_source:'session'});
assert.deepEqual(resolveUsage(null,null),{usage:undefined,usage_source:'unavailable'});
assert(project({ok:true,profile:'simple_code',result:{ok:true,changes:{count:0,paths:[]},verification:{status:'passed'},parsed:{response:'ok'}}}).result.needs_review);
assert.equal(project({ok:true,status:'timed_out',timeout_reason:'startup'}).timeout_reason,'startup');
const pending=project({ok:true,status:'running',elapsed_sec:300,last_activity_at:42,inactive_sec:10,completed_requests:5,output_tokens:13744,next_action:'wait'});
assert.deepEqual([pending.completed_requests,pending.output_tokens,pending.last_activity_at,pending.inactive_sec,pending.next_action],[5,13744,42,10,'wait']);
const root=mkdtempSync(path.join(tmpdir(),'efficiency-'));
process.env.ZCODE_JOB_DIR=root;
delete process.env.ZCODE_ACTIVITY;
try{
 const file=path.join(root,'fixture.db');
 const db=new DatabaseSync(file);
 db.exec('CREATE TABLE session(id,directory,time_created);CREATE TABLE part(session_id,time_created,data)');
 db.prepare('INSERT INTO session VALUES(?,?,?)').run('sess_test',root,100);
 for(const time of [101,1100,1200,1400]){
   db.prepare('INSERT INTO part VALUES(?,?,?)').run('sess_test',time,JSON.stringify({type:'step-finish',tokens:{input:9,output:3,total:12,cache:{read:2}}}));
 }
 db.close();
 assert.equal((await stepUsage('sess_test',root,1000,1300,true,file)).totalTokens,24);
 assert.equal(await stepUsage('sess_test',root,1000,1300,false,file),undefined);
 assert.equal(await stepUsage('sess_test',root+'x',1000,1300,true,file),undefined);
 const id=randomUUID(),thread=randomUUID(),opts={root,thread,sessions:root};
 mkdirSync(path.join(root,'2026'));
 const sample=n=>writeFileSync(path.join(root,'2026','test-'+thread+'.jsonl'),JSON.stringify({payload:{type:'token_count',info:{total_token_usage:{input_tokens:5*n,cached_input_tokens:n,output_tokens:2*n}}}}));
 const job=path.join(root,id+'.json');
 writeFileSync(job,JSON.stringify({job_id:id,created_at:Date.now(),finished_at:Date.now(),cwd:root,status:'cancelled',result:{usage_source:'completed_steps',usage:{totalTokens:24}}}));
 sample(1);
 await record(id,'takeover',opts);
 const {list}=await import('./jobs.mjs');
 assert(!JSON.stringify(list(root)).includes(thread));
 await assert.rejects(record(id,'done',{...opts,thread:randomUUID()}));
 sample(4);
 assert.equal((await record(id,'done',opts)).codex_window.output_tokens,6);
 assert.equal(list(root).totals.takeover,1);
 assert.equal(list(root).totals.totalTokens,24);
 await assert.rejects(record(id,'accepted',opts));
 // Offline ROI audit fixture
 const cxRoot=path.join(root,'codex');
 mkdirSync(path.join(cxRoot,'sessions','2026'),{recursive:true});
 const cxLog=[
   JSON.stringify({type:'turn_context',payload:{model:'gpt-6.3-astra'}}),
   JSON.stringify({type:'response_item',payload:{type:'custom_tool_call',name:'exec',call_id:'c1',input:`tools.mcp__zcode__zcode_submit({cwd:"${root.replace(/\\/g,'\\\\')}",prompt:"x"})`}}),
   JSON.stringify({type:'response_item',payload:{type:'custom_tool_call_output',call_id:'c1',output:`{"job_id":"${id}"}`}}),
   JSON.stringify({type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:10000,cached_input_tokens:8000,output_tokens:100,total_tokens:10100},last_token_usage:{input_tokens:10000,cached_input_tokens:8000,output_tokens:100}},rate_limits:{primary:{used_percent:10,resets_at:999}}}}),
   JSON.stringify({type:'response_item',payload:{type:'custom_tool_call',name:'exec',call_id:'c2',input:`tools.mcp__zcode__zcode_result({job_ids:["${id}"]})`}}),
   JSON.stringify({type:'response_item',payload:{type:'custom_tool_call_output',call_id:'c2',output:'Script running with cell ID cell_1 Wall time 31.0 seconds'}}),
   JSON.stringify({type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:20500,cached_input_tokens:18000,output_tokens:150,total_tokens:20650},last_token_usage:{input_tokens:10500,cached_input_tokens:10000,output_tokens:50}},rate_limits:{primary:{used_percent:11,resets_at:999}}}}),
   JSON.stringify({type:'response_item',payload:{type:'function_call',name:'wait',call_id:'c3',arguments:'{"cell_id":"cell_1","yield_time_ms":60000}'}}),
   JSON.stringify({type:'response_item',payload:{type:'function_call_output',call_id:'c3',output:'done'}}),
   JSON.stringify({type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:31000,cached_input_tokens:28400,output_tokens:175,total_tokens:31175},last_token_usage:{input_tokens:10500,cached_input_tokens:10400,output_tokens:25}},rate_limits:{primary:{used_percent:14,resets_at:999}}}})
 ].join('\n');
 writeFileSync(path.join(cxRoot,'sessions','2026','rollout-test.jsonl'),cxLog);
 const roi=await analyze({days:7,jobDir:root,codexHome:cxRoot,dbFile:file});
 assert.equal(roi.total_jobs,1);
 assert.equal(roi.codex_pure.steps,3);
 assert.equal(roi.codex_pure.waits,1);
 assert.equal(roi.jobs[0].codex_steps,3);
 assert.equal(roi.jobs[0].codex_waits,1);
 // Silent 0-step CLI startup timeout & read-only shell warning test
 const silentCli=path.join(root,'silent.cjs');
 writeFileSync(silentCli,"if(process.argv[2]==='doctor') console.log(JSON.stringify({cli:{version:'mock'},runtime:{node:process.version}})); else setInterval(()=>{},1000);");
 const mc=new Client({name:'eff',version:'1'});
 try{
   await mc.connect(new StdioClientTransport({command:process.execPath,args:[path.join(import.meta.dirname,'server.mjs')],
     env:{...process.env,ZCODE_ENTRY:silentCli,ZCODE_JOB_DIR:path.join(root,'st-jobs'),ZCODE_ACTIVITY:'0',ZCODE_READONLY_LEVEL:'cli',ZCODE_STARTUP_TIMEOUT_SEC:'1'}}));
   const st=(await mc.callTool({name:'zcode_status',arguments:{}})).structuredContent;
   assert.equal(st.server_version,'1.9.1');
   assert.equal(st.default_readonly_level,'cli');
   const sub=(await mc.callTool({name:'zcode_submit',arguments:{cwd:root,allow_edits:false,idle_timeout_sec:15,timeout_sec:30,prompt:'用命令内存试算 python 脚本'}})).structuredContent;
   assert(sub.warnings?.some(w=>w.includes('禁用 Bash')));
   const done=(await mc.callTool({name:'zcode_result',arguments:{job_id:sub.job_id,wait_sec:8}})).structuredContent;
   assert.equal(done.status,'timed_out');
   assert.equal(done.timeout_reason,'startup');
 }finally{await mc.close()}
 console.log('PASS: profiles, step usage, handoff, roi, startup timeout');
 if(process.argv.includes('--live')){
   const c=new Client({name:'test',version:'1'});
   const cwd=path.join(root,'work');
   mkdirSync(cwd);
   try{
     await c.connect(new StdioClientTransport({command:process.execPath,args:[path.join(import.meta.dirname,'server.mjs')],env:{...process.env,ZCODE_EDIT_MODE:'yolo',ZCODE_READONLY_LEVEL:'high'}}));
     const result=(await c.callTool({name:'zcode_submit',arguments:{cwd,profile:'simple_code',allow_edits:true,timeout_sec:140,wait_sec:160,prompt:'Only create add.mjs with export function add(a,b) returning the sum. Run node to import add.mjs and verify add(2,3) equals 5. Report its actual output. No dependencies. No other file writes.'}},undefined,{timeout:180000})).structuredContent;
     console.log(result.job_id,result.status,result.runtime,result.result?.usage,result.result?.changes,result.error);
     assert.equal(result.status,'completed');
     assert.equal(result.runtime.reasoning_level,'low');
     assert.equal(result.runtime.permission_mode,'yolo');
     console.log(result.result.reported.tests);
     assert.equal(result.result.changes.count,1);
     assert(result.result.usage.totalTokens>0);
     assert.match(readFileSync(path.join(cwd,'add.mjs'),'utf8'),/export\s+function\s+add/);
   }finally{await c.close()}
 }
}finally{rmSync(root,{recursive:true,force:true})}
