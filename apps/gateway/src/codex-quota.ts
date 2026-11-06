import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { QuotaSnapshot, QuotaWindow } from './quota.js';

const object=(value:unknown):Record<string,unknown>|null=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:null;
const nonnegative=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;

export function normalizeAppServerQuota(value:unknown):QuotaSnapshot {
  const result=object(value), single=object(result?.rateLimits), byId=object(result?.rateLimitsByLimitId);
  const entries=byId?Object.entries(byId):single?[[String(single.limitId??'codex'),single] as [string,unknown]]:[];
  if(entries.length===0||entries.length>32)throw new Error('invalid_quota_payload');
  const window=(value:unknown):QuotaWindow|null=>{
    if(value==null)return null;
    const raw=object(value);if(!raw)throw new Error('invalid_quota_payload');
    const used=nonnegative(raw.usedPercent),minutes=nonnegative(raw.windowDurationMins),reset=nonnegative(raw.resetsAt);
    if(used!==null&&used>100)throw new Error('invalid_quota_payload');
    return {usedPercent:used,remainingPercent:used===null?null:100-used,windowSeconds:minutes===null?null:minutes*60,resetsAt:reset};
  };
  return {planType:typeof single?.planType==='string'?single.planType:null,buckets:entries.map(([id,value])=>{
    const raw=object(value);if(!raw||!id||id.length>100)throw new Error('invalid_quota_payload');
    return {id,name:typeof raw.limitName==='string'?raw.limitName:null,primary:window(raw.primary),secondary:window(raw.secondary)};
  })};
}

type Diagnostic=(event:Record<string,unknown>)=>void;
export async function queryCodexQuota(signal:AbortSignal,command='codex',diagnostic:Diagnostic=()=>{}):Promise<QuotaSnapshot> {
  const log=(event:string,details:Record<string,unknown>={})=>diagnostic({component:'codex_app_server',event,at:new Date().toISOString(),...details});
  log('spawn', {command});
  const child=spawn(command,['app-server'],{stdio:['pipe','pipe','ignore'],windowsHide:true});
  const lines=createInterface({input:child.stdout});
  let spawnError:Error|undefined;
  child.on('error',error=>{spawnError=error;log('process_error',{code:(error as NodeJS.ErrnoException).code??'unknown'});lines.close();});
  child.on('exit',(code,signalName)=>log('process_exit',{code,signal:signalName}));
  child.stdin.on('error',()=>lines.close());
  const abort=()=>{child.kill();lines.close();};
  signal.addEventListener('abort',abort,{once:true});
  const send=(message:unknown)=>child.stdin.write(JSON.stringify(message)+'\n');
  try {
    if(signal.aborted)throw signal.reason;
    send({method:'initialize',id:1,params:{clientInfo:{name:'chatgpt_gateway',title:'ChatGPT Gateway',version:'1.0.0'}}});log('request_sent',{method:'initialize'});
    for await(const line of lines) {
      if(signal.aborted)throw signal.reason;
      if(line.length>1024*1024)throw new Error('invalid_quota_payload');
      let message:any;try {message=JSON.parse(line);}catch{continue;}
      if(message.id===1) {
        if(message.error){const err=object(message.error);log('rpc_error',{method:'initialize',code:typeof err?.code==='number'?err.code:null,message:typeof err?.message==='string'?err.message.slice(0,300):null});throw new Error('codex_initialize_failed');}
        log('response_received',{method:'initialize'});
        // App Server uses a JSON-RPC notification here; sending `initialized`
        // as a request can leave the session in an invalid state.
        send({method:'notifications/initialized',params:{}});log('notification_sent',{method:'notifications/initialized'});
        send({method:'account/rateLimits/read',id:2});log('request_sent',{method:'account/rateLimits/read'});
      } else if(message.id===2) {
        if(message.error){const err=object(message.error);log('rpc_error',{method:'account/rateLimits/read',code:typeof err?.code==='number'?err.code:null,message:typeof err?.message==='string'?err.message.slice(0,300):null});throw new Error('codex_quota_unavailable');}
        log('response_received',{method:'account/rateLimits/read'});
        return normalizeAppServerQuota(message.result);
      }
      if(typeof message.method==='string')log('notification_received',{method:message.method.slice(0,100)});
    }
    if(signal.aborted)throw signal.reason;
    throw new Error(spawnError?'codex_not_installed':'codex_app_server_exited');
  } catch(error) {
    if(error instanceof Error&&error.message==='codex_quota_unavailable')throw error;
    log('query_error',{name:error instanceof Error?error.name:'unknown',code:error instanceof Error&&'code' in error?String(error.code).slice(0,80):null});
    throw error;
  } finally {
    signal.removeEventListener('abort',abort);
    lines.close();child.kill();
  }
}
