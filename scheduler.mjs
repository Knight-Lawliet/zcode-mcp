import {existsSync,readFileSync,mkdirSync} from 'node:fs';
import {treePath} from './audit.mjs';
import {homedir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';

const root=path.resolve(process.env.ZCODE_JOB_DIR || path.join(homedir(),'.zcode-mcp','jobs'));
export const capacity=Math.min(16,Math.max(1,parseInt(process.env.ZCODE_MAX_CONCURRENCY,10)||3));
export function alive(pid){
  if(!Number.isSafeInteger(pid)||pid<=0) return false;
  try {process.kill(pid,0);return true} catch(e){return e.code!=='ESRCH'}
}
function conflict(a,b){
  if(a.session && a.session===b.session) return 'session';
  if(a.key===b.key) return 'duplicate';
  if((a.edit||b.edit) && (a.cwd.startsWith(b.cwd)||b.cwd.startsWith(a.cwd))) return 'directory';
}

// A single short transaction admits each CLI. Waiting never holds a database lock.
export async function acquire(task,{id,signal,onWait}){
  const {DatabaseSync}=await import('node:sqlite');
  const folder=path.join(root,'.scheduler');
  mkdirSync(folder,{recursive:true});
  const db=new DatabaseSync(path.join(folder,'queue.sqlite'),{timeout:5000});
  const key=createHash('sha256').update(JSON.stringify([task.cwd.toLowerCase(),task.session_id,task.prompt,task.edit_mode==='yolo'?'yolo':task.allow_edits,task.background,task.profile,task.verify_cmd,task.quality,task.report,task.timeout_sec,task.idle_timeout_sec,task.retry_once,task.isolate_worktree,task.model,task.reasoning_level,task.native_progress])).digest('hex');
  let inserted=false;
  const release=()=>{
    try {if(inserted) db.prepare('DELETE FROM queue WHERE id=?').run(id)} finally {db.close()}
  };
  release.setChildPid=pid=>db.prepare('UPDATE queue SET child=? WHERE id=?').run(pid,id);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    for(let attempt=0;;attempt++){
      try {
        if(db.prepare('PRAGMA journal_mode').get().journal_mode!=='wal') db.exec('PRAGMA journal_mode=WAL');
        break;
      }catch(e){
        if(attempt>=8 || !/locked|busy/i.test(e.message)) throw e;
        await sleep(25*(1+attempt),undefined,{signal});
      }
    }
    db.exec('PRAGMA synchronous=NORMAL');
    db.exec('CREATE TABLE IF NOT EXISTS queue(id TEXT PRIMARY KEY, pid INTEGER,child INTEGER,cwd TEXT,edit INTEGER,session TEXT,key TEXT,running INTEGER DEFAULT 0)');
    db.prepare('INSERT INTO queue(id,pid,cwd,edit,session,key) VALUES (?,?,?,?,?,?)')
      .run(id,process.pid,(task.isolate_worktree?treePath(id):task.cwd).toLowerCase().replace(/[\\/]+$/,'')+path.sep,+task.allow_edits,task.session_id||'',key);
    inserted=true;
    for(let i=0;;i++){
      signal.throwIfAborted();
      db.exec('BEGIN IMMEDIATE');
      let wait;
      try {
        const rows=db.prepare('SELECT rowid,* FROM queue ORDER BY rowid').all().filter(r=>{
          if(alive(r.pid)||alive(r.child)){
            // A persisted final status is stronger evidence than a recycled PID.
            if(r.id===id || !existsSync(path.join(root,r.id+'.json'))) return true;
            try{
              const s=JSON.parse(readFileSync(path.join(root,r.id+'.json'),'utf8'));
              if(!s.finished_at || s.job_id!==r.id) return true;
            }catch{return true}
          }
          db.prepare('DELETE FROM queue WHERE id=?').run(r.id);
          return false;
        });
        const self=rows.find(r=>r.id===id);
        const earlier=rows.filter(r=>r.id!==id && (r.running||r.rowid<self.rowid));
        if(!i && task.background && !task.force){
          const duplicate=earlier.find(r=>r.key===key && !existsSync(path.join(root,r.id+'.cancel')));
          if(duplicate){
            const e=Error('复用活动任务');
            e.reused=duplicate.id;
            throw e;
          }
        }
        const reason=earlier.map(r=>conflict(self,r)).find(Boolean) ||
          (rows.filter(r=>r.running).length>=capacity?'capacity':null);
        if(reason) wait={reason,position:1+earlier.filter(r=>!r.running).length};
        else db.prepare('UPDATE queue SET running=1 WHERE id=?').run(id);
        db.exec('COMMIT');
      } catch(e){db.exec('ROLLBACK');throw e}
      if(!wait) return release;
      onWait?.(wait);
      await sleep(Math.min(1000,120+i*80),undefined,{signal});
    }
  } catch(e){release();throw e}
}
