import test from 'node:test';
import assert from 'node:assert/strict';
import { inputText, outputText, pretty } from '../app/audit-content';
const event=(value:unknown)=>`data: ${JSON.stringify(value)}\r\n\r\n`;
test('renders instructions and role-labelled input messages',()=>{
  assert.equal(inputText(JSON.stringify({instructions:'遵守规则',input:[{role:'user',content:[{type:'input_text',text:'你好'}]}]})),'[instructions]\n遵守规则\n\n[user]\n你好');
});
test('preserves images and tool calls in readable inputs',()=>{
  const text=inputText(JSON.stringify({input:[{role:'user',content:[{type:'input_image',image_url:'https://example.com/image.png'}]},{type:'function_call_output',call_id:'tool-1',output:'42'}]}));
  assert.match(text,/image_url/);assert.match(text,/tool-1/);assert.match(text,/42/);
});
test('handles string input, chat messages, invalid JSON and empty bodies',()=>{
  assert.equal(inputText('{"input":"hello"}'),'hello');
  assert.equal(inputText('{"messages":[{"role":"assistant","content":"world"}]}'),'[assistant]\nworld');
  assert.equal(inputText('plain body'),'plain body');assert.equal(inputText(null),'');
  assert.equal(pretty('{"a":1}'),'{\n  "a": 1\n}');
});
test('extracts JSON response text without hiding tool outputs',()=>{
  assert.equal(outputText(JSON.stringify({output:[{type:'message',content:[{type:'output_text',text:'你好'}]},{type:'function_call',name:'search',arguments:'{}'}]})), '你好\n\n{\n  "type": "function_call",\n  "name": "search",\n  "arguments": "{}"\n}');
});
test('decodes CRLF SSE deltas and prefers final output without duplication',()=>{
  const deltas=event({type:'response.output_text.delta',delta:'你'})+event({type:'response.output_text.delta',delta:'好'});
  assert.equal(outputText(deltas),'你好');
  assert.equal(outputText(deltas+event({type:'response.completed',response:{output:[{content:[{text:'你好！'}]}]}})+'data: [DONE]\r\n\r\n'),'你好！');
});
test('keeps tool results from completed SSE items',()=>{
  const raw=event({type:'response.output_text.delta',delta:'结果'})+event({type:'response.output_item.done',item:{content:[{text:'结果'}]}})+event({type:'response.output_item.done',item:{type:'function_call',name:'lookup',arguments:'{}'}});
  assert.match(outputText(raw),/lookup/);assert.equal(outputText(raw).match(/结果/g)?.length,1);
});
test('supports chat completion streams and raw error payloads',()=>{
  assert.equal(outputText(event({choices:[{delta:{content:'hello'}}]})+event({choices:[{delta:{content:' world'}}]})),'hello world');
  assert.match(outputText('{"error":{"message":"denied"}}'),/denied/);
  assert.equal(outputText('not an SSE stream'),'not an SSE stream');assert.equal(outputText(''),'');
});
