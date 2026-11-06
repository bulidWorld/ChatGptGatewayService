// Requires a completed production build. Uses only loopback and temporary data.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { buildApp } from '../apps/gateway/dist/app.js';
const dataDir=mkdtempSync(join(tmpdir(),'gateway-smoke-'));
const adminKey=randomBytes(32).toString('hex');
const {app}=buildApp({dataDir,adminKey,encryptionKey:randomBytes(32).toString('hex'),host:'127.0.0.1',port:8787,quotaEnabled:false,upstream:'https://api.openai.com/v1',callback:'http://127.0.0.1:8787/auth/callback',timeoutMs:1000,maxConcurrent:1});
let child;
try {
  const backend=await app.listen({host:'127.0.0.1',port:0});
  child=spawn(process.execPath,[resolve('node_modules/next/dist/bin/next'),'start','--hostname','127.0.0.1','--port','0'],{
    cwd:resolve('apps/admin'),env:{...process.env,GATEWAY_INTERNAL_URL:backend,NEXT_TELEMETRY_DISABLED:'1'},stdio:['ignore','pipe','pipe']});
  let output='';
  child.stdout.on('data',x=>{output+=x.toString();});child.stderr.on('data',x=>{output+=x.toString();});
  let frontend;
  for(let i=0;i<100;i++){
    if(child.exitCode!==null)throw new Error('Next server failed to start');
    const match=output.match(/http:\/\/127\.0\.0\.1:(\d+)/);
    if(match){frontend=match[0];try{if((await fetch(frontend)).ok)break;}catch{}}
    await new Promise(r=>setTimeout(r,100));
  }
  assert.ok(frontend,'Next server did not become ready');
  const page=await fetch(frontend);assert.equal(page.status,200);assert.match(await page.text(),/管理员密钥/);
  assert.equal((await fetch(frontend+'/api/control/status')).status,401);
  const headers={authorization:'Bearer '+adminKey,'content-type':'application/json'};
  const status=await fetch(frontend+'/api/control/status',{headers});assert.equal(status.status,200);assert.equal((await status.json()).oauth.connected,false);
  const quota=await fetch(frontend+'/api/control/quota',{headers});assert.equal(quota.status,200);assert.equal((await quota.json()).enabled,false);
  const history=await fetch(frontend+'/api/control/quota/history?limit=20',{headers});assert.equal(history.status,200);assert.deepEqual(await history.json(),[]);
  const create=await fetch(frontend+'/api/control/clients',{method:'POST',headers:{...headers,origin:frontend},body:JSON.stringify({name:'smoke-client'})});
  assert.equal(create.status,200);const client=await create.json();assert.ok(client.key.startsWith('gw_'));
  const list=await fetch(frontend+'/api/control/clients',{headers});assert.equal((await list.json()).length,1);
  const forbidden=await fetch(frontend+'/api/control/clients',{method:'POST',headers:{...headers,origin:'https://evil.example'},body:'{"name":"bad"}'});assert.equal(forbidden.status,403);
  const revoked=await fetch(frontend+'/api/control/clients/'+client.id,{method:'DELETE',headers});assert.equal(revoked.status,200);
  assert.equal((await fetch(backend+'/v1/models',{headers:{authorization:'Bearer '+client.key}})).status,401);
  assert.equal((await fetch(frontend+'/api/control/oauth/callback',{headers})).status,404);
  console.log('Production smoke passed: login page, admin proxy auth, key creation/list/revocation, cross-origin rejection. No OpenAI calls made.');
} finally {
  if(child && child.exitCode===null){const exited=once(child,'exit');child.kill('SIGTERM');await exited;}
  await app.close();rmSync(dataDir,{recursive:true,force:true});
}
