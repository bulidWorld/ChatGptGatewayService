import { randomUUID } from 'node:crypto';

export class ChatCompletionInputError extends Error {
  constructor(message:string) {super(message);this.name='ChatCompletionInputError';}
}

function textContent(content:unknown,role:'user'|'assistant') {
  const type=role==='assistant'?'output_text':'input_text';
  if(typeof content==='string')return content?[{type,text:content}]:[];
  if(!Array.isArray(content))return [];
  return content.flatMap((part:any):any[]=>{
    if(part?.type==='text'&&typeof part.text==='string')return [{type,text:part.text}];
    if(part?.type==='image_url') {
      const url=typeof part.image_url==='string'?part.image_url:part.image_url?.url;
      return typeof url==='string'&&url?[{type:'input_image',image_url:url,...(part.image_url?.detail?{detail:part.image_url.detail}:{})}]:[];
    }
    return [];
  });
}

function toolChoice(value:any):unknown {
  if(value==='none'||value==='auto'||value==='required')return value;
  if(value?.type==='function'&&typeof value.function?.name==='string')return {type:'function',name:value.function.name};
  if(value&&typeof value.name==='string')return {type:'function',name:value.name};
  return undefined;
}

function responseTools(input:any):any[] {
  const definitions=Array.isArray(input.tools)?input.tools:
    Array.isArray(input.functions)?input.functions.map((fn:any)=>({type:'function',function:fn})):[];
  return definitions.flatMap((tool:any)=>{
    const fn=tool?.function??tool;
    if((tool?.type&&tool.type!=='function')||typeof fn?.name!=='string'||!fn.name)return [];
    const parameters=fn.parameters&&typeof fn.parameters==='object'?fn.parameters:{type:'object',properties:{}};
    return [{type:'function',name:fn.name,description:typeof fn.description==='string'?fn.description:'',parameters,...(typeof fn.strict==='boolean'?{strict:fn.strict}:{})}];
  });
}

export function chatCompletionToResponses(input:any) {
  if(!input||typeof input!=='object'||typeof input.model!=='string'||!input.model||!Array.isArray(input.messages)||!input.messages.length)
    throw new ChatCompletionInputError('model and non-empty messages are required');
  if(input.n!==undefined&&input.n!==1)throw new ChatCompletionInputError('n must be 1; multiple choices are not supported');
  const instructions:string[]=[];const responseInput:any[]=[];
  for(const message of input.messages) {
    if(!message||typeof message!=='object'||typeof message.role!=='string')throw new ChatCompletionInputError('each message must have a role');
    const role=message.role;
    if(role==='system'||role==='developer') {
      const content=typeof message.content==='string'?message.content:Array.isArray(message.content)?message.content.filter((part:any)=>part?.type==='text'&&typeof part.text==='string').map((part:any)=>part.text).join(''):'';
      if(content)instructions.push(content);
      continue;
    }
    if(role==='tool'||role==='function') {
      const callId=message.tool_call_id??message.id;
      if(typeof callId!=='string'||!callId)throw new ChatCompletionInputError('tool messages require tool_call_id');
      const output=typeof message.content==='string'?message.content:JSON.stringify(message.content??'');
      responseInput.push({type:'function_call_output',call_id:callId,output});
      continue;
    }
    if(role!=='user'&&role!=='assistant')throw new ChatCompletionInputError(`unsupported message role: ${role}`);
    const content=textContent(message.content,role);
    if(content.length)responseInput.push({role,content});
    if(role==='assistant'&&Array.isArray(message.tool_calls))for(const call of message.tool_calls) {
      if(call?.type!=='function'||typeof call.id!=='string'||typeof call.function?.name!=='string')throw new ChatCompletionInputError('tool calls require an id and function name');
      const args=typeof call.function.arguments==='string'?call.function.arguments:JSON.stringify(call.function.arguments??{});
      responseInput.push({type:'function_call',call_id:call.id,name:call.function.name,arguments:args});
    }
    if(role==='assistant'&&message.function_call&&typeof message.function_call.name==='string') {
      const args=typeof message.function_call.arguments==='string'?message.function_call.arguments:JSON.stringify(message.function_call.arguments??{});
      responseInput.push({type:'function_call',call_id:`call_${randomUUID().replaceAll('-','')}`,name:message.function_call.name,arguments:args});
    }
  }
  if(!responseInput.length)responseInput.push({role:'user',content:[{type:'input_text',text:' '}]});
  const tools=responseTools(input);
  let requestedChoice=input.tool_choice;
  if(input.function_call!==undefined)requestedChoice=input.function_call==='none'?'none':input.function_call==='auto'?'auto':input.function_call;
  const choice=toolChoice(requestedChoice);
  const format=input.response_format;
  const text=format?.type==='json_object'?{format:{type:'json_object'}}:
    format?.type==='json_schema'&&format.json_schema?.schema&&typeof format.json_schema.schema==='object'?{format:{type:'json_schema',name:format.json_schema.name??'response',schema:format.json_schema.schema,strict:format.json_schema.strict!==false}}:undefined;
  const effort=input.reasoning_effort;
  const maxTokens=input.max_completion_tokens??input.max_tokens;
  return {model:input.model,instructions:instructions.join('\n\n'),input:responseInput,stream:true,store:false,
    ...(Number.isSafeInteger(maxTokens)&&maxTokens>0?{max_output_tokens:maxTokens}:{}),
    ...(text?{text}:{}),...(tools.length?{tools}:{}),...(choice!==undefined?{tool_choice:choice}:{}),
    ...(typeof input.parallel_tool_calls==='boolean'?{parallel_tool_calls:input.parallel_tool_calls}:{}),
    ...(typeof effort==='string'&&['low','medium','high','xhigh'].includes(effort)?{reasoning:{effort}}:{})};
}

type ToolCall={id:string;name:string;arguments:string;itemId:string;started:boolean;argumentDeltas:boolean;argumentsSent:boolean};
export class ResponsesToChatCompletion {
  readonly stream:boolean;
  readonly includeUsage:boolean;
  private decoder=new TextDecoder();private buffer='';private responseId=`resp_${randomUUID().replaceAll('-','')}`;private created=Math.floor(Date.now()/1000);
  private text='';private response:any=null;private failure:string|null=null;private started=false;private calls=new Map<string,ToolCall>();private callAliases=new Map<string,ToolCall>();
  constructor(private input:any) {this.stream=input.stream===true;this.includeUsage=input.stream_options?.include_usage===true;}
  private chatId(){return this.responseId.startsWith('chatcmpl-')?this.responseId:`chatcmpl-${this.responseId}`;}
  private chunk(delta:any,finish_reason:string|null=null,usage?:unknown) {
    const value:any={id:this.chatId(),object:'chat.completion.chunk',created:this.created,model:this.input.model,choices:[{index:0,delta,finish_reason}]};
    if(usage!==undefined)value.usage=usage;
    return `data: ${JSON.stringify(value)}\n\n`;
  }
  private ensureStarted():string[] {if(this.started)return [];this.started=true;return [this.chunk({role:'assistant'})];}
  private getCall(item:any):ToolCall|null {
    const callId=typeof item?.call_id==='string'&&item.call_id?item.call_id:typeof item?.id==='string'?item.id:'';
    if(!callId)return null;
    const itemId=typeof item.id==='string'?item.id:callId;
    let call=this.callAliases.get(callId)??this.callAliases.get(itemId);
    if(!call){call={id:callId,name:typeof item.name==='string'?item.name:'',arguments:'',itemId,started:false,argumentDeltas:false,argumentsSent:false};this.calls.set(callId,call);}
    if(typeof item.call_id==='string'&&item.call_id)call.id=item.call_id;
    if(typeof item.name==='string'&&item.name)call.name=item.name;
    call.itemId=itemId;this.callAliases.set(callId,call);this.callAliases.set(itemId,call);
    return call;
  }
  private startCall(call:ToolCall):string[] {
    if(call.started)return [];
    call.started=true;
    return [this.chunk({tool_calls:[{index:[...this.calls.values()].indexOf(call),id:call.id,type:'function',function:{name:call.name,arguments:''}}]})];
  }
  private fromResponse(response:any) {
    this.response=response??this.response;
    if(typeof this.response?.id==='string')this.responseId=this.response.id;
    if(typeof this.response?.created_at==='number')this.created=this.response.created_at;
    for(const item of this.response?.output??[]) {
      if(item.type==='message'&&!this.text) this.text=(item.content??[]).filter((part:any)=>part.type==='output_text'||part.type==='refusal').map((part:any)=>part.text??part.refusal??'').join('');
      if(item.type==='function_call') {
        const call=this.getCall(item);if(call&&typeof item.arguments==='string'&&!call.argumentDeltas)call.arguments=item.arguments;
      }
    }
  }
  private handle(event:any):string[] {
    const out:string[]=[];
    if(event.type==='response.created') {
      if(typeof event.response?.id==='string')this.responseId=event.response.id;
      if(typeof event.response?.created_at==='number')this.created=event.response.created_at;
      return this.ensureStarted();
    }
    if(event.type==='response.output_text.delta'&&typeof event.delta==='string') {
      out.push(...this.ensureStarted());this.text+=event.delta;out.push(this.chunk({content:event.delta}));return out;
    }
    if(event.type==='response.refusal.delta'&&typeof event.delta==='string') {
      out.push(...this.ensureStarted());this.text+=event.delta;out.push(this.chunk({content:event.delta}));return out;
    }
    if(event.type==='response.output_item.added'&&event.item?.type==='function_call') {
      out.push(...this.ensureStarted());const call=this.getCall(event.item);if(call)out.push(...this.startCall(call));return out;
    }
    if(event.type==='response.function_call_arguments.delta'&&typeof event.delta==='string') {
      const call=this.callAliases.get(String(event.call_id??''))??this.callAliases.get(String(event.item_id??''));
      if(call){out.push(...this.ensureStarted(),...this.startCall(call));call.argumentDeltas=true;call.arguments+=event.delta;call.argumentsSent=true;out.push(this.chunk({tool_calls:[{index:[...this.calls.values()].indexOf(call),function:{arguments:event.delta}}]}));}return out;
    }
    if(event.type==='response.function_call_arguments.done') {
      const call=this.callAliases.get(String(event.call_id??''))??this.callAliases.get(String(event.item_id??''));
      if(call&&typeof event.arguments==='string'&&!call.argumentDeltas){out.push(...this.ensureStarted(),...this.startCall(call));call.arguments=event.arguments;call.argumentsSent=true;out.push(this.chunk({tool_calls:[{index:[...this.calls.values()].indexOf(call),function:{arguments:event.arguments}}]}));}return out;
    }
    if(event.type==='response.output_item.done'&&event.item?.type==='function_call') {
      const call=this.getCall(event.item);if(call&&!call.argumentDeltas&&typeof event.item.arguments==='string'&&!call.argumentsSent){out.push(...this.ensureStarted(),...this.startCall(call));call.arguments=event.item.arguments;call.argumentsSent=true;out.push(this.chunk({tool_calls:[{index:[...this.calls.values()].indexOf(call),function:{arguments:call.arguments}}]}));}return out;
    }
    if(event.type==='response.failed') {
      this.failure=event.response?.error?.message??event.error?.message??'Upstream response failed';
      return this.stream?[`data: ${JSON.stringify({error:{message:this.failure,type:'server_error'}})}\n\n`,'data: [DONE]\n\n']:[];
    }
    if(event.type==='response.completed'||event.type==='response.incomplete') {
      this.fromResponse(event.response);
      out.push(...this.ensureStarted());
      for(const call of this.calls.values())if(!call.started||(!call.argumentsSent&&call.arguments)){
        out.push(...this.startCall(call));
        if(!call.argumentDeltas&&call.arguments){call.argumentsSent=true;out.push(this.chunk({tool_calls:[{index:[...this.calls.values()].indexOf(call),function:{arguments:call.arguments}}]}));}
      }
      const finish=this.finishReason();
      if(this.stream){out.push(this.chunk({},finish));if(this.includeUsage)out.push(`data: ${JSON.stringify({id:this.chatId(),object:'chat.completion.chunk',created:this.created,model:this.input.model,choices:[],usage:this.usage()})}\n\n`);out.push('data: [DONE]\n\n');}
      return out;
    }
    return out;
  }
  feed(chunk:Uint8Array):string[] {
    this.buffer+=this.decoder.decode(chunk,{stream:true});const out:string[]=[];let match:RegExpExecArray|null;
    while((match=/\r?\n\r?\n/.exec(this.buffer))){const raw=this.buffer.slice(0,match.index);this.buffer=this.buffer.slice(match.index+match[0].length);out.push(...this.parseEvent(raw));}
    return out;
  }
  end():string[] {this.buffer+=this.decoder.decode();const out=this.buffer?this.parseEvent(this.buffer):[];this.buffer='';return out;}
  private parseEvent(raw:string):string[] {
    const data=raw.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).replace(/^ /,'')).join('\n');
    if(!data||data==='[DONE]')return [];
    try{return this.handle(JSON.parse(data));}catch{return [];}
  }
  private finishReason() {
    if(this.calls.size)return 'tool_calls';
    if(this.response?.status==='incomplete'&&this.response?.incomplete_details?.reason==='max_output_tokens')return 'length';
    if(this.response?.incomplete_details?.reason==='content_filter')return 'content_filter';
    return 'stop';
  }
  private usage() {
    const usage=this.response?.usage??{};const prompt=usage.input_tokens??0,completion=usage.output_tokens??0;
    return {prompt_tokens:prompt,completion_tokens:completion,total_tokens:usage.total_tokens??prompt+completion};
  }
  completion() {
    const calls=[...this.calls.values()].map(call=>({id:call.id,type:'function',function:{name:call.name,arguments:call.arguments}}));
    return {id:this.chatId(),object:'chat.completion',created:this.created,model:this.input.model,choices:[{index:0,message:{role:'assistant',content:this.text||null,...(calls.length?{tool_calls:calls}:{})},finish_reason:this.finishReason()}],usage:this.usage()};
  }
  get hasTerminalResponse(){return this.response?.status==='completed'||this.response?.status==='incomplete';}
  get error(){return this.failure;}
}
