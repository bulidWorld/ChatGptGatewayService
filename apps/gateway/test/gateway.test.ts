import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { UsageCollector } from '../src/usage.js';
import { Store } from '../src/store.js';
import type { Config } from '../src/config.js';
const encoder=new TextEncoder();
const usage={input_tokens:20,output_tokens:8,total_tokens:28,input_tokens_details:{cached_tokens:7},output_tokens_details:{reasoning_tokens:3}};
function fixture(t:any, http: typeof fetch) {
  const dataDir=mkdtempSync(join(tmpdir(),'gateway-test-'));
  const config:Config={host:'127.0.0.1',port:8787,dataDir,adminKey:'admin-key-'.repeat(5),encryptionKey:'ab'.repeat(32),quotaEnabled:false,upstream:'https://api.openai.com/v1',callback:'http://127.0.0.1:8787/auth/callback',timeoutMs:2000,maxConcurrent:4};
  const {app,store}=buildApp(config,{http,auth:{accessToken:async()=>'upstream-secret',status:()=>({connected:true})}});
  const client=store.createClient('VS Code');
  t.after(async()=>{await app.close();rmSync(dataDir,{recursive:true,force:true});});
  return {app,store,client,config};
}
test('SSE usage survives every byte split, CRLF, Unicode and multiline data',()=>{
  const sse='event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"你好"}\r\n\r\n'+
    'data: {"type":"response.completed",\r\ndata: "response":{"usage":'+JSON.stringify(usage)+'}}\r\n\r\n';
  const bytes=encoder.encode(sse);
  const c=new UsageCollector(true);for(const b of bytes)c.feed(new Uint8Array([b]));c.end();
  assert.equal(c.terminal,'completed');assert.equal(c.fields().total_tokens,28);assert.equal(c.fields().cached_tokens,7);
  assert.equal(c.fields().reasoning_tokens,3);
});
test('missing usage stays null and truncated stream is not marked complete',()=>{
  const c=new UsageCollector(true);c.feed(encoder.encode('data: {"type":"response.created"}\n\n'));c.end();
  assert.equal(c.terminal,null);assert.equal(c.fields().input_tokens,null);
});
test('proxy replaces auth, preserves payload and records raw response with usage',async t=>{
  const raw=JSON.stringify({model:'test-model',input:[{role:'user',content:'你好'}],stream:true,store:false});
  const output='data: '+JSON.stringify({type:'response.completed',response:{usage}})+'\n\n';
  let calls=0;
  const {app,store,client,config}=fixture(t,(async(url,init)=>{
    calls++;assert.equal(String(url),'https://api.openai.com/v1/responses');
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer upstream-secret');
    assert.equal(new Headers(init?.headers).get('cookie'),null);assert.equal(init?.body,raw);
    const bytes=encoder.encode(output);
    return new Response(new ReadableStream({start(c){for(let i=0;i<bytes.length;i+=3)c.enqueue(bytes.subarray(i,i+3));c.close();}}),{headers:{'content-type':'text/event-stream','x-request-id':'upstream-id'}});
  }) as typeof fetch);
  const response=await app.inject({method:'POST',url:'/v1/responses',headers:{authorization:'Bearer '+client.key,'content-type':'application/json',cookie:'secret=do-not-forward'},payload:raw});
  assert.equal(response.statusCode,200);assert.equal(response.body,output);assert.equal(calls,1);
  const id=String(response.headers['x-gateway-request-id']);const row=store.detail(id)!;
  assert.equal(row.status,'completed');assert.equal(row.input_tokens,20);assert.equal(row.total_tokens,28);assert.equal(row.request_body,raw);
  assert.equal(Buffer.concat(store.chunks(id,-1,10000).map(c=>Buffer.from(c.data))).toString(),output);
  assert.equal((await app.inject({url:'/admin/requests'})).statusCode,401);
  const list=await app.inject({url:'/admin/requests',headers:{authorization:'Bearer '+config.adminKey}});
  assert.equal(list.json().length,1);assert.ok(!list.body.includes('upstream-secret'));
});
test('Responses compatibility does not forward unsupported sampling controls',async t=>{
  let forwarded:any;
  const {app,client}=fixture(t,(async(_url,init)=>{
    forwarded=JSON.parse(String(init?.body));
    return new Response('data: {"type":"response.completed","response":{"usage":null}}\n\n',{headers:{'content-type':'text/event-stream'}});
  }) as typeof fetch);
  const res=await app.inject({method:'POST',url:'/v1/responses',headers:{authorization:'Bearer '+client.key},payload:{model:'test',input:'Hello',temperature:0.4,top_p:0.9}});
  assert.equal(res.statusCode,200);
  assert.equal('temperature' in forwarded,false);
  assert.equal('top_p' in forwarded,false);
  assert.equal(forwarded.stream,true);
  assert.equal(forwarded.store,false);
  assert.equal(forwarded.input[0].content[0].text,'Hello');
});
test('invalid/revoked client cannot invoke upstream; keys stored as hashes',async t=>{
  let calls=0;const {app,store,client}=fixture(t,(async()=>{calls++;return new Response('{}');}) as typeof fetch);
  assert.equal((await app.inject({url:'/v1/models'})).statusCode,401);
  assert.equal(store.revoke(client.id),true);
  assert.equal((await app.inject({url:'/v1/models',headers:{authorization:'Bearer '+client.key}})).statusCode,401);
  assert.equal(calls,0);assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM clients').all()).includes(client.key));
});
test('detects SSE terminal event even when upstream labels its body as JSON',async t=>{
  const output='data: '+JSON.stringify({type:'response.completed',response:{status:'completed',usage}})+'\n\n';
  const {app,store,client}=fixture(t,(async()=>new Response(output,{headers:{'content-type':'application/json'}})) as typeof fetch);
  const res=await app.inject({method:'POST',url:'/v1/responses',headers:{authorization:'Bearer '+client.key},payload:{model:'test',input:[],stream:true,store:false}});
  const row=store.detail(String(res.headers['x-gateway-request-id']))!;
  assert.equal(row.status,'completed');assert.equal(row.total_tokens,28);
});
test('HTTP errors and incomplete responses retain unknown usage',async t=>{
  const {app,store,client}=fixture(t,(async()=>new Response('{"error":"limited"}',{status:429,headers:{'content-type':'application/json','retry-after':'5'}})) as typeof fetch);
  const res=await app.inject({method:'POST',url:'/v1/responses',headers:{authorization:'Bearer '+client.key},payload:{model:'test',input:[],stream:true,store:false}});
  assert.equal(res.statusCode,429);assert.equal(res.headers['retry-after'],'5');
  const row=store.detail(String(res.headers['x-gateway-request-id']))!;assert.equal(row.status,'failed');assert.equal(row.input_tokens,null);
});
test('unsupported routes and invalid Plus parameters fail explicitly and are audited',async t=>{
  const {app,store,client}=fixture(t,(async()=>{throw new Error('must not call');}) as typeof fetch);
  const headers={authorization:'Bearer '+client.key};
  assert.equal((await app.inject({method:'POST',url:'/v1/responses',headers,payload:{model:'x',input:[],stream:false}})).statusCode,400);
  assert.equal((await app.inject({method:'POST',url:'/v1/files',headers,payload:{}})).statusCode,501);
  assert.equal(store.list(10,0).length,2);
});
test('vault encrypts tokens and binds ciphertext to its record name',()=>{
  const dir=mkdtempSync(join(tmpdir(),'vault-test-'));const store=new Store(dir,'cd'.repeat(32));
  try {store.seal('a',{token:'very-secret-token'});assert.ok(!JSON.stringify(store.get('a')).includes('very-secret-token'));
    assert.deepEqual(store.unseal('a'),{token:'very-secret-token'});store.put('b',store.get('a'));assert.throws(()=>store.unseal('b'));
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});
test('startup repairs historical incomplete rows only when the saved stream has a terminal event',t=>{
  const dir=mkdtempSync(join(tmpdir(),'audit-repair-'));
  const key='ab'.repeat(32);
  const store=new Store(dir,key);
  store.begin({id:'old',clientId:'c',method:'POST',path:'/v1/responses',body:'{}',model:'m',sessionId:null});
  const event='data: '+JSON.stringify({type:'response.completed',response:{usage}})+'\n\n';
  store.chunk('old',0,new TextEncoder().encode(event));
  store.finish('old',{status:'incomplete',http_status:200,error:'missing_or_incomplete_terminal_event',response_bytes:event.length});
  store.close();
  const reopened=new Store(dir,key);
  assert.equal(reopened.detail('old')?.status,'completed');
  assert.equal(reopened.detail('old')?.total_tokens,28);
  assert.equal(reopened.detail('old')?.error,null);
  reopened.close();
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
});
