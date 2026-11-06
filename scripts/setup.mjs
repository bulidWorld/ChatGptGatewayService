import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
if(existsSync('.env')) { console.log('.env already exists; left unchanged.'); process.exit(0); }
writeFileSync('.env',`GATEWAY_ADMIN_KEY=${randomBytes(32).toString('base64url')}\nGATEWAY_ENCRYPTION_KEY=${randomBytes(32).toString('hex')}\nGATEWAY_PORT=8787\nGATEWAY_HOST=127.0.0.1\nOAUTH_REDIRECT_URI=http://127.0.0.1:8787/auth/callback\nMAX_CONCURRENT_REQUESTS=4\nUPSTREAM_TIMEOUT_MS=600000\n`,{mode:0o600,flag:'wx'});
console.log('Created .env with owner-only permissions. Read GATEWAY_ADMIN_KEY locally to sign in; keep the encryption key with your database backup.');
