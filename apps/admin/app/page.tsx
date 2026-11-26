'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { RequestDrawer } from './request-drawer';
import { QuotaPanel, type QuotaState, type QuotaCheck } from './quota-panel';
import type { QuotaAnalyticsRow } from './quota-analytics-panel';
type Client = {id:string;name:string;prefix:string;kind:'codex'|'anthropic';revoked_at:string|null};
type Row = {id:string;created_at:string;client:string;model:string;thread_id:string|null;project_path:string|null;status:string;http_status:number|null;duration_ms:number|null;input_tokens:number|null;output_tokens:number|null};
type Status = {oauth:{connected:boolean;needsLogin:boolean;email:string|null;inferenceVerifiedAt:string|null;pending:boolean};activeRequests:number};
const number=(value:unknown)=>typeof value==='number'?value.toLocaleString('zh-CN'):'—';
const time=(value:string)=>new Date(value).toLocaleString('zh-CN',{hour12:false});
const views = [{id:'overview',label:'概览看板',icon:'◫',description:'掌握网关运行状态、累计用量与近期请求。'},{id:'requests',label:'请求记录',icon:'≡',description:'按客户端与状态查找请求，查看完整输入与输出。'},{id:'quota',label:'账号额度',icon:'◴',description:'查看账号额度窗口、重置时间与采样记录。'},{id:'connection',label:'ChatGPT 授权',icon:'↗',description:'管理上游连接与账号授权状态。'},{id:'clients',label:'客户端密钥',icon:'⌘',description:'为不同应用创建独立密钥，管理接入权限。'}];
const labels:Record<string,string>={completed:'已完成',failed:'失败',rejected:'已拒绝',pending:'进行中',interrupted:'已中断'};
export default function Home() {
  const [view,setView]=useState('overview'),[filterStatus,setFilterStatus]=useState(''),[recent,setRecent]=useState<Row[]>([]),[updated,setUpdated]=useState('');
  const [detailId,setDetailId]=useState(''),[detailLoading,setDetailLoading]=useState(false),[detailError,setDetailError]=useState('');
  const inspection=useRef(0),refreshSequence=useRef(0);
  const closeDetail=useCallback(()=>{inspection.current++;setDetailId('');setDetail(null);setResponse('');},[]);
  useEffect(()=>{const sync=()=>{const id=location.hash.slice(1);setView(views.some(v=>v.id===id)?id:'overview');};sync();window.addEventListener('hashchange',sync);return()=>window.removeEventListener('hashchange',sync);},[]);
  useEffect(()=>{window.scrollTo(0,0);},[view]);
  const [key,setKey]=useState(''),[draft,setDraft]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [status,setStatus]=useState<Status|null>(null),[stats,setStats]=useState<Record<string,number|null>>({});
  const [clients,setClients]=useState<Client[]>([]),[rows,setRows]=useState<Row[]>([]),[offset,setOffset]=useState(0),[client,setClient]=useState(''),[quotaClient,setQuotaClient]=useState('');
  const [quota,setQuota]=useState<QuotaState|null>(null),[quotaHistory,setQuotaHistory]=useState<QuotaCheck[]>([]),[quotaAnalytics,setQuotaAnalytics]=useState<QuotaAnalyticsRow[]>([]);
  const [name,setName]=useState(''),[newKey,setNewKey]=useState(''),[keyKind,setKeyKind]=useState<'codex'|'anthropic'>('codex'),[message,setMessage]=useState('');
  const [detail,setDetail]=useState<Record<string,unknown>|null>(null),[response,setResponse]=useState('');
  async function api(path:string, method='GET', body?:unknown, credential=key) {
    const res=await fetch('/api/control/'+path,{method,headers:{authorization:'Bearer '+credential,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),cache:'no-store'});
    const data=await res.json();if(!res.ok) throw new Error(data.error?.code??`HTTP ${res.status}`);return data;
  }
  async function refresh(credential=key) {
    const sequence=++refreshSequence.current;
    const requestPage=api(`requests?limit=30&offset=${offset}&client=${encodeURIComponent(client)}&status=${filterStatus}`,'GET',undefined,credential);
    const [s,t,c,r,q,h,a,latest]=await Promise.all([api('status','GET',undefined,credential),api('stats','GET',undefined,credential),api('clients','GET',undefined,credential),requestPage,api('quota','GET',undefined,credential),api('quota/history?limit=20','GET',undefined,credential),api(`quota/analytics${quotaClient?'?client='+encodeURIComponent(quotaClient):''}`,'GET',undefined,credential),offset===0&&!client&&!filterStatus?requestPage:api('requests?limit=30','GET',undefined,credential)]);
    if(sequence!==refreshSequence.current)return;
    setStatus(s);setStats(t);setClients(c);setRows(r);setQuota(q);setQuotaHistory(h);setQuotaAnalytics(a);setRecent(latest);setUpdated(time(new Date().toISOString()));
  }
  async function run(action:()=>Promise<void>) {setBusy(true);setError('');try{await action();}catch(e){setError(e instanceof Error?e.message:'操作失败');}finally{setBusy(false);}}
  useEffect(()=>{if(key) void run(()=>refresh());},[key,offset,client,filterStatus,quotaClient]); // Explicit refresh avoids interrupting audit review.
  async function inspect(id:string) {
    const sequence=++inspection.current;
    setDetailId(id);setDetail(null);setResponse('');setDetailLoading(true);setDetailError('');
    try {
      const record=await api('requests/'+id);
      if(sequence!==inspection.current)return;
      setDetail(record);
      let after=-1,bytes=0,preview='';const decoder=new TextDecoder();
      do {
        const page=await api(`requests/${id}/chunks?after=${after}`);
        if(sequence!==inspection.current)return;
        for(const c of page.chunks){
          const chunk=Uint8Array.from(atob(c.base64),(x:string)=>x.charCodeAt(0));
          const remaining=1024*1024-bytes;
          preview+=decoder.decode(chunk.subarray(0,remaining),{stream:true});bytes+=chunk.length;
          if(bytes>=1024*1024)break;
        }
        if(bytes>=1024*1024){preview+=decoder.decode()+'\n\n[预览已截断；完整数据可通过分页 chunks API 读取]';break;}
        if(page.next===null){preview+=decoder.decode();break;}after=page.next;
      }while(true);
      setResponse(preview);
    }catch(e){if(sequence===inspection.current)setDetailError(e instanceof Error?e.message:'加载失败');}
    finally{if(sequence===inspection.current)setDetailLoading(false);}
  }
  async function copyFullResponse(id:string) {
    let after=-1;const decoder=new TextDecoder();let value='';
    do {
      const page=await api(`requests/${id}/chunks?after=${after}`);
      for(const c of page.chunks)value+=decoder.decode(Uint8Array.from(atob(c.base64),(x:string)=>x.charCodeAt(0)),{stream:true});
      if(page.next===null){value+=decoder.decode();break;}after=page.next;
    }while(true);
    await navigator.clipboard.writeText(value);
  }
  if(!key) return <main className="login"><div className="mark">CG</div><span className="eyebrow">CODEX GATEWAY</span><h1>你的请求，<br/>清晰可见。</h1><p>管理授权、连接客户端，查看每一次模型请求。</p><form onSubmit={e=>{e.preventDefault();void run(async()=>{await api('status','GET',undefined,draft);setKey(draft);setDraft('');});}}><label htmlFor="admin-key">管理员密钥</label><input id="admin-key" type="password" autoComplete="off" value={draft} onChange={e=>setDraft(e.target.value)} required placeholder="填写 .env 中的 GATEWAY_ADMIN_KEY"/><button disabled={busy}>进入控制台 →</button></form><small>密钥仅保留在当前页面内存中，刷新页面后需重新输入。</small>{error&&<p role="alert" className="error">{error}</p>}</main>;
  function logout(){refreshSequence.current++;setKey('');setNewKey('');closeDetail();setError('');setMessage('');}
  const currentView=views.find(v=>v.id===view)!;
  const connected=status?.oauth.connected&&!status.oauth.needsLogin;
  const completed=stats.completed??0,requests=stats.requests??0;
  const successRate=requests?`${(completed/requests*100).toFixed(1)}%`:'—';
  const modelCounts=recent.reduce<Record<string,number>>((acc,row)=>{const name=row.model??'未指定模型';acc[name]=(acc[name]??0)+1;return acc;},Object.create(null));
  function requestTable(records:Row[],compact=false) {
    return <div className="table-wrap"><table><thead><tr><th>请求时间 / 客户端</th><th>模型</th><th>状态 / HTTP</th><th>输入 Token</th><th>输出 Token</th><th>耗时</th><th>内容</th></tr></thead><tbody>{records.map(r=><tr key={r.id}><td><span className="request-time">{time(r.created_at)}</span><small>{r.client??'未知客户端'}</small></td><td><code className="model-name">{r.model??'—'}</code></td><td><span className={'badge '+r.status}>{labels[r.status]??r.status}</span><small>HTTP {r.http_status??'—'}</small></td><td className="numeric">{number(r.input_tokens)}</td><td className="numeric">{number(r.output_tokens)}</td><td className="numeric">{r.duration_ms===null?'—':r.duration_ms.toLocaleString()+' ms'}</td><td><button className="ghost detail-button" aria-label={`查看 ${r.id} 的输入输出`} onClick={()=>void inspect(r.id)}>输入 / 输出 ↗</button></td></tr>)}</tbody></table>{!records.length&&<div className="empty"><span className="empty-symbol">≡</span><strong>{compact?'还没有请求记录':'没有符合条件的请求'}</strong><p>{compact?'客户端通过网关发送请求后，即可在这里查看运行情况。':'尝试调整筛选条件，或在客户端发送新的请求。'}</p></div>}</div>;
  }
  function groupedRequests(records:Row[]) {
    const projects=new Map<string,Map<string,Row[]>>();
    for(const row of records){
      const project=row.project_path??'未识别项目';
      const session=row.thread_id??`未识别 Session · ${row.id.slice(0,8)}`;
      if(!projects.has(project))projects.set(project,new Map());
      const sessions=projects.get(project)!;
      sessions.set(session,[...(sessions.get(session)??[]),row]);
    }
    return <div className="request-groups">{[...projects].map(([project,sessions],pi)=><details className="project-group" key={project} open={pi===0}><summary><strong>{project}</strong><span>{[...sessions.values()].reduce((n,rows)=>n+rows.length,0)} 条请求 · {sessions.size} 个 Session</span></summary><div className="session-groups">{[...sessions].map(([session,items],si)=><details className="session-group" key={session} open={pi===0&&si===0}><summary><code title={session}>{session}</code><span>{items.length} 条请求 · 最近 {time(items[0].created_at)}</span></summary>{requestTable(items)}</details>)}</div></details>)}{!records.length&&<p className="empty">没有符合条件的请求</p>}</div>;
  }
  return <div className="shell"><aside className="sidebar"><div className="brand"><div className="mark small">CG</div><div><strong>Codex Gateway</strong><small>网关管理控制台</small></div></div><p className="eyebrow">WORKSPACE</p><nav aria-label="主导航">{views.map(v=><a key={v.id} href={'#'+v.id} className={view===v.id?'active':''} aria-current={view===v.id?'page':undefined}><span aria-hidden="true">{v.icon}</span>{v.label}{v.id==='requests'&&status?.activeRequests? <span className="nav-count">{status.activeRequests}</span>:null}</a>)}</nav><div className="aside-bottom"><div className="sidebar-status"><i className={connected?'online':''}/>{connected?'上游已连接':'上游未就绪'}</div><span>HTTP / SSE · 个人自托管</span><button className="ghost" onClick={logout}>退出控制台 ↗</button></div></aside>
    <main className="dashboard"><div className="topbar"><span>工作空间 <span className="breadcrumb">/ {currentView.label}</span></span><div className="topbar-actions"><span className="topbar-status"><i className={connected?'online':''}/>{connected?'已授权':'待授权'}</span><button className="ghost mobile-logout" onClick={logout}>退出</button></div></div>
    <header><div><span className="eyebrow">GATEWAY / {view.toUpperCase()}</span><h1>{currentView.label}</h1><p>{currentView.description}</p></div><div className="refresh-control">{updated&&<small>更新于 {updated}</small>}<button className="secondary" disabled={busy} onClick={()=>void run(()=>refresh())}>{busy?'处理中…':'↻ 刷新数据'}</button></div></header>
    {error&&<div className="notice error" role="alert">操作未完成：{error}</div>}{message&&<div className="notice" role="status">{message}<button className="ghost" aria-label="关闭提示" onClick={()=>setMessage('')}>×</button></div>}
    {view==='overview'&&<>
      <section className="metrics" aria-label="累计模型请求统计">{[['累计模型请求',stats.requests,'全部 Responses / Chat Completions 请求'],['请求完成率',successRate,'已完成请求 / 累计模型请求'],['输入 Token',stats.input_tokens,'上游返回的实际输入用量'],['输出 Token',stats.output_tokens,'上游返回的实际输出用量']].map(([label,value,note])=><article key={String(label)}><span>{label}</span><strong>{typeof value==='string'?value:number(value)}</strong><small>{note}</small></article>)}</section>
      <div className="overview-grid"><section className="panel health-panel"><div className="section-head"><div><span className="eyebrow">LIVE STATUS</span><h2>运行状态</h2></div><span className={'badge '+(connected?'completed':'failed')}>{connected?'上游已连接':'需要授权'}</span></div><div className="health-account"><div className="account-avatar">{(status?.oauth.email??'C').slice(0,1).toUpperCase()}</div><div><strong>{status?.oauth.email??'尚未连接 ChatGPT'}</strong><small>{status?.oauth.inferenceVerifiedAt?'真实推理已验证':'等待真实推理验证'}</small></div></div><div className="health-facts"><div><strong>{number(status?.activeRequests)}</strong><span>当前并发</span></div><div><strong>{clients.filter(c=>!c.revoked_at).length}</strong><span>有效客户端</span></div><div><strong>{number(stats.unknown_usage)}</strong><span>用量未知请求</span></div></div><a className="text-link" href="#connection">管理账号授权 →</a></section>
      <section className="panel"><div className="section-head"><div><span className="eyebrow">MODEL DISTRIBUTION</span><h2>近期模型分布</h2></div><span className="badge">最近 {recent.length} 条请求</span></div><div className="model-distribution">{Object.entries(modelCounts).sort((a,b)=>b[1]-a[1]).map(([model,count])=><div key={model}><div className="distribution-label"><code>{model}</code><span>{count} 次</span></div><div className="distribution-track"><div style={{width:`${count/recent.length*100}%`}}/></div></div>)}{!recent.length&&<p className="empty">请求产生后展示模型分布</p>}</div><p className="hint">包含最近请求中的所有接口；不受请求页筛选影响。</p></section></div>
      <section className="panel recent-panel"><div className="section-head"><div><span className="eyebrow">RECENT ACTIVITY</span><h2>最近请求</h2></div><a href="#requests" className="text-link">查看全部记录 →</a></div>{requestTable(recent.slice(0,6),true)}</section>
      <p className="hint">看板累计统计仅包含模型请求。Token 未返回时显示“—”，缓存和推理 Token 已包含在相应输入 / 输出中。</p>
    </>}
    {view==='quota'&&<QuotaPanel state={quota} history={quotaHistory} analytics={quotaAnalytics} clients={clients} selectedClient={quotaClient} onClientChange={setQuotaClient}/>}
    {view==='connection'&&<>
    <section className="panel" id="connection"><div className="section-head"><div><span className="eyebrow">01 / CONNECTION</span><h2>ChatGPT 授权</h2></div><span className={`badge ${status?.oauth.connected&&!status.oauth.needsLogin?'completed':''}`}>{status?.oauth.needsLogin?'需要重新授权':status?.oauth.connected?'已授权':'未授权'}</span></div><p>{status?.oauth.email??'连接你的 ChatGPT 账号，凭证由网关保存和刷新。'}</p><div className="connection-info"><span>真实推理验证</span><strong>{status?.oauth.inferenceVerifiedAt?time(status.oauth.inferenceVerifiedAt):'尚未验证'}</strong><span>当前并发请求</span><strong>{status?.activeRequests??0}</strong></div><p>在运行浏览器的电脑上执行 <code>./remote_auth.sh</code>，完成本机 ChatGPT 授权后，脚本会通过 SSH 将凭证导入服务器。无需修改回调地址，也无需 SSH 隧道。</p><p className="hint">导入时会短暂停止网关，完成后由服务器独占令牌刷新。首次使用请先部署新版本，并在本机安装 Node.js 24 和项目依赖。</p><div className="actions">{status?.oauth.connected&&<button className="secondary" disabled={busy} onClick={()=>{if(window.confirm('断开 ChatGPT 授权会中止当前模型请求，是否继续？')) void run(async()=>{const r=await api('oauth/disconnect','POST',{});setMessage(r.remoteRevoked?'授权已断开。':'本地凭证已清除，但远端撤销未确认；请到 ChatGPT 设置中断开此应用。');await refresh();});}}>断开授权</button>}</div></section>
    </>}
    {view==='clients'&&<>
    <section className="panel" id="clients"><div className="section-head"><div><span className="eyebrow">02 / ACCESS</span><h2>客户端密钥</h2></div></div><form className="inline" onSubmit={e=>{e.preventDefault();void run(async()=>{const c=await api('clients','POST',{name,kind:keyKind});setNewKey(c.key);setName('');await refresh();});}}><label className="sr-only" htmlFor="client-name">客户端名称</label><input id="client-name" maxLength={80} required value={name} onChange={e=>setName(e.target.value)} placeholder="例如：办公室 VS Code"/><label className="sr-only" htmlFor="client-kind">密钥类型</label><select id="client-kind" value={keyKind} onChange={e=>setKeyKind(e.target.value as 'codex'|'anthropic')}><option value="codex">Codex</option><option value="anthropic">Anthropic</option></select><button disabled={busy}>创建密钥</button></form>{newKey&&<div className="secret"><strong>请保存，此密钥仅显示这一次。</strong><code>{newKey}</code><button className="secondary" onClick={()=>setNewKey('')}>已保存，隐藏</button></div>}<div className="client-list">{clients.length===0?<p className="empty">还没有客户端。创建密钥后，将其配置到对应客户端。</p>:clients.map(c=><div key={c.id}><span><strong>{c.name}</strong><small>{c.kind==='anthropic'?'Anthropic':'Codex'} · </small><code>{c.prefix}…</code></span><span>{c.revoked_at?'已撤销':<button className="ghost danger" disabled={busy} onClick={()=>{if(window.confirm(`撤销「${c.name}」的密钥？`))void run(async()=>{await api('clients/'+c.id,'DELETE');await refresh();});}}>撤销</button>}</span></div>)}</div></section>
    </>}
    {view==='requests'&&<section className="panel requests-panel"><div className="section-head"><div><h2>请求日志</h2><p className="hint">输入输出内容可在右侧详情中查看；列表用量单位为 Token。</p></div><span className="badge">每页 30 条</span></div><div className="request-filters"><label>客户端<select value={client} onChange={e=>{setClient(e.target.value);setOffset(0);}}><option value="">全部客户端</option>{clients.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label><label>请求状态<select value={filterStatus} onChange={e=>{setFilterStatus(e.target.value);setOffset(0);}}><option value="">全部状态</option>{Object.entries(labels).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>{(client||filterStatus)&&<button className="ghost" onClick={()=>{setClient('');setFilterStatus('');setOffset(0);}}>重置筛选</button>}<span className="filter-summary">本页 {rows.length} 条记录 · 按项目和 Session 分组</span></div><div aria-busy={busy}>{groupedRequests(rows)}</div><div className="pagination"><span>第 {offset/30+1} 页</span><button className="secondary" disabled={busy||offset===0} onClick={()=>setOffset(Math.max(0,offset-30))}>← 上一页</button><button className="secondary" disabled={busy||rows.length<30} onClick={()=>setOffset(offset+30)}>下一页 →</button></div></section>}
    <footer>Codex Gateway · 个人自托管服务</footer></main>
    {detailId&&<RequestDrawer key={detailId} id={detailId} detail={detail} response={response} loading={detailLoading} error={detailError} onClose={closeDetail} onRetry={()=>void inspect(detailId)} onCopyResponse={()=>copyFullResponse(detailId)}/>}
  </div>;
}
