import assert from 'node:assert/strict';
import { writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { Controller } from '../integrations/common.mjs';
import { config } from '../src/core.mjs';
import { hash } from '../src/value.mjs';
import { controllerConfig, inProcessHook, isolateConfig, observations, testDirectory } from './product-harness.mjs';
import { RUNTIME_SUBDIRS } from './private-temp.mjs';
import { lifecycleHook } from './product-install.mjs';

const version = '0.147.0';
function family({ dir, cfg, send, options, deps }) {
  const c = new Controller(cfg);
  const root = { session_id: 'family', turn_id: 'root-turn' };
  const spawn = (parent = root, call = 'spawn', tool = 'spawn_agent') =>
    send({ ...parent, hook_event_name: 'PreToolUse', tool_name: tool, tool_use_id: call, tool_input: { message: 'work' } });
  const spawned = (child = 'child', parent = root, call = 'spawn', tool = 'spawn_agent') =>
    send({
      ...parent,
      hook_event_name: 'PostToolUse',
      tool_name: tool,
      tool_use_id: call,
      tool_response: JSON.stringify({ agent_id: child })
    });
  // A helper's session file as Codex writes it before its start hook: session_meta, then its first turn's task_started
  // (0.147.0: without turn_attribution; 0.164.0 and later name the parent turn that spawned it, parentTurn, and the root
  // thread's turn it descends from, rootTurn: the parent turn for a helper of the root). before: the history a forked helper's
  // file starts with (forkHistory).
  function nativeChild(
    child = 'child',
    parent = 'family',
    turn = 'child-turn',
    extra = {},
    { parentTurn, rootTurn = parentTurn, before = [] } = {}
  ) {
    const path = join(dir, `${child}.jsonl`);
    writeFileSync(
      path,
      [
        {
          type: 'session_meta',
          payload: {
            id: child,
            session_id: 'family',
            cli_version: '0.147.0',
            parent_thread_id: parent,
            source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } },
            ...extra
          }
        },
        ...before
      ]
        .map(r => JSON.stringify(r) + '\n')
        .join('')
    );
    return helperTurn({ session_id: 'family', agent_id: child, agent_type: 'default', transcript_path: path }, turn, {
      parentTurn,
      rootTurn
    });
  }
  // A later turn of a helper: its task_started, appended to its file (a message started it: parentTurn, rootTurn as above).
  function helperTurn(input, turn, { parentTurn, rootTurn = parentTurn } = {}) {
    const attribution =
      parentTurn || rootTurn
        ? {
            turn_attribution: { turn_id: turn, parent_turn_id: parentTurn ?? null, root_turn_id: rootTurn ?? null },
            root_turn_id: rootTurn
          }
        : {};
    appendFileSync(
      input.transcript_path,
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: turn, ...attribution } }) + '\n'
    );
    return { ...input, turn_id: turn };
  }

  return { c, dir, cfg, root, send, spawn, spawned, nativeChild, helperTurn, records: observations(c.install.directory), options, deps };
}

const submit = (root, active) => ({ ...root, hook_event_name: 'UserPromptSubmit', prompt: active ? 'HURRYUP 5m' : 'Ordinary work' });
export function installedFixture(t, active = true) {
  const h = lifecycleHook(t, 'codex', version);
  const f = family({ ...h, cfg: h.config, send: (input, timeout = 10000) => h.send(input, { timeout }) });
  f.send(submit(f.root, active));
  return { ...f, binding: f.c.require('family') };
}

// Exercise hook order and accounting against real rollouts and persisted bindings.
// Only cases checking status or uninstall also need a registered installation.
export async function fixture(t, active = true, { registered = false } = {}) {
  const h = registered ? lifecycleHook(t, 'codex', version) : null;
  const dir = h?.dir ?? testDirectory(t, 'hurryup-codex-', RUNTIME_SUBDIRS);
  const cfg = h?.config ?? join(dir, 'installation.json');
  if (!h) {
    isolateConfig(t, dir);
    const settings = controllerConfig(dir, 'codex', { installationId: hash(dir).slice(0, 24), hostVersion: version, config: config({}) });
    writeFileSync(cfg, JSON.stringify({ ...settings, scope: 'global', mcp: false }));
  }
  const f = family({ ...h, dir, cfg, send: inProcessHook(cfg) });
  await f.send(submit(f.root, active));
  return { ...f, binding: f.c.require('family') };
}

// Codex running v2 spawns, as probed on the pinned 0.147.0, 0.164.0 and 0.166.0 CLIs with a scripted provider: the parent's
// session file gets the spawn call; once the helper's thread exists and its first turn has started, a record naming the
// helper the call made; then (after the result hook, for a success only) the call's output. A failed spawn gets only its
// output and no result hook; a turn ends with task_complete, an interrupted one with turn_aborted. The helper's own file
// names, in each turn's task_started, the parent turn that started it and the root turn it descends from. The forms depend on
// the session's history mode (rollout policy.rs), not on the version: records 'paginated' (a session 0.164.0 or later made:
// a SubAgentActivity item, turn attribution), 'legacy' (an older session resumed on 0.166.0: a sub_agent_activity event, turn
// attribution), '0.147.0' (a sub_agent_activity event, no turn attribution) or 'none' (neither, as an untested version might
// write). Rollout timestamps are written only where a test sets one: nothing reads them.
// provider, model: the model provider the session files name (session_meta.model_provider) and the model each hook names, for
// a test that prices usage.
export function codex(f, records = 'paginated', { provider, model } = {}) {
  const file = join(f.dir, 'family-rollout.jsonl'),
    tool = 'collaborationspawn_agent',
    attributed = ['paginated', 'legacy'].includes(records);
  const append = (...rows) => appendFileSync(file, rows.map(r => JSON.stringify(r) + '\n').join(''));
  writeFileSync(
    file,
    JSON.stringify({
      type: 'session_meta',
      payload: {
        id: 'family',
        session_id: 'family',
        cli_version: records === '0.147.0' ? '0.147.0' : '0.166.0',
        history_mode: records === 'paginated' ? 'paginated' : 'legacy',
        ...(provider ? { model_provider: provider } : {})
      }
    }) + '\n'
  );
  const at = parent => ({ ...parent, transcript_path: file, ...(model ? { model } : {}) });
  const spawn = (parent, call, path = '/root/review') => {
    append({ type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', namespace: 'collaboration', call_id: call } });
    return f.send({
      ...at(parent),
      hook_event_name: 'PreToolUse',
      tool_name: tool,
      tool_use_id: call,
      tool_input: { message: 'work', task_name: path.split('/').pop() }
    });
  };
  const record = (parent, call, child, path = '/root/review') => {
    if (records === 'paginated')
      append({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          thread_id: 'family',
          turn_id: parent.turn_id,
          item: { type: 'SubAgentActivity', id: call, kind: 'started', agent_thread_id: child, agent_path: path }
        }
      });
    if (['legacy', '0.147.0'].includes(records))
      append({
        type: 'event_msg',
        payload: { type: 'sub_agent_activity', event_id: call, agent_thread_id: child, agent_path: path, kind: 'started' }
      });
  };
  // A forked helper's file, as probed on 0.166.0 in both history modes: its own session_meta, then its parent's history copied
  // (the parent's session_meta and turns, the spawning turn cut off by turn_aborted), then a thread_settings_applied naming
  // the helper, where its own records begin (a paginated file numbers its records and names that one's ordinal). boundary:
  // false leaves that record out.
  const forkHistory = (parent, child, { boundary = true } = {}) => {
    const rows = [
      { type: 'session_meta', payload: { id: 'family', session_id: 'family' } },
      {
        type: 'event_msg',
        payload: {
          type: 'task_started',
          turn_id: 'earlier-turn',
          turn_attribution: { turn_id: 'earlier-turn', parent_turn_id: 'grandparent-turn', root_turn_id: 'earlier-turn' }
        }
      },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'earlier-turn' } },
      {
        type: 'event_msg',
        payload: {
          type: 'task_started',
          turn_id: parent.turn_id,
          turn_attribution: { turn_id: parent.turn_id, parent_turn_id: 'grandparent-turn', root_turn_id: parent.turn_id }
        }
      },
      { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: parent.turn_id } },
      ...(boundary ? [{ type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: child } }] : [])
    ];
    return records === 'paginated' ? rows.map((r, i) => ({ ordinal: i + 1, ...r })) : rows;
  };
  // The helper's thread and first turn (its own file), then, unless `unrecorded`, the parent's record of it.
  const create = (parent, call, child, { path = '/root/review', born, unrecorded = false, fork, boundary } = {}) => {
    const before = fork ? forkHistory(parent, child, { boundary }) : [];
    const meta = {
      cli_version: records === '0.147.0' ? '0.147.0' : '0.166.0',
      agent_path: path,
      ...(provider ? { model_provider: provider } : {}),
      history_mode: records === 'paginated' ? 'paginated' : 'legacy',
      ...(born ? { timestamp: born } : {}),
      ...(fork
        ? {
            forked_from_id: 'family',
            ...(records === 'paginated' && boundary !== false ? { subagent_history_start_ordinal: before.length } : {})
          }
        : {})
    };
    const input = f.nativeChild(child, 'family', `${child}-turn`, meta, { parentTurn: attributed ? parent.turn_id : undefined, before });
    if (!unrecorded) record(parent, call, child, path);
    return model ? { ...input, model } : input;
  };
  // A later turn of a helper, started by a message from `by` (a root request turn) or by nothing Codex names.
  const later = (input, turn, by) => f.helperTurn(input, turn, attributed && by ? { parentTurn: by.turn_id, rootTurn: by.turn_id } : {});
  const output = (call, text) => append({ type: 'response_item', payload: { type: 'function_call_output', call_id: call, output: text } });
  const resultInput = (parent, call, path) => ({
    ...at(parent),
    hook_event_name: 'PostToolUse',
    tool_name: tool,
    tool_use_id: call,
    tool_response: JSON.stringify({ task_name: path })
  });
  // A successful spawn: its result hook, then its output.
  const result = async (parent, call, path = '/root/review') => {
    const out = await f.send(resultInput(parent, call, path));
    output(call, JSON.stringify({ task_name: path }));
    return out;
  };
  const end = async parent => {
    append({ type: 'event_msg', payload: { type: 'task_complete', turn_id: parent.turn_id } });
    await f.send({ ...at(parent), hook_event_name: 'Stop', last_assistant_message: 'done' });
  };
  const abort = parent => append({ type: 'event_msg', payload: { type: 'turn_aborted', turn_id: parent.turn_id, reason: 'interrupted' } });
  const start = input => f.send({ ...input, hook_event_name: 'SubagentStart' });
  const stop = input =>
    f.send({
      ...input,
      transcript_path: null,
      agent_transcript_path: input.transcript_path,
      hook_event_name: 'SubagentStop',
      last_assistant_message: 'done'
    });
  // A message from a root request's turn to a helper (multi-agent v2 followup_task), admitted as delegation there.
  const followup = (parent, call, target = '/root/review') =>
    f.send({
      ...at(parent),
      hook_event_name: 'PreToolUse',
      tool_name: 'collaborationfollowup_task',
      tool_use_id: call,
      tool_input: { target, message: 'more' }
    });
  // A message tool call from a helper (its own file names its path).
  const message = (input, tool, call, args) =>
    f.send({ ...input, hook_event_name: 'PreToolUse', tool_name: tool, tool_use_id: call, tool_input: args });
  // A native interrupt of a helper's turn: turn_aborted in its file, and no hook.
  const interrupt = input =>
    appendFileSync(
      input.transcript_path,
      JSON.stringify({ type: 'event_msg', payload: { type: 'turn_aborted', turn_id: input.turn_id, reason: 'interrupted' } }) + '\n'
    );
  // A successful interrupt_agent from a root request's turn, as probed on 0.166.0: the caller's file records the helper it
  // interrupted (a SubAgentActivity "interrupted" item, in the form of the session's history mode) before the call's result.
  const interruptAgent = async (parent, call, target, child, previous = 'running') => {
    if (records === 'paginated')
      append({
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          thread_id: 'family',
          turn_id: parent.turn_id,
          item: { type: 'SubAgentActivity', id: call, kind: 'interrupted', agent_thread_id: child, agent_path: target }
        }
      });
    if (['legacy', '0.147.0'].includes(records))
      append({
        type: 'event_msg',
        payload: { type: 'sub_agent_activity', event_id: call, agent_thread_id: child, agent_path: target, kind: 'interrupted' }
      });
    const pre = await f.send({
      ...at(parent),
      hook_event_name: 'PreToolUse',
      tool_name: 'collaborationinterrupt_agent',
      tool_use_id: call,
      tool_input: { target }
    });
    assert.equal(denied(pre), false, reason(pre));
    return f.send({
      ...at(parent),
      hook_event_name: 'PostToolUse',
      tool_name: 'collaborationinterrupt_agent',
      tool_use_id: call,
      tool_input: { target },
      tool_response: JSON.stringify({ previous_status: previous })
    });
  };
  // A helper's next tool call (in the turn `input` names, by default its first): the request its boundary was charged to (null
  // for a call refused before any boundary: a turn another request started), and whether it was allowed.
  let calls = 0;
  const use = async (input, child = input.agent_id) => {
    const id = `${child}-tool-${++calls}`;
    const out = await f.send({
      session_id: 'family',
      agent_id: child,
      turn_id: input.turn_id ?? `${child}-turn`,
      transcript_path: input.transcript_path,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: id,
      tool_input: { command: 'true' }
    });
    const boundary = f.records().find(r => r.eventId === `PreToolUse:${id}`);
    if (boundary) assert.equal(boundary.participant, hash(child), "the boundary is the helper's own");
    return { root: boundary?.root ?? null, allowed: out.hookSpecificOutput?.permissionDecision !== 'deny' };
  };
  // The request a helper's tool call in its first turn is charged to: the call must be allowed and reach a boundary.
  const charged = async child => {
    const { root, allowed } = await use({ turn_id: `${child}-turn`, transcript_path: join(f.dir, `${child}.jsonl`) }, child);
    assert.equal(allowed, true, `${child}'s tool call is allowed`);
    assert.notEqual(root, null, `${child}'s tool call reaches a boundary`);
    return root;
  };
  // A new request in the same session (the user's next prompt).
  const request = async (turn, prompt = 'HURRYUP 2m') => {
    const parent = { ...f.root, turn_id: turn };
    await f.send({ ...at(parent), hook_event_name: 'UserPromptSubmit', prompt });
    return { parent, root: f.c.require('family').root };
  };
  const rows = () => f.c.bindings.read({ codexSpawns: 'family' }) ?? {};
  return {
    file,
    tool,
    spawn,
    record,
    create,
    later,
    output,
    resultInput,
    result,
    end,
    abort,
    start,
    stop,
    followup,
    message,
    interrupt,
    interruptAgent,
    use,
    charged,
    request,
    rows
  };
}
export const UNMATCHED = /no unambiguous admitted parent turn/,
  OTHER = /working for another request/,
  UNKNOWN = /cannot tell which request that helper/,
  ELSEWHERE = /Another request started this turn/;
export const reason = out => out.hookSpecificOutput?.permissionDecisionReason ?? '',
  denied = out => out.hookSpecificOutput?.permissionDecision === 'deny';
