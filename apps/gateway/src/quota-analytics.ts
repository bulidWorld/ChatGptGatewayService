export type QuotaRow = {id:string;client_id:string;created_at:string;model:string|null;request_body?:string|null;reasoning_effort?:string|null;status:string;checked_at:string|null;snapshot_json:string|null};
type Point = {id:string;clientId:string;at:number;model:string;effort:string;delta:Record<string,number|null>};
type Summary = {requests:number;observed:number;average5h:number|null;average7d:number|null};
const WINDOWS:Record<string,number> = {'5h':18000,'7d':604800};
function effort(body:string|null):string {
  try {const value=JSON.parse(body??'{}');return String(value?.reasoning?.effort??'未指定');} catch {return '未指定';}
}
function windows(raw:string|null):Record<string,{used:number;reset:number|null}> {
  try {
    const buckets=JSON.parse(raw??'{}').buckets;
    const bucket=buckets?.find((b:any)=>b.id==='codex');
    const result:Record<string,{used:number;reset:number|null}>={};
    for(const [name,seconds] of Object.entries(WINDOWS)) {
      const w=[bucket?.primary,bucket?.secondary].find(v=>v?.windowSeconds===seconds);
      if(typeof w?.usedPercent==='number')result[name]={used:w.usedPercent,reset:typeof w.resetsAt==='number'?w.resetsAt:null};
    }
    return result;
  } catch {return {};}
}
function summarize(points:Point[]):Summary {
  const avg=(key:string)=>{const values=points.map(p=>p.delta[key]).filter((v):v is number=>v!==null&&v!==undefined);return values.length?Math.round(values.reduce((a,b)=>a+b,0)/values.length*1000)/1000:null;};
  return {requests:points.length,observed:points.filter(p=>Object.values(p.delta).some(v=>v!==null)).length,average5h:avg('5h'),average7d:avg('7d')};
}
export function quotaAnalytics(rows:QuotaRow[],now=Date.now(),clientId='') {
  const ordered=[...rows].sort((a,b)=>a.created_at.localeCompare(b.created_at));
  const points:Point[]=[];
  let previous:Record<string,{used:number;reset:number|null}>|null=null;
  let previousClient='';
  let pending:Point[]=[];
  let contaminated=false;
  for(const row of ordered) {
    if(row.status!=='completed'){contaminated=true;continue;}
    const point:Point={id:row.id,clientId:row.client_id,at:Date.parse(row.created_at),model:row.model??'未指定',effort:row.reasoning_effort??effort(row.request_body??null),delta:{'5h':null,'7d':null}};
    points.push(point);pending.push(point);
    if(!row.snapshot_json || !row.checked_at)continue;
    const current=windows(row.snapshot_json);
    if(previous && previousClient===point.clientId && !contaminated && pending.length && pending.every(p=>p.clientId===point.clientId&&p.model===point.model&&p.effort===point.effort)) {
      for(const key of Object.keys(WINDOWS)) {
        const before=previous[key],after=current[key];
        if(!before||!after||before.reset!==after.reset||after.used<before.used)continue;
        const share=(after.used-before.used)/pending.length;
        for(const p of pending)p.delta[key]=share;
      }
    }
    previous=current;previousClient=point.clientId;pending=[];contaminated=false;
  }
  const groups=new Map<string,Point[]>();
  for(const point of points.filter(p=>!clientId||p.clientId===clientId)){const key=JSON.stringify([point.model,point.effort]);groups.set(key,[...(groups.get(key)??[]),point]);}
  return [...groups].map(([key,all])=>{
    const [model,effort]=JSON.parse(key) as [string,string];
    const day=summarize(all.filter(p=>p.at>=now-86400000));
    const recent=summarize(all.slice(-10));
    const windows10=all.length>=10?Array.from({length:all.length-9},(_,i)=>summarize(all.slice(i,i+10))):[];
    const rolling=(field:'average5h'|'average7d')=>{const values=windows10.map(w=>w[field]).filter((v):v is number=>v!==null);return values.length?Math.round(values.reduce((a,b)=>a+b,0)/values.length*1000)/1000:null;};
    return {model,effort,day,rolling10:{windows:windows10.length,average5h:rolling('average5h'),average7d:rolling('average7d')},recent10:recent};
  }).sort((a,b)=>a.model.localeCompare(b.model)||a.effort.localeCompare(b.effort));
}
