import { source } from './t3-evidence.mjs';
// Whether `prompt` is what T3 sent the CLI for message `p` (ProviderTurnStartService and the Claude and Codex adapters):
//  - context links ([label](t3-context://v1/<kind>/<id>)) become notes ([<Kind>: <label>; ref=<id>]), and the linked
//    payloads follow in one <t3_context version="1"> block at the end (composerContextReferences.ts);
//  - context handed over from an earlier CLI, or a note that T3 restarted, comes first: "<context>\n\nUser message:\n<text>";
//  - Claude trims the whole text and may start it with "Ultrathink:\n"; a $skill mention becomes /skill (Codex keeps $skill);
//    after other text, the last one is sent again with what follows it, as a block of its own that Claude's prompt has on a
//    line after the whole text, and an earlier mention of a skill only the user may start names its file
//    (ClaudeSkillDispatch, 0.1.2);
//  - each attachment adds "\n\n[Attached <type> "<name>" is saved at: <path>]", a captured window its data block.
// Anything else does not match: a request that sets a limit is then refused, never read from the prompt.
const LINK = /!?\[[^\]\n]{0,512}\]\((t3-context:\/\/v1\/[^\s)]{1,200})\)|\[Assistant quote\]\((t3-citation:\/\/v1\/[^\s)]{1,65536})\)/g;
const CITATION_FIELDS = new Set(['text', 'start', 'end', 'prefix', 'suffix', 'comment']);
function validCitation(href) {
  try {
    const url = new URL(href);
    if (url.protocol !== 't3-citation:' || url.hostname !== 'v1' || url.username || url.password || url.port || url.hash) return false;
    const parts = href.slice('t3-citation://v1/'.length).split('?', 1)[0].split('/');
    if (parts.length !== 3) return false;
    for (const part of parts) decodeURIComponent(part);
    const fields = new Set(CITATION_FIELDS);
    for (const [key, value] of url.searchParams) {
      if (!fields.delete(key) || ((key === 'start' || key === 'end') && !/^\d{1,16}$/.test(value))) return false;
    }
    fields.delete('comment');
    return fields.size === 0;
  } catch {
    return false;
  }
}
const MENTION =
  /(^|\s)\p{Sc}(?![0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?(?:\s|$))(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9:_-]*)(?=\s|$)/gu;
const WRAP = '\n\nUser message:\n';
const AGENT_PREFIX = '[T3 Code: the agent in T3 thread "';
const AGENT_TOOL_PREFIX = "[T3 Code: this message came through T3 Code's tools,";
export const AGENT_TOOL = AGENT_TOOL_PREFIX + ' not from the user typing in this chat.]\n\n';
export const AGENT_SENDER =
  /^\[T3 Code: the agent in T3 thread "([^"\s\p{Cc}]{1,512})"(?: on linked environment "([^"\s\p{Cc}]{1,512})")? sent this message, not the user\.\]\n\n/u;
const escape = text => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
const INVOKED = '(?: \\[The user invoked this skill\\. Follow the instructions at: [^\\n]*?\\])?';
const literal = text => {
  let out = '',
    at = 0;
  for (const m of text.matchAll(MENTION)) {
    out += escape(text.slice(at, m.index)) + (m[1] ? '\\s*' : '') + `[\\p{Sc}/]${escape(m[2])}${INVOKED}`;
    at = m.index + m[0].length;
  }
  return out + escape(text.slice(at));
};
function textPattern(text) {
  const citations = new Map();
  let out = '',
    at = 0,
    links = 0;
  for (const m of text.matchAll(LINK)) {
    if (m[2]) {
      if (!validCitation(m[2])) continue;
      if (!citations.has(m[0])) citations.set(m[0], citations.size + 1);
      out += literal(text.slice(at, m.index)) + `\\[assistant-quote-${citations.get(m[0])}\\]`;
    } else {
      const [kind, id, extra] = m[1].slice('t3-context://v1/'.length).split('/');
      if (extra !== undefined || !/^[a-z][a-z0-9-]{0,39}$/.test(kind ?? '') || !/^[a-z0-9_-]{1,128}$/i.test(id ?? '')) continue;
      out += literal(text.slice(at, m.index)) + `\\[[^\\]\\n]*; ref=${escape(id)}\\]`;
      links++;
    }
    at = m.index + m[0].length;
  }
  out += literal(text.slice(at));
  // T3 escapes angle brackets in the citation JSON and appends the context block last.
  if (citations.size) out += '\\n\\n<assistant_citations>\\n[^\\n]+\\n\\[[^<>]*\\]\\n</assistant_citations>';
  if (links) out += '\\n\\n<t3_context version="1">\\n[\\s\\S]*\\n</t3_context>';
  return new RegExp(`^\\s*${out}\\s*$`, 'u');
}
function withoutAttachments(text, count) {
  for (let i = 0; i < 2 * count; i++) {
    const captured = text.endsWith('\nEnd untrusted captured-window data.')
      ? text.lastIndexOf('Untrusted captured-window data follows as JSON.')
      : -1;
    const at = captured >= 0 ? captured : text.lastIndexOf('[Attached ');
    if (at < 0 || (captured < 0 && !/^\[Attached [a-z]+ "[^\n]*" is saved at: [^\n]*\]$/.test(text.slice(at)))) break;
    text = text.slice(0, at).replace(/\n\n$/, '');
  }
  return text;
}
// Claude's prompt for a $skill mention after other text: the whole text, then on a line of its own "/<skill><what follows it>",
// which the whole text ends with. The whole text, or null.
function dispatched(prompt) {
  for (let i = prompt.lastIndexOf('\n/'), n = 0; i >= 0 && n < 16; i = i > 0 ? prompt.lastIndexOf('\n/', i - 1) : -1, n++) {
    const whole = prompt.slice(0, i),
      command = prompt.slice(i + 1);
    if (
      /^\/[a-zA-Z0-9][a-zA-Z0-9:_-]*(?:\s|$)/.test(command) &&
      whole.endsWith(command) &&
      /(?:^|\s)$/.test(whole.slice(0, -command.length))
    )
      return whole;
  }
  return null;
}
// ACP concatenates optional app context, the request and runtime information without a separator. Return every valid
// unwrapped candidate (preserving literal user `<external_*>` text when no outer app context was prepended) so `sameText`
// still runs attachment and handoff (`User message:`) checks on each candidate.
export function acpVariants(prompt) {
  const trimmed = prompt.trim();
  let withoutRuntime = trimmed;
  const runtime = trimmed.lastIndexOf("<runtime_info>In case you're asked: you are running in T3 Code through the ");
  if (runtime >= 0 && runtime > trimmed.lastIndexOf('</user_request>')) {
    const suffix = trimmed.slice(runtime);
    const end = suffix.indexOf('</runtime_info>');
    if (end < 0) return [];
    let rest = suffix.slice(end + '</runtime_info>'.length);
    for (const name of ['pull_request_linking', 't3_feedback', 'workspace_folders']) {
      // Some builds append the feedback cue as a single instruction line.
      if (name === 't3_feedback' && !rest.startsWith('\n<t3_feedback>')) {
        rest = rest.replace(/^\n[^\n<>]*\bt3_feedback\b[^\n<>]*(?=\n|$)/, '');
        continue;
      }
      const start = (name === 't3_feedback' ? '\n' : '\n\n') + `<${name}>`;
      if (!rest.startsWith(start)) continue;
      const close = `</${name}>`,
        at = rest.indexOf(close);
      if (at < 0) return [];
      rest = rest.slice(at + close.length);
    }
    if (rest) return [];
    withoutRuntime = trimmed.slice(0, runtime).trimEnd();
  }
  const unwrapInstructions = text => {
    const instructions = /^<(t3_code_(?:orchestration_)?instructions)>/.exec(text);
    if (!instructions) return text;
    const end = `</${instructions[1]}>`,
      at = text.indexOf(end);
    const start = '\n\n<user_request>\n',
      close = '\n</user_request>';
    if (at < 0 || !text.startsWith(start, at + end.length) || !text.endsWith(close)) return null;
    return text.slice(at + end.length + start.length, -close.length);
  };
  const withoutOverride = text => {
    if (!text.startsWith('<agent_delegation_override>')) return null;
    const close = '</agent_delegation_override>',
      at = text.slice(0, 65536).indexOf(close);
    if (at < 0 || text.slice(0, at).includes(AGENT_PREFIX) || text.slice(0, at).includes(AGENT_TOOL_PREFIX)) return null;
    return text.slice(at + close.length).replace(/^\n{1,2}/, '');
  };
  const out = new Set();
  let cursor = withoutRuntime;
  for (let n = 0; n <= 16; n++) {
    const unwrapped = unwrapInstructions(cursor);
    if (unwrapped !== null && unwrapped !== trimmed) out.add(unwrapped);
    // An adapter may add one leading override outside the instructions or just inside the request. The recorded
    // message may also contain it literally, so keep the original candidate as well.
    if (unwrapped !== null) {
      const stripped = withoutOverride(unwrapped);
      if (stripped !== null) {
        const body = unwrapped === cursor ? unwrapInstructions(stripped) : stripped;
        if (body !== null && (unwrapped !== cursor || body !== stripped)) out.add(body);
      }
    }
    const external = /^<(external_[\w-]+)(?: updated_at="[^"\n]*")?>/.exec(cursor);
    if (!external) break;
    const end = `</${external[1]}>`,
      at = cursor.indexOf(end);
    if (at < 0) break;
    cursor = cursor.slice(at + end.length).trimStart();
  }
  return [...out];
}
const agentBanner = text => text.startsWith(AGENT_PREFIX) || text.startsWith(AGENT_TOOL_PREFIX);
const BARRIER = new RegExp(
  `\\s*(?:Ultrathink:\\n\\s*)?(?:${escape(AGENT_PREFIX)}|${escape(AGENT_TOOL_PREFIX)}|<(?:agent_delegation_override>|external_|t3_code_))`,
  'y'
);
function* deliveries(text) {
  yield* new Set([text, text.replace(/^Ultrathink:\n/, '')]);
  let last = text.lastIndexOf(WRAP);
  if (last < 0) return;
  // Quoted banners in history are harmless. At a delivery boundary the entire body belongs to that sender,
  // including any later "User message:" lines. Only acpVariants may remove an outer envelope or override.
  for (let i = -1; i < last; i = text.indexOf(WRAP, i + 1)) {
    BARRIER.lastIndex = i < 0 ? 0 : i + WRAP.length;
    if (BARRIER.test(text)) {
      last = i;
      break;
    }
  }
  for (let i = last, n = 0; i >= 0 && n < 16; i = i > 0 ? text.lastIndexOf(WRAP, i - 1) : -1, n++) yield text.slice(i + WRAP.length);
}
export function sameText(prompt, p) {
  if (typeof prompt !== 'string' || typeof p?.text !== 'string') return false;
  prompt = prompt.replaceAll('\r\n', '\n');
  const pattern = textPattern(p.text.replaceAll('\r\n', '\n').trim()),
    count = Array.isArray(p.attachments) ? p.attachments.length : 0;
  if (pattern.test(prompt)) return true;
  const candidates = new Set([prompt, ...acpVariants(prompt)]);
  const split = dispatched(prompt);
  if (split !== null) candidates.add(split);
  for (const sent of candidates) {
    const base = count ? withoutAttachments(sent, count) : sent;
    for (const text of deliveries(base)) {
      if (pattern.test(text)) return true;
      if (agentBanner(text)) {
        if (source(p) !== 'agent') continue;
        const prefix = AGENT_SENDER.exec(text);
        if (prefix) {
          const expectedSender = p.linkedSender?.threadId ?? p.senderThreadId;
          const expectedEnv = p.linkedSender?.environmentId;
          if (expectedSender != null && expectedSender !== prefix[1]) continue;
          if (p.senderThreadId != null && p.senderThreadId !== prefix[1]) continue;
          if (
            prefix[2] !== undefined &&
            (expectedEnv != null ? expectedEnv !== prefix[2] : p.linkedSender != null || p.senderThreadId != null)
          )
            continue;
          if (pattern.test(text.slice(prefix[0].length))) return true;
        } else if (text.startsWith(AGENT_TOOL) && pattern.test(text.slice(AGENT_TOOL.length))) return true;
      }
    }
  }
  return false;
}
