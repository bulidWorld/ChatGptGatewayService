import { Store, hashKey } from './store.js';
import type { AuthProvider } from './oauth.js';
import { queryCodexQuota } from './codex-quota.js';

// Compatibility endpoint used by the official Codex backend client. SIWC access
// to this ChatGPT endpoint must be verified separately from Responses access.
export const QUOTA_ENDPOINT = 'https://chatgpt.com/backend-api/wham/usage';
export interface QuotaWindow { usedPercent:number|null; remainingPercent:number|null; windowSeconds:number|null; resetsAt:number|null; }
export interface QuotaBucket { id:string; name:string|null; primary:QuotaWindow|null; secondary:QuotaWindow|null; }
export interface QuotaSnapshot { planType:string|null; buckets:QuotaBucket[]; }
const object=(x:unknown):Record<string,unknown>|null=>x!==null&&typeof x==='object'&&!Array.isArray(x)?x as Record<string,unknown>:null;
const nonnegative=(x:unknown)=>typeof x==='number'&&Number.isFinite(x)&&x>=0?x:null;
function window(value:unknown):QuotaWindow|null {
  if(value==null)return null;
  const raw=object(value);if(!raw)throw new Error('invalid_quota_payload');
  const used=nonnegative(raw.used_percent),seconds=nonnegative(raw.limit_window_seconds),reset=nonnegative(raw.reset_at);
  return {usedPercent:used,remainingPercent:used===null?null:Math.max(0,100-used),windowSeconds:seconds,resetsAt:reset};
}
export function normalizeQuota(value:unknown):QuotaSnapshot {
  const raw=object(value);
  if(!raw||!Object.hasOwn(raw,'rate_limit'))throw new Error('invalid_quota_payload');
  const bucket=(id:string,name:string|null,limits:unknown):QuotaBucket=>{
    if(limits!=null&&!object(limits))throw new Error('invalid_quota_payload');
    const v=object(limits);return {id,name,primary:window(v?.primary_window),secondary:window(v?.secondary_window)};
  };
  const buckets=[bucket('codex',null,raw.rate_limit)];
  if(raw.additional_rate_limits!=null) {
    if(!Array.isArray(raw.additional_rate_limits))throw new Error('invalid_quota_payload');
    for(const value of raw.additional_rate_limits) {
      const extra=object(value);if(!extra||typeof extra.metered_feature!=='string')throw new Error('invalid_quota_payload');
      buckets.push(bucket(extra.metered_feature,typeof extra.limit_name==='string'?extra.limit_name:null,extra.rate_limit));
    }
  }
  return {planType:typeof raw.plan_type==='string'?raw.plan_type:null,buckets};
}
interface Job {id:number;request_id:string;identity:string;}
export class QuotaHook {
  private running?:Promise<void>;private controller?:AbortController;private closed=false;private paused=false;private wake?:ReturnType<typeof setTimeout>;
  private nextAllowedAt=0;
  constructor(private store:Store,private auth:AuthProvider,private enabled:boolean,private timeoutMs=5000,private http:typeof fetch=fetch,
    private source:'app_server'|'backend'='backend',private codexQuery:typeof queryCodexQuota=queryCodexQuota,
    private diagnostic:(event:Record<string,unknown>)=>void=()=>{}) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS quota_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL UNIQUE REFERENCES requests(id),
      identity TEXT NOT NULL, queued_at TEXT NOT NULL, started_at TEXT, checked_at TEXT,
      status TEXT NOT NULL, http_status INTEGER, error TEXT, snapshot_json TEXT);
      CREATE INDEX IF NOT EXISTS quota_identity_id ON quota_checks(identity,id DESC);`);
    store.db.prepare("UPDATE quota_checks SET status='failed',error='gateway_restarted',checked_at=? WHERE status='fetching'").run(new Date().toISOString());
    this.nextAllowedAt=store.get<number>('quota_next_allowed_at')??0;
    queueMicrotask(()=>this.kick());
  }
  private identity() {
    const registration=this.store.get<{clientId:string;subject:string}>('registration');
    return registration?hashKey(JSON.stringify([registration.clientId,registration.subject])):'unregistered';
  }
  enqueue(requestId:string) {
    if(!this.enabled||this.closed||this.paused)return;
    this.store.db.prepare("INSERT OR IGNORE INTO quota_checks(request_id,identity,queued_at,status) VALUES (?,?,?,'pending')").run(requestId,this.identity(),new Date().toISOString());
    this.kick();
  }
  private kick() {
    if(!this.enabled||this.closed||this.paused||this.running||this.wake)return;
    let failed=false;
    this.running=this.drain().catch(()=>{
      // Storage or programming failures must not become an unhandled rejection
      // in the model transport. No exception text or credentials enter logs.
      failed=true;console.error('quota_hook_worker_failed');
    }).finally(()=>{this.running=undefined;
      if(!failed&&!this.closed&&!this.paused&&!this.wake&&this.store.db.prepare("SELECT 1 FROM quota_checks WHERE status='pending' LIMIT 1").get())this.kick();
    });
  }
  private async drain() {
    while(!this.closed&&!this.paused) {
      const job=this.store.db.prepare("SELECT id,request_id,identity FROM quota_checks WHERE status='pending' ORDER BY id LIMIT 1").get() as Job|undefined;
      if(!job)return;
      const delay=this.nextAllowedAt-Date.now();
      if(delay>0){this.wake=setTimeout(()=>{this.wake=undefined;this.kick();},Math.min(delay,2147483647));this.wake.unref();return;}
      if(job.identity!==this.identity()){this.finish(job,'cancelled',null,'authorization_changed',null);continue;}
      this.store.db.prepare("UPDATE quota_checks SET status='fetching',started_at=? WHERE id=?").run(new Date().toISOString(),job.id);
      await this.check(job);
    }
  }
  private finish(job:Job,status:string,httpStatus:number|null,error:string|null,snapshot:QuotaSnapshot|null) {
    this.store.db.prepare('UPDATE quota_checks SET status=?,http_status=?,error=?,snapshot_json=?,checked_at=? WHERE id=?').run(status,httpStatus,error,snapshot?JSON.stringify(snapshot):null,new Date().toISOString(),job.id);
  }
  private async check(job:Job) {
    const controller=new AbortController();this.controller=controller;
    let timedOut=false,httpStatus:number|null=null;
    const timer=setTimeout(()=>{timedOut=true;controller.abort();},this.timeoutMs);timer.unref();
    let onAbort:()=>void=()=>{};
    const aborted=new Promise<never>((_,reject)=>{onAbort=()=>reject(new Error('quota_cancelled'));controller.signal.addEventListener('abort',onAbort,{once:true});});
    try {
      this.diagnostic({component:'quota',event:'query_started',at:new Date().toISOString(),requestId:job.request_id,source:this.source});
      const query=async()=>{
        const token=await this.auth.accessToken();controller.signal.throwIfAborted();
        const response=await this.http(QUOTA_ENDPOINT,{method:'GET',headers:{authorization:`Bearer ${token}`,accept:'application/json'},redirect:'error',signal:controller.signal});
        controller.signal.throwIfAborted();
        httpStatus=response.status;
        if(response.status===429){
          const retry=response.headers.get('retry-after');
          const seconds=retry?.trim()?Number(retry):NaN;
          const until=Number.isFinite(seconds)?Date.now()+Math.max(0,seconds)*1000:Date.parse(retry??'');
          this.nextAllowedAt=Number.isFinite(until)?Math.max(Date.now()+1000,until):Date.now()+60000;
          this.store.put('quota_next_allowed_at',this.nextAllowedAt);
        }
        if(!response.ok){await response.body?.cancel();throw new Error(`quota_http_${response.status}`);}
        // Never persist arbitrary error pages or unbounded response data.
        let size=0;const chunks:Uint8Array[]=[];
        if(response.body)for await(const chunk of response.body){size+=chunk.length;if(size>1024*1024)throw new Error('quota_payload_too_large');chunks.push(chunk);}
        return normalizeQuota(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      };
      const snapshot=await Promise.race([this.source==='app_server'?this.codexQuery(controller.signal,'codex',event=>this.diagnostic({...event,requestId:job.request_id})):query(),aborted]);
      if(controller.signal.aborted||job.identity!==this.identity())throw new Error('quota_cancelled');
      this.finish(job,'succeeded',httpStatus,null,snapshot);this.diagnostic({component:'quota',event:'query_succeeded',at:new Date().toISOString(),requestId:job.request_id,source:this.source});
    } catch (cause) {
      const cancelled=controller.signal.aborted&&!timedOut;
      const codexError=cause instanceof Error&&['codex_not_installed','codex_app_server_exited','codex_initialize_failed','codex_quota_unavailable','invalid_quota_payload'].includes(cause.message)?cause.message:null;
      const error=cancelled?'cancelled':timedOut?'query_timeout':httpStatus!==null&&httpStatus>=400?`quota_http_${httpStatus}`:httpStatus===200?'invalid_quota_payload':codexError??'quota_query_failed';
      this.finish(job,cancelled?'cancelled':'failed',httpStatus,error,null);
      this.diagnostic({component:'quota',event:'query_failed',at:new Date().toISOString(),requestId:job.request_id,source:this.source,error,timedOut,cancelled,httpStatus,cause:cause instanceof Error?cause.message.slice(0,300):'unknown'});
    } finally {clearTimeout(timer);controller.signal.removeEventListener('abort',onAbort);this.controller=undefined;}
  }
  private decode(row:any) {if(!row)return null;const {snapshot_json,identity,...rest}=row;return {...rest,snapshot:snapshot_json?JSON.parse(snapshot_json):null};}
  status() {
    const identity=this.identity();
    const last=this.store.db.prepare('SELECT * FROM quota_checks WHERE identity=? AND checked_at IS NOT NULL ORDER BY id DESC LIMIT 1').get(identity);
    const good=this.store.db.prepare("SELECT * FROM quota_checks WHERE identity=? AND status='succeeded' ORDER BY id DESC LIMIT 1").get(identity);
    const pending=this.store.db.prepare("SELECT COUNT(*) AS count FROM quota_checks WHERE identity=? AND status IN ('pending','fetching')").get(identity)!.count;
    return {enabled:this.enabled,source:this.source==='app_server'?'codex_app_server':QUOTA_ENDPOINT,pending,lastAttempt:this.decode(last),lastSuccess:this.decode(good),nextAllowedAt:this.nextAllowedAt>Date.now()?this.nextAllowedAt:null};
  }
  history(limit:number,offset:number) {return this.store.db.prepare('SELECT * FROM quota_checks WHERE identity=? ORDER BY id DESC LIMIT ? OFFSET ?').all(this.identity(),limit,offset).map(row=>this.decode(row));}
  resume() {this.paused=false;this.kick();}
  async cancelPending() {
    this.paused=true;
    clearTimeout(this.wake);this.wake=undefined;
    this.store.db.prepare("UPDATE quota_checks SET status='cancelled',error='authorization_disconnected',checked_at=? WHERE status='pending'").run(new Date().toISOString());
    this.controller?.abort();await this.running;
  }
  async close() {this.closed=true;clearTimeout(this.wake);this.wake=undefined;this.controller?.abort();await this.running;}
}
