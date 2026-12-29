import {homedir} from 'node:os';
import path from 'node:path';
// A resumed session's lifetime totals include prior jobs. Only count this run.
export async function stepUsage(id,cwd,start,end,resumed,file=dbPath){
  if(process.env.ZCODE_ACTIVITY==='0' || !/^sess_[a-z0-9_-]{1,128}$/i.test(id)) return;
  let db;
  try{
    const {DatabaseSync}=await import('node:sqlite');
    db=new DatabaseSync(file,{readOnly:true,timeout:200});
    const session=db.prepare('SELECT directory,time_created FROM session WHERE id=?').get(id);
    if(!session || norm(session.directory)!==norm(cwd) || (!resumed && session.time_created<start-500)) return;
    const row=db.prepare(`SELECT count(*) modelRequestCount,
      sum(json_extract(data,'$.tokens.input')) inputTokens,
      sum(json_extract(data,'$.tokens.output')) outputTokens,
      sum(json_extract(data,'$.tokens.total')) totalTokens,
      sum(json_extract(data,'$.tokens.cache.read')) cacheReadTokens,
      sum(json_extract(data,'$.tokens.reasoning')) reasoningTokens
      FROM part WHERE session_id=? AND time_created BETWEEN ? AND ?
        AND json_extract(data,'$.type')='step-finish'
        AND json_extract(data,'$.tokens.total')>0`).get(id,start,end);
    if(row.totalTokens>0) return Object.fromEntries(Object.entries(row).filter(([,v])=>Number.isFinite(v)));
  }catch{/* Telemetry is optional. */}
  finally{db?.close()}
}

export function resolveUsage(sessionUsage,steps){
  const hasSession=sessionUsage?.totalTokens>0;
  const hasSteps=steps?.totalTokens>0;
  if(hasSteps && (!hasSession || steps.totalTokens>sessionUsage.totalTokens ||
    ((steps.cacheReadTokens||0)>(sessionUsage.cacheReadTokens||0) && steps.totalTokens>=sessionUsage.totalTokens))){
    return {usage:steps,usage_source:'completed_steps'};
  }
  if(hasSession) return {usage:sessionUsage,usage_source:'session'};
  return {usage:undefined,usage_source:'unavailable'};
}

export const dbPath=path.join(homedir(),'.zcode','cli','db','db.sqlite');
const norm=p=>path.resolve(p.replace(/^\\\\\?\\/,'')).toLowerCase();

// Best effort, never query prompts, model text or tool arguments.
export async function monitor(pid,task,start){
  if(!pid || process.env.ZCODE_ACTIVITY==='0') return;
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(dbPath,{readOnly:true,timeout:200});
  try {
    const session=db.prepare('SELECT s.id,s.directory,s.time_created FROM session_runtime_presence p JOIN session s ON p.session_id=s.id WHERE p.process_id=?');
    const part=db.prepare("SELECT time_updated,json_extract(data,'$.type') kind,json_extract(data,'$.state.status') status FROM part WHERE session_id=? AND time_updated>=? ORDER BY time_updated DESC,sequence DESC LIMIT 1");
    return {
      close:()=>db.close(),
      sample(){
        const matches=session.all(pid).filter(r=>norm(r.directory)===norm(task.cwd) &&
          (task.session_id?r.id===task.session_id:r.time_created>=start-500));
        if(matches.length!==1) return;
        const row=part.get(matches[0].id,start);
        if(!row) return;
        const phase=({'step-start':'model_request','step-finish':'step_finished',text:'text',reasoning:'reasoning',
          tool:row.status==='completed'?'tool_finished':'tool'})[row.kind]||'activity';
        return {sessionId:matches[0].id,phase,last_activity_at:row.time_updated};
      }
    };
  } catch(e){db.close();throw e}
}
