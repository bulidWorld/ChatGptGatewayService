import { readConfig } from './config.js';
import { buildApp } from './app.js';
import { createServer, request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { ServiceLogger } from './logging.js';
process.umask(0o077);
const logger=new ServiceLogger(process.env.GATEWAY_LOG_DIR??`/var/service/${process.env.SERVICE_NAME??'chatgpt-gateway'}/log`);
process.on('uncaughtExceptionMonitor',error=>logger.error('uncaught_exception',error));
try {
const config=readConfig();
const {app}=buildApp(config,{logger});
await app.listen({port:config.port,host:config.host});
logger.business('gateway_listening',{host:config.host,port:config.port});
const anthropic=createServer((incoming,outgoing)=>{
  logger.http(incoming,outgoing,randomUUID(),'anthropic');
  if(incoming.url?.split('?')[0]!=='/v1/messages'||incoming.method!=='POST') {outgoing.writeHead(404,{'content-type':'application/json'});outgoing.end(JSON.stringify({type:'error',error:{type:'not_found_error',message:'Use POST /v1/messages'}}));return;}
  const upstream=request({host:'127.0.0.1',port:config.port,path:`/_anthropic${incoming.url}`,method:incoming.method,headers:{...incoming.headers,host:`127.0.0.1:${config.port}`}},response=>{outgoing.writeHead(response.statusCode??502,response.headers);response.pipe(outgoing);});
  upstream.on('error',(error)=>{logger.error('anthropic_proxy_failed',error);if(!outgoing.headersSent){outgoing.writeHead(502,{'content-type':'application/json'});outgoing.end(JSON.stringify({type:'error',error:{type:'api_error',message:'Gateway unavailable'}}));}else outgoing.destroy();});
  incoming.pipe(upstream);
});
await new Promise<void>((resolve,reject)=>{anthropic.once('error',reject);anthropic.listen(config.anthropicPort,config.host,resolve);});
logger.business('anthropic_listening',{host:config.host,port:config.anthropicPort});
for(const signal of ['SIGINT','SIGTERM'] as const) process.on(signal,()=>{anthropic.close();void app.close().then(()=>process.exit(0)).catch(error=>{logger.error('shutdown_failed',error);process.exit(1);});});

} catch(error) {
  logger.error('startup_failed',error);
  logger.close();
  process.exit(1);
}
