import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, rmSync, existsSync, linkSync, openSync, closeSync, fsyncSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { Store } from './store.js';
import { OAuthService } from './oauth.js';
import { authorizeLocally } from './local-oauth.js';
import { exportCredentials, parseContext } from './credential-transfer.js';

process.umask(0o077);
async function main() {
  const {values}=parseArgs({options:{context:{type:'string'},output:{type:'string'},'no-browser':{type:'boolean'},help:{type:'boolean'}}});
  if(values.help) {console.log('Usage: npm run oauth:login -- --context CONTEXT.json --output TRANSFER.credentials.json [--no-browser]\nRun on the computer with your browser. remote_auth.sh prepares the remote context automatically.');return;}
  if(!values.context || !values.output) throw new Error('context_and_output_required');
  const context=parseContext(JSON.parse(readFileSync(values.context,'utf8')));
  const output=resolve(values.output);
  if(existsSync(output)) throw new Error('output_already_exists_use_remote_auth_to_resume');
  mkdirSync(dirname(output),{recursive:true,mode:0o700});
  const stateDir=process.env.OAUTH_STATE_DIR??join(homedir(),'.config','chatgpt-gateway');
  mkdirSync(stateDir,{recursive:true,mode:0o700});chmodSync(stateDir,0o700);
  const hostFile=join(stateDir,'local-host-id');
  try {writeFileSync(hostFile,'urn:uuid:'+randomUUID(),{flag:'wx',mode:0o600});} catch(error) {if((error as NodeJS.ErrnoException).code!=='EEXIST') throw error;}
  const localHostId=readFileSync(hostFile,'utf8').trim();
  const dir=mkdtempSync(join(tmpdir(),'gateway-local-oauth-'));
  const store=new Store(dir,randomBytes(32).toString('hex'));
  // Initial sign-in belongs to this local tool. Subsequent reauthorization uses
  // the VM's own host ID and issued registration, as required by the VM guide.
  store.put('host_id',context.registration?context.hostId:localHostId);
  if(context.registration) store.put('registration',context.registration);
  const controller=new AbortController();
  const abort=()=>controller.abort();
  process.once('SIGINT',abort);process.once('SIGTERM',abort);
  const temporary=output+'.'+randomUUID()+'.tmp';
  try {
    await authorizeLocally(callback=>new OAuthService(store,callback),url=>{
      console.log(`在本机浏览器打开：${url}\n授权有效期为 10 分钟，请保持此终端运行。`);
      if(!values['no-browser']) {
        const command=process.platform==='darwin'?'open':process.platform==='win32'?'explorer.exe':'xdg-open';
        const child=spawn(command,[url],{stdio:'ignore'});
        child.on('error',()=>console.log('无法自动打开浏览器，请手动打开上方本机地址。'));
        child.unref();
      }
    },{signal:controller.signal});
    writeFileSync(temporary,JSON.stringify(exportCredentials(store,context.hostId)),{flag:'wx',mode:0o600});
    const fd=openSync(temporary,'r');try {fsyncSync(fd);} finally {closeSync(fd);}
    linkSync(temporary,output); // Publish atomically, never overwrite an existing transfer.
    console.log(`本机授权完成，凭证已保存到受保护文件：${output}\n本机不会刷新令牌；请通过 remote_auth.sh 导入服务器。`);
  } finally {
    process.off('SIGINT',abort);process.off('SIGTERM',abort);
    store.close();rmSync(dir,{recursive:true,force:true});rmSync(temporary,{force:true});
  }
}
main().catch(()=>{console.error('本机授权失败；请检查参数、输出文件是否已存在、网络或重新发起授权。未输出任何令牌。');process.exitCode=1;});
