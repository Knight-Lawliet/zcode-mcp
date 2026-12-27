import assert from 'node:assert/strict';
import {interval,project} from './report.mjs';
delete process.env.ZCODE_WAIT_SEC;
assert.deepEqual([0,44,45,134,135,500].map(interval),[45,45,90,90,180,180]);
process.env.ZCODE_WAIT_SEC='240';
assert.equal(interval(0),240);
const job=(tests,verification)=>({ok:true,result:{ok:true,parsed:{response:'【摘要】复核\n【验证】'+tests},verification}});
for(const s of ['12 passed, 0 failed, 0 errors','运行完成，无错误','已修复 TypeError 错误并通过']){
  for(const view of ['digest','summary','checks','evidence','raw']) assert.equal(project(job(s),view).result.ok,true);
  assert.equal(project(job(s,{status:'passed'})).result.needs_review,false);
  assert.equal(project(job(s)).result.needs_review,true);
}
for(const s of ['10 failed','0 failed, 1 error','3 个失败']){
  const r=project(job(s,{status:'passed'})).result;
  assert(r.needs_review && r.ok);
}
const j=job('通过');
const stats=Object.fromEntries(Array.from({length:12},(_,n)=>['col'+n,{mean:1/3,sd:1/7,min:1/9,p1:1/11,p50:1/13,p99:1/17,max:1/19,n:42,invalid:0,missing:0,missing_pct:0}]));
j.result.quality={status:'computed',manifest:{stats,flags:['col11'],stages:[{rows:42}]}};
const q=JSON.parse(project(j).result.quality.summary);
assert.equal(q.stats.col11.mean,0.3333333);
assert.equal(q.omitted_columns+Object.keys(q.stats).length,12);
assert.equal(project(j,'checks').result.quality.manifest.stats.col11.mean,1/3);
j.result.quality.manifest.stages=[{rows:1,time_range:['a'.repeat(5000)]}];
const compact=project(j).result.quality.summary;
assert(compact.length<1900 && JSON.parse(compact).flag_count===1);
console.log('PASS: reporting, adaptive waits, compact quality');
