import { createServer } from 'node:http';
import { once } from 'node:events';
import type { OAuthService } from './oauth.js';

export async function authorizeLocally(createOAuth:(callback:string)=>OAuthService,
  onReady:(localUrl:string)=>void, options:{port?:number;timeoutMs?:number;signal?:AbortSignal}={}) {
  let oauth:OAuthService;
  let authorizationUrl='';
  let authority='';
  let resolve!:()=>void, reject!:(error:Error)=>void;
  const completed=new Promise<void>((yes,no)=>{resolve=yes;reject=no;});
  // Install the rejection handler before running external notification callbacks.
  void completed.catch(()=>{});
  const server=createServer(async(req,res)=>{
    res.setHeader('cache-control','no-store');res.setHeader('referrer-policy','no-referrer');
    res.setHeader('x-content-type-options','nosniff');
    res.setHeader('content-security-policy',"default-src 'none'; frame-ancestors 'none'");
    if(req.method!=='GET' || req.headers.host!==authority) {res.writeHead(403);res.end('Forbidden');return;}
    const url=new URL(req.url??'/',`http://${authority}`);
    if(url.pathname==='/') {
      res.setHeader('content-type','text/html; charset=utf-8');
      res.end(`<html lang="zh"><meta charset="utf-8"><title>ChatGPT 本机授权</title><h1>ChatGPT 本机授权</h1><p>凭证将在本机完成验证，通过 SSH 传给你的网关服务器。</p><a href="${authorizationUrl.replaceAll('&','&amp;').replaceAll('"','&quot;')}">Continue with ChatGPT</a></html>`);return;
    }
    if(url.pathname!=='/auth/callback') {res.writeHead(404);res.end('Not found');return;}
    const query=Object.fromEntries(url.searchParams);
    if([...url.searchParams.keys()].some(k=>url.searchParams.getAll(k).length!==1)) {res.writeHead(400);res.end('Invalid callback');return;}
    try {
      await oauth.complete(query);
      res.setHeader('content-type','text/plain; charset=utf-8');
      res.end('本机授权已完成。请回到终端等待凭证导入服务器。',()=>resolve());
    } catch(error) {
      res.writeHead(400,{'content-type':'text/plain; charset=utf-8'});
      res.end('授权未完成，请查看本机终端。');
      // A stray/wrong-state request must not consume the legitimate attempt.
      if(error instanceof Error && error.message==='invalid_or_expired_state') return;
      reject(new Error('local_authorization_failed'));
    }
  });
  const abort=()=>reject(new Error('local_authorization_cancelled'));
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    server.listen(options.port??0,'127.0.0.1');
    await once(server,'listening');
    const address=server.address();
    if(!address || typeof address==='string') throw new Error('invalid_listener');
    authority=`127.0.0.1:${address.port}`;
    oauth=createOAuth(`http://${authority}/auth/callback`);
    authorizationUrl=oauth.start().url;
    timer=setTimeout(()=>reject(new Error('local_authorization_timed_out')),options.timeoutMs??600000);
    options.signal?.addEventListener('abort',abort,{once:true});
    if(options.signal?.aborted) abort();
    else onReady(`http://${authority}`);
    await completed;
  } finally {
    clearTimeout(timer);options.signal?.removeEventListener('abort',abort);
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
}
