import {execFileSync,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,realpathSync,mkdirSync} from 'node:fs';
import {readdir,lstat,readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';

const root=path.join(homedir(),'.zcode-mcp');
const digest=data=>createHash('sha256').update(data).digest('hex');
const resolveTool=name=>execFileSync(path.join(process.env.SystemRoot,'System32','where.exe'),[name],{
  encoding:'utf8',cwd:import.meta.dirname,windowsHide:true,timeout:3000}).split(/\r?\n/)[0];
const git=(cwd,args)=>promisify(execFile)(resolveTool('git.exe'),['-c','core.hooksPath=NUL','-c','core.fsmonitor=false',...args],{
  cwd,windowsHide:true,timeout:30000,maxBuffer:2000000,env:{...process.env,GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0'}
});
export const treePath=id=>path.join(root,'worktrees',id);
export async function checkRepo(cwd){
  const {stdout}=await git(cwd,['rev-parse','--show-toplevel']);
  const base=realpathSync.native(stdout.trim());
  if(base.toLowerCase()!==cwd.toLowerCase()) throw Error('隔离任务需要以 Git 仓库根目录作为 cwd');
  await git(cwd,['rev-parse','--verify','HEAD']);
}
export async function isolate(cwd,id){
  await checkRepo(cwd);
  const dir=treePath(id);
  mkdirSync(path.dirname(dir),{recursive:true});
  for(let attempt=0;;attempt++){
    try{await git(cwd,['worktree','add','--detach',dir,'HEAD']);break}
    catch(e){
      if(attempt>=2 || !/cannot lock|unable to create .*\.lock/i.test(e.stderr||'')) throw e;
      await new Promise(resolve=>setTimeout(resolve,100*(attempt+1)));
    }
  }
  return dir;
}

// Bound the cost on large data directories. Never follow junctions or symlinks.
async function snapshot(cwd){
  const files=new Map(), stop=Date.now()+2500;
  let bytes=0,partial=false,n=0;
  async function visit(dir){
    for(const e of await readdir(dir,{withFileTypes:true})){
      if(++n>4000 || Date.now()>stop){partial=true;break}
      if(['.git','node_modules','.venv','__pycache__','.zcode-mcp'].includes(e.name)) continue;
      const name=path.join(dir,e.name);
      try{
        const st=await lstat(name);
        if(st.isSymbolicLink()) continue;
        if(st.isDirectory()) await visit(name);
        else if(st.isFile()){
          const fp=st.size<=1048576 && bytes+st.size<=16777216;
          if(fp) bytes+=st.size;
          files.set(path.relative(cwd,name),fp?digest(await readFile(name)):st.size+'@'+st.mtimeMs);
        }
      }catch{partial=true}
    }
  }
  try {await visit(cwd)}catch{partial=true}
  return {files,partial};
}
function changes(before,after){
  const paths=[];
  for(const [f,h] of before.files){
    if(!after.files.has(f)) paths.push(['deleted',f]);
    else if(h!==after.files.get(f)) paths.push(['modified',f]);
  }
  for(const f of after.files.keys()) if(!before.files.has(f)) paths.push(['added',f]);
  return {partial:before.partial||after.partial,count:paths.length,paths:paths.slice(0,60)};
}

// Registry lives outside the task directory. No model-supplied executable or arguments.
export function verifier(task){
  if(!task.verify_cmd) return;
  if(!task.allow_edits) throw Error('独立脚本需要显式授权编辑模式');
  const config=process.env.ZCODE_VERIFY_CONFIG||path.join(root,'verify.json');
  let registry;
  try{registry=JSON.parse(readFileSync(config,'utf8'))}
  catch{throw Error('无法读取验收器配置，请检查 verify.json 或 ZCODE_VERIFY_CONFIG')}
  const item=Object.hasOwn(registry,task.verify_cmd)?registry[task.verify_cmd]:null;
  if(!item || !path.isAbsolute(item.bin) || !path.isAbsolute(item.script) ||
    realpathSync.native(item.cwd).toLowerCase()!==task.cwd.toLowerCase() ||
    !['node.exe','python.exe'].includes(path.basename(item.bin).toLowerCase()) ||
    digest(readFileSync(item.script))!==item.sha256) throw Error('验收器未登记、目录不符或脚本指纹不符');
  return Object.freeze({...item});
}
const python=()=>process.env.ZCODE_PYTHON||resolveTool('python.exe');
async function check(bin,args,cwd,input,signal,seconds,release){
  if(signal.aborted||seconds<=0) return {status:'incomplete'};
  const child=spawn(bin,args,{cwd,windowsHide:true,shell:false,stdio:['pipe','pipe','pipe']});
  let out='',err='',forced=false,killFailed=false;
  child.stdout.setEncoding('utf8').on('data',s=>{out=input?(out+s).slice(0,65536):(out+s).slice(-4096)});
  child.stderr.setEncoding('utf8').on('data',s=>{err=(err+s).slice(-1024)});
  child.stdin.on('error',()=>{}); child.stdin.end(input);
  const exit=new Promise(resolve=>{
    child.once('error',e=>{err=e.message});
    child.once('close',resolve);
  });
  const kill=()=>{
    if(!child.pid||forced||child.exitCode!==null)return;
    forced=true;
    try{execFileSync(path.join(process.env.SystemRoot,'System32','taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{windowsHide:true,timeout:5000,stdio:'ignore'})}
    catch{killFailed=true;child.kill();child.stdout.destroy();child.stderr.destroy()}
  };
  const timer=setTimeout(kill,Math.min(seconds,120)*1000);
  signal.addEventListener('abort',kill,{once:true});
  try{
    try{release.setChildPid(child.pid||null)}catch{kill()}
    const code=await exit;
    return {status:killFailed?'cleanup_failed':forced?'incomplete':code===0?'passed':'failed',exit_code:code,stdout:out,stderr:err};
  }finally{clearTimeout(timer);signal.removeEventListener('abort',kill)}
}

export async function audited(task,signal,id,release,update,run){
  const v=verifier(task);
  const dir=task.isolate_worktree?await isolate(task.cwd,id):task.cwd;
  if(task.isolate_worktree) update({worktree:dir});
  const before=task.allow_edits?await snapshot(dir):null;
  const start=Date.now();
  const left=()=>task.timeout_sec-(Date.now()-start)/1000;
  let result;
  let timer,checking;
  if(before && ['simple_code','code_module'].includes(task.profile)){
    timer=setTimeout(()=>{
      checking=snapshot(dir).then(after=>{
        const {count,partial}=changes(before,after);
        update({checkpoint:{seconds:180,count,partial,...(!count&&!partial?{warning:'尚未观察到文件改动，核对阻碍后决定是否接手'}:{})}});
      }).catch(()=>update({checkpoint:{seconds:180,partial:true}}));
    },180000);
  }
  try {result=await run(dir)}catch(e){result={ok:false,error:e.message}}
  finally{clearTimeout(timer);await checking}
  if(result.ok && (v||task.quality)){
    update({phase:'verifying'});
    if(v){
      try{
        if(digest(readFileSync(v.script))!==v.sha256) throw Error('验收脚本已修改，已拒绝运行');
        const args=path.basename(v.bin).toLowerCase()==='python.exe'?['-I','-B',v.script]:[v.script];
        const checkResult=await check(v.bin,args,dir,'',signal,left(),release);
        result.verification=checkResult;
      }catch(e){result.verification={status:'failed',error:e.message}}
    }
    if(task.quality){
      try{
        const q=await check(python(),['-I','-B','-X','utf8',path.join(import.meta.dirname,'quality.py')],dir,JSON.stringify(task.quality),signal,left(),release);
        result.quality=q.status==='passed'?{status:'computed',manifest:JSON.parse(q.stdout)}:{status:q.status,error:q.stderr};
      }catch(e){result.quality={status:'failed',error:e.message}}
    }
    if(signal.aborted) Object.assign(result,{ok:false,cancelled:true});
    else if(left()<=0) Object.assign(result,{ok:false,timed_out:true,timeout_reason:'total'});
    if([result.verification,result.quality].some(c=>c?.status==='cleanup_failed')) Object.assign(result,{ok:false,cleanup_failed:true});
  }
  if(before) result.changes=changes(before,await snapshot(dir));
  if(signal.aborted && !result.timed_out) Object.assign(result,{ok:false,cancelled:true});
  if(task.isolate_worktree) result.worktree=dir;
  return result;
}
