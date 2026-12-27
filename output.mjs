import {closeSync,lstatSync,mkdirSync,openSync,readFileSync,readdirSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {finished} from 'node:stream/promises';

const root=path.join(path.resolve(process.env.ZCODE_JOB_DIR || path.join(homedir(),'.zcode-mcp','jobs')),'.outputs');
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const streams=['stdout','stderr','response'];
const previewSize=2400;
const parseLimit=4*1024*1024;
const lifetime=7*86400000;
const file=(id,stream)=>path.join(root,id+'.'+stream+'.u16');
const expired=st=>Date.now()-st.mtimeMs>lifetime;

// Traces are private to this MCP. Never sweep arbitrary files in the user's job directory.
function cleanup(){
  if(!lstatSync(root,{throwIfNoEntry:false})?.isDirectory()) return;
  for(const name of readdirSync(root)){
    if(!uuid.test(name.slice(0,36)) || !/^\.(stdout|stderr|response)\.u16(\.part)?$/.test(name.slice(36))) continue;
    const p=path.join(root,name);
    try {
      const st=lstatSync(p);
      if(st.isFile() && expired(st)) unlinkSync(p);
    } catch {} // Another worker can clean the same file first.
  }
}

function clip(text,limit){
  if(text.length<=limit) return text;
  return text.slice(0,/[\uD800-\uDBFF]/.test(text[limit-1]) ? limit-1 : limit);
}

// UTF-16LE makes a JS string offset directly seekable, including on very long reports.
function sink(id,name){
  const target=file(id,name), tmp=target+'.part';
  let preview='', length=0, fd, failure;
  function spill(){
    if(fd!==undefined) return;
    mkdirSync(root,{recursive:true,mode:0o700});
    if(!lstatSync(root).isDirectory()) throw Error('Invalid output directory');
    fd=openSync(tmp,'wx',0o600);
    writeFileSync(fd,preview,'utf16le');
  }
  function write(text){
    const wasShort=length<=previewSize;
    length+=text.length;
    if(failure) return;
    try {
      if(length>previewSize){
        spill();
        writeFileSync(fd,text,'utf16le');
      }
      if(wasShort) preview=clip(preview+text,previewSize);
    } catch(e){failure=e}
  }
  return {
    write,
    get preview(){return preview},
    get truncated(){return length>previewSize},
    read(){
      if(failure) throw failure;
      if(length>parseLimit) throw Error('输出超出结构化解析上限，请分页读取 stdout。');
      return this.truncated ? readFileSync(tmp,'utf16le') : preview;
    },
    publish(){
      try {
        if(failure) throw failure;
        spill();
      } finally {
        if(fd!==undefined) closeSync(fd);
      }
      renameSync(tmp,target);
    }
  };
}

function decode(text,doctor){
  // Accept the known provider diagnostic only. Do not silently drop malformed JSONL rows.
  const raw=text.trim().replace(/^(?:ZCode Built-in [^\n]*\n)+/,'');
  if(!raw) throw Error('CLI 未返回结果。');
  let parsed;
  try {parsed=JSON.parse(raw)}
  catch {
    try {parsed=raw.split(/\r?\n/).filter(l=>l.trim()).map(l=>JSON.parse(l))}
    catch {throw Error('CLI 返回的 JSON/JSONL 不完整或格式错误。')}
  }
  const rows=Array.isArray(parsed)?parsed:[parsed];
  if(!rows.length || rows.some(r=>!r || typeof r!=='object' || Array.isArray(r)))
    throw Error('CLI 未返回有效的结果对象。');
  const failed=rows.find(r=>r.error || r.ok===false || r.isError || r.is_error ||
    r.type==='error' || ['failed','error','cancelled','timed_out'].includes(r.status));
  const response=rows.findLast(r=>typeof r.response==='string')?.response;
  const valid=doctor ? parsed.cli?.version : response?.trim() || (Array.isArray(parsed) && rows.at(-1)?.done===true && response===undefined);
  const error=failed ? 'CLI 报告任务失败，请查看原始输出。' : valid ? null : 'CLI 未返回有效的正文。';
  return {parsed,rows,response,error};
}

function compact({rows,response}){
  const out={};
  for(const key of ['runtime','sessionId','traceId','turnId','usage','eventCount','projection']){
    const value=rows.findLast(r=>r[key]!==undefined)?.[key];
    if(value!==undefined && JSON.stringify(value).length<=2000) out[key]=value;
  }
  if(response!==undefined) out.response=clip(response,previewSize);
  return out;
}

export function collect(stdout,stderr,id){
  if(typeof id!=='string' || !uuid.test(id)) throw Error('无效的输出编号。');

  const out=sink(id,'stdout'), err=sink(id,'stderr');
  const drain=(stream,dest)=>{
    stream.setEncoding('utf8').on('data',dest.write);
    return finished(stream,{writable:false,cleanup:true}).catch(e=>e.message);
  };
  const drained=Promise.all([drain(stdout,out),drain(stderr,err)]);
  return async ({doctor=false,...info})=>{
    const problems=await drained;
    let error=info.error || problems.find(Boolean) || null;
    const result={...info,stdout:out.preview,stderr:err.preview,
      stdout_truncated:out.truncated,stderr_truncated:err.truncated,parsed:null};
    const files={stdout:out,stderr:err};
    try {
      const data=decode(out.read(),doctor);
      if(!info.timed_out && !info.cancelled) error ||= data.error;
      result.parsed=out.truncated?compact(data):data.parsed;
      if(out.truncated || err.truncated){
        if(data.response!==undefined){
          files.response=sink(id,'response');
          files.response.write(data.response);
          result.response_truncated=files.response.truncated;
        }
      }
    } catch(e){if(!info.timed_out && !info.cancelled) error ||= e.message}
    if(out.truncated || err.truncated){
      try {cleanup()} catch {}
      result.output_streams=[];
      for(const [name,dest] of Object.entries(files)){
        try {
          dest.publish();
          result.output_streams.push(name);
          result.output_id=id;
        } catch(e){error='完整输出存档失败：'+e.message}
      }
    }
    return {...result,error,ok:info.exit_code===0 && !info.timed_out && !info.cancelled && !error};
  };
}

export async function page({output_id,stream='response',offset=0,limit=8000,query}){
  if(typeof output_id!=='string' || !uuid.test(output_id) || !streams.includes(stream) ||
     !Number.isSafeInteger(offset) || offset<0 || !Number.isInteger(limit) || limit<1 || limit>32000)
    return {ok:false,error:'输出编号、流名或分页范围无效。'};
  const target=file(output_id,stream);
  let fd;
  try {
    if(!lstatSync(root).isDirectory() || !lstatSync(target).isFile()) throw Error('Invalid output');
    fd=await open(target,'r');
    const st=await fd.stat();
    if(expired(st)) throw Error('Expired output');
    const total=st.size/2;
    if(offset>total) return {ok:false,error:'offset 超出范围。',total};
    if(query){
      const buf=Buffer.alloc(2*(32768+query.length));
      for(let at=offset;at<total;at+=32768){
        const {bytesRead}=await fd.read(buf,0,buf.length,2*at);
        const chunk=buf.toString('utf16le',0,bytesRead);
        const hit=chunk.indexOf(query);
        if(hit<0) continue;
        const index=at+hit;
        const lo=Math.max(0,index-Math.floor(limit/4));
        const context=Buffer.alloc(2*Math.max(limit,query.length+index-lo));
        const read=await fd.read(context,0,context.length,lo*2);
        const text=context.toString('utf16le',0,read.bytesRead).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g,'');
        return {ok:true,index,total,text,next_offset:index+query.length<total?index+query.length:null};
      }
      return {ok:true,total,text:'',next_offset:null};
    }
    const buf=Buffer.alloc(2*Math.min(total-offset,limit+1));
    const {bytesRead}=await fd.read(buf,0,buf.length,offset*2);
    if(bytesRead!==buf.length) throw Error('Incomplete output');
    const raw=buf.toString('utf16le');
    if(/^[\uDC00-\uDFFF]/.test(raw)) return {ok:false,error:'offset 位于字符中间，请使用上页的 next_offset。'};
    const text=clip(raw,limit) || raw; // A single emoji may require two UTF-16 units.
    const next=offset+text.length;
    return {ok:true,output_id,stream,offset,total,text,next_offset:next<total?next:null};
  } catch {return {ok:false,error:'该输出不存在、不可用或已过期，请检查 output_streams。'}}
  finally {await fd?.close()}
}
