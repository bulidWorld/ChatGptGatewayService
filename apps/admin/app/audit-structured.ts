export type Field = { label: string; value: string; long?: boolean };
export type Block = { title: string; type: string; role?: string; fields: Field[] };
const obj = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const display = (v: unknown): string => typeof v === 'string' ? v : JSON.stringify(v, null, 2) ?? '';
const field = (label: string, value: unknown): Field => ({label, value: display(value), long: display(value).length > 500});
function itemBlock(value: unknown, index: number): Block {
  const item = obj(value), type = String(item.type ?? 'message'), role = item.role ? ` · ${item.role}` : '';
  const fields: Field[] = [];
  if (item.name) fields.push(field('工具', item.name));
  if (item.call_id) fields.push(field('调用 ID', item.call_id));
  if (item.arguments !== undefined) fields.push(field('参数', item.arguments));
  if (item.output !== undefined) fields.push(field('结果', item.output));
  if (item.summary !== undefined) fields.push(field('摘要', item.summary));
  if (item.content !== undefined) {
    const parts = Array.isArray(item.content) ? item.content : [item.content];
    parts.forEach((part, i) => {
      const p = obj(part);
      const label = `${p.type ?? '内容'}${parts.length > 1 ? ` ${i + 1}` : ''}`;
      fields.push(field(label, p.text ?? p.image_url ?? p.input_audio ?? (Object.keys(p).length ? p : part)));
    });
  }
  for (const [key, val] of Object.entries(item)) if (!['type','role','name','call_id','arguments','output','summary','content'].includes(key)) fields.push(field(key, val));
  if (!fields.length) fields.push(field('内容', value));
  return {title: `${index + 1}. ${type}${role}`, type, role: item.role ? String(item.role) : undefined, fields};
}
export function parseInput(raw: unknown): {fields: Field[]; blocks: Block[]} | null {
  if (typeof raw !== 'string') return null;
  try {
    const body = obj(JSON.parse(raw));
    if (!Object.keys(body).length) return null;
    const fields = Object.entries(body).filter(([k]) => !['input','messages'].includes(k)).map(([k,v]) => field(k,v));
    const input = body.input ?? body.messages;
    const blocks = Array.isArray(input) ? input.map(itemBlock) : input === undefined ? [] : [itemBlock({content:input},0)];
    return {fields, blocks};
  } catch { return null; }
}
export function parseOutput(raw: string): {fields: Field[]; blocks: Block[]} | null {
  if (!raw) return null;
  try {
    const body = obj(JSON.parse(raw));
    if (!Object.keys(body).length) return null;
    const fields = Object.entries(body).filter(([k]) => !['output','choices'].includes(k)).map(([k,v]) => field(k,v));
    const items = body.output ?? body.choices;
    return {fields,blocks:Array.isArray(items) ? items.map(itemBlock) : []};
  } catch { /* SSE */ }
  const events: Record<string, unknown>[] = [];
  for (const part of raw.split(/\r?\n\r?\n/)) {
    const data = part.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') continue;
    try { events.push(obj(JSON.parse(data))); } catch { /* partial preview */ }
  }
  if (!events.length) return null;
  const final = [...events].reverse().find(e => obj(e.response).output || e.type === 'response.failed');
  const response = obj(final?.response);
  const items = Array.isArray(response.output) ? response.output : events.filter(e => e.type === 'response.output_item.done').map(e => e.item);
  const fields = Object.entries(response).filter(([k]) => k !== 'output').map(([k,v]) => field(k,v));
  if (!items.length) {
    const delta = events.map(e => e.type === 'response.output_text.delta' || e.type === 'response.refusal.delta' ? String(e.delta ?? '') : Array.isArray(e.choices) ? e.choices.map(c => String(obj(obj(c).delta).content ?? '')).join('') : '').join('');
    if (delta) return {fields,blocks:[{title:'输出文本',type:'message',role:'assistant',fields:[field('内容',delta)]}]};
  }
  if (final?.type === 'response.failed' && !fields.length) fields.push(field('错误', final));
  return {fields,blocks:items.map(itemBlock)};
}
