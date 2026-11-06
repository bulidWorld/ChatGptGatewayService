import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
const payload={model:'test',input:[],stream:true,store:false};
async function setup(t:any,mode:'complete'|'hang',timeoutMs=2000) {
  let upstreamClosed=false,terminalSent=false;
  const upstream=createServer((req,res)=>{
    req.resume();res.writeHead(200,{'content-type':'text/event-stream'});
    res.write('data: {"type":"response.output_text.delta","delta":"hello"}\n\n');
    const timer=mode==='complete'?setTimeout(()=>{terminalSent=true;res.end('data: {"type":"response.completed","response":{"usage":{"input_tokens":2,"output_tokens":1,"total_tokens":3}}}\n\n');},150):undefined;
    res.on('close',()=>{upstreamClosed=true;clearTimeout(timer);});
  });
  upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
  const port=(upstream.address() as any).port;
  const dir=mkdtempSync(join(tmpdir(),'transport-test-'));
  const {app,store}=buildApp({host:'127.0.0.1',port:8787,dataDir:dir,adminKey:'a'.repeat(32),encryptionKey:'ab'.repeat(32),quotaEnabled:false,upstream:`http://127.0.0.1:${port}/v1`,callback:'http://127.0.0.1:8787/auth/callback',timeoutMs,maxConcurrent:1},{auth:{accessToken:async()=>'test-upstream-token',status:()=>({connected:true})}});
  const url=await app.listen({port:0,host:'127.0.0.1'});const client=store.createClient('transport');
  t.after(async()=>{await app.close();upstream.closeAllConnections();await new Promise<void>(r=>upstream.close(()=>r()));rmSync(dir,{recursive:true,force:true});});
  return {app,store,url,client,upstreamClosed:()=>upstreamClosed,terminalSent:()=>terminalSent};
}
async function until(check:()=>boolean) {
  for(let i=0;i<100;i++){if(check())return;await new Promise(r=>setTimeout(r,10));}assert.fail('condition did not settle');
}
test('real HTTP delivers the first SSE chunk before upstream completion',async t=>{
  const f=await setup(t,'complete');
  const res=await fetch(f.url+'/v1/responses',{method:'POST',headers:{authorization:'Bearer '+f.client.key,'content-type':'application/json'},body:JSON.stringify(payload)});
  const reader=res.body!.getReader();const first=await reader.read();
  assert.match(new TextDecoder().decode(first.value),/hello/);assert.equal(f.terminalSent(),false);
  while(!(await reader.read()).done){}
  await until(()=>f.store.detail(res.headers.get('x-gateway-request-id')!)?.status==='completed');
});
test('disconnect aborts upstream and audit remains cancelled without fabricated usage',async t=>{
  const f=await setup(t,'hang');const abort=new AbortController();
  const res=await fetch(f.url+'/v1/responses',{method:'POST',headers:{authorization:'Bearer '+f.client.key,'content-type':'application/json'},body:JSON.stringify(payload),signal:abort.signal});
  await res.body!.getReader().read();abort.abort();
  await until(()=>f.upstreamClosed());
  const row=f.store.detail(res.headers.get('x-gateway-request-id')!)!;
  assert.equal(row.status,'cancelled');assert.equal(row.input_tokens,null);
});
test('concurrency rejection and stream timeout release the active slot',async t=>{
  const f=await setup(t,'hang',300);
  const init={method:'POST',headers:{authorization:'Bearer '+f.client.key,'content-type':'application/json'},body:JSON.stringify(payload)};
  const first=await fetch(f.url+'/v1/responses',init);const firstBody=first.text().catch(()=>null);
  const second=await fetch(f.url+'/v1/responses',init);assert.equal(second.status,429);await second.text();
  await firstBody;
  await until(()=>f.upstreamClosed());
  assert.equal(f.store.detail(first.headers.get('x-gateway-request-id')!)?.status,'interrupted');
});
