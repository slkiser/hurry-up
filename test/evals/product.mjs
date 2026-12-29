import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { mock } from 'node:test';
import { lockState } from '../../src/store.mjs';
import { hook } from '../../integrations/hooks.mjs';
import { T3_ISSUES } from '../../integrations/t3-evidence.mjs';
import { sameText } from '../../integrations/t3-text.mjs';
import { inProcessHook } from '../product-harness.mjs';
import { clockOptions, controller, prompt, t3, temp, tool, turn } from '../t3-test-helpers.mjs';
import { binding } from './traces.mjs';

export const limit = 'HURRY UP 10m';
const session = 'session-a';
const agent = { createdBy: 'agent', creationSource: 'mcp' };

export function setup(t) {
  const dir = temp(t),
    db = t3(dir),
    c = controller(dir, db);
  const send = inProcessHook(c.install, {
    now: clockOptions.now,
    handle(current, input) {
      current.t3Found = c.t3Found;
      current.fetcher = clockOptions.fetcher;
      return hook(current, input);
    }
  });
  return { dir, db, c, send };
}

export async function wrappers(t, expected, legacy) {
  const checks = {};
  for (const [name, accept] of Object.entries(expected)) {
    const { db, c, send } = setup(t);
    const row = { text: limit };
    let sent = limit;
    if (name === 'handoff') sent = 'f1\n\nUser message:\n' + limit;
    if (name === 'acp') sent += "<runtime_info>In case you're asked: you are running in T3 Code through the f1</runtime_info>";
    if (name === 'skill') {
      row.text += ' $f1';
      sent += ' /f1\n/f1';
    }
    if (name === 'tool-origin') {
      Object.assign(row, agent);
      sent = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n" + limit;
    }
    if (['linked', 'forged-sender', 'wrong-environment'].includes(name)) {
      Object.assign(row, agent, { linkedSender: { threadId: 's1', environmentId: 'e1' } });
      const sender = name === 'forged-sender' ? 's2' : 's1',
        env = name === 'wrong-environment' ? 'e2' : 'e1';
      sent = `[T3 Code: the agent in T3 thread "${sender}" on linked environment "${env}" sent this message, not the user.]\n\n` + limit;
    }
    // Inject the previous adapter's inability to parse either new banner.
    if (legacy && ['tool-origin', 'linked'].includes(name)) sent = 'f2' + sent;
    turn(db, row);
    const output = await send({ hook_event_name: 'UserPromptSubmit', session_id: session, prompt_id: 'p1', prompt: sent });
    const b = c.lookup(session);
    const matched = b?.t3?.request === 'run-1';
    const rejected = Boolean(b && !b.t3 && c.runtime.receipt(b.root)?.commandIssue?.message === T3_ISSUES.message);
    checks[name] = sameText(sent, row) === accept && (accept ? !output.decision && matched : rejected);
  }
  return checks;
}

async function allowed(c, name, args) {
  const result = await tool(c, session, 'p1', 'mcp__t3_code__tool_call', { name, arguments: args });
  return result?.hookSpecificOutput?.permissionDecision !== 'deny';
}

export async function lifecycle(t, calls, legacy) {
  const checks = {};
  for (const active of [true, false]) {
    const { db, c } = setup(t);
    const text = active || legacy ? limit : 'f1';
    turn(db, { text });
    await prompt(c, session, 'p1', text);
    db.subagent({ id: 's1', parent: 'thread-a', run: 'run-1', child: 'helper' });
    turn(db, { thread: 'helper', native: 'helper', run: 'work', text: 'f2', ...agent, senderThreadId: 'thread-a' });
    turn(db, { thread: 'other', native: 'other', run: 'other-run', text: limit });
    await prompt(c, 'other', 'p2', limit);
    db.run({ id: 'queued', thread: 'other', ordinal: 2, status: 'queued', providerThread: 'pt-other', message: 'later' });
    if (active) {
      checks.owned = await allowed(c, 't3_thread_organize', { action: 'archive', threadId: 'helper' });
    }
    const decisions = [];
    for (const [name, args] of calls) decisions.push(await allowed(c, name, args));
    checks[active ? 'limited' : 'ordinary'] = decisions.every(pass => pass === !active);
  }
  return checks;
}

export async function automation(t, trace, legacy) {
  const { db, c } = setup(t);
  turn(db, { text: limit, scheduledTaskId: 'a1' });
  await prompt(c, session, 'p1', limit);
  const pause = scheduledTaskId => allowed(c, 'schedule_task', { scheduledTaskId, enabled: false });
  return { 'schedule-owner': (await pause('a1')) && !(await pause('a2')), ...binding(trace, legacy) };
}

// Keep descriptor ownership and cleanup in Store.read. Only the opened receipt reports a different identity.
function changedDuringOpen(store, key) {
  const target = fs.lstatSync(store.path(key));
  const fstat = fs.fstatSync;
  const mismatch = mock.method(fs, 'fstatSync', (...args) => {
    const stat = fstat(...args);
    if (stat.dev === target.dev && stat.ino === target.ino) stat.ino = -1;
    return stat;
  });
  try {
    syncBuiltinESMExports();
    store.read(key);
    return false;
  } catch (error) {
    return error.code === 'file-changed';
  } finally {
    mismatch.mock.restore();
    syncBuiltinESMExports();
  }
}

export async function contention(t, events, legacy) {
  const { db, c, send } = setup(t);
  turn(db, { text: limit });
  await prompt(c, session, 'p1', limit);
  const { store } = c.runtime;
  const { root } = c.require(session);
  const path = store.path(root);
  const before = fs.readFileSync(path);
  const lock = join(store.directory, '.lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }));
  let attempts = 0,
    elapsed = 0,
    allRefused = true;
  // Advance only the real lock loop's monotonic deadline, without sleeping for two seconds.
  const start = Math.floor(performance.now());
  const now = mock.method(performance, 'now', () => start + elapsed);
  const wait = mock.method(Atomics, 'wait', (_array, _index, _value, ms) => {
    elapsed += ms;
    if (elapsed > (events.length + 1) * 2000) throw new Error('Retry bound exceeded');
    return 'timed-out';
  });
  try {
    for (const name of events) {
      attempts++;
      const { hookSpecificOutput: out } = await send({
        hook_event_name: 'PreToolUse',
        session_id: session,
        prompt_id: 'p1',
        tool_use_id: 'u' + attempts,
        tool_name: name,
        tool_input: {},
        cwd: '/t3-project'
      });
      const refused = out?.permissionDecision === 'deny' && /state is busy.*check status/i.test(out.permissionDecisionReason);
      allRefused &&= refused;
      if (refused && !legacy) break;
    }
  } finally {
    wait.mock.restore();
    now.mock.restore();
  }
  return {
    'busy-refusal': attempts > 0 && allRefused && lockState(store.directory).state === 'busy',
    bounded: attempts === 1 && elapsed > 0 && elapsed <= 2000,
    unchanged: before.equals(fs.readFileSync(path)),
    'file-changed': changedDuringOpen(store, root)
  };
}
