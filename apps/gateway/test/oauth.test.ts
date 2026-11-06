import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { OAuthService } from '../src/oauth.js';
function fixture(t:any,http:typeof fetch,verify?:(token:string,audience:string)=>Promise<any>) {
  const dir=mkdtempSync(join(tmpdir(),'oauth-test-'));const store=new Store(dir,'ab'.repeat(32));
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const oauth=new OAuthService(store,'http://127.0.0.1:8787/auth/callback',http,verify);return {oauth,store};
}
const tokenResponse={access_token:'access-secret',refresh_token:'refresh-secret',id_token:'id-token',token_type:'Bearer',expires_in:3600,scope:'openid offline_access resource.invoke chatgpt.tokens.use.direct'};
test('OAuth callback binds state, PKCE, issued client, nonce and rejects replay',async t=>{
  let nonce='';let calls=0;
  const {oauth,store}=fixture(t,(async(_url,init)=>{calls++;const form=new URLSearchParams(String(init?.body));assert.equal(form.get('client_id'),'issued-client');assert.ok(form.get('code_verifier'));assert.equal(form.get('resource'),'https://api.openai.com/v1');return Response.json(tokenResponse);}) as typeof fetch,
    async(_token,aud)=>{assert.equal(aud,'issued-client');return {sub:'subject',nonce,email:'test@example.com'};});
  const url=new URL(oauth.start().url);nonce=url.searchParams.get('nonce')!;
  await assert.rejects(oauth.complete({state:'wrong',code:'x',client_id:'issued-client'}),/state/);assert.equal(calls,0);
  const callback={state:url.searchParams.get('state')!,code:'code',client_id:'issued-client'};
  await oauth.complete(callback);assert.equal(await oauth.accessToken(),'access-secret');assert.equal(calls,1);
  await assert.rejects(oauth.complete(callback),/state/);
  const next=new URL(oauth.start().url);assert.equal(next.searchParams.get('client_id'),'issued-client');assert.equal(next.searchParams.has('agent_name_hint'),false);
  assert.ok(!JSON.stringify(store.get('oauth_credentials')).includes('access-secret'));
});
test('nonce mismatch and missing plan scopes never activate credentials',async t=>{
  let nonce='bad';let scopes=tokenResponse.scope;
  const {oauth,store}=fixture(t,(async()=>Response.json({...tokenResponse,scope:scopes})) as typeof fetch,async()=>({sub:'subject',nonce}));
  let url=new URL(oauth.start().url);
  await assert.rejects(oauth.complete({state:url.searchParams.get('state')!,code:'x',client_id:'issued'}),/identity_mismatch/);
  assert.equal(store.get('oauth_credentials'),undefined);
  url=new URL(oauth.start().url);nonce=url.searchParams.get('nonce')!;scopes='openid';
  await assert.rejects(oauth.complete({state:url.searchParams.get('state')!,code:'x',client_id:'issued'}),/plan_permission_missing/);
  assert.equal(store.get('oauth_credentials'),undefined);
});
test('concurrent refresh uses one rotating token exchange and persists replacement',async t=>{
  let calls=0;
  const {oauth,store}=fixture(t,(async(_url,init)=>{calls++;const params=new URLSearchParams(String(init?.body));assert.equal(params.get('refresh_token'),'old-refresh');assert.equal(params.has('scope'),false);await new Promise(r=>setTimeout(r,20));return Response.json({...tokenResponse,access_token:'new-access',refresh_token:'new-refresh'});}) as typeof fetch);
  store.seal('oauth_credentials',{clientId:'issued',subject:'subject',accessToken:'old',refreshToken:'old-refresh',idToken:'id',scopes:tokenResponse.scope.split(' '),expiresAt:0});
  assert.deepEqual(await Promise.all([oauth.accessToken(),oauth.accessToken(),oauth.accessToken()]),['new-access','new-access','new-access']);
  assert.equal(calls,1);assert.equal((store.unseal<any>('oauth_credentials')).refreshToken,'new-refresh');
});
test('invalid refresh grant requires reauthorization without retry loop',async t=>{
  let calls=0;const {oauth,store}=fixture(t,(async()=>{calls++;return Response.json({error:'invalid_grant'},{status:400});}) as typeof fetch);
  store.seal('oauth_credentials',{clientId:'issued',subject:'subject',accessToken:'old',refreshToken:'old-refresh',scopes:tokenResponse.scope.split(' '),expiresAt:0});
  await assert.rejects(oauth.accessToken(),/reauthorization_required/);await assert.rejects(oauth.accessToken(),/reauthorization_required/);assert.equal(calls,1);
});
test('sign-out waits for token rotation and revokes the replacement refresh token',async t=>{
  let revoked='';
  const {oauth,store}=fixture(t,(async(url,init)=>{
    if(String(url).includes('openid-configuration'))return Response.json({issuer:'https://auth.openai.com',revocation_endpoint:'https://auth.openai.com/revoke'});
    if(String(url).endsWith('/revoke')){revoked=new URLSearchParams(String(init?.body)).get('token')!;return new Response(null,{status:200});}
    await new Promise(r=>setTimeout(r,20));return Response.json({...tokenResponse,refresh_token:'rotated-refresh'});
  }) as typeof fetch);
  store.seal('oauth_credentials',{clientId:'issued',subject:'subject',accessToken:'old',refreshToken:'old-refresh',scopes:tokenResponse.scope.split(' '),expiresAt:0});
  const refreshing=oauth.accessToken();const signingOut=oauth.disconnect();await refreshing;
  assert.equal((await signingOut).remoteRevoked,true);assert.equal(revoked,'rotated-refresh');assert.equal(store.get('oauth_credentials'),undefined);
  await assert.rejects(oauth.accessToken(),/reauthorization_required/);
});
