'use client';
import { useEffect, useRef, useState } from 'react';
import { inputText, outputText, pretty } from './audit-content';
import { parseInput, parseOutput, type Field } from './audit-structured';
const statusLabels:Record<string,string>={completed:'已完成',failed:'失败',rejected:'已拒绝',pending:'进行中',interrupted:'已中断'};
const format = (v: unknown) => v == null ? '—' : String(v);
function DataField({field}:{field:Field}) { return <div className="structured-field"><span>{field.label}</span>{field.long?<details><summary>内容较长，点击展开（{field.value.length} 字符）</summary><pre>{field.value}</pre></details>:<pre>{field.value}</pre>}</div>; }
function Structured({data,fallback}:{data:ReturnType<typeof parseInput>;fallback:string}) { return data?<div className="structured">{data.fields.length>0&&<div className="structured-fields">{data.fields.map((f,i)=><DataField key={i} field={f}/>)}</div>}{data.blocks.map((block,i)=><article className="structured-block" key={i}><h4>{block.title}</h4>{block.fields.map((f,j)=><DataField key={j} field={f}/>)}</article>)}{!data.fields.length&&!data.blocks.length&&<p>{fallback}</p>}</div>:<pre>{fallback}</pre>; }
export function RequestDrawer({id,detail,response,loading,error,onClose,onRetry}:{id:string;detail:Record<string,unknown>|null;response:string;loading:boolean;error:string;onClose:()=>void;onRetry:()=>void}) {
  const [tab,setTab] = useState('content');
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
    <div className="drawer-header"><div><span className="eyebrow">REQUEST INSPECTOR</span><h2 id="detail-title">请求详情</h2></div><button className="secondary" onClick={onClose} aria-label="关闭请求详情">关闭 ×</button></div>
    <div className="drawer-id"><code>{id}</code><span className={'badge '+detail?.status}>{statusLabels[String(detail?.status)]??format(detail?.status??'加载中')}</span></div>
    {detail&&<div className="detail-facts">{[['模型',detail.model],['HTTP',detail.http_status],['耗时',detail.duration_ms==null?null:`${detail.duration_ms} ms`],['首字节',detail.first_byte_ms==null?null:`${detail.first_byte_ms} ms`],['输入 Token',detail.input_tokens],['输出 Token',detail.output_tokens],['缓存 Token',detail.cached_tokens],['推理 Token',detail.reasoning_tokens]].map(([label,value])=><div key={String(label)}><span>{String(label)}</span><strong>{format(value)}</strong></div>)}</div>}
    <div className="detail-tabs" role="tablist" aria-label="详情内容" onKeyDown={e=>{const tabs=['content','raw','metadata'];if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){e.preventDefault();const index=e.key==='Home'?0:e.key==='End'?2:(tabs.indexOf(tab)+(e.key==='ArrowRight'?1:2))%3;setTab(tabs[index]);document.getElementById(`tab-${tabs[index]}`)?.focus();}}}>{[['content','输入与输出'],['raw','原始报文'],['metadata','元数据']].map(([value,label])=><button key={value} role="tab" tabIndex={tab===value?0:-1} id={`tab-${value}`} aria-selected={tab===value} aria-controls="detail-content" onClick={()=>setTab(value)}>{label}</button>)}</div>
    <div className="drawer-body" id="detail-content" role="tabpanel" aria-labelledby={`tab-${tab}`} tabIndex={0} aria-busy={loading}>
      {response.includes('[预览已截断')&&<div className="notice" role="status">响应超过 1 MiB，仅展示部分内容。</div>}
      {loading&&<div className="notice" role="status">正在读取请求与响应内容…</div>}
      {error&&<div className="notice error" role="alert">读取失败：{error} <button className="secondary" onClick={onRetry}>重试</button></div>}
      {Boolean(detail?.error)&&<div className="notice error">{String(detail?.error)}</div>}
      {tab==='metadata'?<pre>{detail?pretty({...detail,request_body:undefined}):'正在加载元数据…'}</pre>:<div className="io-grid"><section><div className="io-heading"><span className="io-dot input-dot"/><h3>输入 INPUT</h3></div>{tab==='raw'?<pre>{pretty(detail?.request_body)||(loading?'正在加载…':'此请求没有正文')}</pre>:<Structured data={parseInput(detail?.request_body)} fallback={inputText(detail?.request_body)||(loading?'正在加载…':'此请求没有正文')}/>} </section><section><div className="io-heading"><span className="io-dot output-dot"/><h3>输出 OUTPUT</h3></div>{tab==='raw'?<pre>{response||(loading?'正在读取响应…':'尚无响应正文；请结合请求状态和错误信息查看。')}</pre>:<Structured data={parseOutput(response)} fallback={outputText(response)||(loading?'正在读取响应…':'尚无响应正文；请结合请求状态和错误信息查看。')}/>} </section></div>}
      <p className="hint">响应预览最多读取 1 MiB；原始报文保留 SSE 事件。进行中的请求可关闭后重新打开以获取最新内容。</p>
    </div>
  </div></div>;
}
