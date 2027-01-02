import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { install } from '../installer/lifecycle.mjs';
import { isolateConfig, testClock } from './product-harness.mjs';
import { T3Records, t3Turn, t3Work, t3Delegating } from '../integrations/t3.mjs';
import { pendingKey, worktreeKey } from '../integrations/ownership.mjs';
import { Controller } from '../integrations/common.mjs';
import { hook } from '../integrations/hooks.mjs';
import { contract } from '../integrations/registry.mjs';
import { syncTranscript } from '../integrations/transcript.mjs';
import { admitCodexSpawn, startCodexChild, toCodexRoot } from '../integrations/codex-lifecycle.mjs';
import { snapshot, total } from '../src/pricing.mjs';
import { hash } from '../src/value.mjs';
import {
  temp,
  t3,
  turn,
  configFor,
  clockOptions,
  controller,
  prompt,
  tool,
  stop,
  limited,
  nextCall,
  hold,
  pollingClock
} from './t3-test-helpers.mjs';

// A pre-upgrade installation could persist an unverified binding. Reconstruct
// that state only after proving a fresh hook refuses the same input.
function legacyAttachment(c, session, cwd, text = 'Write the tests.', turn = 'q1') {
  assert.equal(c.lookup(session), null);
  const parent = c.lookup('session-a');
  c.attach(parent, session, turn, {
    t3: { thread: null, instance: parent.t3.instance, helperOf: parent.t3.thread, task: hash(text), cwd }
  });
}
function recordHelper(db, native, text, instance = 'claudeAgent') {
  const thread = 'child-' + native;
  db.subagent({ id: 'sub-' + native, parent: 'thread-a', run: 'run-1', child: thread, instance });
  turn(db, { thread, native, run: 'run-' + native, text, instance, createdBy: 'agent', creationSource: 'mcp', senderThreadId: 'thread-a' });
}

test('T3 handoffs quoting an earlier agent register the parent request for delegate_task', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  const text = 'HURRY UP 10m\nShip it.';
  const history = 'Context from Codex:\n[T3 Code: the agent in T3 thread "earlier" sent this message, not the user.]\n\nOld task.';
  turn(store, { text });
  await prompt(c, 'session-a', 'p1', history + '\n\nUser message:\n' + text);
  const task = 'Write the tests.';
  const delegate = await tool(c, 'session-a', 'p1', 'mcp__t3_code__delegate_task', { task });
  assert.equal(delegate.hookSpecificOutput?.permissionDecision, undefined);
  recordHelper(store, 'session-b', task);
  const child = await prompt(c, 'session-b', 'q1', task);
  assert.notEqual(child.decision, 'block', child.reason);
  const root = c.t3Root('thread-a', 'run-1').root;
  assert.deepEqual(root, c.lookup('session-a').root);
  assert.deepEqual(c.lookup('session-b').root, root);
  assert.equal(limited(c, 'session-b').intent.limits.timeMs, 600000);
});

test("T3 Code: matching words cannot join a limit until T3's records verify the helper", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    stateDir = store.stateDir,
    cwd = join(dir, 'work');
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const root = c.lookup('session-a').root;
  const delegate = args =>
    hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      prompt_id: 'p1',
      cwd,
      tool_name: 'mcp__t3-code__delegate_task',
      tool_use_id: `call-${nextCall()}`,
      tool_input: args
    });
  await delegate({ task: 'Review the change.' });
  // T3 trims the task before it adds the role line.
  await delegate({ task: '  Write the tests.\n', role: 'tester' });
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  const start = (session, text, at = cwd) =>
    hook(c, { hook_event_name: 'UserPromptSubmit', session_id: session, prompt_id: 'q1', cwd: at, prompt: text });
  const roleTask = 'Act as the tester sub-agent for this task.\n\nWrite the tests.';
  assert.equal((await start('session-b', roleTask)).decision, 'block');
  assert.equal(c.lookup('session-b'), null);
  // Another folder has no notes: a new session there is not a helper.
  await start('session-c', 'Review the change.', join(dir, 'elsewhere'));
  assert.equal(c.lookup('session-c').parent, null);
  // In the helpers' folder a session whose first prompt is none of their tasks may still be a helper: it is stopped.
  const unsure = await start('session-d', 'Something else.');
  assert.equal(unsure.decision, 'block');
  assert.match(unsure.reason, /cannot tell whether it is a helper that an agent under a limit in this folder started/);
  assert.equal(c.lookup('session-d'), null);
  for (const session of ['session-e', 'session-f']) {
    assert.equal((await start(session, 'Review the change.')).decision, 'block');
    assert.equal(c.lookup(session), null);
  }
  c.t3Found = { ...c.t3Found, stateDir };
  recordHelper(store, 'session-b', roleTask);
  await start('session-b', 'Act as the tester sub-agent for this task.\n\nWrite the tests.');
  assert.equal(c.lookup('session-b').parent, 'session-a');
  assert.deepEqual(c.lookup('session-b').root, root);
  for (const session of ['session-e', 'session-f']) {
    recordHelper(store, session, 'Review the change.');
    assert.equal((await start(session, 'Review the change.'), c.lookup(session).parent), 'session-a', session);
  }
});

test('T3 Code: a delegate_task argument given as null is left out, as T3 reads it: a null role adds no role line to the noted task', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    cwd = join(dir, 'work');
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const out = await hook(c, {
    hook_event_name: 'PreToolUse',
    session_id: 'session-a',
    prompt_id: 'p1',
    cwd,
    tool_name: 'mcp__t3_code__delegate_task',
    tool_use_id: `call-${nextCall()}`,
    tool_input: { task: 'Fix the docs.', role: null, target: { providerInstanceId: null, driverKind: null }, isolation: null }
  });
  assert.equal(out.hookSpecificOutput?.permissionDecision, undefined);
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  assert.equal(c.t3Store.read(pendingKey(cwd))[0].text, 'Fix the docs.');
  assert.equal(
    (await hook(c, { hook_event_name: 'UserPromptSubmit', session_id: 'session-b', prompt_id: 'q1', cwd, prompt: 'Fix the docs.' }))
      .decision,
    'block'
  );
  assert.equal(c.lookup('session-b'), null);
  c.t3Found = { ...c.t3Found, stateDir: store.stateDir };
  recordHelper(store, 'session-b', 'Fix the docs.');
  await hook(c, { hook_event_name: 'UserPromptSubmit', session_id: 'session-b', prompt_id: 'q1', cwd, prompt: 'Fix the docs.' });
  assert.equal(c.lookup('session-b').parent, 'session-a');
});

test("T3 Code: T3's record of a helper starting ends its note; a delegate_task call that cannot be noted is refused", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    stateDir = store.stateDir,
    cwd = join(dir, 'work');
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const delegate = task =>
    hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      prompt_id: 'p1',
      cwd,
      tool_name: 'mcp__t3-code__delegate_task',
      tool_use_id: `call-${nextCall()}`,
      tool_input: { task }
    });
  const start = (session, text) =>
    hook(c, { hook_event_name: 'UserPromptSubmit', session_id: session, prompt_id: 'q1', cwd, prompt: text });
  await delegate('Write the tests.');
  store.subagent({ id: 'sub-1', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  turn(store, {
    thread: 'thread-b',
    native: 'session-b',
    run: 'run-b1',
    text: 'Write the tests.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  await start('session-b', 'Write the tests.');
  assert.equal(c.lookup('session-b').parent, 'session-a');
  // No note is left: a new session in the folder, while T3's records cannot be read, is not taken for a helper.
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  await start('session-x', 'Write the tests.');
  assert.equal(c.lookup('session-x').parent, null);
  c.t3Found = { ...c.t3Found, stateDir };
  // A folder holds 16 notes.
  for (let i = 0; i < 16; i++) assert.equal((await delegate(`Task ${i}.`)).hookSpecificOutput.permissionDecision, undefined, `task ${i}`);
  const crowded = await delegate('Task 16.');
  assert.equal(crowded.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(crowded.hookSpecificOutput.permissionDecisionReason, /already waiting for 16 helpers in this folder/);
  // Notes that cannot be written refuse the call; notes that cannot be read stop a session T3's records cannot tell about.
  const pending = key => typeof key === 'object' && 't3Pending' in key,
    { transaction, read } = c.bindings;
  c.bindings.transaction = (key, change) => {
    if (pending(key)) throw new Error('busy');
    return transaction.call(c.bindings, key, change);
  };
  c.bindings.read = key => {
    if (pending(key)) throw new Error('busy');
    return read.call(c.bindings, key);
  };
  t.after(() => {
    c.bindings.transaction = transaction;
    c.bindings.read = read;
  });
  const unnoted = await delegate('Task 17.');
  assert.equal(unnoted.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(unnoted.hookSpecificOutput.permissionDecisionReason, /could not note this helper/);
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  assert.equal((await start('session-y', 'Anything.')).decision, 'block');
  c.t3Found = { ...c.t3Found, stateDir };
});

test('T3 Code: under a limit, a helper delegate_task would start in a worktree of its own is refused; one in this checkout is noted', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    cwd = join(dir, 'work');
  const notes = () => c.bindings.read(pendingKey(cwd)) ?? [];
  const delegate = (id, args) =>
    hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      prompt_id: id,
      cwd,
      tool_name: 'mcp__t3-code__delegate_task',
      tool_use_id: `call-${nextCall()}`,
      tool_input: args
    });
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const out = (await delegate('p1', { task: 'Write the tests.', isolation: 'worktree' })).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /cannot note a helper that T3 Code starts in a checkout of its own \(isolation "worktree"\)/);
  assert.equal(notes().length, 0);
  for (const isolation of ['shared', null, undefined])
    assert.equal(
      (await delegate('p1', { task: `Task ${isolation}.`, isolation })).hookSpecificOutput?.permissionDecision,
      undefined,
      String(isolation)
    );
  assert.equal(notes().length, 3);
  // Without a limit it is not refused.
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  turn(store, { run: 'run-2', ordinal: 2, text: 'List the files.' });
  await prompt(c, 'session-a', 'p2', 'List the files.');
  assert.equal(
    (await delegate('p2', { task: 'Write the tests.', isolation: 'worktree' })).hookSpecificOutput?.permissionDecision,
    undefined
  );
});

test('T3 Code: notes of helpers by two requests with the same task, a confirmed helper of another request, and a failed join keep each note to its own request', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    stateDir = store.stateDir,
    cwd = join(dir, 'work');
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  turn(store, { thread: 'thread-z', native: 'session-z', run: 'run-z1', text: 'List the files.' });
  await prompt(c, 'session-z', 'z1', 'List the files.');
  const delegate = (session, id, task) =>
    hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: session,
      prompt_id: id,
      cwd,
      tool_name: 'mcp__t3-code__delegate_task',
      tool_use_id: `call-${nextCall()}`,
      tool_input: { task }
    });
  const start = (session, text) =>
    hook(c, { hook_event_name: 'UserPromptSubmit', session_id: session, prompt_id: 'q1', cwd, prompt: text });
  const notes = () => c.bindings.read(pendingKey(cwd)) ?? [];
  await delegate('session-a', 'p1', 'Review the change.');
  assert.equal(notes().length, 1);
  // A request with no limit leaves no note; its helper, which T3's records show, takes nothing from session-a's note.
  await delegate('session-z', 'z1', 'Review the change.');
  store.subagent({ id: 'sub-z', parent: 'thread-z', run: 'run-z1', child: 'thread-y' });
  turn(store, {
    thread: 'thread-y',
    native: 'session-y',
    run: 'run-y1',
    text: 'Review the change.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-z'
  });
  await start('session-y', 'Review the change.');
  assert.equal(c.lookup('session-y').parent, 'session-z');
  assert.equal(notes().length, 1, "session-a's note stays");
  // A helper T3's records show is joined before its note goes: when joining fails, the note is still there.
  store.subagent({ id: 'sub-a', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  turn(store, {
    thread: 'thread-b',
    native: 'session-b',
    run: 'run-b1',
    text: 'Review the change.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  const attach = c.attach;
  c.attach = () => {
    throw new Error('busy');
  };
  await assert.rejects(start('session-b', 'Review the change.'));
  c.attach = attach;
  assert.equal(notes().length, 1);
  await start('session-b', 'Review the change.');
  assert.equal(c.lookup('session-b').parent, 'session-a');
  assert.equal(notes().length, 0, 'joined: the note is done with');
  // Two limited requests noted the same task: a session T3's records cannot tell about is stopped, not given either limit.
  turn(store, { thread: 'thread-c', native: 'session-c', run: 'run-c1', text: 'HURRY UP 1m\nCheck it.' });
  await prompt(c, 'session-c', 'c1', 'HURRY UP 1m\nCheck it.');
  await delegate('session-a', 'p1', 'Lint it.');
  await delegate('session-c', 'c1', 'Lint it.');
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  const unsure = await start('session-d', 'Lint it.');
  assert.equal(unsure.decision, 'block');
  assert.equal(c.lookup('session-d'), null);
  c.t3Found = { ...c.t3Found, stateDir };
});

test("T3 Code: a helper that joined from a note is checked once T3's records can be read; a task that cannot be noted is refused", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    stateDir = store.stateDir,
    cwd = join(dir, 'work');
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const delegate = (task, at = cwd) =>
    hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      prompt_id: 'p1',
      cwd: at,
      tool_name: 'mcp__t3-code__delegate_task',
      tool_use_id: `call-${nextCall()}`,
      tool_input: { task }
    });
  const start = (session, text) =>
    hook(c, { hook_event_name: 'UserPromptSubmit', session_id: session, prompt_id: 'q1', cwd, prompt: text });
  const notes = () => c.bindings.read(pendingKey(cwd)) ?? [];
  await delegate('Write the tests.');
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  // Two legacy bindings joined from the note: the helper, and another session that happens to start with the same words.
  for (const session of ['session-b', 'session-x']) {
    assert.equal((await start(session, 'Write the tests.')).decision, 'block');
    legacyAttachment(c, session, cwd);
    assert.equal(c.lookup(session).parent, 'session-a', session);
  }
  c.t3Found = { ...c.t3Found, stateDir };
  store.subagent({ id: 'sub-1', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  turn(store, {
    thread: 'thread-b',
    native: 'session-b',
    run: 'run-b1',
    text: 'Write the tests.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  turn(store, { thread: 'thread-x', native: 'session-x', run: 'run-x1', text: 'Write the tests.' });
  // The other session's next hook: T3's records show it is no helper, so the note stays for the helper still to come.
  await tool(c, 'session-x', 'q1', 'Bash');
  assert.equal(notes().length, 1);
  // The helper's next hook: T3's records show it is session-a's helper, so the note is done with.
  await tool(c, 'session-b', 'q1', 'Bash');
  assert.equal(notes().length, 0);
  // A task is noted as T3 trims it; one still too long to note, or a call with no folder, is refused.
  assert.equal((await delegate(' '.repeat(256 * 1024) + 'Review it.')).hookSpecificOutput.permissionDecision, undefined);
  assert.equal(notes().at(-1).text, 'Review it.');
  for (const [task, at] of [
    ['x'.repeat(256 * 1024 + 1), cwd],
    ['Review it.', null]
  ]) {
    const out = await delegate(task, at);
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /could not note this helper/);
  }
});

test("T3 Code: a helper that joined from a note ends one note of its own request, once T3's records show it", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    stateDir = store.stateDir,
    cwd = join(dir, 'work');
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const delegate = task =>
    hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      prompt_id: 'p1',
      cwd,
      tool_name: 'mcp__t3-code__delegate_task',
      tool_use_id: `call-${nextCall()}`,
      tool_input: { task }
    });
  const start = (session, text) =>
    hook(c, { hook_event_name: 'UserPromptSubmit', session_id: session, prompt_id: 'q1', cwd, prompt: text });
  const notes = () => c.bindings.read(pendingKey(cwd)) ?? [];
  for (let i = 0; i < 16; i++) await delegate('Write the tests.');
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  const helpers = Array.from({ length: 16 }, (_, i) => `session-h${i}`);
  for (const session of helpers) {
    assert.equal((await start(session, 'Write the tests.')).decision, 'block');
    legacyAttachment(c, session, cwd);
    assert.equal(c.lookup(session).parent, 'session-a', session);
  }
  c.t3Found = { ...c.t3Found, stateDir };
  // T3 has recorded the first helper's thread but not yet the delegate_task call that started it: it is checked again later.
  turn(store, {
    thread: 'thread-h0',
    native: 'session-h0',
    run: 'run-h0',
    text: 'Write the tests.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  await tool(c, 'session-h0', 'q1', 'Bash');
  assert.equal(notes().length, 16);
  // The second helper was started by session-a's next request (no limit): it ends no note of the first.
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  turn(store, { run: 'run-2', ordinal: 2, text: 'List the files.' });
  await prompt(c, 'session-a', 'p2', 'List the files.');
  assert.ok(c.t3Root('thread-a', 'run-2'));
  store.subagent({ id: 'sub-h1', parent: 'thread-a', run: 'run-2', child: 'thread-h1' });
  turn(store, {
    thread: 'thread-h1',
    native: 'session-h1',
    run: 'run-h1',
    text: 'Write the tests.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  await tool(c, 'session-h1', 'q1', 'Bash');
  assert.equal(notes().length, 16);
  // Each helper of the first request ends one note, once, however many share its task.
  for (const [i, session] of helpers.entries()) {
    if (i === 1) continue;
    if (i > 0) {
      store.subagent({ id: `sub-h${i}`, parent: 'thread-a', run: 'run-1', child: `thread-h${i}` });
      turn(store, {
        thread: `thread-h${i}`,
        native: session,
        run: `run-h${i}`,
        text: 'Write the tests.',
        createdBy: 'agent',
        creationSource: 'mcp',
        senderThreadId: 'thread-a'
      });
    } else store.subagent({ id: 'sub-h0', parent: 'thread-a', run: 'run-1', child: 'thread-h0' });
    await tool(c, session, 'q1', 'Bash');
    await tool(c, session, 'q1', 'Bash');
  }
  assert.equal(notes().length, 1, 'the note session-h1 joined from stays until it lapses');
  c.runtime.now = () => ({ wall: 1000 + 60 * 60 * 1000, mono: 1000, boot: 'boot' });
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  await start('session-z', 'Write the tests.');
  assert.equal(c.lookup('session-z').parent, null, 'after an hour it lapsed');
  c.t3Found = { ...c.t3Found, stateDir };
});

test('T3 Code: checking a helper that joined from a note does not wait for a busy database', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    stateDir = store.stateDir,
    cwd = join(dir, 'work'),
    path = join(stateDir, 'statev2.sqlite');
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  await hook(c, {
    hook_event_name: 'PreToolUse',
    session_id: 'session-a',
    prompt_id: 'p1',
    cwd,
    tool_name: 'mcp__t3-code__delegate_task',
    tool_use_id: `call-${nextCall()}`,
    tool_input: { task: 'Write the tests.' }
  });
  const notes = () => c.bindings.read(pendingKey(cwd)) ?? [];
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  await hook(c, { hook_event_name: 'UserPromptSubmit', session_id: 'session-b', prompt_id: 'q1', cwd, prompt: 'Write the tests.' });
  legacyAttachment(c, 'session-b', cwd);
  c.t3Found = { ...c.t3Found, stateDir };
  store.subagent({ id: 'sub-1', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  turn(store, {
    thread: 'thread-b',
    native: 'session-b',
    run: 'run-b1',
    text: 'Write the tests.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  store.db.close();
  const { released } = await hold(t, path, 2500),
    started = performance.now();
  await tool(c, 'session-b', 'q1', 'Bash');
  assert.ok(performance.now() - started < 1000, `waited ${Math.round(performance.now() - started)} ms`);
  assert.equal(notes().length, 1);
  await released;
  await tool(c, 'session-b', 'q1', 'Bash');
  assert.equal(notes().length, 0);
});

test("T3 Code: an agent's first message to a new session, recorded before the delegation that makes it a helper, is decided by the notes in its folder", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    cwd = join(dir, 'work');
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const delegate = task =>
    hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      prompt_id: 'p1',
      cwd,
      tool_name: 'mcp__t3-code__delegate_task',
      tool_use_id: `call-${nextCall()}`,
      tool_input: { task }
    });
  const start = (session, text) =>
    hook(c, { hook_event_name: 'UserPromptSubmit', session_id: session, prompt_id: 'q1', cwd, prompt: text });
  const notes = () => c.bindings.read(pendingKey(cwd)) ?? [];
  const child = (n, text) =>
    turn(store, {
      thread: `thread-${n}`,
      native: `session-${n}`,
      run: `run-${n}`,
      text,
      createdBy: 'agent',
      creationSource: 'mcp',
      senderThreadId: 'thread-a'
    });
  await delegate('Write the tests.');
  await delegate('Fix the docs.');
  // Its delegation is recorded while the turn waits: it joins as T3's records show, and its note is done with.
  child('b', 'Write the tests.');
  const polling = pollingClock(t, elapsed => {
    if (elapsed === 300) store.subagent({ id: 'sub-b', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  });
  await start('session-b', 'Write the tests.');
  assert.equal(polling.elapsed(), 300);
  assert.deepEqual([c.lookup('session-b').parent, c.lookup('session-b').t3.thread, notes().length], ['session-a', 'thread-b', 1]);
  // Publication timed out. Only a retry with authoritative lineage can join.
  child('c', 'Fix the docs.');
  assert.equal((await start('session-c', 'Fix the docs.')).decision, 'block');
  assert.equal(c.lookup('session-c'), null);
  assert.equal(polling.elapsed(), 4300);
  legacyAttachment(c, 'session-c', cwd, 'Fix the docs.');
  assert.deepEqual([c.lookup('session-c').parent, c.lookup('session-c').t3.thread, notes().length], ['session-a', null, 1]);
  store.subagent({ id: 'sub-c', parent: 'thread-a', run: 'run-1', child: 'thread-c' });
  await tool(c, 'session-c', 'q1', 'Bash');
  assert.equal(notes().length, 0);
  // An agent's new session whose first message is no noted task, in a folder with notes, is stopped; without notes it is new work.
  await delegate('Lint it.');
  child('d', 'Tidy up.');
  assert.equal((await start('session-d', 'Tidy up.')).decision, 'block');
  child('e', 'Tidy up more.');
  assert.equal(polling.elapsed(), 8300);
  t.mock.restoreAll();
  const other = join(dir, 'elsewhere'),
    started = performance.now();
  await hook(c, { hook_event_name: 'UserPromptSubmit', session_id: 'session-e', prompt_id: 'q1', cwd: other, prompt: 'Tidy up more.' });
  assert.deepEqual([c.lookup('session-e').parent, performance.now() - started < 1000], [null, true]);
});

test('T3 Code: a helper ends at most one note, even when its earlier check is no longer on record', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    stateDir = store.stateDir,
    cwd = join(dir, 'work');
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const notes = () => c.bindings.read(pendingKey(cwd)) ?? [];
  for (let i = 0; i < 2; i++)
    await hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      prompt_id: 'p1',
      cwd,
      tool_name: 'mcp__t3-code__delegate_task',
      tool_use_id: `call-${nextCall()}`,
      tool_input: { task: 'Write the tests.' }
    });
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  for (const session of ['session-b', 'session-c']) {
    await hook(c, { hook_event_name: 'UserPromptSubmit', session_id: session, prompt_id: 'q1', cwd, prompt: 'Write the tests.' });
    legacyAttachment(c, session, cwd);
  }
  c.t3Found = { ...c.t3Found, stateDir };
  store.subagent({ id: 'sub-b', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  turn(store, {
    thread: 'thread-b',
    native: 'session-b',
    run: 'run-b1',
    text: 'Write the tests.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  await tool(c, 'session-b', 'q1', 'Bash');
  assert.equal(notes().length, 1);
  // Another hook process of session-b that passed the first check before this one recorded it.
  c.bindings.transaction({ t3Checked: hash('session-b') }, () => ({ value: null, result: null }));
  await tool(c, 'session-b', 'q1', 'Bash');
  assert.equal(notes().length, 1, "session-c's note stays");
});

test('T3 Code: a helper T3 runs again in a new native session ends no second note', async t => {
  for (const host of ['claude', 'codex'])
    for (const readable of [true, false]) {
      const dir = temp(t),
        store = t3(dir),
        c = controller(dir, store, host),
        stateDir = store.stateDir,
        cwd = join(dir, 'work');
      const driver = host === 'codex' ? 'codex' : 'claudeAgent',
        label = `${host}, ${readable ? 'readable' : 'unreadable'}`;
      const event = (name, session, id, more) =>
        hook(c, { hook_event_name: name, session_id: session, prompt_id: id, turn_id: id, cwd, ...more });
      const notes = () => c.bindings.read(pendingKey(cwd)) ?? [];
      const helper = (native, run, ordinal) =>
        turn(store, {
          thread: 'thread-b',
          native,
          run,
          ordinal,
          text: 'Write the tests.',
          driver,
          createdBy: 'agent',
          creationSource: 'mcp',
          senderThreadId: 'thread-a'
        });
      turn(store, { text: 'HURRY UP 10m\nShip it.', driver });
      await event('UserPromptSubmit', 'session-a', 'p1', { prompt: 'HURRY UP 10m\nShip it.' });
      for (let i = 0; i < 2; i++)
        await event('PreToolUse', 'session-a', 'p1', {
          tool_name: 'mcp__t3-code__delegate_task',
          tool_use_id: `call-${nextCall()}`,
          tool_input: { task: 'Write the tests.' }
        });
      store.subagent({ id: 'sub-b', parent: 'thread-a', run: 'run-1', child: 'thread-b', instance: driver });
      helper('session-b', 'run-b1', 1);
      await event('UserPromptSubmit', 'session-b', 'q1', { prompt: 'Write the tests.' });
      assert.equal(notes().length, 1, label);
      // T3 could not resume the helper's session: it runs the thread's next run in a new one (ProviderTurnStartService).
      store.finish('run-b1');
      store.db
        .prepare(
          `UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json, '$.nativeThreadRef.nativeId', 'session-b2') WHERE provider_thread_id = 'pt-thread-b'`
        )
        .run();
      helper('session-b2', 'run-b2', 2);
      if (!readable) c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
      await event('UserPromptSubmit', 'session-b2', 'q2', { prompt: 'Write the tests.' });
      c.t3Found = { ...c.t3Found, stateDir };
      if (!readable) {
        assert.equal(c.lookup('session-b2'), null);
        await event('UserPromptSubmit', 'session-b2', 'q2', { prompt: 'Write the tests.' });
      }
      await event('PreToolUse', 'session-b2', 'q2', { tool_name: 'Bash', tool_use_id: `call-${nextCall()}`, tool_input: {} });
      assert.deepEqual([c.lookup('session-b2').parent, notes().length], ['session-a', 1], `${label}: the other helper's note stays`);
    }
});

test("T3 Code: a request T3 continues in a new native session keeps its limit and its clock, a helper's as well", async t => {
  for (const host of ['claude', 'codex'])
    for (const who of ['root', 'helper']) {
      const dir = temp(t),
        store = t3(dir),
        c = controller(dir, store, host),
        cwd = join(dir, 'work');
      const driver = host === 'codex' ? 'codex' : 'claudeAgent',
        label = `${host}, ${who}`;
      let wall = 1000;
      c.runtime.now = () => ({ wall, mono: wall, boot: 'boot' });
      const event = (name, session, id, more) =>
        hook(c, { hook_event_name: name, session_id: session, prompt_id: id, turn_id: id, cwd, ...more });
      const work = async (session, id, name = 'Bash', input = {}) =>
        (await event('PreToolUse', session, id, { tool_name: name, tool_use_id: `call-${nextCall()}`, tool_input: input }))
          .hookSpecificOutput?.permissionDecision;
      const moved = (thread, native) =>
        store.db
          .prepare(
            `UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json, '$.nativeThreadRef.nativeId', ?) WHERE provider_thread_id = ?`
          )
          .run(native, `pt-${thread}`);
      turn(store, { text: 'HURRY UP 1m stop\nShip it.', driver });
      await event('UserPromptSubmit', 'session-a', 'p1', { prompt: 'HURRY UP 1m stop\nShip it.' });
      const root = c.lookup('session-a').root;
      let [thread, run, session, id] = ['thread-a', 'run-1', 'session-a', 'p1'];
      if (who === 'helper') {
        await work('session-a', 'p1', 'mcp__t3-code__delegate_task', { task: 'Write the tests.' });
        store.subagent({ id: 'sub-b', parent: 'thread-a', run: 'run-1', child: 'thread-b', instance: driver });
        turn(store, {
          thread: 'thread-b',
          native: 'session-b',
          run: 'run-b1',
          text: 'Write the tests.',
          driver,
          createdBy: 'agent',
          creationSource: 'mcp',
          senderThreadId: 'thread-a'
        });
        await event('UserPromptSubmit', 'session-b', 'q1', { prompt: 'Write the tests.' });
        [thread, run, session, id] = ['thread-b', 'run-b1', 'session-b', 'q1'];
      }
      await event('Stop', session, id);
      // T3 could not resume the session after a usage limit: it runs the resume in a new one.
      store.finish(run);
      moved(thread, 'session-new');
      turn(store, {
        thread,
        native: 'session-new',
        run: 'run-resume',
        ordinal: 2,
        text: 'Continue where you left off.',
        driver,
        createdBy: 'user',
        creationSource: 'server',
        id: `limit-resume:${thread}:${run}:legacy`
      });
      wall += 30000;
      await event('UserPromptSubmit', 'session-new', 'r1', { prompt: 'Continue where you left off.' });
      const b = c.lookup('session-new');
      assert.deepEqual([b.root, b.parent, c.active(b)], [root, who === 'root' ? null : 'session-a', true], label);
      // A late Stop or SessionEnd of the replaced session does not end the request's turn in the new one.
      await event('Stop', session, id);
      await event('SessionEnd', session, id, { reason: 'other' });
      assert.equal(c.active(b), true, label);
      assert.notEqual(await work('session-new', 'r1'), 'deny', `${label}: within the limit`);
      // The request's own helper, started from the new session, joins it.
      if (who === 'root')
        assert.notEqual(await work('session-new', 'r1', 'mcp__t3-code__delegate_task', { task: 'Check the parser.' }), 'deny', label);
      wall += 31000;
      assert.equal(await work('session-new', 'r1'), 'deny', `${label}: the clock went on`);
    }
  // A thread whose request Hurry Up never held starts none under a limit.
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, {
    thread: 'thread-c',
    native: 'session-c',
    text: 'Continue where you left off.',
    createdBy: 'user',
    creationSource: 'server',
    id: 'limit-resume:thread-c:run-0:legacy'
  });
  await prompt(c, 'session-c', 'p1', 'Continue where you left off.');
  assert.equal(limited(c, 'session-c'), null);
});

test("T3 Code: a request T3 continues in a new native session is charged from that session's own transcript", async t => {
  for (const host of ['claude', 'codex']) {
    const dir = temp(t),
      c = new Controller(configFor(dir, host), clockOptions);
    c.t3Found = null;
    const data = { anthropic: { models: { one: { cost: { input: 1, output: 2 } } } } };
    c.price = async (provider, model) => {
      try {
        return snapshot(data, provider, model, '2026-09-22T00:00:00.000Z');
      } catch {
        return null;
      }
    };
    const run = id => ({ thread: 'thread-a', run: id, request: 'run-1', instance: host === 'codex' ? 'codex' : 'claudeAgent' });
    const root = c.receive('session-a', 'turn-1', 'HURRYUP $5', { t3: run('run-1') });
    const resumed = c.continueRoot('session-new', 'turn-2', root, run('run-2')),
      path = join(dir, `${host}.jsonl`);
    const tokens = n => ({
      input_tokens: n,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 20,
      reasoning_output_tokens: 0
    });
    const version = contract(host).versions.at(-1);
    const rows =
      host === 'claude'
        ? [
            { type: 'user', uuid: 'u', promptId: 'turn-2', sessionId: 'session-new', message: { role: 'user', content: 'x' } },
            {
              type: 'assistant',
              uuid: 'a',
              parentUuid: 'u',
              sessionId: 'session-new',
              message: {
                id: 'r-1',
                model: 'one',
                stop_reason: 'tool_use',
                content: [{ type: 'tool_use', id: 'call-r' }],
                usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
              }
            }
          ].map(r => ({ version, ...r }))
        : [
            { type: 'session_meta', payload: { id: 'session-new', cli_version: version, model_provider: 'anthropic' } },
            { type: 'turn_context', payload: { turn_id: 'turn-2', model: 'one' } },
            { type: 'response_item', payload: { type: 'function_call', call_id: 'call-r' } },
            {
              type: 'token_usage_record',
              payload: {
                thread_id: 'session-new',
                turn_id: 'turn-2',
                session_id: 'session-new',
                root_turn_id: 'turn-2',
                response_id: 'r-1',
                usage: tokens(100),
                turn_token_usage: tokens(100),
                thread_token_usage: tokens(100)
              }
            },
            { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: tokens(100), last_token_usage: tokens(100) } } }
          ];
    writeFileSync(path, rows.map(r => JSON.stringify(r) + '\n').join(''));
    await syncTranscript(c, resumed, { hook_event_name: 'PreToolUse', tool_use_id: 'call-r', transcript_path: path }, { env: {} });
    const state = c.runtime.read(root.root),
      cost = total(state.ledger, state.expected);
    assert.deepEqual([resumed.root, resumed.agent, cost.known, cost.amount], [root.root, 'session-a', true, '140000'], host);
    // A native helper the new session starts is written in that session, and joins the request.
    const kidPath = join(dir, `kid-${host}.jsonl`);
    if (host === 'claude') {
      const kid = c.attach(resumed, 'kid', 'kid-turn');
      writeFileSync(
        kidPath,
        rows
          .map(r => ({
            ...r,
            agentId: 'kid',
            uuid: `k${r.uuid}`,
            ...(r.uuid === 'a'
              ? { parentUuid: 'ku', message: { ...r.message, id: 'r-k', content: [{ type: 'tool_use', id: 'call-k' }] } }
              : {})
          }))
          .map(r => JSON.stringify(r) + '\n')
          .join('')
      );
      await syncTranscript(
        c,
        kid,
        { hook_event_name: 'PreToolUse', tool_use_id: 'call-k', transcript_path: path, agent_transcript_path: kidPath },
        { env: {} }
      );
      const after = c.runtime.read(root.root);
      assert.equal(total(after.ledger, after.expected).amount, '280000');
    } else {
      admitCodexSpawn(c, resumed, { tool_name: 'spawn_agent', tool_use_id: 'spawn-k' }, true);
      writeFileSync(
        kidPath,
        JSON.stringify({
          type: 'session_meta',
          payload: {
            id: 'kid',
            session_id: 'session-new',
            cli_version: version,
            parent_thread_id: 'session-new',
            source: { subagent: { thread_spawn: { parent_thread_id: 'session-new', depth: 1 } } }
          }
        }) + '\n'
      );
      const kid = startCodexChild(c, { session_id: 'session-new', turn_id: 'kid-turn', agent_id: 'kid', transcript_path: kidPath });
      assert.deepEqual([kid.root, kid.parent], [root.root, 'session-a']);
      // Its main agent is addressed by the thread it runs in now.
      assert.equal(toCodexRoot('send_input', { target: 'session-new' }, kid), true);
    }
    // Even a new session whose first turn has the id of the request's own first turn is bound to it.
    assert.throws(() => c.continueRoot('session-again', 'turn-1', root, run('run-3')), { code: 'owner' });
    c.continueRoot('session-again', 'turn-1', resumed, run('run-3'));
    assert.equal(c.lookup('session-again', 'turn-1')?.session, 'session-again', host);
  }
});

test("T3 Code: a helper T3 runs in a new native session ends the note of its thread's own task, whatever that session is sent first", async t => {
  for (const host of ['claude', 'codex']) {
    const dir = temp(t),
      store = t3(dir),
      c = controller(dir, store, host),
      stateDir = store.stateDir,
      cwd = join(dir, 'work');
    const driver = host === 'codex' ? 'codex' : 'claudeAgent';
    const event = (name, session, id, more) =>
      hook(c, { hook_event_name: name, session_id: session, prompt_id: id, turn_id: id, cwd, ...more });
    const notes = () => c.bindings.read(pendingKey(cwd)) ?? [],
      claimed = thread => c.bindings.read({ t3Ended: hash([thread, hash(c.lookup('session-a').root), driver]) }) === true;
    const helper = (thread, native, run, ordinal, text) =>
      turn(store, { thread, native, run, ordinal, text, driver, createdBy: 'agent', creationSource: 'mcp', senderThreadId: 'thread-a' });
    turn(store, { text: 'HURRY UP 10m\nShip it.', driver });
    await event('UserPromptSubmit', 'session-a', 'p1', { prompt: 'HURRY UP 10m\nShip it.' });
    await event('PreToolUse', 'session-a', 'p1', {
      tool_name: 'mcp__t3-code__delegate_task',
      tool_use_id: `call-${nextCall()}`,
      tool_input: { task: 'Write the tests.' }
    });
    // The helper starts while T3's records cannot be read: it joins from the note, and T3 replaces its session before it is checked.
    c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
    await event('UserPromptSubmit', 'session-b', 'q1', { prompt: 'Write the tests.' });
    c.t3Found = { ...c.t3Found, stateDir };
    store.subagent({ id: 'sub-b', parent: 'thread-a', run: 'run-1', child: 'thread-b', instance: driver });
    helper('thread-b', 'session-b', 'run-b1', 1, 'Write the tests.');
    store.finish('run-b1');
    store.db
      .prepare(
        `UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json, '$.nativeThreadRef.nativeId', 'session-b2') WHERE provider_thread_id = 'pt-thread-b'`
      )
      .run();
    // Its parent sends it more work, which T3 runs in the new session.
    helper('thread-b', 'session-b2', 'run-b2', 2, 'Also check the parser.');
    await event('UserPromptSubmit', 'session-b2', 'q2', { prompt: 'Also check the parser.' });
    assert.deepEqual([c.lookup('session-b2').parent, notes().length, claimed('thread-b')], ['session-a', 0, true], host);
    // A helper whose thread T3 started with a task no note holds ends none, and its thread's claim stays unused.
    await event('PreToolUse', 'session-a', 'p1', {
      tool_name: 'mcp__t3-code__delegate_task',
      tool_use_id: `call-${nextCall()}`,
      tool_input: { task: 'Write the docs.' }
    });
    store.subagent({ id: 'sub-c', parent: 'thread-a', run: 'run-1', child: 'thread-c', instance: driver });
    helper('thread-c', 'session-c', 'run-c1', 1, 'Write the docs, briefly.');
    await event('UserPromptSubmit', 'session-c', 'q1', { prompt: 'Write the docs, briefly.' });
    assert.deepEqual([c.lookup('session-c').parent, notes().length, claimed('thread-c')], ['session-a', 1, false], host);
  }
});

test('T3 Code: a request T3 continues in a native session that ran an earlier request of the thread keeps its own limit', async t => {
  for (const host of ['claude', 'codex'])
    for (const notice of host === 'claude' ? [false, true] : [false]) {
      const dir = temp(t),
        store = t3(dir),
        c = controller(dir, store, host),
        driver = host === 'codex' ? 'codex' : 'claudeAgent',
        label = `${host}${notice ? ', a task notification' : ''}`;
      let wall = 1000;
      c.runtime.now = () => ({ wall, mono: wall, boot: 'boot' });
      const event = (name, session, id, more) =>
        hook(c, { hook_event_name: name, session_id: session, prompt_id: id, turn_id: id, ...more });
      turn(store, { text: 'HURRY UP 10m\nList the files.', driver });
      await event('UserPromptSubmit', 'session-a', 'p1', { prompt: 'HURRY UP 10m\nList the files.' });
      const earlier = c.lookup('session-a');
      assert.equal(c.active(earlier), true, label);
      // The user switches the thread to another provider instance (a new native session there) and sets a limit; the earlier
      // request's turn never reported its end.
      store.finish('run-1');
      store.providerThread({ id: 'pt-second', thread: 'thread-a', native: 'session-second', driver, instance: 'second-instance' });
      store.run({ id: 'run-2', thread: 'thread-a', ordinal: 2, providerThread: 'pt-second', message: 'm-run-2' });
      store.message({ id: 'm-run-2', thread: 'thread-a', run: 'run-2', text: 'HURRY UP 1m stop\nShip it.' });
      await event('UserPromptSubmit', 'session-second', 'p2', { prompt: 'HURRY UP 1m stop\nShip it.' });
      const root = c.lookup('session-second').root;
      await event('Stop', 'session-second', 'p2');
      store.finish('run-2');
      // Back on the first instance, T3 resumes the limited request in that instance's native session.
      const prompt = notice ? '<task-notification>done</task-notification>' : 'Continue where you left off.';
      store.run({
        id: 'run-resume',
        thread: 'thread-a',
        ordinal: 3,
        providerThread: 'pt-thread-a',
        message: 'limit-resume:thread-a:run-2:legacy'
      });
      store.message({
        id: 'limit-resume:thread-a:run-2:legacy',
        thread: 'thread-a',
        run: 'run-resume',
        text: prompt,
        createdBy: 'user',
        creationSource: 'server'
      });
      await event('UserPromptSubmit', 'session-a', 'p3', { prompt });
      assert.deepEqual([c.lookup('session-a').root, c.t3Root('thread-a', 'run-2').root, c.active(earlier)], [root, root, false], label);
      wall += 61000;
      assert.equal(
        (await event('PreToolUse', 'session-a', 'p3', { tool_name: 'Bash', tool_use_id: `call-${nextCall()}`, tool_input: {} }))
          .hookSpecificOutput?.permissionDecision,
        'deny',
        label
      );
    }
});

test('T3 Code: a helper joins the request it was delegated in, after that request moves to another provider instance, and only from a run on its own', async t => {
  for (const host of ['claude', 'codex']) {
    const dir = temp(t),
      store = t3(dir),
      c = controller(dir, store, host),
      driver = host === 'codex' ? 'codex' : 'claudeAgent',
      cwd = join(dir, 'work');
    let wall = 1000;
    c.runtime.now = () => ({ wall, mono: wall, boot: 'boot' });
    const event = (name, session, id, more) =>
      hook(c, { hook_event_name: name, session_id: session, prompt_id: id, turn_id: id, cwd, ...more });
    const work = async (session, id) =>
      (await event('PreToolUse', session, id, { tool_name: 'Bash', tool_use_id: `call-${nextCall()}`, tool_input: {} })).hookSpecificOutput
        ?.permissionDecision;
    turn(store, { text: 'HURRY UP 1m stop\nShip it.', driver });
    await event('UserPromptSubmit', 'session-a', 'p1', { prompt: 'HURRY UP 1m stop\nShip it.' });
    const root = c.lookup('session-a').root;
    await event('PreToolUse', 'session-a', 'p1', {
      tool_name: 'mcp__t3-code__delegate_task',
      tool_use_id: `call-${nextCall()}`,
      tool_input: { task: 'Write the tests.' }
    });
    store.subagent({ id: 'sub-b', parent: 'thread-a', run: 'run-1', child: 'thread-b', instance: driver });
    turn(store, {
      thread: 'thread-b',
      native: 'session-b',
      run: 'run-b1',
      text: 'Write the tests.',
      driver,
      createdBy: 'agent',
      creationSource: 'mcp',
      senderThreadId: 'thread-a'
    });
    // Before the helper starts, its parent's request continues on another provider instance.
    await event('Stop', 'session-a', 'p1');
    store.finish('run-1');
    store.providerThread({ id: 'pt-second', thread: 'thread-a', native: 'session-a2', driver, instance: 'second-instance' });
    store.run({
      id: 'run-resume',
      thread: 'thread-a',
      ordinal: 2,
      providerThread: 'pt-second',
      message: 'limit-resume:thread-a:run-1:legacy'
    });
    store.message({
      id: 'limit-resume:thread-a:run-1:legacy',
      thread: 'thread-a',
      run: 'run-resume',
      text: 'Continue.',
      createdBy: 'user',
      creationSource: 'server'
    });
    await event('UserPromptSubmit', 'session-a2', 'q2', { prompt: 'Continue.' });
    assert.equal(c.t3Root('thread-a', 'run-1').t3.instance, 'second-instance', host);
    await event('UserPromptSubmit', 'session-b', 'q1', { prompt: 'Write the tests.' });
    assert.deepEqual(
      [c.lookup('session-b').root, c.lookup('session-b').parent, (c.bindings.read(pendingKey(cwd)) ?? []).length],
      [root, 'session-a', 0],
      host
    );
    wall += 61000;
    assert.equal(await work('session-b', 'q1'), 'deny', host);
    // A helper delegated to its own instance from a run on another (the parent was not limited then) does not join.
    turn(store, { thread: 'thread-p', native: 'session-p', run: 'run-p1', text: 'List the files.', driver, instance: 'second-instance' });
    await event('UserPromptSubmit', 'session-p', 'p1', { prompt: 'List the files.' });
    store.subagent({ id: 'sub-q', parent: 'thread-p', run: 'run-p1', child: 'thread-q', instance: driver });
    turn(store, {
      thread: 'thread-q',
      native: 'session-q',
      run: 'run-q1',
      text: 'Write the docs.',
      driver,
      createdBy: 'agent',
      creationSource: 'mcp',
      senderThreadId: 'thread-p'
    });
    await event('UserPromptSubmit', 'session-q', 'q1', { prompt: 'Write the docs.' });
    assert.equal(c.lookup('session-q').parent, null, host);
  }
});

test("T3 Code: a late hook of a native session T3 has replaced does not stand for the request's host process", async t => {
  for (const host of ['claude', 'codex'])
    for (const name of ['PreToolUse', 'PostToolUse']) {
      const dir = temp(t),
        store = t3(dir),
        c = controller(dir, store, host),
        driver = host === 'codex' ? 'codex' : 'claudeAgent',
        label = `${host}, ${name}`;
      const event = (who, hookName, session, id, more) =>
        hook(who, { hook_event_name: hookName, session_id: session, prompt_id: id, turn_id: id, ...more });
      turn(store, { text: 'HURRY UP 10m\nShip it.', driver });
      // The replaced session's process, whose pid is gone.
      c.hostLookup = null;
      c.hostProcess = { pid: 2147483647, boot: 'boot', mono: 1000 };
      await event(c, 'UserPromptSubmit', 'session-a', 'p1', { prompt: 'HURRY UP 10m\nShip it.' });
      store.finish('run-1');
      store.db
        .prepare(
          `UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json, '$.nativeThreadRef.nativeId', 'session-new') WHERE provider_thread_id = 'pt-thread-a'`
        )
        .run();
      turn(store, {
        native: 'session-new',
        run: 'run-resume',
        ordinal: 2,
        text: 'Continue where you left off.',
        driver,
        createdBy: 'user',
        creationSource: 'server',
        id: 'limit-resume:thread-a:run-1:legacy'
      });
      const newer = controller(dir, store, host);
      newer.hostLookup = null;
      newer.hostProcess = { pid: process.pid, boot: 'boot', mono: 1000 };
      await event(newer, 'UserPromptSubmit', 'session-new', 'r1', { prompt: 'Continue where you left off.' });
      const b = newer.lookup('session-new');
      assert.equal(newer.runtime.hostOf(b.root, b.agent).pid, process.pid, label);
      await event(c, name, 'session-a', 'p1', { tool_name: 'Bash', tool_use_id: `call-${nextCall()}`, tool_input: {} });
      assert.equal(newer.runtime.hostOf(b.root, b.agent).pid, process.pid, label);
    }
});

test("T3 Code: a request T3 continues in a new native session prices that session's estimates with the model it is given", async t => {
  for (const host of ['claude', 'codex']) {
    const dir = temp(t),
      c = new Controller(configFor(dir, host), clockOptions);
    c.t3Found = null;
    const data = { anthropic: { models: { one: { cost: { input: 1, output: 2 } } } } };
    c.price = async (provider, model) => {
      try {
        return snapshot(data, provider, model, '2026-09-22T00:00:00.000Z');
      } catch {
        return null;
      }
    };
    const run = id => ({ thread: 'thread-a', run: id, request: 'run-1', instance: host === 'codex' ? 'codex' : 'claudeAgent' });
    const root = c.receive('session-a', 'p1', 'HURRYUP $5', { t3: run('run-1') });
    await c.select(root, { provider: 'anthropic', model: 'one' });
    const moved = c.continueRoot('session-new', 'p2', root, run('run-2')),
      path = join(dir, `${host}.jsonl`),
      version = contract(host).versions.at(-1);
    await c.select(moved, () => ({ provider: 'anthropic', model: 'one' }));
    assert.deepEqual(c.selectedModel(moved), { provider: 'anthropic', model: 'one' }, host);
    // Its first tool call, before its response is written, gets an estimate.
    writeFileSync(
      path,
      (host === 'claude'
        ? [{ version, type: 'user', uuid: 'u', sessionId: 'session-new', promptId: 'p2', message: { role: 'user', content: 'x' } }]
        : [
            { type: 'session_meta', payload: { id: 'session-new', model_provider: 'anthropic', cli_version: version } },
            { type: 'turn_context', payload: { turn_id: 'p2', model: 'one' } }
          ]
      )
        .map(r => JSON.stringify(r) + '\n')
        .join('')
    );
    await syncTranscript(
      c,
      moved,
      { hook_event_name: 'PreToolUse', tool_use_id: 'new-call', tool_input: { command: 'ls' }, transcript_path: path },
      { env: {} }
    );
    const state = c.runtime.read(root.root);
    assert.equal(total(state.ledger, state.expected).known, true, host);
  }
});

test("T3 Code: the user's answer to Hurry Up's question in another native session answers it", async t => {
  for (const host of ['claude', 'codex'])
    for (const where of ['new', 'back']) {
      const dir = temp(t),
        store = t3(dir),
        c = controller(dir, store, host),
        driver = host === 'codex' ? 'codex' : 'claudeAgent',
        label = `${host}, ${where}`;
      const event = (name, session, id, more) =>
        hook(c, { hook_event_name: name, session_id: session, prompt_id: id, turn_id: id, ...more });
      let session = 'session-a';
      const asking = 'HURRY UP 1m 2m\nHURRY UP within 1 minute or 2 minutes. Ship it.';
      if (where === 'back') {
        // The thread ran an earlier request in session-a, then moved to another provider instance.
        turn(store, { text: 'List the files.', driver });
        await event('UserPromptSubmit', 'session-a', 'p0', { prompt: 'List the files.' });
        store.finish('run-1');
        store.providerThread({ id: 'pt-second', thread: 'thread-a', native: 'session-second', driver, instance: 'second-instance' });
        store.run({ id: 'run-2', thread: 'thread-a', ordinal: 2, providerThread: 'pt-second', message: 'm-run-2' });
        store.message({ id: 'm-run-2', thread: 'thread-a', run: 'run-2', text: asking });
        session = 'session-second';
      } else turn(store, { run: 'run-2', text: asking, driver });
      await event('UserPromptSubmit', session, 'p1', { prompt: asking });
      const root = c.lookup(session).root;
      assert.equal(Boolean(c.question(c.lookup(session))), true, label);
      await event('Stop', session, 'p1');
      store.finish('run-2');
      // T3 runs the answer in a new native session, or back in session-a on the first instance.
      const answer = where === 'new' ? 'session-new' : 'session-a';
      if (where === 'new')
        store.db
          .prepare(
            `UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json, '$.nativeThreadRef.nativeId', 'session-new') WHERE provider_thread_id = 'pt-thread-a'`
          )
          .run();
      store.run({ id: 'run-3', thread: 'thread-a', ordinal: 3, providerThread: 'pt-thread-a', message: 'm-run-3' });
      store.message({ id: 'm-run-3', thread: 'thread-a', run: 'run-3', text: 'HURRY UP 1m' });
      await event('UserPromptSubmit', answer, 'p2', { prompt: 'HURRY UP 1m' });
      const b = c.lookup(answer);
      assert.deepEqual([b.root, b.session, c.question(b), limited(c, answer)?.intent.limits.timeMs], [root, answer, null, 60000], label);
      // A new request after it, in that session, is the user's new request.
      store.finish('run-3');
      store.run({ id: 'run-4', thread: 'thread-a', ordinal: 4, providerThread: 'pt-thread-a', message: 'm-run-4' });
      store.message({ id: 'm-run-4', thread: 'thread-a', run: 'run-4', text: 'Now list the files.' });
      await event('UserPromptSubmit', answer, 'p3', { prompt: 'Now list the files.' });
      assert.notEqual(hash(c.lookup(answer).root), hash(b.root), label);
    }
});

test("T3 Code: a helper ends the note whose text is its thread's task, never another one its first prompt or task merely contains", async t => {
  for (const host of ['claude', 'codex'])
    for (const first of [false, true]) {
      const dir = temp(t),
        store = t3(dir),
        c = controller(dir, store, host),
        stateDir = store.stateDir,
        cwd = join(dir, 'work');
      const driver = host === 'codex' ? 'codex' : 'claudeAgent',
        label = `${host}${first ? ", its other task's helper first" : ''}`;
      const event = (name, session, id, more) =>
        hook(c, { hook_event_name: name, session_id: session, prompt_id: id, turn_id: id, cwd, ...more });
      const notes = () => (c.bindings.read(pendingKey(cwd)) ?? []).map(p => p.text);
      const delegate = task =>
        event('PreToolUse', 'session-a', 'p1', {
          tool_name: 'mcp__t3-code__delegate_task',
          tool_use_id: `call-${nextCall()}`,
          tool_input: { task }
        });
      const helper = (thread, native, run, ordinal, text) =>
        turn(store, { thread, native, run, ordinal, text, driver, createdBy: 'agent', creationSource: 'mcp', senderThreadId: 'thread-a' });
      const unreadable = () => {
          c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
        },
        readable = () => {
          c.t3Found = { ...c.t3Found, stateDir };
        };
      turn(store, { text: 'HURRY UP 10m\nShip it.', driver });
      await event('UserPromptSubmit', 'session-a', 'p1', { prompt: 'HURRY UP 10m\nShip it.' });
      // A task that holds another task the way T3 hands over context ("...\n\nUser message:\n<task>").
      const wrapped = 'Summarize the docs.\n\nUser message:\nWrite the tests.';
      await delegate('Write the tests.');
      await delegate(wrapped);
      store.subagent({ id: 'sub-b', parent: 'thread-a', run: 'run-1', child: 'thread-b', instance: driver });
      helper('thread-b', 'session-b', 'run-b1', 1, wrapped);
      await event('UserPromptSubmit', 'session-b', 'q1', { prompt: wrapped });
      assert.deepEqual(notes(), ['Write the tests.'], label);
      // A helper that joined from a note while the records could not be read, whose thread T3 then runs in a new session that is
      // sent another noted task first: the note of the thread's own task is the one done with.
      await delegate('Check the parser.');
      unreadable();
      await event('UserPromptSubmit', 'session-c', 'q1', { prompt: 'Write the tests.' });
      readable();
      store.subagent({ id: 'sub-c', parent: 'thread-a', run: 'run-1', child: 'thread-c', instance: driver });
      helper('thread-c', 'session-c', 'run-c1', 1, 'Write the tests.');
      store.finish('run-c1');
      store.db
        .prepare(
          `UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json, '$.nativeThreadRef.nativeId', 'session-c2') WHERE provider_thread_id = 'pt-thread-c'`
        )
        .run();
      helper('thread-c', 'session-c2', 'run-c2', 2, 'Check the parser.');
      unreadable();
      await event('UserPromptSubmit', 'session-c2', 'q2', { prompt: 'Check the parser.' });
      legacyAttachment(c, 'session-c2', cwd, 'Check the parser.', 'q2');
      readable();
      // The helper that other task is for starts, before or after that check, and ends its note.
      const real = async () => {
        store.subagent({ id: 'sub-d', parent: 'thread-a', run: 'run-1', child: 'thread-d', instance: driver });
        helper('thread-d', 'session-d', 'run-d1', 1, 'Check the parser.');
        await event('UserPromptSubmit', 'session-d', 'q1', { prompt: 'Check the parser.' });
      };
      if (first) {
        await real();
        assert.deepEqual(notes(), ['Write the tests.'], label);
      }
      await event('PreToolUse', 'session-c2', 'q2', { tool_name: 'Bash', tool_use_id: `call-${nextCall()}`, tool_input: {} });
      if (!first) {
        assert.deepEqual(notes(), ['Check the parser.'], label);
        await real();
      }
      assert.deepEqual(notes(), [], label);
    }
});

test("T3 Code: a thread is the user's own by its first message: a helper the user later writes to still ends its note once recorded", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    stateDir = store.stateDir,
    cwd = join(dir, 'work');
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const notes = () => c.bindings.read(pendingKey(cwd)) ?? [];
  await hook(c, {
    hook_event_name: 'PreToolUse',
    session_id: 'session-a',
    prompt_id: 'p1',
    cwd,
    tool_name: 'mcp__t3-code__delegate_task',
    tool_use_id: `call-${nextCall()}`,
    tool_input: { task: 'Write the tests.' }
  });
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  await hook(c, { hook_event_name: 'UserPromptSubmit', session_id: 'session-b', prompt_id: 'q1', cwd, prompt: 'Write the tests.' });
  legacyAttachment(c, 'session-b', cwd);
  c.t3Found = { ...c.t3Found, stateDir };
  // Its first run (the agent's task) ended before T3 recorded its delegation; the user wrote to it after.
  turn(store, {
    thread: 'thread-b',
    native: 'session-b',
    run: 'run-b1',
    text: 'Write the tests.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  store.finish('run-b1');
  turn(store, { thread: 'thread-b', native: 'session-b', run: 'run-b2', ordinal: 2, text: 'Also add one for the parser.' });
  await tool(c, 'session-b', 'q2', 'Bash');
  assert.equal(notes().length, 1);
  store.subagent({ id: 'sub-b', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  await tool(c, 'session-b', 'q2', 'Bash');
  assert.equal(notes().length, 0);
});

test("T3 Code: the user's answer, run again by T3 in a new run, continues the request under its limit", async t => {
  for (const stopped of [false, true]) {
    const dir = temp(t),
      store = t3(dir),
      c = controller(dir, store);
    turn(store, { text: 'HURRY UP 1m 2m\nHURRY UP fix this soon' });
    await prompt(c, 'session-a', 'p1', 'HURRY UP 1m 2m\nHURRY UP fix this soon');
    const root = c.lookup('session-a').root;
    store.finish('run-1');
    turn(store, { run: 'run-2', ordinal: 2, text: 'HURRY UP 5m' });
    await prompt(c, 'session-a', 'p2', 'HURRY UP 5m');
    assert.equal(limited(c, 'session-a').intent.limits.timeMs, 300000);
    if (stopped) await stop(c, 'session-a', 'p2');
    const epoch = () => c.runtime.read(root).people[root.agent].epoch ?? 0,
      before = epoch();
    store.finish('run-2');
    store.run({ id: 'run-3', thread: 'thread-a', ordinal: 3, providerThread: 'pt-thread-a', message: 'm-run-2' });
    store.db
      .prepare(
        `UPDATE orchestration_v2_projection_messages SET run_id = 'run-3', payload_json = json_set(payload_json, '$.runId', 'run-3') WHERE message_id = 'm-run-2'`
      )
      .run();
    await prompt(c, 'session-a', 'p3', 'HURRY UP 5m');
    const b = c.lookup('session-a');
    assert.deepEqual(
      [b.root, c.active(b), c.runtime.receipt(root).clarifications.length, c.t3Root('thread-a', 'run-3')?.root],
      [root, true, 1, root],
      String(stopped)
    );
    assert.notEqual((await tool(c, 'session-a', 'p3', 'Bash')).hookSpecificOutput?.permissionDecision, 'deny', String(stopped));
    // A request still running is not ended and resumed by its own answer.
    if (!stopped) assert.equal(epoch(), before);
  }
});

test("T3 Code: a thread whose first run T3 has not recorded yet is not taken for the user's own", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    stateDir = store.stateDir,
    cwd = join(dir, 'work');
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const notes = () => c.bindings.read(pendingKey(cwd)) ?? [];
  await hook(c, {
    hook_event_name: 'PreToolUse',
    session_id: 'session-a',
    prompt_id: 'p1',
    cwd,
    tool_name: 'mcp__t3-code__delegate_task',
    tool_use_id: `call-${nextCall()}`,
    tool_input: { task: 'Write the tests.' }
  });
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  await hook(c, { hook_event_name: 'UserPromptSubmit', session_id: 'session-b', prompt_id: 'q1', cwd, prompt: 'Write the tests.' });
  legacyAttachment(c, 'session-b', cwd);
  c.t3Found = { ...c.t3Found, stateDir };
  // Only the user's later run is recorded so far: the thread's first run (the agent's task) is not.
  turn(store, { thread: 'thread-b', native: 'session-b', run: 'run-b2', ordinal: 2, text: 'Also add one for the parser.' });
  await tool(c, 'session-b', 'q2', 'Bash');
  assert.deepEqual([notes().length, c.bindings.read({ t3Checked: hash('session-b') })], [1, null]);
  turn(store, {
    thread: 'thread-b',
    native: 'session-b',
    run: 'run-b1',
    text: 'Write the tests.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  store.subagent({ id: 'sub-b', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  await tool(c, 'session-b', 'q2', 'Bash');
  assert.equal(notes().length, 0);
});

test("T3 Code: a helper T3 records with another origin joins its parent's limit", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  store.subagent({ id: 'sub-1', parent: 'thread-a', run: 'run-1', child: 'thread-b', origin: 'app_owned_v2' });
  turn(store, {
    thread: 'thread-b',
    native: 'session-b',
    run: 'run-b1',
    text: 'Write the tests.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  await prompt(c, 'session-b', 'q1', 'Write the tests.');
  assert.equal(c.lookup('session-b').parent, 'session-a');
  // More work for that helper is delegation too.
  assert.equal(
    (await tool(c, 'session-a', 'p1', 'mcp__t3-code__t3_thread_send', { threadId: 'thread-b', message: 'also check tests' }))
      .hookSpecificOutput?.permissionDecision,
    undefined
  );
});

test('T3 fresh human follow-up in a helper with more than 64 records inherits its original parent', async t => {
  const dir = temp(t),
    db = t3(dir),
    c = controller(dir, db);
  turn(db, { text: 'HURRY UP 7m' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 7m');
  db.subagent({ id: 'original', parent: 'thread-a', run: 'run-1', child: 'child' });
  turn(db, {
    thread: 'child',
    native: 'old',
    run: 'first',
    text: 'Work',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  db.finish('first');
  for (let i = 2; i <= 67; i++) {
    db.subagent({ id: 'task' + i, parent: 'thread-a', run: 'run-1', child: 'child', createdBy: 'user' });
    turn(db, { thread: 'child', run: 'sub' + i, ordinal: i, text: 'reply', delegatedTaskId: 'task' + i });
    db.finish('sub' + i);
  }
  db.providerThread({ id: 'fresh', thread: 'child', native: 'fresh' });
  db.subagent({ id: 'human', parent: 'thread-a', run: 'run-1', child: 'child', createdBy: 'user' });
  db.run({ id: 'response', thread: 'child', ordinal: 68, providerThread: 'fresh', message: 'human', delegatedTaskId: 'human' });
  db.message({ id: 'human', run: 'response', thread: 'child', text: 'HURRY UP 1m' });
  await prompt(c, 'fresh', 'q1', 'HURRY UP 1m');
  assert.deepEqual(c.lookup('fresh').root, c.lookup('session-a').root);
  assert.equal(c.lookup('fresh').parent, 'session-a');
});
for (const missing of ['named task', 'delegation row'])
  test('T3 stops a child with missing ' + missing, async t => {
    const dir = temp(t),
      db = t3(dir),
      c = controller(dir, db);
    db.thread('thread-a', { lineage: { relationshipToParent: 'subagent', parentThreadId: 'parent' } });
    turn(db, { text: 'HURRY UP 1m', delegatedTaskId: missing === 'named task' ? 'absent' : null });
    assert.equal((await prompt(c, 'session-a', 'p', 'HURRY UP 1m')).decision, 'block');
    assert.equal(c.lookup('session-a'), null);
  });

function installedParent(t, scope = 'global', text = 'HURRY UP 10m') {
  const dir = temp(t),
    db = t3(dir),
    clock = testClock(),
    cwd = join(dir, 'project'),
    home = join(dir, 'claude');
  isolateConfig(t, dir, true);
  mkdirSync(cwd);
  mkdirSync(join(cwd, '.git'));
  writeFileSync(
    join(db.stateDir, 'settings.json'),
    JSON.stringify({
      providerInstances: { claudeAgent: { driver: 'claudeAgent', environment: [{ name: 'CLAUDE_CONFIG_DIR', value: home }] } }
    })
  );
  writeFileSync(join(db.stateDir, 'environment-id'), 'local');
  const env = { ...process.env, CLAUDE_CONFIG_DIR: home };
  const registration = install(
    {
      host: 'claude',
      scope,
      ...(scope === 'global' ? { hostHome: home } : { project: cwd }),
      activation: 'both',
      mode: 'finish',
      runtimeConfig: {}
    },
    {
      env,
      discovery: host => ({ host, version: contract(host).versions.at(-1), available: true, checked: true, contract: contract(host) })
    }
  );
  const c = new Controller(join(dir, 'installations', registration.installationId, 'installation.json'), { now: clock.now });
  c.t3Found = { pid: 123, stateDir: db.stateDir, args: 'claude' };
  c.hostLookup = null;
  const name = 'mcp__t3-code__delegate_task',
    task = 'Review it';
  turn(db, { text });
  db.thread('thread-a', { worktreePath: null });
  const b = c.receive('session-a', 'p1', text, {
    cwd,
    t3: { thread: 'thread-a', request: 'run-1', run: 'run-1', instance: 'claudeAgent' }
  });
  const note = args => t3Delegating(c, b, name, { task, ...args }, cwd);
  const admit = args => t3Work(c, b, name, { task, ...args }, { cwd });
  const common = join(cwd, '.git'),
    worktree = join(dir, 'child');
  const git = () => {
    mkdirSync(join(common, 'objects'), { recursive: true });
    writeFileSync(join(common, 'HEAD'), 'ref: refs/heads/main\n');
    const gitdir = join(common, 'worktrees', 'child');
    mkdirSync(gitdir, { recursive: true });
    mkdirSync(worktree);
    writeFileSync(join(worktree, '.git'), 'gitdir: ' + gitdir + '\n');
    writeFileSync(join(gitdir, 'commondir'), '../..\n');
  };
  const record = () => {
    db.thread('child', {
      worktreePath: worktree,
      lineage: { parentThreadId: 'thread-a', relationshipToParent: 'subagent' },
      forkedFrom: { type: 'node', nodeId: 'launch' }
    });
    db.db.exec(
      "INSERT INTO orchestration_v2_projection_nodes (node_id,thread_id,run_id,parent_node_id,root_node_id,kind,status,payload_json) VALUES ('launch','thread-a','run-1','root-run-1','root-run-1','subagent','running','{}')"
    );
    db.subagent({ id: 'launch', parent: 'thread-a', run: 'run-1', child: 'child' });
    turn(db, {
      thread: 'child',
      native: 'child',
      run: 'child-run',
      text: task,
      createdBy: 'agent',
      creationSource: 'mcp',
      senderThreadId: 'thread-a'
    });
  };
  const match = (cwd, extra = {}) => t3Turn(c, { session_id: 'child', cwd, prompt: task, ...extra }, 'child', { wake: true });
  return { c, b, dir, home, cwd, common, worktree, clock, db, task, admit, note, git, record, match };
}
test('a worktree helper needs a launch note only when the parent has a limit', async t => {
  const f = installedParent(t, 'global', 'Review the parser.');
  f.git();
  assert.equal(f.note({ isolation: 'worktree' }), null);
  assert.equal(f.c.t3Store.read(worktreeKey(realpathSync.native(f.common))), null);
  f.record();
  const match = await f.match(f.worktree);
  assert.equal(match.kind, 'helper', match.block);
  assert.equal(match.t3.checkout, undefined);
  const prompt = { hook_event_name: 'UserPromptSubmit', session_id: 'child', prompt_id: 'q1', cwd: f.worktree, prompt: f.task };
  assert.deepEqual(await hook(f.c, prompt), {});
  assert.deepEqual(f.c.lookup('child').root, f.b.root);

  const limited = installedParent(t);
  limited.git();
  limited.record();
  assert.ok((await limited.match(limited.worktree)).block);
});
test('a recovered worktree parent cannot admit a helper as unlimited', async t => {
  const f = installedParent(t);
  f.git();
  assert.equal(f.note({ isolation: 'worktree' }), null);
  f.record();
  f.c.runtime.store.transaction(f.b.root, r => ({ value: { ...r, closed: true, recoveredTerminal: true } }));
  assert.match((await f.match(f.worktree)).block, /This request was recovered/);
});
test('T3 global local worktree admission binds only the recorded checkout and consumes one launch', async t => {
  const f = installedParent(t),
    isolated = { isolation: 'worktree' };
  assert.equal(f.admit(isolated).unjoinable, true);
  f.git();
  assert.equal(f.admit({ ...isolated, target: { environmentId: 'away' } }).unjoinable, true);
  assert.deepEqual(f.admit(isolated), { work: 'delegate' });
  assert.equal(f.note(isolated), null);
  assert.match(f.note(isolated), /More than one/);
  assert.ok((await f.match(f.worktree)).block);
  f.record();
  assert.ok((await f.match(f.cwd)).block);
  const alias = join(f.dir, 'linked-checkout');
  symlinkSync(f.worktree, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const match = await f.match(f.cwd, { workspacePaths: [f.cwd, alias] });
  assert.equal(match.kind, 'helper', match.block);
  assert.equal(match.t3.checkout.cwd, realpathSync.native(f.worktree));
  assert.equal(match.t3.checkout.common, realpathSync.native(f.common));
  const result = await hook(f.c, {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'child',
    prompt_id: 'q1',
    cwd: f.worktree,
    prompt: f.task
  });
  assert.match(result.hookSpecificOutput.additionalContext, /helper sharing/);
  assert.deepEqual(f.c.lookup('child').root, f.b.root);
  assert.deepEqual(f.c.t3Store.read(worktreeKey(realpathSync.native(f.common))), []);
  assert.equal((await f.match(f.worktree)).kind, 'helper');
  const send = () => t3Work(f.c, f.b, 'mcp__t3-code__t3_thread_send', { threadId: 'child', message: 'check again' }, { cwd: f.cwd });
  assert.deepEqual(send(), { work: 'delegate' });
  mkdirSync(join(f.worktree, '.claude'));
  writeFileSync(join(f.worktree, '.claude', 'settings.local.json'), '{"disableAllHooks":true}');
  assert.match(send().issue, /global/);
  assert.match((await f.match(f.worktree)).block, /global/);
});
test('T3 worktree delegation needs global hooks and refuses checkout hook overrides', t => {
  const p = installedParent(t, 'project');
  p.git();
  assert.match(p.admit({ isolation: 'worktree' }).issue, /global/);
  const f = installedParent(t);
  f.git();
  const cwd = join(f.dir, 'launch-alias');
  symlinkSync(f.cwd, cwd, 'junction');
  const launch = () => t3Work(f.c, f.b, 'mcp__t3-code__delegate_task', { task: f.task, isolation: 'worktree' }, { cwd });
  assert.deepEqual(launch(), { work: 'delegate' });
  mkdirSync(join(f.cwd, '.claude'));
  writeFileSync(join(f.cwd, '.claude', 'settings.json'), '{"disableAllHooks":true}');
  assert.match(f.admit({ isolation: 'worktree' }).issue, /global/);
  assert.match(launch().issue, /global/);
});
test('T3 worktree startup stops on conflicting lineage, multiple notes or expired allowance', async t => {
  const f = installedParent(t);
  f.git();
  assert.equal(f.note({ isolation: 'worktree' }), null);
  f.record();
  const key = worktreeKey(realpathSync.native(f.common)),
    store = f.c.t3Store;
  store.transaction(key, notes => ({ value: [...notes, { ...notes[0], id: 'another' }] }));
  assert.match((await f.match(f.worktree)).block, /More than one/);
  store.transaction(key, notes => ({ value: notes.slice(0, 1) }));
  const fork = node =>
    f.db.db
      .prepare(
        "UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.forkedFrom.nodeId',?) WHERE thread_id='child'"
      )
      .run(node);
  fork('other');
  assert.ok((await f.match(f.worktree)).block);
  fork('launch');
  f.clock.advance(610000);
  assert.ok((await f.match(f.worktree)).block);
});
test('T3 unknown server finds the same local start through short state and linked checkout paths', async t => {
  const f = installedParent(t),
    alias = join(f.dir, 'linked-project'),
    short = join(f.dir, 'T3STAT~1'),
    native = realpathSync.native;
  symlinkSync(f.cwd, alias, process.platform === 'win32' ? 'junction' : 'dir');
  // Only native realpath expands Windows short names. Exercise that difference on every host.
  t.mock.method(realpathSync, 'native', path => native(path === short ? f.db.stateDir : path));
  f.c.t3Found.stateDir = short;
  assert.equal(f.note({}), null);
  const server = f.c.t3Found;
  f.c.t3Found = { unknown: true };
  for (const cwd of [f.cwd, alias]) assert.ok((await f.match(cwd)).block);
  f.c.t3Found = { ...server, stateDir: f.db.stateDir };
  recordHelper(f.db, 'child', f.task);
  for (const cwd of [f.cwd, alias]) {
    const found = await f.match(cwd);
    assert.equal(found.kind, 'helper', found.block);
    assert.deepEqual(found.parent.root, f.b.root);
    assert.equal(found.t3.cwd, native(f.cwd));
  }
});

test('T3 unknown server uses a local pointer and requires the full task and correct sender', async t => {
  const f = installedParent(t);
  assert.equal(f.note({}), null);
  const server = f.c.t3Found;
  f.c.t3Found = { unknown: true };
  const wrap = (sender, body = f.task) => ({
    prompt: '[T3 Code: the agent in T3 thread "' + sender + '" sent this message, not the user.]\n\n' + body
  });
  assert.ok((await f.match(f.cwd, wrap('wrong'))).block);
  assert.ok((await f.match(f.cwd, wrap('thread-a', 'prefix\n\nUser message:\n' + f.task))).block);
  assert.ok((await f.match(f.cwd, wrap('thread-a'))).block);
  f.c.t3Found = server;
  recordHelper(f.db, 'child', f.task);
  assert.equal((await f.match(f.cwd, wrap('thread-a'))).kind, 'helper');
  f.db.db.exec("DELETE FROM orchestration_v2_projection_provider_threads WHERE thread_id='child-child'");
  turn(f.db, {
    thread: 'child',
    native: 'child',
    run: 'child-run',
    text: f.task,
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'wrong'
  });
  assert.ok((await f.match(f.cwd)).block);
});

test('T3 unknown server re-verifies the target of a pending cross-profile start', async t => {
  const f = installedParent(t),
    home = join(f.dir, 'other');
  const other = install(
    { host: 'claude', hostHome: home, scope: 'global', activation: 'both', mode: 'finish', runtimeConfig: {} },
    {
      env: { ...process.env, CLAUDE_CONFIG_DIR: home },
      discovery: host => ({ host, version: contract(host).versions.at(-1), available: true, checked: true, contract: contract(host) })
    }
  );
  const target = new Controller(join(f.dir, 'installations', other.installationId, 'installation.json'), { now: f.clock.now });
  target.t3Found = { unknown: true };
  const settings = join(f.db.stateDir, 'settings.json');
  const provider = value => ({ driver: 'claudeAgent', environment: [{ name: 'CLAUDE_CONFIG_DIR', value }] });
  writeFileSync(settings, JSON.stringify({ providerInstances: { claudeAgent: provider(f.home), other: provider(home) } }));
  assert.equal(f.note({ target: { providerInstanceId: 'other' } }), null);
  const match = (cwd = f.cwd) => t3Turn(target, { session_id: 'child', cwd, prompt: f.task }, 'child', { wake: true });
  assert.ok((await match()).block);
  target.t3Found = f.c.t3Found;
  recordHelper(f.db, 'child', f.task, 'other');
  const found = await match();
  assert.equal(found.kind, 'helper', found.block);
  assert.deepEqual(found.parent.root, f.b.root);
  assert.equal((await match(f.cwd + sep + '.')).kind, 'helper');
  writeFileSync(settings, '{}');
  assert.equal((await match()).block, 'Check provider profiles in T3 Code settings before delegating.');
});

test('T3 missing worktree path and competing sibling cannot claim one launch', async t => {
  const f = installedParent(t);
  f.git();
  assert.equal(f.note({ isolation: 'worktree' }), null);
  f.record();
  const path = f.db.db.prepare(
    "UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.worktreePath',?) WHERE thread_id='child'"
  );
  path.run(null);
  assert.ok((await f.match(f.worktree)).block);
  path.run(f.worktree);
  const child = await f.match(f.worktree);
  assert.equal(child.kind, 'helper', child.block);
  f.db.thread('sibling', {
    worktreePath: f.worktree,
    lineage: { parentThreadId: 'thread-a', relationshipToParent: 'subagent' },
    forkedFrom: { type: 'node', nodeId: 'second' }
  });
  f.db.db.exec(
    "INSERT INTO orchestration_v2_projection_nodes (node_id,thread_id,run_id,parent_node_id,root_node_id,kind,status,payload_json) VALUES ('second','thread-a','run-1','root-run-1','root-run-1','subagent','running','{}')"
  );
  f.db.subagent({ id: 'second', parent: 'thread-a', run: 'run-1', child: 'sibling' });
  turn(f.db, {
    thread: 'sibling',
    native: 'sibling',
    run: 'second-run',
    text: f.task,
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  const duplicate = await t3Turn(f.c, { session_id: 'sibling', cwd: f.worktree, prompt: f.task }, 'sibling', { wake: true });
  assert.ok(duplicate.block);
});

test('a worktree reservation does not block unrelated checkout prompts when the server is unavailable', async t => {
  const f = installedParent(t);
  f.git();
  assert.equal(f.note({ isolation: 'worktree' }), null);
  // Fail the database on the same server that owns the reservation.
  t.mock.method(T3Records.prototype, 'read', () => {
    throw new Error('unavailable');
  });
  for (const cwd of [f.cwd, f.worktree]) {
    const turn = await f.match(cwd, { prompt: 'An unrelated independent request' });
    assert.ok(turn.issue);
    assert.equal(turn.block, undefined);
  }
  assert.ok((await f.match(f.worktree)).block);
  f.c.t3Found = { unknown: true };
  assert.ok((await f.match(f.worktree)).block);
});
