import { readConfig } from './config.js';
import { buildApp } from './app.js';
import { createServer, request } from 'node:http';
process.umask(0o077);
const config=readConfig();
const {app}=buildApp(config);
await app.listen({port:config.port,host:config.host});
console.log(`Gateway listening on ${config.host}:${config.port}`);
const anthropic=createServer((incoming,outgoing)=>{
  if(incoming.url?.split('?')[0]!=='/v1/messages'||incoming.method!=='POST') {outgoing.writeHead(404,{'content-type':'application/json'});outgoing.end(JSON.stringify({type:'error',error:{type:'not_found_error',message:'Use POST /v1/messages'}}));return;}
  const upstream=request({host:'127.0.0.1',port:config.port,path:`/_anthropic${incoming.url}`,method:incoming.method,headers:{...incoming.headers,host:`127.0.0.1:${config.port}`}},response=>{outgoing.writeHead(response.statusCode??502,response.headers);response.pipe(outgoing);});
  upstream.on('error',()=>{if(!outgoing.headersSent){outgoing.writeHead(502,{'content-type':'application/json'});outgoing.end(JSON.stringify({type:'error',error:{type:'api_error',message:'Gateway unavailable'}}));}else outgoing.destroy();});
  incoming.pipe(upstream);
});
await new Promise<void>((resolve,reject)=>{anthropic.once('error',reject);anthropic.listen(config.anthropicPort,config.host,resolve);});
console.log(`Anthropic compatible listener on ${config.host}:${config.anthropicPort}`);
for(const signal of ['SIGINT','SIGTERM'] as const) process.on(signal,()=>{anthropic.close();void app.close().then(()=>process.exit(0));});
