import { QuotaAnalyticsPanel, type QuotaAnalyticsRow } from './quota-analytics-panel';
type Window = {usedPercent:number|null;remainingPercent:number|null;windowSeconds:number|null;resetsAt:number|null};
type Bucket = {id:string;name:string|null;primary:Window|null;secondary:Window|null};
type Snapshot = {planType:string|null;buckets:Bucket[]};
export type QuotaCheck = {id:number;request_id:string;queued_at:string;checked_at:string|null;status:string;error:string|null;snapshot:Snapshot|null};
export type QuotaState = {enabled:boolean;source:string;pending:number;nextAllowedAt:number|null;lastAttempt:QuotaCheck|null;lastSuccess:QuotaCheck|null};
const date=(s:string)=>new Date(s).toLocaleString('zh-CN',{hour12:false});
const percent=(n:number|null|undefined)=>n==null?'—':`${n}%`;
function windows(bucket:Bucket|undefined,seconds:number) {return [bucket?.primary,bucket?.secondary].find(w=>w?.windowSeconds===seconds);}
export function QuotaPanel({state,history,analytics,clients,selectedClient,onClientChange}:{state:QuotaState|null;history:QuotaCheck[];analytics:QuotaAnalyticsRow[];clients:{id:string;name:string;kind:'codex'|'anthropic';revoked_at:string|null}[];selectedClient:string;onClientChange:(id:string)=>void}) {
  const snapshot=state?.lastSuccess?.snapshot;
  const buckets=snapshot?.buckets??[{id:'codex',name:null,primary:null,secondary:null}];
  const failed=state?.lastAttempt?.status==='failed';
  return <section className="panel" id="quota"><div className="section-head"><div><span className="eyebrow">ACCOUNT / QUOTA</span><h2>5 小时 / 7 天额度</h2></div><span className="badge">{state?.enabled?'请求后自动查询':'自动查询已关闭'}</span></div>
    <p>账号级用量快照，与单条请求的 Token 统计分别记录。额度百分比不累加，也不能归因到某一个客户端。</p>
    {failed&&<div className="notice error" role="status">最近查询失败：{state?.lastAttempt?.error}。{snapshot?'下方保留上次成功快照，不代表当前实时用量。':'当前没有可用快照；未将未知用量记为 0。'}{state?.source==='codex_app_server'?' 请检查网关容器中的 Codex 登录状态。':(['quota_http_401','quota_http_403'].includes(state?.lastAttempt?.error??'')?' 当前授权可能没有 Codex 用量接口权限，模型请求不受此查询错误影响。':'')}</div>}
    {state?.nextAllowedAt&&<p className="hint">查询被上游限流，最早恢复时间：{date(new Date(state.nextAllowedAt).toISOString())}</p>}
    {buckets.map(bucket=><div className="quota-bucket" key={bucket.id}><h3>{bucket.name??bucket.id}{snapshot?.planType?` · ${snapshot.planType}`:''}</h3><div className="metrics quota-metrics">{[[18000,'5 小时窗口'],[604800,'7 天窗口']].map(([seconds,label])=>{
      const w=windows(bucket,Number(seconds));return <article key={seconds}><span>{label}</span><strong>{percent(w?.usedPercent)} <small>已用</small></strong><div className="quota-track" aria-hidden="true"><div style={{width:`${Math.min(100,w?.usedPercent??0)}%`}}/></div><p>剩余 {percent(w?.remainingPercent)}</p><small>{w?.resetsAt!=null?`重置：${new Date(w.resetsAt*1000).toLocaleString('zh-CN',{hour12:false})}`:'重置时间未知'}</small></article>;
    })}</div>{[bucket.primary,bucket.secondary].filter(w=>w&&![18000,604800].includes(w.windowSeconds??0)).map((w,i)=><p className="hint" key={i}>其他窗口：{w!.windowSeconds??'未知'} 秒，已用 {percent(w!.usedPercent)}。未将此窗口误标为 5 小时或 7 天。</p>)}</div>)}
    <p className="hint">当前查询方式：{state?.source==='codex_app_server'?'Codex App Server':'ChatGPT 后端接口'} · 最近成功采样：{state?.lastSuccess?.checked_at?date(state.lastSuccess.checked_at):'尚无成功查询'} · 待查询：{state?.pending??0}。历史快照可能来自之前的查询方式；用量可能延迟更新，未返回的窗口仍显示“—”。</p>
    <details><summary>最近 {history.length} 次查询记录</summary><div className="table-wrap"><table><thead><tr><th>查询时间</th><th>关联请求</th><th>结果</th><th>5h 已用</th><th>7d 已用</th></tr></thead><tbody>{history.map(row=>{const bucket=row.snapshot?.buckets.find(b=>b.id==='codex');return <tr key={row.id}><td>{date(row.checked_at??row.queued_at)}</td><td><code title={row.request_id}>{row.request_id.slice(0,8)}</code></td><td>{row.error??row.status}</td><td>{percent(windows(bucket,18000)?.usedPercent)}</td><td>{percent(windows(bucket,604800)?.usedPercent)}</td></tr>;})}</tbody></table>{history.length===0&&<p className="empty">模型请求结束后会自动产生查询记录。</p>}</div></details>
    <div className="quota-filter"><label htmlFor="quota-client">统计方式 / 客户端密钥</label><select id="quota-client" value={selectedClient} onChange={e=>onClientChange(e.target.value)}><option value="">全部密钥</option>{clients.map(c=><option key={c.id} value={c.id}>{c.name} · {c.kind==='anthropic'?'Anthropic':'Codex'}{c.revoked_at?'（已撤销）':''}</option>)}</select></div>
    <QuotaAnalyticsPanel rows={analytics}/>
  </section>;
}
