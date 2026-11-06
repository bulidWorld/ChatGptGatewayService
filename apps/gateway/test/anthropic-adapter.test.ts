import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { Store } from '../src/store.js';
import type { Config } from '../src/config.js';

const usage={input_tokens:12,output_tokens:7,total_tokens:19};
const encoder=new TextEncoder();
const event=(value:unknown)=>`data: ${JSON.stringify(value)}\n\n`;
const completed=(output:unknown[]=[],overrides:Record<string,unknown>={})=>({type:'response.completed',response:{id:'resp_test_123',status:'completed',output,usage,...overrides}});
const responseEvents=(events:unknown[],chunkSize=Infinity)=>{
  const bytes=encoder.encode(events.map(event).join(''));
  return new Response(new ReadableStream<Uint8Array>({start(controller){for(let i=0;i<bytes.length;i+=chunkSize)controller.enqueue(bytes.slice(i,i+chunkSize));controller.close();}}),{headers:{'content-type':'text/event-stream'}});
};

function fixture(t: any,http:typeof fetch){
  const dataDir=mkdtempSync(join(tmpdir(),'anthropic-adapter-test-'));
  const config:Config={host:'127.0.0.1',port:8787,dataDir,adminKey:'admin-key-'.repeat(5),encryptionKey:'ab'.repeat(32),quotaEnabled:false,upstream:'https://api.openai.com/v1',callback:'http://127.0.0.1:8787/auth/callback',timeoutMs:2000,maxConcurrent:4};
  const {app,store}=buildApp(config,{http,auth:{accessToken:async()=>'upstream-secret',status:()=>({connected:true})}});
  const client=store.createClient('claude','anthropic');
  t.after(async()=>{await app.close();rmSync(dataDir,{recursive:true,force:true});});
  return {app,store,client,config};
}

test('Anthropic request converts system, user/assistant history, images, tools and drops metadata',async t=>{
  let forwarded:any;
  const {app,client,config}=fixture(t,(async(url,init)=>{
    assert.equal(String(url),'http://127.0.0.1:8787/v1/responses');
    assert.equal(new Headers(init?.headers).get('authorization'),`Bearer ${client.key}`);
    forwarded=JSON.parse(String(init?.body));
    return responseEvents([completed([{type:'message',content:[{type:'output_text',text:'ok'}]}])]);
  }) as typeof fetch);
  const res=await app.inject({method:'POST',url:'/_anthropic/v1/messages',headers:{'x-api-key':client.key,'anthropic-version':'2023-06-01'},payload:{
    model:'test-model',max_tokens:512,system:[{type:'text',text:'system one'},{type:'text',text:'system two'}],metadata:{user_id:'ignored'},
    messages:[
      {role:'user',content:[{type:'text',text:'look'},{type:'image',source:{type:'base64',media_type:'image/png',data:'aGVsbG8='}}]},
      {role:'assistant',content:'previous answer'},
      {role:'user',content:'continue'},
    ],tools:[{name:'search',description:'find things',input_schema:{type:'object',properties:{q:{type:'string'}}}}],tool_choice:{type:'tool',name:'search',disable_parallel_tool_use:true},
    thinking:{type:'enabled',budget_tokens:9000},
  }});
  assert.equal(res.statusCode,200);
  assert.equal(res.json().type,'message');
  assert.equal(forwarded.instructions,'system one\nsystem two');
  assert.equal(forwarded.max_output_tokens,512);
  assert.equal(forwarded.input[0].content[0].type,'input_text');
  assert.equal(forwarded.input[0].content[1].type,'input_image');
  assert.equal(forwarded.input[1].content[0].type,'output_text');
  assert.equal(forwarded.input[2].content[0].type,'input_text');
  assert.equal(forwarded.metadata,undefined);
  assert.equal(forwarded.reasoning.effort,'high');
  assert.equal(forwarded.tools[0].type,'function');
  assert.deepEqual(forwarded.tool_choice,{type:'function',name:'search'});
  assert.equal(forwarded.parallel_tool_calls,false);
  assert.equal(forwarded.stream,true);
  assert.equal(forwarded.store,false);
});

test('non-stream response returns Anthropic message shape and usage',async t=>{
  const {app,client}=fixture(t,(async()=>responseEvents([
    {type:'response.output_text.delta',delta:'hello '},
    {type:'response.output_text.delta',delta:'world'},
    completed([{type:'message',content:[{type:'output_text',text:'hello world'}]}]),
  ],2)) as typeof fetch);
  const res=await app.inject({method:'POST',url:'/_anthropic/v1/messages',headers:{authorization:`Bearer ${client.key}`},payload:{model:'test',max_tokens:30,messages:[{role:'user',content:'hi'}]}});
  assert.equal(res.statusCode,200);
  assert.equal(res.headers['content-type'],'application/json; charset=utf-8');
  assert.deepEqual(res.json(),{id:'resp_test_123',type:'message',role:'assistant',model:'test',content:[{type:'text',text:'hello world'}],stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:12,output_tokens:7}});
});

test('non-stream response maps max token termination and reports failed upstream responses',async t=>{
  const {app,client}=fixture(t,(async()=>responseEvents([
    {type:'response.output_text.delta',delta:'partial'},
    {type:'response.incomplete',response:{id:'resp_limit',status:'incomplete',incomplete_details:{reason:'max_output_tokens'},output:[],usage}},
  ])) as typeof fetch);
  const incomplete=await app.inject({method:'POST',url:'/_anthropic/v1/messages',headers:{authorization:`Bearer ${client.key}`},payload:{model:'test',messages:[{role:'user',content:'hi'}]}});
  assert.equal(incomplete.statusCode,200);
  assert.equal(incomplete.json().stop_reason,'max_tokens');

  const failedFixture=fixture(t,(async()=>responseEvents([{type:'response.failed',response:{error:{message:'model failed'}}}])) as typeof fetch);
  const failed=await failedFixture.app.inject({method:'POST',url:'/_anthropic/v1/messages',headers:{authorization:`Bearer ${failedFixture.client.key}`},payload:{model:'test',messages:[{role:'user',content:'hi'}]}});
  assert.equal(failed.statusCode,502);
  assert.equal(failed.json().type,'error');
  assert.equal(failed.json().error.message,'model failed');
});

test('stream response emits valid Anthropic SSE and completes without hanging',async t=>{
  const {app,client}=fixture(t,(async()=>responseEvents([
    {type:'response.output_text.delta',delta:'first '},
    {type:'response.output_text.delta',delta:'second'},
    completed([{type:'message',content:[{type:'output_text',text:'first second'}]}]),
  ],3)) as typeof fetch);
  const address=await app.listen({host:'127.0.0.1',port:0});
  const controller=AbortSignal.timeout(3000);
  const res=await fetch(`${address}/_anthropic/v1/messages`,{method:'POST',headers:{authorization:`Bearer ${client.key}`,'content-type':'application/json'},body:JSON.stringify({model:'test',max_tokens:30,stream:true,messages:[{role:'user',content:'hi'}]}),signal:controller});
  assert.equal(res.status,200);
  assert.ok((res.headers.get('content-type')??'').includes('text/event-stream'));
  const body=await res.text();
  assert.match(body,/event: message_start\ndata: \{"type":"message_start"/);
  assert.match(body,/event: content_block_start\ndata: \{"type":"content_block_start"/);
  assert.match(body,/"text":"first "/);
  assert.match(body,/"text":"second"/);
  assert.match(body,/event: content_block_stop\ndata: \{"type":"content_block_stop"/);
  assert.match(body,/event: message_delta\ndata: \{"type":"message_delta".*"stop_reason":"end_turn"/);
  assert.match(body,/event: message_stop\ndata: \{"type":"message_stop"\}\n\n$/);
});

test('stream sends message_start and text before the upstream response completes',async t=>{
  let finishUpstream=()=>{};
  let upstreamFinished=false;
  const initial=event({type:'response.created',response:{id:'resp_live'}})+event({type:'response.output_text.delta',delta:'visible now'});
  const {app,client}=fixture(t,(async()=>new Response(new ReadableStream<Uint8Array>({start(controller){
    controller.enqueue(encoder.encode(initial));
    finishUpstream=()=>{if(upstreamFinished)return;upstreamFinished=true;controller.enqueue(encoder.encode(event(completed([{type:'message',content:[{type:'output_text',text:'visible now'}]}]))));controller.close();};
  }}),{headers:{'content-type':'text/event-stream'}})) as typeof fetch);
  const address=await app.listen({host:'127.0.0.1',port:0});
  try {
    const res=await fetch(`${address}/_anthropic/v1/messages`,{method:'POST',headers:{authorization:`Bearer ${client.key}`,'content-type':'application/json'},body:JSON.stringify({model:'test',stream:true,messages:[{role:'user',content:'hi'}]}),signal:AbortSignal.timeout(1500)});
    const reader=res.body!.getReader();
    let prefix='';while(!prefix.includes('visible now')){const next=await reader.read();assert.equal(next.done,false,'stream ended before text arrived');prefix+=new TextDecoder().decode(next.value);}
    assert.match(prefix,/event: message_start/);
    assert.match(prefix,/visible now/);
    finishUpstream();
    let rest='';for(;;){const next=await reader.read();if(next.done)break;rest+=new TextDecoder().decode(next.value);}
    assert.match(rest,/event: message_stop/);
  } finally {finishUpstream();}
});

test('tool calls and tool results use Anthropic-compatible blocks and stop reason',async t=>{
  let forwarded:any;
  const {app,client}=fixture(t,(async(_url,init)=>{
    forwarded=JSON.parse(String(init?.body));
    return responseEvents([completed([{type:'function_call',call_id:'toolu_1',name:'search',arguments:'{"q":"weather"}'}])]);
  }) as typeof fetch);
  const res=await app.inject({method:'POST',url:'/_anthropic/v1/messages',headers:{authorization:`Bearer ${client.key}`},payload:{model:'test',messages:[
    {role:'assistant',content:[{type:'text',text:'Searching'},{type:'tool_use',id:'toolu_1',name:'search',input:{q:'weather'}}]},
    {role:'user',content:[{type:'tool_result',tool_use_id:'toolu_1',content:'sunny'}]},
  ]}});
  assert.equal(res.statusCode,200);
  assert.equal(forwarded.input[0].content[0].type,'output_text');
  assert.equal(forwarded.input[1].type,'function_call');
  assert.deepEqual(forwarded.input[2],{type:'function_call_output',call_id:'toolu_1',output:'sunny'});
  assert.equal(res.json().stop_reason,'tool_use');
  assert.deepEqual(res.json().content,[{type:'tool_use',id:'toolu_1',name:'search',input:{q:'weather'}}]);
});

test('tool call stream emits input_json_delta and tool_use stop reason',async t=>{
  const {app,client}=fixture(t,(async()=>responseEvents([
    {type:'response.output_item.added',item:{type:'function_call',id:'fc_1',call_id:'call_1',name:'search'}},
    {type:'response.function_call_arguments.delta',item_id:'fc_1',delta:'{"q":'},
    {type:'response.function_call_arguments.delta',item_id:'fc_1',delta:'"x"}'},
    completed([{type:'function_call',id:'fc_1',call_id:'call_1',name:'search',arguments:'{"q":"x"}'}]),
  ])) as typeof fetch);
  const address=await app.listen({host:'127.0.0.1',port:0});
  const res=await fetch(`${address}/_anthropic/v1/messages`,{method:'POST',headers:{authorization:`Bearer ${client.key}`,'content-type':'application/json'},body:JSON.stringify({model:'test',stream:true,messages:[{role:'user',content:'search'}]})});
  const body=await res.text();
  assert.equal(res.status,200);
  assert.match(body,/"type":"tool_use","id":"call_1","name":"search","input":\{\}/);
  const jsonParts=body.split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6))).filter(value=>value.type==='content_block_delta'&&value.delta.type==='input_json_delta').map(value=>value.delta.partial_json);
  assert.deepEqual(jsonParts,['{"q":','"x"}']);
  assert.deepEqual(JSON.parse(jsonParts.join('')),{q:'x'});
  assert.match(body,/"stop_reason":"tool_use"/);
  assert.match(body,/event: message_stop/);
});

test('Read tool omits an empty pages argument and declares pages non-empty',async t=>{
  let forwarded:any;
  const {app,client}=fixture(t,(async(_url,init)=>{
    forwarded=JSON.parse(String(init?.body));
    return responseEvents([completed([{type:'function_call',id:'fc_read',call_id:'call_read',name:'Read',arguments:'{"file_path":"/tmp/operator.go","offset":0,"limit":2000,"pages":""}'}])]);
  }) as typeof fetch);
  const res=await app.inject({method:'POST',url:'/_anthropic/v1/messages',headers:{authorization:`Bearer ${client.key}`},payload:{model:'test',messages:[{role:'user',content:'read'}],tools:[{name:'Read',input_schema:{type:'object',properties:{file_path:{type:'string'},offset:{type:'integer'},limit:{type:'integer'},pages:{type:'string'}},required:['file_path']}}]}});
  assert.equal(res.statusCode,200);
  assert.equal(forwarded.tools[0].parameters.properties.pages.minLength,1);
  assert.deepEqual(res.json().content[0].input,{file_path:'/tmp/operator.go',offset:0,limit:2000});
});

test('streamed Read arguments are normalized after assembly',async t=>{
  const args='{"file_path":"/tmp/operator.go","offset":0,"limit":2000,"pages":""}';
  const parts=[args.slice(0,21),args.slice(21,54),args.slice(54)];
  const {app,client}=fixture(t,(async()=>responseEvents([
    {type:'response.output_item.added',item:{type:'function_call',id:'fc_read',call_id:'call_read',name:'Read'}},
    ...parts.map(delta=>({type:'response.function_call_arguments.delta',item_id:'fc_read',delta})),
    completed([{type:'function_call',id:'fc_read',call_id:'call_read',name:'Read',arguments:args}]),
  ])) as typeof fetch);
  const address=await app.listen({host:'127.0.0.1',port:0});
  const res=await fetch(`${address}/_anthropic/v1/messages`,{method:'POST',headers:{authorization:`Bearer ${client.key}`,'content-type':'application/json'},body:JSON.stringify({model:'test',stream:true,messages:[{role:'user',content:'read'}]})});
  const body=await res.text();
  const deltas=body.split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6))).filter(value=>value.type==='content_block_delta'&&value.delta.type==='input_json_delta').map(value=>value.delta.partial_json);
  assert.equal(res.status,200);
  assert.deepEqual(JSON.parse(deltas.join('')),{file_path:'/tmp/operator.go',offset:0,limit:2000});
});

test('tool output_item.done is handled when response.completed.output is empty',async t=>{
  const args='{"file_path":"/tmp/operator.go","offset":0,"limit":2000,"pages":""}';
  const events=[
    {type:'response.output_item.added',item:{type:'function_call',id:'fc_read_done',call_id:'call_read_done',name:'Read'}},
    {type:'response.function_call_arguments.delta',item_id:'fc_read_done',delta:args},
    {type:'response.function_call_arguments.done',item_id:'fc_read_done',arguments:args},
    {type:'response.output_item.done',item:{type:'function_call',id:'fc_read_done',call_id:'call_read_done',name:'Read',arguments:args}},
    completed([]),
  ];
  const {app,client}=fixture(t,(async()=>responseEvents(events)) as typeof fetch);
  const res=await app.inject({method:'POST',url:'/_anthropic/v1/messages',headers:{authorization:`Bearer ${client.key}`},payload:{model:'test',messages:[{role:'user',content:'read'}],tools:[{name:'Read',input_schema:{type:'object',properties:{file_path:{type:'string'},offset:{type:'integer'},limit:{type:'integer'},pages:{type:'string'}},required:['file_path']}}]}});
  assert.equal(res.statusCode,200);
  assert.equal(res.json().stop_reason,'tool_use');
  assert.deepEqual(res.json().content,[{type:'tool_use',id:'call_read_done',name:'Read',input:{file_path:'/tmp/operator.go',offset:0,limit:2000}}]);
});

test('stream tool_use uses output_item.done arguments even when final output list is empty',async t=>{
  const args='{"file_path":"/tmp/operator.go","offset":0,"limit":2000,"pages":""}';
  const {app,client}=fixture(t,(async()=>responseEvents([
    {type:'response.output_item.added',item:{type:'function_call',id:'fc_read_done',call_id:'call_read_done',name:'Read'}},
    {type:'response.function_call_arguments.delta',item_id:'fc_read_done',delta:args},
    {type:'response.function_call_arguments.done',item_id:'fc_read_done',arguments:args},
    {type:'response.output_item.done',item:{type:'function_call',id:'fc_read_done',call_id:'call_read_done',name:'Read',arguments:args}},
    completed([]),
  ])) as typeof fetch);
  const address=await app.listen({host:'127.0.0.1',port:0});
  const res=await fetch(`${address}/_anthropic/v1/messages`,{method:'POST',headers:{authorization:`Bearer ${client.key}`,'content-type':'application/json'},body:JSON.stringify({model:'test',stream:true,messages:[{role:'user',content:'read'}]})});
  const body=await res.text();
  const messageDelta=body.split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6))).find(value=>value.type==='message_delta');
  const jsonParts=body.split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6))).filter(value=>value.type==='content_block_delta'&&value.delta.type==='input_json_delta').map(value=>value.delta.partial_json);
  assert.equal(res.status,200);
  assert.equal(messageDelta.delta.stop_reason,'tool_use');
  assert.deepEqual(JSON.parse(jsonParts.join('')),{file_path:'/tmp/operator.go',offset:0,limit:2000});
});

test('upstream HTTP errors are returned promptly as Anthropic error responses',async t=>{
  const {app,client}=fixture(t,(async()=>new Response(JSON.stringify({error:{message:'bad parameter',param:'reasoning.effort'}}),{status:400,headers:{'content-type':'application/json'}})) as typeof fetch);
  const res=await app.inject({method:'POST',url:'/_anthropic/v1/messages',headers:{'x-api-key':client.key},payload:{model:'test',messages:[{role:'user',content:'hi'}]}});
  assert.equal(res.statusCode,400);
  assert.deepEqual(res.json(),{type:'error',error:{type:'api_error',message:'{"error":{"message":"bad parameter","param":"reasoning.effort"}}'}});
});

test('invalid request and invalid client key fail before contacting upstream',async t=>{
  let calls=0;
  const {app,client}=fixture(t,(async()=>{calls++;return responseEvents([completed()]);}) as typeof fetch);
  assert.equal((await app.inject({method:'POST',url:'/_anthropic/v1/messages',payload:{messages:[]}})).statusCode,400);
  const unauthorized=await app.inject({method:'POST',url:'/_anthropic/v1/messages',headers:{'x-api-key':'wrong'},payload:{model:'test',messages:[]}});
  assert.equal(unauthorized.statusCode,401);
  assert.equal(unauthorized.json().error.type,'authentication_error');
  assert.equal((await app.inject({method:'POST',url:'/_anthropic/v1/messages',headers:{authorization:`Bearer ${client.key}`},payload:{model:'test',messages:[]}})).statusCode,200);
  assert.equal(calls,1);
});
