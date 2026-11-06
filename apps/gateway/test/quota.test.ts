import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { QuotaHook, normalizeQuota, QUOTA_ENDPOINT } from '../src/quota.js';
import { buildApp } from '../src/app.js';
const payload={plan_type:'plus',rate_limit:{primary_window:{used_percent:25,limit_window_seconds:18000,reset_at:1800000000},secondary_window:{used_percent:42,limit_window_seconds:604800,reset_at:1800500000}}};
const auth={accessToken:async()=>'private-access-token',status:()=>({connected:true})};
async function until(check:()=>boolean) {for(let i=0;i<200;i++){if(check())return;await new Promise(r=>setTimeout(r,5));}assert.fail('quota worker did not settle');}
function fixture(t:any,http:typeof fetch,timeout=500) {
  const dir=mkdtempSync(join(tmpdir(),'quota-test-')),store=new Store(dir,'ab'.repeat(32));
  const hook=new QuotaHook(store,auth,true,timeout,http);
  const add=(id:string)=>store.begin({id,clientId:'client',method:'POST',path:'/v1/responses',body:'{}',model:'test',sessionId:null});
  t.after(async()=>{await hook.close();store.close();rmSync(dir,{recursive:true,force:true});});return {hook,store,add};
}
test('quota is percentage snapshots, preserves window identity, unknown and extra buckets',()=>{
  const result=normalizeQuota({...payload,additional_rate_limits:[{metered_feature:'other',limit_name:'Other model',rate_limit:{primary_window:{used_percent:0,limit_window_seconds:900,reset_at:1800000000},secondary_window:null}}]});
  assert.equal(result.buckets[0].primary?.usedPercent,25);assert.equal(result.buckets[0].primary?.remainingPercent,75);
  assert.equal(result.buckets[0].secondary?.windowSeconds,604800);assert.equal(result.buckets[1].primary?.windowSeconds,900);
  assert.equal(result.buckets[1].primary?.usedPercent,0);assert.equal(result.buckets[1].secondary,null);
  assert.equal(normalizeQuota({rate_limit:null}).buckets[0].primary,null);
  assert.equal(normalizeQuota({rate_limit:{primary_window:{}}}).buckets[0].primary?.usedPercent,null);
  assert.throws(()=>normalizeQuota({error:'not a quota response'}));
});
test('each request gets one serialized query, independent history and no credentials stored',async t=>{
  let calls=0,active=0,maximum=0;
  const {hook,store,add}=fixture(t,(async(url,init)=>{
    assert.equal(url,QUOTA_ENDPOINT);assert.equal(new Headers(init?.headers).get('authorization'),'Bearer private-access-token');
    assert.equal(init?.redirect,'error');assert.equal(init?.method,'GET');calls++;active++;maximum=Math.max(maximum,active);
    await new Promise(r=>setTimeout(r,10));active--;return Response.json(payload);
  }) as typeof fetch);
  for(const id of ['r1','r2','r3']){add(id);hook.enqueue(id);hook.enqueue(id);}
  await until(()=>hook.history(10,0).filter(x=>x.status==='succeeded').length===3);
  assert.equal(calls,3);assert.equal(maximum,1);assert.equal(hook.status().pending,0);
  assert.equal(hook.status().lastSuccess.snapshot.buckets[0].primary.usedPercent,25);
  assert.equal(hook.history(10,0)[0].request_id,'r3');
  assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM quota_checks').all()).includes('private-access-token'));
});
test('403 preserves last success while new attempt records failure; no error body is stored',async t=>{
  let calls=0;const {hook,add}=fixture(t,(async()=>++calls===1?Response.json(payload):new Response('secret-from-error-page',{status:403})) as typeof fetch);
  add('r1');hook.enqueue('r1');await until(()=>hook.status().lastAttempt?.status==='succeeded');
  add('r2');hook.enqueue('r2');await until(()=>hook.status().lastAttempt?.request_id==='r2');
  assert.equal(hook.status().lastAttempt.error,'quota_http_403');assert.equal(hook.status().lastAttempt.snapshot,null);
  assert.equal(hook.status().lastSuccess.request_id,'r1');assert.ok(!JSON.stringify(hook.history(10,0)).includes('secret-from-error-page'));
});
test('query timeout fails without invented zero usage',async t=>{
  const {hook,add}=fixture(t,((_,init)=>new Promise((_resolve,reject)=>init!.signal!.addEventListener('abort',()=>reject(new Error('abort')),{once:true}))) as typeof fetch,20);
  add('r1');hook.enqueue('r1');await until(()=>hook.status().lastAttempt?.status==='failed');
  assert.equal(hook.status().lastAttempt.error,'query_timeout');assert.equal(hook.status().lastSuccess,null);
});
test('429 honors Retry-After and leaves later queries queued',async t=>{
  let calls=0;const {hook,add}=fixture(t,(async()=>{calls++;return new Response(null,{status:429,headers:{'retry-after':'60'}});}) as typeof fetch);
  add('r1');add('r2');hook.enqueue('r1');hook.enqueue('r2');
  await until(()=>hook.status().lastAttempt?.error==='quota_http_429');
  assert.equal(calls,1);assert.equal(hook.status().pending,1);assert.ok(hook.status().nextAllowedAt!>Date.now());
});
test('disconnect cancels queued and in-flight jobs; disabled hooks do not query',async t=>{
  let started=false;const {hook,store,add}=fixture(t,((_,init)=>new Promise((_resolve,reject)=>{started=true;init!.signal!.addEventListener('abort',()=>reject(new Error('abort')),{once:true});})) as typeof fetch);
  add('r1');add('r2');hook.enqueue('r1');hook.enqueue('r2');await until(()=>started);await hook.cancelPending();
  assert.equal(hook.status().pending,0);assert.ok(hook.history(10,0).every(x=>x.status==='cancelled'));
  const disabled=new QuotaHook(store,auth,false,500,(async()=>{throw new Error('must not query');}) as typeof fetch);
  add('r3');disabled.enqueue('r3');assert.equal(disabled.history(10,0).length,2);await disabled.close();
});
test('queued checks survive restart and do not query a different registration',async t=>{
  const {hook,store,add}=fixture(t,(async()=>Response.json(payload)) as typeof fetch);
  await hook.close();add('old');
  store.db.prepare("INSERT INTO quota_checks(request_id,identity,queued_at,status) VALUES ('old','old-identity',?,'pending')").run(new Date().toISOString());
  let calls=0;const restarted=new QuotaHook(store,auth,true,500,(async()=>{calls++;return Response.json(payload);}) as typeof fetch);
  await until(()=>store.db.prepare("SELECT status FROM quota_checks WHERE request_id='old'").get()?.status==='cancelled');
  assert.equal(calls,0);await restarted.close();
});
test('gateway response completes without waiting for quota; one job per response, none for models',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'quota-integration-'));let release!:()=>void,calls=0;
  const quotaHttp=(async()=>{calls++;await new Promise<void>(r=>release=r);return Response.json(payload);}) as typeof fetch;
  const {app,store,quota}=buildApp({host:'127.0.0.1',port:8787,dataDir:dir,adminKey:'admin'.repeat(8),encryptionKey:'ab'.repeat(32),upstream:'https://api.openai.com/v1',callback:'http://127.0.0.1:8787/auth/callback',timeoutMs:1000,maxConcurrent:4,quotaEnabled:true,quotaTimeoutMs:5000},
    {auth,quotaHttp,http:(async(url)=>String(url).endsWith('/models')?Response.json({models:[]}):new Response('data: {"type":"response.completed","response":{}}\n\n',{headers:{'content-type':'text/event-stream'}})) as typeof fetch});
  t.after(async()=>{release?.();await app.close();rmSync(dir,{recursive:true,force:true});});
  const client=store.createClient('VS Code'),headers={authorization:'Bearer '+client.key};
  await app.inject({url:'/v1/models',headers});assert.equal(calls,0);
  const res=await app.inject({method:'POST',url:'/v1/responses',headers,payload:{model:'test',input:[],stream:true,store:false}});
  assert.equal(res.statusCode,200);await until(()=>calls===1);assert.equal(quota.status().lastSuccess,null);
  release();await until(()=>quota.status().lastSuccess!==null);assert.equal(quota.status().lastSuccess.request_id,res.headers['x-gateway-request-id']);
  assert.equal((await app.inject({url:'/admin/quota'})).statusCode,401);
  const admin=await app.inject({url:'/admin/quota',headers:{authorization:'Bearer '+'admin'.repeat(8)}});assert.equal(admin.statusCode,200);assert.equal(admin.json().lastSuccess.snapshot.buckets[0].primary.usedPercent,25);
});
test('restart processes a previously queued job for the same identity',async t=>{
  const {hook,store,add}=fixture(t,(async()=>Response.json(payload)) as typeof fetch);
  await hook.close();add('queued');
  store.db.prepare("INSERT INTO quota_checks(request_id,identity,queued_at,status) VALUES ('queued','unregistered',?,'pending')").run(new Date().toISOString());
  let calls=0;const restarted=new QuotaHook(store,auth,true,500,(async()=>{calls++;return Response.json(payload);}) as typeof fetch);
  try{await until(()=>restarted.status().lastSuccess!==null);assert.equal(calls,1);assert.equal(restarted.status().lastSuccess.request_id,'queued');}
  finally{await restarted.close();}
});
