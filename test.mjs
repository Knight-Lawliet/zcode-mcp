import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import assert from 'node:assert/strict';
import {writeFileSync,mkdtempSync,rmSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {tmpdir,homedir} from 'node:os';

const live=process.argv.includes('--live');
const temp=mkdtempSync(path.join(tmpdir(),'zcode-test-'));
const fake=path.join(temp,'fake.cjs');
writeFileSync(fake, String.raw`
const args=process.argv.slice(2);
const report=args.at(-1)?.includes('【交付约定】');
if(report) args[args.length-1]=args.at(-1).split('【交付约定】')[0].trimEnd();
if(args[0]==='doctor') console.log(JSON.stringify({cli:{version:'mock'},runtime:{node:process.version}}));
else if(args.at(-1)==='hang'){
 const sub=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
 console.log(sub.pid);
 setInterval(()=>{},1000);
} else if(args.at(-1).startsWith('delay')){
 setTimeout(()=>console.log(JSON.stringify({response:'done'})),1800);
} else if(args.at(-1)==='review'){
 console.log(JSON.stringify({sessionId:'sess_test',response:report?'【摘要】已复核\n【发现】A\n【文件】无\n【验证】通过\n【遗留】需抽查\n【证据】'+'x'.repeat(50000):'plain'}));
} else if(args.at(-1)==='empty'){
 process.exitCode=0;
} else if(args.at(-1)==='invalid'){
 console.log('{bad');
} else if(args.at(-1)==='network'){
 console.error('ECONNRESET'); process.exitCode=1;
} else if(args.at(-1)==='long'){
 console.log(JSON.stringify({sessionId:'sess_long',response:'论文😀'.repeat(18000)}));
} else if(args.at(-1)==='large'){
 console.log('a'.repeat(90000)); console.error('b'.repeat(90000));process.exitCode=5;
} else {
 console.log(JSON.stringify({pid:process.pid,cwd:process.cwd(),args}));
 console.log('{"done":true}');
}
`);
const clients=[];
async function connect(){
 const c=new Client({name:'test',version:'1'});
 clients.push(c);
 c.onerror=e=>{console.error(e);process.exitCode=1};
 await c.connect(new StdioClientTransport({command:process.execPath,args:[path.join(import.meta.dirname,'server.mjs')],
 env:{...process.env,ZCODE_AUTO_WAIT:'1',ZCODE_WAIT_SEC:'1',ZCODE_EDIT_MODE:'edit',ZCODE_READONLY_LEVEL:'cli',ZCODE_MAX_CONCURRENCY:'3',ZCODE_JOB_DIR:path.join(temp,'jobs'),...(live?{}:{ZCODE_ENTRY:fake})}}));
 const {tools}=await c.listTools();
 console.log('tools',tools.map(t=>t.name));
 assert.deepEqual(tools.find(t=>t.name==='zcode_execute').inputSchema.required.sort(),['cwd','prompt']);
 const call=async(name,args={})=>{
   const r=await c.callTool({name,arguments:args},undefined,{timeout:260000});
   if(!r.structuredContent) throw Error(r.content[0].text);
   return r.structuredContent;
 };
 const s=await call('zcode_status');
 console.log('doctor',s.ok,s.node_version,s.cli_version,s.error||s.doctor?.stderr);
 assert(s.ok);
 return Object.assign((prompt,options={})=>call('zcode_execute',{cwd:temp,prompt,allow_edits:false,timeout_sec:240,...options}),{call,close:()=>c.close()});
}
try {
 const a=await connect();
 assert.equal((await a('skip',{cwd:path.join(temp,'missing')})).ok,false);
 if(live){
   const job=await a.call('zcode_submit',{cwd:temp,prompt:'Remember the word TIGER49. Reply only ZCODE_OK. Do not use tools or modify files.',timeout_sec:240});
   console.log(job);
   await a.close();
   const b=await connect();
   let done; do {done=await b.call('zcode_result',{job_id:job.job_id,wait_sec:30}); console.log(done.status,done.phase,done.last_activity_at)} while(['queued','running'].includes(done.status));
   const r=done.result;
   console.log(done.status,r?.parsed?.response,r?.stderr,r?.duration_sec);
   assert(r?.ok && r.parsed.response.trim()==='ZCODE_OK' && !job.warnings.length);
   const next=await b.call('zcode_continue',{cwd:temp,session_id:r.parsed.sessionId,prompt:'Reply only with the word I asked you to remember. No tools.',timeout_sec:240});
   console.log(next.ok,next.parsed?.response,next.stderr,next.duration_sec);
   assert(next.ok && next.parsed.response.trim()==='TIGER49');
 } else {
   const b=await connect();
   const [x,y,q]=await Promise.all([a('one'),b('two',{allow_edits:true}),a('three')]);
   if(!x.ok||!y.ok||!q.ok)console.log(x.error,y.error,q.error);assert.equal(new Set([x,y,q].map(r=>r.parsed[0].pid)).size,3);
   assert(x.parsed[0].args.includes('plan') && y.parsed[0].args.includes('edit'));
   assert((await a('full',{allow_edits:true,edit_mode:'yolo'})).parsed[0].args.includes('yolo'));
   assert.equal((await a('readonly',{edit_mode:'yolo'})).ok,false);
   assert.equal(x.parsed[0].cwd,realpathSync.native(temp));
   assert.equal((await a('empty')).ok,false);
   assert.equal((await a('invalid')).ok,false);
   const long=await a('long');
   assert(long.ok && long.parsed.sessionId==='sess_long' && long.output_id && long.response_truncated);
   let text='',offset=0;
   do {
     const part=await b.call('zcode_read_output',{output_id:long.output_id,offset,limit:7999});
     assert(part.ok);
     text+=part.text;
     offset=part.next_offset;
   } while(offset!==null);
   assert.equal(text,'论文😀'.repeat(18000));
   const big=await b('large');
   assert(big.stdout_truncated && big.stderr_truncated && big.exit_code===5 && !big.ok);
   const slow=await a('hang',{timeout_sec:2});
   console.log('timeout',slow.timed_out,slow.error,slow.duration_sec);
   assert(slow.timed_out && !slow.error && Number(slow.stdout)>0);
   assert.throws(()=>process.kill(Number(slow.stdout),0),{code:'ESRCH'});
   const submit=prompt=>a.call('zcode_submit',{cwd:temp,prompt,timeout_sec:20});
   const {job_id}=await submit('delay');
   assert.equal((await b.call('zcode_progress',{job_id})).status,'running');
   assert.equal((await b.call('zcode_jobs',{cwd:temp})).jobs[0].job_id,job_id);
   assert.equal((await b.call('zcode_result',{job_id,wait_sec:6})).result.parsed.response,'done');
   assert.equal((await a.call('zcode_cancel',{job_id})).status,'completed');
   const start=(prompt,extra={})=>a.call('zcode_submit',{cwd:temp,prompt,...extra});
   const end=job=>b.call('zcode_result',{job_id:job.job_id,wait_sec:10});
   const slowJob=await start('delay',{allow_edits:true,profile:'backtest'});
   assert.equal(slowJob.idle_timeout_sec,600);
   const target={job_id:slowJob.job_id};
   assert.equal((await b.call('zcode_cancel',target)).ok,false);
   assert.equal((await b.call('zcode_cancel',{...target,category:'stalled',reason:'尚未生成文件'})).ok,false);
   assert.equal((await b.call('zcode_result',{...target,wait_sec:0})).next_action,'wait');
   assert.equal((await b.call('zcode_result',{job_ids:[target.job_id]})).jobs[0].status,'completed');
   const review=await start('review');
   assert.equal(review.idle_timeout_sec,240);
   const brief=await end(review);
   const get=view=>b.call('zcode_result',{job_id:review.job_id,view});
   const checks=await get('checks'), evidence=await get('evidence'),raw=await get('raw');
   assert.equal(brief.result.parsed.response,'已复核');
   assert.equal(brief.result.open_items,'需抽查');
   assert.equal(checks.result.tests,'通过');
   assert(evidence.result.parsed.response.includes('【证据】') && raw.result.stdout_truncated);
   assert.equal(raw.result.output_id,brief.result.output_id);
   console.log('structured bytes',Object.fromEntries(Object.entries({brief,checks,evidence,raw}).map(([k,v])=>[k,Buffer.byteLength(JSON.stringify(v))])));
   assert.equal((await end(await start('review',{report:false}))).result.parsed.response,'plain');
   const fallback=await end(await start('long'));
   assert.equal(fallback.result.kind,'excerpt');
   assert(fallback.result.more);
   assert.equal((await a.call('zcode_execute',{cwd:temp,prompt:'mode'})).mode,'plan');
   const immediate=await start('review',{wait_sec:8});
   assert.equal(immediate.result.reported.tests,'通过');
   assert.equal(immediate.result.verification.status,'not_run');
   const hit=await b.call('zcode_read_output',{output_id:immediate.result.output_id,query:'需抽查'});
   assert(hit.text.includes('需抽查'));
   writeFileSync(path.join(temp,'check.csv'),'日期,id,x\n2020,1,1\n2020,1,2\n2021,2,\n2022,3,inf\n');
   const quality={files:['check.csv'],keys:['id','日期'],columns:['x'],time:'日期'};
   const audit=await start('review',{quality,profile:'regression',wait_sec:10});
   assert.equal(audit.status,'completed',JSON.stringify(audit));
   const details=await b.call('zcode_result',{job_id:audit.job_id,view:'checks'});
   const m=details.result.quality.manifest;
   assert.equal(m.stages[0].duplicates,1);
   assert.equal(m.stats.x.missing,1);
   assert.equal(m.stats.x.invalid,1);
   assert.equal(m.stats.x.p50,1.5);
   const invalid=await start('review',{quality:{...quality,files:['../check.csv']},wait_sec:10});
   assert.equal(invalid.status,'verification_failed');
   assert.equal(invalid.result.ok,false);
   const bad=await start('review',{allow_edits:true,verify_cmd:'notRegistered161'});
   assert(!bad.ok && bad.error && !bad.job_id);
   const noGit=await start('review',{allow_edits:true,isolate_worktree:true});
   assert(!noGit.ok && noGit.error && !noGit.job_id);
   const git=(...args)=>execFileSync('git.exe',['-c','core.hooksPath=NUL','-c','commit.gpgsign=false',...args],{cwd:temp,windowsHide:true});
   git('init','-q');
   git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','fixture');
   const isolated={allow_edits:true,isolate_worktree:true};
   const runs=await Promise.all([start('delayA',isolated),b.call('zcode_submit',{cwd:temp,prompt:'delayB',...isolated}),start('delayMain')]);
   const finished=await Promise.all(runs.map(j=>a.call('zcode_result',{job_id:j.job_id,wait_sec:20,view:'raw'})));
   try{
     assert(finished.every(j=>j.status==='completed'),JSON.stringify(finished));
     assert(Math.max(...finished.map(j=>j.started_at))<Math.min(...finished.map(j=>j.finished_at)));
     assert.notEqual(finished[0].worktree,finished[1].worktree);
     assert(!runs.some(j=>j.queue?.reason==='directory'));
     console.log('PASS: two worktrees and main reader overlap');
   }finally{
     for(const j of finished.slice(0,2)){
       if(!j.worktree) continue;
       assert.equal(j.worktree,path.join(homedir(),'.zcode-mcp','worktrees',j.job_id));
       git('worktree','remove',j.worktree);
     }
   }
   const writer=await start('delay',{allow_edits:true});
   const second=await start('queued');
   assert.equal(second.queue.reason,'directory');
   const why={category:'user_request',reason:'用户明确叫停本次测试'};
   await b.call('zcode_cancel',{job_id:second.job_id,...why});
   assert.equal((await end(second)).status,'cancelled');
   assert.equal((await end(writer)).status,'completed');
   const parallel=await Promise.all(Array.from({length:2},()=>start('delay',{timeout_sec:10})));
   assert(parallel.some(j=>j.reused) && parallel[0].job_id===parallel[1].job_id);
   await Promise.all(parallel.map(async j=>{await b.call('zcode_cancel',{job_id:j.job_id,...why});await end(j)}));
   const group=await Promise.all([1,2,3,4].map(n=>start('delay'+n)));
   assert.equal(group.filter(j=>j.status==='running').length,3);
   assert.equal(group.find(j=>j.status==='queued').queue.reason,'capacity');
   const batch=await b.call('zcode_result',{job_ids:group.map(j=>j.job_id),wait_mode:'any',wait_sec:8});
   assert(batch.jobs.some(j=>j.status==='completed'));
   const all=await b.call('zcode_result',{job_ids:group.map(j=>j.job_id),wait_mode:'all',wait_sec:8});
   assert(all.jobs.every(j=>j.status==='completed'));
   const resume=()=>b.call('zcode_continue',{cwd:temp,prompt:'delay',session_id:'sess_demo',background:true,force:true});
   const first=await resume(),following=await resume();
   assert.equal(following.queue.reason,'session');
   assert.equal((await end(first)).status,'completed');
   assert.equal((await end(following)).status,'completed');
   const retried=await end(await start('network',{retry_once:true}));
   assert.equal(retried.result.attempts,2);
   assert.equal(retried.status,'failed');
   assert.equal((await start('network',{retry_once:true,allow_edits:true})).ok,false);
   const hang=await submit('hang');
   await new Promise(resolve=>setTimeout(resolve,800));
   const ref={job_id:hang.job_id};
   await b.call('zcode_cancel',{...ref,...why});
   const stopped=await a.call('zcode_result',{...ref,wait_sec:15});
   assert.equal(stopped.status,'cancelled');
   assert.equal(stopped.cancellation.reason,why.reason);
   assert.equal(stopped.cancellation.category,why.category);
   assert(Number(stopped.result.stdout)>0);
   assert.throws(()=>process.kill(Number(stopped.result.stdout),0),{code:'ESRCH'});
   const next=await a.call('zcode_continue',{cwd:temp,session_id:'sess_demo',prompt:'test'});
   assert(next.parsed[0].args.includes('--resume') && next.mode==='plan');
 }
 console.log('PASS');
} finally {
 await Promise.all(clients.map(c=>c.close()));
 rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:100});
}
