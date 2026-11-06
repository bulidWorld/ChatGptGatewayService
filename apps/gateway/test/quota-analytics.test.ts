import test from 'node:test';
import assert from 'node:assert/strict';
import {quotaAnalytics,type QuotaRow} from '../src/quota-analytics.js';
const now=Date.parse('2026-11-03T06:00:00Z');
const snapshot=(used:number,reset=100)=>JSON.stringify({buckets:[{id:'codex',primary:{windowSeconds:18000,usedPercent:used,resetsAt:reset},secondary:{windowSeconds:604800,usedPercent:used,resetsAt:reset+1}}]});
const row=(id:string,time:number,model:string,used:number|null,reset=100):QuotaRow=>({id,created_at:new Date(now+time*1000).toISOString(),model,request_body:'{"reasoning":{"effort":"high"}}',status:'completed',checked_at:used===null?null:new Date(now+time*1000+1000).toISOString(),snapshot_json:used===null?null:snapshot(used,reset)});
test('attributes homogeneous intervals and ignores resets and mixed models',()=>{
  const rows=[row('a',-300,'A',20),row('b',-240,'A',null),row('c',-180,'A',22),row('d',-120,'B',null),row('e',-60,'A',24),row('f',0,'A',3,200)];
  const result=quotaAnalytics(rows,now);
  const a=result.find(x=>x.model==='A')!;
  assert.equal(a.day.requests,5);
  assert.equal(a.day.observed,2);
  assert.equal(a.day.average5h,1);
  assert.equal(a.recent10.average7d,1);
  assert.equal(a.rolling10.windows,0);
  assert.equal(result.find(x=>x.model==='B')?.day.average5h,null);
});
