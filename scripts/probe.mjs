const key=process.env.CODEX_GATEWAY_API_KEY,model=process.env.GATEWAY_MODEL;
if(!key||!model)throw new Error('Set CODEX_GATEWAY_API_KEY and GATEWAY_MODEL locally first.');
const base=process.env.GATEWAY_URL??'http://127.0.0.1:8787/v1';
const res=await fetch(base+'/responses',{method:'POST',headers:{authorization:`Bearer ${key}`,'content-type':'application/json'},body:JSON.stringify({model,input:[{role:'user',content:'Reply with OK.'}],stream:true,store:false}),signal:AbortSignal.timeout(120000)});
console.log('HTTP',res.status,'Gateway request:',res.headers.get('x-gateway-request-id'));
for await(const chunk of res.body??[])process.stdout.write(chunk);
if(!res.ok)process.exitCode=1;
