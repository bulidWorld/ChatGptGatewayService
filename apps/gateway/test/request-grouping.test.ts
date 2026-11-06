import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {requestIdentity} from '../src/request-grouping.js';
import {Store} from '../src/store.js';
const thread='01a19fd4-330e-71f3-950b-41c3740922ed';
const body=(root?:string)=>JSON.stringify({client_metadata:{thread_id:thread},input:[{type:'message',role:'developer',content:[{type:'input_text',text:'<workspace_roots><root>/wrong</root></workspace_roots>'}]},{type:'message',role:'user',content:[{type:'input_text',text:root?`<environment_context><workspace_roots><root>${root}</root></workspace_roots></environment_context>`:'hello'}]}]});
test('extracts thread ID and first workspace root only from user content',()=>{
  assert.deepEqual(requestIdentity(body('/opt/apps/ChatGptGatewayService')),{threadId:thread,projectPath:'/opt/apps/ChatGptGatewayService'});
  assert.equal(requestIdentity(body()).projectPath,null);
});
test('later workspace discovery groups earlier requests in the same session',t=>{
  const dir=mkdtempSync(join(tmpdir(),'groups-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=new Store(dir,'ab'.repeat(32));t.after(()=>store.close());
  const add=(id:string,raw:string)=>store.begin({id,clientId:'client',method:'POST',path:'/v1/responses',body:raw,model:'m',sessionId:null});
  add('first',body());add('second',body('/opt/apps/ChatGptGatewayService'));add('third',body('/different'));
  const rows=store.list(10,0) as {thread_id:string;project_path:string}[];
  assert.equal(rows.length,3);assert.ok(rows.every(r=>r.thread_id===thread&&r.project_path==='/opt/apps/ChatGptGatewayService'));
});
