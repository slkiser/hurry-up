import { openSync, closeSync, fstatSync, lstatSync, readSync, constants } from 'node:fs';
import { isAbsolute, join, dirname, basename } from 'node:path';
import { check, hash, id } from '../src/value.mjs';
import { safePath } from '../src/store.mjs';
import { limited } from '../src/runtime.mjs';
import { accountingCopy, emptyTokens, exclusiveTokens } from './common.mjs';
import { decodeRollout, startsTurn } from './codex-rollout.mjs';

/** Where the turn a Codex helper started in is kept when its binding was made before it started. */
const codexStart = agent => ({ codexStart: agent });
// A Codex helper bound from its parent's spawn result before it started: the turn of its first own hook begins its own history
// in a forked rollout (Codex 0.147.0 sends no start hook for a fork).
export function noteCodexStart(c, binding, turn) {
  if (
    !binding.parent ||
    binding.turn !== 'attached' ||
    typeof turn !== 'string' ||
    !turn ||
    turn.length > 512 ||
    c.bindings.read(codexStart(binding.agent))
  )
    return;
  c.bindings.transaction(codexStart(binding.agent), old => ({ value: old ?? turn, result: null }));
}
const nativeIdentity = value => {
  try {
    return Boolean(id(value));
  } catch {
    return false;
  }
};
/**
 * The binding of the root thread's turn `root` in a Codex helper's session family (written when that turn's request started
 * or continued in it), or null where Hurry Up never bound it. A helper's turn names, in its task_started, the root turn it
 * descends from (root_turn_id): this is the request that started that turn.
 */
export function codexRootOwner(c, helper, root, session) {
  if (!nativeIdentity(root)) return null;
  return (
    [helper.root.agent, helper.parentSession, session]
      .filter(nativeIdentity)
      .map(s => (c.hasTurn(s, root) ? c.lookup(s, root) : null))
      .find(Boolean) ?? null
  );
}
/**
 * A Codex helper's turn that another request (`owner`) started is that request's work, which none of its boundaries admitted
 * and whose usage it never reads (the helper is its spawn's request's): under that request's cost limit, its cost is unknown
 * from then on, so it starts no more billable work. Its usage is never counted for the helper's own request (codexTranscript).
 */
export function codexElsewhere(c, owner, agent, turn) {
  const receipt = c.runtimeFor(owner).receipt(owner.root);
  if (!limited(receipt) || receipt.state.intent.limits.cost === undefined) return;
  const activity = `transcript-elsewhere:${hash([owner.root, agent, turn])}`;
  if (receipt.state.expected.includes(c.activityFor(owner, activity))) return;
  const result = c.event(owner, { id: `expect:${activity}`, type: 'expect', activity, pending: false, price: null });
  check(!result.error, 'transcript-accounting', 'Hurry Up could not record work another request started. Stop task work and check status.');
}

// Rows of any Claude or Codex version are read; each row is checked for the fields Hurry Up uses, and one it cannot use leaves
// that usage unknown. Codex 0.157.0 and later also persist one token_usage_record per completed response (0.163.0: also per
// incomplete one), with its thread, turn, response ID and that response's own usage, model compactions included, before the
// token_count that adds the same usage to the thread's running total (a remote compaction writes its record only; an
// incomplete response's count names the previous response's usage as its last). A turn's usage is read from its records, and
// from the running total for a count whose usage no record of its turn has (a version or resumed process that writes none).
// A forked thread's rollout starts with history copied from its parent (turns, token counts, compactions and errors, never
// records); a helper's usage is read from its own history only.

// These are version-specific readers, not a claim that JSONL is a stable host API.
// Never accept a transcript path, session identity, provider or model from a tool argument.
export function readTranscript(path, filter = null) {
  try {
    return readSnapshot(path, filter);
  } catch (error) {
    // A host may move or clean up its transcript between hooks, even between lstat and open.
    if (error.code === 'ENOENT') return { identity: null, size: 0, records: [] };
    throw error;
  }
}
function withTranscript(path, maxSize, read) {
  check(typeof path === 'string' && isAbsolute(path), 'transcript', 'The native hook did not supply an absolute transcript path.');
  safePath(path);
  const before = lstatSync(path, { bigint: true });
  check(before.isFile() && before.size <= maxSize, 'transcript', 'The native transcript is not a bounded regular file.');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd, { bigint: true });
    check(
      stat.isFile() && stat.size <= maxSize && stat.dev === before.dev && stat.ino === before.ino,
      'transcript',
      'The native transcript changed identity or exceeded its safe size.'
    );
    return read(fd, stat);
  } finally {
    closeSync(fd);
  }
}
// A hook can retry an incomplete header. Appending more data cannot help once the scan limit is reached.
export const codexHeader = path => readRolloutMeta(path, { rejectOversize: true });
// Session identity is in the first session_meta, even for a fork. Bound the scan, not the size of the growing rollout.
export function readRolloutMeta(path, { rejectOversize = false } = {}) {
  try {
    return withTranscript(path, Infinity, (fd, stat) => readHead(fd, stat, rejectOversize));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
function readHead(fd, stat, rejectOversize) {
  const cap = 512 * 1024;
  const bytes = Buffer.allocUnsafe(Math.min(Number(stat.size), cap));
  function exhausted() {
    check(!rejectOversize, 'transcript', 'Codex session metadata exceeds the safe header size.');
    return null;
  }
  let used = 0,
    start = 0,
    lines = 0;
  while (used < bytes.length) {
    const count = readSync(fd, bytes, used, Math.min(16384, bytes.length - used), used);
    if (!count) break;
    const end = used + count;
    // Split on newline bytes before decoding, so a chunk may end inside a UTF-8 character.
    for (; used < end; used++) {
      if (bytes[used] !== 10) continue;
      const line = bytes.toString('utf8', start, used).trim();
      start = used + 1;
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        if (row?.type === 'session_meta') return row.payload ?? null;
      } catch {
        // A damaged leading row need not hide the session identity.
      }
      if (++lines === 256) return exhausted();
    }
  }
  return used < cap ? null : exhausted();
}
// NTFS can preserve creation time on replacement. Keep file IDs exact, retaining the
// existing numeric format for IDs that fit safely in a JavaScript Number.
const fileId = n => (Number.isSafeInteger(Number(n)) ? Number(n) : String(n));
const contentEvents = new Set([
  'agent_message',
  'agent_reasoning',
  'user_message',
  'exec_command_begin',
  'exec_command_end',
  'exec_command_output_delta'
]);
const claudeContentTypes = new Set(['attachment', 'progress', 'file-history-snapshot', 'api-request-shape', 'api-request-blob']);
const claudeAccountingKeys = [
  'type',
  'subtype',
  'sessionId',
  'agentId',
  'uuid',
  'parentUuid',
  'promptId',
  'isApiErrorMessage',
  'isAbortedMidStream',
  'isSynthetic',
  'isVirtual'
];
const hasOwn = (row, key) => Object.prototype.hasOwnProperty.call(row, key);
function retainAccounting(row, filter, state) {
  if (!filter) return row;
  if (filter === 'codex-accounting') {
    if (row?.type === 'session_meta' && !state.seenSessionMeta) {
      state.seenSessionMeta = true;
      state.startOrdinal = row.payload?.subagent_history_start_ordinal;
    }
    const ordinalProtected = row?.ordinal != null && state.startOrdinal === undefined;
    const sameStartOrdinal = row?.ordinal != null && row.ordinal === state.startOrdinal;
    if (ordinalProtected || sameStartOrdinal) return row;
    if (row?.type === 'event_msg') {
      const type = row.payload?.type;
      if (type === 'item_completed') return row.payload?.item?.type === 'SubAgentActivity' ? row : null;
      if (contentEvents.has(type)) return null;
    } else if (
      row?.type === 'response_item' &&
      ['reasoning', 'message', 'custom_tool_call_output', 'function_call_output'].includes(row.payload?.type)
    ) {
      return null;
    }
    return row;
  }
  if (filter !== 'claude-accounting' || !claudeContentTypes.has(row?.type)) return row;
  const hasUsage = hasOwn(row, 'usage') || row?.message?.usage !== undefined;
  const hasSession = row?.sessionId != null;
  if (!hasSession && !hasUsage) return null;
  if (hasSession && !row?.message?.usage) {
    const retained = {};
    for (const key of claudeAccountingKeys) if (hasOwn(row, key)) retained[key] = row[key];
    return retained;
  }
  return row;
}
// Accounting needs a real file identity. A missing file must not establish continuity or clear an expectation.
function readSnapshot(path, filter = null) {
  return withTranscript(path, 32 * 1024 * 1024, (fd, stat) => {
    // Read one bounded snapshot even if the native writer continues appending.
    const size = Number(stat.size),
      records = [];
    let bytes = Buffer.allocUnsafe(Math.min(size, 256 * 1024)),
      used = 0,
      carry = 0,
      lines = 0,
      state = { seenSessionMeta: false, startOrdinal: undefined };
    while (used < size) {
      // Keep only a partial line between reads. Grow only when one row fills the buffer.
      if (carry === bytes.length) {
        const larger = Buffer.allocUnsafe(Math.min(size, 2 * bytes.length));
        bytes.copy(larger);
        bytes = larger;
      }
      const count = readSync(fd, bytes, carry, Math.min(size - used, bytes.length - carry), used);
      if (!count) break;
      used += count;
      const chunk = bytes.subarray(0, carry + count);
      let start = 0;
      for (let newline = chunk.indexOf(10, carry); newline >= 0; newline = chunk.indexOf(10, start)) {
        check(++lines <= 100000, 'transcript', 'The native transcript exceeds the supported record count.');
        const end = bytes[newline - 1] === 13 ? newline - 1 : newline;
        // Revisions, fork boundaries and accounting gaps use the original nonempty record indices.
        if (end > start) records.push(retainAccounting(JSON.parse(bytes.toString('utf8', start, end)), filter, state));
        start = newline + 1;
      }
      // An asynchronous writer's incomplete final record never enters the snapshot.
      carry = chunk.length - start;
      if (carry && start) chunk.copyWithin(0, start);
    }
    return {
      identity: {
        dev: fileId(stat.dev),
        ino: fileId(stat.ino),
        // BigIntStats.birthtimeMs drops fractional milliseconds recorded by Stats.
        birthtimeMs: Number(stat.birthtimeMs) + Number(stat.birthtimeNs % 1000000n) / 1e6
      },
      // The bytes read, the incomplete final record included: the file has changed since only if it has grown past them.
      size: used,
      records
    };
  });
}
const validCounts = tokens => Object.values(tokens).every(n => Number.isSafeInteger(n) && n >= 0);
export const toolKey = (agent, call) => `transcript-tool:${hash([agent, call])}`;
const originKey = binding =>
  'transcript-origin:' + hash([binding.root, binding.agent, ...(binding.billingSession ? [binding.billingSession] : [])]);
const terminalKey = (agent, text) => `transcript-terminal:${hash([agent, text])}`;
const activityKey = (agent, request) => `transcript-request:${hash([agent, request])}`;

// Stop at the newest complete row with a string version. Only accounting needs to validate older history.
export function transcriptVersion(path) {
  try {
    if (!path) return null;
    return withTranscript(path, 32 * 1024 * 1024, (fd, stat) => {
      const parts = [];
      let start = Number(stat.size),
        lines = 0;
      while (start > 0) {
        const bytes = Buffer.allocUnsafe(Math.min(start, 64 * 1024));
        start -= bytes.length;
        for (let used = 0; used < bytes.length;) {
          const count = readSync(fd, bytes, used, bytes.length - used, start + used);
          if (!count) return null;
          used += count;
        }
        let end = bytes.length;
        while (end > 0) {
          const newline = bytes.lastIndexOf(10, end - 1);
          // Discard everything after the final newline, even if it spans multiple chunks.
          if (lines) {
            const part = bytes.subarray(newline + 1, end);
            if (newline < 0 && start > 0) {
              parts.push(part);
              break;
            }
            // Join a split row only once, before decoding any UTF-8 characters.
            const line = parts.length ? Buffer.concat([part, ...parts.reverse()]) : part;
            parts.length = 0;
            if (line.length) {
              const row = JSON.parse(line.toString('utf8'));
              if (typeof row?.version === 'string') return row.version;
            }
          }
          if (newline >= 0 && ++lines > 100000) return null;
          end = newline;
        }
      }
      return null;
    });
  } catch {
    return null;
  }
}
export function claudeProvider(env = process.env) {
  // Non-default routes are intentionally not guessed from a model slug.
  for (const [flag, provider] of [
    ['CLAUDE_CODE_USE_BEDROCK', 'amazon-bedrock'],
    ['CLAUDE_CODE_USE_VERTEX', 'google-vertex-anthropic'],
    ['CLAUDE_CODE_USE_FOUNDRY', 'azure'],
    ['CLAUDE_CODE_USE_MANTLE', 'mantle'],
    ['CLAUDE_CODE_USE_ANTHROPIC_AWS', 'anthropic-aws'],
    ['CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'anthropic-google-cloud']
  ])
    if (['1', 'true'].includes(env[flag])) return provider;
  if (env.ANTHROPIC_BASE_URL) {
    try {
      if (new URL(env.ANTHROPIC_BASE_URL).origin !== 'https://api.anthropic.com') return `endpoint-${hash(env.ANTHROPIC_BASE_URL)}`;
    } catch {
      return null;
    }
  }
  return 'anthropic';
}
// The usage fields Claude Code 2.1.281 writes (labels such as service_tier are not counts). A count in any other field, or in
// another field of cache_creation or output_tokens_details, may be billed in a way Hurry Up does not price: such usage is not
// final (server tools are handled the same way above).
const CLAUDE_USAGE = Object.freeze({
  input_tokens: null,
  output_tokens: null,
  cache_read_input_tokens: null,
  cache_creation_input_tokens: null,
  server_tool_use: null,
  iterations: null,
  cache_creation: ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens'],
  output_tokens_details: ['thinking_tokens']
});
const counts = value =>
  typeof value === 'number' ? value !== 0 : value && typeof value === 'object' ? Object.values(value).some(counts) : false;
const familiar = usage =>
  !usage ||
  Object.entries(usage).every(([key, value]) =>
    !(key in CLAUDE_USAGE)
      ? !counts(value)
      : !Array.isArray(CLAUDE_USAGE[key]) ||
        !value ||
        typeof value !== 'object' ||
        Object.entries(value).every(([inner, n]) => CLAUDE_USAGE[key].includes(inner) || !counts(n))
  );
export function claudeTranscript(records, binding, turns, provider) {
  // turnOf: the turn of each request's observation.
  const ancestry = new Map(),
    requests = new Map(),
    unknown = new Set(),
    turnOf = new Map();
  let current = null,
    found = false;
  // Inside T3 Code each participant is read from its own Claude session (t3.mjs): a delegated task is not a native child in its
  // parent's transcript, and T3 may continue a request in a new native session.
  const own = Boolean(binding.t3),
    mine = row =>
      row.sessionId === (own ? binding.session : (binding.parentSession ?? binding.root.session)) &&
      (binding.parent && !own ? row.agentId === (binding.serving ? binding.session : binding.agent) : !row.agentId);
  // A fork's own file (checked 2.1.301 and 2.1.310) begins with what it was forked with, then its directive: a user row with a
  // <fork-boilerplate> text. A fork the Agent tool starts has its directive also hold the result of the Agent call that started
  // it (made in a copied response before it). One Claude Code starts itself from the main conversation (/subtask) has the text
  // alone, as the first such row after the fork-context-ref row that any fork of the main conversation begins with. Forked
  // from the main conversation: that row, then a copy of the parent's response that called Agent, if any; forked from a
  // helper: copies of that helper's rows, a fork's own directive among them. Those are the parent's requests, read from the
  // parent's own rows. The fork's own rows start after the last directive; until that is written, a file with a
  // fork-context-ref holds none.
  let forked = -1,
    referenced = false;
  if (binding.parent && !own) {
    const calls = new Set(),
      boilerplate = p =>
        p.type === 'text' &&
        typeof p.text === 'string' &&
        p.text.startsWith('<fork-boilerplate>') &&
        p.text.includes('</fork-boilerplate>');
    for (const [index, row] of records.entries()) {
      if (!row) continue;
      if (row.type === 'fork-context-ref' && row.agentId === (binding.serving ? binding.session : binding.agent)) referenced = true;
      if (!mine(row) || !Array.isArray(row.message?.content)) continue;
      const content = row.message.content;
      if (row.type === 'assistant')
        for (const p of content) if (p.type === 'tool_use' && ['Agent', 'Task'].includes(p.name)) calls.add(p.id);
      if (row.type !== 'user' || !content.some(boilerplate)) continue;
      if (
        content.some(p => p.type === 'tool_result' && calls.has(p.tool_use_id)) ||
        (referenced && forked < 0 && content.every(p => p.type === 'text'))
      )
        forked = index;
    }
  }
  const start = forked >= 0 ? forked + 1 : referenced ? records.length : 0;
  for (const [index, row] of records.entries()) {
    if (!row || index < start || !mine(row)) continue;
    if (row.type === 'user' && row.promptId) current = row.promptId;
    const turn = row.promptId ?? ancestry.get(row.parentUuid) ?? current;
    if (row.uuid) ancestry.set(row.uuid, turn);
    // An attached child's entire native file belongs to that attachment, not its parent's latest turn.
    if (!binding.parent && !turns.includes(turn)) continue;
    found = true;
    if (
      row.subtype === 'api_error' ||
      row.isApiErrorMessage ||
      row.isAbortedMidStream ||
      (row.type === 'system' && row.subtype === 'compact_boundary')
    )
      unknown.add(`attempt:${row.uuid ?? index}`);
    // A row of another type that carries model usage (a renamed response row) is usage Hurry Up cannot read.
    if (row.type !== 'assistant' && row.message?.usage && typeof row.message.usage === 'object') unknown.add(`row:${row.uuid ?? index}`);
    if (row.type !== 'assistant' || row.isApiErrorMessage || row.isSynthetic || row.isVirtual) continue;
    const message = row.message,
      request = message?.id;
    if (!request || !message.model) {
      unknown.add(`message:${row.uuid ?? index}`);
      continue;
    }
    const old = requests.get(request),
      usage = message.usage;
    const tokens = {
      ...emptyTokens(),
      input: usage?.input_tokens,
      output: usage?.output_tokens,
      cache_read: usage?.cache_read_input_tokens,
      cache_write: usage?.cache_creation_input_tokens
    };
    // A streaming snapshot (no stop reason yet) whose usage lacks token buckets carries no usable count: Claude writes such a
    // row per content block from the provider's first usage block, and may never rewrite it (2.1.281 child transcripts). It is
    // not recorded, so the hook's expectation gets an approximate estimate that a later complete row still replaces.
    if (!message.stop_reason && !old && !validCounts(tokens)) continue;
    const extra = usage?.server_tool_use;
    // models.dev's ordinary token prices do not price server tools, fast mode,
    // one-hour cache writes, or hidden compaction iterations.
    const complete =
      validCounts(tokens) &&
      (!extra || Object.values(extra).every(n => n === 0)) &&
      !usage?.cache_creation?.ephemeral_1h_input_tokens &&
      !usage?.iterations?.length &&
      !['fast'].includes(usage?.speed) &&
      familiar(usage);
    const entry = {
      activity: activityKey(binding.agent, request),
      revision: index + 1,
      provider,
      model: message.model,
      tokens,
      semantics: exclusiveTokens,
      final: Boolean(message.stop_reason) && complete,
      covers: new Set(old?.covers ?? []),
      texts: new Set(old?.texts ?? [])
    };
    if (old && (old.model !== entry.model || Object.keys(tokens).some(k => old.tokens[k] > tokens[k]))) unknown.add(`conflict:${request}`);
    for (const part of message.content ?? []) {
      if (part.type === 'tool_use' && part.id) entry.covers.add(toolKey(binding.agent, part.id));
      if (part.type === 'text' && typeof part.text === 'string') entry.texts.add(part.text);
    }
    entry.covers.add(entry.activity);
    if (requests.size === 0 || old?.covers.has(originKey(binding))) entry.covers.add(originKey(binding));
    if (message.stop_reason && message.stop_reason !== 'tool_use') {
      for (const text of entry.texts) entry.covers.add(terminalKey(binding.agent, text));
      entry.covers.add(terminalKey(binding.agent, [...entry.texts].join('\n')));
    }
    requests.set(request, entry);
    turnOf.set(entry.activity, turn);
  }
  return {
    found,
    observations: [...requests.values()].map(({ texts: _texts, covers, ...entry }) => ({ ...entry, covers: [...covers].sort() })),
    unknown: [...unknown],
    turnOf
  };
}

const CODEX_KEYS = Object.freeze([
  'input_tokens',
  'cached_input_tokens',
  'cache_write_input_tokens',
  'output_tokens',
  'reasoning_output_tokens'
]);
// `start`: a helper's first turn when its binding does not name it. `elsewhere(turn, root)`: for a helper, the binding of the
// other request whose root turn `root` started its turn `turn`, else null; such a turn is that request's work, and none of its
// rows count here (the turns are returned as `elsewhere`, turn → that binding).
export function codexTranscript(records, binding, turns, start = null, elsewhere = null) {
  // T3 Code may continue the request in another native thread.
  const rollout = decodeRollout(records, binding.t3 || binding.serving ? binding.session : binding.agent);
  check(rollout, 'transcript-identity', 'The Codex transcript does not match this participant.');
  const { meta } = rollout,
    { first, recorded, starts } = rollout.usage(binding, start);
  const away = new Map();
  if (binding.parent && elsewhere)
    for (const { turn, root } of starts) {
      if (!root || away.has(turn)) continue;
      const owner = elsewhere(turn, root);
      if (owner) away.set(turn, owner);
    }
  const chosen = t => (binding.parent ? !away.has(t) : turns.includes(t));
  const same = (a, b) => CODEX_KEYS.every(k => a?.[k] === b?.[k]);
  // Whether `usage` is the sum of some of `list` (none: all zero), for at most 12.
  const sumOf = (list, usage) =>
    list.length <= 12 &&
    Array.from({ length: 2 ** list.length }, (_, m) => m).some(m =>
      CODEX_KEYS.every(k => list.reduce((n, u, i) => n + ((m >> i) & 1 ? u[k] : 0), 0) === usage[k])
    );
  // Per turn: its records ({ id, usage }) still waiting for the count that adds them to the running total, of every turn of this
  // thread. A remote compaction's record never gets one: it stops waiting at the compacted row that names it. `cut`: the turns
  // an interrupt ended (turn_aborted). `recording`: the turns with a record of this thread.
  const waiting = new Map(),
    of = (map, t) => map.get(t) ?? map.set(t, []).get(t),
    cut = new Set(),
    recording = new Set();
  const ordinal = new Map(),
    next = t => {
      const n = ordinal.get(t) ?? 0;
      ordinal.set(t, n + 1);
      return n;
    };
  let turn = null,
    model = null,
    previous = null,
    found = false;
  // models: the model each turn started with (its turn_context).
  const observations = [],
    unknown = new Set(),
    calls = new Set(),
    turnOf = new Map(),
    models = new Map();
  // Each observation covers itself, the tool calls since the previous one and, for the first, the request's origin. Each is
  // decided by the rows before it, so a later row never changes what an earlier observation covers.
  const observe = (activity, usage) => {
    const tokens = {
      ...emptyTokens(),
      input: usage.input_tokens,
      output: usage.output_tokens,
      cache_read: usage.cached_input_tokens,
      cache_write: usage.cache_write_input_tokens,
      reasoning: usage.reasoning_output_tokens
    };
    // Host-stored counts; the served model and failed-attempt coverage are not verified,
    // so each is an approximate estimate priced with the selected model.
    observations.push({
      activity,
      revision: 0,
      final: true,
      basis: 'approximate',
      source: 'host-counts',
      provider: meta.model_provider,
      model,
      modelVerified: false,
      tokens,
      semantics: { ...exclusiveTokens, inputIncludesCache: true, outputIncludesReasoning: true },
      covers: [...new Set([activity, ...calls, ...(observations.length ? [] : [originKey(binding)])])].sort()
    });
    calls.clear();
    turnOf.set(activity, turn);
  };
  for (const [index, row] of records.entries()) {
    if (!row) continue;
    const p = row.payload,
      mine = index >= first;
    if (row.type === 'turn_context') {
      turn = p.turn_id;
      model = p.model;
      models.set(turn, model);
    }
    if (startsTurn(row)) turn = p.turn_id;
    const selected = mine && (binding.parent ? Boolean(turn) && !away.has(turn) : turns.includes(turn));
    if (selected) found = true;
    if (selected && row.type === 'response_item' && ['function_call', 'custom_tool_call'].includes(p.type) && p.call_id)
      calls.add(toolKey(binding.agent, p.call_id));
    if (
      selected &&
      ((row.type === 'compacted' && !recorded.has(p?.compaction_response_id)) ||
        (row.type === 'event_msg' && ['error', 'turn_aborted', 'model_reroute'].includes(p.type)))
    )
      unknown.add(`attempt:${index}`);
    if (row.type === 'compacted')
      for (const list of waiting.values()) {
        const at = list.findIndex(w => w.id === p?.compaction_response_id);
        if (at >= 0) list.splice(at, 1);
      }
    if (row.type === 'event_msg' && p.type === 'turn_aborted') cut.add(typeof p.turn_id === 'string' ? p.turn_id : turn);
    if (row.type === 'token_usage_record') {
      // One record per completed (or incomplete) response of this thread, named by its own turn. One whose thread or turn
      // cannot be read may be this participant's: its usage is unknown.
      if (!mine) continue;
      if (typeof p?.thread_id !== 'string' || typeof p.turn_id !== 'string') {
        unknown.add(`aggregate:${index}`);
        continue;
      }
      if (p.thread_id !== meta.id) continue;
      recording.add(p.turn_id);
      const readable =
        typeof p.response_id === 'string' && p.response_id && CODEX_KEYS.every(k => Number.isSafeInteger(p.usage?.[k]) && p.usage[k] >= 0);
      // Another request's record is not counted here, but explains the running total.
      if (!chosen(p.turn_id)) {
        if (readable) of(waiting, p.turn_id).push({ id: p.response_id, usage: p.usage });
        continue;
      }
      found = true;
      if (!readable) {
        unknown.add(`aggregate:${index}`);
        continue;
      }
      // Each record is a response of its own.
      observe(activityKey(binding.agent, hash(['response', p.response_id])), p.usage);
      of(waiting, p.turn_id).push({ id: p.response_id, usage: p.usage });
      continue;
    }
    if (row.type !== 'event_msg' || p.type !== 'token_count' || !p.info) continue;
    const total = p.info.total_token_usage,
      last = p.info.last_token_usage;
    if (previous && same(total, previous)) continue; // rate-limit notifications repeat the last usage unchanged.
    const delta = Object.fromEntries(CODEX_KEYS.map(k => [k, total?.[k] - (previous?.[k] ?? 0)]));
    previous = total;
    // Records still waiting of an earlier turn an interrupt ended lost their count: Codex adds a response's usage to the running
    // total as it writes its record, so the total may hold it. They explain it only at a count of a turn with a record of its
    // own: the Codex that writes such a turn writes a record for each response it adds to the total, so no usage without one
    // grows it. One that writes none (0.147.0, resumed after them, its total rebuilt without them) may add usage they would
    // match. Other records still waiting explain none of it: their rows don't tell one whose count a fatal error cut off from
    // a remote compaction that failed after its response, whose usage no count adds.
    const lost = recording.has(turn) ? [...waiting].flatMap(([t, list]) => (t === turn || !cut.has(t) ? [] : list.map(w => w.usage))) : [];
    // A response's record is written before the count that adds the same usage: that response is already counted. Codex 0.163.0
    // also records an incomplete response (response.incomplete) and adds its usage to the total, but leaves that count's last
    // usage the previous response's (zeros for none): a count whose last usage no waiting record has is a record's when the
    // total grows by that record's usage and some lost records', or restarts with it, and adds nothing more.
    const pending = of(waiting, turn),
      grows = u => sumOf(lost, Object.fromEntries(CODEX_KEYS.map(k => [k, delta[k] - u[k]]))) || same(total, u);
    let at = pending.findIndex(w => same(w.usage, last));
    const stale = at < 0 && (at = pending.findIndex(w => grows(w.usage))) >= 0;
    if (at >= 0) pending.splice(at, 1);
    // oxlint-disable-next-line unicorn/no-useless-spread -- Visit the keys present before deleting pending turns.
    for (const t of [...waiting.keys()]) if (t !== turn) waiting.delete(t);
    // A count that adds no response of its own (a context-window reset, a remote compaction's) is no response, when the total
    // grows by no more than lost records.
    if (!selected || stale || (CODEX_KEYS.every(k => last?.[k] === 0) && (CODEX_KEYS.every(k => delta[k] <= 0) || sumOf(lost, delta))))
      continue;
    const n = next(turn),
      excess = Object.fromEntries(CODEX_KEYS.map(k => [k, delta[k] - last?.[k]]));
    // The running total grows by this response's usage and that of some lost records, or restarts with it (a fork's first
    // response, a resumed process).
    const valid = CODEX_KEYS.every(k => Number.isSafeInteger(last?.[k]) && last[k] >= 0) && (sumOf(lost, excess) || same(total, last));
    // A total that grows by more than that, or a count no record matches while a record of its turn waits for its count (it
    // may be that record's response), is usage Hurry Up cannot tell: unknown.
    if (!valid || (at < 0 && pending.length)) {
      unknown.add(`aggregate:${index}`);
      continue;
    }
    // A count no record matches is a response of its own, even one that repeats a lost record's usage (the rate-limit count of
    // a usage-limit error or a local compaction): one response too many, never one too few.
    if (at < 0) observe(activityKey(binding.agent, hash(['response', turn, n])), last);
  }
  // No tested version persists service model-reroute notifications.
  // Usage is therefore labeled approximate rather than exact; recorded errors and aborts above remain explicit attempts that
  // receive their own approximate estimate.
  return { found, observations, unknown: [...unknown], turnOf, models, elsewhere: away };
}

// A hook expectation the native transcript has not recorded yet gets an approximate estimate: the larger of the participant's
// largest exact context (host counts that are estimates, such as Codex's, are left out) and the size of the prompt as input, and
// the size of the tool arguments or final message as output. A later record replaces it.
async function approximateMissing(c, binding, input, expectation) {
  const text = v => (typeof v === 'string' ? v.length : v === undefined ? 0 : JSON.stringify(v).length);
  await c.approximate(binding, {
    activity: expectation,
    inputChars: text(input.prompt) || c.runtimeFor(binding).receipt(binding.root).promptLength || 0,
    outputChars: text(input.tool_input) + text(input.last_assistant_message)
  });
}
// A Codex helper's turn another request started is read for neither: it marks that request's cost unknown (codexElsewhere).
const elsewhereOf = (c, binding) =>
  binding.parent && !binding.t3
    ? (turn, root) => {
        const owner = codexRootOwner(c, binding, root);
        return owner && hash(owner.root) !== hash(binding.root) ? owner : null;
      }
    : null;
// Reads one participant's native transcript into accounting: identity continuity, usage revisions and unknown gaps.
// turn: the hook's turn, whose usage names the model this CLI process runs (null: any of a Claude child's own file; undefined:
// none, the hook names no turn). named: the model the hook names itself (namedModel). snapshot: the file as the caller already
// read it (readTranscript).
async function ingest(c, binding, path, turns, env, receipt, turn, named, snapshot) {
  const host = c.install.host;
  const { records, identity } = snapshot ?? readSnapshot(path, `${host}-accounting`);
  c.bindings.transaction({ transcript: hash([binding.root, binding.agent, path]) }, old => {
    check(!old || hash(old) === hash(identity), 'transcript-replaced', 'The native transcript was replaced; usage continuity is unknown.');
    return { value: identity, result: null };
  });
  const parsed =
    host === 'claude'
      ? claudeTranscript(records, binding, turns, claudeProvider(env))
      : codexTranscript(
          records,
          binding,
          turns,
          binding.parent ? c.bindings.read(codexStart(binding.agent)) : null,
          elsewhereOf(c, binding)
        );
  for (const [turn, owner] of parsed.elsewhere ?? []) codexElsewhere(c, owner, binding.agent, turn);
  check(parsed.found, 'transcript-pending', 'The native transcript has not recorded this bound user turn.');
  // A Codex rollout names only the model a turn started with (turn_context), and its usage records name none. A turn whose hook
  // names another (a step Codex's step_model_switching moved to it) is switched: which of its usage ran which model is unknown.
  const switches = { codexSwitched: binding.agent },
    switched = new Set(parsed.models ? (c.bindings.read(switches) ?? []) : []);
  if (
    named !== undefined &&
    typeof turn === 'string' &&
    parsed.models?.has(turn) &&
    parsed.models.get(turn) !== named &&
    !switched.has(turn)
  ) {
    switched.add(turn);
    c.bindings.transaction(switches, old => ({ value: [...new Set([...(old ?? []), turn])].slice(-64), result: null }));
  }
  // The latest usage of the hook's turn names the model this CLI process runs, when the hook names none (an unverified host-count
  // estimate may still name it, for approximate pricing). Usage of an earlier turn may be an earlier process's, which T3 Code
  // started with another model (also usage that process wrote and none of its hooks read).
  const selected =
    turn === undefined || named !== undefined
      ? null
      : parsed.observations.findLast(o => turn === null || parsed.turnOf.get(o.activity) === turn);
  if (selected && (selected.modelVerified !== false || selected.basis === 'approximate'))
    c.rememberModel(binding, { provider: selected.provider, model: selected.model });
  const recorded = new Map(Object.values(receipt.state?.ledger ?? {}).map(entry => [entry.observation.id, entry.observation]));
  // A request recorded without a price (its lookup failed) is offered again once its model has one (looked up once per model,
  // and only for usage Controller.usage prices at all).
  const lookups = new Map(),
    priceable = async o => {
      const key = hash([o.provider ?? null, o.model ?? null]);
      if (!lookups.has(key))
        lookups.set(key, (o.modelVerified !== false || o.basis === 'approximate') && Boolean(await c.price(o.provider, o.model)));
      return lookups.get(key);
    };
  for (const read of parsed.observations) {
    const observation = switched.has(parsed.turnOf.get(read.activity)) ? { ...read, model: null } : read,
      prior = recorded.get(c.activityFor(binding, observation.activity));
    // A request already priced under another identity (a pricing map, --price-as) compares as that identity.
    const priced =
      prior?.price && prior.nativeProviderHash === hash(observation.provider) && prior.nativeModelHash === hash(observation.model);
    const comparable = ({ revision, final, provider, model, tokens, semantics, covers, modelVerified = true }) => ({
      revision,
      final,
      provider,
      model,
      tokens,
      semantics,
      covers,
      modelVerified
    });
    const native = {
      ...observation,
      ...(binding.serving ? { covers: observation.covers.map(a => c.activityFor(binding, a)).sort() } : {}),
      ...(priced ? { provider: prior.provider, model: prior.model } : {})
    };
    // Do not rewrite every old request at every hook or reprice it when the
    // daily catalog changes. Conflicting/new native revisions still reach core.
    if (prior && hash(comparable(prior)) === hash(comparable(native)) && (prior.price || !(await priceable(observation)))) continue;
    const result = await c.usage(binding, observation);
    check(!result.error, 'transcript-accounting', 'The native transcript contains conflicting usage.');
  }
  for (const gap of parsed.unknown) {
    const activity = `transcript-unknown:${hash([binding.root, binding.agent, gap])}`;
    c.event(binding, { id: `expect:${activity}`, type: 'expect', activity, pending: false, price: null });
    // A failed or compacting attempt resent this participant's context: estimate it from the largest
    // host-stored context size (Codex's are its own counts). Unreadable versions, unidentified messages and conflicts stay unknown.
    if (gap.startsWith('attempt:')) await c.approximate(binding, { activity, inputTokens: c.contextTokens(binding, { hostCounts: true }) });
  }
  return parsed;
}
// The model a Codex hook names (every turn hook does): a tool hook the model of the step it runs in, the others the model its
// turn started with; they differ only when Codex's step_model_switching (experimental, off by default) moves a step to another.
// It may change between turns of one CLI process (T3 Code starts each Codex turn with the model selected for it). Claude Code's
// hooks name none.
export const namedModel = (host, input) => (host === 'codex' && typeof input.model === 'string' ? input.model : undefined);
const claudeChildPath = (rootPath, agent) => {
  check(/^[\w-]+$/.test(agent), 'transcript-identity', 'Invalid native child transcript identity.');
  return join(dirname(rootPath), basename(rootPath, '.jsonl'), 'subagents', `agent-${agent}.jsonl`);
};
/**
 * A Codex helper's session file, read once more where Hurry Up finds that the helper wrote to it without a hook reading it (a
 * turn a native interrupt ended, or one that ran no hook at all: codex-lifecycle.mjs), and at the hooks of a turn of it another
 * request started (hooks.mjs). Under its own request's cost limit, every turn of its own request is counted there: usage
 * written after its last hook, and each interrupted attempt. Under another request's cost limit, a turn that request started
 * makes that request's cost unknown, whatever the helper's own request's limits. snapshot: the file as the caller already read
 * it (readTranscript).
 * Returns whether the file was read. One Hurry Up cannot read (gone, replaced, beyond the reader's size or record limits, or
 * malformed) may hold usage it has not counted: under its own request's cost limit, that request's cost becomes unknown first.
 */
export async function readCodexHelper(c, binding, path, { env = process.env, snapshot } = {}) {
  const receipt = c.runtimeFor(binding).receipt(binding.root),
    costed = limited(receipt) && receipt.state.intent.limits.cost !== undefined;
  try {
    const read = snapshot ?? readSnapshot(path, 'codex-accounting');
    check(read.identity !== null, 'transcript', 'The native helper transcript is missing.');
    if (costed) await ingest(c, binding, path, [], env, receipt, undefined, undefined, read);
    else
      for (const [turn, owner] of codexTranscript(
        read.records,
        binding,
        [],
        c.bindings.read(codexStart(binding.agent)),
        elsewhereOf(c, binding)
      ).elsewhere)
        codexElsewhere(c, owner, binding.agent, turn);
    return true;
  } catch (error) {
    // Nothing of its own written yet (a fork's file holding only its parent's history): nothing to count.
    if (error?.code === 'transcript-pending') return true;
    if (costed) {
      const activity = `transcript-invalid:${hash([binding.root, binding.agent, 'helper'])}`,
        result = c.event(binding, { id: `expect:${activity}`, type: 'expect', activity, pending: false, price: null });
      check(
        !result.error,
        'transcript-accounting',
        "Hurry Up could not record a helper's unreadable usage. Stop task work and check status."
      );
    }
    return false;
  }
}
// T3 can move a request into another native session. Earlier transcripts may still receive
// usage after activation, even when the old session will never run another hook. Keep the
// cursors for the lifetime of the request and let ingest deduplicate each response.
const cursors = binding => ({ unarmedTranscripts: hash(binding.root) });
function rememberSession(c, binding, path) {
  const key = cursors(binding),
    session = binding.session;
  if (c.bindings.read(key)?.some(row => row.session === session && (row.path || !path))) return;
  c.bindings.transaction(key, old => {
    const list = old ?? [];
    const row = list.find(r => r.session === session);
    if (row) row.path ??= path ?? null;
    else if (list.length < 32) list.push({ session, path: path ?? null });
    // Overflow is an explicit unknown-cost entry on replay.
    else if (list.length === 32) list.push({ session: null, path: null });
    return { value: list };
  });
}
async function replaySessions(c, binding, turns, env, receipt) {
  const list = c.bindings.read(cursors(binding));
  if (!list) return;
  for (const { session, path } of list) {
    if (session === binding.session) continue;
    const prior = accountingCopy(binding, { ...binding, session, billingSession: session });
    try {
      const parsed = await ingest(c, prior, path, turns, env, receipt);
      if (parsed.observations.length) continue;
    } catch {
      // An unavailable earlier session is a coverage gap, never a free turn.
    }
    const activity = originKey(prior);
    const recorded = c.event(binding, { id: 'expect:' + activity, type: 'expect', activity, pending: false, price: null });
    check(!recorded.error, 'transcript-accounting', 'Hurry Up could not account for an earlier session. Stop additional work.');
  }
}
// Reads a participant's transcript at a hook, under its request's cost limit. Returns what was read into accounting ({ path,
// size }: the whole file, up to size), or undefined.
export async function syncTranscript(c, binding, input, { env = process.env } = {}) {
  // Codex 0.177 recorded reviews have no execution or result to account for. The policy decision still runs.
  if (c.install.host === 'codex' && input.hook_event_name === 'PreToolUse' && input.review_only === true) return;
  if (c.install.host === 'codex') noteCodexStart(c, binding, input.turn_id);
  const receipt = c.runtimeFor(binding).receipt(binding.root);
  const t3Root = binding.t3 && !binding.parent;
  if (t3Root && (receipt.baseline || (limited(receipt) && receipt.state.intent.limits.cost === undefined)))
    rememberSession(c, binding, input.transcript_path);
  if (!limited(receipt) || receipt.state.intent.limits.cost === undefined) return;
  // Every turn the host started on its own to continue the request (continueRoot) is the request's too: an earlier one's last
  // usage may be written after its own last hook.
  const host = c.install.host,
    turns = [
      ...new Set([
        binding.root.turn,
        ...(receipt.clarifications ?? []).map(x => x.turn),
        ...(binding.parent ? [] : [...(receipt.turns ?? []), binding.turn])
      ])
    ];
  if (
    t3Root &&
    (receipt.armed || receipt.revisions?.some(r => !r.reason && r.previous.cost === undefined && r.limits.cost !== undefined))
  ) {
    rememberSession(c, binding, input.transcript_path);
    // Each native transcript's first response covers a different session start.
    binding = accountingCopy(binding, { ...binding, billingSession: binding.session });
    if (!c.replaced(binding)) await replaySessions(c, binding, turns, env, receipt);
  }
  const expectation = input.tool_use_id
    ? toolKey(binding.agent, input.tool_use_id)
    : ['Stop', 'SubagentStop'].includes(input.hook_event_name)
      ? terminalKey(binding.agent, input.last_assistant_message ?? '')
      : originKey(binding);
  // A child's start precedes its first request: that request is upcoming (in flight), not unknown, so it neither tells the new
  // child to stop nor blocks others; the child's first transcript usage settles it (or its session end estimates it). Claude
  // starts a child with no transcript yet; a Codex child's rollout has no usage of its own yet (a fork's holds its parent's).
  const upcoming = input.hook_event_name === 'SubagentStart' && Boolean(binding.parent);
  // Every other new expectation is settling only while this hook reads and estimates it: concurrent hooks of other
  // participants then see it in flight, not unknown. It stops settling when this hook ends (below).
  const missing = () =>
    c.event(binding, { id: `expect:${expectation}`, type: 'expect', activity: expectation, pending: true, price: null });
  const settle = () => {
    if (upcoming || c.runtimeFor(binding).read(binding.root)?.inflight?.[c.activityFor(binding, expectation)] !== binding.agent) return;
    try {
      c.event(binding, { id: `settled:${expectation}`, type: 'attempt-end', activity: expectation });
    } catch {
      /* Settled meanwhile by its usage. */
    }
  };
  missing();
  let path = input.agent_transcript_path ?? input.transcript_path;
  if (host === 'claude' && binding.parent && !binding.t3 && !input.agent_transcript_path && path) {
    // Checked 2.1.222 CR(agentId) and 2.1.281 eh(agentId): standard subagent directory. Alternate
    // native subdirectories remain unknown until agent_transcript_path arrives.
    path = claudeChildPath(path, binding.session);
  }
  if (!path) {
    settle();
    return;
  }
  let read;
  try {
    // The hook's turn (none known: undefined); a Claude child's own file is all its own (null).
    const hookTurn =
      host === 'claude' && binding.parent && !binding.t3 ? null : ((host === 'codex' ? input.turn_id : input.prompt_id) ?? undefined);
    const snapshot = readSnapshot(path, `${host}-accounting`),
      parsed = await ingest(c, binding, path, turns, env, receipt, hookTurn, namedModel(host, input), snapshot);
    read = { path, size: snapshot.size };
    await approximateMissing(c, binding, input, expectation);
    c.observe('usage', binding, {
      eventId: input.tool_use_id ? `${input.hook_event_name}:${input.tool_use_id}` : input.hook_event_name,
      interface: `${host}-transcript`,
      records: parsed.observations.length,
      complete: parsed.unknown.length === 0 && parsed.observations.some(o => o.final && o.covers.includes(expectation))
    });
  } catch (error) {
    if (!['ENOENT', 'transcript-pending'].includes(error.code)) {
      const activity = `transcript-invalid:${hash([binding.root, binding.agent, expectation])}`;
      c.event(binding, { id: `expect:${activity}`, type: 'expect', activity, pending: false, price: null });
    }
    // Keep the durable expectation, estimated from visible text when possible. Do not expose paths,
    // prompt text or provider endpoints in a model-facing failure or public observation.
    await approximateMissing(c, binding, input, expectation);
    c.observe('usage', binding, { eventId: input.hook_event_name, interface: `${host}-transcript`, records: 0, complete: false });
  }
  settle();
  // Claude may run SubagentStop before the child's transcript records its last response, and no later child hook reads it.
  // The later hooks of the session it is written in (a root's, or a T3 Code delegated task's) re-read each finished child's own
  // transcript, so its usage is not left unknown for the whole run.
  if (host === 'claude' && (!binding.parent || binding.t3) && input.transcript_path) {
    const state = c.runtimeFor(binding).receipt(binding.root).state;
    for (const [agent, person] of Object.entries(state?.people ?? {})) {
      if (person.role !== 'child' || person.parent !== binding.agent || person.active) continue;
      // A T3 Code delegated task reads its own session's transcript in its own hooks.
      const child = c.lookup(c.localAgent(agent));
      if (child?.parent === binding.agent && child.runId === binding.runId && !child.t3)
        try {
          await ingest(
            c,
            accountingCopy(binding, child),
            claudeChildPath(input.transcript_path, child.session),
            turns,
            env,
            c.runtimeFor(binding).receipt(binding.root),
            null
          );
        } catch {
          /* The child's own expectations stay as recorded. */
        }
    }
  }
  return read;
}
