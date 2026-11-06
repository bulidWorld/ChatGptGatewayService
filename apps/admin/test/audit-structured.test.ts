import test from 'node:test';
import assert from 'node:assert/strict';
import { parseInput, parseOutput } from '../app/audit-structured';
test('separates request settings, messages and tool calls',()=>{
  const data=parseInput(JSON.stringify({model:'gpt-6-sol',reasoning:{effort:'low'},input:[{type:'message',role:'user',content:[{type:'input_text',text:'hello'}]},{type:'custom_tool_call',name:'exec',call_id:'1',arguments:'{}'}]}));
  assert.equal(data?.fields[0].value,'gpt-6-sol');
  assert.equal(data?.blocks[0].fields[0].value,'hello');
  assert.equal(data?.blocks[1].fields[1].value,'1');
});
test('reads completed SSE response and marks long content',()=>{
  const raw=`data: ${JSON.stringify({type:'response.completed',response:{status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'a'.repeat(501)}]}]}})}\n\n`;
  const data=parseOutput(raw);
  assert.equal(data?.fields[0].value,'completed');
  assert.equal(data?.blocks[0].fields[0].long,true);
});
