import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const temp=mkdtempSync(path.join(tmpdir(),'zcode-bench-'));
const fake=path.join(temp,'fake.cjs');
writeFileSync(fake,"console.log(JSON.stringify({response:'x'.repeat(Number(process.argv.at(-1)))}))");
const clients=[];
try{
  for(const service of process.argv.slice(2)){
    const c=new Client({name:'benchmark',version:'1'});
    const start=performance.now();
    await c.connect(new StdioClientTransport({command:process.execPath,args:[path.resolve(service)],
      env:{...process.env,ZCODE_JOB_DIR:path.join(temp,'jobs'),ZCODE_ENTRY:fake}}));
    const {tools}=await c.listTools();
    console.log(service,'init ms',Math.round(performance.now()-start),'schema bytes',Buffer.byteLength(JSON.stringify(tools)));
    clients.push({service,c,times:[]});
  }
  for(let i=0;i<14;i++) for(const slot of clients){
    const start=performance.now();
    const r=await slot.c.callTool({name:'zcode_execute',arguments:{prompt:i===13?'50000':'20',cwd:temp,allow_edits:false}});
    const ms=performance.now()-start;
    assert(r.structuredContent.ok);
    if(i===13){
      slot.times.sort((a,b)=>a-b);
      console.log(slot.service,'short median ms',slot.times[6].toFixed(1),'long reply bytes',Buffer.byteLength(JSON.stringify(r)));
    }else if(i) slot.times.push(ms);
  }
}finally{
 await Promise.all(clients.map(s=>s.c.close()));
 rmSync(temp,{recursive:true,force:true});
}
