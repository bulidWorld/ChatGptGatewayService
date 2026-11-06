export function requestIdentity(body: string | null): {threadId:string|null;projectPath:string|null} {
  if (!body) return {threadId:null,projectPath:null};
  try {
    const request=JSON.parse(body);
    const threadId=typeof request?.client_metadata?.thread_id==='string'&&request.client_metadata.thread_id.trim()?request.client_metadata.thread_id.trim().slice(0,256):null;
    const input=Array.isArray(request?.input)?request.input:Array.isArray(request?.messages)?request.messages:[];
    for(const message of input) {
      if(message?.role!=='user')continue;
      const parts=Array.isArray(message.content)?message.content:[message.content];
      for(const part of parts) {
        const text=typeof part==='string'?part:typeof part?.text==='string'?part.text:'';
        const match=/<workspace_roots>\s*<root>([^<]+)<\/root>/i.exec(text);
        if(match?.[1]?.trim())return {threadId,projectPath:match[1].trim().slice(0,2048)};
      }
    }
    return {threadId,projectPath:null};
  } catch {return {threadId:null,projectPath:null};}
}
