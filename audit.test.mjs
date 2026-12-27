import assert from 'node:assert/strict';
import {realpathSync,mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {audited} from './audit.mjs';
import {project} from './report.mjs';
const cwd=realpathSync.native(mkdtempSync(path.join(tmpdir(),'z-audit-')));
const git=(...args)=>execFileSync('git.exe',args,{cwd,windowsHide:true});
const script=path.join(cwd,'verify.cjs');
const cfg=process.env.ZCODE_VERIFY_CONFIG=path.join(cwd,'verify.json');
const task={cwd,allow_edits:true,timeout_sec:30};
const check=(t,fn)=>audited({...task,...t},new AbortController().signal,randomUUID(),{setChildPid(){}},()=>{},fn);
const ok={ok:true,exit_code:0,parsed:{response:'【摘要】通过\n【验证】通过'}};
let tree;
try{
 writeFileSync(script,"console.log('x'.repeat(90000)+'stdoutEND');console.error('x'.repeat(10000)+'stderrEND');process.exitCode=3");
 writeFileSync(cfg,JSON.stringify({test:{bin:process.execPath,cwd,script,sha256:createHash('sha256').update(readFileSync(script)).digest('hex')}}));
 const failed=await check({verify_cmd:'test'},dir=>{
   writeFileSync(path.join(dir,'changed.txt'),'new');
   return {...ok};
 });
 assert.equal(failed.verification.exit_code,3);
 assert.equal(failed.verification.stdout.length,4096);
 assert.equal(failed.verification.stderr.length,1024);
 assert(failed.verification.stdout.trimEnd().endsWith('stdoutEND'));
 assert(failed.verification.stderr.trimEnd().endsWith('stderrEND'));
 assert.equal(failed.changes.count,1);
 assert.equal(project({ok:true,result:failed}).result.ok,false);
 const tamper=await check({verify_cmd:'test'},()=>{
   writeFileSync(script,"process.exitCode=0");
   return {...ok};
 });
 assert.match(tamper.verification.error,/指纹|修改/);
 await assert.rejects(check({verify_cmd:'test',allow_edits:false},()=>ok));
 git('init','-q');git('add','changed.txt');
 git('-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','-qm','test');
 const isolated=await check({isolate_worktree:true},dir=>{
   tree=dir;
   writeFileSync(path.join(dir,'only-here.txt'),'test');
   return {...ok};
 });
 assert(!existsSync(path.join(cwd,'only-here.txt')));
 assert.equal(isolated.changes.paths[0][1],'only-here.txt');
 console.log('PASS: verification failure, tamper, read-only, isolated git worktree');
}finally{
 if(tree && path.basename(tree).match(/^[a-f0-9-]{36}$/)) git('worktree','remove','--force',tree);
 rmSync(cwd,{recursive:true,force:true});
}
