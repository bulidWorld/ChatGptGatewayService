import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { readConfig } from './config.js';
import { parseContext } from './credential-transfer.js';
// Read-only: do not instantiate Store while the gateway is serving requests.
try {
  const db=new DatabaseSync(join(readConfig().dataDir,'gateway.sqlite'),{readOnly:true});
  try {
    const get=(key:string)=>{const row=db.prepare('SELECT value FROM settings WHERE key=?').get(key) as {value:string}|undefined;return row?JSON.parse(row.value):undefined;};
    console.log(JSON.stringify(parseContext({hostId:get('host_id'),registration:get('registration')})));
  } finally {db.close();}
} catch {console.error('Cannot read authorization context; start the gateway first.');process.exitCode=1;}
