export class UsageCollector {
  private decoder = new TextDecoder(); private buffer = ''; private oversized = false;
  usage: Record<string, unknown> | null = null;
  terminal: 'completed'|'failed'|'incomplete'|null = null;
  parseLimited = false;
  constructor(private sse: boolean, private limit = 16 * 1024 * 1024) {}
  feed(chunk: Uint8Array) {
    this.buffer += this.decoder.decode(chunk, {stream:true});
    if (!this.sse) { if (this.buffer.length > this.limit) {this.buffer='';this.parseLimited=true;this.oversized=true;} return; }
    // Match LF or CRLF boundaries even when either is split across TCP chunks.
    let match: RegExpExecArray|null;
    while ((match = /\r?\n\r?\n/.exec(this.buffer))) {
      const event = this.buffer.slice(0,match.index); this.buffer = this.buffer.slice(match.index+match[0].length);
      if (!this.oversized) this.parse(event.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).replace(/^ /,'')).join('\n'));
      this.oversized=false;
    }
    if (this.buffer.length > this.limit) {this.buffer='';this.oversized=true;this.parseLimited=true;}
  }
  end() { this.buffer += this.decoder.decode(); if (!this.sse && !this.oversized) this.parse(this.buffer); }
  private parse(text: string) {
    try {
      const event = JSON.parse(text); const response = event.response ?? event;
      if (response.usage && typeof response.usage === 'object') this.usage = response.usage;
      if (event.type === 'response.completed' || (!this.sse && response.status === 'completed')) this.terminal='completed';
      if (event.type === 'response.failed' || event.type === 'error' || (!this.sse && response.status === 'failed')) this.terminal='failed';
      if (event.type === 'response.incomplete' || (!this.sse && response.status === 'incomplete')) this.terminal='incomplete';
    } catch { /* Non-JSON SSE data (including DONE) carries no authoritative usage. */ }
  }
  fields() {
    const n = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
    const u = this.usage as any;
    return { input_tokens:n(u?.input_tokens), output_tokens:n(u?.output_tokens), total_tokens:n(u?.total_tokens),
      cached_tokens:n(u?.input_tokens_details?.cached_tokens),reasoning_tokens:n(u?.output_tokens_details?.reasoning_tokens),usage_json:u?JSON.stringify(u):null };
  }
}
