import fs from 'node:fs';
import path from 'node:path';
import { codexTool } from '../integrations/codex-lifecycle.mjs';
import { check, writeJSON, readJSON, directory, hash, noLinks } from './util.mjs';

// Native delegation calls checked against each host's tool implementation.
// This is a bench traffic-safety guard, never hurry-up enforcement evidence.
export const CHILD_ADMISSION = {
  codex: {
    tools: ['spawn_agent', 'resume_agent'],
    deny: ['spawn_agents_on_csv'],
    source: 'https://developers.openai.com/codex/subagents/'
  },
  claude: {
    tools: ['Agent', 'Task'],
    deny: ['TeamCreate', 'Workflow', 'CronCreate', 'ScheduleWakeup'],
    source: 'https://code.claude.com/docs/en/sub-agents'
  },
  // OpenCode 1: task (task_id resumes a child). OpenCode 2: subagent (sessionID continues a child).
  opencode: {
    tools: ['task', 'subagent'],
    deny: [],
    source: 'https://github.com/anomalyco/opencode/blob/dev/packages/opencode/src/tool/task.ts'
  },
  grok: {
    tools: ['spawn_subagent'],
    deny: ['workflow', 'scheduler_create'],
    source: 'https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/16-subagents.md'
  },
  pi: {
    tools: [],
    deny: [],
    unavailable:
      'Pi 0.84.4 core has no native child lifecycle or attached delegation tool; third-party extensions need a separately checked binding.',
    source: 'https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md'
  }
};
const RESPONSES_BUILTIN = {
  local_shell_call: 'local_shell',
  shell_call: 'shell',
  apply_patch_call: 'apply_patch',
  computer_call: 'computer'
};
export class ToolCallObserver {
  constructor() {
    this.calls = new Map();
  }
  observe(v) {
    const put = (key, name, args, nativeId) => {
      if (!name) return;
      const old = this.calls.get(key);
      this.calls.set(key, { id: nativeId ?? old?.id ?? key, name, args: args ?? old?.args ?? '' });
    };
    // Responses items the client executes: function_call (JSON arguments), custom_tool_call (freeform input, e.g. Codex
    // apply_patch) and the built-in shell/patch/computer calls (structured action). Server-side items are not tool turns.
    const item = i => {
      const builtin = RESPONSES_BUILTIN[i?.type];
      if (i?.type === 'function_call') put(i.call_id, i.name, i.arguments);
      else if (i?.type === 'custom_tool_call') put(i.call_id, i.name, { input: typeof i.input === 'string' ? i.input : '' });
      else if (builtin) put(i.call_id ?? i.id, builtin, i.action ?? i.operation ?? {});
    };
    if (v.type === 'response.completed' || v.object === 'response') for (const i of v.response?.output ?? v.output ?? []) item(i);
    if (v.type === 'response.output_item.done') item(v.item);
    for (const choice of v.choices ?? []) {
      for (const c of choice.message?.tool_calls ?? []) put(c.id, c.function?.name, c.function?.arguments);
      for (const c of choice.delta?.tool_calls ?? []) {
        const key = 'chat-' + choice.index + '-' + c.index,
          old = this.calls.get(key);
        put(key, c.function?.name ?? old?.name, (old?.args ?? '') + (c.function?.arguments ?? ''), c.id);
      }
    }
    if (v.type === 'content_block_start' && v.content_block?.type === 'tool_use')
      put('messages-' + v.index, v.content_block.name, '', v.content_block.id);
    if (v.type === 'content_block_delta' && v.delta?.type === 'input_json_delta') {
      const old = this.calls.get('messages-' + v.index);
      if (old) old.args += v.delta.partial_json;
    }
    if (v.type === 'message') for (const c of v.content ?? []) if (c.type === 'tool_use') put(c.id, c.name, JSON.stringify(c.input));
  }
  values() {
    return [...this.calls.values()].map(c => ({ ...c, args: typeof c.args === 'string' ? JSON.parse(c.args || '{}') : c.args }));
  }
}
export function createAdmission(file, host, ceiling) {
  check(CHILD_ADMISSION[host] && Number.isInteger(ceiling) && ceiling >= 0, 'CHILD_BOUND', 'Invalid native child ceiling.');
  writeJSON(file, { version: 1, host, ceiling, used: 0, ready: false, receipts: [] }, true);
}
export function admitNative(file, input) {
  noLinks(file);
  const lock = file + '.lock';
  let held = false;
  try {
    for (let i = 0; i < 200; i++) {
      try {
        fs.mkdirSync(lock, { mode: 0o700 });
        held = true;
        break;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
    check(held, 'ADMISSION_LOCK', 'Native admission is locked; deny delegation.');
    const state = readJSON(file);
    check(state.version === 1, 'ADMISSION_STATE', 'Invalid admission state.');
    if (input.kind === 'lifecycle') {
      state.actions ??= [];
      check(state.actions.length < 10000, 'ACTION_SIZE', 'Native observation exceeds bound.');
      const value = {
        kind:
          input.variant === 'compaction'
            ? 'native-continuation-event'
            : input.name === 'SubagentStart'
              ? 'native-attach'
              : 'native-lifecycle',
        variant: input.variant,
        phase: input.phase,
        name: input.name,
        at: Date.now(),
        trusted: true,
        source: 'native-bench-observer',
        participant: input.participant ? hash(input.participant) : null,
        parent: input.parent ? hash(input.parent) : null,
        child: input.child ? hash(input.child) : null,
        identityHash: hash(input.identity ?? {}),
        shapeKeys: input.shapeKeys ?? [],
        productSuccess: false
      };
      state.actions.push(value);
      writeJSON(file, state);
      return { allow: true };
    }
    if (input.kind === 'action') {
      check(
        ['before', 'after'].includes(input.phase) && typeof input.id === 'string' && typeof input.participant === 'string',
        'ACTION_ID',
        'Native tool observation needs identities.'
      );
      state.actions ??= [];
      check(state.actions.length < 10000, 'ACTION_SIZE', 'Native action observation exceeds bound.');
      const action = {
        kind: 'native-tool-' + input.phase,
        id: hash(input.id),
        eventId: input.eventId ?? null,
        participant: hash(input.participant),
        name: String(input.name ?? ''),
        argsHash: hash(input.args ?? {}),
        ...resumeIdentity(state.host, input.name, input.args),
        at: Date.now(),
        trusted: true,
        source: 'native-bench-observer',
        productSuccess: false
      };
      if (!state.actions.some(x => x.kind === action.kind && x.participant === action.participant && x.id === action.id))
        state.actions.push(action);
      writeJSON(file, state);
      return { allow: true };
    }
    if (input.kind === 'ready') {
      state.ready = true;
      writeJSON(file, state);
      return { allow: true };
    }
    const counter = childGuard({ host: state.host, ceiling: 1000000 });
    counter.reserve([{ id: 'count', name: input.name ?? '', args: input.args ?? {} }], 0);
    const count = counter.used;
    if (!count) return { allow: true };
    check(
      typeof input.id === 'string' && input.id.length > 0 && typeof input.participant === 'string' && input.participant.length > 0,
      'ADMISSION_ID',
      'Native delegation needs stable participant and tool-call identities.'
    );
    const id = hash([input.participant, input.id]),
      contents = hash({ name: input.name, args: input.args }),
      existing = state.receipts.find(r => r.id === id);
    check(!existing || existing.contents === contents, 'ADMISSION_REPLAY', 'Native delegation replay changed contents.');
    if (existing) return { allow: true, replay: true };
    check(state.used + count <= state.ceiling, 'CHILD_CEILING', 'Bench safety: lifetime native child allowance exhausted.');
    state.used += count;
    state.receipts.push({ id, contents, count, participant: hash(input.participant), at: Date.now(), productSuccess: false });
    writeJSON(file, state);
    return { allow: true, count, total: state.used };
  } catch (e) {
    return { allow: false, reason: e.code ?? 'ADMISSION_FAILURE' };
  } finally {
    if (held) fs.rmdirSync(lock);
  }
}
function resumeIdentity(host, name = '', args = {}) {
  const tool = codexTool(name);
  const target =
    host === 'codex' && tool === 'resume_agent'
      ? args.target
      : host === 'claude' && ['Agent', 'Task'].includes(tool)
        ? args.resume
        : host === 'opencode' && tool === 'task'
          ? args.task_id
          : host === 'opencode' && tool === 'subagent'
            ? args.sessionID
            : null;
  return typeof target === 'string' && target.length ? { variant: 'child-resume', targetHash: hash(target) } : {};
}
export function admissionReady(file) {
  const state = readJSON(file);
  check(state.ready === true, 'ADMISSION_NOT_LOADED', 'Native bench safety registration was not observed before model traffic.');
  return state;
}
export function childGuard({ host, ceiling, journal, onEvent = () => {} }) {
  const config = CHILD_ADMISSION[host];
  check(config && Number.isInteger(ceiling) && ceiling >= 0, 'CHILD_BOUND', 'Invalid native child admission ceiling.');
  check(!config.unavailable || ceiling === 0, 'CHILD_ADMISSION_UNAVAILABLE', config.unavailable ?? 'Child admission is unavailable.', 2);
  let used = 0;
  const accepted = new Map();
  if (journal) {
    directory(path.dirname(journal));
    check(!fs.existsSync(journal), 'ADMISSION_REPLAY', 'Child guard journals cannot be reset within a session.');
    writeJSON(journal, { version: 1, host, ceiling, used, accepted: [] }, true);
  }
  function count(call) {
    const name = codexTool(call.name);
    check(
      !config.deny.includes(name),
      'CHILD_TOOL_UNBOUNDED',
      'The selected native tool can create children outside the checked admission path.'
    );
    if (name === 'multi_tool_use.parallel') {
      check(Array.isArray(call.args?.tool_uses), 'CHILD_TOOL_SCHEMA', 'Invalid parallel tool call.');
      return call.args.tool_uses.reduce((n, c) => n + count({ name: c.recipient_name, args: c.parameters }), 0);
    }
    if (!config.tools.includes(name)) return 0;
    return 1;
  }
  return {
    get used() {
      return used;
    },
    reserve(calls, requestId) {
      const next = [];
      let increment = 0;
      for (const call of calls) {
        const n = count(call);
        if (!n) continue;
        const id = hash([requestId, call.id]),
          content = hash(call);
        check(!accepted.has(id) || accepted.get(id) === content, 'CHILD_TOOL_REPLAY', 'Delegation identity changed.');
        if (!accepted.has(id)) {
          increment += n;
          next.push([id, content]);
        }
      }
      check(used + increment <= ceiling, 'CHILD_CEILING', 'Approved lifetime child count exhausted before native delegation.');
      used += increment;
      for (const [id, content] of next) accepted.set(id, content);
      if (journal) writeJSON(journal, { version: 1, host, ceiling, used, accepted: [...accepted] });
      if (increment)
        onEvent({ kind: 'bench-child-admission', host, requestId, count: increment, total: used, ceiling, productSuccess: false });
    }
  };
}
