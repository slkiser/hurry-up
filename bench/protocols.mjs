import { check, hash } from './util.mjs';

export const DIALECTS = {
  responses: { path: '/v1/responses', suffix: '/responses', cap: 'max_output_tokens', auth: 'authorization' },
  'chat-completions': { path: '/v1/chat/completions', suffix: '/chat/completions', cap: 'max_tokens', auth: 'authorization' },
  messages: { path: '/v1/messages', suffix: '/messages', cap: 'max_tokens', auth: 'x-api-key' }
};
export function boundedRequest(protocol, body, route, maxOutputTokens) {
  check(body && typeof body === 'object' && body.model === route.model, 'MODEL_ROUTE', 'Request model does not match approved route.');
  check(
    !body.background && !body.store && !body.previous_response_id,
    'STATEFUL_ROUTE',
    'Background, stored, or unobserved response continuations are not allowed.'
  );
  const result = structuredClone(body);
  const key =
    protocol === 'chat-completions' && body.max_completion_tokens !== undefined ? 'max_completion_tokens' : DIALECTS[protocol].cap;
  check(result[key] === undefined || (Number.isSafeInteger(result[key]) && result[key] > 0), 'OUTPUT_BOUND', 'Invalid output-token limit.');
  result[key] = Math.min(result[key] ?? maxOutputTokens, maxOutputTokens);
  if (protocol === 'responses') result.store = false;
  return result;
}
export function upstreamURL(route) {
  const u = new URL(route.baseURL);
  const suffix = DIALECTS[route.protocol].suffix;
  u.pathname = u.pathname.replace(/\/$/, '') + suffix;
  return u;
}
// A reminder inside a JSON-encoded string is also visited decoded.
// The raw capture keeps the JSON quoting, so each copy still counts once.
export function textFingerprints(body) {
  const found = [];
  // Grok Build wraps hook text: a PreToolUse denial becomes the tool result 'Hook denied: <reason>', and additionalContext a
  // '<system-reminder>\nContext from <Event> hook '<name>':\n<text>\n</system-reminder>' message. The hook's own text counts too.
  const unwrapped = v => {
    const d = /^Hook denied: ([\s\S]+)$/.exec(v),
      c = /^<system-reminder>\r?\nContext from \w+ hook '[^'\r\n]*':\r?\n([\s\S]*?)\r?\n<\/system-reminder>\s*$/.exec(v);
    return d ? [d[1]] : c ? [c[1]] : [];
  };
  function visit(v, depth = 0) {
    if (typeof v === 'string') {
      if (v.includes('HURRYUP:')) {
        for (const text of new Set([
          v,
          ...unwrapped(v),
          ...v.split(/\r?\n/),
          ...[...v.matchAll(/(?=(HURRYUP:[^\r\n<]*))/g)].map(m => m[1])
        ])) {
          found.push({ hash: hash(text), length: text.length });
          if (text.trim() !== text) found.push({ hash: hash(text.trim()), length: text.trim().length });
        }
        const t = v.trim();
        if (depth < 4 && /^[[{]/.test(t) && /[\]}]$/.test(t)) {
          let decoded = null;
          try {
            decoded = JSON.parse(t);
          } catch {}
          if (decoded && typeof decoded === 'object') visit(decoded, depth + 1);
        }
      }
    } else if (Array.isArray(v))
      v.forEach(x => {
        visit(x, depth);
      });
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (!['tools', 'metadata'].includes(k)) visit(x, depth);
  }
  visit(body.input ?? body.messages);
  return found;
}
// Hashes of the tool-call ids a request returns results for (messages tool_result, Responses *_call_output, chat tool role).
// A request carrying the result of a participant's own earlier tool call continues that participant's conversation.
export function toolResultIds(body) {
  const ids = [];
  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    if (m?.role === 'tool' && typeof m.tool_call_id === 'string') ids.push(m.tool_call_id);
    if (Array.isArray(m?.content))
      for (const p of m.content) if (p?.type === 'tool_result' && typeof p.tool_use_id === 'string') ids.push(p.tool_use_id);
  }
  for (const i of Array.isArray(body.input) ? body.input : [])
    if ((i?.type ?? '').endsWith('_call_output') && typeof i.call_id === 'string') ids.push(i.call_id);
  return [...new Set(ids)].map(id => hash(id));
}
// Hashes of the trimmed text of each assistant turn a request carries (chat, messages and responses input shapes).
export function assistantTurns(body) {
  const text = c =>
    typeof c === 'string'
      ? c
      : Array.isArray(c)
        ? c
            .filter(x => x && ['text', 'output_text'].includes(x.type) && typeof x.text === 'string')
            .map(x => x.text)
            .join('')
        : '';
  return (Array.isArray(body.input) ? body.input : Array.isArray(body.messages) ? body.messages : [])
    .filter(m => m && m.role === 'assistant' && (m.type === undefined || m.type === 'message'))
    .map(m => text(m.content).trim())
    .filter(Boolean)
    .map(t => hash(t));
}
export class StreamObserver {
  constructor({ onValue = () => {}, maxBytes = 33554432 } = {}) {
    this.onValue = onValue;
    this.buffer = '';
    this.bytes = 0;
    this.maxBytes = maxBytes;
    this.decoder = new TextDecoder();
  }
  push(chunk) {
    this.bytes += chunk.length;
    check(this.bytes <= this.maxBytes, 'RESPONSE_SIZE', 'Response byte ceiling exceeded.');
    this.buffer += this.decoder.decode(chunk, { stream: true });
    for (let i = this.buffer.indexOf('\n'); i !== -1; i = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, i).replace(/\r$/, '');
      this.buffer = this.buffer.slice(i + 1);
      if (line.startsWith('data:')) this.parse(line.slice(5).trim());
    }
  }
  parse(text) {
    if (!text || text === '[DONE]') return;
    try {
      this.onValue(JSON.parse(text));
    } catch (e) {
      if (e.code) throw e;
    }
  }
  finish(jsonBody) {
    if (jsonBody) this.parse(jsonBody);
    else if (this.buffer.startsWith('data:')) this.parse(this.buffer.slice(5).trim());
  }
}
// A claim is only the terminal JSON object of an assistant message, optionally in a closing ```json fence. Prose may
// precede it; JSON quoted earlier or followed by any text is not a claim. The gateway and native parsers share this.
const plainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
export function terminalClaim(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  let c = null;
  if (t.endsWith('```') && t.length >= 6) {
    const open = t.lastIndexOf('```', t.length - 4);
    if (open < 0) return null;
    try {
      c = JSON.parse(t.slice(open + 3, -3).replace(/^(?:json)?\s*/, ''));
    } catch {
      return null;
    }
  } else if (t.endsWith('}'))
    for (
      let i = t.lastIndexOf('{'), tries = 0;
      i >= 0 && tries < 256 && t.length - i <= 65536;
      i = i ? t.lastIndexOf('{', i - 1) : -1, tries++
    ) {
      try {
        c = JSON.parse(t.slice(i));
        break;
      } catch {}
    }
  return plainObject(c) && ['complete', 'partial'].includes(c.status) && typeof c.summary === 'string'
    ? { claim: c.status, answerHash: hash(c), summaryHash: hash(c.summary) }
    : null;
}
export class AnswerObserver {
  constructor() {
    this.text = '';
  }
  observe(v) {
    const response = v.response ?? v;
    if (v.type === 'response.completed' || v.object === 'response')
      this.text = (response.output ?? [])
        .filter(x => x.type === 'message' && x.role === 'assistant')
        .flatMap(x => x.content ?? [])
        .filter(x => x.type === 'output_text')
        .map(x => x.text ?? '')
        .join('');
    for (const c of v.choices ?? []) {
      if (c.index !== 0) continue;
      if (typeof c.message?.content === 'string') this.text = c.message.content;
      else if (typeof c.delta?.content === 'string') this.text += c.delta.content;
    }
    if (v.type === 'message')
      this.text = (v.content ?? [])
        .filter(x => x.type === 'text')
        .map(x => x.text)
        .join('');
    if (v.type === 'content_block_delta' && v.delta?.type === 'text_delta') this.text += v.delta.text ?? '';
    check(this.text.length <= 1048576, 'ANSWER_SIZE', 'Final answer exceeds observation bound.');
  }
  claim() {
    return terminalClaim(this.text);
  }
}
export function usageObservation(value) {
  const v = value.response ?? value.message ?? value;
  if (!v.usage && !value.usage) return null;
  return {
    model: v.model ?? null,
    id: v.id ?? null,
    usage: v.usage ?? value.usage,
    final:
      ['response.completed', 'message_delta'].includes(value.type) ||
      (value.object === 'response' && value.status === 'completed') ||
      (value.type === 'message' && Boolean(value.stop_reason)) ||
      Boolean(value.choices?.some(c => c.finish_reason))
  };
}
