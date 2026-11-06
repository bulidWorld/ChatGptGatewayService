import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { Store } from './store.js';
const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const TOKEN_ENDPOINT = ISSUER + '/api/accounts/oauth/token';
const requiredScopes = ['chatgpt.tokens.use.direct','resource.invoke'];
interface Registration { clientId: string; subject: string; email?: string; }
interface Credentials extends Registration { accessToken: string; refreshToken: string; idToken: string; scopes: string[]; expiresAt: number; }
interface Attempt {state:string;nonce:string;verifier:string;expires:number;registration?:Registration;}
export interface AuthProvider { accessToken():Promise<string>; status():unknown; }
export class OAuthError extends Error { constructor(public code: string) {super(code);} }
export class OAuthService implements AuthProvider {
  private pending?: Attempt; private refreshPromise?: Promise<string>; private revision = 0; private disconnecting = false; private attemptVersion = 0;
  private jwks?: ReturnType<typeof createRemoteJWKSet>;
  constructor(private store: Store, private callback: string, private http: typeof fetch = fetch,
    private verify?: (token:string, audience:string)=>Promise<JWTPayload>) {
    if (!store.get('host_id')) store.put('host_id','urn:uuid:'+randomUUID());
    // Detect a changed encryption key at startup, rather than silently replacing credentials.
    store.unseal<Credentials>('oauth_credentials');
  }
  status() {
    const registration = this.store.get<Registration>('registration');
    const credentials = this.store.unseal<Credentials>('oauth_credentials');
    return { connected:!!credentials, needsLogin:!!this.store.get('oauth_needs_login'),
      email:registration?.email ?? null, expiresAt:credentials?.expiresAt ?? null,
      inferenceVerifiedAt:this.store.get('inference_verified_at') ?? null,
      importedAt:this.store.get('oauth_imported_at') ?? null,
      pending:!!this.pending && this.pending.expires>Date.now() };
  }
  start() {
    if (this.disconnecting) throw new OAuthError('disconnect_in_progress');
    ++this.attemptVersion;
    const registration = this.store.get<Registration>('registration');
    const attempt: Attempt = {state:randomBytes(32).toString('base64url'),nonce:randomBytes(32).toString('base64url'),verifier:randomBytes(32).toString('base64url'),expires:Date.now()+600000,registration};
    this.pending=attempt;
    const url = new URL(ISSUER+'/api/accounts/authorize');
    url.search = new URLSearchParams({client_id:registration?.clientId ?? 'dynamic_agent_client',
      ext_agent_host_id:this.store.get<string>('host_id')!,response_type:'code',redirect_uri:this.callback,
      scope:'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',resource:RESOURCE,
      state:attempt.state,nonce:attempt.nonce,code_challenge_method:'S256',
      code_challenge:createHash('sha256').update(attempt.verifier).digest('base64url'),
      ...(!registration?{agent_name_hint:'ChatGptGatewayService'}:{}),
      ...(registration?.email?{login_hint:registration.email}:{})}).toString();
    return {url:url.toString(),expiresAt:attempt.expires,callback:this.callback};
  }
  private async metadata() {
    const response = await this.http(ISSUER+'/.well-known/openid-configuration',{signal:AbortSignal.timeout(15000),redirect:'error'});
    if (!response.ok) throw new OAuthError('oidc_discovery_failed');
    const data = await response.json() as any;
    if (data.issuer !== ISSUER) throw new OAuthError('invalid_issuer');
    return data;
  }
  private trustedEndpoint(value: string): URL {
    const url = new URL(value);
    if (url.origin !== ISSUER || url.username || url.password) throw new OAuthError('invalid_oidc_endpoint');
    return url;
  }
  private async validate(token: string, audience: string) {
    if (this.verify) return this.verify(token,audience);
    if (!this.jwks) this.jwks=createRemoteJWKSet(this.trustedEndpoint((await this.metadata()).jwks_uri));
    return (await jwtVerify(token,this.jwks,{issuer:ISSUER,audience,algorithms:['RS256'],requiredClaims:['sub','exp','iat','nonce']})).payload;
  }
  private async exchange(params: Record<string,string>) {
    const response = await this.http(TOKEN_ENDPOINT,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({...params,resource:RESOURCE}),signal:AbortSignal.timeout(20000),redirect:'error'});
    if (!response.ok) {
      const body = await response.json().catch(()=>({})) as any;
      throw new OAuthError(body.error==='invalid_grant'?'reauthorization_required':'token_exchange_failed');
    }
    return await response.json() as any;
  }
  private credentials(data: any, registration: Registration, previous?: Credentials): Credentials {
    const scopes = typeof data.scope==='string' ? data.scope.split(' ') : previous?.scopes ?? [];
    if (!requiredScopes.every(s=>scopes.includes(s))) throw new OAuthError('plan_permission_missing');
    if (typeof data.access_token!=='string' || !data.access_token || String(data.token_type).toLowerCase()!=='bearer' || !Number.isFinite(data.expires_in) || data.expires_in<=0) throw new OAuthError('invalid_token_response');
    const refreshToken=data.refresh_token ?? previous?.refreshToken;
    if (typeof refreshToken!=='string' || !refreshToken) throw new OAuthError('refresh_token_missing');
    return {...registration,accessToken:data.access_token,refreshToken,idToken:data.id_token??previous?.idToken??'',scopes,expiresAt:Date.now()+data.expires_in*1000};
  }
  async complete(query: Record<string,string|undefined>) {
    const attempt=this.pending;
    if (!attempt || !query.state || query.state!==attempt.state || Date.now()>attempt.expires) throw new OAuthError('invalid_or_expired_state');
    this.pending=undefined;
    if (query.error) throw new OAuthError('authorization_declined');
    const clientId=query.client_id??attempt.registration?.clientId;
    if (!query.code || !clientId || clientId==='dynamic_agent_client' || (attempt.registration && clientId!==attempt.registration.clientId)) throw new OAuthError('invalid_callback');
    const revision=this.revision, attemptVersion=this.attemptVersion;
    const data=await this.exchange({grant_type:'authorization_code',client_id:clientId,code:query.code,code_verifier:attempt.verifier,redirect_uri:this.callback});
    if (typeof data.id_token!=='string') throw new OAuthError('id_token_missing');
    const claims=await this.validate(data.id_token,clientId);
    if (claims.nonce!==attempt.nonce || !claims.sub || (attempt.registration && claims.sub!==attempt.registration.subject)) throw new OAuthError('identity_mismatch');
    const registration={clientId,subject:claims.sub,email:typeof claims.email==='string'?claims.email:undefined};
    const credentials=this.credentials(data,registration);
    if (revision!==this.revision || this.disconnecting || attemptVersion!==this.attemptVersion) throw new OAuthError('authorization_cancelled');
    this.revision++;
    this.store.seal('oauth_credentials',credentials);this.store.put('registration',registration);
    this.store.put('oauth_needs_login',false);this.store.put('inference_verified_at',null);
  }
  async accessToken(): Promise<string> {
    if (this.disconnecting) throw new OAuthError('disconnect_in_progress');
    const credentials=this.store.unseal<Credentials>('oauth_credentials');
    if (!credentials || this.store.get('oauth_needs_login')) throw new OAuthError('reauthorization_required');
    if (credentials.expiresAt>Date.now()+60000) return credentials.accessToken;
    if (!this.refreshPromise) this.refreshPromise=this.refresh(credentials).finally(()=>{this.refreshPromise=undefined;});
    return this.refreshPromise;
  }
  private async refresh(previous: Credentials) {
    const revision=this.revision;
    try {
      const data=await this.exchange({grant_type:'refresh_token',client_id:previous.clientId,refresh_token:previous.refreshToken});
      const next=this.credentials(data,previous,previous);
      if (revision!==this.revision) throw new OAuthError('authorization_cancelled');
      this.store.seal('oauth_credentials',next);return next.accessToken;
    } catch(error) {
      if (revision===this.revision && error instanceof OAuthError && ['reauthorization_required','plan_permission_missing'].includes(error.code)) this.store.put('oauth_needs_login',true);
      throw error;
    }
  }
  async disconnect() {
    if (this.disconnecting) throw new OAuthError('disconnect_in_progress');
    this.disconnecting=true;this.pending=undefined;
    // Wait for a rotating refresh to settle before reading the token to revoke.
    await this.refreshPromise?.catch(()=>{});
    ++this.revision;
    const credentials=this.store.unseal<Credentials>('oauth_credentials');
    let remoteRevoked=!credentials;
    if (credentials) {
      try {
        const endpoint=this.trustedEndpoint((await this.metadata()).revocation_endpoint);
        const response=await this.http(endpoint,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token:credentials.refreshToken,token_type_hint:'refresh_token',client_id:credentials.clientId}),redirect:'error',signal:AbortSignal.timeout(15000)});
        remoteRevoked=response.status===200;
      } catch {remoteRevoked=false;}
    }
    this.store.db.prepare('DELETE FROM settings WHERE key=?').run('oauth_credentials');
    this.store.put('oauth_needs_login',false);this.store.put('inference_verified_at',null);
    this.disconnecting=false;
    return {remoteRevoked};
  }
}
