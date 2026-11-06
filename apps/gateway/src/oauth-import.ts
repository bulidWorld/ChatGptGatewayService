import { readConfig } from './config.js';
import { Store } from './store.js';
import { importCredentials } from './credential-transfer.js';
process.umask(0o077);
try {
  const chunks:Buffer[]=[];let bytes=0;
  for await(const chunk of process.stdin) {
    bytes+=chunk.length;if(bytes>1024*1024) throw new Error('transfer_too_large');chunks.push(Buffer.from(chunk));
  }
  const value=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const config=readConfig();const store=new Store(config.dataDir,config.encryptionKey);
  try {
    const result=importCredentials(store,value);
    console.log(result.alreadyImported?'This transfer was already imported; existing tokens were preserved.':'Credentials imported. VM host ID preserved; the gateway owns token refresh.');
  } finally {store.close();}
} catch {console.error('Credential import failed: invalid file, wrong target/registration, stale transfer or storage failure. Existing credentials were not replaced.');process.exitCode=1;}
