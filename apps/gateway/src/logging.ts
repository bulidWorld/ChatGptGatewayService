import { appendFileSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

const retentionMs = 7 * 24 * 60 * 60 * 1000;
type Category = 'business' | 'error' | 'http';
export class ServiceLogger {
  private pendingHttp = new Set<() => void>();
  private timer: ReturnType<typeof setInterval>;
  constructor(readonly directory: string, private maxBytes = 20 * 1024 * 1024, private now = Date.now) {
    mkdirSync(directory, { recursive: true, mode: 0o750 });
    this.cleanup();
    for (const category of ['business', 'error', 'http']) appendFileSync(join(directory, `${category}.log`), '', { mode: 0o640 });
    this.timer = setInterval(() => {
      try { this.cleanup(); } catch (error) { this.error('log_cleanup_failed', error); }
    }, 60 * 60 * 1000);
    this.timer.unref();
  }
  close() { clearInterval(this.timer); for (const complete of this.pendingHttp) complete(); }
  private cleanup() {
    for (const name of readdirSync(this.directory)) {
      if (!/^(business|error|http)\.log\.\d{13}\.[a-f0-9-]+$/.test(name)) continue;
      const timestamp = Number(name.split('.')[2]);
      if (timestamp <= this.now() - retentionMs) unlinkSync(join(this.directory, name));
    }
    // Rotate idle files too, so old entries expire even without new traffic.
    for (const category of ['business', 'error', 'http'] as const) this.rotate(category, 0);
  }
  private rotate(category: Category, bytes: number) {
    const path = join(this.directory, `${category}.log`);
    let stat;
    try { stat = statSync(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (stat.size && (stat.size + bytes > this.maxBytes || new Date(stat.mtimeMs).toISOString().slice(0, 10) !== new Date(this.now()).toISOString().slice(0, 10))) {
      if (stat.mtimeMs <= this.now() - retentionMs) unlinkSync(path);
      else renameSync(path, `${path}.${Math.floor(stat.mtimeMs)}.${randomUUID()}`);
    }
  }
  private write(category: Category, event: string, fields: Record<string, unknown>) {
    const line = JSON.stringify({ ...fields, time: new Date(this.now()).toISOString(), level: category === 'error' ? 'error' : 'info', event }) + '\n';
    if (category === 'error') process.stderr.write(line);
    try {
      this.rotate(category, Buffer.byteLength(line));
      appendFileSync(join(this.directory, `${category}.log`), line, { mode: 0o640 });
    } catch (error) {
      process.stderr.write(JSON.stringify({ time: new Date().toISOString(), event: 'log_write_failed', stack: error instanceof Error ? error.stack : new Error(String(error)).stack }) + '\n');
    }
  }
  business(event: string, fields: Record<string, unknown> = {}) { this.write('business', event, fields); }
  error(event: string, error: unknown, fields: Record<string, unknown> = {}) {
    const exception = error instanceof Error ? error : new Error(String(error));
    this.write('error', event, { ...fields, name: exception.name, message: exception.message, stack: exception.stack ?? new Error(exception.message).stack,
      ...(exception.cause instanceof Error ? { cause: { message: exception.cause.message, stack: exception.cause.stack } } : {}) });
  }
  http(incoming: IncomingMessage, outgoing: ServerResponse, requestId: string, listener = 'gateway') {
    const start = performance.now();
    let logged = false;
    const complete = () => {
      if (logged) return;
      logged = true;
      this.pendingHttp.delete(complete);
      outgoing.off('finish', complete);
      outgoing.off('close', complete);
      this.write('http', 'http_request', { requestId, listener, method: incoming.method, path: incoming.url?.split('?')[0],
        status: outgoing.statusCode, durationMs: Math.round(performance.now() - start), remoteAddress: incoming.socket.remoteAddress,
        aborted: !outgoing.writableFinished });
    };
    this.pendingHttp.add(complete);
    outgoing.once('finish', complete);
    outgoing.once('close', complete);
  }
}
