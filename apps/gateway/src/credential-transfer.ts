import { createHash, randomUUID } from 'node:crypto';
import { decodeJwt } from 'jose';
import type { Store } from './store.js';

export interface Registration {clientId:string;subject:string;email?:string;}
export interface Credentials extends Registration {
  accessToken:string;refreshToken:string;idToken:string;scopes:string[];expiresAt:number;
}
export interface AuthContext {hostId:string;registration?:Registration;}
export interface CredentialTransfer {
  format:'chatgpt-gateway-siwc-v1'; import_id:string; target_host_id:string;
  ext_agent_host_id:string; issuer:'https://auth.openai.com'; resource:'https://api.openai.com/v1';
  client_id:string; subject:string; email?:string; access_token:string; refresh_token:string;
  id_token:string; scopes:string[]; expires_at:number; exported_at:number;
}
const string=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=65536;
export function parseContext(value:unknown):AuthContext {
  const v=value as AuthContext;
  if(!v || !string(v.hostId) || (v.registration && (!string(v.registration.clientId)||!string(v.registration.subject)||v.registration.clientId==='dynamic_agent_client'))) throw new Error('invalid_auth_context');
  return {hostId:v.hostId,registration:v.registration};
}
export function exportCredentials(store:Store,targetHostId:string):CredentialTransfer {
  const c=store.unseal<Credentials>('oauth_credentials');
  if(!c) throw new Error('no_verified_credentials');
  return parseTransfer({format:'chatgpt-gateway-siwc-v1',import_id:randomUUID(),target_host_id:targetHostId,
    ext_agent_host_id:store.get<string>('host_id'),issuer:'https://auth.openai.com',resource:'https://api.openai.com/v1',
    client_id:c.clientId,subject:c.subject,email:c.email,access_token:c.accessToken,refresh_token:c.refreshToken,
    id_token:c.idToken,scopes:c.scopes,expires_at:c.expiresAt,exported_at:Date.now()});
}
export function parseTransfer(value:unknown):CredentialTransfer {
  const v=value as CredentialTransfer;
  if(!v || v.format!=='chatgpt-gateway-siwc-v1' || v.issuer!=='https://auth.openai.com' || v.resource!=='https://api.openai.com/v1'
    || ![v.import_id,v.target_host_id,v.ext_agent_host_id,v.client_id,v.subject,v.access_token,v.refresh_token,v.id_token].every(string)
    || !/^[a-f0-9-]{36}$/.test(v.import_id) || v.client_id==='dynamic_agent_client'
    || (v.email!==undefined && !string(v.email))
    || !Number.isSafeInteger(v.expires_at) || v.expires_at<=0
    || !Number.isSafeInteger(v.exported_at) || v.exported_at<=0 || v.exported_at>Date.now()+60000
    || !Array.isArray(v.scopes) || !v.scopes.every(string)
    || !['resource.invoke','chatgpt.tokens.use.direct'].every(s=>v.scopes.includes(s))) throw new Error('invalid_credential_transfer');
  // Signature/nonce verification happens in the local OAuth flow. Import trusts
  // the authenticated SSH channel, not this payload decode as signature proof.
  let claims;
  try {claims=decodeJwt(v.id_token);} catch {throw new Error('invalid_id_token_metadata');}
  const audiences=Array.isArray(claims.aud)?claims.aud:[claims.aud];
  if(claims.iss!==v.issuer || claims.sub!==v.subject || !audiences.includes(v.client_id)) throw new Error('credential_identity_mismatch');
  return v;
}
// Called only with the gateway stopped, so no process can rotate these tokens concurrently.
export function importCredentials(store:Store,value:unknown) {
  const v=parseTransfer(value);
  if(store.get<string>('host_id')!==v.target_host_id) throw new Error('target_host_mismatch');
  const digest=createHash('sha256').update(JSON.stringify(v)).digest('hex');
  const marker='oauth_import:'+v.import_id;
  const seen=store.get<string>(marker);
  if(seen) {
    if(seen!==digest) throw new Error('import_id_conflict');
    return {alreadyImported:true}; // Never restore an old refresh token on a retry.
  }
  const previous=store.get<Registration>('registration');
  if(previous && (previous.clientId!==v.client_id || previous.subject!==v.subject)) throw new Error('registration_mismatch');
  const last=store.get<number>('oauth_import_exported_at');
  if(last!==undefined && v.exported_at<=last) throw new Error('stale_credential_transfer');
  const registration:Registration={clientId:v.client_id,subject:v.subject,...(v.email?{email:v.email}:{})};
  const credentials:Credentials={...registration,accessToken:v.access_token,refreshToken:v.refresh_token,
    idToken:v.id_token,scopes:v.scopes,expiresAt:v.expires_at};
  store.db.exec('BEGIN IMMEDIATE');
  try {
    store.seal('oauth_credentials',credentials);
    store.put('registration',registration);
    store.put('oauth_needs_login',false);
    store.put('inference_verified_at',null);
    store.put('oauth_imported_at',new Date().toISOString());
    store.put('oauth_import_exported_at',v.exported_at);
    store.put(marker,digest);
    store.db.exec('COMMIT');
  } catch(error) {store.db.exec('ROLLBACK');throw error;}
  return {alreadyImported:false};
}
