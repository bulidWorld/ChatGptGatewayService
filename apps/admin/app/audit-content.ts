type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue => value !== null && typeof value === 'object' ? value as ObjectValue : {};
export function pretty(value: unknown): string {
  if (typeof value !== 'string') return JSON.stringify(value, null, 2) ?? '';
  try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
}
function content(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(content).filter(Boolean).join('\n\n');
  const item = object(value);
  if (typeof item.text === 'string') return item.text;
  if (item.content !== undefined) return content(item.content);
  // Preserve tool calls, images, reasoning and unfamiliar payloads instead of silently dropping them.
  return Object.keys(item).length ? pretty(item) : '';
}
export function inputText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  try {
    const body = object(JSON.parse(raw));
    const messages = body.input ?? body.messages;
    const parts = body.instructions ? [`[instructions]\n${content(body.instructions)}`] : [];
    if (Array.isArray(messages)) parts.push(...messages.map(item => {
      const message = object(item);
      return `${message.role ? `[${message.role}]\n` : ''}${content(item)}`;
    }));
    else if (messages !== undefined) parts.push(content(messages));
    return parts.join('\n\n') || pretty(raw);
  } catch { return raw; }
}
export function outputText(raw: string): string {
  if (!raw) return '';
  try { const value = JSON.parse(raw); return content(value.output ?? value.choices?.map((c: ObjectValue) => c.message ?? c.text) ?? value); } catch { /* SSE below */ }
  let finalOutput = '', deltas = '', completedItems = '';
  for (const event of raw.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') continue;
    try {
      const value = JSON.parse(data);
      if (value.response?.output) finalOutput = content(value.response.output);
      if (value.type === 'response.output_text.delta' || value.type === 'response.refusal.delta') deltas += value.delta ?? '';
      if (value.type === 'response.output_item.done') completedItems += content(value.item) + '\n\n';
      if (value.choices) for (const choice of value.choices) deltas += choice.delta?.content ?? '';
    } catch { /* Partial or non-JSON events remain available in the raw tab. */ }
  }
  return finalOutput || completedItems.trim() || deltas || raw;
}
