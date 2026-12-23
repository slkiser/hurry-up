import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { temp, t3, turn, controller, prompt, tool, pollingClock, SCHEMA, CURRENT_SCHEMA } from './t3-test-helpers.mjs';
import { T3Records, t3Turn, t3Server } from '../integrations/t3.mjs';
import { hook } from '../integrations/hooks.mjs';
import { authorizeRelay, shortcut } from '../integrations/t3-relay.mjs';
import { pendingKey } from '../integrations/ownership.mjs';
import { setDeadline, DEADLINE_RESERVE_MS } from '../src/store.mjs';

const P = 'orchestration_v2_projection_';
const limit = 'HURRY UP 10m';
const delegate = 'mcp__t3_code__delegate_task';
async function setup(t, text = limit, options) {
  const dir = temp(t),
    db = t3(dir, options),
    c = controller(dir, db);
  turn(db, { text });
  const answer = await prompt(c, 'session-a', 'first', text);
  return { c, db, dir, answer, b: c.lookup('session-a') };
}
const call = (c, id, name = 'PreToolUse', extra = {}, suffix = 'a') =>
  hook(c, {
    hook_event_name: name,
    session_id: 'session-' + suffix,
    prompt_id: 'first',
    tool_use_id: id,
    tool_name: delegate,
    cwd: '/t3-project',
    tool_input: { task: 'Same words.' },
    ...extra
  });

test('a classification snapshot cannot mix two commits, and a later attempt observes the new commit', t => {
  const db = t3(temp(t));
  db.db.exec('PRAGMA journal_mode=WAL');
  turn(db, { text: limit });
  const records = new T3Records(db.stateDir);
  const read = d => d.prepare('SELECT status FROM ' + P + 'runs').get().status;
  records.read(d => {
    assert.equal(read(d), 'running');
    db.finish('run-1');
    assert.equal(read(d), 'running');
  });
  assert.equal(records.read(read), 'completed');
});

test('a missing host pid with T3 markers is ambiguous to discovery', t => {
  const dir = temp(t);
  assert.equal(t3Server('claude', undefined, { env: { T3CODE_HOME: dir }, home: dir, platform: 'linux' })?.unknown, true);
});

test('a changed delegation column does not disable human messages or queue inspection', async t => {
  const { c, db, b } = await setup(t);
  turn(db, { thread: 'thread-b', native: 'session-b', run: 'run-b', text: limit });
  db.db.exec('ALTER TABLE ' + P + 'run_attempts RENAME COLUMN root_node_id TO removed');
  c.t3Found = { ...c.t3Found };
  const result = await prompt(c, 'session-b', 'first', limit);
  assert.match(result.hookSpecificOutput.additionalContext, /Active limit/);
  assert.equal(
    (await tool(c, b.session, b.turn, 'mcp__t3_code__t3_thread_interrupt', { threadId: 'thread-a' })).hookSpecificOutput.permissionDecision,
    undefined
  );
  assert.equal((await call(c, 'changed')).hookSpecificOutput.permissionDecision, 'deny');
});

test('only the latest verified human delivery answers a clarification after 64 user-role rows', async t => {
  const { c, db, b } = await setup(t, 'HURRY UP 1m 2m');
  assert.ok(c.question(b));
  const send = (id, text) => db.message({ id, thread: 'thread-a', run: 'run-1', text });
  send('old', '5m');
  for (let i = 0; i < 80; i++) send('ignored-' + i, 'other');
  send('current', limit);
  await prompt(c, b.session, b.turn, '5m');
  assert.ok(c.question(b));
  await prompt(c, b.session, b.turn, limit);
  const receipt = c.runtime.receipt(b.root);
  assert.equal(receipt.clarifications.at(-1).turn, 't3:current');
  assert.equal(receipt.state.intent.limits.timeMs, 600000);
});

for (const damage of ['missing', 'malformed'])
  test('preserve a limit across ' + damage + ' historical messages', async t => {
    const { c, db, b } = await setup(t);
    db.finish('run-1');
    turn(db, { run: 'gap', ordinal: 2, text: 'Background', createdBy: 'agent', creationSource: 'server', notification: {} });
    db.finish('gap');
    db.db.exec(
      (damage === 'missing' ? 'DELETE FROM ' + P + 'messages' : 'UPDATE ' + P + "messages SET payload_json='{}'") + " WHERE run_id='gap'"
    );
    turn(db, { run: 'next', ordinal: 3, text: 'Continue', createdBy: 'agent', creationSource: 'server', notification: {} });
    const result = await prompt(c, b.session, 'next', 'Continue');
    assert.deepEqual(c.lookup(b.session).root, b.root);
    assert.match(result.hookSpecificOutput.additionalContext, /incomplete|earlier request/i);
    assert.equal(c.t3Root('thread-a', 'gap'), null);
  });

test('session publication polling and SQLite retry share the same deadline, including a fresh final snapshot', async t => {
  const { c, db } = await setup(t);
  const clock = pollingClock(t);
  const read = T3Records.prototype.thread;
  t.mock.method(T3Records.prototype, 'thread', function (...args) {
    if (clock.elapsed() >= 3900) throw new Error('database is locked');
    return read.apply(this, args);
  });
  t.mock.method(Atomics, 'wait', (_a, _i, _v, ms) => clock.wait(ms));
  setDeadline(performance.now() + DEADLINE_RESERVE_MS + 6500);
  t.after(() => setDeadline());
  const result = await t3Turn(c, { session_id: 'absent', prompt: 'ordinary' }, 'absent', { wait: clock.wait });
  assert.ok(result.issue || result.block);
  assert.ok(clock.elapsed() <= 4000);
  assert.ok(db.db.isOpen);
});

test('a definite launch failure releases exactly its own reservation immediately', async t => {
  const { c } = await setup(t);
  await call(c, 'first');
  await call(c, 'second');
  await call(c, 'first', 'PostToolUseFailure', { error: 'Invalid arguments' });
  const notes = c.t3Store.read(pendingKey('/t3-project'));
  assert.equal(notes.length, 1);
  assert.equal(notes[0].status, 'pending');
  await call(c, 'second', 'PostToolUse', { tool_response: { taskId: 'confirmed' } });
  assert.equal(c.t3Store.read(pendingKey('/t3-project'))[0].status, 'confirmed');
});

test('a full pending list cannot starve another run in the same directory', async t => {
  const { c, db } = await setup(t);
  for (let i = 0; i < 16; i++) await call(c, 'task-' + i);
  turn(db, { thread: 'thread-b', native: 'session-b', run: 'run-b', text: limit });
  await prompt(c, 'session-b', 'first', limit);
  assert.equal((await call(c, 'own', 'PreToolUse', {}, 'b')).hookSpecificOutput.permissionDecision, undefined);
});

test('unavailable T3 lineage cannot attach a stranger with matching text', async t => {
  const { c, dir, b } = await setup(t);
  await call(c, 'launch');
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  const result = await hook(c, {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'stranger',
    prompt_id: 'first',
    cwd: '/t3-project',
    prompt: 'Same words.'
  });
  assert.equal(result.decision, 'block');
  assert.match(result.reason, /T3 Code/);
  assert.equal(c.lookup('stranger'), null);
  assert.equal(c.runtime.read(b.root).people.stranger, undefined);
});

test('a task cancellation and an interrupt require current request ownership', async t => {
  const { c, db, b } = await setup(t);
  turn(db, { thread: 'thread-b', native: 'session-b', run: 'run-b', text: limit });
  db.subagent({ id: 'foreign', parent: 'thread-b', run: 'run-b', child: 'foreign-child' });
  db.subagent({ id: 'mine', parent: 'thread-a', run: 'run-1', child: 'mine-child' });
  for (const [name, args, expected] of [
    ['task_cancel', { taskId: ' foreign ' }, 'deny'],
    ['task_cancel', { taskId: 'missing' }, 'deny'],
    ['task_cancel', { taskId: 'mine' }, undefined],
    ['t3_thread_interrupt', { threadId: 'thread-b' }, 'deny'],
    ['t3_thread_force_stop', { threadId: 'thread-b' }, 'deny']
  ])
    assert.equal((await tool(c, b.session, b.turn, 'mcp__t3_code__' + name, args)).hookSpecificOutput.permissionDecision, expected, name);
});

test('relay grant saturation is an explicit failure and retries are idempotent', async t => {
  const { c } = await setup(t);
  const grant = n =>
    authorizeRelay(c, String(n), shortcut(limit), {
      senderThreadId: 'thread-a',
      senderRunId: 'run-1',
      targetThreadId: 'thread-b',
      after: 1
    });
  for (let i = 0; i < 64; i++) grant(i);
  assert.equal(grant(64), 'capacity');
  assert.equal(grant(0), 'authorized');
});

test('missing helper status disables settle without affecting delegation', t => {
  const db = t3(temp(t), { renamed: [[P + 'subagents', 'status', 'old_status']] });
  const records = new T3Records(db.stateDir);
  records.read(d => {
    assert.equal(records.fits(d), true);
    assert.equal(records.fits(d, 'delegation'), true);
    assert.equal(records.fits(d, 'settle'), false);
  });
});

for (const schema of [SCHEMA, CURRENT_SCHEMA])
  test(schema.app + ' supports the human, continuation, delegation, queue, relay and settle contracts', async t => {
    const { db, c, b } = await setup(t, limit, { schema });
    const records = new T3Records(db.stateDir);
    for (const capability of ['human', 'continuation', 'delegation', 'queue', 'relay', 'settle'])
      assert.ok(
        records.read(d => records.fits(d, capability)),
        capability
      );
    assert.equal((await call(c, 'start')).hookSpecificOutput.permissionDecision, undefined);
    db.subagent({ id: 'mine', parent: 'thread-a', run: 'run-1', child: 'mine-child' });
    turn(db, {
      thread: 'mine-child',
      native: 'child',
      run: 'child-run',
      text: 'Same words.',
      createdBy: 'agent',
      creationSource: 'mcp',
      senderThreadId: 'thread-a'
    });
    await prompt(c, 'child', 'q1', 'Same words.');
    assert.equal(c.lookup('child').runId, b.runId);
    db.finish('run-1');
    turn(db, { run: 'next', ordinal: 2, text: 'Continue', createdBy: 'agent', creationSource: 'server', notification: {} });
    await prompt(c, b.session, 'next', 'Continue');
    assert.equal(c.lookup(b.session).runId, b.runId);
  });

test('an interrupted provider migration publishes one recoverable owner for every route', async t => {
  const { c, dir, db, b } = await setup(t);
  const transaction = c.bindings.transaction.bind(c.bindings);
  t.mock.method(c.bindings, 'transaction', (key, ...args) => {
    if (key.ownership && c.runtime.read(b.root).people[b.agent].epoch === 1) throw new Error('interrupted');
    return transaction(key, ...args);
  });
  const target = { ...b.t3, instance: 'other' };
  assert.throws(() => c.continueRoot('next', 'second', b, target), /interrupted/);
  const next = controller(dir, db);
  const moved = next.lookup('next');
  assert.equal(moved.epoch, 1);
  assert.equal(moved.runId, b.runId);
  assert.deepEqual(next.t3Run(target.thread, target.run), moved);
  assert.deepEqual(next.t3Root(target.thread, target.request), moved);
  assert.deepEqual(next.route({ t3: target.thread, run: target.run, instance: target.instance }), moved);
  assert.equal(next.finish(b, 'late').stale, true);
  assert.throws(() => next.continueRoot('other', 'competing', b, target), { code: 'owner' });
  assert.equal(next.lookup('other'), null);
  assert.deepEqual(next.t3Run(target.thread, target.run), moved);
});

test('a conflicting T3 owner is rejected before it can activate a second receipt', async t => {
  const { c, b } = await setup(t);
  assert.throws(() => c.receive('other', 'second', limit, { t3: b.t3 }), { code: 'owner' });
  assert.equal(c.lookup('other'), null);
  assert.equal(c.runtime.store.read({ ...b.root, session: 'other', agent: 'other', turn: 'second' }), null);
  assert.deepEqual(c.t3Root(b.t3.thread, b.t3.request), b);
});

test('uncertain delivery is reconciled from a later projection and never grants attachment authority', async t => {
  const { c, db } = await setup(t);
  const notes = () => c.t3Store.read(pendingKey('/t3-project'));
  await call(c, 'uncertain');
  await call(c, 'uncertain', 'PostToolUseFailure', { error: 'transport timed out' });
  assert.equal(notes()[0].status, 'uncertain');
  db.subagent({ id: 'arrived', parent: 'thread-a', run: 'run-1', child: 'child' });
  turn(db, {
    thread: 'child',
    native: 'child',
    run: 'child-run',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a',
    text: 'Same words.'
  });
  await call(c, 'later', 'PreToolUse', { tool_input: { task: 'Other work.' } });
  assert.equal(notes()[0].status, 'confirmed');
  assert.equal(notes()[0].taskId, 'arrived');
  assert.equal(c.lookup('child'), null);
  await hook(c, { hook_event_name: 'UserPromptSubmit', session_id: 'child', prompt_id: 'turn', cwd: '/t3-project', prompt: 'Same words.' });
  assert.equal(notes().length, 1);
  assert.equal(notes()[0].status, 'pending');
});

test('a verified continuation with missing historical evidence cannot escape into a different session', async t => {
  const { c, db, b } = await setup(t);
  db.finish('run-1');
  db.db.exec('DELETE FROM ' + P + 'messages');
  db.providerThread({ id: 'provider', thread: 'thread-a', native: 'new' });
  db.run({ id: 'continued', thread: 'thread-a', ordinal: 2, providerThread: 'provider', message: 'wake' });
  db.message({
    id: 'wake',
    thread: 'thread-a',
    run: 'continued',
    createdBy: 'agent',
    creationSource: 'server',
    notification: {},
    text: 'Continue'
  });
  const result = await prompt(c, 'new', 'second', 'Continue');
  assert.equal(result.decision, 'block');
  assert.match(result.reason, /incomplete/);
  assert.equal(c.lookup('new'), null);
  assert.equal(c.active(b), true);
});

test('unlimited work cannot cancel an unrelated run through the deferred proxy', async t => {
  const { c, db, b } = await setup(t, 'Ordinary work.');
  turn(db, { thread: 'other', run: 'foreign', native: 'foreign', text: limit });
  db.subagent({ id: 'theirs', parent: 'other', run: 'foreign', child: 'kid' });
  for (const [name, args] of [
    ['task_cancel', { taskId: 'theirs' }],
    ['t3_thread_interrupt', { threadId: 'other' }]
  ]) {
    const result = await tool(c, b.session, b.turn, 'mcp__t3_code__tool_call', { name, arguments: args });
    assert.equal(result.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(result.hookSpecificOutput.permissionDecisionReason, /owns the cancellation/);
  }
});

test('native result envelopes release rejected launches and identify accepted tasks', async t => {
  const { c } = await setup(t);
  await call(c, 'a');
  await call(c, 'a', 'PostToolUse', { tool_response: { isError: true, structuredContent: { message: 'rejected' } } });
  assert.equal(c.t3Store.read(pendingKey('/t3-project')).length, 0);
  await call(c, 'b');
  await call(c, 'b', 'PostToolUse', { tool_response: { content: [{ type: 'text', text: JSON.stringify({ taskId: 'ok' }) }] } });
  assert.equal(c.t3Store.read(pendingKey('/t3-project'))[0].taskId, 'ok');
});

test('an earlier delegation cannot confirm a new uncertain launch with the same task', async t => {
  const { c, db } = await setup(t);
  db.subagent({ id: 'older', parent: 'thread-a', run: 'run-1', child: 'old-child' });
  turn(db, {
    thread: 'old-child',
    native: 'old-child',
    run: 'old-child-run',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a',
    text: 'Same words.'
  });
  await call(c, 'repeat');
  await call(c, 'repeat', 'PostToolUseFailure', { error: 'transport timed out' });
  assert.equal(c.t3Store.read(pendingKey('/t3-project'))[0].status, 'uncertain');
});

test('a missing implicit predecessor run emits an incomplete history diagnostic', async t => {
  const { c, db, b } = await setup(t);
  db.finish('run-1');
  db.db.exec('DELETE FROM ' + P + "runs WHERE run_id='run-1'");
  turn(db, { run: 'later', ordinal: 3, text: 'Continue', createdBy: 'agent', creationSource: 'server', notification: {} });
  const result = await prompt(c, b.session, 'later', 'Continue');
  assert.match(result.hookSpecificOutput.additionalContext, /incomplete/i);
  assert.equal(c.lookup(b.session).runId, b.runId);
});

for (const text of [limit, 'Ordinary work.']) {
  test('lifecycle mutations require the target request even without helper rows (' + text + ')', async t => {
    const { c, db, b } = await setup(t, text);
    turn(db, { thread: 'other', run: 'other-run', native: 'other-session', text: limit });
    await prompt(c, 'other-session', 'own', limit);
    db.run({ id: 'their-queue', thread: 'other', ordinal: 2, status: 'queued', providerThread: 'pt-other', message: 'later' });
    const target = { threadId: ' other ' };
    const attempts = [
      ...['archive', 'settle', 'snooze', 'unsnooze', 'unsettle', 'unarchive', 'pin'].map(action => [
        't3_thread_organize',
        { ...target, action }
      ]),
      ['t3_queue_cancel', { ...target, queuedRunId: 'their-queue' }],
      ['t3_queue', { ...target, action: 'cancel', queuedRunId: 'their-queue' }],
      ['t3_queue_cancel', { threadId: 'thread-a', queuedRunId: 'their-queue' }],
      ...['edit', 'promote_to_steer', 'reorder'].map(action => ['t3_queue', { ...target, action, queuedRunId: 'their-queue' }]),
      ['t3_workflow_stop', { ...target, subagentId: 'flow' }],
      ['t3_thread_force_stop', target],
      ['t3_thread_force_stop', { threadId: 'thread-a', runId: 'other-run' }],
      ['update_scheduled_task', { scheduledTaskId: 'other-schedule', enabled: false }],
      ['t3_workflow', { action: 'cancel', workflowId: 'other-workflow' }],
      ['t3_environment_unlink', { environmentId: 'other' }],
      ['t3_project_delete', { projectId: 'other', force: true }],
      ['schedule_task', { scheduledTaskId: 'other-schedule', enabled: false }],
      ['delete_scheduled_task', { scheduledTaskId: 'other-schedule' }],
      ['unwatch_pull_request', { url: 'https://github.com/example/project/pull/1' }]
    ];
    const allowed = [];
    for (const [name, args] of attempts) {
      const result = await tool(c, b.session, b.turn, 'mcp__t3_code__tool_call', { name, arguments: args });
      if (result.hookSpecificOutput?.permissionDecision !== 'deny') allowed.push([name, args.action]);
    }
    assert.deepEqual(allowed, []);
  });
}
test('a previous request cannot close the new run of its former thread', async t => {
  const { c, db, b } = await setup(t);
  db.finish('run-1');
  turn(db, { run: 'replacement', ordinal: 2, text: limit });
  for (const action of ['archive', 'settle', 'snooze']) {
    const result = await tool(c, b.session, b.turn, 'mcp__t3_code__t3_thread_organize', { action });
    assert.equal(result.hookSpecificOutput.permissionDecision, 'deny', action);
  }
});
