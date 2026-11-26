'use client';
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { inputText, outputText } from './audit-content';
import { parseInput, parseOutput, type Field } from './audit-structured';
const statusLabels:Record<string,string>={completed:'已完成',failed:'失败',rejected:'已拒绝',pending:'进行中',interrupted:'已中断'};
const format = (v: unknown) => v == null ? '—' : String(v);
const shellQuote=(value:string)=>`'${value.replace(/'/g,`'\\''`)}'`;
export function curlCommands(detail:Record<string,unknown>) {
  const method=String(detail.method??'POST').toUpperCase();
  const path=String(detail.path??'/v1/responses');
  const body=typeof detail.request_body==='string'?detail.request_body:'';
  let bodies=[body];
  if(body)try{const parsed=JSON.parse(body);if(Array.isArray(parsed))bodies=parsed.map(item=>JSON.stringify(item));}catch{}
  return bodies.map(item=>{
    const args=[`curl --fail-with-body -sS -X ${shellQuote(method)} "\${GATEWAY_URL:-http://localhost:8787}${path}"`,`  -H "Authorization: Bearer \${GATEWAY_API_KEY:-YOUR_GATEWAY_API_KEY}"`];
    if(detail.session_id)args.push(`  -H ${shellQuote(`session_id: ${String(detail.session_id)}`)}`);
    if(item)args.push('  -H "Content-Type: application/json"','  -H "Accept: text/event-stream"',`  --data-raw ${shellQuote(item)}`);
    else args.push('  -H "Accept: application/json"');
    return args.join(' \\\n');
  }).join('\n\n');
}
function Properties({fields,title}:{fields:Field[];title:string}) { return fields.length?<section className="audit-properties"><h3>{title}</h3><div className="table-wrap"><table><thead><tr><th>属性</th><th>值</th></tr></thead><tbody>{fields.map((f,i)=><tr key={i}><th scope="row">{f.label}</th><td><pre>{f.value}</pre></td></tr>)}</tbody></table></div></section>:null; }
function AuditTable({data,fallback}:{data:ReturnType<typeof parseInput>;fallback:string}) {
  const [expanded,setExpanded]=useState<number|null>(null);
  if(!data) return <pre className="audit-fallback">{fallback}</pre>;
  if(!data.blocks.length) return <p className="empty">没有可展示的内容项</p>;
  return <div className="table-wrap audit-table-wrap"><table className="audit-table"><thead><tr><th>类型</th><th>角色 / 状态</th><th>内容 / 参数</th><th>调用 ID</th><th>其他字段</th></tr></thead><tbody>{data.blocks.map((block,i)=>{
    const content=block.fields.filter(f=>/内容|参数|结果|摘要|text|audio|image|transcript/i.test(f.label));
    const call=block.fields.find(f=>f.label==='调用 ID');
    const others=block.fields.filter(f=>!content.includes(f)&&f!==call);
    const preview=content.map(f=>`${f.label}: ${f.value}`).join('\n')||block.fields.map(f=>`${f.label}: ${f.value}`).join('\n');
    const role=block.role??block.fields.find(f=>f.label==='status')?.value??'—';
    return <FragmentRow key={i} index={i} expanded={expanded===i} onToggle={()=>setExpanded(expanded===i?null:i)} type={block.type} role={role} preview={preview} callId={call?.value??'—'} other={others} fields={block.fields}/>;
  })}</tbody></table></div>;
}
function FragmentRow({index,expanded,onToggle,type,role,preview,callId,other,fields}:{index:number;expanded:boolean;onToggle:()=>void;type:string;role:string;preview:string;callId:string;other:Field[];fields:Field[]}) {
  const activate=(e:ReactKeyboardEvent<HTMLTableRowElement>)=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();onToggle();}};
  return <>
    <tr className="audit-data-row" tabIndex={0} aria-expanded={expanded} title="双击或按回车展开完整内容" onDoubleClick={onToggle} onKeyDown={activate}>
      <td><code>{type}</code></td><td>{role}</td><td className="audit-preview">{preview||'—'}</td><td><code>{callId}</code></td><td>{other.map(f=><span className="audit-other" key={f.label}><b>{f.label}：</b>{f.value}</span>)}</td>
    </tr>
    {expanded&&<tr className="audit-expanded"><td colSpan={5}><div><strong>{index+1}. {type} · 完整详情</strong><dl>{fields.map((f,i)=><div key={i}><dt>{f.label}</dt><dd><pre>{f.value}</pre></dd></div>)}</dl></div></td></tr>}
  </>;
}
export function RequestDrawer({id,detail,response,loading,error,onClose,onRetry,onCopyResponse}:{id:string;detail:Record<string,unknown>|null;response:string;loading:boolean;error:string;onClose:()=>void;onRetry:()=>void;onCopyResponse:()=>Promise<void>}) {
  const [tab,setTab] = useState('input');
  const [copyState,setCopyState]=useState('');
  const [showRequestDetail,setShowRequestDetail]=useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(()=>{
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow='hidden';
    dialog.current?.focus();
    const handle=(event:KeyboardEvent)=>{
      if(event.key==='Escape') onClose();
      if(event.key==='Tab') {
        const elements=Array.from(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input, select, [tabindex="0"]')??[]);
        const first=elements[0],last=elements[elements.length-1];
        if(event.shiftKey&&(document.activeElement===first||document.activeElement===dialog.current)){event.preventDefault();last?.focus();}
        else if(!event.shiftKey&&(document.activeElement===last||document.activeElement===dialog.current)){event.preventDefault();first?.focus();}
      }
    };
    document.addEventListener('keydown',handle);
    return ()=>{document.body.style.overflow=overflow;document.removeEventListener('keydown',handle);previous?.focus();};
  },[onClose]);
  return <div className="drawer-backdrop" onClick={onClose}><div ref={dialog} className="request-drawer" role="dialog" aria-modal="true" aria-labelledby="detail-title" tabIndex={-1} onClick={e=>e.stopPropagation()}>
    <div className="drawer-header"><div><span className="eyebrow">REQUEST INSPECTOR</span><h2 id="detail-title">请求详情</h2></div><div className="drawer-header-actions"><button className="secondary" disabled={!detail} aria-expanded={showRequestDetail} aria-controls="curl-request-detail" onClick={()=>setShowRequestDetail(value=>!value)}>{showRequestDetail?'收起请求详情':'查看请求详情'}</button><button className="secondary" onClick={onClose} aria-label="关闭请求详情">关闭 ×</button></div></div>
    <div className="drawer-id"><code>{id}</code><span className={'badge '+detail?.status}>{statusLabels[String(detail?.status)]??format(detail?.status??'加载中')}</span></div>
    {detail&&showRequestDetail&&<div className="curl-request-detail"><label htmlFor="curl-request-detail">curl 请求详情（可全选后手动复制）</label><textarea id="curl-request-detail" readOnly spellCheck={false} value={curlCommands(detail)} rows={12}/></div>}
    {detail&&<div className="detail-copy-actions"><button className="secondary" disabled={loading} onClick={async()=>{setCopyState('正在读取完整响应…');try{await onCopyResponse();setCopyState('完整响应已复制');}catch{setCopyState('复制失败，请检查浏览器剪贴板权限或重试');}}}>复制完整响应</button>{copyState&&<span role="status">{copyState}</span>}</div>}
    {detail&&<div className="detail-facts">{[['模型',detail.model],['HTTP',detail.http_status],['耗时',detail.duration_ms==null?null:`${detail.duration_ms} ms`],['首字节',detail.first_byte_ms==null?null:`${detail.first_byte_ms} ms`],['输入 Token',detail.input_tokens],['输出 Token',detail.output_tokens],['缓存 Token',detail.cached_tokens],['推理 Token',detail.reasoning_tokens]].map(([label,value])=><div key={String(label)}><span>{String(label)}</span><strong>{format(value)}</strong></div>)}</div>}
    <div className="detail-tabs" role="tablist" aria-label="请求详情" onKeyDown={e=>{const tabs=['input','output'];if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){e.preventDefault();const index=e.key==='Home'?0:e.key==='End'?1:(tabs.indexOf(tab)+(e.key==='ArrowRight'?1:tabs.length-1))%tabs.length;setTab(tabs[index]);document.getElementById(`tab-${tabs[index]}`)?.focus();}}}>{[['input','输入'],['output','输出']].map(([value,label])=><button key={value} role="tab" tabIndex={tab===value?0:-1} id={`tab-${value}`} aria-selected={tab===value} aria-controls="detail-content" onClick={()=>setTab(value)}>{label}</button>)}</div>
    <div className="drawer-body" id="detail-content" role="tabpanel" aria-labelledby={`tab-${tab}`} tabIndex={0} aria-busy={loading}>
      {response.includes('[预览已截断')&&<div className="notice" role="status">响应超过 1 MiB，仅展示部分内容。</div>}
      {loading&&<div className="notice" role="status">正在读取请求与响应内容…</div>}
      {error&&<div className="notice error" role="alert">读取失败：{error} <button className="secondary" onClick={onRetry}>重试</button></div>}
      {Boolean(detail?.error)&&<div className="notice error">{String(detail?.error)}</div>}
      {tab==='input'?<>
        {(()=>{const data=parseInput(detail?.request_body);return <><Properties fields={data?.fields??[]} title="请求属性"/><AuditTable data={data} fallback={inputText(detail?.request_body)||(loading?'正在加载…':'此请求没有正文')}/></>;})()}
      </>:<>
        {(()=>{const data=parseOutput(response);return <><Properties fields={data?.fields??[]} title="响应属性"/><AuditTable data={data} fallback={outputText(response)||(loading?'正在读取响应…':'尚无响应正文；请结合请求状态和错误信息查看。')}/></>;})()}
      </>}
      <p className="hint">curl 命令默认连接本机 8787 端口；换机器运行时，可通过 GATEWAY_URL 和 GATEWAY_API_KEY 指定网关地址与客户端密钥。双击表格行展开完整字段；响应预览最多读取 1 MiB，复制响应会读取完整内容。</p>
    </div>
  </div></div>;
}
