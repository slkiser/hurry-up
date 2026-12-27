import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { Controller } from '../integrations/common.mjs';
import { handle as antigravity, hookFailure as agyFailure } from '../integrations/antigravity.mjs';
import { handle as grok } from '../integrations/grok.mjs';
import { hook } from '../integrations/hooks.mjs';
import { pendingKey } from '../integrations/ownership.mjs';
import {
  t3Server,
  t3Turn,
  t3Build,
  t3Housekeeping,
  t3ToolName,
  t3Work,
  T3_ISSUES,
  T3_KEPT,
  t3ShellWork,
  source,
  sameText,
  T3Records
} from '../integrations/t3.mjs';
import { setDeadline, DEADLINE_RESERVE_MS } from '../src/store.mjs';
import { hash } from '../src/value.mjs';
import {
  temp,
  t3,
  turn,
  archive,
  archivePath,
  server,
  app,
  configFor,
  clockOptions,
  controller,
  prompt,
  tool,
  stop,
  limited,
  SCHEMA,
  CURRENT_SCHEMA,
  BUILD,
  nextCall,
  hold,
  transaction,
  pollingClock
} from './t3-test-helpers.mjs';

test('T3 Code: the limit is read from the message the user typed, never from context T3 puts before it', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 5m\nFix the parser.' });
  const handoff = 'Earlier conversation: the user asked to finish within 2 minutes.\n\nUser message:\nHURRY UP 5m\nFix the parser.';
  const out = await prompt(c, 'session-a', 'p1', handoff);
  assert.match(out.hookSpecificOutput.additionalContext, /Active limit: 5m\b/);
  assert.equal(limited(c, 'session-a').intent.limits.timeMs, 300000);

  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  turn(store, { run: 'run-2', ordinal: 2, text: 'Now list the files.' });
  const plain = await prompt(
    c,
    'session-a',
    'p2',
    'Context from Codex: it said HURRY UP within 1 minute.\n\nUser message:\nNow list the files.'
  );
  assert.equal(plain.hookSpecificOutput, undefined, 'the handed-over context sets no limit');
  assert.equal(limited(c, 'session-a'), null);
});

test('T3 Code: a delegated result, a resume after a usage limit and more input to the run continue the request', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nRefactor the store.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nRefactor the store.');
  const root = c.lookup('session-a').root;
  // Ordinary steers and agent messages keep the same request through subsequent resumes.
  store.message({ id: 'm-steer', thread: 'thread-a', run: 'run-1', text: 'also check file B' });
  await prompt(c, 'session-a', 'steer', 'also check file B');
  store.message({
    id: 'agent',
    thread: 'thread-a',
    run: 'run-1',
    text: 'no limit, take all day',
    createdBy: 'agent',
    creationSource: 'mcp'
  });
  await prompt(c, 'session-a', 'p1b', 'no limit, take all day');
  assert.equal(c.runtime.receipt(root).closed, undefined);
  assert.equal(c.active(c.lookup('session-a')), true);
  assert.deepEqual(c.lookup('session-a').root, root);
  store.finish('run-1');
  await stop(c, 'session-a', 'p1b');
  for (const [run, ordinal, message] of [
    [
      'run-2',
      2,
      {
        text: 'Delegated task finished: done in 1 minute.',
        createdBy: 'agent',
        creationSource: 'server',
        delegatedCompletion: { taskId: 'task-1' }
      }
    ],
    [
      'run-3',
      3,
      { text: 'Continue where you left off.', createdBy: 'user', creationSource: 'server', id: 'limit-resume:thread-a:run-2:legacy' }
    ],
    [
      'run-4',
      4,
      {
        text: 'T3 Code restarted and resumed this turn',
        createdBy: 'agent',
        creationSource: 'server',
        notification: { source: { kind: 'system' }, summary: 'T3 Code restarted and resumed this turn' }
      }
    ],
    [
      'run-5',
      5,
      {
        text: 'Background activity updated',
        createdBy: 'agent',
        creationSource: 'provider',
        notification: { source: { kind: 'background_task' } }
      }
    ]
  ]) {
    turn(store, { run, ordinal, ...message });
    // A restart may send only its note, or nothing: a continuing turn is not matched.
    await prompt(c, 'session-a', `p${ordinal}`, run === 'run-4' ? '' : message.text);
    assert.deepEqual(c.lookup('session-a').root, root, run);
    assert.equal(limited(c, 'session-a').intent.limits.timeMs, 600000, run);
    assert.equal(c.active(c.lookup('session-a')), true, `${run} resumes the request`);
    store.finish(run);
    await stop(c, 'session-a', `p${ordinal}`);
  }
});

test("T3 Code: the user's answer in the question form the agent opens answers Hurry Up's question", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 1m 2m\nHURRY UP and fix the parser soon.' });
  assert.match(
    (await prompt(c, 'session-a', 'p1', 'HURRY UP 1m 2m\nHURRY UP and fix the parser soon.')).hookSpecificOutput.additionalContext,
    /Waiting for the user/
  );
  const form = {
    session_id: 'session-a',
    prompt_id: 'p1',
    tool_name: 'AskUserQuestion',
    tool_use_id: 'form-1',
    tool_input: {
      questions: [
        { question: 'How long may this take?', header: 'Limit', options: [{ label: 'HURRY UP 10m', description: '' }], multiSelect: false }
      ]
    }
  };
  assert.equal((await hook(c, { ...form, hook_event_name: 'PreToolUse' })).hookSpecificOutput?.permissionDecision, undefined);
  // T3 returns the answers in the tool's input (its Claude adapter sets them as the permission result's updated input).
  const out = await hook(c, {
    ...form,
    hook_event_name: 'PostToolUse',
    tool_input: { ...form.tool_input, answers: { 'How long may this take?': 'HURRY UP 10m' } },
    tool_response: {}
  });
  assert.match(out.hookSpecificOutput.additionalContext, /^HURRYUP: Active limit: 10m\b/);
  assert.equal(limited(c, 'session-a').intent.limits.timeMs, 600000);
  assert.equal((await tool(c, 'session-a', 'p1', 'Bash')).hookSpecificOutput?.permissionDecision, undefined);
});

test("T3 Code: what the user sends while the run goes on answers Hurry Up's question; the request's own message or an agent's does not", async t => {
  // T3 adds a message sent while a run goes on to that run (a steer); the CLI may deliver it in the running turn or a new one.
  for (const id of ['p1', 'p2']) {
    const dir = temp(t),
      store = t3(dir),
      c = controller(dir, store);
    turn(store, { text: 'HURRY UP 1m 2m\nHURRY UP and fix the parser soon.' });
    await prompt(c, 'session-a', 'p1', 'HURRY UP 1m 2m\nHURRY UP and fix the parser soon.');
    assert.match(
      (await prompt(c, 'session-a', id, 'HURRY UP 1m 2m\nHURRY UP and fix the parser soon.')).hookSpecificOutput.additionalContext,
      /Waiting for the user/,
      `${id}: the request's own message`
    );
    assert.equal(c.runtime.receipt(c.lookup('session-a').root).clarifications.length, 0, id);
    store.message({
      id: 'm-agent',
      thread: 'thread-a',
      run: 'run-1',
      text: 'HURRY UP 10m',
      createdBy: 'agent',
      creationSource: 'mcp',
      senderThreadId: 'thread-x'
    });
    assert.match(
      (await prompt(c, 'session-a', id, 'HURRY UP 10m')).hookSpecificOutput.additionalContext,
      /Waiting for the user/,
      `${id}: an agent's message`
    );
    store.message({ id: 'm-steer', thread: 'thread-a', run: 'run-1', text: 'HURRY UP 15m' });
    assert.match(
      (await prompt(c, 'session-a', id, 'HURRY UP 15m')).hookSpecificOutput.additionalContext,
      /^HURRYUP: Active limit: 15m\b/,
      id
    );
    assert.equal(limited(c, 'session-a').intent.limits.timeMs, 900000);
    assert.equal((await tool(c, 'session-a', id, 'Bash')).hookSpecificOutput?.permissionDecision, undefined, id);
  }
});

test('T3 Code: a message the user sends while the run goes on answers once, in the running turn or again in a new one', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    clarifications = () => c.runtime.receipt(c.lookup('session-a').root).clarifications.length;
  turn(store, { text: 'HURRY UP 1m 2m\nHURRY UP and fix the parser soon.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 1m 2m\nHURRY UP and fix the parser soon.');
  store.message({ id: 'm-unsure', thread: 'thread-a', run: 'run-1', text: 'Not sure' });
  await prompt(c, 'session-a', 'p1', 'Not sure');
  assert.equal(clarifications(), 1);
  // The CLI restarts its turn and delivers the same message again.
  await prompt(c, 'session-a', 'p2', 'Not sure');
  assert.equal(clarifications(), 1);
  assert.equal(c.lookup('session-a').turn, 'p2');
  store.message({ id: 'm-answer', thread: 'thread-a', run: 'run-1', text: 'HURRY UP 20m' });
  assert.match((await prompt(c, 'session-a', 'p2', 'HURRY UP 20m')).hookSpecificOutput.additionalContext, /^HURRYUP: Active limit: 20m\b/);
  assert.equal(clarifications(), 2);
});

test("T3 Code: runs an agent starts while Hurry Up waits for the user's answer do not answer it, however many", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    receipt = () => c.runtime.receipt(c.lookup('session-a').root);
  turn(store, { text: 'HURRY UP 1m 2m stop\nHURRY UP within 1 minute or 2 minutes, then stop now. Fix it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 1m 2m stop\nHURRY UP within 1 minute or 2 minutes, then stop now. Fix it.');
  assert.equal(receipt().awaiting, true);
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  for (let n = 2; n <= 10; n++) {
    turn(store, { run: `run-${n}`, ordinal: n, text: 'Status?', createdBy: 'agent', creationSource: 'mcp', senderThreadId: 'thread-x' });
    assert.match(
      (await prompt(c, 'session-a', `p${n}`, 'Status?')).hookSpecificOutput.additionalContext,
      /^HURRYUP: Waiting for the user\./,
      `run ${n}`
    );
    store.finish(`run-${n}`);
    await stop(c, 'session-a', `p${n}`);
  }
  assert.equal(receipt().awaiting, true);
  assert.equal(receipt().clarifications.length, 0);
  assert.equal(receipt().closed, undefined);
  turn(store, { run: 'run-11', ordinal: 11, text: 'HURRY UP 2m' });
  assert.match((await prompt(c, 'session-a', 'p11', 'HURRY UP 2m')).hookSpecificOutput.additionalContext, /^HURRYUP: Active limit: 2m\b/);
});

test("T3 Code: an agent's message to a thread is new work and is never read for limits", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 5m\nReview this.', createdBy: 'agent', creationSource: 'mcp', senderThreadId: 'thread-x' });
  const out = await prompt(c, 'session-a', 'p1', 'HURRY UP 5m\nReview this.');
  assert.equal(out.hookSpecificOutput, undefined);
  assert.equal(limited(c, 'session-a'), null);
});

test("T3 Code: a delegated task on the same CLI joins its parent's request; on another provider instance it does not", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const root = c.lookup('session-a').root;
  assert.equal(
    (await tool(c, 'session-a', 'p1', 'mcp__t3-code__delegate_task', { task: 'review' })).hookSpecificOutput.permissionDecision,
    undefined
  );
  store.subagent({ id: 'sub-1', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  turn(store, {
    thread: 'thread-b',
    native: 'session-b',
    run: 'run-b1',
    text: 'Review the change.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  const joined = await prompt(c, 'session-b', 'q1', 'Review the change.');
  assert.match(joined.hookSpecificOutput.additionalContext, /helper sharing the user.s Hurry Up limit/);
  assert.equal(c.lookup('session-b').parent, 'session-a');
  assert.deepEqual(c.lookup('session-b').root, root);

  store.subagent({ id: 'sub-2', parent: 'thread-a', run: 'run-1', child: 'thread-c', instance: 'claude-work' });
  turn(store, {
    thread: 'thread-c',
    native: 'session-c',
    run: 'run-c1',
    text: 'HURRY UP 1m\nReview.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a',
    instance: 'claude-work'
  });
  await prompt(c, 'session-c', 'r1', 'HURRY UP 1m\nReview.');
  assert.equal(c.lookup('session-c').parent, null, 'another provider instance is outside the request');
  assert.equal(limited(c, 'session-c'), null, 'and its agent-written prompt is not read');
});

test('T3 Code: a delegated task joins the request it was started in, after its parent moved on or answered a question', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const root = c.lookup('session-a').root;
  store.subagent({ id: 'sub-1', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  // The parent's next request starts before the helper's first turn.
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  turn(store, { run: 'run-2', ordinal: 2, text: 'List the files.' });
  await prompt(c, 'session-a', 'p2', 'List the files.');
  turn(store, {
    thread: 'thread-b',
    native: 'session-b',
    run: 'run-b1',
    text: 'Review the change.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  await prompt(c, 'session-b', 'q1', 'Review the change.');
  assert.deepEqual(c.lookup('session-b').root, root);
  assert.equal(limited(c, 'session-b').intent.limits.timeMs, 600000);

  // A request that asked the user a question, answered in T3's message box: a helper started in the answer's run joins it.
  turn(store, { thread: 'thread-c', native: 'session-c', run: 'run-c1', text: 'HURRY UP 1m 2m\nHURRY UP within a few minutes. Ship it.' });
  await prompt(c, 'session-c', 'r1', 'HURRY UP 1m 2m\nHURRY UP within a few minutes. Ship it.');
  assert.equal(c.runtime.receipt(c.lookup('session-c').root).awaiting, true);
  store.finish('run-c1');
  await stop(c, 'session-c', 'r1');
  turn(store, { thread: 'thread-c', run: 'run-c2', ordinal: 2, text: 'HURRY UP 5m' });
  await prompt(c, 'session-c', 'r2', 'HURRY UP 5m');
  const asked = c.lookup('session-c').root;
  assert.equal(limited(c, 'session-c').intent.limits.timeMs, 300000);
  store.subagent({ id: 'sub-2', parent: 'thread-c', run: 'run-c2', child: 'thread-d' });
  turn(store, {
    thread: 'thread-d',
    native: 'session-d',
    run: 'run-d1',
    text: 'Check it.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-c'
  });
  await prompt(c, 'session-d', 's1', 'Check it.');
  assert.deepEqual(c.lookup('session-d').root, asked);
});

// T3 records a message to a helper whose task has its result as a follow-up task (Orchestrator.ts recordSubagentFollowup):
// another record of the helper's thread, under the parent's run of the time, that the helper's run answering it names.
const moved = (store, thread, native) =>
  store.db
    .prepare(
      `UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json, '$.nativeThreadRef.nativeId', ?) WHERE provider_thread_id = ?`
    )
    .run(native, `pt-${thread}`);
test("T3 Code: a follow-up task the parent sends its helper is the work of the parent's request that sends it", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  const send = async id =>
    (await tool(c, 'session-a', id, 'mcp__t3-code__t3_thread_send', { threadId: 'thread-b', message: 'Also check the docs.' }))
      .hookSpecificOutput?.permissionDecision;
  // T3 runs each in a new native session (it could not resume the helper's).
  const followup = async (run, ordinal, task) => {
    moved(store, 'thread-b', `session-${run}`);
    turn(store, {
      thread: 'thread-b',
      run,
      ordinal,
      text: 'Also check the docs.',
      createdBy: 'agent',
      creationSource: 'mcp',
      senderThreadId: 'thread-a',
      delegatedTaskId: task
    });
    await prompt(c, `session-${run}`, 'q1', 'Also check the docs.');
    return c.lookup(`session-${run}`);
  };
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const first = c.lookup('session-a').root;
  store.subagent({ id: 'sub-1', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  turn(store, {
    thread: 'thread-b',
    native: 'session-b',
    run: 'run-b1',
    text: 'Review the change.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  await prompt(c, 'session-b', 'q1', 'Review the change.');
  store.finish('run-b1');
  for (const [task, run, ordinal] of [
    ['sub-2', 'run-b2', 2],
    ['sub-3', 'run-b3', 3]
  ]) {
    assert.equal(await send('p1'), undefined, task);
    store.subagent({ id: task, parent: 'thread-a', run: 'run-1', child: 'thread-b' });
    const b = await followup(run, ordinal, task);
    assert.deepEqual([b.parent, b.root, limited(c, `session-${run}`).intent.limits.timeMs], ['session-a', first, 600000], task);
    store.finish(run);
  }
  // The parent's next request sends one too: its helper is that request's.
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  turn(store, { run: 'run-2', ordinal: 2, text: 'List the files.' });
  await prompt(c, 'session-a', 'p2', 'List the files.');
  const second = c.lookup('session-a').root;
  assert.equal(await send('p2'), undefined);
  store.subagent({ id: 'sub-4', parent: 'thread-a', run: 'run-2', child: 'thread-b' });
  const b = await followup('run-b4', 4, 'sub-4');
  assert.deepEqual([b.parent, b.root], ['session-a', second]);
  store.finish('run-b4');
  // A helper with work for two requests is no later request's own.
  store.finish('run-2');
  await stop(c, 'session-a', 'p2');
  turn(store, { run: 'run-3', ordinal: 3, text: 'HURRY UP 10m\nShip it again.' });
  await prompt(c, 'session-a', 'p3', 'HURRY UP 10m\nShip it again.');
  assert.equal(await send('p3'), 'deny');
});

test("T3 Code: a follow-up task the user's message starts in a helper's thread is the helper's first task", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const first = c.lookup('session-a').root;
  store.subagent({ id: 'sub-1', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  turn(store, {
    thread: 'thread-b',
    native: 'session-b',
    run: 'run-b1',
    text: 'Review the change.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  await prompt(c, 'session-b', 'q1', 'Review the change.');
  store.finish('run-b1');
  await stop(c, 'session-b', 'q1');
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  turn(store, { run: 'run-2', ordinal: 2, text: 'List the files.' });
  await prompt(c, 'session-a', 'p2', 'List the files.');
  // The user writes to the helper while the parent runs its next request: T3 records the follow-up under that request's run.
  store.subagent({ id: 'sub-2', parent: 'thread-a', run: 'run-2', child: 'thread-b', createdBy: 'user' });
  turn(store, { thread: 'thread-b', run: 'run-b2', ordinal: 2, text: 'Also check the docs.', delegatedTaskId: 'sub-2' });
  await prompt(c, 'session-b', 'q2', 'Also check the docs.');
  assert.deepEqual(c.lookup('session-b').root, first);
  // T3 restarts, and continues that run in a new native session: it is the helper of the first request still.
  store.finish('run-b2');
  moved(store, 'thread-b', 'session-b3');
  turn(store, {
    thread: 'thread-b',
    run: 'run-b3',
    ordinal: 3,
    text: 'T3 Code restarted and resumed this turn',
    createdBy: 'agent',
    creationSource: 'server',
    notification: { source: { kind: 'system' }, summary: 'T3 Code restarted and resumed this turn' },
    restartContinuationOfRunId: 'run-b2',
    delegatedTaskId: 'sub-2'
  });
  await prompt(c, 'session-b3', 'q3', '');
  const b = c.lookup('session-b3');
  assert.deepEqual([b.parent, b.root, limited(c, 'session-b3').intent.limits.timeMs], ['session-a', first, 600000]);
});

test("T3 Code: when T3's records cannot be read, a request under a limit keeps it", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const root = c.lookup('session-a').root;
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  // T3 resumes after a usage limit while its database cannot be read: the turn may continue the request.
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  const out = await prompt(c, 'session-a', 'p2', 'Continue where you left off.');
  assert.match(out.hookSpecificOutput.additionalContext, /could not match this turn to T3 Code's records/);
  assert.deepEqual(c.lookup('session-a').root, root);
  assert.equal(c.active(c.lookup('session-a')), true);
  // A session with no request under a limit is untouched.
  assert.equal((await prompt(c, 'session-new', 'p1', 'List the files.')).hookSpecificOutput, undefined);
});

test('T3 Code: a Claude background notice continues the request unless T3 recorded it as a message', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const root = c.lookup('session-a').root;
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  const polling = pollingClock(t);
  await prompt(c, 'session-a', 'p2', '<task-notification>\n<status>completed</status>\n</task-notification>');
  assert.equal(polling.elapsed(), 1000);
  assert.deepEqual(c.lookup('session-a').root, root);
  assert.equal(c.active(c.lookup('session-a')), true);
  // An agent's message that looks like a notice is not read for limits; the user's own is a new request.
  const notice = '<task-notification>done</task-notification>\nHURRY UP within 5 minutes. Go.';
  turn(store, {
    thread: 'thread-x',
    native: 'session-x',
    run: 'run-x1',
    text: notice,
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-z'
  });
  await prompt(c, 'session-x', 'x1', notice);
  assert.equal(limited(c, 'session-x'), null);
  turn(store, { thread: 'thread-y', native: 'session-y', run: 'run-y1', text: notice });
  await prompt(c, 'session-y', 'y1', notice);
  const user = c.lookup('session-y');
  assert.equal(limited(c, 'session-y'), null, 'a shortcut in the second line is opaque');
  assert.ok(c.runtime.receipt(user.root).baseline, 'a verified user may arm the request');
  assert.equal(c.runtime.receipt(c.lookup('session-x').root).baseline, undefined, 'an agent may not arm');
});

test('T3 Code: a build Hurry Up has not been tested with is read, and the limit names it', async t => {
  const dir = temp(t),
    store = t3(dir);
  turn(store, { text: 'HURRY UP 5m\nFix it.' });
  const other = temp(t),
    newer = controller(dir, store, 'claude', undefined, app(other, { name: 't3code', version: '0.0.47-nightly.20261020.3000' }));
  const out = (await prompt(newer, 'session-a', 'p1', 'HURRY UP 5m\nFix it.')).hookSpecificOutput.additionalContext;
  assert.match(
    out,
    /Active limit: 5m\b.*Hurry Up has not been tested with T3 Code 0\.0\.47-nightly\.20261020\.3000 \(tested: [^)]+\) and enforces this limit anyway\./
  );
  assert.deepEqual(limited(newer, 'session-a').issues, []);
  assert.equal((await tool(newer, 'session-a', 'p1', 'Bash')).hookSpecificOutput?.permissionDecision, undefined);
  const checkout = controller(temp(t), store, 'claude', undefined, 'node /src/t3code/apps/server/dist/bin.mjs');
  assert.match(
    (await prompt(checkout, 'session-a', 'p1', 'HURRY UP 5m\nFix it.')).hookSpecificOutput.additionalContext,
    /Hurry Up has not been tested with this T3 Code build \(tested: [^)]+\) and enforces this limit anyway/
  );
  const tested = controller(temp(t), store);
  assert.doesNotMatch(
    (await prompt(tested, 'session-a', 'p1', 'HURRY UP 5m\nFix it.')).hookSpecificOutput.additionalContext,
    /has not been tested/
  );
  assert.equal(t3Build(app(temp(t))), BUILD);
  assert.equal(t3Build(app(temp(t), { name: 'other', version: BUILD })), null);
  assert.equal(t3Build('/missing/app.asar/apps/server/dist/bin.mjs'), null);
});

test("T3 Code: a run kept under a limit without T3's record still shares it with the helper it starts", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    stateDir = store.stateDir;
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const root = c.lookup('session-a').root;
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  // The next run's record cannot be read when it starts, so it is kept under the limit; then the records are back.
  turn(store, { run: 'run-2', ordinal: 2, text: 'Now add tests.' });
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  await prompt(c, 'session-a', 'p2', 'Now add tests.');
  c.t3Found = { ...c.t3Found, stateDir };
  assert.equal(
    (await tool(c, 'session-a', 'p2', 'mcp__t3-code__delegate_task', { task: 'tests' })).hookSpecificOutput.permissionDecision,
    undefined
  );
  store.subagent({ id: 'sub-1', parent: 'thread-a', run: 'run-2', child: 'thread-b' });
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
  assert.deepEqual(c.lookup('session-b').root, root);
  // A run another request holds is not this one's: its helper could not join, so it is refused.
  const other = c.receive('session-z', 'z1', 'List the files.');
  assert.throws(() => c.t3Root('thread-a', 'run-2', other), { code: 'owner' });
  assert.deepEqual(c.t3Root('thread-a', 'run-2').root, root);
  // Simulate a different authoritative owner already present at the tool boundary.
  const read = c.t3Root.bind(c);
  t.mock.method(c, 't3Root', (thread, request, ...args) => (request === 'run-2' ? other : read(thread, request, ...args)));
  assert.equal(
    (await tool(c, 'session-a', 'p2', 'mcp__t3-code__delegate_task', { task: 'more' })).hookSpecificOutput.permissionDecision,
    'deny'
  );
});

test('T3 Code: a kept run is recorded under the request only by its own session, before a tool runs', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    stateDir = store.stateDir;
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  turn(store, { run: 'run-2', ordinal: 2, text: 'Now add tests.' });
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  await prompt(c, 'session-a', 'p2', 'Now add tests.');
  c.t3Found = { ...c.t3Found, stateDir };
  await hook(c, {
    hook_event_name: 'PostToolUse',
    session_id: 'session-a',
    prompt_id: 'p2',
    tool_name: 'mcp__t3-code__delegate_task',
    tool_use_id: `call-${nextCall()}`,
    tool_input: { task: 'x' },
    tool_response: {}
  });
  assert.equal(c.t3Root('thread-a', 'run-2'), null, 'a hook after the tool ran records nothing');
  // T3 replaced the session that runs the thread (a late hook of the old one): the new session's run is not this request's.
  store.finish('run-2');
  store.providerThread({ id: 'pt-new', thread: 'thread-a', native: 'session-new' });
  store.run({ id: 'run-3', thread: 'thread-a', ordinal: 3, providerThread: 'pt-new', message: 'm-run-3' });
  store.message({ id: 'm-run-3', thread: 'thread-a', run: 'run-3', text: 'Go on.' });
  const refused = await tool(c, 'session-a', 'p2', 'mcp__t3-code__delegate_task', { task: 'x' });
  assert.equal(refused.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(refused.hookSpecificOutput.permissionDecisionReason, /outside the shared limit/);
  assert.equal(c.t3Root('thread-a', 'run-3'), null);
  // The session's own run: a turn read from T3's records never records it; the kept turn does.
  store.finish('run-3');
  store.run({ id: 'run-4', thread: 'thread-a', ordinal: 4, providerThread: 'pt-thread-a', message: 'm-run-4' });
  store.message({ id: 'm-run-4', thread: 'thread-a', run: 'run-4', text: 'Go on.' });
  assert.equal(
    (await tool(c, 'session-a', 'p1', 'mcp__t3-code__delegate_task', { task: 'x' })).hookSpecificOutput.permissionDecision,
    'deny'
  );
  assert.equal(c.t3Root('thread-a', 'run-4'), null);
  assert.equal(
    (await tool(c, 'session-a', 'p2', 'mcp__t3-code__delegate_task', { task: 'x' })).hookSpecificOutput.permissionDecision,
    undefined
  );
  assert.deepEqual(c.t3Root('thread-a', 'run-4').root, c.lookup('session-a').root);
});

test('T3 Code: a request under a limit carries on when T3 updates itself to a build Hurry Up has not been tested with', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const root = c.lookup('session-a').root;
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  // T3 updated itself while the request ran.
  c.t3Found = { ...c.t3Found, serverArgs: app(temp(t), { name: 't3code', version: '0.0.47-nightly.20261020.3000' }) };
  turn(store, {
    run: 'run-2',
    ordinal: 2,
    text: 'Continue where you left off.',
    createdBy: 'user',
    creationSource: 'server',
    id: 'limit-resume:thread-a:run-1:legacy'
  });
  await prompt(c, 'session-a', 'p2', 'Continue where you left off.');
  assert.deepEqual(c.lookup('session-a').root, root);
  assert.equal(limited(c, 'session-a').intent.limits.timeMs, 600000, 'the budget carries on');
  assert.deepEqual(limited(c, 'session-a').issues, []);
  assert.equal((await tool(c, 'session-a', 'p2', 'Bash')).hookSpecificOutput?.permissionDecision, undefined);
  assert.equal(
    (await tool(c, 'session-a', 'p2', 'mcp__t3-code__delegate_task', { task: 'x' })).hookSpecificOutput?.permissionDecision,
    undefined
  );
  assert.deepEqual(c.t3Root('thread-a', 'run-1').root, root, 'its records are read');
});

test('T3 Code: a helper started in a kept run joins it, and one whose parent cannot be read is stopped', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    stateDir = store.stateDir;
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const root = c.lookup('session-a').root;
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  // A run whose message T3 marks in a way Hurry Up does not know is kept under the limit.
  turn(store, { run: 'run-2', ordinal: 2, text: 'Carry on.', createdBy: 'user', creationSource: 'server', id: 'other:1' });
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  await prompt(c, 'session-a', 'p2', 'Carry on.');
  c.t3Found = { ...c.t3Found, stateDir };
  assert.equal(
    (await tool(c, 'session-a', 'p2', 'mcp__t3-code__delegate_task', { task: 'x' })).hookSpecificOutput.permissionDecision,
    undefined
  );
  store.subagent({ id: 'sub-1', parent: 'thread-a', run: 'run-2', child: 'thread-b' });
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
  assert.deepEqual(c.lookup('session-b').root, root);
  // The parent's request cannot be read when another helper starts: its turn is stopped, never run without the limit.
  store.subagent({ id: 'sub-2', parent: 'thread-a', run: 'run-2', child: 'thread-c' });
  turn(store, {
    thread: 'thread-c',
    native: 'session-c',
    run: 'run-c1',
    text: 'Check it.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  const t3Root = c.t3Root;
  c.t3Root = () => {
    throw new Error('unreadable');
  };
  const out = await prompt(c, 'session-c', 'r1', 'Check it.');
  c.t3Root = t3Root;
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /cannot tell whether the parent's limit applies/);
  assert.equal(c.lookup('session-c'), null);
});

test("T3 Code: a delegated task joins its parent's request even when its prompt is not T3's record of it", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  store.subagent({ id: 'sub-1', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  turn(store, {
    thread: 'thread-b',
    native: 'session-b',
    run: 'run-b1',
    text: 'Review the change.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  await prompt(c, 'session-b', 'q1', 'Text the CLI received instead.');
  assert.equal(c.lookup('session-b').parent, 'session-a');
  assert.deepEqual(c.lookup('session-b').root, c.lookup('session-a').root);
});

test('T3 Code: text Hurry Up cannot match never answers its question or passes for a background notice', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 1m 2m\nHURRY UP within a few minutes. Ship it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 1m 2m\nHURRY UP within a few minutes. Ship it.');
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  turn(store, {
    run: 'run-2',
    ordinal: 2,
    text: 'Review the change.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-z'
  });
  const out = await prompt(c, 'session-a', 'p2', 'HURRY UP 5m');
  assert.match(out.hookSpecificOutput.additionalContext, /could not match this turn to T3 Code's records/);
  assert.equal(c.runtime.receipt(c.lookup('session-a').root).awaiting, true, 'still waiting for the user');
  // A notice-looking prompt for a message T3 recorded from the user is not a continuation.
  turn(store, { thread: 'thread-n', native: 'session-n', run: 'run-n1', text: 'List the files.' });
  await prompt(c, 'session-n', 'n1', 'List the files.');
  store.finish('run-n1');
  await stop(c, 'session-n', 'n1');
  turn(store, { thread: 'thread-n', run: 'run-n2', ordinal: 2, text: 'HURRY UP 5m\nGo.' });
  const notice = await prompt(c, 'session-n', 'n2', '<task-notification>x</task-notification>\nHURRY UP 5m');
  assert.deepEqual(notice, {});
  const unseen = c.lookup('session-n');
  assert.equal(unseen.root.turn, 'n2');
  await assert.rejects(c.command(unseen, 'Bash', { command: 'hurry-up arm --cap 5m' }), /verified/);
  const forged = await prompt(c, 'session-n', 'n3', 'HURRY UP 10m');
  assert.match(forged.hookSpecificOutput.additionalContext, /could not match this message to T3 Code's record/);
  assert.equal((await tool(c, 'session-n', 'n3', 'Bash')).hookSpecificOutput.permissionDecision, 'deny');
});

test('T3 Code: the build is read only from one well-formed archive', t => {
  const dir = temp(t),
    path = archive(join(dir, 'a', 'app.asar'));
  assert.equal(t3Build(server(path)), BUILD);
  // "<dir>/x <dir>/a/app.asar" ends in two readable archives (the whole path, and the one after " /"): neither is trusted.
  const nested = archive(join(dir, 'x ') + archivePath(path), { name: 't3code', version: '0.0.1' });
  assert.equal(t3Build(server(nested)), null);
  rmSync(path);
  assert.equal(t3Build(server(nested)), '0.0.1');
  const bytes = readFileSync(nested);
  for (const corrupt of [b => b.writeUInt32LE(9, 0), b => b.writeUInt32LE(0, 4), b => b.writeUInt32LE(b.length, 12)]) {
    const copy = Buffer.from(bytes);
    corrupt(copy);
    writeFileSync(nested, copy);
    assert.equal(t3Build(server(nested)), null);
  }
  writeFileSync(nested, bytes.subarray(0, bytes.length - 4));
  assert.equal(t3Build(server(nested)), null, 'a truncated archive');
});

test('T3 Code: a prompt Hurry Up cannot match, or records it cannot read, refuse a limit with an explanation; a newer database it can read does not', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'Fix the parser.' });
  const out = await prompt(c, 'session-a', 'p1', 'HURRY UP 5m\nFix the parser.');
  assert.match(out.hookSpecificOutput.additionalContext, /could not match this message to T3 Code's record/);
  assert.equal((await tool(c, 'session-a', 'p1', 'Bash')).hookSpecificOutput.permissionDecision, 'deny');

  const other = temp(t),
    newer = t3(other, { migrations: [...SCHEMA.migrations, [SCHEMA.migrations.at(-1)[0] + 1, 'Newer']] }),
    d = controller(other, newer);
  turn(newer, { text: 'HURRY UP 5m\nFix it.' });
  assert.match((await prompt(d, 'session-a', 'p1', 'HURRY UP 5m\nFix it.')).hookSpecificOutput.additionalContext, /Active limit: 5m\b/);
  assert.deepEqual(limited(d, 'session-a').issues, []);
  // A column Hurry Up reads is gone.
  const fourth = temp(t),
    changed = t3(fourth, { renamed: [['orchestration_v2_projection_runs', 'provider_thread_id', 'provider_session_id']] }),
    f = controller(fourth, changed);
  changed.providerThread({ id: 'pt-thread-a', thread: 'thread-a', native: 'session-a' });
  assert.match(
    (await prompt(f, 'session-a', 'p1', 'HURRY UP 5m\nFix it.')).hookSpecificOutput.additionalContext,
    /cannot read this T3 Code version's records \(they changed\)/
  );
  assert.equal((await tool(f, 'session-a', 'p1', 'Bash')).hookSpecificOutput.permissionDecision, 'deny');
  // A prompt that sets no limit is untouched.
  const third = temp(t),
    plain = t3(third, { renamed: [['orchestration_v2_projection_runs', 'provider_thread_id', 'provider_session_id']] }),
    e = controller(third, plain);
  plain.providerThread({ id: 'pt-thread-a', thread: 'thread-a', native: 'session-a' });
  assert.equal((await prompt(e, 'session-a', 'p1', 'List the files.')).hookSpecificOutput, undefined);
});

for (const schema of [SCHEMA, CURRENT_SCHEMA]) {
  test(`T3 Code: native thread lookup ignores malformed rows and uses the available index (${schema.app})`, t => {
    const store = t3(temp(t), { schema }),
      records = new T3Records(store.stateDir),
      table = 'orchestration_v2_projection_provider_threads',
      index = table + '_native_id_idx';
    // The 0.1.16 fixture records only tables. Reproduce T3's partial expression index.
    if (schema === CURRENT_SCHEMA) {
      const native = "CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId') END";
      store.db.exec(`CREATE INDEX ${index} ON ${table}(driver, provider_instance_id, ${native}, thread_id) WHERE (${native}) IS NOT NULL`);
    }
    store.providerThread({ id: 'a', thread: 'thread-a', native: 'session' });
    store.providerThread({ id: 'b', thread: 'thread-b', native: 'session', driver: 'codex' });
    store.providerThread({ id: 'c', thread: 'thread-c', native: 'other' });
    store.providerThread({ id: 'bad', thread: 'thread-d', native: 'session' });
    store.db.exec(`UPDATE ${table} SET payload_json = '{' WHERE provider_thread_id = 'bad'`);
    records.read(db => {
      const prepare = t.mock.method(db, 'prepare');
      assert.deepEqual(records.thread(db, ['session'], 'claudeAgent'), {
        thread: 'thread-a',
        providers: [{ id: 'a', thread: 'thread-a', instance: 'claudeAgent', native: 'session' }]
      });
      if (schema === CURRENT_SCHEMA) {
        const sql = prepare.mock.calls[0].arguments[0];
        const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all('claudeAgent', 'session');
        assert.ok(
          plan.some(row => row.detail.includes('SEARCH') && row.detail.includes(index)),
          JSON.stringify(plan)
        );
      }
    });
  });
}

test('T3 Code: overlapping capability checks read columns once per table and refresh on the next snapshot', t => {
  const store = t3(temp(t)),
    records = new T3Records(store.stateDir);
  records.read(db => {
    const prepare = t.mock.method(db, 'prepare');
    assert.equal(records.fits(db, 'human'), true);
    assert.equal(records.fits(db, 'continuation'), true);
    assert.equal(records.fits(db, 'human'), true);
    assert.equal(prepare.mock.callCount(), 3);
  });
  store.db.exec('ALTER TABLE orchestration_v2_projection_runs RENAME COLUMN provider_thread_id TO provider_session_id');
  records.read(db => {
    assert.equal(records.fits(db, 'continuation'), true);
    assert.equal(records.fits(db, 'human'), false);
  });
});

test('T3 Code: no record of the session refuses a limit after waiting for it', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    polling = pollingClock(t),
    started = Date.now();
  const out = await prompt(c, 'session-unknown', 'p1', 'HURRY UP 5m\nGo.');
  assert.match(out.hookSpecificOutput.additionalContext, /cannot find T3 Code's records/);
  assert.ok(Date.now() - started < 6000);
  assert.equal(polling.elapsed(), 4000);
  // A session recorded on the final poll should still be found.
  const start = polling.elapsed();
  const input = { session_id: 'session-late', prompt: 'HURRY UP 5m' };
  const late = await t3Turn(c, input, input.session_id, {
    wait: ms => {
      polling.wait(ms);
      if (polling.elapsed() - start === 4000) turn(store, { native: input.session_id, text: input.prompt });
    }
  });
  assert.equal(late.kind, 'user');
  assert.equal(late.text, input.prompt);
  assert.equal(polling.elapsed() - start, 4000);
});

test('T3 Code: a read waits while T3 holds its database, never into the time the rest of the hook needs', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    path = join(store.stateDir, 'statev2.sqlite');
  turn(store, { text: 'HURRY UP 5m\nGo.' });
  store.db.close();
  // Held for 2.5 s, longer than one attempt waits.
  const { released } = await hold(t, path, 2500);
  const out = await prompt(c, 'session-a', 'p1', 'HURRY UP 5m\nGo.');
  await released;
  assert.match(out.hookSpecificOutput.additionalContext, /Active limit: 5m\b/);
  assert.deepEqual(limited(c, 'session-a').issues, []);
  // Check the actual SQLite timeout and retry decision without measuring how soon macOS schedules this process.
  // Of 300 ms spare, the first busy read uses 100 ms, backoff takes 50 ms, and the second uses the remaining 150 ms.
  let now = 0;
  const timeouts = [],
    pauses = [];
  t.mock.method(performance, 'now', () => now);
  t.mock.method(Atomics, 'wait', (_array, _index, _value, ms) => {
    pauses.push(ms);
    now += ms;
    return 'timed-out';
  });
  t.after(() => setDeadline());
  setDeadline(DEADLINE_RESERVE_MS + 1500 + 300);
  assert.throws(
    () =>
      new T3Records(store.stateDir).read(db => {
        timeouts.push(db.prepare('PRAGMA busy_timeout').get().timeout);
        now += timeouts.length === 1 ? 100 : 150;
        throw new Error('database is locked');
      }),
    /locked/
  );
  assert.deepEqual(timeouts, [300, 150]);
  assert.deepEqual(pauses, [50]);
  assert.equal(now, 300);
});

test('T3 Code: on a build Hurry Up cannot read, the note names the build without claiming the limit is enforced', async t => {
  const dir = temp(t),
    store = t3(dir, { renamed: [['orchestration_v2_projection_runs', 'provider_thread_id', 'provider_session_id']] });
  const c = controller(dir, store, 'claude', undefined, app(temp(t), { name: 't3code', version: '0.0.47-nightly.20261020.3000' }));
  store.providerThread({ id: 'pt-thread-a', thread: 'thread-a', native: 'session-a' });
  const out = (await prompt(c, 'session-a', 'p1', 'HURRY UP 5m\nFix it.')).hookSpecificOutput.additionalContext;
  assert.match(
    out,
    /Hurry Up has not been tested with T3 Code 0\.0\.47-nightly\.20261020\.3000 \(tested: [^)]+\)\. Blocked until resolved: .*cannot read this T3 Code version's records/
  );
  assert.doesNotMatch(out, /enforces this limit anyway/);
});

test('T3 Code: its own background calls through Codex are left alone', async t => {
  const dir = temp(t),
    store = t3(dir),
    args =
      'codex exec --ephemeral --skip-git-repo-check -s read-only --model m --config model_reasoning_effort="low" --output-schema /tmp/s.json --output-last-message /tmp/o.txt -';
  const c = controller(dir, store, 'codex', args);
  assert.deepEqual(
    await hook(c, {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'title-1',
      turn_id: 't1',
      prompt: 'Write a title for: HURRY UP within 5 minutes. Fix it.'
    }),
    {}
  );
  assert.deepEqual(await hook(c, { hook_event_name: 'Stop', session_id: 'title-1', turn_id: 't1' }), {});
  assert.equal(t3Housekeeping('codex', args), true);
  assert.equal(t3Housekeeping('codex', 'codex app-server -c x'), false);
  assert.equal(t3Housekeeping('claude', args), false);
});

test('T3 Code: other CLIs inside T3 refuse a limit; outside T3 nothing changes', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store, 'opencode', 'opencode serve');
  const binding = c.receive('s', 't', 'HURRY UP 5m\nGo.');
  assert.match(
    c.runtime.receipt(binding.root).state.issues.join(' '),
    /^Unsupported setup: Hurry Up does not support OpenCode inside T3 Code/
  );
  const outside = new Controller(configFor(temp(t), 'opencode'), clockOptions);
  outside.t3Found = null;
  assert.deepEqual(outside.runtime.receipt(outside.receive('s', 't', 'HURRY UP 5m\nGo.').root).state.issues, []);
});

test("T3 Code: a CLI is a T3 session only when T3's server started it", t => {
  const dir = temp(t),
    home = join(dir, 'home'),
    state = join(home, '.t3', 'userdata');
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'server-runtime.json'), JSON.stringify({ version: 1, pid: 100, host: '127.0.0.1', port: 3773 }));
  const server = {
    ppid: 1,
    comm: '/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)',
    args: '/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly) /x/app.asar/apps/server/dist/bin.mjs --bootstrap-fd 3'
  };
  const rows = {
    100: server,
    200: { ppid: 100, comm: 'claude', args: 'claude --output-format stream-json' },
    300: { ppid: 100, comm: 'node', args: 'node /p/@openai/codex/bin/codex.js app-server' },
    301: { ppid: 300, comm: '/p/vendor/bin/codex', args: '/p/vendor/bin/codex app-server' },
    400: { ppid: 401, comm: 'claude', args: 'claude' },
    401: { ppid: 100, comm: '/bin/zsh', args: '-zsh' },
    500: { ppid: 100, comm: 'claude', args: 'claude' },
    600: { ppid: 1, comm: 'node', args: 'node /usr/local/lib/node_modules/t3/dist/bin.mjs serve' },
    700: { ppid: 600, comm: 'claude', args: 'claude --output-format stream-json' }
  };
  const env = { T3CODE_CLI_PATH: '/x/t3' },
    row = pid => rows[pid] ?? null,
    opts = { env, row, home, platform: 'darwin' };
  assert.deepEqual(t3Server('claude', 200, opts), {
    pid: 100,
    stateDir: state,
    args: 'claude --output-format stream-json',
    serverArgs: server.args,
    serverComm: server.comm,
    serverVersion: undefined
  });
  assert.equal(t3Server('codex', 301, opts).stateDir, state, "through npm's launcher");
  assert.equal(t3Server('claude', 400, opts), null, "a CLI started from a shell (T3's terminal) is not a T3 session");
  // A bare `t3 serve` passes none of T3's variables: such a CLI is T3's when the server's record in ~/.t3 names its parent.
  const bare = join(dir, 'bare'),
    bareState = join(bare, '.t3', 'userdata');
  mkdirSync(bareState, { recursive: true });
  writeFileSync(join(bareState, 'server-runtime.json'), JSON.stringify({ version: 1, pid: 600, host: '127.0.0.1', port: 3773 }));
  const plain = { ...opts, env: {}, home: bare };
  assert.deepEqual(t3Server('claude', 700, plain), {
    pid: 600,
    stateDir: bareState,
    args: 'claude --output-format stream-json',
    serverArgs: rows[600].args,
    serverComm: rows[600].comm,
    serverVersion: undefined
  });
  assert.equal(t3Server('claude', 200, { ...opts, env: {} }).stateDir, state);
  assert.deepEqual(
    t3Server('claude', 200, plain),
    { unknown: true, args: 'claude --output-format stream-json' },
    "T3's desktop server, not the one recorded"
  );
  assert.equal(t3Server('claude', 400, { ...opts, env: {} }), null, "a shell's CLI");
  assert.equal(t3Server('claude', 700, { ...plain, row: pid => (pid === 700 ? null : row(pid)) }), null, 'a CLI that cannot be read');
  assert.equal(t3Server('claude', 700, { ...plain, platform: 'win32' }), null, 'Windows');
  assert.equal(
    t3Server('claude', 200, { ...opts, env: {}, home: join(dir, 'elsewhere'), row: () => assert.fail('no process is read') }),
    null,
    "without T3's variables or a server record nothing is checked"
  );
  assert.deepEqual(t3Server('claude', 200, { ...opts, platform: 'win32' }), { unknown: true });
  assert.equal(t3Server('claude', null, { ...opts, env: {} }), null, 'a hook no CLI started');
  assert.deepEqual(t3Server('claude', null, opts), { unknown: true }, 'a marked hook with no CLI process evidence');
  assert.deepEqual(
    t3Server('claude', 500, { ...opts, home: join(dir, 'elsewhere') }),
    { unknown: true, args: 'claude' },
    "T3's server without its records"
  );
});

test('T3 Code: message sources and the text T3 sends', () => {
  assert.equal(source({ createdBy: 'user', creationSource: 'web' }), 'user');
  assert.equal(source({ createdBy: 'user', creationSource: 'mobile' }), 'user');
  assert.equal(source({ createdBy: 'user', creationSource: 'web', scheduledTaskId: 's' }), 'user', 'a schedule the user made');
  assert.equal(source({ createdBy: 'user', creationSource: 'server', id: 'limit-resume:t:r:legacy' }), 'continue');
  assert.equal(source({ createdBy: 'user', creationSource: 'server', id: 'async-answer:q1' }), 'continue');
  assert.equal(source({ createdBy: 'user', creationSource: 'server', id: 'other' }), null);
  assert.equal(source({ createdBy: 'agent', creationSource: 'server', delegatedCompletion: { taskIds: ['t'] } }), 'continue');
  assert.equal(source({ createdBy: 'agent', creationSource: 'server', notification: { summary: 'PR' } }), 'continue');
  assert.equal(source({ createdBy: 'agent', creationSource: 'server', id: 'idle-compact:t:r' }), 'continue');
  assert.equal(source({ createdBy: 'agent', creationSource: 'server', id: 'other' }), null);
  assert.equal(source({ createdBy: 'agent', creationSource: 'mcp', senderThreadId: 'x' }), 'agent');
  assert.equal(source({ createdBy: 'agent', creationSource: 'mcp', scheduledTaskId: 's' }), 'agent', "an agent's schedule");
  assert.equal(source({ createdBy: 'user', creationSource: 'web', senderThreadId: 'x' }), null);
  assert.equal(source({ createdBy: 'system', creationSource: 'server' }), null);
  const m = (text, extra = {}) => ({ text, attachments: [], ...extra });
  for (const [prompt, message, same] of [
    ['hello', m('hello'), true],
    ['hello', m(' hello \n'), true],
    ['Ultrathink:\nhello', m('hello'), true],
    ['Context handoff (summary):\nwithin 2 minutes\n\nUser message:\nhello', m('hello'), true],
    ['xhello', m('hello'), false],
    ['hello', m('hello there'), false],
    ['/hurry-up 10m\nfix it', m('$hurry-up 10m\nfix it'), true],
    ['$hurry-up 10m\nfix it', m('$hurry-up 10m\nfix it'), true],
    ['costs $5 now', m('costs $5 now'), true],
    [
      'see [File: a.ts; ref=ctx_1] now\n\n<t3_context version="1">\n<context kind="file" id="ctx_1">\nbody\n</context>\n</t3_context>',
      m('see [a.ts](t3-context://v1/file/ctx_1) now'),
      true
    ],
    ['see [a.ts](t3-context://v1/file/ctx_1) now', m('see [a.ts](t3-context://v1/file/ctx_1) now'), false],
    ['look\n\n[Attached image "s.png" is saved at: /x/attachments/1.png]', m('look', { attachments: [{}] }), true],
    ['look\n\n[Attached image "s.png" is saved at: /x/attachments/1.png]', m('look'), false],
    ['a (b) [c] *d* ? \\ ^', m('a (b) [c] *d* ? \\ ^'), true],
    // Claude, a $skill mention after other text (0.1.2): the whole text with its mentions as /name, then the last one again with
    // what follows it, as a block of its own; an earlier mention of a skill only the user may start names its file.
    ['please run /review on this\n/review on this', m('please run $review on this'), true],
    ['Fix it. HURRY UP within 4 minutes. Read /hurry-up\n/hurry-up', m('Fix it. HURRY UP within 4 minutes. Read $hurry-up'), true],
    ['use /a [The user invoked this skill. Follow the instructions at: /s/a/SKILL.md] then /b now\n/b now', m('use $a then $b now'), true],
    [
      'read /hurry-up\n\n[Attached image "s.png" is saved at: /x/1.png]\n/hurry-up\n\n[Attached image "s.png" is saved at: /x/1.png]',
      m('read $hurry-up', { attachments: [{}] }),
      true
    ],
    ['please run /review on this\n/review on that', m('please run $review on this'), false],
    ['please run /review on this\n/review on this', m('please run $review'), false],
    ['hello\n/x', m('hello'), false]
  ])
    assert.equal(sameText(prompt, message), same, JSON.stringify([prompt, message.text]));
});

// A UserPromptSubmit hook, as Claude Code (prompt_id) and Codex (turn_id) send it.
const send = (c, session, id, text) =>
  hook(c, { hook_event_name: 'UserPromptSubmit', session_id: session, prompt_id: id, turn_id: id, prompt: text });
test("T3 Code: a run the user's steer restarts on another provider instance keeps its request and limit, and the steer answers its question", async t => {
  // steer: null when T3 delivers the run again with the message that started it.
  for (const host of ['claude', 'codex'])
    for (const [asking, steer] of [
      [false, 'Also check the parser.'],
      [true, 'HURRY UP 5m'],
      [true, null]
    ]) {
      const dir = temp(t),
        store = t3(dir),
        c = controller(dir, store, host),
        driver = host === 'codex' ? 'codex' : 'claudeAgent',
        label = `${host}, ${steer}`;
      const text = asking ? 'HURRY UP 1m 2m\nHURRY UP fix this soon' : 'HURRY UP 1m stop\nShip it.';
      turn(store, { text, driver });
      await send(c, 'session-a', 'p1', text);
      const root = c.lookup('session-a').root;
      // T3 runs the run again in a new provider thread on the instance the steer chose, started by the steer.
      store.providerThread({ id: 'pt-second', thread: 'thread-a', native: 'session-new', driver, instance: 'second-instance' });
      if (steer) store.message({ id: 'm-steer', thread: 'thread-a', run: 'run-1', text: steer });
      store.restart({ run: 'run-1', providerThread: 'pt-second', message: steer ? 'm-steer' : 'm-run-1' });
      await send(c, 'session-new', 'p2', steer ?? text);
      const moved = c.lookup('session-new'),
        receipt = c.runtime.receipt(moved.root);
      assert.deepEqual(
        [
          moved.root,
          moved.t3.request,
          moved.t3.instance,
          receipt.state?.intent.limits.timeMs,
          receipt.clarifications.length,
          receipt.awaiting
        ],
        [root, 'run-1', 'second-instance', asking ? (steer ? 300000 : undefined) : 60000, asking && steer ? 1 : 0, asking && !steer],
        label
      );
      // The session T3 replaced no longer stands for the request.
      assert.equal(c.replaced(c.lookup('session-a')), true, label);
    }
});
test("T3 Code: a run T3 started to continue a request, restarted by the user's steer, still continues that request", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  const text = 'HURRY UP 1m stop\nShip it.';
  turn(store, { text });
  await prompt(c, 'session-a', 'p1', text);
  const root = c.lookup('session-a').root;
  await stop(c, 'session-a', 'p1');
  store.finish('run-1');
  // A background task's notice continues the request in run-2; the user's steer restarts that run on another instance.
  turn(store, {
    run: 'run-2',
    ordinal: 2,
    text: 'Continue.',
    createdBy: 'agent',
    creationSource: 'server',
    notification: { source: { kind: 'background_task' } }
  });
  await prompt(c, 'session-a', 'p2', 'Continue.');
  store.providerThread({ id: 'pt-second', thread: 'thread-a', native: 'session-new', instance: 'second-instance' });
  store.message({ id: 'm-steer', thread: 'thread-a', run: 'run-2', text: 'Also check the parser.' });
  store.restart({ run: 'run-2', providerThread: 'pt-second', message: 'm-steer' });
  await prompt(c, 'session-new', 'q1', 'Also check the parser.');
  const moved = c.lookup('session-new');
  assert.deepEqual([moved.root, moved.t3.request], [root, 'run-1']);
  // T3's records now name run-2 as its request's start: a helper delegated there joins, and so does more work for it.
  assert.deepEqual(t3Work(c, moved, 'mcp__t3-code__delegate_task', {}), { work: 'delegate' });
  store.subagent({ id: 'sub-b', parent: 'thread-a', run: 'run-2', child: 'thread-b', instance: 'second-instance' });
  assert.deepEqual(t3Work(c, moved, 'mcp__t3-code__t3_thread_send', { threadId: 'thread-b', message: 'More.' }), { work: 'delegate' });
  // A later notice continues it in yet another native session.
  await stop(c, 'session-new', 'q1');
  store.finish('run-2');
  store.providerThread({ id: 'pt-third', thread: 'thread-a', native: 'session-x', instance: 'second-instance' });
  store.run({ id: 'run-3', thread: 'thread-a', ordinal: 3, providerThread: 'pt-third', message: 'm-run-3' });
  store.message({
    id: 'm-run-3',
    thread: 'thread-a',
    run: 'run-3',
    text: 'Continue.',
    createdBy: 'agent',
    creationSource: 'server',
    notification: { source: { kind: 'background_task' } }
  });
  await prompt(c, 'session-x', 'r1', 'Continue.');
  assert.deepEqual([c.lookup('session-x').root, limited(c, 'session-x')?.intent.limits.timeMs], [root, 60000]);
});
test("T3 Code: a helper joins the request by the attempt of its parent's run that delegated it, across a steer restart onto another instance", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  const text = 'HURRY UP 1m stop\nShip it.';
  turn(store, { text });
  await prompt(c, 'session-a', 'p1', text);
  const root = c.lookup('session-a').root;
  store.subagent({ id: 'sub-b', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  store.providerThread({ id: 'pt-second', thread: 'thread-a', native: 'session-new', instance: 'second-instance' });
  store.message({ id: 'm-steer', thread: 'thread-a', run: 'run-1', text: 'Also check the parser.' });
  store.restart({ run: 'run-1', providerThread: 'pt-second', message: 'm-steer' });
  await prompt(c, 'session-new', 'p2', 'Also check the parser.');
  // Delegated on the first attempt's instance, before the restart: it joins.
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
  assert.deepEqual(c.lookup('session-b').root, root);
  // Delegated by the restarted attempt (on the other instance), a helper on the first instance does not.
  store.subagent({ id: 'sub-c', parent: 'thread-a', run: 'run-1', child: 'thread-c' });
  turn(store, {
    thread: 'thread-c',
    native: 'session-c',
    run: 'run-c1',
    text: 'Write more tests.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  await prompt(c, 'session-c', 'q2', 'Write more tests.');
  assert.notDeepEqual(c.lookup('session-c').root, root);
});
test('T3 Code: a user message after a run Hurry Up does not hold is a new request, not the answer to an earlier question', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 1m 2m\nHURRY UP within 1 minute or 2 minutes. Ship it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 1m 2m\nHURRY UP within 1 minute or 2 minutes. Ship it.');
  const old = c.lookup('session-a').root;
  assert.ok(c.question(c.lookup('session-a')));
  await stop(c, 'session-a', 'p1');
  store.finish('run-1');
  // The thread's next request ran on a CLI Hurry Up does not check.
  store.providerThread({ id: 'pt-unheld', thread: 'thread-a', native: 'session-other', driver: 'opencode2', instance: 'opencode2' });
  store.run({ id: 'run-2', thread: 'thread-a', ordinal: 2, providerThread: 'pt-unheld', message: 'm-run-2', status: 'completed' });
  store.message({ id: 'm-run-2', thread: 'thread-a', run: 'run-2', text: 'List files.' });
  turn(store, { run: 'run-3', ordinal: 3, text: 'Now list directories.' });
  await prompt(c, 'session-a', 'p3', 'Now list directories.');
  assert.notDeepEqual(c.lookup('session-a').root, old);
  assert.equal(c.runtime.receipt(old).clarifications.length, 0);
});
test("T3 Code: T3 compacting an idle thread starts no request: the user's answer after it answers Hurry Up's question, and a turn T3 continues after it keeps the limit", async t => {
  // IdleCompactionService sends /compact to an idle Claude thread as a run of its own; Claude Code runs it with no prompt hook.
  const compaction = (store, run, ordinal, after) => {
    turn(store, { run, ordinal, text: '/compact', createdBy: 'agent', creationSource: 'server', id: `idle-compact:thread-a:${after}` });
    store.finish(run);
  };
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 1m 2m\nHURRY UP and fix the parser soon.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 1m 2m\nHURRY UP and fix the parser soon.');
  const root = c.lookup('session-a').root;
  await stop(c, 'session-a', 'p1');
  store.finish('run-1');
  compaction(store, 'run-2', 2, 'run-1');
  turn(store, { run: 'run-3', ordinal: 3, text: 'HURRY UP 10m' });
  assert.match((await prompt(c, 'session-a', 'p3', 'HURRY UP 10m')).hookSpecificOutput.additionalContext, /^HURRYUP: Active limit: 10m\b/);
  assert.deepEqual(c.lookup('session-a').root, root);
  assert.equal(c.runtime.receipt(root).clarifications.length, 1);

  const other = temp(t),
    records = t3(other),
    d = controller(other, records);
  turn(records, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(d, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const limitedRoot = d.lookup('session-a').root;
  await stop(d, 'session-a', 'p1');
  records.finish('run-1');
  compaction(records, 'run-2', 2, 'run-1');
  // A helper's result arrives later, and T3 runs it in a new native session.
  records.db
    .prepare(
      `UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json, '$.nativeThreadRef.nativeId', 'session-new') WHERE provider_thread_id = 'pt-thread-a'`
    )
    .run();
  turn(records, {
    native: 'session-new',
    run: 'run-3',
    ordinal: 3,
    text: 'Delegated task finished.',
    createdBy: 'agent',
    creationSource: 'server',
    delegatedCompletion: { taskIds: ['task-1'] }
  });
  await prompt(d, 'session-new', 'r1', 'Delegated task finished.');
  assert.deepEqual(d.lookup('session-new').root, limitedRoot);
  assert.equal(limited(d, 'session-new').intent.limits.timeMs, 600000);
});

test("T3 Code: a request continued after the user's answer in another native session reads the answer as the message last read", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  const asking = 'HURRY UP 1m 2m\nHURRY UP fix this soon';
  turn(store, { text: asking });
  await prompt(c, 'session-a', 'p1', asking);
  store.finish('run-1');
  store.providerThread({ id: 'pt-second', thread: 'thread-a', native: 'session-b', instance: 'second-instance' });
  store.run({ id: 'run-2', thread: 'thread-a', ordinal: 2, providerThread: 'pt-second', message: 'm-run-2' });
  store.message({ id: 'm-run-2', thread: 'thread-a', run: 'run-2', text: 'Not sure' });
  await prompt(c, 'session-b', 'p2', 'Not sure');
  store.finish('run-2');
  // T3 continues the request back in the first session; the user types the original text again while it runs.
  turn(store, {
    run: 'run-3',
    ordinal: 3,
    text: 'Continue.',
    createdBy: 'agent',
    creationSource: 'server',
    notification: { source: { kind: 'background_task' } }
  });
  await prompt(c, 'session-a', 'p3', 'Continue.');
  assert.equal(c.lookup('session-a').captureHash, hash('Not sure'));
  store.message({ id: 'm-new-answer', thread: 'thread-a', run: 'run-3', text: asking });
  await prompt(c, 'session-a', 'p3', asking);
  assert.equal(c.runtime.receipt(c.lookup('session-a').root).clarifications.length, 2);
});
test('T3 Code: an answer T3 delivers again in a run of its own in another native session keeps the limit it set', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 1m 2m\nHURRY UP fix this soon' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 1m 2m\nHURRY UP fix this soon');
  store.message({ id: 'm-answer', thread: 'thread-a', run: 'run-1', text: 'HURRY UP 5m' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 5m');
  const root = c.lookup('session-a').root;
  store.finish('run-1');
  // T3's steer follow-up (EffectWorker.ts) starts a new run with the answer's own message, on the saved selection.
  store.providerThread({ id: 'pt-second', thread: 'thread-a', native: 'session-b', instance: 'second-instance' });
  store.run({ id: 'run-2', thread: 'thread-a', ordinal: 2, providerThread: 'pt-second', message: 'm-answer' });
  store.db
    .prepare(
      `UPDATE orchestration_v2_projection_messages SET run_id = 'run-2', payload_json = json_set(payload_json, '$.runId', 'run-2') WHERE message_id = 'm-answer'`
    )
    .run();
  await prompt(c, 'session-b', 'p2', 'HURRY UP 5m');
  const b = c.lookup('session-b');
  assert.deepEqual([b.root, c.runtime.receipt(b.root).state?.intent.limits.timeMs], [root, 300000]);
});
test('T3 Code: a request is found however many runs T3 started to continue it', async t => {
  // 64 runs T3 started to continue the request (notices), then the user's answer to Hurry Up's question in the same session.
  const continued = async (c, store, rolling) => {
    const root = c.lookup('session-a').root;
    const notice = n =>
      turn(store, { run: `run-${n}`, ordinal: n, text: 'Continue', createdBy: 'agent', creationSource: 'server', notification: {} });
    const deliver = async n => {
      transaction(store, () => notice(n));
      await prompt(c, 'session-a', `p${n}`, 'Continue');
      assert.deepEqual(c.lookup('session-a').root, root);
      store.finish(`run-${n}`);
    };
    await deliver(2);
    // Replay the entire same-session history. For the session switch, seed only
    // the interior of the page, keeping the first continuation and both page edges live.
    if (rolling) {
      for (let n = 3; n < 63; n++) await deliver(n);
    } else {
      transaction(store, () => {
        for (let n = 3; n < 63; n++) {
          notice(n);
          store.finish(`run-${n}`);
        }
      });
    }
    for (const n of [63, 64, 65]) await deliver(n);
  };
  {
    const dir = temp(t),
      store = t3(dir),
      c = controller(dir, store);
    turn(store, { text: 'HURRY UP 1m 2m\nHURRY UP fix this soon' });
    await prompt(c, 'session-a', 'p1', 'HURRY UP 1m 2m\nHURRY UP fix this soon');
    const root = c.lookup('session-a').root;
    store.finish('run-1');
    await continued(c, store, true);
    turn(store, { run: 'run-66', ordinal: 66, text: 'HURRY UP 5m' });
    await prompt(c, 'session-a', 'p66', 'HURRY UP 5m');
    const b = c.lookup('session-a');
    assert.deepEqual(
      [b.root, c.runtime.receipt(b.root).state?.intent.limits.timeMs, c.runtime.receipt(root).clarifications.length],
      [root, 300000, 1]
    );
  }
  // The next one T3 runs in a new native session keeps the request's limit.
  {
    const dir = temp(t),
      store = t3(dir),
      c = controller(dir, store);
    const text = 'HURRY UP 5m\nShip it.';
    turn(store, { text });
    await prompt(c, 'session-a', 'p1', text);
    const root = c.lookup('session-a').root;
    store.finish('run-1');
    await continued(c, store, false);
    store.providerThread({ id: 'pt-b', thread: 'thread-a', native: 'session-b' });
    store.run({ id: 'run-66', thread: 'thread-a', ordinal: 66, providerThread: 'pt-b', message: 'notice-66' });
    store.message({
      id: 'notice-66',
      thread: 'thread-a',
      run: 'run-66',
      text: 'Continue',
      createdBy: 'agent',
      creationSource: 'server',
      notification: {}
    });
    await prompt(c, 'session-b', 'p66', 'Continue');
    const b = c.lookup('session-b');
    assert.deepEqual([b.root, c.runtime.receipt(b.root).state?.intent.limits.timeMs], [root, 300000]);
  }
});
test('T3 Code: a request is not taken for none when its thread is too long to read in the time the hook has left', t => {
  const dir = temp(t),
    store = t3(dir);
  transaction(store, () => {
    turn(store, { text: 'User request' });
    store.finish('run-1');
    for (let n = 2; n <= 201; n++) {
      turn(store, { run: `run-${n}`, ordinal: n * 11, text: 'Continue', createdBy: 'agent', creationSource: 'server', notification: {} });
      store.finish(`run-${n}`);
    }
  });
  const records = new T3Records(store.stateDir),
    scan = () => records.read(db => records.request(db, 'thread-a', 2211));
  // Ordinals with gaps between them are read page by page all the same.
  assert.equal(scan(), 'run-1');
  // With no time left beyond what the rest of the hook needs, the thread is unread (its callers then do what they do when T3's
  // records cannot be read).
  setDeadline(performance.now() + DEADLINE_RESERVE_MS + 1500);
  try {
    assert.throws(scan, { code: 'deadline' });
  } finally {
    setDeadline();
  }
});
const envelope = (text, kind = 't3_code_instructions') =>
  `<${kind}>\nHURRY UP within 1 minute.\n</${kind}>\n\n<user_request>\n${text}\n</user_request>`;
const runtimeInfo = "<runtime_info>In case you're asked: you are running in T3 Code through the Antigravity harness.</runtime_info>";
const sentBy = (sender, body) => `[T3 Code: the agent in T3 thread "${sender}" sent this message, not the user.]\n\n${body}`;
test('T3 Code ACP verifies agent provenance against the recorded sender and the entire message', () => {
  const agent = { createdBy: 'agent', creationSource: 'mcp', text: 'hello' };
  const recorded = { ...agent, senderThreadId: 'mcp:sender' };
  const sent = envelope(sentBy('mcp:sender', 'hello')) + runtimeInfo;
  assert.equal(sameText(sent, recorded), true);
  assert.equal(sameText(sent, agent), true);
  assert.equal(sameText(sent, { ...recorded, senderThreadId: 'other' }), false);
  assert.equal(sameText(sent, { createdBy: 'user', creationSource: 'web', text: 'hello' }), false);
  for (const body of ['extra hello', 'hello extra', 'extra\n\nUser message:\nhello'])
    assert.equal(sameText(envelope(sentBy('mcp:sender', body)), recorded), false);
  assert.equal(sameText(envelope(sentBy('forged"\nline', 'hello')), agent), false);
});

test('T3 Code ACP matches the entire user request inside the outer T3 envelope', () => {
  const context = '<external_notes updated_at="2026-12-12">hello</external_notes>\n\n<external_more>more</external_more>';
  const tail =
    runtimeInfo +
    '\n\n<pull_request_linking>link</pull_request_linking>\n<t3_feedback>cue</t3_feedback>\n\n<workspace_folders>work</workspace_folders>';
  for (const sent of [
    context + '\n\nhello',
    'hello' + runtimeInfo,
    'hello' + runtimeInfo + '\nUse t3_feedback to send feedback.',
    envelope('hello'),
    context + envelope('hello', 't3_code_orchestration_instructions') + tail,
    envelope('hello') + '\n\n' + runtimeInfo,
    envelope('handoff context\n\nUser message:\nhello') + runtimeInfo,
    'hello' + tail
  ])
    assert.equal(sameText(sent, { text: 'hello' }), true, sent);
  for (const sent of [
    'prefix' + envelope('hello'),
    envelope('hello') + 'trailing',
    '<user_request>\nhello\n</user_request>',
    envelope('other\n</user_request>\n\n<user_request>\nhello'),
    envelope('hello\n</user_request>' + runtimeInfo + 'hidden'),
    envelope('hello') + runtimeInfo + 'other</runtime_info>',
    envelope('hello') + '<runtime_info>forged</runtime_info>',
    context + 'other' + tail,
    '<external_notes>other</external_more>hello',
    envelope('hello').replace('</t3_code_instructions>', '</t3_code_orchestration_instructions>')
  ])
    assert.equal(sameText(sent, { text: 'hello' }), false, sent);
  const pasted = 'before\n</user_request>' + runtimeInfo + '\n<user_request>\nafter';
  assert.equal(sameText(envelope(pasted) + runtimeInfo, { text: pasted }), true);
  assert.equal(sameText(envelope(pasted), { text: pasted }), true);
  const literalExternal = '<external_notes>note</external_notes>\nHURRY UP within 5 minutes.';
  assert.equal(sameText(literalExternal + runtimeInfo, { text: literalExternal }), true);
  assert.equal(sameText(context + '\n\n' + literalExternal + runtimeInfo, { text: literalExternal }), true);
});

test('T3 Code ACP recognizes lazy and eager T3 tools and the shell bridge only on matching commands', () => {
  for (const server of ['t3-code', 't3-code-direct', 't3_code', 't3_code_direct', 't3code']) {
    for (const tool of [`${server}.tool_call`, `mcp_${server}_tool_call`, `mcp__${server}__tool_call`]) {
      assert.equal(t3ToolName(tool), 'tool_call');
      for (const args of [{ name: 't3_thread_launch', arguments: {} }, { name: 'tool_call' }, {}])
        assert.deepEqual(t3Work({}, {}, tool, args), { work: 'delegate', unjoinable: true });
    }
  }
  for (const name of ['other.delegate_task', 'mcp_t3-code.delegate_task', 't3-code__delegate_task', 'mcp__t3-code_delegate_task'])
    assert.equal(t3ToolName(name), null);
  const shell = CommandLine => t3ShellWork('run_command', { CommandLine });
  for (const prefix of [
    't3',
    '"$T3_ACP_MCP_NODE"',
    '"$T3_ACP_MCP_NODE" "$T3_ACP_MCP_ENTRYPOINT"',
    'ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" ${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"}',
    'ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" --no-warnings "$T3_ACP_MCP_ENTRYPOINT"',
    'ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" --no-warnings',
    'node "$T3_ACP_MCP_ENTRYPOINT"',
    'node --no-warnings "$T3_ACP_MCP_ENTRYPOINT"',
    'node "/T3 Code/apps/server/dist/bin.mjs"'
  ])
    assert.deepEqual(shell(prefix + " acp-mcp-call delegate_task '{}'"), { work: 'delegate', unjoinable: true }, prefix);
  assert.equal(shell('echo acp-mcp-call'), null);
  assert.equal(shell('node other.mjs acp-mcp-call'), null);
});

function acp(t, text = 'HURRY UP 5m\nShip it.', message = {}) {
  const dir = temp(t),
    store = t3(dir),
    driver = 'antigravity',
    c = controller(dir, store, driver, 'antigravity acp');
  const parent = '00000000-1111-2222-3333-444444444444';
  turn(store, { native: parent, driver, text, ...message });
  const send = (conversationId, event) =>
    antigravity(c, {
      conversationId,
      workspacePaths: [dir],
      transcriptPath: join(dir, conversationId),
      artifactDirectoryPath: '/home/.gemini/antigravity-acp/brain/session',
      ...event
    });
  const input = (step_index, body) => ({
    step_index,
    type: 'USER_INPUT',
    source: 'USER_EXPLICIT',
    content: `<USER_REQUEST>\n${envelope(body)}${runtimeInfo}\n</USER_REQUEST>`
  });
  const start = (body = text, step_index = 0, session = parent) => {
    writeFileSync(join(dir, session), JSON.stringify(input(step_index, body)));
    return send(session, { hook_event_name: 'PreInvocation', invocationNum: 0, initialNumSteps: step_index + 1 });
  };
  const invoke = (invocationNum, initialNumSteps, ...rows) => {
    for (const row of rows) appendFileSync(join(dir, parent), '\n' + JSON.stringify(row));
    return send(parent, { hook_event_name: 'PreInvocation', invocationNum, initialNumSteps });
  };
  const wake = (...args) => invoke(0, ...args);
  const call = (name, args, session = parent) =>
    send(session, { hook_event_name: 'PreToolUse', stepIdx: nextCall(), toolCall: { name, args } });
  return { dir, store, c, parent, send, start, call, input, invoke, wake, notes: () => c.bindings.read(pendingKey(dir)) ?? [] };
}

const planner = step_index => ({ step_index, source: 'MODEL', type: 'PLANNER_RESPONSE' });
const background = step_index => ({ step_index, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'Command finished' });
const notice = { createdBy: 'agent', creationSource: 'server', notification: {}, text: 'Command finished' };

test('T3 provider aliases select the exact running row even after pending and canonical rows', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store, 'antigravity'),
    provider = { thread: 'thread-a', native: 'session-a', driver: 'antigravity' },
    text = 'Hurry up 5m';
  store.providerThread({ ...provider, id: 'provider-thread:provider:antigravity:native-thread:pending%3Asession-a', instance: 'old' });
  store.providerThread({ ...provider, id: 'provider-thread:provider:antigravity:native-thread:session-a', instance: 'current' });
  turn(store, { ...provider, text, instance: 'current' });
  const read = () => t3Turn(c, { session_id: provider.native, prompt: text }, provider.native, { wake: true });
  const result = await read();
  assert.equal(result.kind, 'user');
  assert.equal(result.t3.instance, 'current');
  const binding = c.receive(provider.native, 'turn', text, result);
  assert.deepEqual(t3Work(c, binding, 'mcp__t3-code__delegate_task', {}), { work: 'delegate' });

  store.providerThread({ ...provider, id: 'different-session', native: 'elsewhere' });
  store.restart({ run: 'run-1', providerThread: 'different-session', message: 'm-run-1' });
  assert.deepEqual(await read(), { issue: T3_ISSUES.records });
  assert.deepEqual(t3Work(c, binding, 'mcp__t3-code__delegate_task', {}), { work: 'delegate', unjoinable: true, issue: T3_ISSUES.stale });
});

test('T3 provider switches refuse delegation from a stale instance before recording a note', async t => {
  const { store, parent, start, call, notes } = acp(t);
  await start();
  store.providerThread({ id: 'other', thread: 'thread-a', native: parent, driver: 'antigravity', instance: 'other' });
  store.restart({ run: 'run-1', providerThread: 'other', message: 'm-run-1' });
  assert.equal((await call('mcp_t3-code_delegate_task', { task: 'Review' })).decision, 'deny');
  assert.deepEqual(notes(), []);
});

test('T3 provider switches update the same run on a native wake and on the next turn', async t => {
  const { store, c, parent, start, wake, input, call, notes } = acp(t);
  await start();
  const first = c.lookup(parent);
  store.providerThread({ id: 'other', thread: 'thread-a', native: parent, driver: 'antigravity', instance: 'other' });
  store.restart({ run: 'run-1', providerThread: 'other', message: 'm-run-1' });
  await wake(1);
  const moved = c.lookup(parent, first.turn);
  assert.deepEqual(moved, { ...first, epoch: first.epoch + 1, t3: { ...first.t3, instance: 'other' } });
  assert.equal(c.finish(first, 'old-provider').stale, true);
  assert.equal(c.active(moved), true);
  assert.deepEqual(c.t3Root('thread-a', 'run-1'), moved);
  assert.deepEqual(await call('mcp_t3-code_delegate_task', { task: 'Review', target: { providerInstanceId: 'other' } }), {});
  assert.equal(notes()[0].instance, 'other');
  store.restart({ run: 'run-1', providerThread: 'pt-thread-a', message: 'm-run-1' });
  await wake(3, input(2, 'Continue'));
  assert.deepEqual(c.lookup(parent, '2').t3, first.t3);
  assert.deepEqual(c.lookup(parent).root, first.root);
});

test('T3 provider switches on a same-turn clarification keep the answer and live instance', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    text = 'HURRY UP 1m 2m',
    answer = 'HURRY UP 15m';
  turn(store, { text });
  await prompt(c, 'session-a', 'p1', text);
  store.providerThread({ id: 'other', thread: 'thread-a', native: 'session-a', instance: 'other' });
  store.message({ id: 'm-steer', thread: 'thread-a', run: 'run-1', text: answer });
  store.restart({ run: 'run-1', providerThread: 'other', message: 'm-steer' });
  await prompt(c, 'session-a', 'p1', answer);
  assert.equal(limited(c, 'session-a').intent.limits.timeMs, 900000);
  assert.equal(c.lookup('session-a', 'p1').t3.instance, 'other');
});

for (const [scenario, alias, instance, native, remaining] of [
  ['completed first run with a stale alias', 'old', 'antigravity', 'helper', 0],
  ['wrong provider instance', 'antigravity', 'other', 'helper', 1],
  ['unmatched provider row', 'antigravity', 'antigravity', 'elsewhere', 1]
]) {
  test(`T3 pending notes match the helper's first run: ${scenario}`, async t => {
    const { dir, store, c, parent, start, call, notes } = acp(t),
      child = 'helper',
      task = 'Review',
      driver = 'antigravity';
    await start();
    await call('mcp_t3-code_delegate_task', { task });
    const server = c.t3Found;
    c.t3Found = { unknown: true };
    assert.equal((await start(task, 0, child)).terminationBehavior, 'terminate');
    assert.equal(c.lookup(child), null);
    // An old installation may already have published a note-based binding.
    c.attach(c.lookup(parent), child, '0', { t3: { thread: null, instance: driver, task: hash(task), cwd: dir } });
    assert.equal(notes().length, 1);
    c.t3Found = server;
    store.subagent({ id: 'sub', parent: 'thread-a', run: 'run-1', child, instance: driver });
    store.providerThread({ id: 'pending', thread: child, native: child, driver, instance: alias });
    turn(store, {
      thread: child,
      native,
      driver,
      instance,
      run: 'child-run',
      text: task,
      createdBy: 'agent',
      creationSource: 'mcp',
      senderThreadId: 'thread-a'
    });
    store.finish('child-run');
    await call('read_file', {}, child);
    assert.equal(notes().length, remaining);
  });
}

test('T3 provider aliases cannot hide a conflicting thread beyond the first two matches', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'hello' });
  store.providerThread({ id: 'alias', thread: 'thread-a', native: 'session-a' });
  store.providerThread({ id: 'conflict', thread: 'thread-b', native: 'session-a' });
  assert.deepEqual(await t3Turn(c, { session_id: 'session-a', prompt: 'hello' }, 'session-a', { wake: true }), {
    issue: T3_ISSUES.records
  });
});

test('Inactive host issue in Antigravity only refuses session commands until the fully idle Stop', async t => {
  const { c, parent, start, send, call } = acp(t, 'Use hurry up for 4 hours to refactor the parser.');
  c.t3Found = { unknown: true };
  assert.deepEqual(await start(), {});
  const binding = c.lookup(parent);
  assert.equal(c.tracking(binding), false);
  assert.deepEqual(await call('view_file', {}), {});
  const shell = CommandLine => call('run_command', { CommandLine }).catch(error => agyFailure({ hook_event_name: 'PreToolUse' }, error));
  assert.deepEqual(await shell('echo hurry-up arm --cap 4h'), {});
  await send(parent, { hook_event_name: 'Stop', fullyIdle: false });
  for (const args of ['arm --cap 4h', 'status --current', 'clock'])
    assert.deepEqual(await shell(`hurry-up ${args}`), {
      decision: 'deny',
      reason: `HURRYUP: This request could not be verified. ${T3_ISSUES.server}`
    });
  assert.equal(limited(c, parent), null);
  assert.equal(c.t3Run('thread-a', 'run-1'), null);
  await send(parent, { hook_event_name: 'Stop', fullyIdle: true });
  assert.deepEqual(await shell('hurry-up arm --cap 4h'), {});
});

test('Inactive host issue in Claude stays with the current root, never helpers, superseded turns or disabled paths', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store),
    arm = turn => tool(c, 'session-a', turn, 'Bash', { command: 'hurry-up arm --cap 4h' });
  turn(store, { text: 'different text' });
  assert.deepEqual(await prompt(c, 'session-a', 'first', 'ordinary work'), {});
  assert.equal(c.t3Run('thread-a', 'run-1'), null);
  assert.deepEqual(await tool(c, 'session-a', 'first', 'Bash', { command: 'pwd' }), {
    hookSpecificOutput: { hookEventName: 'PreToolUse' }
  });
  const child = c.attach(c.lookup('session-a'), 'child');
  await assert.rejects(c.command(child, 'Bash', { command: 'hurry-up clock' }), { code: 'command-root' });
  await assert.rejects(arm('first'), { message: `This request could not be verified. ${T3_ISSUES.message}` });
  c.continueRoot('other', 'next', c.lookup('session-a'), { thread: 'thread-a', request: 'run-1', run: 'run-2' });
  assert.equal(c.t3Root('thread-a', 'run-1'), null);
  await prompt(c, 'session-a', 'second', 'different text');
  await assert.rejects(arm('first'), { code: 'command-root' });
  assert.ok(c.tracking(c.lookup('session-a')));
  mkdirSync(process.env.HURRY_UP_CONFIG_HOME, { recursive: true });
  writeFileSync(join(process.env.HURRY_UP_CONFIG_HOME, 'config.json'), JSON.stringify({ disabledPaths: [dir] }));
  c.receive('disabled', 'turn', 'ordinary work', { cwd: dir, issue: T3_ISSUES.records });
  await assert.rejects(tool(c, 'disabled', 'turn', 'Bash', { command: 'hurry-up clock' }), { code: 'command-root' });
});

test('Inactive host issue preserves the untested version in the session command refusal', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store, 'claude', undefined, 'node /src/t3code/apps/server/dist/bin.mjs');
  turn(store, { text: 'different text' });
  await prompt(c, 'session-a', 'first', 'ordinary work');
  const receipt = c.runtime.receipt(c.lookup('session-a').root);
  assert.match(receipt.hostNote, /^this T3 Code build/);
  await assert.rejects(tool(c, 'session-a', 'first', 'Bash', { command: 'hurry-up clock' }), {
    code: 'command-host',
    message: `Hurry Up has not been tested with ${receipt.hostNote}. This request could not be verified. ${T3_ISSUES.message}`
  });
});

test('Cursor session commands from an earlier generation never report the new host issue', async t => {
  const dir = temp(t),
    c = controller(dir, t3(dir), 'cursor');
  const send = (generation_id, hook_event_name, fields) =>
    grok(c, { conversation_id: 'session', generation_id, hook_event_name, ...fields });
  for (const id of ['first', 'next']) await send(id, 'beforeSubmitPrompt', { prompt: 'ordinary work' });
  const command = 'hurry-up clock';
  for (const [event, fields] of [
    ['beforeShellExecution', { command }],
    ['preToolUse', { tool_name: 'Shell', tool_use_id: 'call', tool_input: { command } }]
  ]) {
    await assert.rejects(send('first', event, fields), { code: 'command-root' });
    await assert.rejects(send('next', event, fields), { code: 'command-host' });
    await assert.rejects(send(undefined, event, fields), { code: 'command-host' });
  }
});

test('Inactive host issue in Grok reaches PreToolUse and expires on Stop', async t => {
  const dir = temp(t),
    c = controller(dir, t3(dir), 'grok'),
    send = (hookEventName, extra) => grok(c, { hookEventName, sessionId: 'session', promptId: 'turn', ...extra }),
    arm = () => send('PreToolUse', { toolName: 'Bash', toolUseId: 'call', toolInput: { command: 'hurry-up arm --cap 4h' } });
  assert.deepEqual(await send('UserPromptSubmit', { prompt: 'ordinary work' }), {});
  await assert.rejects(arm(), { message: `This request could not be verified. ${T3_ISSUES.host('grok')}` });
  await send('Stop', { reason: 'end_turn' });
  await assert.rejects(arm(), { code: 'command-root' });
});

test('Antigravity ACP keeps an agent-launched request across queued completions and both background wake timings', async t => {
  const task = 'HURRY UP 5m\nReview the changes.';
  const { store, c, parent, start, input, wake, invoke } = acp(t, task, {
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-z'
  });
  assert.deepEqual(await start(sentBy('thread-z', task)), {});
  const first = c.lookup(parent);
  assert.equal(first.t3.run, 'run-1');
  assert.equal(limited(c, parent), null);
  for (const [ordinal, step] of [
    [2, 7],
    [3, 67]
  ]) {
    store.finish(`run-${ordinal - 1}`);
    turn(store, { run: `run-${ordinal}`, ordinal, createdBy: 'agent', creationSource: 'server', delegatedCompletion: {}, text: 'result' });
    await wake(step + 1, planner(step - 1), input(step, 'result'));
  }
  const third = c.lookup(parent);
  assert.deepEqual([third.root, third.turn, third.t3.run], [first.root, '67', 'run-3']);
  await invoke(1, 68, input(74, 'result'), input(82, 'result'));
  await invoke(2, 68, planner(83), planner(89));
  store.finish('run-3');
  assert.deepEqual(await wake(91, background(90)), {});
  assert.deepEqual(c.lookup(parent), third);
  assert.equal(c.lookup(parent, '82'), null);
  turn(store, { run: 'run-4', ordinal: 4, ...notice });
  store.finish('run-4');
  turn(store, { run: 'run-5', ordinal: 5, ...notice });
  // The second notification has not yet been appended at PreInvocation.
  assert.deepEqual(await wake(94, planner(93)), {});
  const fifth = c.lookup(parent);
  assert.deepEqual(fifth, { ...third, t3: { ...third.t3, run: 'run-5' } });
  assert.deepEqual(c.t3Root('thread-a', 'run-1'), fifth);
  assert.deepEqual(c.t3Run('thread-a', 'run-5'), fifth);
  assert.equal(c.lookup(parent, '82'), null);
});

test('Antigravity ACP revives a finished same-turn limit even before T3 records the wake', async t => {
  const { store, c, parent, start, send, input, wake, call } = acp(t);
  await start();
  const first = c.lookup(parent),
    receipt = c.runtime.receipt(first.root);
  const finish = () => send(parent, { hook_event_name: 'Stop', fullyIdle: true });
  await finish();
  assert.equal(c.active(first), false);
  // Before the notification is appended, even the invocation counters can repeat across Stop.
  c.runtime.now = () => ({ wall: 151000, mono: 151000, boot: 'boot' });
  const reminder = (await wake(1)).injectSteps[0].ephemeralMessage;
  assert.match(reminder, /Active limit: 5m/);
  assert.match(reminder, /The limit is close/);
  assert.equal(c.active(first), true);
  await finish();
  store.finish('run-1');
  c.runtime.now = () => ({ wall: 302000, mono: 302000, boot: 'boot' });
  const out = await wake(5, background(1), input(2, 'cancel hurry up'), planner(3), background(4));
  assert.match(out.injectSteps[0].ephemeralMessage, /reached or exceeded/);
  assert.doesNotMatch(out.injectSteps[0].ephemeralMessage, /could not match|withdrawn/);
  assert.deepEqual(c.lookup(parent), { ...first, epoch: 2, controlGeneration: 1 });
  assert.equal(c.lookup(parent, '2'), null);
  const after = c.runtime.receipt(first.root);
  assert.deepEqual([after.binding, after.received, after.state.intent], [receipt.binding, receipt.received, receipt.state.intent]);
  assert.equal(after.state.people[first.agent].epoch, 2);
  assert.equal(after.state.triggered, true);
  assert.equal((await call('invoke_subagent', {})).decision, 'deny');
});

test('Antigravity ACP verifies a queued clarification even when a model response follows the answer', async t => {
  const { c, parent, store, start, invoke, wake, input } = acp(t, 'HURRY UP 1m 2m\nHurry up!');
  await start();
  const { root } = c.lookup(parent);
  assert.equal(c.runtime.receipt(root).awaiting, true);
  const text = 'HURRY UP 4m';
  store.message({ id: 'answer', thread: 'thread-a', run: 'run-1', text });
  await invoke(1, 1, planner(1), input(2, text));
  await wake(4, planner(3));
  const receipt = c.runtime.receipt(root);
  assert.equal(receipt.awaiting, false);
  assert.equal(receipt.clarifications.length, 1);
  assert.equal(receipt.state.intent.limits.timeMs, 240000);
  assert.deepEqual(c.lookup(parent).root, root);
});

test('Antigravity ACP verifies a queued withdrawal on a new run even when a model response follows it', async t => {
  const { c, parent, store, start, invoke, wake, input } = acp(t, 'Hurry up 10m');
  await start();
  const { root } = c.lookup(parent);
  assert.equal(limited(c, parent).intent.limits.timeMs, 600000);
  const text = 'cancel hurry up';
  store.finish('run-1');
  turn(store, { run: 'run-2', ordinal: 2, text });
  await invoke(1, 1, planner(1), input(2, text));
  await wake(4, planner(3));
  assert.equal(c.runtime.receipt(root).closed?.reason, 'user-withdrawn');
  assert.deepEqual(c.lookup(parent).root, root);
  assert.equal(c.active(c.lookup(parent)), false);
});

test('Antigravity ACP accepts fresh answers, withdrawal and a new request after native wakes', async t => {
  const { c, parent, store, start, wake, input } = acp(t, 'HURRY UP 1m 2m\nHurry up!');
  await start();
  const first = c.lookup(parent);
  await wake(4, input(2, 'HURRY UP 9m'), planner(3));
  assert.deepEqual(c.lookup(parent), first);
  assert.ok(c.question(first));
  const fresh = (ordinal, step, text) => {
    store.finish(`run-${ordinal - 1}`);
    turn(store, { run: `run-${ordinal}`, ordinal, text });
    return wake(step + 1, planner(step - 1), input(step, text));
  };
  await fresh(2, 6, 'HURRY UP 4m');
  assert.equal(limited(c, parent).intent.limits.timeMs, 240000);
  await fresh(3, 9, 'cancel hurry up');
  assert.equal(c.runtime.receipt(first.root).closed.reason, 'user-withdrawn');
  await fresh(4, 12, 'Hurry up 8m');
  assert.equal(c.lookup(parent).root.turn, '12');
  assert.equal(limited(c, parent).intent.limits.timeMs, 480000);
});

test('Antigravity ACP leaves an old conflicting binding intact on wake and accepts the next fresh message', async t => {
  const { store, c, parent, start, wake, input } = acp(t, 'ordinary request');
  await start();
  const first = c.lookup(parent);
  const stray = c.receive(parent, '82', 'result', { issue: 'unverified' });
  store.finish('run-1');
  turn(store, { run: 'run-2', ordinal: 2, ...notice });
  assert.deepEqual(await wake(94, input(82, 'result'), planner(93)), {});
  assert.deepEqual(c.lookup(parent, '82'), stray);
  assert.deepEqual(c.t3Root('thread-a', 'run-1'), first);
  store.finish('run-2');
  turn(store, { run: 'run-3', ordinal: 3, text: 'Hurry up 3m' });
  await wake(103, input(102, 'Hurry up 3m'));
  assert.equal(c.lookup(parent).root.turn, '102');
  assert.equal(limited(c, parent).intent.limits.timeMs, 180000);
});

test('A native turn can advance its T3 run but cannot change ownership or captured text', async t => {
  const { c, parent, start } = acp(t);
  await start();
  const first = c.lookup(parent);
  const next = { ...first, t3: { ...first.t3, run: 'run-2' } };
  for (const change of [
    { root: { ...first.root, turn: 'other' } },
    { agent: 'other' },
    { parent: 'other' },
    { session: 'other' },
    { turn: 'other' },
    { captureHash: 'other' },
    { t3: { ...next.t3, request: 'other' } }
  ])
    assert.throws(
      () => c.setBinding(parent, first.turn, { ...next, ...change }),
      /A native session\/turn was attached to a different root\./
    );
  c.finish(first, 'done');
  next.epoch = first.epoch + 1;
  assert.deepEqual(c.continueRoot(parent, first.turn, first, next.t3), next);
  assert.deepEqual(c.lookup(parent, first.turn), next);
  assert.equal(c.active(next), true);
});

test('Antigravity ACP keeps the T3 user limit on native helper wake, continuation, and unreadable records', async t => {
  const { dir, store, c, parent, send, start } = acp(t);
  assert.match((await start()).injectSteps[0].ephemeralMessage, /Active limit: 5m/);
  const root = c.lookup(parent).root;
  assert.equal(c.lookup(parent).t3.run, 'run-1');
  writeFileSync(
    join(dir, 'helper'),
    JSON.stringify({
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      step_index: 0,
      content: `The following is a <SYSTEM_MESSAGE> from sender=${parent}`
    })
  );
  await send('helper', { hook_event_name: 'PreInvocation', invocationNum: 0 });
  assert.equal(c.lookup('helper').parent, parent);
  await send(parent, { hook_event_name: 'Stop', fullyIdle: false });
  const server = c.t3Found;
  c.t3Found = { unknown: true };
  assert.ok(!(await start()).injectSteps[0].ephemeralMessage.includes(T3_KEPT));
  assert.ok((await start('unknown', 2)).injectSteps[0].ephemeralMessage.startsWith(T3_KEPT));
  c.t3Found = server;
  store.finish('run-1');
  turn(store, { run: 'next', ordinal: 2, createdBy: 'agent', creationSource: 'server', delegatedCompletion: {}, text: 'result' });
  await start('result', 4);
  assert.deepEqual(c.lookup(parent).root, root);
  assert.equal(c.lookup(parent).t3.run, 'next');
  assert.equal(limited(c, parent).intent.limits.timeMs, 300000);
});

test('Antigravity ACP answers a pending T3 question on a steer and ignores the replaced session’s Stop', async t => {
  const { store, c, parent, send, start } = acp(t, 'HURRY UP 1m 2m\nHURRY UP fix this soon');
  await start();
  const old = c.lookup(parent);
  assert.ok(c.question(old));
  store.message({ id: 'steer', thread: 'thread-a', run: 'run-1', text: 'HURRY UP 4m' });
  await start('HURRY UP 4m', 2);
  assert.equal(limited(c, parent).intent.limits.timeMs, 240000);
  store.providerThread({ id: 'second', thread: 'thread-a', native: 'new', driver: 'antigravity' });
  store.restart({ run: 'run-1', providerThread: 'second', message: 'steer' });
  await start('HURRY UP 4m', 0, 'new');
  assert.deepEqual(c.lookup('new').root, old.root);
  assert.ok(c.replaced(c.lookup(parent)));
  await send(parent, { hook_event_name: 'Stop', fullyIdle: true });
  assert.ok(c.active(c.lookup('new')));
});

test('Antigravity ACP enforces T3 delegation, reconciles helper notes and stops an uncertain helper before inference', async t => {
  const { store, c, parent, start, call, notes } = acp(t);
  await start();
  const lazy = (ToolName, Arguments) => call('call_mcp_tool', { ServerName: 't3-code', ToolName, Arguments });
  const other = { task: 'Work', target: { providerInstanceId: 'different' } };
  for (const result of [
    await lazy('delegate_task', other),
    await lazy('tool_call', { name: 'delegate_task', arguments: other }),
    await lazy(undefined, {}),
    await lazy(123, {}),
    await lazy('', {}),
    await call('mcp_t3-code_delegate_task', other),
    await call('run_command', { CommandLine: 't3 acp-mcp-call delegate_task' })
  ])
    assert.equal(result.decision, 'deny');
  assert.deepEqual(notes(), []);
  assert.match((await lazy('delegate_task', { task: 'work', isolation: 'worktree' })).reason, /worktree/);
  for (const delayed of [false, true]) {
    const task = 'Review ' + delayed,
      child = 'child-' + delayed;
    const allowed = delayed
      ? await lazy('tool_call', { name: 'delegate_task', arguments: { task } })
      : await call('mcp_t3-code-direct_delegate_task', { task, target: { driverKind: 'antigravity' } });
    assert.deepEqual(allowed, {});
    assert.equal(notes()[0].text, task);
    if (delayed) {
      const server = c.t3Found;
      c.t3Found = { unknown: true };
      assert.deepEqual(await start('unrelated', 0, 'unsure'), {
        terminationBehavior: 'terminate',
        injectSteps: [{ ephemeralMessage: 'HURRYUP: ' + T3_ISSUES.unsure }]
      });
      assert.equal((await start(task, 0, child)).terminationBehavior, 'terminate');
      assert.equal(c.lookup(child), null);
      assert.equal(notes().length, 1);
      c.t3Found = server;
    }
    store.subagent({ id: 'sub-' + child, parent: 'thread-a', run: 'run-1', child, instance: 'antigravity' });
    turn(store, {
      thread: child,
      native: child,
      driver: 'antigravity',
      run: 'run-' + child,
      text: task,
      createdBy: 'agent',
      creationSource: 'mcp',
      senderThreadId: 'thread-a'
    });
    if (delayed) {
      store.providerThread({ id: 'child-alias', thread: child, native: child, driver: 'antigravity' });
      await start(task, 0, child);
      await call('read_file', {}, child);
    } else await start(task, 0, child);
    assert.equal(c.lookup(child).parent, parent);
    assert.deepEqual(notes(), []);
    assert.equal((await call('mcp_t3-code_delegate_task', { task }, child)).decision, 'deny');
  }
});

test('Antigravity ACP root Stop keeps native descendants of running T3 helpers active until the T3 helper finishes', async t => {
  const { dir, store, c, parent, send, start, call } = acp(t);
  await start();
  const child = '11111111-2222-3333-4444-555555555555',
    grandchild = '66666666-7777-8888-9999-aaaaaaaaaaaa';
  assert.deepEqual(await call('mcp_t3-code_delegate_task', { task: 'Delegate work' }), {});
  store.subagent({ id: 'sub-child', parent: 'thread-a', run: 'run-1', child, instance: 'antigravity' });
  turn(store, {
    thread: child,
    native: child,
    driver: 'antigravity',
    run: 'run-child',
    text: 'Delegate work',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  await start('Delegate work', 0, child);
  writeFileSync(
    join(dir, grandchild),
    JSON.stringify({
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      step_index: 0,
      content: `The following is a <SYSTEM_MESSAGE> from sender=${child}`
    })
  );
  await send(grandchild, { hook_event_name: 'PreInvocation', invocationNum: 0 });
  assert.equal(c.lookup(grandchild).parent, child);
  // Root finishes its own turn while the T3 helper and its native helper are still running.
  await send(parent, { hook_event_name: 'Stop', fullyIdle: true });
  assert.equal(c.active(c.lookup(child)), true);
  assert.equal(c.active(c.lookup(grandchild)), true);
  // Once the T3 helper finishes its turn, its own native descendant ends with it.
  await send(child, { hook_event_name: 'Stop', fullyIdle: true });
  assert.equal(c.active(c.lookup(child)), false);
  assert.equal(c.active(c.lookup(grandchild)), false);
});

test('T3 standalone accepts only worker processes of the recorded t3 executable between agy and t3 serve', t => {
  const home = temp(t),
    stateDir = join(home, '.t3', 'userdata'),
    comm = '/home/user/.t3/runtime/versions/0.1.16/t3';
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'server-runtime.json'), JSON.stringify({ version: 1, pid: 426423 }));
  const rows = {
    437411: { ppid: 426443, comm: '/bin/agy', args: 'agy acp' },
    426443: { ppid: 426423, comm, args: 't3 worker' },
    426423: { ppid: 426406, comm, args: 't3 serve' }
  };
  const detect = () => t3Server('antigravity', 437411, { home, env: {}, row: pid => rows[pid], platform: 'linux' });
  assert.deepEqual(detect(), {
    pid: 426423,
    stateDir,
    args: 'agy acp',
    serverArgs: 't3 serve',
    serverComm: comm,
    serverVersion: undefined
  });
  for (const exe of ['/bin/bash', '/bin/sh', '/bin/zsh', '/some/other/t3', '/bin/node', '/bin/terminal']) {
    rows[426443] = { ppid: 426423, comm: exe, args: exe };
    assert.equal(detect(), null, exe);
  }
});

test('T3 CRLF handoff matches the whole recorded message through ACP wrappers', async t => {
  const text = 'Check the parser.\nList the files.';
  const handoff = 'Please use HURRY-UP 5 hours.\n\nUser message:\n' + text;
  const sent = (envelope(handoff) + runtimeInfo).replaceAll('\n', '\r\n');
  assert.equal(sameText(sent, { text }), true);
  assert.equal(sameText(handoff, { text: text.replace('\n', '\r\n') }), true);
  assert.equal(sameText(sent, { text: 'List the files.' }), false);
  assert.deepEqual(await acp(t, text).start(handoff.replaceAll('\n', '\r\n')), {});
});

test('T3 unmatched handoff refuses only the affected turn and never asks a fake question', async t => {
  const { c, parent, start, store, call } = acp(t, 'ordinary request');
  const refused = await start('HURRY UP 5m\n\nUser message:\nwrong text');
  assert.match(refused.injectSteps[0].ephemeralMessage, /could not match this message/);
  assert.doesNotMatch(refused.injectSteps[0].ephemeralMessage, /Waiting for the user|Ask exactly|Active limit/);
  assert.equal(c.runtime.receipt(c.lookup(parent).root).awaiting, false);
  assert.equal((await call('view_file', {})).decision, 'deny');
  store.finish('run-1');
  turn(store, { run: 'next', ordinal: 2, text: 'ordinary follow-up' });
  assert.deepEqual(await start('ordinary follow-up', 2), {});
  assert.deepEqual(await call('view_file', {}), {});
});

test('T3 verification refusal on missing records does not become a limit across lookup failures or sessions', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  const server = c.t3Found;
  c.t3Found = { unknown: true };
  for (const id of ['p1', 'p2']) {
    const out = (await prompt(c, 'session-a', id, 'HURRY UP 1m 2m\nHurry up!')).hookSpecificOutput.additionalContext;
    assert.match(out, /cannot find T3 Code's records/);
    assert.doesNotMatch(out, /Waiting for the user|Ask exactly/);
    assert.equal(c.limiting('session-a'), false);
    const denied = (await tool(c, 'session-a', id, 'Bash')).hookSpecificOutput;
    assert.equal(denied.permissionDecision, 'deny');
    assert.doesNotMatch(denied.permissionDecisionReason, /Ask exactly/);
  }
  assert.deepEqual(await prompt(c, 'session-a', 'plain', 'ordinary work'), {});
  c.t3Found = server;
  turn(store, { text: 'ordinary work' });
  await prompt(c, 'session-a', 'bad', 'Hurry up 5m');
  store.providerThread({ id: 'second', thread: 'thread-a', native: 'new' });
  store.restart({ run: 'run-1', providerThread: 'second', message: 'm-run-1' });
  assert.deepEqual(await prompt(c, 'new', 'valid', 'ordinary work'), {});
  assert.equal(limited(c, 'new'), null);
});

test('T3 verified human withdrawal closes an active run in the current turn, another turn or a restarted session', async t => {
  for (const id of ['p1', 'p2', 'restart']) {
    const dir = temp(t),
      store = t3(dir),
      c = controller(dir, store);
    turn(store, { text: 'Hurry up 5m' });
    await prompt(c, 'session-a', 'p1', 'Hurry up 5m');
    const root = c.lookup('session-a').root;
    const text = id === 'p1' ? 'no limit' : 'cancel hurry up';
    await prompt(c, 'session-a', 'p1', text);
    assert.equal(c.runtime.receipt(root).closed, undefined, 'unverified steer');
    store.message({ id: 'withdraw', thread: 'thread-a', run: 'run-1', text });
    const session = id === 'restart' ? 'new' : 'session-a';
    if (id === 'restart') {
      store.providerThread({ id: 'second', thread: 'thread-a', native: session });
      store.restart({ run: 'run-1', providerThread: 'second', message: 'withdraw' });
    }
    const out = await prompt(c, session, id, text);
    assert.match(out.hookSpecificOutput.additionalContext, /withdrawn/);
    assert.deepEqual(c.lookup(session).root, root);
    assert.equal(c.runtime.receipt(root).closed?.reason, 'user-withdrawn');
    assert.equal(c.runtime.receipt(root).closed.turn, 't3:withdraw');
    assert.equal(c.active(c.lookup(session)), false);
  }
});

for (const [label, by, from, metadata, fields] of [
  ['usage recovery', 'agent', 'server', { usageLimitContinuationOfRunId: 'result' }, { id: 'limit-resume:recovery' }],
  ['manual recovery', 'user', 'web', { manualContinuationOfRunId: 'result' }, { notification: { source: { kind: 'system' } } }],
  ['restart', 'agent', 'server', { restartContinuationOfRunId: 'result' }, { notification: { source: { kind: 'system' } } }]
])
  test('T3 routes ' + label + ' through a delayed result to the original request and delegates there', async t => {
    const dir = temp(t),
      db = t3(dir),
      c = controller(dir, db);
    turn(db, { text: 'HURRY UP 10m' });
    await prompt(c, 'session-a', 'p1', 'HURRY UP 10m');
    const root = c.lookup('session-a').root;
    db.finish('run-1');
    turn(db, { run: 'other', ordinal: 2, text: 'HURRY UP 1m' });
    await prompt(c, 'session-a', 'p2', 'HURRY UP 1m');
    db.finish('other');
    turn(db, {
      run: 'result',
      ordinal: 3,
      createdBy: 'agent',
      creationSource: 'server',
      delegatedCompletion: { parentRunId: 'run-1' },
      text: 'result'
    });
    db.finish('result');
    turn(db, { run: 'third', ordinal: 4, text: 'new request' });
    db.finish('third');
    db.providerThread({ id: 'fresh', thread: 'thread-a', native: 'fresh' });
    db.run({ id: 'resume', thread: 'thread-a', providerThread: 'fresh', ordinal: 5, message: fields.id ?? 'resume-message', metadata });
    db.message({
      run: 'resume',
      thread: 'thread-a',
      id: 'resume-message',
      text: 'Continue',
      createdBy: by,
      creationSource: from,
      ...fields
    });
    await prompt(c, 'fresh', 'p3', 'Continue');
    const b = c.lookup('fresh');
    assert.deepEqual(b.root, root);
    assert.deepEqual(t3Work(c, b, 'mcp__t3-code__delegate_task', {}), { work: 'delegate' });
    db.subagent({ id: 'task', parent: 'thread-a', child: 'worker', run: 'resume' });
    turn(db, {
      run: 'work',
      thread: 'worker',
      native: 'worker',
      text: 'Review',
      createdBy: 'agent',
      creationSource: 'mcp',
      senderThreadId: 'thread-a'
    });
    await prompt(c, 'worker', 'q', 'Review');
    assert.deepEqual(c.lookup('worker').root, root);
  });
test('T3 rejects missing, foreign and forward or cyclic predecessor links', async t => {
  const dir = temp(t),
    db = t3(dir),
    c = controller(dir, db);
  turn(db, { thread: 'other', run: 'foreign', native: 'other', text: 'HURRY UP 1m' });
  turn(db, { text: 'HURRY UP 10m' });
  db.finish('run-1');
  for (const [i, link] of ['missing', 'foreign', 'third', 'fourth'].entries()) {
    const run = ['second', 'third', 'fourth', 'fifth'][i];
    turn(db, {
      run,
      ordinal: i + 2,
      text: 'resume',
      createdBy: 'agent',
      creationSource: 'server',
      id: 'limit-resume:' + run,
      metadata: { usageLimitContinuationOfRunId: link }
    });
    assert.ok((await t3Turn(c, { session_id: 'session-a', prompt: 'resume' }, 'session-a', { wake: true })).block);
    db.finish(run);
  }
  turn(db, { run: 'fresh-human', ordinal: 6, text: 'HURRY UP 1m' });
  const next = await t3Turn(c, { session_id: 'session-a', prompt: 'HURRY UP 1m' }, 'session-a', { wake: true });
  assert.equal(next.kind, 'user');
  assert.equal(next.from, null);
});
test('T3 an agent arriving in another session preserves a clarification and cannot answer it', async t => {
  const dir = temp(t),
    db = t3(dir),
    c = controller(dir, db);
  turn(db, { text: 'HURRY UP 1m 2m' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 1m 2m');
  const root = c.lookup('session-a').root;
  db.finish('run-1');
  db.providerThread({ id: 'fresh', thread: 'thread-a', native: 'fresh', instance: 'new' });
  db.run({ id: 'agent', thread: 'thread-a', providerThread: 'fresh', ordinal: 2, message: 'a' });
  db.message({ id: 'a', thread: 'thread-a', run: 'agent', text: 'HURRY UP 5m', createdBy: 'agent', creationSource: 'mcp' });
  await prompt(c, 'fresh', 'p2', 'HURRY UP 5m');
  assert.deepEqual(c.lookup('fresh').root, root);
  assert.equal(c.runtime.receipt(root).awaiting, true);
  assert.equal(c.runtime.receipt(root).clarifications.length, 0);
});

test('Codex carries the verified T3 session alias from startup into delegation', async t => {
  const dir = temp(t),
    db = t3(dir),
    c = controller(dir, db, 'codex');
  const path = join(dir, 'alias.jsonl'),
    text = 'HURRY UP 10m';
  writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { session_id: 'session-a', id: 'participant' } }) + '\n');
  turn(db, { text, driver: 'codex' });
  await hook(c, { hook_event_name: 'UserPromptSubmit', turn_id: 'p', session_id: 'session-a', transcript_path: path, prompt: text });
  const b = c.lookup('participant');
  assert.equal(b.agent, 'participant');
  assert.equal(b.t3.native, 'session-a');
  assert.deepEqual(t3Work(c, b, 'mcp__t3-code__delegate_task', { task: 'Review' }), { work: 'delegate' });
});

test('a complete named request in an unverified Antigravity turn is blocked before work', async t => {
  const { c, start, call } = acp(t, 'Use hurry up for 4 hours.');
  c.t3Found = { unknown: true };
  const out = await start();
  assert.match(out.injectSteps[0].ephemeralMessage, /Blocked until resolved/);
  assert.equal((await call('view_file', {})).decision, 'deny');
  assert.equal(c.t3Run('thread-a', 'run-1'), null);
});

test('a T3 extension keeps one message identity across a native session restart', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 5m' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 5m');
  const root = c.lookup('session-a').root,
    text = '/hurry-up EXTEND 10m.';
  await prompt(c, 'session-a', 'p1', text);
  assert.equal(c.runtime.read(root).intent.limits.timeMs, 300000, 'unverified');
  store.message({ id: 'more', thread: 'thread-a', run: 'run-1', text });
  await prompt(c, 'session-a', 'p1', text);
  store.providerThread({ id: 'second', thread: 'thread-a', native: 'new' });
  store.restart({ run: 'run-1', providerThread: 'second', message: 'more' });
  await prompt(c, 'new', 'restart', text);
  assert.deepEqual(c.lookup('new').root, root);
  const receipt = c.runtime.receipt(root);
  assert.equal(receipt.state.intent.limits.timeMs, 900000);
  assert.equal(receipt.revisions.length, 1);
  assert.equal(receipt.revisions[0].turn, 't3:more');
  assert.deepEqual(receipt.revisions[0].previous, { timeMs: 300000 });
});
