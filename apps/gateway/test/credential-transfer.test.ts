import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { OAuthService } from '../src/oauth.js';
import { exportCredentials, importCredentials, type CredentialTransfer } from '../src/credential-transfer.js';
import { authorizeLocally } from '../src/local-oauth.js';
import { buildApp } from '../src/app.js';
const jwt=(sub='subject',aud='issued-client')=>['eyJhbGciOiJSUzI1NiJ9',Buffer.from(JSON.stringify({iss:'https://auth.openai.com',sub,aud})).toString('base64url'),'test-signature'].join('.');
function storeFor(t:any) {
  const dir=mkdtempSync(join(tmpdir(),'transfer-test-'));const store=new Store(dir,'ab'.repeat(32));
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return store;
}
function transfer():CredentialTransfer {return {format:'chatgpt-gateway-siwc-v1',import_id:randomUUID(),target_host_id:'vm-host',ext_agent_host_id:'laptop-host',issuer:'https://auth.openai.com',resource:'https://api.openai.com/v1',client_id:'issued-client',subject:'subject',email:'test@example.com',access_token:'local-access',refresh_token:'local-refresh',id_token:jwt(),scopes:['resource.invoke','chatgpt.tokens.use.direct'],expires_at:Date.now()+3600000,exported_at:Date.now()};}
test('transfer preserves VM identity and client data, seals tokens, resets verification, and VM refreshes',async t=>{
  const store=storeFor(t);store.put('host_id','vm-host');store.put('inference_verified_at','old');
  const client=store.createClient('existing-client');
  const input=transfer();input.expires_at=1;
  assert.deepEqual(importCredentials(store,input),{alreadyImported:false});
  assert.equal(store.get('host_id'),'vm-host');assert.equal(store.get('inference_verified_at'),null);
  assert.ok(store.authenticate(client.key));
  assert.ok(!JSON.stringify(store.get('oauth_credentials')).includes('local-refresh'));
  let calls=0;
  const oauth=new OAuthService(store,'http://127.0.0.1:8787/auth/callback',(async(_url,init)=>{
    calls++;assert.equal(new URLSearchParams(String(init?.body)).get('refresh_token'),'local-refresh');
    return Response.json({access_token:'vm-access',refresh_token:'vm-refresh',token_type:'Bearer',expires_in:3600});
  }) as typeof fetch);
  assert.equal(await oauth.accessToken(),'vm-access');assert.equal(calls,1);
  assert.deepEqual(importCredentials(store,input),{alreadyImported:true});
  assert.equal(store.unseal<any>('oauth_credentials').refreshToken,'vm-refresh');
  const next=new URL(oauth.start().url);
  assert.equal(next.searchParams.get('ext_agent_host_id'),'vm-host');
  assert.equal(next.searchParams.get('client_id'),'issued-client');
});
test('wrong target, identity, scopes, registration and stale/reused IDs do not overwrite credentials',t=>{
  const store=storeFor(t);store.put('host_id','vm-host');const good=transfer();importCredentials(store,good);
  const before=JSON.stringify(store.get('oauth_credentials'));
  for(const changes of [{target_host_id:'other-vm'},{subject:'other'},{scopes:['openid']},{client_id:'other',id_token:jwt('subject','other')},{exported_at:1},{access_token:'tampered',import_id:good.import_id}]) {
    assert.throws(()=>importCredentials(store,{...good,import_id:randomUUID(),...changes}));
    assert.equal(JSON.stringify(store.get('oauth_credentials')),before);
  }
  assert.equal(store.get('host_id'),'vm-host');
});
test('failed persistence rolls back registration and encrypted credentials together',t=>{
  const store=storeFor(t);store.put('host_id','vm-host');const good=transfer();importCredentials(store,good);
  const before=JSON.stringify(store.get('oauth_credentials'));const put=store.put.bind(store);
  store.put=(key,value)=>{if(key==='oauth_needs_login')throw new Error('disk failure');put(key,value);};
  assert.throws(()=>importCredentials(store,{...good,import_id:randomUUID(),exported_at:good.exported_at+1,access_token:'replacement'}));
  assert.equal(JSON.stringify(store.get('oauth_credentials')),before);
});
test('local listener uses loopback, validates state/PKCE/nonce, exports without refreshing, then closes',async t=>{
  const store=storeFor(t);store.put('host_id','laptop-host');let nonce='',callback='',calls=0,localUrl='';
  let ready!:(value:string)=>void;const available=new Promise<string>(r=>ready=r);
  const auth=authorizeLocally(uri=>{
    callback=uri;
    return new OAuthService(store,uri,(async(_url,init)=>{
      calls++;const form=new URLSearchParams(String(init?.body));
      assert.equal(form.get('grant_type'),'authorization_code');assert.equal(form.get('redirect_uri'),callback);
      assert.ok(form.get('code_verifier'));
      return Response.json({access_token:'local-access',refresh_token:'local-refresh',id_token:jwt(),token_type:'Bearer',expires_in:3600,scope:'resource.invoke chatgpt.tokens.use.direct'});
    }) as typeof fetch,async()=>({sub:'subject',nonce}));
  },url=>{localUrl=url;ready(url);},{timeoutMs:5000});
  void auth.catch(()=>{});
  const url=await Promise.race([available,auth.then(()=>{throw new Error('unexpected completion before listener');})]);assert.equal(new URL(url).hostname,'127.0.0.1');
  const page=await fetch(url);const html=await page.text();
  assert.match(html,/Continue with ChatGPT/);assert.equal(page.headers.get('referrer-policy'),'no-referrer');
  const signIn=new URL(html.match(/href="([^"]+)"/)![1].replaceAll('&amp;','&'));
  nonce=signIn.searchParams.get('nonce')!;
  const bad=await fetch(callback+'?state=wrong&code=bad&client_id=issued-client');assert.equal(bad.status,400);assert.equal(calls,0);
  const response=await fetch(callback+'?'+new URLSearchParams({state:signIn.searchParams.get('state')!,code:'code',client_id:'issued-client'}));
  assert.equal(response.status,200);assert.doesNotMatch(await response.text(),/local-access|local-refresh/);
  await auth;assert.equal(calls,1);
  const exported=exportCredentials(store,'vm-host');assert.equal(exported.ext_agent_host_id,'laptop-host');assert.equal(exported.target_host_id,'vm-host');
  await assert.rejects(fetch(localUrl));
});
test('local listener timeout closes without creating credentials',async t=>{
  const store=storeFor(t);let url='';
  await assert.rejects(authorizeLocally(uri=>new OAuthService(store,uri),value=>url=value,{timeoutMs:30}),/timed_out/);
  assert.equal(store.get('oauth_credentials'),undefined);await assert.rejects(fetch(url));
});
test('LAN gateway no longer exposes authorization start or callback routes',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'no-remote-oauth-'));
  const {app}=buildApp({host:'127.0.0.1',port:8787,dataDir:dir,adminKey:'a'.repeat(32),encryptionKey:'ab'.repeat(32),quotaEnabled:false,upstream:'https://api.openai.com/v1',callback:'http://127.0.0.1:8787/auth/callback',timeoutMs:1000,maxConcurrent:1});
  t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true});});
  assert.equal((await app.inject({method:'POST',url:'/admin/oauth/start',headers:{authorization:'Bearer '+'a'.repeat(32)}})).statusCode,404);
  assert.equal((await app.inject('/auth/callback?code=secret&state=x')).statusCode,404);
  assert.equal((await app.inject({method:'POST',url:'/admin/oauth/import',payload:{access_token:'not-accepted'},headers:{authorization:'Bearer '+'a'.repeat(32)}})).statusCode,404);
});
