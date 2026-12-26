import { decodeRollout, rolloutMeta } from './codex-rollout.mjs';
import { cleanupBindings } from './common.mjs';
import { lstatSync } from 'node:fs';
import { check, hash, id } from '../src/value.mjs';
import { timeLeft } from '../src/store.mjs';
import { codexHeader, readTranscript, noteCodexStart, readCodexHelper, codexRootOwner, codexElsewhere } from './transcript.mjs';
import { limited } from '../src/runtime.mjs';
import { readsTerminal, toolCommand } from './shell.mjs';
import { UNSUPPORTED_SETUP, participantDepth } from '../src/core.mjs';

// Codex (0.147.0, 0.157.0) shares session_id across a thread family. agent_id and native
// rollout metadata identify the actual thread; turn_id is local to that thread.
// Hooks name a namespaced tool as namespace + name, with or without a dot: multi_agent_v1spawn_agent in fixtures,
// collaborationspawn_agent from live Codex 0.147.0 (the same naming in 0.157.0).
export const codexTool = name => String(name ?? '').replace(/^(?:functions\.|multi_agent_v1\.?|collaboration\.?)/, '');
const spawning = name => codexTool(name) === 'spawn_agent';
// Input a helper gives another agent with send_input arrives there as a user prompt (UserPromptSubmit); the multi-agent v2
// send_message and followup_task deliver an agent message, which runs no prompt hook (hook_runtime.rs inspect_pending_input).
// The target is the agent's thread id, or its agent path, where "/root" is the main agent (agent_path.rs). Whether this call
// gives the main agent of `binding`'s session input that arrives there as the user's (the main agent's thread is the one the
// helper is written in, parentSession, else the request's first).
const MESSAGING = ['send_input'];
export function toCodexRoot(tool, args, binding) {
  const target = typeof args?.target === 'string' ? args.target.trim() : '';
  return (
    MESSAGING.includes(tool) &&
    (target === '/root' ||
      [binding.root.session, binding.parentSession, !binding.parent ? binding.session : undefined].some(
        s => s !== undefined && target.toLowerCase() === String(s).toLowerCase()
      ))
  );
}
export const ROOT_WAITING =
  "Hurry Up is waiting for the user to answer its question in the main agent, and a message to it now would be taken for the user's answer. Do not message the main agent until the user has answered.";
// Codex (0.163.0, 0.164.0, 0.166.0) runs no hook for write_stdin, the text typed into a running exec_command session (write_stdin.rs: it
// "continues a command that already ran PreToolUse as Bash"), and its PostToolUse names that command, not what was typed. A
// shell started on its terminal therefore runs whatever is typed into it unseen, including a T3 Code command that
// hands work to another agent: while a limit is set, starting one is refused as such a command is.
// A command the detector cannot classify (it throws) is taken for such a shell: under a limit it is refused as one, and with no
// limit the boundary allows it (recording it as an open shell), so a detector error never denies a call by itself.
export const codexTypedShell = (tool, args) => {
  try {
    return readsTerminal(toolCommand(tool, args));
  } catch {
    return true;
  }
};
export const TYPED_SHELL =
  'Hurry Up cannot see what write_stdin types into a shell that reads its commands from its terminal, which could start such work: run each command with its own exec_command call instead.';
// A shell that reads its terminal and that this Codex session opened while no limit refused it keeps running in the background
// (Codex emits no PostToolUse for a still-running exec_command, and none for write_stdin), so later input Hurry Up never sees
// could reach it under a limit. Each such session is recorded by the opening exec_command's tool_use_id under the native
// session, and removed when the session's final-output PostToolUse (the original call id, from the write_stdin that observed its
// exit) arrives. While one is open, a limit set in this Codex session cannot be enforced: it is refused, as any setup Hurry Up
// cannot enforce a limit in is, until the user exits that shell or starts a new Codex session.
const terminalsKey = session => ({ codexTerminals: String(session) });
export const TERMINAL_OPEN_ISSUE = `${UNSUPPORTED_SETUP} A shell that reads its commands from the terminal is still open in this Codex session (opened before this limit), and Hurry Up cannot see what is typed into it, so this limit cannot be enforced. End that shell with write_stdin (send \`exit\`), or start a new Codex session, then set the limit again. Tell the user and do no task work.`;
/** Record a terminal-reading shell this session just opened (an allowed exec_command/Bash PreToolUse), by its tool_use_id. */
export function openCodexTerminal(c, input) {
  // A recorded review can be denied, but executes nothing and has no matching PostToolUse.
  if (input.review_only === true || typeof input.tool_use_id !== 'string' || !codexTypedShell(input.tool_name, input.tool_input)) return;
  const token = hash(input.tool_use_id);
  c.bindings.transaction(terminalsKey(input.session_id), old => {
    const rows = old ?? {};
    check(rows[token] !== undefined || Object.keys(rows).length < 10000, 'capacity', 'Too many recorded Codex terminal sessions.');
    rows[token] = true;
    return { value: rows, result: null };
  });
}
/** Drop the record for an exec_command/Bash session that has ended (its final-output PostToolUse, by the original call id). */
export function closeCodexTerminal(c, input) {
  if (typeof input.tool_use_id !== 'string') return;
  const token = hash(input.tool_use_id);
  if (!c.bindings.read(terminalsKey(input.session_id))?.[token]) return;
  c.bindings.transaction(terminalsKey(input.session_id), old => {
    if (old) delete old[token];
    return { value: old ?? {}, result: null };
  });
}
/** Whether this Codex session has an open terminal-reading shell, so a limit set now cannot be enforced. */
export const codexTerminalOpen = (c, session) => Object.keys(c.bindings.read(terminalsKey(session)) ?? {}).length > 0;
/** Forget this session's terminal records when the session ends. */
export const clearCodexTerminals = (c, session) => c.bindings.transaction(terminalsKey(session), () => ({ value: {}, result: null }));
// Cache per hook envelope only. Never cache a missing or partially written header.
const metas = new WeakMap();
const metadataPath = input => (input.hook_event_name === 'SubagentStop' ? input.agent_transcript_path : input.transcript_path);
export async function waitForCodexHeader(input) {
  const path = metadataPath(input);
  if (!path || (input.agent_id && !['UserPromptSubmit', 'SubagentStart'].includes(input.hook_event_name))) return;
  const until = performance.now() + Math.min(input.hook_event_name === 'SessionEnd' ? 80 : 300, timeLeft(800) - 500);
  for (;;) {
    const meta = codexHeader(path);
    if (meta) {
      metas.set(input, meta);
      return;
    }
    if (performance.now() + 20 > until) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
export function metadata(input) {
  const path = metadataPath(input);
  if (!path) return null;
  const meta = metas.get(input) ?? codexHeader(path);
  check(meta, 'transcript-pending', 'Codex has not finished writing session metadata. Retry after the rollout is available.');
  // The version is checked where every host's is (Controller.noteHost): an untested version is named in a limited request.
  check(meta && (meta.session_id ?? meta.id) === input.session_id, 'parentage', 'Codex transcript session does not match the native hook.');
  id(meta.id);
  if (input.agent_id) check(meta.id === input.agent_id, 'parentage', 'Codex transcript thread does not match the native child hook.');
  return meta;
}
/** The Codex version that started the session, from the rollout's session_meta, or null (no transcript yet). */
export const codexVersion = input => metadata(input)?.cli_version ?? null;
export function codexParticipant(input) {
  if (input.agent_id) return id(input.agent_id);
  // A hook-provided transcript can distinguish root threads in one session.
  // Without a transcript, ordinary legacy root hooks use session_id.
  return metadata(input)?.id ?? id(input.session_id);
}
// Spawns are kept by the native thread that makes them, which its children name as their parent. Each admission is keyed by
// its hashed call id: { parent (the binding that admitted it), allowed, n (its number, in the order admitted), turn (the
// parent's native turn), rollout (the parent's session file), complete (a result arrived), childPath, child, closed, failed }.
// `done` lists the newest pruned call ids, so a repeated result for one of them changes nothing. `paths` keeps, for a dropped
// admission whose helper finished, the helper its path names ({ child, n }): Codex frees a path only when its helper is closed
// or gone (agent/registry.rs release_spawned_thread), so a later message can still name it. `count`: the last number given.
const key = parent => ({ codexSpawns: parent });
const DONE_KEPT = 2000,
  PATHS_KEPT = 2000;
const rowsOf = rows => Object.entries(rows ?? {}).filter(([token]) => !['done', 'starts', 'paths', 'count'].includes(token));
const rank = row => (Number.isSafeInteger(row.n) ? row.n : 0);
// A spawn that may still have made a helper Hurry Up has not matched to it.
const open = row => !row.child && !row.failed && !row.closed;
// A helper that was bound and is no longer active can never start again. One not bound yet is not finished: it may be between
// its start's decision and its attach (another hook process).
const finished = (c, agent) => {
  const b = c.lookup(agent);
  return Boolean(b) && !c.active(b);
};
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// An identity read from a session file is kept only when it is one a hook could carry.
const safe = value => {
  try {
    return id(value);
  } catch {
    return null;
  }
};
// A spawn's native output: an object for a JSON result, null for plain text (an error, a hook's refusal, a cancellation),
// undefined for anything else (unknown).
function outcome(output) {
  if (typeof output !== 'string') return undefined;
  try {
    const value = JSON.parse(output);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return null;
  }
}
// What the parent thread's own session file says about its spawns:
// - made: the helper each spawn created, by hashed call id. A v2 spawn writes it once the helper's thread exists and its first
//   turn is started, before the call's output, in the form the session's history mode keeps (rollout policy.rs at
//   rust-v0.147.0 and rust-v0.166.0), whatever the version: a paginated session an `item_completed` SubAgentActivity "started"
//   item (id: the call id, agent_thread_id, agent_path; with the thread and turn that spawned it), a legacy one a
//   `sub_agent_activity` event (event_id: the call id). As probed: sessions 0.164.0 and 0.166.0 make are paginated, 0.147.0's
//   are legacy and stay legacy when resumed on 0.166.0.
// - outputs: each finished call's output (function_call_output by call id), success or not.
// - ended / aborted: turns that completed (task_complete) or were interrupted (turn_aborted), after all of their calls.
// - interrupted: the helper each successful interrupt_agent call interrupted, by hashed call id (a SubAgentActivity
//   "interrupted" item, written before the call's result: interrupt_agent.rs at rust-v0.166.0).
// A forked thread's file starts with history copied from its parent: a SubAgentActivity item names its own thread, and a
// copied record never names a call admitted in this thread.
function spawnEvidence(paths, thread) {
  const ev = { made: new Map(), outputs: new Map(), ended: new Set(), aborted: new Set(), abortUnknown: false, interrupted: new Map() };
  for (const path of paths) {
    let records;
    try {
      ({ records } = readTranscript(path));
    } catch {
      continue;
    }
    if (rolloutMeta(records)?.id !== thread) continue;
    for (const r of records) {
      const p = r?.payload;
      if (!p || typeof p !== 'object') continue;
      if (r.type === 'response_item') {
        if (p.type === 'function_call_output' && typeof p.call_id === 'string') ev.outputs.set(hash(p.call_id), p.output);
        continue;
      }
      if (r.type !== 'event_msg') continue;
      const item =
        p.type === 'item_completed' && p.item?.type === 'SubAgentActivity' && (p.thread_id === undefined || p.thread_id === thread)
          ? { call: p.item.id, child: p.item.agent_thread_id, path: p.item.agent_path, kind: p.item.kind, turn: p.turn_id }
          : p.type === 'sub_agent_activity'
            ? { call: p.event_id, child: p.agent_thread_id, path: p.agent_path, kind: p.kind }
            : null;
      if (item) {
        if (item.kind === 'started' && typeof item.call === 'string' && safe(item.child))
          ev.made.set(hash(item.call), { ...item, path: safe(item.path) ?? undefined });
        else if (item.kind === 'interrupted' && typeof item.call === 'string' && safe(item.child))
          ev.interrupted.set(hash(item.call), item.child);
      } else if (p.type === 'task_complete' && typeof p.turn_id === 'string') ev.ended.add(p.turn_id);
      else if (p.type === 'turn_aborted') {
        if (typeof p.turn_id === 'string') ev.aborted.add(p.turn_id);
        else ev.abortUnknown = true;
      }
    }
  }
  return ev;
}
function ownTurns(path, thread) {
  let records;
  try {
    ({ records } = readTranscript(path));
  } catch {
    return [];
  }
  const rollout = decodeRollout(records, thread);
  return rollout ? rollout.ownTurns : [];
}
// One turn of a helper as its own session file records it, once that turn has started: its task_started (the last naming it: a
// fork's copied history comes first), whether it is the helper's latest turn (no later task_started), and whether it has ended
// (a task_complete, or a turn_aborted: a native interrupt, after which Codex runs no stop hook for a helper). The file is
// polled with a bounded backoff (within the hook's time budget, at most about 2 s) while the turn is not in it yet and the
// transcript records turns. An unchanged file identity, size, mtimeNs, and ctimeNs skips a full parse. null: not written in
// time, or not the helper's file.
export function nativeTurn(path, thread, turn) {
  let turns = false;
  let previous;
  const unchanged = stat =>
    previous &&
    stat.dev === previous.dev &&
    stat.ino === previous.ino &&
    stat.size === previous.size &&
    stat.mtimeNs === previous.mtimeNs &&
    stat.ctimeNs === previous.ctimeNs;
  const read = () => {
    let stat;
    try {
      stat = lstatSync(path, { bigint: true });
    } catch {
      return null;
    }
    if (!stat.isFile()) return null;
    if (unchanged(stat)) return undefined;
    let records;
    try {
      ({ records } = readTranscript(path));
    } catch {
      return null;
    }
    previous = stat;
    const rollout = decodeRollout(records, thread);
    turns = Boolean(rollout?.last);
    return rollout?.turn(turn) ?? null;
  };
  if (typeof path !== 'string') return null;
  let found = read(),
    delay = 20;
  for (const until = budget(); !found && turns;) {
    const remaining = until - performance.now();
    if (remaining <= 0) break;
    sleep(Math.min(delay, remaining));
    delay = Math.min(delay * 2, 100);
    const next = read();
    if (next !== undefined) found = next;
  }
  return found;
}
// A spawn's result, or its output read in its place: the spawn is complete, and holds its path.
function complete(rows, token, path) {
  rows[token].complete = true;
  if (path) hold(rows, token, path);
}
// Codex gives a path to one live agent at a time (agent/registry.rs reserve_agent_path) and gives it again only after that
// agent is gone, so of the admissions given one path (by a result, an output read in its place, or a record of the helper
// made), only the latest can still be or make a helper: every other one is closed, in whichever order their evidence arrived.
// Admissions are numbered as they are made (n); one an older Hurry Up made has no number and counts as earlier, in the order
// kept. A dropped admission's helper kept under that path (paths) is replaced by a later one's.
function hold(rows, token, path) {
  rows[token].childPath ??= path;
  const holders = rowsOf(rows)
    .map(([other, row], index) => ({ other, row, rank: [rank(row), index] }))
    .filter(h => h.row.childPath === path);
  if (!holders.length) return;
  const latest = holders.reduce((a, b) => (b.rank[0] > a.rank[0] || (b.rank[0] === a.rank[0] && b.rank[1] > a.rank[1]) ? b : a));
  for (const { other, row } of holders) if (other !== latest.other) row.closed = true;
  if (rows.paths?.[path] && rows.paths[path].n < latest.rank[0]) delete rows.paths[path];
}
// Settle admissions from the parent's session file: the helper each one made; a successful output whose result hook never
// arrived is its result; a spawn whose output is not a result (an error or a refusal), in a turn that completed normally, with
// no record of a helper made no helper (failed). A cancelled spawn ends its turn as aborted and may have made one: it stays.
function settle(rows, ev) {
  for (const [token, row] of rowsOf(rows)) {
    const made = ev.made.get(token);
    if (made) {
      row.child ??= made.child;
      if (row.child === made.child && typeof made.path === 'string') hold(rows, token, made.path);
      continue;
    }
    if (!open(row) || !ev.outputs.has(token)) continue;
    const result = outcome(ev.outputs.get(token));
    if (result === null) {
      if (typeof row.turn === 'string' && ev.ended.has(row.turn) && !ev.aborted.has(row.turn) && !ev.abortUnknown) row.failed = true;
    } else if (result && !row.complete) {
      if (safe(result.agent_id)) row.child = result.agent_id;
      complete(rows, token, safe(result.task_name) ?? undefined);
    }
  }
}
// Settled admissions decide nothing later: dropped (their call ids kept in `done`) so a long session does not reach the cap. A
// finished helper's path stays named (paths) until a later admission holds it or the helper is closed.
function prune(c, rows) {
  delete rows.starts; // Unmatched-start notes of an older Hurry Up.
  const done = Array.isArray(rows.done) ? rows.done : [],
    paths = rows.paths && typeof rows.paths === 'object' ? rows.paths : {};
  for (const [token, row] of rowsOf(rows)) {
    const over = Boolean(row.child) && finished(c, row.child);
    if (!row.failed && !row.closed && !over) continue;
    if (row.closed) {
      for (const [path, held] of Object.entries(paths)) if (held.child === row.child) delete paths[path];
    } else if (over && typeof row.childPath === 'string' && !(paths[row.childPath]?.n > rank(row))) {
      delete paths[row.childPath];
      paths[row.childPath] = { child: row.child, n: rank(row) };
    }
    delete rows[token];
    done.push(token);
  }
  rows.done = done.slice(-DONE_KEPT);
  rows.paths = Object.fromEntries(Object.entries(paths).slice(-PATHS_KEPT));
}
export function admitCodexSpawn(c, binding, input, allow) {
  if (input.review_only === true || !spawning(input.tool_name)) return;
  const rollout = typeof input.transcript_path === 'string' ? input.transcript_path : null;
  // The parent's file is read before the lock (only when an earlier admission is unsettled); it only grows.
  const ev =
    rollout && rowsOf(c.bindings.read(key(binding.session))).some(([, row]) => open(row))
      ? spawnEvidence([rollout], binding.session)
      : null;
  c.bindings.transaction(key(binding.session), old => {
    const rows = old ?? {},
      token = hash(input.tool_use_id),
      prior = rows[token];
    check(!prior || hash(prior.parent) === hash(binding), 'parentage', 'A Codex spawn identity was reused under a different root.');
    if (!prior) {
      if (ev) settle(rows, ev);
      prune(c, rows);
    }
    check(prior || rowsOf(rows).length < 10000, 'capacity', 'Too many recorded Codex delegation attempts.');
    // Numbers keep rising after admissions are dropped (count: the last one given).
    const n =
      Math.max(
        Number.isSafeInteger(rows.count) ? rows.count : 0,
        ...rowsOf(rows).map(([, row]) => rank(row)),
        ...Object.values(rows.paths ?? {}).map(held => held.n ?? 0)
      ) + 1;
    if (!prior) rows.count = n;
    rows[token] = prior ?? {
      parent: binding,
      allowed: allow === true,
      complete: false,
      n,
      ...(typeof input.turn_id === 'string' ? { turn: input.turn_id } : {}),
      ...(rollout ? { rollout } : {})
    };
    return { value: rows, result: null };
  });
}
const parsed = response => {
  if (typeof response !== 'string') return response;
  try {
    return JSON.parse(response);
  } catch {
    return null;
  }
};
export function recordCodexResult(c, binding, input) {
  if (codexTool(input.tool_name) === 'close_agent') {
    const result = parsed(input.tool_response);
    // Tagged native close_agent returns previous_status only after close succeeds.
    // A model-supplied target alone never proves completion or ownership.
    if (!result || !Object.hasOwn(result, 'previous_status')) return;
    const target = input.tool_input?.target;
    if (typeof target !== 'string') return;
    const rows = rowsOf(c.bindings.read(key(binding.session))).map(([, row]) => row);
    const named = rows.filter(row => !row.closed && row.childPath === target && row.child && hash(row.parent.root) === hash(binding.root));
    const child = c.lookup(target) ?? (named.length === 1 ? c.lookup(named[0].child) : null);
    // The close freed the target's native path, whichever request its spawn served: no later start may match these records.
    c.bindings.transaction(key(binding.session), old => {
      const value = old ?? {};
      for (const [, row] of rowsOf(value)) if (row.childPath === target || (child && row.child === child.session)) row.closed = true;
      for (const [path, held] of Object.entries(value.paths ?? {}))
        if (path === target || (child && held.child === child.session)) delete value.paths[path];
      delete value.starts;
      return { value, result: null };
    });
    if (child?.parent && hash(child.root) === hash(binding.root))
      c.finish(child, `codex-close:${hash([binding.agent, input.tool_use_id, target])}`);
    return;
  }
  if (!spawning(input.tool_name)) return;
  const token = hash(input.tool_use_id),
    rows = c.bindings.read(key(binding.session)),
    admission = rows?.[token];
  // A repeated result for a spawn whose record was already settled and dropped changes nothing.
  if (!admission && Array.isArray(rows?.done) && rows.done.includes(token)) return;
  check(
    admission?.allowed && hash(admission.parent) === hash(binding),
    'parentage',
    'Codex did not observe an admitted spawn for this native result.'
  );
  const result = parsed(input.tool_response);
  // This is native PostToolUse output, never model-supplied tool_input: v1 names the helper, v2 its path.
  const named = typeof result?.agent_id === 'string' ? id(result.agent_id) : null;
  const childPath = typeof result?.task_name === 'string' ? id(result.task_name) : null;
  // A v2 result names no helper: the parent's session file records the one this call made.
  const made =
    !named && childPath
      ? spawnEvidence(
          [input.transcript_path].filter(p => typeof p === 'string'),
          binding.session
        ).made.get(token)
      : null;
  const child = named ?? (made && (made.path === undefined || made.path === childPath) ? made.child : null);
  if (child) {
    const existing = c.lookup(child);
    if (existing)
      check(
        hash(existing.root) === hash(binding.root) && existing.parent === binding.agent,
        'parentage',
        'Codex child already belongs to another root.'
      );
    // Bound here, from native records (v1: the result names it; v2: the parent's own record of this call), so a helper that
    // spends before any hook of its own runs (0.166.0 can compact its context before its start hook) is found when an
    // interrupt or its session's end stops it. Its first hook is then a turn of a bound helper (followCodexTurn).
    else enlist(c, c.attach(binding, child));
  }
  c.bindings.transaction(key(binding.session), old => {
    const value = old ?? {},
      row = value[token];
    if (!row) {
      check(Array.isArray(value.done) && value.done.includes(token), 'parentage', 'Codex spawn admission disappeared.');
      return { value, result: null };
    }
    if (!row.complete) complete(value, token, childPath);
    if (child && !row.child) row.child = child;
    return { value, result: null };
  });
}
// The request a helper that is not yet bound joins, decided from `rows` (the parent thread's admissions) and native evidence
// (call: the hashed call id whose record names this helper; turn: the parent turn its first turn names, or the turn that
// record names), else null. row: the admission that records this helper as its child, if one is known.
function decide(rows, child, agentPath, { call, turn, madeTurn }) {
  const all = rowsOf(rows),
    one = list => {
      if (!list.length || new Set(list.map(([, row]) => hash(row.parent.root))).size !== 1) return null;
      return list[0][1].parent;
    };
  // A result or a settled record already names this helper.
  const recorded = all.filter(([, row]) => row.child === child);
  if (recorded.length) {
    const parent = one(recorded);
    return parent && { parent, row: null };
  }
  if (call) {
    const row = rows[call];
    if (!row?.allowed || (row.child && row.child !== child) || [turn, madeTurn].some(t => t !== undefined && t !== row.turn)) return null;
    return { parent: row.parent, row: call };
  }
  if (turn !== undefined) {
    const own = all.filter(([, row]) => row.allowed && row.turn === turn),
      parent = one(own),
      unmatched = own.filter(([, row]) => open(row));
    return parent && { parent, row: unmatched.length === 1 ? unmatched[0][0] : null };
  }
  // No native record names this helper (an untested version, or a file written later than the wait): every admission that
  // could have made it must be of one request. One with a result naming another path, or with another helper, did not.
  const could = all.filter(
    ([, row]) => row.allowed && open(row) && !(row.complete && row.childPath !== undefined && row.childPath !== agentPath)
  );
  const parent = one(could);
  return parent && { parent, row: could.length === 1 ? could[0][0] : null };
}
const budget = () => performance.now() + Math.max(0, timeLeft(2000));
// Native evidence of the spawn that made this helper: the parent's record naming it (call, and the turn that record names) and
// the parent turn its first turn names (turn), which describes the spawn whichever turn the hook runs in. Both files only grow;
// they are read outside the lock and re-read every 20 ms (within the hook's time budget, at most about 2 s) while the hook's own
// turn is not yet in the helper's file or an admission of its parent may still be running (no output, its turn not over): a
// helper's first turn starts before its spawn's record is written.
function nativeSpawn(c, input, parent, child) {
  const until = budget();
  for (;;) {
    const rows = c.bindings.read(key(parent));
    if (c.lookup(child) || rowsOf(rows).some(([, row]) => row.child === child)) return {};
    const paths = [
      ...new Set(
        rowsOf(rows)
          .map(([, row]) => row.rollout)
          .filter(p => typeof p === 'string')
      )
    ];
    const ev = spawnEvidence(paths, parent),
      made = [...ev.made].find(([, m]) => m.child === child);
    const turns = ownTurns(input.transcript_path, child),
      first = turns?.[0];
    if (made || first?.parent)
      return {
        ev,
        call: made?.[0],
        turn: first?.parent ?? undefined,
        madeTurn: typeof made?.[1].turn === 'string' ? made[1].turn : undefined
      };
    const seen = turns === null || turns.some(t => t.turn === input.turn_id);
    const running =
      paths.length &&
      rowsOf(rows).some(
        ([token, row]) =>
          row.allowed &&
          open(row) &&
          !ev.outputs.has(token) &&
          !(typeof row.turn === 'string' && (ev.ended.has(row.turn) || ev.aborted.has(row.turn)))
      );
    if ((seen && !running) || performance.now() >= until) return { ev };
    sleep(20);
  }
}
// What Hurry Up last saw of a bound helper: the turn of its latest hook, its own session file, and the participant epoch that
// turn runs in, so a turn that ends with no hook of the helper (a native interrupt) can be found and finished in its own epoch.
const seenKey = agent => ({ codexHelper: agent });
// The turn Hurry Up records as last seen for a helper an interrupt finished before any hook of it ran (reconcile).
const BEFORE_START = 'codex-before-start';
const epochOf = (c, binding) => {
  try {
    return c.runtimeFor(binding).read(binding.root)?.people?.[binding.agent]?.epoch ?? 0;
  } catch {
    return 0;
  }
};
const see = (c, binding, turn, rollout) => {
  c.bindings.transaction(seenKey(binding.session), () => ({
    value: { turn, epoch: epochOf(c, binding), ...(typeof rollout === 'string' ? { rollout } : {}) },
    result: null
  }));
  enlist(c, binding, rollout);
};
const rolloutOf = input => (input.hook_event_name === 'SubagentStop' ? input.agent_transcript_path : input.transcript_path);
// The session a thread family's main agent writes in: a root's (or a T3 Code delegated task's) own, else the one its helper
// is written in (parentSession, else its request's first).
const familyOf = binding => (!binding.parent || binding.t3 ? binding.session : (binding.parentSession ?? binding.root.session));
// The bound native helpers of a session family, whichever request each works for, working or finished: a helper keeps its
// thread after its turn ends, and a message may start another turn of it, which a native interrupt can end before any hook of
// it runs (Codex runs no stop hook for a helper's interrupted turn). Each entry ({ rollout, size }) names the helper's own
// session file and how much of it Hurry Up has accounted for (reconcile); an older Hurry Up wrote `true`. A helper Hurry Up no
// longer has, or that is not a native helper of the family, is dropped when found. At HELPERS_KEPT, a new helper first drops
// those, then finished helpers whose files have not grown since Hurry Up accounted for them, oldest first.
const familyKey = session => ({ codexHelpers: String(session) });
const HELPERS_KEPT = 10000;
const entryOf = value => (value && typeof value === 'object' ? value : {});
const nativeHelper = (helper, family) => Boolean(helper?.parent) && !helper.t3 && familyOf(helper) === family;
// Whether a listed helper's session file is still as large as when Hurry Up last accounted for it (it only grows).
function unchanged(entry) {
  if (typeof entry.rollout !== 'string' || !Number.isSafeInteger(entry.size)) return false;
  try {
    return lstatSync(entry.rollout).size === entry.size;
  } catch {
    return false;
  }
}
function enlist(c, helper, rollout) {
  const family = familyOf(helper),
    listed = c.bindings.read(familyKey(family))?.[helper.agent];
  if (listed !== undefined && (typeof rollout !== 'string' || entryOf(listed).rollout === rollout)) return;
  c.bindings.transaction(familyKey(family), old => {
    const value = old ?? {},
      kept = value[helper.agent];
    let count = Object.keys(value).length;
    if (kept === undefined && count >= HELPERS_KEPT)
      for (const finished of [false, true])
        for (const agent of Object.keys(value)) {
          if (count < HELPERS_KEPT * 0.9) break;
          if (!Object.hasOwn(value, agent)) continue;
          const other = c.lookup(c.localAgent(agent));
          if (!nativeHelper(other, family) || (finished && !c.active(other) && unchanged(entryOf(value[agent])))) {
            delete value[agent];
            count--;
          }
        }
    check(kept !== undefined || count < HELPERS_KEPT, 'capacity', 'Too many recorded Codex helpers.');
    value[helper.agent] = typeof rollout === 'string' && entryOf(kept).rollout !== rollout ? { rollout } : entryOf(kept);
    return { value, result: null };
  });
}
// Records how much of each helper's file Hurry Up has accounted for ({ agent → { rollout, size } }), and drops `gone` helpers.
function accounted(c, family, read, gone = []) {
  if (!read.size && !gone.length) return;
  c.bindings.transaction(familyKey(family), old => {
    const value = old ?? {};
    for (const agent of gone) if (!nativeHelper(c.lookup(agent), family)) delete value[agent];
    for (const [agent, { rollout, size }] of read) {
      const kept = entryOf(value[agent]);
      value[agent] = { rollout, size: kept.rollout === rollout && kept.size > size ? kept.size : size };
    }
    return { value, result: null };
  });
}
// A helper belongs to the request whose spawn made it, for its whole life. A later turn of it is started by a message
// (followup_task, send_input, or a send_message it picks up), which Codex records in that turn's task_started as the root
// thread's turn it descends from (root_turn_id), also for a message from a sibling or a nested helper. That root turn's
// binding names the request that started the turn: { ok, verified, owner }. The helper's own request: ok and verified. Another
// request (owner): ok only while neither request has a limit (nothing is enforced or counted), since its work is that
// request's, which none of its boundaries admitted; under a limit Hurry Up refuses the message that would start it
// (codexMessageRefusal), so this is reached only where that message was not seen. No root turn named (0.147.0), or one Hurry
// Up never bound: ok, not verified (the helper resumes only while its parent still works).
function turnRequest(c, binding, own, session) {
  const owner = codexRootOwner(c, binding, own?.root, session);
  if (!owner) return { ok: true, verified: false };
  if (hash(owner.root) === hash(binding.root)) return { ok: true, verified: true };
  return {
    ok: !limited(c.runtimeFor(binding).receipt(binding.root)) && !limited(c.runtimeFor(owner).receipt(owner.root)),
    verified: false,
    owner
  };
}
// A turn of a helper another request started, under a limit of either request (turnRequest): the hooks that would start work in
// it are refused (TURN_ELSEWHERE), its other hooks only read the helper's own request's usage (hooks.mjs), its usage is never
// counted for the helper's request, and under the other request's cost limit that request's cost is unknown from then on
// (codexElsewhere).
const awayKey = (agent, turn) => ({ codexAway: hash([agent, turn]) });
function away(c, binding, turn, owner) {
  c.bindings.transaction(awayKey(binding.session, turn), () => ({ value: { root: owner.root }, result: null }));
  codexElsewhere(c, owner, binding.agent, turn);
}
const STARTS = ['PreToolUse', 'UserPromptSubmit', 'SubagentStart'];
/** Whether this Codex helper hook runs in a turn of the helper another request started (refused there). */
export const codexTurnElsewhere = (c, input) =>
  typeof input.agent_id === 'string' &&
  typeof input.turn_id === 'string' &&
  Boolean(c.bindings.read(awayKey(input.agent_id, input.turn_id)));
export const TURN_ELSEWHERE =
  'Another request started this turn of yours, and its work cannot be counted under the request that started you. Do no more task work: return what you have.';
// The thread a native agent path names in this thread family (family: the thread at "/root"), or the admission that holds the
// path before its helper is known: { thread, row } from the spawn records of the thread one level up (the latest admission
// holding the path, else the helper a dropped admission left there). Where no admission there holds the path yet and some has
// not been given one (its result hook missed), they are settled from that thread's session file first: the record of the
// helper each spawn made, or a successful output. null where Hurry Up cannot tell.
function holder(c, family, path, depth = 0) {
  if (path === '/root') return { thread: family };
  const cut = path.lastIndexOf('/'),
    above = cut > 0 && depth < 32 ? holder(c, family, path.slice(0, cut), depth + 1) : null;
  if (!above?.thread) return null;
  const find = rows => {
    const held = rowsOf(rows)
      .map(([, row]) => row)
      .filter(row => row.childPath === path && !row.closed)
      .sort((x, y) => rank(y) - rank(x))[0];
    if (held) return { thread: held.child ?? null, row: held };
    return safe(rows?.paths?.[path]?.child) ? { thread: rows.paths[path].child } : null;
  };
  let rows = c.bindings.read(key(above.thread)),
    found = find(rows);
  if (!found && rowsOf(rows).some(([, row]) => row.allowed && !row.childPath && !row.failed && !row.closed)) {
    const ev = spawnEvidence(
      [
        ...new Set(
          rowsOf(rows)
            .map(([, row]) => row.rollout)
            .filter(p => typeof p === 'string')
        )
      ],
      above.thread
    );
    rows = c.bindings.transaction(key(above.thread), old => {
      const value = old ?? {};
      settle(value, ev);
      return { value, result: value };
    });
    found = find(rows);
  }
  return found;
}
// What the target of an agent tool call names in this thread family (an agent's thread id, or an agent path: absolute, or
// relative to the caller's own path, agent_path.rs): { named } (Hurry Up's binding of a thread id), { found } (what holds a
// path, holder), null where it names nothing or the main agent ("/root"), undefined where Hurry Up cannot tell.
function targeted(c, binding, input) {
  const args = input.tool_input,
    target = typeof args?.target === 'string' ? args.target.trim() : '';
  if (!target || target === '/root') return null;
  const named = safe(target) && c.lookup(target);
  if (named) return { named };
  // A relative path is under the caller's own: "/root" for a root thread (a T3 Code delegated task's main thread is the root
  // of its own CLI process), a helper's in its session_meta.
  let path = target;
  if (!target.startsWith('/')) {
    let own = '/root';
    if (binding.parent && !binding.t3) {
      try {
        const meta = metadata(input);
        own = meta?.agent_path ?? meta?.source?.subagent?.thread_spawn?.agent_path;
      } catch {
        return undefined;
      }
    }
    if (!safe(own) || !own.startsWith('/root')) return undefined;
    path = `${own}/${target}`;
  }
  return { found: holder(c, familyOf(binding), path) };
}
// The request whose helper a message tool call would give work: the request whose spawn made the helper its target names. null:
// the call names no helper (no target, or the main agent: "/root", a root thread, or a T3 Code delegated task's main thread,
// whose turns continue the session's current request); undefined: Hurry Up cannot tell.
function messaged(c, binding, input) {
  const target = targeted(c, binding, input);
  if (!target) return target;
  if (target.named) return target.named.parent && !target.named.t3 ? target.named.root : null;
  const helper = target.found?.thread ? c.lookup(target.found.thread) : null;
  return helper?.parent ? helper.root : (target.found?.row?.parent?.root ?? undefined);
}
// The calls that give an agent input that starts its next turn or joins its running one (the multi-agent v2 send_message and
// followup_task, the v1 send_input, with or without interrupt: it interrupts the turn first, then submits the input as a new
// turn, multi_agents/send_input.rs). resume_agent only reopens a closed agent's thread: it gives no input and starts no turn.
const MESSAGES = ['send_message', 'followup_task', 'send_input'];
export const OTHER_REQUEST =
  'That helper is working for another request, so the work you send it would be counted there, not under this one. Start a new helper for this work instead.';
export const UNKNOWN_AGENT =
  'Hurry Up cannot tell which request that helper is working for, so the work you send it could be counted under a request that did not ask for it. Send work only to helpers this request started (by their path or thread id), or start a new helper.';
/**
 * Why this message tool call is refused, else null. A message to a helper of another request would make work that request did
 * not start, counted there (or, joining its running turn, within that turn's request): refused while either request has a
 * limit. Without any limit nothing is counted, and the call is allowed. Under the caller's limit, a target Hurry Up cannot tell
 * is refused too. A message to the main agent is not checked here.
 */
export function codexMessageRefusal(c, binding, input) {
  if (!MESSAGES.includes(codexTool(input.tool_name))) return null;
  const owner = messaged(c, binding, input),
    mine = limited(c.runtimeFor(binding).receipt(binding.root));
  if (owner === null) return null;
  if (owner === undefined) return mine ? UNKNOWN_AGENT : null;
  if (hash(owner) === hash(binding.root)) return null;
  return mine || limited(c.runtimeFor({ root: owner }).receipt(owner)) ? OTHER_REQUEST : null;
}
function joined(c, input) {
  const existing = c.lookup(input.agent_id);
  if (!existing) return null;
  check(existing.parent && !existing.t3, 'parentage', 'Codex child identity is not an attached participant.');
  noteCodexStart(c, existing, input.turn_id);
  return existing;
}
export function startCodexChild(c, input) {
  id(input.agent_id);
  const existing = joined(c, input);
  if (existing) return existing;
  const meta = metadata(input),
    source = meta?.source?.subagent?.thread_spawn;
  const parentId = source?.parent_thread_id;
  id(parentId);
  check(
    meta.id === input.agent_id && (!meta.parent_thread_id || meta.parent_thread_id === parentId),
    'parentage',
    'Codex did not provide consistent native parentage.'
  );
  const agentPath = meta.agent_path ?? source.agent_path;
  check(
    !meta.agent_path || !source.agent_path || meta.agent_path === source.agent_path,
    'parentage',
    'Codex did not provide a consistent native child path.'
  );
  const evidence = nativeSpawn(c, input, parentId, input.agent_id);
  // A v1 result may have attached the helper meanwhile.
  const attached = joined(c, input);
  if (attached) return attached;
  // The decision and the record of this helper on its admission share the parent's lock; the attach follows. Until then the
  // helper is not bound, which the pruning above never takes for finished. The admission that made the helper also holds the
  // path its own session file names, so a message naming that path finds it even where the spawn's result hook never ran.
  const parent = c.bindings.transaction(key(parentId), old => {
    const rows = old ?? {};
    if (evidence.ev) settle(rows, evidence.ev);
    const decided = decide(rows, input.agent_id, agentPath, evidence);
    check(decided, 'parentage', 'Codex child start has no unambiguous admitted parent turn.');
    if (decided.row) rows[decided.row].child = input.agent_id;
    if (safe(agentPath)) for (const [token, row] of rowsOf(rows)) if (row.child === input.agent_id) hold(rows, token, agentPath);
    return { value: rows, result: decided.parent };
  });
  const binding = c.attach(parent, input.agent_id, input.turn_id);
  see(c, binding, input.turn_id, input.transcript_path);
  // The hook runs in the helper's first turn, its spawn's, unless an interrupt cut that turn's startup short: Codex then runs the
  // start hook in the helper's next turn (hook_runtime.rs run_pending_session_start_hooks, tasks/regular.rs), which a message
  // started. One another request started, under a limit, is not this request's work: the helper is finished at once.
  const request = turnRequest(c, binding, nativeTurn(input.transcript_path, input.agent_id, input.turn_id), input.session_id);
  if (!request.ok) {
    away(c, binding, input.turn_id, request.owner);
    c.finish(binding, hash(['codex-turn', input.agent_id, input.turn_id]));
    check(false, 'delegation', TURN_ELSEWHERE);
  }
  return binding;
}
// A helper's participant epoch and the requests in flight in it, read together while it is active; else null.
function working(c, helper) {
  const state = c.runtimeFor(helper).read(helper.root),
    who = state?.people?.[helper.agent];
  return who?.active && helper.epoch === (who.epoch ?? 0)
    ? {
        epoch: who.epoch ?? 0,
        inflight: Object.entries(state.inflight ?? {})
          .filter(([, agent]) => agent === helper.agent)
          .map(([activity]) => activity)
      }
    : null;
}
// Finishes the epoch `now` (working) of a helper whose turns in it are over, as its stop hook would: its session file is read once
// more for its own request (usage written after its last hook, the interrupted attempt; a file Hurry Up cannot read makes that
// request's cost unknown first: readCodexHelper), the requests that were in flight then settle, and that epoch finishes. A hook
// that has since resumed the helper made a new epoch, which neither the settling nor the finish touches: the runtime finishes an
// epoch only while it is the current one, under the receipt's lock. snapshot: the file as the caller already read it.
async function retire(c, helper, identity, rollout, now, snapshot) {
  await readCodexHelper(c, helper, rollout, snapshot ? { snapshot } : {});
  await c.settleInflight(helper, identity, { only: now.inflight });
  c.finish(helper, identity, { epoch: now.epoch });
}
// A helper's session file, read once: { records, identity, size, last }, or { error }. With `ending` (an interrupt
// Codex reported sent to a running helper) it is re-read every 20 ms, within the hook's time budget (at most about 2 s), while
// its latest turn has not ended: an interrupt Codex has sent but not yet applied.
function snapshot(path, thread, ending) {
  const read = () => {
    try {
      const s = readTranscript(path);
      return { ...s, last: decodeRollout(s.records, thread)?.last };
    } catch (error) {
      return { error };
    }
  };
  let s = read();
  for (const until = budget(); ending && s.last && !s.last.ended && performance.now() < until;) {
    sleep(20);
    s = read();
  }
  return s;
}
const sizeOf = path => {
  try {
    return lstatSync(path).size;
  } catch {
    return undefined;
  }
};
/*
 * One helper of a session family, whichever request it works for, working or finished: Codex may have run a turn of it, and
 * ended it, with no hook of its own (a native interrupt ends a helper's turn without one, also a turn a message started after
 * its last stop hook), and a turn Hurry Up never saw may be newer than the one it last saw. Unless its file is as Hurry Up last
 * accounted for it (entry: its family list entry), it is read once (readCodexHelper): every turn of its own request is counted
 * for that request, a turn another request started makes that request's cost unknown, and a file Hurry Up cannot read makes
 * its own request's cost unknown. A helper Hurry Up still has working, in the epoch Hurry Up last saw it in, whose turn is over
 * (its latest turn has ended, or a later turn has started) then finishes in that epoch; its own hooks read a turn of it still
 * running. closing (the session ends: the identity of its end): a helper still working finishes anyway. ending: its latest
 * turn's end is waited for (snapshot). interrupted: a successful interrupt_agent named it. Returns what of its file is now
 * accounted for ({ rollout, size }) once the helper is not working, else undefined.
 */
async function reconcile(c, helper, entry, { ending = false, closing, interrupted = false } = {}) {
  const seen = c.bindings.read(seenKey(helper.session)),
    rollout = seen?.rollout ?? entry.rollout,
    now = working(c, helper);
  if (typeof rollout !== 'string') {
    // Bound from its spawn's result and never seen by a hook of its own: what it spent can't be read (readCodexHelper), and
    // Codex runs no hook of it for a turn an interrupt ended, nor once its session ends. It finishes there, its request's cost
    // unknown. After an interrupt, its next turn is a new one (BEFORE_START): resumed only where its own request started it.
    if ((closing || interrupted) && now) {
      if (!closing) see(c, helper, BEFORE_START);
      await retire(c, helper, hash([closing ?? 'codex-interrupted', helper.agent, now.epoch]), rollout, now);
    }
    return undefined;
  }
  if (!ending && !(closing && now) && unchanged({ ...entry, rollout })) return undefined;
  const s = snapshot(rollout, helper.session, ending),
    current = Boolean(now) && (seen?.epoch === undefined || seen.epoch === now.epoch),
    over = Boolean(s.last) && (s.last.turn !== seen?.turn || s.last.ended);
  // Still running the turn Hurry Up last saw: its own hooks read it.
  if (current && !closing && s.last && !over) return undefined;
  if (now && current && (closing || over))
    await retire(
      c,
      helper,
      closing ? hash([closing, helper.agent]) : hash(['codex-ended', helper.agent, seen?.turn ?? null]),
      rollout,
      now,
      s.error ? null : s
    );
  else await readCodexHelper(c, helper, rollout, s.error ? {} : { snapshot: s });
  // A helper still working is read again at the next reconciliation: whether its turn is over is decided then.
  const size = s.size ?? sizeOf(rollout);
  return size === undefined || c.active(helper) ? undefined : { rollout, size };
}
// The family's listed helpers, and those of `binding`'s request an older Hurry Up bound without listing them, each reconciled
// (closing: deepest first), unless its file is as Hurry Up last accounted for it and, when closing, it is not working.
async function reconcileFamily(c, binding, { closing } = {}) {
  const family = familyOf(binding),
    list = c.bindings.read(familyKey(family)) ?? {},
    entries = new Map(Object.entries(list).map(([agent, entry]) => [agent, entryOf(entry)]));
  for (const [agent, person] of Object.entries(c.runtimeFor(binding).read(binding.root)?.people ?? {}))
    if (person.parent && person.active && !entries.has(agent)) entries.set(agent, {});
  const forCleanup = cleanupBindings(binding);
  const due = [],
    gone = [];
  for (const [agent, entry] of entries) {
    const quiet = unchanged(entry);
    if (quiet && !closing) continue;
    const helper = c.lookup(c.localAgent(agent));
    if (!nativeHelper(helper, family)) {
      if (Object.hasOwn(list, agent)) gone.push(agent);
    } else if (!quiet || c.active(helper)) due.push({ helper: forCleanup(helper), entry });
  }
  const depth = helper => {
    try {
      return participantDepth(c.runtimeFor(helper).read(helper.root)?.people ?? {}, helper.agent);
    } catch {
      return 0;
    }
  };
  if (closing) {
    for (const entry of due) entry.depth = depth(entry.helper);
    due.sort((a, b) => b.depth - a.depth);
  }
  const read = new Map();
  for (const { helper, entry } of due) {
    if (closing && !c.ownsExit(binding)) break;
    const current = c.lookup(helper.session);
    if (current?.runId !== helper.runId || current.epoch !== helper.epoch) continue;
    if (closing && timeLeft(600) < 600) {
      // Leave an explicit accounting gap instead of spending the remaining budget on another rollout.
      await readCodexHelper(c, helper, null);
      if (c.active(helper)) {
        c.settleInflightNow(helper, closing);
        c.finish(helper, hash([closing, helper.agent]));
      }
      continue;
    }
    const done = await reconcile(c, helper, entry, { closing });
    if (done) read.set(helper.agent, done);
  }
  accounted(c, family, read, gone);
}
/**
 * After a Codex helper's stop hook read its whole session file into its own request (syncTranscript: `read`, { path, size }) and
 * it finished: that much of its file is accounted for, so the next reconciliation reads it only once it grows.
 */
export function codexHelperRead(c, helper, read) {
  if (!read || !nativeHelper(helper, familyOf(helper)) || c.active(helper)) return;
  accounted(c, familyOf(helper), new Map([[helper.agent, { rollout: read.path, size: read.size }]]));
}
/**
 * When a Codex root turn ends: every helper of its session family, whichever request it works for, working or finished, is
 * reconciled: what it wrote that no hook of it read is counted, and one whose turn ended without a stop hook finishes.
 */
export async function settleCodexHelpers(c, binding) {
  await reconcileFamily(c, binding);
}
/**
 * When the Codex process of a session ends (SessionEnd): every helper of its session family, whichever request it works for, is
 * reconciled, and each still working finishes, deepest first.
 */
export async function endCodexHelpers(c, binding, identity) {
  await reconcileFamily(c, binding, { closing: identity });
}
/**
 * After a successful interrupt_agent (its result names the target's previous status): the helper it interrupted, named by the
 * caller's own session file (the call's SubAgentActivity "interrupted" record) or else by its target, whichever request it works
 * for and whether or not Hurry Up has it working, is reconciled once its turn's end is written (waited for where it was running).
 * Probed on 0.166.0: that end is already written when the call's PostToolUse runs.
 */
export async function settleInterrupted(c, binding, input) {
  if (codexTool(input.tool_name) !== 'interrupt_agent') return;
  const result = parsed(input.tool_response);
  if (!result || typeof result !== 'object' || !Object.hasOwn(result, 'previous_status')) return;
  const thread = binding.session;
  const recorded =
    typeof input.transcript_path === 'string'
      ? spawnEvidence([input.transcript_path], thread).interrupted.get(hash(input.tool_use_id))
      : undefined;
  const target = recorded ? null : targeted(c, binding, input);
  const helper = recorded ? c.lookup(recorded) : (target?.named ?? (safe(target?.found?.thread) ? c.lookup(target.found.thread) : null));
  if (!helper || !nativeHelper(helper, familyOf(helper))) return;
  const family = familyOf(helper),
    done = await reconcile(c, helper, entryOf(c.bindings.read(familyKey(family))?.[helper.agent]), {
      ending: result.previous_status === 'running',
      interrupted: true
    });
  if (done) accounted(c, family, new Map([[helper.agent, done]]));
}
/**
 * The first hook of a bound Codex helper's turn Hurry Up has not seen. A new turn means the helper's earlier turn is over: one
 * Hurry Up still has working (Codex ran no stop hook for it, a native interrupt) finishes first, in its own epoch. The turn is
 * the helper's request's work if that request started it (turnRequest): the helper continues, resumed if it had finished, also
 * after its parent has (a sibling's message), while the limit is not reached. A turn another request started, under a limit,
 * is that request's (away): its hooks that would start work are refused (TURN_ELSEWHERE), now and at its later hooks. A late
 * hook of an earlier turn changes nothing else. Returns the helper's binding, or null where nothing is known about the turn.
 */
export async function followCodexTurn(c, input) {
  const agent = input.agent_id,
    turn = input.turn_id;
  if (typeof agent !== 'string' || typeof turn !== 'string' || !turn) return null;
  let binding = c.lookup(agent);
  if (!binding?.parent || binding.t3) return null;
  const starts = STARTS.includes(input.hook_event_name);
  if (c.bindings.read(awayKey(agent, turn))) {
    check(!starts, 'delegation', TURN_ELSEWHERE);
    return binding;
  }
  if (binding.turn === turn || c.hasTurn(agent, turn)) return null;
  const path = rolloutOf(input),
    own = nativeTurn(path, agent, turn);
  if (!own) return null;
  // The turn before it, if Hurry Up saw one (a helper bound from its spawn's result before it started has none: this is its
  // first, its spawn's, unless an interrupt skipped its start hook there and a message started this one: turnRequest decides).
  const seen = c.bindings.read(seenKey(agent)),
    before = seen?.turn ?? (binding.turn !== 'attached' ? binding.turn : null),
    first = !seen && binding.turn === 'attached';
  const request = (before && before !== turn) || first ? turnRequest(c, binding, own, input.session_id) : { ok: true, verified: true };
  if (own.latest && ((before && before !== turn) || (first && !request.ok))) {
    // The epoch Hurry Up last saw the helper in, unless a hook of this turn has already resumed it (a new epoch).
    const now = working(c, binding);
    if (now && (seen?.epoch === undefined || seen.epoch === now.epoch))
      await retire(c, binding, hash(['codex-turn-over', agent, before ?? binding.turn]), seen?.rollout ?? path, now);
  }
  if (!request.ok) away(c, binding, turn, request.owner);
  else if (own.latest && before && !own.ended && !c.active(binding))
    binding = c.revive(binding, ['codex-turn', turn], { verified: request.verified }) || binding;
  if (own.latest) see(c, binding, turn, path);
  if (!request.ok) {
    check(!starts, 'delegation', TURN_ELSEWHERE);
    return binding;
  }
  return c.aliasTurn(agent, turn, binding);
}
