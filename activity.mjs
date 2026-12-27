import {homedir} from 'node:os';
import path from 'node:path';
const dbPath=path.join(homedir(),'.zcode','cli','db','db.sqlite');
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
        return {phase,last_activity_at:row.time_updated};
      }
    };
  } catch(e){db.close();throw e}
}
