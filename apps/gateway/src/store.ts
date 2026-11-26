import { requestIdentity } from './request-grouping.js';
import { UsageCollector } from './usage.js';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID, createCipheriv, createDecipheriv } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const slowSqlThresholdMs = 1000;
function logSlowSql(sql: string, start: number) {
  const durationMs = performance.now() - start;
  if (durationMs > slowSqlThresholdMs) {
    console.info(JSON.stringify({ level: 'info', event: 'slow_sql', durationMs: Math.round(durationMs), sql }));
  }
}

function instrumentDatabase(db: DatabaseSync): DatabaseSync {
  const originalPrepare = db.prepare.bind(db);
  db.prepare = ((sql: string, ...args: Parameters<DatabaseSync['prepare']> extends [string, ...infer A] ? A : never) => {
    const statement = originalPrepare(sql, ...args);
    for (const method of ['all', 'get', 'iterate', 'run'] as const) {
      const original = statement[method].bind(statement);
      (statement as any)[method] = (...params: SQLInputValue[]) => {
        const start = performance.now();
        try { return original(...params); }
        finally { logSlowSql(sql, start); }
      };
    }
    return statement;
  }) as DatabaseSync['prepare'];
  const originalExec = db.exec.bind(db);
  db.exec = ((sql: string) => {
    const start = performance.now();
    try { return originalExec(sql); }
    finally { logSlowSql(sql, start); }
  }) as DatabaseSync['exec'];
  return db;
}

export const hashKey = (s: string) => createHash('sha256').update(s).digest('hex');
export class Store {
  db: DatabaseSync;
  constructor(dir: string, private encryptionKey: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const file = join(dir, 'gateway.sqlite');
    this.db = instrumentDatabase(new DatabaseSync(file));
    chmodSync(file, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS clients (id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT UNIQUE NOT NULL, prefix TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT, kind TEXT NOT NULL DEFAULT 'codex' CHECK(kind IN ('codex','anthropic')));
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY, created_at TEXT NOT NULL, client_id TEXT NOT NULL, method TEXT NOT NULL,
        path TEXT NOT NULL, model TEXT, session_id TEXT, request_body TEXT, status TEXT NOT NULL,
        http_status INTEGER, upstream_request_id TEXT, duration_ms INTEGER, first_byte_ms INTEGER,
        input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER, cached_tokens INTEGER,
        reasoning_tokens INTEGER, usage_json TEXT, error TEXT, response_bytes INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS requests_created ON requests(created_at DESC);
      CREATE INDEX IF NOT EXISTS requests_client ON requests(client_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS requests_thread_project_created ON requests(thread_id, created_at, project_path) WHERE thread_id IS NOT NULL AND project_path IS NOT NULL;
      CREATE TABLE IF NOT EXISTS response_chunks (request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE, seq INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(request_id,seq));`);
    this.migrateRequestGroups();
    if(!(this.db.prepare('PRAGMA table_info(clients)').all() as {name:string}[]).some(c=>c.name==='kind')) this.db.exec("ALTER TABLE clients ADD COLUMN kind TEXT NOT NULL DEFAULT 'codex'");
    this.db.prepare("UPDATE requests SET status='interrupted', error='gateway_restarted' WHERE status='pending'").run();
    this.repairCompletedStreams();
  }
  private migrateRequestGroups() {
    const columns=this.db.prepare('PRAGMA table_info(requests)').all() as {name:string}[];
    if(!columns.some(c=>c.name==='thread_id'))this.db.exec('ALTER TABLE requests ADD COLUMN thread_id TEXT');
    if(!columns.some(c=>c.name==='project_path'))this.db.exec('ALTER TABLE requests ADD COLUMN project_path TEXT');
    const missing=this.db.prepare('SELECT id,request_body FROM requests WHERE thread_id IS NULL AND request_body IS NOT NULL ORDER BY created_at,id').all() as {id:string;request_body:string}[];
    const update=this.db.prepare('UPDATE requests SET thread_id=?,project_path=? WHERE id=?');
    const projects=new Map<string,string>();
    for(const row of missing){
      const {threadId,projectPath}=requestIdentity(row.request_body);
      if(threadId&&projectPath&&!projects.has(threadId))projects.set(threadId,projectPath);
      update.run(threadId,projectPath,row.id);
    }
    for(const [threadId,projectPath] of projects)this.db.prepare('UPDATE requests SET project_path=? WHERE thread_id=? AND (project_path IS NULL OR project_path=?)').run(projectPath,threadId,projectPath);
  }
  private repairCompletedStreams() {
    const rows=this.db.prepare("SELECT id FROM requests WHERE status='incomplete' AND http_status=200 AND response_bytes>0").all() as {id:string}[];
    const chunks=this.db.prepare('SELECT data FROM response_chunks WHERE request_id=? ORDER BY seq');
    const update=this.db.prepare('UPDATE requests SET status=?,error=?,input_tokens=?,output_tokens=?,total_tokens=?,cached_tokens=?,reasoning_tokens=?,usage_json=? WHERE id=?');
    for(const row of rows) {
      const collector=new UsageCollector(true);
      for(const chunk of chunks.all(row.id) as {data:Uint8Array}[]) collector.feed(chunk.data);
      collector.end();
      if(collector.terminal!=='completed'&&collector.terminal!=='failed')continue;
      const usage=collector.fields();
      update.run(collector.terminal,collector.terminal==='completed'?null:'upstream_response_failed',usage.input_tokens,usage.output_tokens,usage.total_tokens,usage.cached_tokens,usage.reasoning_tokens,usage.usage_json,row.id);
    }
  }
  get<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key) as {value:string}|undefined;
    return row ? JSON.parse(row.value) : undefined;
  }
  put(key: string, value: unknown) { this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(key, JSON.stringify(value)); }
  seal(key: string, value: unknown) {
    const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', Buffer.from(this.encryptionKey, 'hex'), iv);
    cipher.setAAD(Buffer.from(key));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    this.put(key, { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: encrypted.toString('base64') });
  }
  unseal<T>(key: string): T | undefined {
    const value = this.get<{iv:string;tag:string;data:string}>(key); if (!value) return;
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(this.encryptionKey, 'hex'), Buffer.from(value.iv, 'base64'));
    decipher.setAAD(Buffer.from(key)); decipher.setAuthTag(Buffer.from(value.tag, 'base64'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(value.data, 'base64')), decipher.final()]).toString('utf8'));
  }
  createClient(name: string, kind: 'codex'|'anthropic' = 'codex') {
    const key = 'gw_' + randomBytes(32).toString('base64url'); const id = randomUUID();
    this.db.prepare('INSERT INTO clients (id,name,key_hash,prefix,created_at,kind) VALUES (?,?,?,?,?,?)').run(id, name, hashKey(key), key.slice(0, 10), new Date().toISOString(),kind);
    return {id, name, kind, key};
  }
  authenticate(key: string, kind: 'codex'|'anthropic' = 'codex') {
    return this.db.prepare('SELECT id,name,kind FROM clients WHERE key_hash=? AND revoked_at IS NULL AND kind=?').get(hashKey(key),kind) as {id:string;name:string;kind:'codex'|'anthropic'}|undefined;
  }
  clients() { return this.db.prepare('SELECT id,name,prefix,kind,created_at,revoked_at FROM clients ORDER BY created_at DESC').all(); }
  revoke(id: string) { return this.db.prepare('UPDATE clients SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(new Date().toISOString(),id).changes > 0; }
  begin(row: {id:string;clientId:string;method:string;path:string;body:string|null;model:string|null;sessionId:string|null}) {
    const identity=requestIdentity(row.body);
    const existing=identity.threadId?this.db.prepare('SELECT project_path FROM requests WHERE thread_id=? AND project_path IS NOT NULL ORDER BY created_at LIMIT 1').get(identity.threadId) as {project_path:string}|undefined:undefined;
    const project=existing?.project_path??identity.projectPath;
    if(identity.threadId&&project&&!existing)this.db.prepare('UPDATE requests SET project_path=? WHERE thread_id=? AND project_path IS NULL').run(project,identity.threadId);
    this.db.prepare('INSERT INTO requests (id,created_at,client_id,method,path,request_body,model,session_id,thread_id,project_path,status) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(row.id,new Date().toISOString(),row.clientId,row.method,row.path,row.body,row.model,row.sessionId,identity.threadId,project,'pending');
  }
  chunk(id: string, seq: number, data: Uint8Array) {
    this.db.prepare('INSERT INTO response_chunks VALUES (?,?,?)').run(id,seq,data);
  }
  finish(id: string, result: Record<string, string|number|null>) {
    const allowed = new Set(['status','http_status','upstream_request_id','duration_ms','first_byte_ms','input_tokens','output_tokens','total_tokens','cached_tokens','reasoning_tokens','usage_json','error','response_bytes']);
    const entries = Object.entries(result); if (entries.some(([k]) => !allowed.has(k))) throw new Error('Invalid audit field');
    this.db.prepare(`UPDATE requests SET ${entries.map(([k])=>`${k}=?`).join(',')} WHERE id=?`).run(...entries.map(([,v])=>v),id);
  }
  list(limit: number, offset: number, client = '', status = '') {
    return this.db.prepare(`SELECT r.id,r.created_at,c.name AS client,r.model,r.thread_id,r.project_path,r.status,r.http_status,r.duration_ms,r.first_byte_ms,r.input_tokens,r.output_tokens,r.total_tokens,r.cached_tokens,r.reasoning_tokens,r.response_bytes
      FROM requests r LEFT JOIN clients c ON c.id=r.client_id WHERE (?='' OR client_id=?) AND (?='' OR status=?) ORDER BY r.created_at DESC LIMIT ? OFFSET ?`).all(client,client,status,status,limit,offset);
  }
  detail(id: string) { return this.db.prepare('SELECT * FROM requests WHERE id=?').get(id); }
  chunks(id: string, after: number, limit: number) {
    return this.db.prepare('SELECT seq,data FROM response_chunks WHERE request_id=? AND seq>? ORDER BY seq LIMIT ?').all(id,after,limit) as {seq:number;data:Uint8Array}[];
  }
  stats() {
    return this.db.prepare(`SELECT COUNT(*) AS requests, SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN input_tokens IS NULL THEN 1 ELSE 0 END) AS unknown_usage,
      SUM(input_tokens) AS input_tokens,SUM(output_tokens) AS output_tokens,SUM(total_tokens) AS total_tokens,
      SUM(cached_tokens) AS cached_tokens,SUM(reasoning_tokens) AS reasoning_tokens FROM requests WHERE path IN ('/v1/responses','/v1/chat/completions')`).get();
  }
  close() { this.db.close(); }
}
