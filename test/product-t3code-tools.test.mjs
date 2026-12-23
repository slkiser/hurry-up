import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { Controller } from '../integrations/common.mjs';
import { handle } from '../integrations/antigravity.mjs';
import { hook } from '../integrations/hooks.mjs';
import { pendingKey } from '../integrations/ownership.mjs';
import { contract } from '../integrations/registry.mjs';
import { T3_ISSUES, planTool, t3Work, t3ShellWork } from '../integrations/t3.mjs';
import { syncTranscript } from '../integrations/transcript.mjs';
import { ROOT_WAITING } from '../integrations/codex-lifecycle.mjs';
import { snapshot, total } from '../src/pricing.mjs';
import { CONTINUED_CAP } from '../src/runtime.mjs';
import { temp, t3, turn, configFor, clockOptions, controller, prompt, tool, stop, limited, nextCall } from './t3-test-helpers.mjs';

test('T3 Code: cancelling work through T3 is allowed even when the cost so far is unknown', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP $5\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP $5\nShip it.');
  assert.equal(limited(c, 'session-a').intent.limits.cost !== undefined, true);
  assert.equal((await tool(c, 'session-a', 'p1', 'Bash')).hookSpecificOutput.permissionDecision, 'deny', 'no price: task work is refused');
  store.subagent({ id: 't', parent: 'thread-a', run: 'run-1', child: 'owned-child' });
  assert.deepEqual(t3Work(c, c.lookup('session-a'), 'mcp__t3-code__task_cancel', { taskId: 't', threadId: 'bad id' }), { work: 'close' });
  for (const name of ['mcp__t3-code__task_cancel', 'mcp__t3_code__t3_thread_interrupt'])
    assert.equal((await tool(c, 'session-a', 'p1', name, { taskId: 't' })).hookSpecificOutput.permissionDecision, undefined, name);
});

test('T3 Code: under a limit, work outside it is refused (another CLI, a new thread, a schedule); closing tools are not', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const denied = async (name, input) => (await tool(c, 'session-a', 'p1', name, input)).hookSpecificOutput;
  for (const [name, input] of [
    ['mcp__t3-code__delegate_task', { task: 'x', target: { providerInstanceId: 'codex' } }],
    ['mcp__t3-code__create_threads', { threads: [] }],
    ['mcp__t3-code__t3_thread_send', { threadId: 'thread-z', message: 'go' }],
    ['mcp__t3-code__schedule_task', {}],
    ['mcp__t3_code__t3_thread_launch', {}],
    ['mcp__t3-code__t3_thread_handoff', { continuationPrompt: 'continue' }],
    ['mcp__t3_code__t3_thread_handoff', { environmentId: 'elsewhere' }],
    ['mcp__t3_code_direct__delegate_task', { target: { environmentId: 'elsewhere' } }],
    ['mcp__t3-code-direct__t3_thread_import', { continuationPrompt: 'go' }],
    ...['start', 'resume', 'signal', 'withdraw'].map(action => ['mcp__t3_code__t3_workflow', { action }]),
    ['mcp__t3-code__write_pull_request_guides', { pullRequests: [{ url: 'https://github.com/o/r/pull/1' }] }],
    ['mcp__t3-code__t3_pending_request_respond', { threadId: 'thread-z', requestId: 'q', answers: {} }],
    ['mcp__t3_code__t3_workflow', { action: 'cancel' }]
  ]) {
    const out = await denied(name, input);
    assert.equal(out.permissionDecision, 'deny', name);
    assert.match(out.permissionDecisionReason, /outside the shared limit/, name);
  }
  store.subagent({ id: 't', parent: 'thread-a', run: 'run-1', child: 'owned-child' });
  store.subagent({ id: 'flow', parent: 'thread-a', run: 'run-1', child: null, origin: 'provider_native' });
  for (const name of [
    'mcp__t3-code__task_cancel',
    'mcp__t3-code__t3_workflow_stop',
    'mcp__t3-code__t3_thread_read',
    'mcp__t3-code__read_pull_request_guide',
    'mcp__t3-code__delegate_task'
  ]) {
    const out = await denied(name, name.endsWith('workflow_stop') ? { threadId: 'thread-a', subagentId: 'flow' } : { taskId: 't' });
    assert.equal(out.permissionDecision, undefined, `${name}: ${out.permissionDecisionReason}`);
  }
  for (const action of ['list', 'read', 'questions', 'store'])
    assert.equal((await denied('mcp__t3_code__t3_workflow', { action })).permissionDecision, undefined, action);
  // More work for this request's own helper is delegation: a message, or the answer to its question.
  store.subagent({ id: 'sub-1', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  assert.equal(
    (await denied('mcp__t3-code__t3_thread_send', { threadId: 'thread-b', message: 'also check tests' })).permissionDecision,
    undefined
  );
  assert.equal(
    (await denied('mcp__t3-code__t3_pending_request_respond', { threadId: 'thread-b', requestId: 'q', answers: { q: 'yes' } }))
      .permissionDecision,
    undefined
  );

  // Without a limit nothing is refused.
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  turn(store, { run: 'run-2', ordinal: 2, text: 'List the files.' });
  await prompt(c, 'session-a', 'p2', 'List the files.');
  assert.equal((await tool(c, 'session-a', 'p2', 'mcp__t3-code__create_threads', {})).hookSpecificOutput.permissionDecision, undefined);
});

test('T3 Code: tool_call proxy unwraps inner T3 tools for policy and helper notes, and fails closed when malformed', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const proxy = async (input, toolName = 'mcp__t3-code__tool_call') =>
    (await tool(c, 'session-a', 'p1', toolName, input)).hookSpecificOutput;

  // Outside work invoked through tool_call is refused identically to direct calls.
  for (const [label, input, toolName] of [
    ['handoff omitted args', { name: 't3_thread_handoff' }],
    ['handoff padded', { name: ' t3_thread_handoff ', arguments: {} }],
    ['import', { name: 't3_thread_import', arguments: { continuationPrompt: 'go' } }],
    ['workflow start', { name: 't3_workflow', arguments: { action: 'start' } }, 'mcp__t3_code__tool_call'],
    ['delegate other CLI', { name: 'delegate_task', arguments: { task: 'x', target: { providerInstanceId: 'codex' } } }],
    ['organize unsnooze', { name: 't3_thread_organize', arguments: { action: 'unsnooze', threadId: 'thread-z' } }],
    ['configure move provider', { name: 't3_thread_configure', arguments: { modelSelection: { instanceId: 'codex' } } }],
    ['missing name', {}],
    ['nested tool_call', { name: 'tool_call', arguments: { name: 't3_thread_handoff' } }],
    ['tool_search via proxy', { name: 'tool_search', arguments: { query: 'handoff' } }],
    ['null arguments', { name: 't3_thread_read', arguments: null }],
    ['stringified arguments', { name: 't3_thread_handoff', arguments: '{}' }],
    ['array arguments', { name: 't3_thread_read', arguments: [] }]
  ]) {
    const out = await proxy(input, toolName);
    assert.equal(out.permissionDecision, 'deny', label);
    assert.match(out.permissionDecisionReason, /outside the shared limit/, label);
  }

  store.subagent({ id: 't', parent: 'thread-a', run: 'run-1', child: 'owned-child' });
  // Benign reads and closing tools invoked via tool_call remain allowed.
  for (const [label, input] of [
    ['thread read', { name: 't3_thread_read', arguments: { threadId: 'thread-a' } }],
    ['configure read-only', { name: 't3_thread_configure', arguments: { modelSelection: null } }],
    ['task cancel', { name: 'task_cancel', arguments: { taskId: 't' } }]
  ]) {
    const out = await proxy(input);
    assert.equal(out.permissionDecision, undefined, `${label}: ${out.permissionDecisionReason}`);
  }

  // Proxied delegate_task on the same provider still enforces worktree refusal and notes pending helpers.
  const isolated = await proxy({
    name: 'delegate_task',
    arguments: { task: 'Check parser', isolation: 'worktree', target: { providerInstanceId: 'claudeAgent' } }
  });
  assert.equal(isolated.permissionDecision, 'deny');
  assert.match(isolated.permissionDecisionReason, /worktree|checkout/i);

  const same = await proxy({
    name: 'delegate_task',
    arguments: { task: 'Proxied helper task', target: { providerInstanceId: 'claudeAgent' } }
  });
  assert.equal(same.permissionDecision, undefined, same.permissionDecisionReason);
  const pending = c.bindings.read(pendingKey('/t3-project'));
  assert.equal(Array.isArray(pending) && pending.some(p => p.text === 'Proxied helper task'), true);

  // Without an active limit, tool_call is not blocked.
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  turn(store, { run: 'run-2', ordinal: 2, text: 'List the files.' });
  await prompt(c, 'session-a', 'p2', 'List the files.');
  assert.equal(
    (await tool(c, 'session-a', 'p2', 'mcp__t3-code__tool_call', { name: 't3_thread_handoff' })).hookSpecificOutput.permissionDecision,
    undefined
  );
  assert.equal((await tool(c, 'session-a', 'p2', 'mcp__t3-code__tool_call', {})).hookSpecificOutput.permissionDecision, undefined);
});

test('T3 Code: under a limit, work on a linked machine is refused; a call naming this machine is checked as one naming none', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  // T3 keeps this server's id in <state>/environment-id and trims ids as it reads them.
  writeFileSync(join(store.stateDir, 'environment-id'), 'env-local\n');
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  store.subagent({ id: 'sub-1', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  store.run({ id: 'queued', thread: 'thread-a', ordinal: 9, providerThread: 'pt-thread-a', status: 'queued', message: 'm-queued' });
  const call = async (name, args) => (await tool(c, 'session-a', 'p1', `mcp__t3-code__${name}`, args)).hookSpecificOutput ?? {};
  // 0.1.8 (4192) names and actions, and the 0.1.2 names of the same calls.
  const calls = environmentId => [
    ['delegate_task', { task: 'Check it', target: { providerInstanceId: 'claudeAgent', environmentId } }],
    ['t3_thread_send', { threadId: 'thread-b', message: 'Check it', environmentId }],
    ['t3_pending_request', { action: 'respond', threadId: 'thread-b', requestId: 'q', answers: { q: 'yes' }, environmentId }],
    ['t3_pending_request_respond', { threadId: 'thread-b', requestId: 'q', answers: { q: 'yes' }, environmentId }],
    ['t3_thread_configure', { threadId: 'thread-a', modelSelection: { instanceId: 'claudeAgent', model: 'm' }, environmentId }],
    ['t3_thread_interrupt', { threadId: 'thread-b', environmentId }],
    ['t3_queue', { action: 'cancel', threadId: 'thread-a', queuedRunId: 'queued', environmentId }],
    ['t3_queue_cancel', { threadId: 'thread-a', queuedRunId: 'queued', environmentId }]
  ];
  for (const [name, args] of calls('env-remote')) {
    const out = await call(name, args);
    assert.equal(out.permissionDecision, 'deny', name);
    assert.match(out.permissionDecisionReason, /outside the shared limit/, name);
  }
  for (const [name, args] of [...calls(' env-local '), ...calls(null)])
    assert.equal((await call(name, args)).permissionDecision, undefined, `${name} ${args.environmentId ?? args.target?.environmentId}`);
  store.subagent({ id: 'task', parent: 'thread-a', run: 'run-1', child: 'owned-child' });
  // Work outside the limit is refused on this machine too; reads are allowed on any.
  for (const [name, args] of [
    ['t3_queue', { action: 'edit', queuedRunId: 'queued', text: 'more', environmentId: 'env-local' }],
    ['t3_thread_transfer', { action: 'fork', environmentId: 'env-local' }]
  ])
    assert.equal((await call(name, args)).permissionDecision, 'deny', name);
  for (const [name, args] of [
    ['t3_thread_read', { threadId: 'thread-a' }],
    ['task_cancel', { taskId: 'task' }],
    ['t3_queue', { action: 'list' }],
    ['t3_pending_request', { action: 'read', requestId: 'q' }],
    ['t3_thread_transfer', { action: 'status' }]
  ])
    assert.equal((await call(name, { ...args, environmentId: 'env-remote' })).permissionDecision, undefined, name);
  // Without this server's id every named machine may be another.
  rmSync(join(store.stateDir, 'environment-id'));
  const fresh = controller(dir, store);
  assert.equal(
    (await tool(fresh, 'session-a', 'p1', 'mcp__t3-code__t3_thread_send', calls('env-local')[1][1])).hookSpecificOutput?.permissionDecision,
    'deny'
  );
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  turn(store, { run: 'run-2', ordinal: 2, text: 'List the files.' });
  await prompt(c, 'session-a', 'p2', 'List the files.');
  assert.equal(
    (await tool(c, 'session-a', 'p2', 'mcp__t3-code__delegate_task', calls('env-remote')[0][1])).hookSpecificOutput?.permissionDecision,
    undefined
  );
});

test('T3 Code: under a limit, the queue, question and context-transfer tools of 0.1.7 and later are read by their action', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  store.subagent({ id: 'sub-1', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  store.run({ id: 'run-a8', thread: 'thread-a', ordinal: 8, providerThread: 'pt-thread-a', status: 'queued', message: 'm-run-a8' });
  const call = async (name, args) => (await tool(c, 'session-a', 'p1', `mcp__t3-code__${name}`, args)).hookSpecificOutput ?? {};
  const refused = async (name, args) => {
    const out = await call(name, args),
      label = `${name} ${JSON.stringify(args)}`;
    assert.equal(out.permissionDecision, 'deny', label);
    assert.match(out.permissionDecisionReason, /outside the shared limit/, label);
  };
  // Reads are task work; edits, reorders and promotions change what starts next; an action T3 does not list is refused.
  for (const action of ['list', 'read'])
    assert.equal((await call('t3_queue', { action, queuedRunId: 'run-a8' })).permissionDecision, undefined, action);
  for (const args of [
    { action: 'edit', queuedRunId: 'run-a8', text: 'more' },
    { action: 'reorder', queuedRunId: 'run-a8', beforeRunId: null },
    { action: 'promote_to_steer', queuedRunId: 'run-a8', targetRunId: 'run-1' },
    { action: 'purge' },
    {}
  ])
    await refused('t3_queue', args);
  // cancel is checked as t3_queue_cancel is: the only message queued here, then one with another queued behind it.
  assert.equal((await call('t3_queue', { action: 'cancel', queuedRunId: 'run-a8' })).permissionDecision, undefined);
  store.run({ id: 'run-a9', thread: 'thread-a', ordinal: 9, providerThread: 'pt-thread-a', status: 'queued', message: 'm-run-a9' });
  await refused('t3_queue', { action: 'cancel', queuedRunId: 'run-a8' });
  await refused('t3_queue_cancel', { queuedRunId: 'run-a8' });
  // respond is more work for this request's own helper only; list and read are task work.
  assert.equal(
    (await call('t3_pending_request', { action: 'respond', threadId: 'thread-b', requestId: 'q', answers: { q: 'yes' } }))
      .permissionDecision,
    undefined
  );
  for (const args of [
    { action: 'respond', threadId: 'thread-z', requestId: 'q', answers: {} },
    { action: 'respond', requestId: 'q', answers: {} }
  ])
    await refused('t3_pending_request', args);
  for (const action of ['list', 'read'])
    assert.equal(
      (await call('t3_pending_request', { action, threadId: 'thread-z', requestId: 'q' })).permissionDecision,
      undefined,
      action
    );
  // fork and merge_back start a thread or move context into another; status reads.
  for (const args of [{ action: 'fork' }, { action: 'merge_back', targetThreadId: 'thread-z' }, { action: 'copy' }])
    await refused('t3_thread_transfer', args);
  assert.equal((await call('t3_thread_transfer', { action: 'status' })).permissionDecision, undefined);
  // The 0.1.2 names.
  for (const [name, args] of [
    ['t3_thread_fork', {}],
    ['t3_thread_merge_back', { targetThreadId: 'thread-z' }],
    ['t3_queue_edit', { queuedRunId: 'run-a8', text: 'x' }],
    ['t3_queue_promote_to_steer', { queuedRunId: 'run-a8' }],
    ['update_scheduled_task', {}]
  ])
    await refused(name, args);
  for (const name of ['t3_queue_list', 't3_queue_read', 't3_pending_request_list', 't3_pending_request_read', 't3_thread_transfers'])
    assert.equal((await call(name, {})).permissionDecision, undefined, name);
});

test("T3 Code: under a limit, moving a thread to another provider instance is refused; another model on this thread's own is not", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const configure = async input => (await tool(c, 'session-a', 'p1', 'mcp__t3-code__t3_thread_configure', input)).hookSpecificOutput ?? {};
  // The thread's later work would run there: a delegate_task that names no target, a follow-up to a helper moved there.
  for (const input of [
    { modelSelection: { instanceId: 'codex', model: 'gpt-6.1-sol' } },
    { threadId: 'thread-a', modelSelection: { instanceId: 'codex', model: 'm' } },
    { threadId: 'thread-b', modelSelection: { instanceId: 'claudeAgent', model: 'm' } }
  ]) {
    const out = await configure(input);
    assert.equal(out.permissionDecision, 'deny', JSON.stringify(input));
    assert.match(out.permissionDecisionReason, /outside the shared limit/);
  }
  for (const input of [
    { modelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' } },
    { threadId: null, modelSelection: { instanceId: 'claudeAgent', model: 'm' } }
  ])
    assert.equal((await configure(input)).permissionDecision, undefined, JSON.stringify(input));
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  turn(store, { run: 'run-2', ordinal: 2, text: 'List the files.' });
  await prompt(c, 'session-a', 'p2', 'List the files.');
  assert.equal(
    (await tool(c, 'session-a', 'p2', 'mcp__t3-code__t3_thread_configure', { modelSelection: { instanceId: 'codex', model: 'm' } }))
      .hookSpecificOutput?.permissionDecision,
    undefined
  );
});

test("T3 Code: under a limit, `t3 thread start` and `t3 thread send` from a shell are refused as T3's own tools are; reading threads is not", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const bash = async command => (await tool(c, 'session-a', 'p1', 'Bash', { command })).hookSpecificOutput ?? {};
  for (const command of [
    't3 thread start . "Find why the tests are slow"',
    't3 thread configure thread-z --provider other --model m',
    't3 workflow start job',
    't3 workflow signal job',
    't3 workflow withdraw job',
    't3 workflow resume job',
    't3 workflow cancel job',
    't3 environment unlink other',
    '~/.t3/bin/t3 thread send thread-z "Now fix it" --wait',
    '"$T3CODE_CLI_PATH" thread start . go',
    'cd app && t3 --base-dir ~/.t3 thread start . -',
    'npx t3@latest thread send thread-z go',
    'sh -c \'t3 thread start . "review"\''
  ]) {
    const out = await bash(command);
    assert.equal(out.permissionDecision, 'deny', command);
    assert.match(out.permissionDecisionReason, /outside the shared limit/, command);
  }
  for (const command of [
    't3 thread list',
    't3 thread show thread-z',
    't3 thread configure thread-z --json',
    't3 workflow list',
    't3 workflow show job',
    't3 feedback "nice"',
    't3 install',
    't3 thread start --help',
    'echo t3 thread start',
    'git log --grep "t3 thread send"'
  ])
    assert.equal((await bash(command)).permissionDecision, undefined, command);
  // Codex gives the command as words.
  const codex = controller(temp(t), store, 'codex', 'codex app-server');
  turn(store, { thread: 'thread-c', native: 'session-c', run: 'run-c', text: 'HURRY UP 10m\nShip it.', driver: 'codex' });
  await hook(codex, {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'session-c',
    turn_id: 'c1',
    prompt: 'HURRY UP 10m\nShip it.'
  });
  const out = await hook(codex, {
    hook_event_name: 'PreToolUse',
    session_id: 'session-c',
    turn_id: 'c1',
    cwd: '/t3-project',
    tool_name: 'Bash',
    tool_use_id: `call-${nextCall()}`,
    tool_input: { command: ['t3', 'thread', 'start', '.', 'go'] }
  });
  assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny');
  // Without a limit nothing is refused.
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  turn(store, { run: 'run-2', ordinal: 2, text: 'List the files.' });
  await prompt(c, 'session-a', 'p2', 'List the files.');
  assert.equal(
    (await tool(c, 'session-a', 'p2', 'Bash', { command: 't3 thread start . go' })).hookSpecificOutput?.permissionDecision,
    undefined
  );
});

test('T3 Code: under a limit, t3 reached through a variable, a substitution, a shell or an interpreter is refused too, and a redirection is not read as its option', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const bash = async command => (await tool(c, 'session-a', 'p1', 'Bash', { command })).hookSpecificOutput ?? {};
  for (const command of [
    '"${T3CODE_CLI_PATH:-t3}" thread start . "Fix the parser"',
    '${T3:-~/.t3/bin/t3} thread send thread-z go',
    '$(command -v t3) thread send thread-z go',
    '`which t3` thread start . go',
    'sh ~/.t3/bin/t3 thread start . go',
    'node /x/node_modules/t3/dist/bin.mjs thread start . go',
    '"/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)" "/Applications/T3 Code (Beta).app/Contents/Resources/app.asar/apps/server/dist/bin.mjs" thread start . go',
    't3 thread start . "Fix the parser" > --help',
    't3 thread start . go 2>/dev/null >-h',
    't3 --log-level debug thread send thread-z go'
  ]) {
    const out = await bash(command);
    assert.equal(out.permissionDecision, 'deny', command);
    assert.match(out.permissionDecisionReason, /outside the shared limit/, command);
  }
  for (const command of [
    't3 thread start --help > help.txt',
    'echo "${T3CODE_CLI_PATH:-t3}" thread start',
    'node build.mjs thread start',
    '$EDITOR notes.md'
  ])
    assert.equal((await bash(command)).permissionDecision, undefined, command);
});

test('T3 Code: under a limit, a T3 credential or pairing token issued from a shell is refused; listing and revoking them is not', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const bash = async command => (await tool(c, 'session-a', 'p1', 'Bash', { command })).hookSpecificOutput ?? {};
  for (const command of [
    't3 auth session issue --token-only --label x',
    'TOKEN=$(t3 auth session issue --token-only)',
    '"$T3CODE_CLI_PATH" auth pairing create --json',
    't3 --base-dir ~/.t3 pair --tailscale',
    'npx t3 auth session issue'
  ]) {
    const out = await bash(command);
    assert.equal(out.permissionDecision, 'deny', command);
    assert.match(out.permissionDecisionReason, /outside the shared limit/, command);
  }
  for (const command of [
    't3 auth session list',
    't3 auth pairing list --json',
    't3 auth session revoke s1',
    't3 auth pairing revoke p1',
    't3 auth session issue --help',
    't3 project add ./pair'
  ])
    assert.equal((await bash(command)).permissionDecision, undefined, command);
});

test("T3 Code: under a limit, having T3 regenerate a thread's title (a model call of its own no limit counts) is refused; renaming it is not", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const update = async input => (await tool(c, 'session-a', 'p1', 'mcp__t3-code__t3_thread_update', input)).hookSpecificOutput ?? {};
  for (const input of [{ action: 'regenerate_title' }, { threadId: 'thread-z', action: 'regenerate_title' }]) {
    const out = await update(input);
    assert.equal(out.permissionDecision, 'deny', JSON.stringify(input));
    assert.match(out.permissionDecisionReason, /outside the shared limit/);
  }
  for (const input of [{ action: 'rename', title: 'Parser fix' }, { action: 'unlink_pull_request' }])
    assert.equal((await update(input)).permissionDecision, undefined, JSON.stringify(input));
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  turn(store, { run: 'run-2', ordinal: 2, text: 'List the files.' });
  await prompt(c, 'session-a', 'p2', 'List the files.');
  assert.equal(
    (await tool(c, 'session-a', 'p2', 'mcp__t3-code__t3_thread_update', { action: 'regenerate_title' })).hookSpecificOutput
      ?.permissionDecision,
    undefined
  );
});

test("T3 Code: under a limit, interrupting a thread is allowed only where T3's records show it starts no work outside the request", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const interrupt = async threadId =>
    (await tool(c, 'session-a', 'p1', 'mcp__t3-code__t3_thread_interrupt', { threadId })).hookSpecificOutput ?? {};
  const queue = (thread, id) => store.run({ id, thread, ordinal: 9, providerThread: 'pt-thread-a', status: 'queued', message: `m-${id}` });
  store.subagent({ id: 'sub-b', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  store.subagent({ id: 'sub-c', parent: 'thread-x', run: 'run-x', child: 'thread-c' });
  store.run({ id: 'run-x', thread: 'thread-x', ordinal: 1, providerThread: 'pt-thread-a', message: 'm-run-x' });
  // An empty queue alone proves no ownership.
  assert.equal((await interrupt('thread-z')).permissionDecision, 'deny');
  for (const thread of ['thread-a', 'thread-b']) assert.equal((await interrupt(thread)).permissionDecision, undefined, thread);
  // Another thread's helper wakes that thread; a queued message starts once the run it waits for ends.
  queue('thread-b', 'run-b9');
  queue('thread-q', 'run-q9');
  for (const thread of ['thread-c', 'thread-b', 'thread-q']) {
    const out = await interrupt(thread);
    assert.equal(out.permissionDecision, 'deny', thread);
    assert.match(out.permissionDecisionReason, /outside the shared limit/, thread);
  }
  const forced = await tool(c, 'session-a', 'p1', 'mcp__t3-code__t3_thread_force_stop', { threadId: 'thread-q', runId: 'active' });
  assert.equal(forced.hookSpecificOutput.permissionDecision, 'deny', 'force stop would release the queued message');
  queue('thread-a', 'run-a9');
  assert.equal((await interrupt('thread-a')).permissionDecision, 'deny', 'a message queued in this thread');
  // Records that cannot be read refuse it.
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  assert.equal((await interrupt('thread-z')).permissionDecision, 'deny', 'unread records');
});

test("T3 Code: under a limit, cancelling a queued message is allowed only where T3's records show it starts no work outside the request", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const cancel = async (threadId, queuedRunId) =>
    (await tool(c, 'session-a', 'p1', 'mcp__t3-code__t3_queue_cancel', { threadId, queuedRunId })).hookSpecificOutput ?? {};
  let ordinal = 10;
  const queue = (thread, id) =>
    store.run({ id, thread, ordinal: ordinal++, providerThread: 'pt-thread-a', status: 'queued', message: `m-${id}` });
  store.subagent({ id: 'sub-b', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  store.run({ id: 'run-x', thread: 'thread-x', ordinal: 1, providerThread: 'pt-thread-a', message: 'm-run-x' });
  store.subagent({ id: 'sub-c', parent: 'thread-x', run: 'run-x', child: 'thread-c' });
  for (const [thread, run] of [
    ['thread-a', 'run-a9'],
    ['thread-b', 'run-b9'],
    ['thread-z', 'run-z9'],
    ['thread-c', 'run-c9'],
    ['thread-q', 'run-q8'],
    ['thread-q', 'run-q9']
  ])
    queue(thread, run);
  // The only queued message is still protected until the thread belongs to this request.
  assert.equal((await cancel('thread-z', 'run-z9')).permissionDecision, 'deny');
  store.subagent({ id: 'sub-z', parent: 'thread-a', run: 'run-1', child: 'thread-z' });
  for (const [thread, run] of [
    ['thread-a', 'run-a9'],
    ['thread-b', 'run-b9'],
    ['thread-z', 'run-z9']
  ])
    assert.equal((await cancel(thread, run)).permissionDecision, undefined, thread);
  // The next queued message may start once the one it waits behind is gone (a provider out of quota held it up); another
  // thread's helper wakes that thread.
  for (const [thread, run] of [
    ['thread-q', 'run-q8'],
    ['thread-c', 'run-c9']
  ]) {
    const out = await cancel(thread, run);
    assert.equal(out.permissionDecision, 'deny', thread);
    assert.match(out.permissionDecisionReason, /outside the shared limit/, thread);
  }
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  assert.equal((await cancel('thread-z', 'run-z9')).permissionDecision, 'deny', 'unread records');
});

test('T3 Code: under a limit, cancelling a queued message of this thread without naming it is checked as naming it is', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const cancel = async input => (await tool(c, 'session-a', 'p1', 'mcp__t3-code__t3_queue_cancel', input)).hookSpecificOutput ?? {};
  store.run({ id: 'run-a8', thread: 'thread-a', ordinal: 8, providerThread: 'pt-thread-a', status: 'queued', message: 'm-run-a8' });
  assert.equal((await cancel({ queuedRunId: 'run-a8' })).permissionDecision, undefined, 'the only message queued here');
  // T3 cancels in the calling thread when none is named: the message queued behind may start once this run ends.
  store.run({ id: 'run-a9', thread: 'thread-a', ordinal: 9, providerThread: 'pt-thread-a', status: 'queued', message: 'm-run-a9' });
  for (const input of [{ queuedRunId: 'run-a8' }, { threadId: null, queuedRunId: 'run-a8' }])
    assert.equal((await cancel(input)).permissionDecision, 'deny', JSON.stringify(input));
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  assert.equal((await cancel({ queuedRunId: 'run-a9' })).permissionDecision, 'deny', 'unread records');
});

test('T3 Code: under a limit, organizing another thread in a way that may resume it is refused; ending its work is checked as an interrupt is', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  writeFileSync(join(store.stateDir, 'environment-id'), 'env-local\n');
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  store.subagent({ id: 'sub-b', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  store.run({ id: 'run-x', thread: 'thread-x', ordinal: 1, providerThread: 'pt-thread-a', message: 'm-run-x' });
  store.subagent({ id: 'sub-c', parent: 'thread-x', run: 'run-x', child: 'thread-c' });
  // Messages queued in a thread that is no thread's helper: archive cancels them, settle refuses to run with them.
  store.run({ id: 'run-z9', thread: 'thread-z', ordinal: 9, providerThread: 'pt-thread-a', status: 'queued', message: 'm-run-z9' });
  const organize = async args => (await tool(c, 'session-a', 'p1', 'mcp__t3-code__t3_thread_organize', args)).hookSpecificOutput ?? {};
  const refused = async args => {
    const out = await organize(args),
      label = JSON.stringify(args);
    assert.equal(out.permissionDecision, 'deny', label);
    assert.match(out.permissionDecisionReason, /outside the shared limit/, label);
  };
  const allowed = async args => assert.equal((await organize(args)).permissionDecision, undefined, JSON.stringify(args));
  const snoozedUntil = '2026-12-01T00:00:00.000Z';
  // T3 resumes a thread its provider's usage limit stopped once the limit resets, unless it is archived, settled or snoozed
  // past then: lifting or moving that may start work there.
  for (const threadId of ['thread-z', 'thread-b', 'thread-c'])
    for (const action of ['unarchive', 'unsettle', 'unsnooze', 'pin', 'snooze']) await refused({ threadId, action, snoozedUntil });
  // Verify the same operations before and after T3 establishes the helper's owner.
  for (const action of ['archive', 'settle']) await refused({ threadId: 'thread-z', action });
  store.subagent({ id: 'sub-z', parent: 'thread-a', run: 'run-1', child: 'thread-z' });
  for (const action of ['archive', 'settle']) {
    for (const threadId of ['thread-b', 'thread-z']) await allowed({ threadId, action });
    await refused({ threadId: 'thread-c', action });
  }
  // How a thread is listed changes no work.
  for (const action of ['unpin', 'mark_unread']) for (const threadId of ['thread-c', 'thread-z']) await allowed({ threadId, action });
  // In this thread every action is the request's own (named, padded, or left out as null or omitted).
  for (const action of ['unarchive', 'unsettle', 'unsnooze', 'pin', 'snooze', 'archive', 'settle', 'unpin', 'mark_unread'])
    for (const thread of [{}, { threadId: null }, { threadId: 'thread-a' }, { threadId: ' thread-a\n' }])
      await allowed({ ...thread, action, snoozedUntil });
  // An action T3 does not list is refused.
  for (const action of ['delete', 'Archive', undefined]) await refused({ threadId: 'thread-a', action });
  // On a linked machine (an environmentId other than this one's) a resume or an end cannot be checked; listing can.
  for (const action of ['unsnooze', 'archive', 'settle']) await refused({ action, environmentId: 'env-remote' });
  await allowed({ action: 'mark_unread', environmentId: 'env-remote' });
  for (const action of ['unsnooze', 'archive']) await allowed({ action, environmentId: ' env-local ' });
  // Records that cannot be read refuse an end in another thread.
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  await refused({ threadId: 'thread-z', action: 'archive' });
  // An unlimited request can use lifecycle tools without ownership checks.
  c.t3Found = { ...c.t3Found, stateDir: store.stateDir };
  store.finish('run-1');
  await stop(c, 'session-a', 'p1');
  turn(store, { run: 'run-2', ordinal: 2, text: 'List the files.' });
  await prompt(c, 'session-a', 'p2', 'List the files.');
  for (const args of [
    { threadId: 'thread-c', action: 'unarchive' },
    { threadId: 'thread-c', action: 'archive' },
    { action: 'archive', environmentId: 'env-remote' }
  ]) {
    const classify = async target =>
      (await tool(c, 'session-a', 'p2', 'mcp__t3-code__t3_thread_organize', target)).hookSpecificOutput?.permissionDecision;
    assert.equal(await classify(args), undefined, JSON.stringify(args));
    assert.equal(await classify({ ...args, threadId: 'thread-a', environmentId: 'env-local' }), undefined, JSON.stringify(args));
  }
  const plain = { install: { host: 'claude' }, runtime: { receipt: () => ({ state: null }) }, t3: () => null },
    b = { root: {}, parent: null, t3: { thread: 'a' } };
  assert.deepEqual(t3Work(c, c.lookup('session-a'), 'mcp__t3-code__t3_thread_organize', { threadId: 'thread-a', action: 'archive' }), {
    work: 'task'
  });
  for (const action of ['archive', 'unsnooze'])
    assert.deepEqual(t3Work(plain, b, 'mcp__t3-code__t3_thread_organize', { threadId: 'z', action }), { work: 'task' });
  assert.deepEqual(t3Work(plain, b, 'mcp__t3-code__t3_thread_organize', { threadId: 'z', action: 'mark_unread' }), { work: 'task' });
});

const topLevel = { lineage: { parentThreadId: null, relationshipToParent: null } };
const organizeTool = 'mcp__t3-code__t3_thread_organize';
const settle = threadId => ({ threadId, action: 'settle' });

async function settleFixture(t, text = 'HURRY UP 10m\nReview.') {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text });
  await prompt(c, 'session-a', 'p1', text);
  store.thread('thread-idle', topLevel);
  const caller = c.lookup('session-a');
  const classify = thread => t3Work(c, caller, organizeTool, settle(thread));
  return { c, store, caller, classify };
}

test('T3 Code: Antigravity can settle an idle top-level thread only on the local server', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store, 'antigravity', 'antigravity acp');
  writeFileSync(join(store.stateDir, 'environment-id'), 'env-local\n');
  const text = 'HURRY UP 10m\nReview.',
    transcriptPath = join(dir, 'session-a');
  turn(store, { text, driver: 'antigravity' });
  store.thread('thread-idle', topLevel);
  writeFileSync(
    transcriptPath,
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` })
  );
  const send = event => handle(c, { conversationId: 'session-a', workspacePaths: [dir], transcriptPath, ...event });
  await send({ hook_event_name: 'PreInvocation', invocationNum: 0, initialNumSteps: 1 });
  const call = environmentId =>
    send({
      hook_event_name: 'PreToolUse',
      stepIdx: nextCall(),
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 't3-code', ToolName: 't3_thread_organize', Arguments: { ...settle('thread-idle'), environmentId } }
      }
    });
  assert.deepEqual(await call('env-local'), {});
  assert.equal((await call('env-remote')).decision, 'deny');
});

test('T3 Code: settling an idle top-level thread is task work, while other lifecycle actions remain owned', async t => {
  const { c, store, classify } = await settleFixture(t);
  assert.deepEqual(classify('thread-idle'), { work: 'task' });
  store.thread('thread-fork', { lineage: { parentThreadId: 'thread-old', relationshipToParent: 'fork' } });
  const call = async args => (await tool(c, 'session-a', 'p1', organizeTool, args)).hookSpecificOutput ?? {};
  assert.equal((await call(settle('thread-idle'))).permissionDecision, undefined);
  assert.equal(
    (
      await tool(c, 'session-a', 'p1', 'mcp__t3-code__tool_call', {
        name: 't3_thread_organize',
        arguments: settle('thread-idle')
      })
    ).hookSpecificOutput?.permissionDecision,
    undefined
  );
  assert.equal((await call(settle('thread-fork'))).permissionDecision, 'deny');
  for (const action of ['archive', 'snooze', 'unsnooze', 'unarchive', 'unsettle', 'pin'])
    assert.equal((await call({ threadId: 'thread-idle', action })).permissionDecision, 'deny', action);
  for (const name of ['task_cancel', 't3_thread_interrupt', 't3_thread_force_stop', 't3_queue_cancel']) {
    const args = { threadId: 'thread-idle', taskId: 'thread-idle', queuedRunId: 'thread-idle' };
    assert.equal((await tool(c, 'session-a', 'p1', 'mcp__t3-code__' + name, args)).hookSpecificOutput.permissionDecision, 'deny', name);
  }
});

test('T3 Code: idle compaction cannot hide an unexpired cancelled limited run', async t => {
  const { c, store, classify } = await settleFixture(t);
  turn(store, { thread: 'compact-limited', native: 'limited', run: 'limited-run', text: 'HURRY UP 10m\nReview.' });
  await prompt(c, 'limited', 'p2', 'HURRY UP 10m\nReview.');
  store.db.exec("UPDATE orchestration_v2_projection_runs SET status='cancelled' WHERE run_id='limited-run'");
  assert.equal(classify('compact-limited').issue, T3_ISSUES.ownership);
  store.run({
    id: 'idle-compact:compact-limited:2',
    thread: 'compact-limited',
    ordinal: 2,
    providerThread: 'pt-thread-a',
    status: 'completed',
    message: 'missing'
  });
  assert.equal(classify('compact-limited').issue, T3_ISSUES.ownership);
});

test('T3 Code: an idle compaction completion cannot hide a failed run', async t => {
  const { store, classify } = await settleFixture(t);
  store.thread('compact-target', topLevel);
  store.run({
    id: 'failed-run',
    thread: 'compact-target',
    ordinal: 1,
    providerThread: 'pt-thread-a',
    status: 'failed',
    message: 'missing'
  });
  store.run({
    id: 'idle-compact:compact-target:2',
    thread: 'compact-target',
    ordinal: 2,
    providerThread: 'pt-thread-a',
    status: 'completed',
    message: 'missing'
  });
  assert.equal(classify('compact-target').issue, T3_ISSUES.ownership);
});

test('T3 Code: settle protects recoverable runs until a later run completes or is cancelled', async t => {
  const { store, classify } = await settleFixture(t);
  for (const status of ['failed', 'interrupted']) {
    store.thread(status, topLevel);
    store.run({ id: status, thread: status, ordinal: 1, providerThread: 'pt-thread-a', status, message: 'missing' });
    assert.equal(classify(status).issue, T3_ISSUES.ownership);
    turn(store, { thread: status, run: 'next-' + status, ordinal: 2, text: 'Read the docs.' });
    store.finish('next-' + status);
    assert.deepEqual(classify(status), { work: 'task' });
    store.db.prepare("UPDATE orchestration_v2_projection_runs SET status='cancelled' WHERE thread_id=? AND ordinal=2").run(status);
    assert.deepEqual(classify(status), { work: 'task' });
  }
});

test('T3 Code: settling with unreadable continuation history requires an absent ownership registry', async t => {
  const { c, store, classify } = await settleFixture(t);
  store.run({ id: 'pruned', thread: 'thread-idle', ordinal: 2, providerThread: 'pt-thread-a', status: 'completed', message: 'missing' });
  assert.deepEqual(classify('thread-idle'), { work: 'task' });
  const key = { ownership: 'thread-idle' };
  c.t3Store.transaction(key, () => ({ value: { owners: {}, aliases: {} } }));
  assert.equal(classify('thread-idle').issue, T3_ISSUES.ownership);
  store.thread('ordinary', topLevel);
  turn(store, { thread: 'ordinary', native: 'other', run: 'done', text: 'Read the docs.' });
  store.finish('done');
  assert.deepEqual(classify('ordinary'), { work: 'task' });
  store.db.exec('ALTER TABLE orchestration_v2_projection_messages RENAME COLUMN payload_json TO old_payload');
  assert.deepEqual(classify('ordinary'), { work: 'task' });
  assert.equal(classify('thread-idle').issue, T3_ISSUES.ownership);
});

test('T3 Code: settling another thread obeys caller limits while settling owned work stays available', async t => {
  for (const limit of ['10m', '$5']) {
    const { c, store, classify } = await settleFixture(t, `HURRY UP ${limit}\nShip it.`);
    store.subagent({ id: 'mine', parent: 'thread-a', run: 'run-1', child: 'helper' });
    const call = async thread => (await tool(c, 'session-a', 'p1', organizeTool, settle(thread))).hookSpecificOutput;
    assert.deepEqual(classify('thread-idle'), { work: 'task' });
    if (limit === '10m') {
      assert.equal((await call('thread-idle')).permissionDecision, undefined);
      c.runtime.now = () => ({ wall: 602000, mono: 602000, boot: 'boot' });
    }
    const refused = await call('thread-idle');
    assert.equal(refused.permissionDecision, 'deny', limit);
    assert.match(refused.permissionDecisionReason, limit === '10m' ? /limit|exceeded/ : /price|cost/i);
    for (const thread of ['thread-a', 'helper']) {
      assert.deepEqual(classify(thread), { work: 'close' });
      assert.equal((await call(thread)).permissionDecision, undefined, thread);
    }
  }
});

test('T3 Code: settle requires a recorded top-level target with no live runs or booting children', async t => {
  const { store, classify } = await settleFixture(t);
  const denied = thread => assert.equal(classify(thread).issue, T3_ISSUES.ownership, String(thread));
  store.thread('bad id', topLevel);
  for (const thread of ['missing', '', '  ', 42, {}, 'bad id']) denied(thread);
  for (const status of ['running', 'starting', 'queued', 'preparing', 'waiting']) {
    store.thread(status, topLevel);
    store.run({ id: status, thread: status, ordinal: 1, providerThread: 'pt-thread-a', status, message: 'm-' + status });
    denied(status);
  }
  for (const [thread, payload] of [
    ['subagent', { lineage: { parentThreadId: 'elsewhere', relationshipToParent: 'subagent' } }],
    ['node', { ...topLevel, forkedFrom: { type: 'node' } }],
    ['delegated', { ...topLevel, delegatedFrom: { threadId: 'elsewhere' } }]
  ]) {
    store.thread(thread, payload);
    denied(thread);
  }
  turn(store, { thread: 'thread-idle', native: 'other', run: 'parent', text: 'Review' });
  store.finish('parent');
  store.thread('child', topLevel);
  store.subagent({ id: 'task', parent: 'thread-idle', run: 'parent', child: 'child' });
  store.db.exec("UPDATE orchestration_v2_projection_subagents SET status='completed', completion_delivery_state='delivered'");
  denied('thread-idle');
  turn(store, { thread: 'child', native: 'helper', run: 'review', text: 'Review' });
  denied('thread-idle');
  store.finish('review');
  store.db.exec("UPDATE orchestration_v2_projection_subagents SET status='running'");
  denied('child');
  denied('thread-idle');
  store.db.exec("UPDATE orchestration_v2_projection_subagents SET status='completed', completion_delivery_state='delivered'");
  assert.deepEqual(classify('thread-idle'), { work: 'task' });
});

for (const [status, delivery] of [
  ['completed', 'acknowledged'],
  ['interrupted', 'disposed']
]) {
  test(`T3 Code: settle allows app-owned helpers with status ${status} and delivery ${delivery}`, async t => {
    const { store, classify } = await settleFixture(t);
    store.subagent({ id: 'task', parent: 'thread-idle', run: null, child: 'child' });
    turn(store, { thread: 'child', native: 'helper', run: 'review', text: 'Review' });
    store.finish('review');
    store.db.prepare('UPDATE orchestration_v2_projection_subagents SET status=?, completion_delivery_state=?').run(status, delivery);
    assert.deepEqual(classify('thread-idle'), { work: 'task' });
  });
}

test('T3 Code: settle allows an older rolled-back run followed by a completed run', async t => {
  const { store, classify } = await settleFixture(t);
  const thread = 'thread-idle';
  store.run({ id: 'old', thread, ordinal: 1, providerThread: 'pt-idle', status: 'rolled_back', message: 'm-old' });
  store.run({ id: 'latest', thread, ordinal: 2, providerThread: 'pt-idle', status: 'completed', message: 'm-latest' });
  assert.deepEqual(classify(thread), { work: 'task' });
});

test('T3 Code: settle waits for provider-native helpers to end without requiring delivery or child runs', async t => {
  const { store, classify } = await settleFixture(t);
  store.subagent({ id: 'native', parent: 'thread-idle', run: null, child: 'native-child', origin: 'provider_native' });
  const update = store.db.prepare('UPDATE orchestration_v2_projection_subagents SET status=?, completion_delivery_state=NULL');
  for (const status of ['running', 'idle', 'unknown', 'rolled_back']) {
    update.run(status);
    assert.equal(classify('thread-idle').issue, T3_ISSUES.ownership, status);
  }
  for (const status of ['completed', 'interrupted']) {
    update.run(status);
    assert.deepEqual(classify('thread-idle'), { work: 'task' }, status);
  }
});

test('T3 Code: settle waits for helpers without child threads and their completion delivery', async t => {
  const { store, classify } = await settleFixture(t);
  const denied = () => assert.equal(classify('thread-idle').issue, T3_ISSUES.ownership);
  store.subagent({ id: 'native', parent: 'thread-idle', run: null, child: null, origin: 'native' });
  denied();
  const update = store.db.prepare('UPDATE orchestration_v2_projection_subagents SET status=?, completion_delivery_state=?');
  for (const delivery of [null, 'pending', 'unknown']) {
    update.run('completed', delivery);
    denied();
  }
  for (const delivery of ['delivered', 'disposed']) {
    update.run('running', delivery);
    denied();
    update.run('completed', delivery);
    assert.deepEqual(classify('thread-idle'), { work: 'task' });
  }
  store.db.exec('ALTER TABLE orchestration_v2_projection_subagents RENAME COLUMN completion_delivery_state TO old_delivery');
  assert.deepEqual(classify('thread-idle'), { work: 'task' });
});

test('T3 Code: settle protects a live limit, pending usage, an unfinished limited run and pending ownership', async t => {
  const { c, store, classify } = await settleFixture(t);
  const text = 'HURRY UP 10m\nReview.';
  turn(store, { thread: 'thread-idle', native: 'other', run: 'review', text });
  await prompt(c, 'other', 'p2', text);
  store.finish('review');
  const other = c.lookup('other');
  const denied = () => assert.equal(classify('thread-idle').issue, T3_ISSUES.ownership);
  assert.equal(limited(c, 'other').people[other.agent].active, true);
  denied();
  c.runtime.store.transaction(other.root, value => ({ value: { ...value, recovered: true } }));
  denied();
  c.runtime.store.transaction(other.root, value => ({ value: { ...value, recovered: false } }));
  await stop(c, 'other', 'p2');
  assert.deepEqual(classify('thread-idle'), { work: 'task' });
  c.runtime.store.transaction(other.root, value => {
    value.state.inflight.review = other.agent;
    return { value };
  });
  denied();
  c.runtime.store.transaction(other.root, value => {
    delete value.state.inflight.review;
    return { value };
  });
  // The server continued this request without a new hook binding.
  turn(store, {
    thread: 'thread-idle',
    run: 'resume',
    ordinal: 2,
    text: 'Continue',
    createdBy: 'agent',
    creationSource: 'server',
    notification: {}
  });
  store.db.exec("UPDATE orchestration_v2_projection_runs SET status='failed' WHERE run_id='resume'");
  denied();
  store.db.exec("UPDATE orchestration_v2_projection_runs SET status='cancelled' WHERE run_id='resume'");
  denied();
  c.runtime.now = () => ({ wall: 602000, mono: 602000, boot: 'boot' });
  assert.deepEqual(classify('thread-idle'), { work: 'task' });
  c.t3Store.transaction({ ownership: 'thread-idle' }, value => ({ value: { ...value, intent: other } }));
  denied();
});

test('T3 Code: settle cannot close another thread awaiting clarification', async t => {
  const { c, store, classify } = await settleFixture(t);
  const text = 'HURRY UP 1m 2m\nHURRY UP fix this soon';
  turn(store, { thread: 'thread-idle', native: 'other', run: 'review', text });
  await prompt(c, 'other', 'p2', text);
  store.finish('review');
  const owner = c.lookup('other');
  assert.ok(c.runtime.receipt(owner.root).awaiting);
  assert.equal(classify('thread-idle').issue, T3_ISSUES.ownership);
  turn(store, { thread: 'thread-idle', run: 'later', ordinal: 2, text: 'List files.' });
  store.finish('later');
  c.t3Store.transaction({ ownership: 'thread-idle' }, () => ({ value: null }));
  assert.deepEqual(classify('thread-idle'), { work: 'task' });
  c.t3Store.transaction({ t3: 'thread-idle', request: 'review' }, () => ({ value: owner }));
  assert.equal(classify('thread-idle').issue, T3_ISSUES.ownership);
  c.t3Store.transaction({ t3: 'thread-idle', request: 'review' }, () => ({ value: null }));
  c.t3Store.transaction({ t3: 'thread-idle', run: 'review' }, () => ({ value: owner }));
  assert.equal(classify('thread-idle').issue, T3_ISSUES.ownership);
});

test('T3 Code: settle rejects unresolved or corrupt ownership aliases', async t => {
  const { c, caller, classify } = await settleFixture(t);
  for (const owners of [{}, { wrong: caller }]) {
    c.t3Store.transaction({ ownership: 'thread-idle' }, () => ({ value: { owners, aliases: { alias: 'wrong' } } }));
    assert.equal(classify('thread-idle').issue, T3_ISSUES.ownership);
  }
});

test('T3 Code: a remote helper cannot settle another thread', async t => {
  const { store, classify } = await settleFixture(t);
  store.thread('thread-a', { ...topLevel, delegatedFrom: { threadId: 'remote' } });
  assert.equal(classify('thread-idle').issue, T3_ISSUES.ownership);
});

test('T3 Code: helper, replaced and stale callers cannot settle an unrelated idle thread', async t => {
  const { c, store, caller, classify } = await settleFixture(t);
  const helper = c.attach(caller, 'helper', 'p2', { t3: caller.t3 });
  assert.equal(t3Work(c, helper, organizeTool, settle('thread-idle')).issue, T3_ISSUES.ownership);
  assert.deepEqual(classify('thread-idle'), { work: 'task' });
  const replacement = { ...caller, session: 'replacement' };
  c.t3Root('thread-a', 'run-1', replacement);
  assert.ok(c.replaced(caller));
  assert.equal(classify('thread-idle').issue, T3_ISSUES.ownership);
  const current = () => t3Work(c, replacement, organizeTool, settle('thread-idle'));
  assert.deepEqual(current(), { work: 'task' });
  store.finish('run-1');
  assert.equal(current().issue, T3_ISSUES.ownership);
});

function workflowInHelper(store) {
  turn(store, {
    thread: 'thread-b',
    native: 'session-b',
    run: 'run-b',
    text: 'Work.',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  store.subagent({ id: 'w', parent: 'thread-b', run: 'run-b', child: null, origin: 'provider_native' });
}

test('T3 Code: under a limit, ids are read trimmed, as T3 reads them, before any check: a padded id names the thread T3 acts on', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  store.subagent({ id: 'sub-b', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  store.run({ id: 'run-x', thread: 'thread-x', ordinal: 1, providerThread: 'pt-thread-a', message: 'm-run-x' });
  store.subagent({ id: 'sub-c', parent: 'thread-x', run: 'run-x', child: 'thread-c' });
  let ordinal = 10;
  const queue = (thread, id) =>
    store.run({ id, thread, ordinal: ordinal++, providerThread: 'pt-thread-a', status: 'queued', message: `m-${id}` });
  queue('thread-other', 'run-o1');
  queue('thread-other', 'run-o2');
  const call = async (name, args) => (await tool(c, 'session-a', 'p1', `mcp__t3-code__${name}`, args)).hookSpecificOutput ?? {};
  const refused = async (name, args) => {
    const out = await call(name, args),
      label = `${name} ${JSON.stringify(args)}`;
    assert.equal(out.permissionDecision, 'deny', label);
    assert.match(out.permissionDecisionReason, /outside the shared limit/, label);
  };
  // Another thread's messages are queued: interrupting it, or cancelling one of them, may start the next.
  for (const threadId of [' thread-other ', 'thread-other\t', '\nthread-other']) {
    await refused('t3_thread_interrupt', { threadId });
    await refused('t3_queue', { action: 'cancel', threadId, queuedRunId: 'run-o1' });
    await refused('t3_queue_cancel', { threadId, queuedRunId: ' run-o1 ' });
  }
  // Another thread's helper wakes that thread; ending this request's own helper does not.
  await refused('t3_thread_interrupt', { threadId: ' thread-c ' });
  await refused('t3_thread_organize', { threadId: ' thread-c ', action: 'archive' });
  workflowInHelper(store);
  await refused('t3_workflow_stop', { threadId: ' thread-c ', subagentId: 'w' });
  for (const [name, args] of [
    ['t3_thread_interrupt', { threadId: ' thread-b ' }],
    ['t3_thread_organize', { threadId: ' thread-b ', action: 'archive' }],
    ['t3_workflow_stop', { threadId: ' thread-b ', subagentId: 'w' }]
  ])
    assert.equal((await call(name, args)).permissionDecision, undefined, `${name} ${JSON.stringify(args)}`);
  // A padded queued run id names that run: the only message queued in this request's own helper is cancelled.
  queue('thread-b', 'run-b9');
  for (const [name, args] of [
    ['t3_queue', { action: 'cancel', threadId: 'thread-b', queuedRunId: ' run-b9 ' }],
    ['t3_queue_cancel', { threadId: 'thread-b ', queuedRunId: 'run-b9\n' }]
  ])
    assert.equal((await call(name, args)).permissionDecision, undefined, `${name} ${JSON.stringify(args)}`);
  // More work for this request's own helper, named padded, is delegation; to another thread it is refused.
  for (const [name, args] of [
    ['t3_thread_send', { threadId: ' thread-b ', message: 'More.' }],
    ['t3_pending_request', { action: 'respond', threadId: 'thread-b ', requestId: ' q ', answers: { q: 'yes' } }],
    ['t3_pending_request_respond', { threadId: ' thread-b', requestId: 'q', answers: { q: 'yes' } }]
  ])
    assert.equal((await call(name, args)).permissionDecision, undefined, `${name} ${JSON.stringify(args)}`);
  await refused('t3_thread_send', { threadId: ' thread-c ', message: 'More.' });
  // A padded provider instance names this thread's own (delegate_task target, a model selection, its legacy provider).
  assert.equal(
    (await call('delegate_task', { task: 'Check it', target: { providerInstanceId: ' claudeAgent ' } })).permissionDecision,
    undefined
  );
  for (const modelSelection of [
    { instanceId: ' claudeAgent ', model: 'm' },
    { provider: 'claudeAgent ', model: 'm' }
  ])
    assert.equal(
      (await call('t3_thread_configure', { threadId: ' thread-a ', modelSelection })).permissionDecision,
      undefined,
      JSON.stringify(modelSelection)
    );
  // T3 falls back to the older provider field only when instanceId is left out, not when it is null.
  await refused('t3_thread_configure', {
    threadId: ' thread-a ',
    modelSelection: { instanceId: null, provider: 'claudeAgent', model: 'm' }
  });
  await refused('t3_thread_configure', { threadId: ' thread-a ', modelSelection: { instanceId: ' codex ', model: 'm' } });
});

test("T3 Code: reading a thread's configuration is task work under a limit, here or on a linked machine; changing it is checked as before", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  writeFileSync(join(store.stateDir, 'environment-id'), 'env-local\n');
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const configure = async input => (await tool(c, 'session-a', 'p1', 'mcp__t3-code__t3_thread_configure', input)).hookSpecificOutput ?? {};
  // No modelSelection (or null): T3 only reads the thread's provider, model and modes, as t3_thread_read does on any machine.
  for (const input of [
    {},
    { modelSelection: null },
    { threadId: 'thread-a' },
    { threadId: 'thread-z' },
    { threadId: 'thread-z', modelSelection: null },
    { environmentId: 'env-remote' },
    { threadId: 'thread-r', environmentId: 'env-remote', modelSelection: null }
  ])
    assert.equal((await configure(input)).permissionDecision, undefined, JSON.stringify(input));
  for (const input of [
    { threadId: 'thread-z', modelSelection: { instanceId: 'claudeAgent', model: 'm' } },
    { environmentId: 'env-remote', modelSelection: { instanceId: 'claudeAgent', model: 'm' } }
  ]) {
    const out = await configure(input);
    assert.equal(out.permissionDecision, 'deny', JSON.stringify(input));
    assert.match(out.permissionDecisionReason, /outside the shared limit/);
  }
});

test("T3 Code: under a limit, stopping a workflow is allowed in this thread or this request's own helper; elsewhere it lets that thread go on", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  writeFileSync(join(store.stateDir, 'environment-id'), 'env-local\n');
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  store.subagent({ id: 'sub-b', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  workflowInHelper(store);
  store.subagent({ id: 'own-flow', parent: 'thread-a', run: 'run-1', child: null, origin: 'provider_native' });
  const stopFlow = async args =>
    (
      await tool(c, 'session-a', 'p1', 'mcp__t3-code__t3_workflow_stop', {
        subagentId: args.threadId === 'thread-b' ? 'w' : 'own-flow',
        ...args
      })
    ).hookSpecificOutput ?? {};
  assert.equal((await stopFlow({ threadId: 'thread-b', subagentId: 'own-flow' })).permissionDecision, 'deny');
  // T3 continues a thread whose Claude workflow stopped with the provider's report of it.
  for (const args of [{ threadId: 'thread-z' }, { threadId: 'thread-a', environmentId: 'env-remote' }]) {
    const out = await stopFlow(args);
    assert.equal(out.permissionDecision, 'deny', JSON.stringify(args));
    assert.match(out.permissionDecisionReason, /outside the shared limit/);
  }
  // A call naming no thread stops nothing (T3 requires one).
  for (const args of [{ threadId: 'thread-a' }, { threadId: 'thread-b' }, { threadId: 'thread-a', environmentId: 'env-local' }, {}])
    assert.equal((await stopFlow(args)).permissionDecision, undefined, JSON.stringify(args));
  c.t3Found = { ...c.t3Found, stateDir: join(dir, 'missing') };
  assert.equal((await stopFlow({ threadId: 'thread-b' })).permissionDecision, 'deny', 'unread records');
});

test('T3 Code: under a limit, a forced project delete (which deletes its threads and ends their work) is refused; deleting an empty project is not', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const remove = async input => (await tool(c, 'session-a', 'p1', 'mcp__t3-code__t3_project_delete', input)).hookSpecificOutput ?? {};
  const out = await remove({ projectId: 'project-z', force: true });
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /outside the shared limit/);
  for (const input of [{ projectId: 'project-z' }, { projectId: 'project-z', force: false }, { projectId: 'project-z', force: null }])
    assert.equal((await remove(input)).permissionDecision, undefined, JSON.stringify(input));
});

test('T3 Code: under a limit, unlinking a machine (which ends the tasks delegated to it and wakes their parents) is refused', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const out =
    (await tool(c, 'session-a', 'p1', 'mcp__t3-code__t3_environment_unlink', { environmentId: 'env-remote' })).hookSpecificOutput ?? {};
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /outside the shared limit/);
});

test('T3 Code: after `--` t3 reads every word as an argument, so a message that looks like help still starts or messages a thread', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const bash = async command => (await tool(c, 'session-a', 'p1', 'Bash', { command })).hookSpecificOutput ?? {};
  for (const command of [
    "t3 thread start . -- '--help=Refactor the whole project'",
    't3 thread send thread-z -- --help',
    't3 thread send thread-z -- -h',
    "t3 thread start -- . '--version'"
  ]) {
    const out = await bash(command);
    assert.equal(out.permissionDecision, 'deny', command);
    assert.match(out.permissionDecisionReason, /outside the shared limit/, command);
  }
  // Help before it only prints.
  assert.equal((await bash('t3 thread start --help -- . go')).permissionDecision, undefined);
});

test('T3 Code: under a limit, reordering queued messages, which changes the work that starts next, is refused', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  for (const input of [
    { threadId: 'thread-z', queuedRunId: 'run-b', beforeRunId: 'run-a' },
    { queuedRunId: 'run-b', beforeRunId: null }
  ]) {
    const out = (await tool(c, 'session-a', 'p1', 'mcp__t3-code__t3_queue_reorder', input)).hookSpecificOutput ?? {};
    assert.equal(out.permissionDecision, 'deny', JSON.stringify(input));
    assert.match(out.permissionDecisionReason, /outside the shared limit/);
  }
  assert.deepEqual(
    t3Work(
      { install: { host: 'claude' }, runtime: { receipt: () => ({ state: null }) }, t3: () => null },
      { root: {}, parent: null, t3: { thread: 'a' } },
      'mcp__t3-code__t3_queue_reorder',
      {}
    ),
    { work: 'task' }
  );
  store.run({ id: 'own-queue', thread: 'thread-a', ordinal: 2, providerThread: 'pt-thread-a', status: 'queued', message: 'queued' });
  assert.deepEqual(t3Work(c, c.lookup('session-a'), 'mcp__t3-code__t3_queue_reorder', { queuedRunId: 'own-queue' }), {
    work: 'delegate',
    unjoinable: true
  });
});

test('T3 Code: under a limit, t3 commands that start a coding session (triage) or a T3 server (whose restart continues the runs it cut off) are refused', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const bash = async command => (await tool(c, 'session-a', 'p1', 'Bash', { command })).hookSpecificOutput ?? {};
  for (const command of [
    't3 triage --agent codex',
    '"$T3CODE_CLI_PATH" triage --model gpt-6.1-sol',
    't3 service restart',
    't3 service install',
    't3 update --yes',
    't3 serve --port 3773',
    't3 start',
    't3',
    't3 ./my-project',
    't3 --port 3773 --no-browser',
    'sh ~/.t3/bin/t3',
    't3 __service-launcher',
    'nix-shell shell.nix --run "t3 thread start"',
    'nix-shell -p git jq --run "t3 thread start"'
  ]) {
    const out = await bash(command);
    assert.equal(out.permissionDecision, 'deny', command);
    assert.match(out.permissionDecisionReason, /outside the shared limit/, command);
  }
  assert.deepEqual(
    t3ShellWork('exec_command', { cmd: 't3 triage --agent codex' }),
    { work: 'delegate', unjoinable: true },
    "Codex's exec_command"
  );
  for (const command of [
    't3 triage --help',
    't3 service status',
    't3 service uninstall',
    't3 doctor --dry-run',
    't3 help',
    't3 --version',
    'nix run nixpkgs#t3 -- --version',
    't3 thread list',
    '"$PYTHON" script.py',
    '$EDITOR notes.md',
    't3 trace summary'
  ])
    assert.equal((await bash(command)).permissionDecision, undefined, command);
});

test("T3 Code: t3 reads a Boolean option's negation (--no-<option>) as its option, so a server it starts with one is refused under a limit", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const bash = async command => (await tool(c, 'session-a', 'p1', 'Bash', { command })).hookSpecificOutput ?? {};
  // Each of these started 0.1.2's server; the negation of an alias (--log-ws-events) and of an option t3 lacks print its usage.
  for (const command of [
    't3 --no-tailscale-serve',
    't3 --no-no-browser --port 3773',
    't3 --no-auto-bootstrap-project-from-cwd ./my-project',
    't3 --no-log-websocket-events start',
    't3 --no-wizard serve'
  ])
    assert.equal((await bash(command)).permissionDecision, 'deny', command);
  for (const command of ['t3 --no-log-ws-events', 't3 --no-bogus'])
    assert.equal((await bash(command)).permissionDecision, undefined, command);
});

test("T3 Code: under a limit, t3 doctor that may repair and t3 connect itself (both may stop and start the background service) are refused; a dry run and connect's subcommands are not", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const bash = async command => (await tool(c, 'session-a', 'p1', 'Bash', { command })).hookSpecificOutput ?? {};
  // Without --fix doctor asks which repairs to make when it runs in a terminal, which Hurry Up cannot tell.
  for (const command of [
    't3 doctor --fix',
    't3 doctor',
    't3 doctor --fix --no-dry-run',
    't3 doctor --dry-run=false --fix',
    't3 connect',
    't3 connect --headless',
    't3 connect --base-dir ~/.t3',
    't3 up --yes',
    '"$T3CODE_CLI_PATH" up --no-connect --lan',
    't3 --lan false serve',
    '"$T3" --lan false thread start . go',
    't3 --no-lan ./project'
  ])
    assert.equal((await bash(command)).permissionDecision, 'deny', command);
  for (const command of [
    't3 doctor --dry-run',
    't3 doctor --fix --dry-run',
    't3 doctor --help',
    't3 connect status',
    't3 connect login',
    't3 connect link',
    't3 connect publish',
    't3 connect unlink',
    't3 connect logout',
    't3 up --help',
    't3 status --json',
    't3 environment list',
    't3 policy status',
    '"$T3" --lan=maybe thread start . go'
  ])
    assert.equal((await bash(command)).permissionDecision, undefined, command);
});

test("T3 Code: under a limit, launching T3's desktop app (which starts its server and the runs a shutdown cut off) is refused, also when it may already run", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const bash = async command => (await tool(c, 'session-a', 'p1', 'Bash', { command })).hookSpecificOutput ?? {};
  for (const command of [
    'open -a "T3 Code"',
    'open -a "T3 Code (Beta)"',
    'open -na "T3 Code (Nightly)" --args --inspect',
    'open -n -a "/Applications/T3 Code (Beta).app"',
    'open -b com.t3tools.t3code',
    'open -g "/Applications/T3 Code (Beta).app"',
    '"/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)"',
    '"/Applications/T3 Code.app/Contents/MacOS/T3 Code" --enable-logging',
    'open "t3code://threads/x"',
    'xdg-open t3code-dev://x',
    't3code',
    '/opt/T3\\ Code/t3code',
    '~/Applications/T3-Code-0.1.2-arm64.AppImage',
    'gtk-launch t3code',
    'start "" "C:\\Users\\me\\AppData\\Local\\Programs\\T3 Code\\T3 Code (Beta).exe"'
  ]) {
    const out = await bash(command);
    assert.equal(out.permissionDecision, 'deny', command);
    assert.match(out.permissionDecisionReason, /outside the shared limit/, command);
  }
  for (const command of [
    'open README.md',
    'open -a Safari https://t3.codes',
    'open -a TextEdit --args "T3 Code"',
    'xdg-open https://t3.codes',
    'open "T3 Code notes.txt"'
  ])
    assert.equal((await bash(command)).permissionDecision, undefined, command);
});

test('T3 Code: t3 is read as Effect reads its options: a Boolean takes a literal after it, so neither a dry run turned off nor a server option hides the command', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const bash = async command => (await tool(c, 'session-a', 'p1', 'Bash', { command })).hookSpecificOutput ?? {};
  for (const command of [
    't3 doctor --dry-run false --fix',
    't3 doctor --dry-run=0',
    't3 doctor --dry-run n --fix',
    '"$T3CODE_CLI_PATH" --tailscale-serve false thread start . go',
    '"$T3" --tailscale-serve thread start . go',
    '"$T3" --port 3773 --no-browser on thread send thread-z go',
    't3 --wizard yes auth session issue',
    't3 --log-level debug --tailscale-serve 1 ./my-project'
  ])
    assert.equal((await bash(command)).permissionDecision, 'deny', command);
  // A dry run however t3 reads it; a negation given a value, or an option given none or one it lacks, is an error.
  for (const command of [
    't3 doctor --dry-run=1',
    't3 doctor --dry-run yes --fix',
    't3 doctor --fix --dry-run on',
    't3 doctor --dry-run=y',
    't3 doctor --no-dry-run=1',
    't3 --no-tailscale-serve false thread start . go',
    '"$T3" --port --no-browser thread start . go',
    '"$T3" --tailscale-serve=maybe thread start . go',
    't3 doctor --fix --verbose'
  ])
    assert.equal((await bash(command)).permissionDecision, undefined, command);
});

test('T3 Code: of an option t3 is given twice the first counts, as in Effect (parseFlag takes the first value)', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const bash = async command => (await tool(c, 'session-a', 'p1', 'Bash', { command })).hookSpecificOutput ?? {};
  for (const command of [
    't3 doctor --fix --dry-run 0 --dry-run 1',
    't3 doctor --dry-run=false --dry-run',
    't3 doctor --no-dry-run --dry-run --fix'
  ])
    assert.equal((await bash(command)).permissionDecision, 'deny', command);
  for (const command of ['t3 doctor --fix --dry-run 1 --dry-run 0', 't3 doctor --dry-run --no-dry-run'])
    assert.equal((await bash(command)).permissionDecision, undefined, command);
});

test('T3 Code: macOS open is read as getopt reads it (attached and clustered values, long options, file URLs); revealing the app or asking gio about its scheme launches nothing', async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const bash = async command => (await tool(c, 'session-a', 'p1', 'Bash', { command })).hookSpecificOutput ?? {};
  for (const command of [
    'open -bcom.t3tools.t3code',
    'open -a"T3 Code (Beta)"',
    'open -ga"T3 Code"',
    'open -nb com.t3tools.t3code',
    'open --new --background -a "T3 Code (Nightly)"',
    'open "file:///Applications/T3%20Code%20(Beta).app"',
    'open file:///Applications/T3%20Code%20%28Beta%29.app',
    'open "file://localhost/Applications/T3%20Code.app/"',
    'open -u t3code://threads/x',
    'open --url=t3code://x',
    'open --env FOO=1 -a "T3 Code"',
    'xdg-open file:///opt/T3%20Code/t3code',
    'gio open t3code://x',
    'gio launch /usr/share/applications/t3code.desktop',
    'open README.md -a "T3 Code" --args -R'
  ])
    assert.equal((await bash(command)).permissionDecision, 'deny', command);
  for (const command of [
    'open -R "/Applications/T3 Code (Beta).app"',
    'open --reveal -a "T3 Code"',
    'open --rev "/Applications/T3 Code (Beta).app"',
    'open -gR "/Applications/T3 Code.app"',
    'gio mime x-scheme-handler/t3code',
    'gio mime x-scheme-handler/t3code t3code.desktop',
    'open -s T3 -h T3Code.h',
    'open --stdout "/tmp/T3 Code.app" README.md'
  ])
    assert.equal((await bash(command)).permissionDecision, undefined, command);
});

test("T3 Code: a program Hurry Up cannot name is t3 only where its arguments are t3's: a command after its options, not words an ordinary script is given", async t => {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store);
  turn(store, { text: 'HURRY UP 10m\nShip it.' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP 10m\nShip it.');
  const bash = async command => (await tool(c, 'session-a', 'p1', 'Bash', { command })).hookSpecificOutput ?? {};
  for (const command of [
    '"$PYTHON" script.py thread start',
    '$PYTHON -u script.py thread send x go',
    '${TOOL:-make} build thread start',
    '"$RUNNER" run auth session issue',
    't3 project add pair'
  ])
    assert.equal((await bash(command)).permissionDecision, undefined, command);
  // t3's own options are not the command: its global --log-level anywhere, and the root command's before the subcommand (t3
  // then only prints its usage, but such a command is refused all the same).
  for (const command of [
    '"$T3" --log-level=debug thread start . go',
    't3 thread --log-level debug start . go',
    't3 --port 3773 --no-browser auth session issue',
    '$T3 --base-dir ~/.t3 pair'
  ])
    assert.equal((await bash(command)).permissionDecision, 'deny', command);
});

test("T3 Code: T3 tool names are classified only for T3's server", async t => {
  const c = { install: { host: 'claude' }, runtime: { receipt: () => ({ state: null }) }, t3: () => null };
  const b = { root: {}, parent: null, t3: { thread: 'a', run: 'r', request: 'r', instance: 'claudeAgent' } };
  assert.equal(t3Work(c, b, 'Bash', {}), null);
  assert.deepEqual(t3Work(c, b, 'mcp__t3-code__delegate_task', { target: { model: 'opus' } }), { work: 'delegate' });
  assert.deepEqual(t3Work(c, b, 'mcp__t3-code__delegate_task', { target: { driverKind: 'codex' } }), {
    work: 'delegate',
    unjoinable: true
  });
  assert.deepEqual(
    t3Work(c, { ...b, parent: 'p' }, 'mcp__t3-code__delegate_task', {}),
    { work: 'delegate', unjoinable: true },
    "a helper's own helper could not join"
  );
  for (const name of ['t3_thread_interrupt', 't3_workflow_stop'])
    assert.deepEqual(t3Work(c, b, `mcp__t3-code__${name}`, {}), { work: 'close' }, name);
  // Without a limit, closing is ordinary T3 work and needs no ownership proof.
  const dir = temp(t),
    db = t3(dir),
    local = controller(dir, db);
  turn(db, { thread: 't', text: 'Ordinary work.' });
  await prompt(local, 'session-a', 'p1', 'Ordinary work.');
  db.run({ id: 'q', thread: 't', ordinal: 2, providerThread: 'pt-t', status: 'queued', message: 'queued' });
  db.subagent({ id: 'flow', parent: 't', run: 'run-1', child: null, origin: 'provider_native' });
  for (const [name, args] of [
    ['t3_thread_interrupt', {}],
    ['t3_workflow_stop', { threadId: 't', subagentId: 'flow' }],
    ['t3_thread_interrupt', { threadId: 't' }],
    ['t3_queue', { action: 'cancel', queuedRunId: 'q' }],
    ['t3_queue_cancel', { queuedRunId: 'q' }]
  ]) {
    assert.deepEqual(t3Work(c, b, `mcp__t3-code__${name}`, { ...args, environmentId: 'env-remote' }), { work: 'close' }, name);
    assert.deepEqual(t3Work(local, local.lookup('session-a'), `mcp__t3-code__${name}`, args), { work: 'close' }, name);
  }
  for (const name of ['write_pull_request_guides', 't3_pending_request_respond'])
    assert.deepEqual(t3Work(c, b, `mcp__t3-code__${name}`, {}), { work: 'delegate', unjoinable: true }, name);
  for (const name of ['orchestrator_capabilities', 'read_pull_request_guide'])
    assert.deepEqual(t3Work(c, b, `mcp__t3-code__${name}`, {}), { work: 'task' }, name);
  assert.deepEqual(
    t3Work(c, b, 'mcp__t3-code__t3_queue', { action: 'constructor' }),
    { work: 'delegate', unjoinable: true },
    'an action T3 does not list'
  );
});

test("T3 Code: a Claude helper's own session, and the turns T3 continues, count toward a cost limit", async t => {
  const dir = temp(t),
    c = new Controller(configFor(dir, 'claude'), clockOptions);
  c.t3Found = null;
  const data = { anthropic: { models: { one: { cost: { input: 1, output: 2 } } } } };
  c.price = async (provider, model) => {
    try {
      return snapshot(data, provider, model, '2026-09-22T00:00:00.000Z');
    } catch {
      return null;
    }
  };
  const version = contract('claude').versions.at(-1),
    append = (path, ...rows) => appendFileSync(path, rows.map(r => JSON.stringify({ version, ...r }) + '\n').join(''));
  const reply = (session, request, call) => ({
    type: 'assistant',
    uuid: `a-${request}`,
    parentUuid: 'u',
    sessionId: session,
    message: {
      id: request,
      model: 'one',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: call }],
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    }
  });
  const root = c.receive('root', 'turn', 'HURRYUP $5', {
    t3: { thread: 'thread-a', run: 'run-1', request: 'run-1', instance: 'claudeAgent' }
  });
  const helper = c.attach(root, 'helper', 'h1', { t3: { thread: 'thread-b', instance: 'claudeAgent', helperOf: 'thread-a' } });
  const helperPath = join(dir, 'helper.jsonl'),
    rootPath = join(dir, 'root.jsonl');
  append(
    helperPath,
    { type: 'user', uuid: 'u', promptId: 'h1', sessionId: 'helper', message: { role: 'user', content: 'x' } },
    reply('helper', 'r-h', 'call-h')
  );
  await syncTranscript(c, helper, { hook_event_name: 'PreToolUse', tool_use_id: 'call-h', transcript_path: helperPath }, { env: {} });
  let state = c.runtime.read(root.root);
  assert.deepEqual(total(state.ledger, state.expected), { ...total(state.ledger, state.expected), known: true, amount: '140000' });
  // A turn T3 starts to continue the request (a new prompt id in the root's own transcript).
  const continued = c.continueRoot('root', 'turn-2', undefined, {
    thread: 'thread-a',
    run: 'run-2',
    request: 'run-1',
    instance: 'claudeAgent'
  });
  append(
    rootPath,
    { type: 'user', uuid: 'u1', promptId: 'turn', sessionId: 'root', message: { role: 'user', content: 'x' } },
    { type: 'user', uuid: 'u', promptId: 'turn-2', sessionId: 'root', message: { role: 'user', content: 'y' } },
    reply('root', 'r-2', 'call-r')
  );
  await syncTranscript(c, continued, { hook_event_name: 'PreToolUse', tool_use_id: 'call-r', transcript_path: rootPath }, { env: {} });
  state = c.runtime.read(root.root);
  assert.equal(total(state.ledger, state.expected).amount, '280000');
  // An earlier continued turn's last usage, written after the next turn began, is still read.
  const third = c.continueRoot('root', 'turn-3');
  append(
    rootPath,
    { type: 'user', uuid: 'u3', promptId: 'turn-3', sessionId: 'root', message: { role: 'user', content: 'z' } },
    { ...reply('root', 'r-late', 'call-late'), uuid: 'a-late', parentUuid: 'a-r-2' }
  );
  await syncTranscript(c, third, { hook_event_name: 'UserPromptSubmit', transcript_path: rootPath }, { env: {} });
  state = c.runtime.read(root.root);
  assert.equal(total(state.ledger, state.expected).amount, '420000');
  // However many turns continue the request, an early one's last usage is still read.
  let last = third;
  for (let i = 4; i < 74; i++) last = c.continueRoot('root', `turn-${i}`);
  append(rootPath, { ...reply('root', 'r-later', 'call-later'), uuid: 'a-later', parentUuid: 'a-r-2' });
  await syncTranscript(c, last, { hook_event_name: 'UserPromptSubmit', transcript_path: rootPath }, { env: {} });
  state = c.runtime.read(root.root);
  assert.equal(total(state.ledger, state.expected).amount, '560000');
  // Beyond the most turns a request keeps, the cost so far is unknown instead of missing a turn's usage.
  // This cap lives in the on-disk request receipt, independent of the SQLite run history.
  // Seed only its interior in a single store transaction and exercise the actual cap on both sides.
  c.runtime.store.transaction(root.root, receipt => {
    for (let i = receipt.turns.length; i < CONTINUED_CAP - 1; i++) receipt.turns.push(`fill-${i}`);
    return { value: receipt };
  });
  assert.equal(c.runtime.continued(root.root, `fill-${CONTINUED_CAP - 1}`), true);
  assert.equal(c.runtime.receipt(root.root).turns.length, CONTINUED_CAP);
  state = c.runtime.read(root.root);
  assert.equal(total(state.ledger, state.expected).amount, '560000');
  c.continueRoot('root', 'turn-over');
  state = c.runtime.read(root.root);
  assert.equal(total(state.ledger, state.expected).known, false);
});

test('Continued turns: recorded with the request before the turn is kept, and only where the transcript is read by turn', async t => {
  const dir = temp(t),
    c = new Controller(configFor(dir, 'claude'), clockOptions);
  c.t3Found = null;
  const root = c.receive('root', 'turn', 'HURRY UP 10m\nGo.');
  // A failed write leaves the turn unseen: the next hook of that turn records it.
  const continued = c.runtime.continued;
  c.runtime.continued = () => {
    throw new Error('locked');
  };
  assert.throws(() => c.continueRoot('root', 'turn-2'));
  c.runtime.continued = continued;
  assert.equal(c.lookup('root', 'turn-2'), null);
  c.continueRoot('root', 'turn-2');
  assert.deepEqual(c.runtime.receipt(root.root).turns, ['turn-2']);
  // Pi counts usage at each model call, not from its transcript: nothing is recorded, and no turn limit applies.
  const pi = new Controller(configFor(temp(t), 'pi'), clockOptions);
  pi.t3Found = null;
  const own = pi.receive('root', 'turn', 'HURRY UP 10m\nGo.');
  pi.continueRoot('root', 'turn-2');
  assert.equal(pi.runtime.receipt(own.root).turns, undefined);
});

test("T3 Code: Claude's first tool call under a cost limit is estimated with the model T3 started it with, before its response is in the transcript", async t => {
  const saved = { model: process.env.ANTHROPIC_MODEL, base: process.env.ANTHROPIC_BASE_URL };
  t.after(() => {
    for (const [k, v] of [
      ['ANTHROPIC_MODEL', saved.model],
      ['ANTHROPIC_BASE_URL', saved.base]
    ])
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });
  delete process.env.ANTHROPIC_MODEL;
  delete process.env.ANTHROPIC_BASE_URL;
  const data = { anthropic: { models: { one: { cost: { input: 1, output: 2 } }, two: { cost: { input: 3, output: 4 } } } } },
    text = 'HURRY UP $5\nShip it.';
  // --model overrides ANTHROPIC_MODEL, as in Claude Code.
  for (const [args, env, model] of [
    ['claude --output-format stream-json --model one --input-format stream-json', undefined, 'one'],
    ['claude --model=one', 'two', 'one'],
    ['claude --output-format stream-json', 'two', 'two'],
    ['claude --output-format stream-json', undefined, null]
  ]) {
    if (env) process.env.ANTHROPIC_MODEL = env;
    else delete process.env.ANTHROPIC_MODEL;
    const dir = temp(t),
      store = t3(dir),
      c = controller(dir, store, 'claude', args),
      path = join(dir, 'session-a.jsonl'),
      allowed = Boolean(model);
    c.price = async (provider, model) => {
      try {
        return snapshot(data, provider, model, '2026-09-22T00:00:00.000Z');
      } catch {
        return null;
      }
    };
    // Only the prompt is written when the first tool call's hook runs.
    writeFileSync(
      path,
      JSON.stringify({
        version: contract('claude').versions.at(-1),
        type: 'user',
        uuid: 'u',
        promptId: 'p1',
        sessionId: 'session-a',
        message: { role: 'user', content: text }
      }) + '\n'
    );
    turn(store, { text });
    await hook(c, { hook_event_name: 'UserPromptSubmit', session_id: 'session-a', prompt_id: 'p1', prompt: text, transcript_path: path });
    const out = await hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      prompt_id: 'p1',
      cwd: '/t3-project',
      tool_name: 'Bash',
      tool_use_id: 'call-first',
      tool_input: { command: 'ls' },
      transcript_path: path
    });
    assert.equal(out.hookSpecificOutput?.permissionDecision, allowed ? undefined : 'deny', args);
    const state = c.runtime.read(c.lookup('session-a').root),
      cost = total(state.ledger, state.expected);
    assert.equal(cost.known, allowed, args);
    if (allowed)
      assert.deepEqual(
        [...new Set(Object.values(state.ledger).map(({ observation: o }) => `${o.basis} ${o.model}`))],
        [`approximate ${model}`],
        args
      );
  }
});

test("T3 Code: Claude Code's model is read from its own --model, again for each new process, and never from another argument's value", async t => {
  const saved = { model: process.env.ANTHROPIC_MODEL, base: process.env.ANTHROPIC_BASE_URL };
  t.after(() => {
    for (const [k, v] of [
      ['ANTHROPIC_MODEL', saved.model],
      ['ANTHROPIC_BASE_URL', saved.base]
    ])
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });
  delete process.env.ANTHROPIC_MODEL;
  delete process.env.ANTHROPIC_BASE_URL;
  const data = { anthropic: { models: { one: { cost: { input: 1, output: 2 } }, two: { cost: { input: 100, output: 200 } } } } };
  const priced = c => {
    c.price = async (provider, model) => {
      try {
        return snapshot(data, provider, model, '2026-09-22T00:00:00.000Z');
      } catch {
        return null;
      }
    };
  };
  const text = 'HURRY UP $5\nShip it.';
  // More than one --model leaves the model unknown, whatever ANTHROPIC_MODEL names.
  for (const [first, next, env, expected] of [
    ['claude --model one', 'claude --model=two --verbose', undefined, { provider: 'anthropic', model: 'two' }],
    ['claude --model one', 'claude --append-system-prompt Notes: --model one is an example --model two', undefined, {}],
    ['claude --model two', 'claude --append-system-prompt Notes: --model two is an example --model one', 'one', {}]
  ]) {
    if (env) process.env.ANTHROPIC_MODEL = env;
    else delete process.env.ANTHROPIC_MODEL;
    const dir = temp(t),
      store = t3(dir),
      c = controller(dir, store, 'claude', first);
    priced(c);
    turn(store, { text });
    await prompt(c, 'session-a', 'p1', text);
    assert.deepEqual(c.selectedModel(c.lookup('session-a')), { provider: 'anthropic', model: first.split(' ').at(-1) });
    await stop(c, 'session-a', 'p1');
    store.finish('run-1');
    // T3 runs the session again in a new process of the CLI.
    c.t3Found = { ...c.t3Found, args: next };
    turn(store, { run: 'run-2', ordinal: 2, text });
    await prompt(c, 'session-a', 'p2', text);
    assert.deepEqual(c.selectedModel(c.lookup('session-a')), expected, next);
  }
  // A new process's model the catalog does not price leaves estimates unpriced: the first tool call before any usage is
  // written is refused under the cost limit, not estimated with the old model's price.
  delete process.env.ANTHROPIC_MODEL;
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store, 'claude', 'claude --model one');
  priced(c);
  turn(store, { text });
  await prompt(c, 'session-a', 'p1', text);
  await stop(c, 'session-a', 'p1');
  store.finish('run-1');
  c.t3Found = { ...c.t3Found, args: 'claude --model missing-from-catalog' };
  turn(store, { run: 'run-2', ordinal: 2, text });
  const path = join(dir, 'session-a.jsonl');
  writeFileSync(
    path,
    JSON.stringify({
      version: contract('claude').versions.at(-1),
      type: 'user',
      uuid: 'u2',
      sessionId: 'session-a',
      promptId: 'p2',
      message: { role: 'user', content: text }
    }) + '\n'
  );
  await hook(c, { hook_event_name: 'UserPromptSubmit', session_id: 'session-a', prompt_id: 'p2', prompt: text, transcript_path: path });
  const out = await hook(c, {
    hook_event_name: 'PreToolUse',
    session_id: 'session-a',
    prompt_id: 'p2',
    tool_name: 'Bash',
    tool_use_id: 'new-first-tool',
    tool_input: { command: 'ls' },
    transcript_path: path
  });
  assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny');
  // So is a helper's in a new process that names no model: until the root's response names the model it runs, the helper is
  // not priced with the model the earlier process ran.
  const restarted = async () => {
    const dir = temp(t),
      store = t3(dir),
      d = controller(dir, store, 'claude', 'claude --model one');
    priced(d);
    turn(store, { text });
    await prompt(d, 'session-a', 'p1', text);
    await stop(d, 'session-a', 'p1');
    store.finish('run-1');
    d.t3Found = { ...d.t3Found, args: 'claude --verbose' };
    turn(store, { run: 'run-2', ordinal: 2, text });
    const path = join(dir, 'session-a.jsonl'),
      version = contract('claude').versions.at(-1);
    writeFileSync(
      path,
      JSON.stringify({
        version,
        type: 'user',
        uuid: 'u2',
        sessionId: 'session-a',
        promptId: 'p2',
        message: { role: 'user', content: text }
      }) + '\n'
    );
    await hook(d, { hook_event_name: 'UserPromptSubmit', session_id: 'session-a', prompt_id: 'p2', prompt: text, transcript_path: path });
    const respond = () =>
      appendFileSync(
        path,
        JSON.stringify({
          version,
          type: 'assistant',
          uuid: 'a2',
          parentUuid: 'u2',
          sessionId: 'session-a',
          message: {
            id: 'r2',
            model: 'two',
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'task' }],
            usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
          }
        }) + '\n'
      );
    const tool = (id, agent) =>
      hook(d, {
        hook_event_name: 'PreToolUse',
        session_id: 'session-a',
        prompt_id: 'p2',
        ...(agent ? { agent_id: agent } : {}),
        tool_name: agent ? 'Bash' : 'Task',
        tool_use_id: id,
        tool_input: { command: 'ls' },
        transcript_path: path
      });
    const helper = () =>
      hook(d, {
        hook_event_name: 'SubagentStart',
        session_id: 'session-a',
        prompt_id: 'p2',
        agent_id: 'helper',
        agent_type: 'general-purpose',
        transcript_path: path
      });
    return { d, respond, tool, helper };
  };
  const early = await restarted();
  await early.helper();
  const before = await early.tool('helper-first-tool', 'helper');
  assert.deepEqual([early.d.selectedModel(early.d.lookup('helper')), before.hookSpecificOutput?.permissionDecision], [{}, 'deny']);
  // The root's response that starts the helper names the model, which the helper's estimates use.
  const late = await restarted();
  late.respond();
  const task = await late.tool('task');
  await late.helper();
  const after = await late.tool('helper-first-tool', 'helper');
  assert.deepEqual(
    [
      late.d.selectedModel(late.d.lookup('helper')),
      task.hookSpecificOutput?.permissionDecision,
      after.hookSpecificOutput?.permissionDecision
    ],
    [{ provider: 'anthropic', model: 'two' }, undefined, undefined]
  );
});
test('T3 Code: a helper and a new CLI process are priced with the model the session runs now, not one an earlier session or process ran', async t => {
  const data = { anthropic: { models: { one: { cost: { input: 1, output: 2 } }, two: { cost: { input: 100, output: 200 } } } } };
  const priced = c => {
    c.price = async (provider, model) => {
      try {
        return snapshot(data, provider, model, '2026-09-22T00:00:00.000Z');
      } catch {
        return null;
      }
    };
  };
  const rows = (path, list) => writeFileSync(path, list.map(r => JSON.stringify(r) + '\n').join(''));
  const saved = { model: process.env.ANTHROPIC_MODEL, base: process.env.ANTHROPIC_BASE_URL };
  t.after(() => {
    for (const [k, v] of [
      ['ANTHROPIC_MODEL', saved.model],
      ['ANTHROPIC_BASE_URL', saved.base]
    ])
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });
  delete process.env.ANTHROPIC_MODEL;
  delete process.env.ANTHROPIC_BASE_URL;
  // Claude: the user's answer moves the request to a new native session in a new process that names no model; its response
  // names `two`. Its native helper's first tool is priced with `two`, not the `one` the first session ran.
  {
    const dir = temp(t),
      store = t3(dir),
      c = controller(dir, store, 'claude', 'claude --model one');
    priced(c);
    const version = contract('claude').versions.at(-1);
    const user = (session, turn, text) => ({
      version,
      type: 'user',
      uuid: `u-${turn}`,
      sessionId: session,
      promptId: turn,
      message: { role: 'user', content: text }
    });
    const reply = (session, turn, request, model, call) => ({
      version,
      type: 'assistant',
      uuid: `a-${request}`,
      sessionId: session,
      parentUuid: `u-${turn}`,
      message: {
        id: request,
        model,
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: call }],
        usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
      }
    });
    const text = 'HURRY UP 1m 2m\nHURRY UP, spend at most $1 or $2. Ship it.',
      first = join(dir, 'session-a.jsonl');
    turn(store, { text });
    rows(first, [user('session-a', 'p1', text), reply('session-a', 'p1', 'r1', 'one', 'first-task')]);
    await hook(c, { hook_event_name: 'UserPromptSubmit', session_id: 'session-a', prompt_id: 'p1', prompt: text, transcript_path: first });
    assert.ok(c.question(c.lookup('session-a')));
    await hook(c, { hook_event_name: 'Stop', session_id: 'session-a', prompt_id: 'p1', transcript_path: first });
    store.finish('run-1');
    c.t3Found = { ...c.t3Found, args: 'claude --verbose' };
    store.providerThread({ id: 'pt-b', thread: 'thread-a', native: 'session-b' });
    store.run({ id: 'run-2', thread: 'thread-a', ordinal: 2, providerThread: 'pt-b', message: 'answer' });
    store.message({ id: 'answer', thread: 'thread-a', run: 'run-2', text: 'HURRY UP $1' });
    const path = join(dir, 'session-b.jsonl');
    rows(path, [user('session-b', 'p2', 'HURRY UP $1'), reply('session-b', 'p2', 'r2', 'two', 'task')]);
    await hook(c, {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'session-b',
      prompt_id: 'p2',
      prompt: 'HURRY UP $1',
      transcript_path: path
    });
    await hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: 'session-b',
      prompt_id: 'p2',
      tool_name: 'Task',
      tool_use_id: 'task',
      tool_input: {},
      transcript_path: path
    });
    await hook(c, {
      hook_event_name: 'SubagentStart',
      session_id: 'session-b',
      prompt_id: 'p2',
      agent_id: 'helper',
      agent_type: 'general-purpose',
      transcript_path: path
    });
    const out = await hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: 'session-b',
      prompt_id: 'p2',
      agent_id: 'helper',
      tool_name: 'Bash',
      tool_use_id: 'helper-first',
      tool_input: { command: 'x'.repeat(100000) },
      transcript_path: path
    });
    const helper = c.lookup('helper');
    assert.deepEqual(
      [
        c.selectedModel(helper),
        c.runtime.read(helper.root).triggered,
        /reached or exceeded/.test(out.hookSpecificOutput?.additionalContext ?? '')
      ],
      [{ provider: 'anthropic', model: 'two' }, true, true]
    );
  }
  // Codex: a response the old process wrote, which none of its hooks read, names `one`; the new process runs `two`.
  {
    const dir = temp(t),
      store = t3(dir),
      c = controller(dir, store, 'codex', 'codex app-server');
    priced(c);
    c.hostLookup = null;
    c.hostProcess = { pid: 999991, boot: 'boot', mono: 1000 };
    const counts = n => ({
      input_tokens: n,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0
    });
    const context = (id, model) => ({ type: 'turn_context', payload: { turn_id: id, model } });
    const text = 'HURRY UP $1\nShip it.',
      path = join(dir, 'session-a.jsonl');
    turn(store, { text, driver: 'codex', instance: 'codex' });
    rows(path, [
      { type: 'session_meta', payload: { id: 'session-a', model_provider: 'anthropic', cli_version: contract('codex').versions.at(-1) } },
      context('p1', 'one')
    ]);
    await hook(c, {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'session-a',
      turn_id: 'p1',
      prompt: text,
      model: 'one',
      transcript_path: path
    });
    appendFileSync(
      path,
      [
        { type: 'response_item', payload: { type: 'function_call', call_id: 'old-tool' } },
        { type: 'token_usage_record', payload: { thread_id: 'session-a', turn_id: 'p1', response_id: 'old', usage: counts(100) } },
        { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: counts(100), last_token_usage: counts(100) } } }
      ]
        .map(r => JSON.stringify(r) + '\n')
        .join('')
    );
    store.finish('run-1');
    turn(store, { run: 'run-2', ordinal: 2, text: 'Continue', createdBy: 'agent', creationSource: 'server', notification: {} });
    c.hostProcess = { pid: 999992, boot: 'boot', mono: 1000 };
    appendFileSync(path, JSON.stringify(context('p2', 'two')) + '\n');
    await hook(c, {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'session-a',
      turn_id: 'p2',
      prompt: 'Continue',
      model: 'two',
      transcript_path: path
    });
    appendFileSync(path, JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'new-tool' } }) + '\n');
    const out = await hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      turn_id: 'p2',
      tool_name: 'exec_command',
      tool_use_id: 'new-tool',
      tool_input: { cmd: 'x'.repeat(100000) },
      model: 'two',
      transcript_path: path
    });
    const b = c.lookup('session-a');
    assert.deepEqual(
      [c.selectedModel(b), c.runtime.read(b.root).triggered, /reached or exceeded/.test(out.hookSpecificOutput?.additionalContext ?? '')],
      [{ provider: 'anthropic', model: 'two' }, true, true]
    );
  }
});
test('T3 Code: a Codex model changed between turns of one CLI process prices the next tool; one without a price leaves its estimate unknown', async t => {
  const data = { anthropic: { models: { one: { cost: { input: 1, output: 2 } }, two: { cost: { input: 100, output: 200 } } } } };
  const counts = n => ({
    input_tokens: n,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0
  });
  const context = (id, model) => ({ type: 'turn_context', payload: { turn_id: id, model } }),
    append = (path, list) => appendFileSync(path, list.map(r => JSON.stringify(r) + '\n').join(''));
  // unread: the turn's hooks name no rollout, so the provider of the model they name is unknown.
  for (const [next, unread] of [
    ['two', false],
    ['three', false],
    ['two', true]
  ]) {
    const dir = temp(t),
      store = t3(dir),
      c = controller(dir, store, 'codex', 'codex app-server');
    c.price = async (provider, model) => {
      try {
        return snapshot(data, provider, model, '2026-09-22T00:00:00.000Z');
      } catch {
        return null;
      }
    };
    c.hostLookup = null;
    c.hostProcess = { pid: 999991, boot: 'boot', mono: 1000 };
    const text = 'HURRY UP $1\nShip it.',
      path = join(dir, 'session-a.jsonl');
    turn(store, { text, driver: 'codex', instance: 'codex' });
    writeFileSync(path, '');
    append(path, [
      { type: 'session_meta', payload: { id: 'session-a', model_provider: 'anthropic', cli_version: contract('codex').versions.at(-1) } },
      context('p1', 'one')
    ]);
    await hook(c, {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'session-a',
      turn_id: 'p1',
      prompt: text,
      model: 'one',
      transcript_path: path
    });
    append(path, [
      { type: 'response_item', payload: { type: 'function_call', call_id: 'old-tool' } },
      { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: counts(100), last_token_usage: counts(100) } } }
    ]);
    await hook(c, { hook_event_name: 'Stop', session_id: 'session-a', turn_id: 'p1', model: 'one', transcript_path: path });
    store.finish('run-1');
    // T3 starts the next turn in the same process with another model.
    turn(store, { run: 'run-2', ordinal: 2, text: 'Continue', createdBy: 'agent', creationSource: 'server', notification: {} });
    append(path, [context('p2', next)]);
    const rollout = unread ? {} : { transcript_path: path };
    await hook(c, {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'session-a',
      turn_id: 'p2',
      prompt: 'Continue',
      model: next,
      ...rollout
    });
    append(path, [{ type: 'response_item', payload: { type: 'function_call', call_id: 'new-tool' } }]);
    const out = await hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      turn_id: 'p2',
      tool_name: 'exec_command',
      tool_use_id: 'new-tool',
      tool_input: { cmd: 'x'.repeat(100000) },
      model: next,
      ...rollout
    });
    const b = c.lookup('session-a'),
      state = c.runtime.read(b.root);
    // `two` crosses the limit; `three`, with no price, and `two` from an unknown provider are never estimated with the `one` the
    // process ran before: unknown, refused.
    const crossed = next === 'two' && !unread;
    assert.deepEqual(
      [c.selectedModel(b), state.triggered, /reached or exceeded/.test(out.hookSpecificOutput?.additionalContext ?? '')],
      crossed ? [{ provider: 'anthropic', model: 'two' }, true, true] : [{}, false, false],
      `${next} ${unread}`
    );
    if (!crossed)
      assert.deepEqual([out.hookSpecificOutput?.permissionDecision, total(state.ledger, state.expected).known], ['deny', false]);
  }
});
test("T3 Code: a native helper of a delegated task is written in that task's session: its usage and model are read there, its late usage too", async t => {
  // Its usage is priced as Anthropic's: a base URL inherited from the shell would name another endpoint.
  const base = process.env.ANTHROPIC_BASE_URL;
  t.after(() => {
    if (base === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = base;
  });
  delete process.env.ANTHROPIC_BASE_URL;
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store, 'claude', 'claude --model one');
  const data = { anthropic: { models: { one: { cost: { input: 1, output: 2 } }, two: { cost: { input: 100, output: 200 } } } } };
  c.price = async (provider, model) => {
    try {
      return snapshot(data, provider, model, '2026-09-22T00:00:00.000Z');
    } catch {
      return null;
    }
  };
  const version = contract('claude').versions.at(-1),
    rows = (path, list) => writeFileSync(path, list.map(r => JSON.stringify({ version, ...r }) + '\n').join(''));
  const user = (session, turn, text = 'Continue') => ({
    type: 'user',
    uuid: `u-${turn}`,
    sessionId: session,
    promptId: turn,
    message: { role: 'user', content: text }
  });
  const reply = (session, turn, request, model, call, n = 100) => ({
    type: 'assistant',
    uuid: `a-${request}`,
    sessionId: session,
    parentUuid: `u-${turn}`,
    message: {
      id: request,
      model,
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: call }],
      usage: { input_tokens: n, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    }
  });
  const text = 'HURRY UP $1\nShip it.',
    rootPath = join(dir, 'session-a.jsonl');
  c.hostLookup = null;
  c.hostProcess = { pid: 999991, boot: 'boot', mono: 1000 };
  turn(store, { text });
  rows(rootPath, [user('session-a', 'p1', text), reply('session-a', 'p1', 'root-r', 'one', 'delegate')]);
  await hook(c, { hook_event_name: 'UserPromptSubmit', session_id: 'session-a', prompt_id: 'p1', prompt: text, transcript_path: rootPath });
  // The delegated task runs in its own process and session; its native helper is written in that session.
  store.subagent({ id: 'delegated', parent: 'thread-a', run: 'run-1', child: 'thread-b' });
  turn(store, {
    thread: 'thread-b',
    native: 'session-b',
    run: 'run-b',
    text: 'Review',
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  c.hostProcess = { pid: 999992, boot: 'boot', mono: 1000 };
  const path = join(dir, 'session-b.jsonl');
  rows(path, [user('session-b', 'p2', 'Review'), reply('session-b', 'p2', 'r2', 'one', 'task')]);
  await hook(c, { hook_event_name: 'UserPromptSubmit', session_id: 'session-b', prompt_id: 'p2', prompt: 'Review', transcript_path: path });
  await hook(c, {
    hook_event_name: 'PreToolUse',
    session_id: 'session-b',
    prompt_id: 'p2',
    tool_name: 'Task',
    tool_use_id: 'task',
    tool_input: {},
    transcript_path: path
  });
  await hook(c, { hook_event_name: 'SubagentStart', session_id: 'session-b', prompt_id: 'p2', agent_id: 'kid', transcript_path: path });
  const kidPath = join(dir, 'session-b', 'subagents', 'agent-kid.jsonl');
  mkdirSync(dirname(kidPath), { recursive: true });
  const kidRows = [
    { ...user('session-b', 'kid-turn'), agentId: 'kid' },
    { ...reply('session-b', 'kid-turn', 'kid-r', 'two', 'kid-work'), agentId: 'kid' }
  ];
  rows(kidPath, kidRows);
  await hook(c, {
    hook_event_name: 'PreToolUse',
    session_id: 'session-b',
    prompt_id: 'p2',
    agent_id: 'kid',
    tool_name: 'Bash',
    tool_use_id: 'kid-work',
    tool_input: { command: 'x' },
    transcript_path: path
  });
  const kid = c.lookup('kid'),
    cost = () => {
      const s = c.runtime.read(kid.root);
      return total(s.ledger, s.expected);
    };
  assert.deepEqual(
    [kid.parentSession, c.selectedModel(kid), cost().known, cost().amount],
    ['session-b', { provider: 'anthropic', model: 'two' }, true, '14280000']
  );
  await hook(c, { hook_event_name: 'SubagentStop', session_id: 'session-b', prompt_id: 'p2', agent_id: 'kid', transcript_path: path });
  // Its last response, written after its own last hook, is read by the task's next hook.
  rows(kidPath, [...kidRows, { ...reply('session-b', 'kid-turn', 'kid-last', 'two', 'kid-end', 20000), agentId: 'kid' }]);
  await hook(c, {
    hook_event_name: 'PreToolUse',
    session_id: 'session-b',
    prompt_id: 'p2',
    tool_name: 'Bash',
    tool_use_id: 'after',
    tool_input: { command: 'x' },
    transcript_path: path
  });
  assert.deepEqual([cost().known, c.runtime.read(kid.root).triggered], [true, true]);
});
test("T3 Code: a Codex helper's input to the main agent of a delegated task's process is not refused while the request waits for the user's answer", async t => {
  const dir = temp(t),
    c = new Controller(configFor(dir, 'codex'), clockOptions);
  c.t3Found = null;
  const root = c.receive('session-a', 'p1', 'HURRY UP 30m\nFix it.', {
    t3: { thread: 'thread-a', run: 'run-1', request: 'run-1', instance: 'codex' }
  });
  const task = c.attach(root, 'session-b', 'task-turn', {
    t3: { thread: 'thread-b', run: 'run-b', instance: 'codex', helperOf: 'thread-a' }
  });
  const kid = c.attach(task, 'kid', 'kid-turn'),
    grandkid = c.attach(kid, 'grandkid', 'grandkid-turn'),
    own = c.attach(root, 'own', 'own-turn');
  assert.deepEqual([kid.parentSession, grandkid.parentSession, own.parentSession], ['session-b', 'session-b', undefined]);
  // The user's next message in the main session asks Hurry Up's question.
  await hook(c, {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'session-a',
    turn_id: 'p2',
    prompt: 'HURRY UP 1m 2m\nHURRY UP, keep it quick'
  });
  assert.ok(c.question(c.lookup('session-a')));
  const message = (binding, target) =>
    hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: binding.parentSession ?? 'session-a',
      agent_id: binding.agent,
      turn_id: binding.turn,
      tool_name: 'send_input',
      tool_use_id: `${binding.agent}-${target}`,
      tool_input: { target, message: 'HURRY UP 1h' }
    });
  assert.equal((await message(own, '/root')).hookSpecificOutput?.permissionDecisionReason, `HURRYUP: ${ROOT_WAITING}`);
  // A delegated task's process has that task for its main agent, whose input answers nothing.
  for (const [binding, target] of [
    [kid, '/root'],
    [kid, 'session-b'],
    [grandkid, '/root']
  ])
    assert.equal((await message(binding, target)).hookSpecificOutput?.permissionDecision, undefined, `${binding.agent} ${target}`);
});
test("T3 Code: a Codex response recorded while its model's price could not be looked up is priced once the lookup works again", async t => {
  const data = { anthropic: { models: { one: { cost: { input: 1, output: 2 } }, two: { cost: { input: 100, output: 200 } } } } };
  const working = async (provider, model) => {
    try {
      return snapshot(data, provider, model, '2026-09-22T00:00:00.000Z');
    } catch {
      return null;
    }
  };
  const counts = n => ({
    input_tokens: n,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0
  });
  const append = (path, list) => appendFileSync(path, list.map(r => JSON.stringify(r) + '\n').join(''));
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store, 'codex', 'codex app-server');
  c.price = working;
  c.hostLookup = null;
  c.hostProcess = { pid: 999991, boot: 'boot', mono: 1000 };
  const text = 'HURRY UP $1\nShip it.',
    path = join(dir, 'session-a.jsonl');
  turn(store, { text, driver: 'codex', instance: 'codex' });
  writeFileSync(path, '');
  append(path, [
    { type: 'session_meta', payload: { id: 'session-a', model_provider: 'anthropic', cli_version: contract('codex').versions.at(-1) } },
    { type: 'turn_context', payload: { turn_id: 'p1', model: 'one' } }
  ]);
  await hook(c, {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'session-a',
    turn_id: 'p1',
    prompt: text,
    model: 'one',
    transcript_path: path
  });
  append(path, [
    { type: 'response_item', payload: { type: 'function_call', call_id: 'old' } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: counts(100), last_token_usage: counts(100) } } }
  ]);
  await hook(c, {
    hook_event_name: 'Stop',
    session_id: 'session-a',
    turn_id: 'p1',
    model: 'one',
    last_assistant_message: 'Done.',
    transcript_path: path
  });
  store.finish('run-1');
  // The next turn runs `two`, whose price cannot be looked up for a moment, while its first response is read.
  turn(store, { run: 'run-2', ordinal: 2, text: 'Continue', createdBy: 'agent', creationSource: 'server', notification: {} });
  append(path, [{ type: 'turn_context', payload: { turn_id: 'p2', model: 'two' } }]);
  c.price = async (provider, model) => (model === 'two' ? null : working(provider, model));
  await hook(c, {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'session-a',
    turn_id: 'p2',
    prompt: 'Continue',
    model: 'two',
    transcript_path: path
  });
  append(path, [
    { type: 'response_item', payload: { type: 'function_call', call_id: 'next' } },
    { type: 'token_usage_record', payload: { thread_id: 'session-a', turn_id: 'p2', response_id: 'resp-2', usage: counts(20000) } }
  ]);
  const tool = id =>
    hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      turn_id: 'p2',
      tool_name: 'exec_command',
      tool_use_id: id,
      tool_input: { cmd: 'x' },
      model: 'two',
      transcript_path: path
    });
  const state = () => c.runtime.read(c.lookup('session-a').root);
  assert.equal((await tool('next')).hookSpecificOutput?.permissionDecision, 'deny');
  assert.equal(total(state().ledger, state().expected).known, false);
  c.price = working;
  await tool('again');
  const cost = total(state().ledger, state().expected);
  assert.deepEqual(
    [
      cost.known,
      state().triggered,
      Object.values(state().ledger)
        .filter(e => e.observation.tokens.input === 20000)
        .map(e => Boolean(e.priced))
    ],
    [true, true, [true]]
  );
});
test("T3 Code: a Codex step its experimental model switching moves to another model leaves its turn's usage unknown, and is estimated with the model its tool hook names", async t => {
  const data = { anthropic: { models: { one: { cost: { input: 1, output: 2 } }, two: { cost: { input: 100, output: 200 } } } } };
  const counts = n => ({
    input_tokens: n,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0
  });
  const append = (path, list) => appendFileSync(path, list.map(r => JSON.stringify(r) + '\n').join(''));
  const count = (n, total) => ({
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: counts(total), last_token_usage: counts(n) } }
  });
  for (const step of ['two', 'three']) {
    const dir = temp(t),
      c = new Controller(configFor(dir, 'codex'), clockOptions);
    c.t3Found = null;
    c.hostLookup = null;
    c.price = async (provider, model) => {
      try {
        return snapshot(data, provider, model, '2026-09-22T00:00:00.000Z');
      } catch {
        return null;
      }
    };
    const text = 'HURRY UP $1\nShip it.',
      path = join(dir, 'session-a.jsonl');
    writeFileSync(path, '');
    append(path, [
      { type: 'session_meta', payload: { id: 'session-a', model_provider: 'anthropic', cli_version: contract('codex').versions.at(-1) } },
      { type: 'turn_context', payload: { turn_id: 'p1', model: 'one' } }
    ]);
    await hook(c, {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'session-a',
      turn_id: 'p1',
      prompt: text,
      model: 'one',
      transcript_path: path
    });
    append(path, [{ type: 'response_item', payload: { type: 'function_call', call_id: 'old' } }, count(100, 100)]);
    await hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      turn_id: 'p1',
      tool_name: 'exec_command',
      tool_use_id: 'old',
      tool_input: { cmd: 'x' },
      model: 'one',
      transcript_path: path
    });
    const b = c.lookup('session-a'),
      state = () => c.runtime.read(b.root),
      cost = () => total(state().ledger, state().expected);
    assert.equal(cost().known, true);
    // Codex names a tool hook's step model; its rollout still names the model the turn started with, and its usage records none.
    append(path, [{ type: 'response_item', payload: { type: 'function_call', call_id: 'next' } }]);
    const out = await hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: 'session-a',
      turn_id: 'p1',
      tool_name: 'exec_command',
      tool_use_id: 'next',
      tool_input: { cmd: 'x'.repeat(100000) },
      model: step,
      transcript_path: path
    });
    assert.deepEqual(
      [c.selectedModel(b), state().triggered, out.hookSpecificOutput?.permissionDecision, cost().known],
      step === 'two' ? [{ provider: 'anthropic', model: 'two' }, true, 'deny', false] : [{}, false, 'deny', false],
      step
    );
    // A later response of the turn is not priced with the model it started with, even once a hook names that one again.
    append(path, [count(200, 300)]);
    await hook(c, {
      hook_event_name: 'Stop',
      session_id: 'session-a',
      turn_id: 'p1',
      model: 'one',
      last_assistant_message: 'Done.',
      transcript_path: path
    });
    assert.deepEqual(
      Object.values(state().ledger)
        .filter(e => e.observation.tokens.input === 200)
        .map(e => [Boolean(e.priced), e.observation.model]),
      [[false, null]],
      step
    );
  }
});

test('T3 exact schedule pause and indefinite snooze close work without admitting edits or wakes', async t => {
  const dir = temp(t),
    db = t3(dir),
    c = controller(dir, db);
  turn(db, { text: 'HURRY UP $5', scheduledTaskId: 'existing' });
  await prompt(c, 'session-a', 'p1', 'HURRY UP $5');
  const work = (name, args) => t3Work(c, c.lookup('session-a'), 'mcp__t3-code__' + name, args);
  const pause = { scheduledTaskId: 'existing', enabled: false },
    snooze = { threadId: 'other', action: 'snooze' };
  assert.deepEqual(work('schedule_task', pause), { work: 'close' });
  assert.deepEqual(work('delete_scheduled_task', { scheduledTaskId: 'existing' }), { work: 'close' });
  assert.equal(work('delete_scheduled_task', { scheduledTaskId: 'unknown' }).issue, T3_ISSUES.ownership);
  assert.equal(work('t3_thread_organize', snooze).issue, T3_ISSUES.ownership);
  db.subagent({ id: 'owned-snooze', parent: 'thread-a', run: 'run-1', child: 'other' });
  for (const args of [{ enabled: false }, { ...pause, enabled: true }, { ...pause, prompt: 'work' }, { ...pause, scheduledTaskId: ' ' }])
    assert.equal(work('schedule_task', args).unjoinable, true);
  for (const args of [snooze, { ...snooze, snoozedUntil: null }]) assert.deepEqual(work('t3_thread_organize', args), { work: 'close' });
  for (const args of [
    { ...snooze, snoozedUntil: 'soon' },
    { ...snooze, action: 'unsnooze' },
    { ...snooze, environmentId: 'remote' }
  ])
    assert.equal(work('t3_thread_organize', args).unjoinable, true);
});

test('unlimited schedule and lifecycle mutations are allowed across T3 hosts and tool proxies', () => {
  const binding = { root: {}, parent: null, t3: { thread: 'thread-a', run: 'run-a', request: 'run-a', instance: 'agent' } };
  for (const [host, direct, proxyTool] of [
    ['claude', 'mcp__t3_code__', 'mcp__t3-code__tool_call'],
    ['codex', 'mcp__t3_code__', 'mcp__t3-code__tool_call'],
    ['antigravity', 'mcp_t3-code_', 'mcp__t3-code__tool_call'],
    ['antigravity', 't3-code.', 't3-code.tool_call']
  ]) {
    const c = { install: { host }, runtime: { receipt: () => ({ state: null }) }, t3: () => null };
    for (const proxy of [false, true]) {
      const call = (name, args) => t3Work(c, binding, proxy ? proxyTool : direct + name, proxy ? { name, arguments: args } : args);
      assert.deepEqual(call('schedule_task', { scheduledTaskId: 'existing', prompt: 'change' }), { work: 'task' });
      assert.deepEqual(call('update_scheduled_task', { scheduledTaskId: 'existing', prompt: 'change' }), { work: 'task' });
      assert.deepEqual(call('schedule_task', { scheduledTaskId: 'existing', enabled: false, clientRequestId: null, prompt: null }), {
        work: 'close'
      });
      assert.deepEqual(call('delete_scheduled_task', { scheduledTaskId: 'existing' }), { work: 'close' });
      for (const [name, args] of [
        ['unwatch_pull_request', { url: 'https://github.com/example/project/pull/1' }],
        ['t3_environment_unlink', { environmentId: 'other' }],
        ['t3_project_delete', { force: true }],
        ['t3_workflow', { action: 'cancel' }],
        ['t3_thread_organize', { threadId: 'other', action: 'archive' }],
        ['t3_queue_edit', { queuedRunId: 'other' }],
        ['t3_queue_reorder', { queuedRunId: 'other' }]
      ])
        assert.deepEqual(call(name, args), { work: 'task' }, `${host} ${proxy} ${name}`);
      for (const name of ['task_cancel', 't3_thread_interrupt', 't3_thread_force_stop', 't3_queue_cancel', 't3_workflow_stop'])
        assert.deepEqual(call(name, {}), { work: 'close' }, `${host} ${proxy} ${name}`);
    }
  }
});

test('schedule edits leave no uncovered helpers on inactive turns or after HURRY UP OFF', async t => {
  for (const off of [false, true]) {
    const dir = temp(t),
      store = t3(dir),
      c = controller(dir, store),
      text = off ? 'HURRY UP 10m' : 'Edit the schedule.';
    turn(store, { text });
    await prompt(c, 'session-a', 'p1', text);
    const receipt = () => c.runtime.receipt(c.lookup('session-a').root);
    if (off) {
      store.message({ thread: 'thread-a', run: 'run-1', id: 'steer', text: 'HURRY UP OFF' });
      await prompt(c, 'session-a', 'p2', 'HURRY UP OFF');
      assert.equal(receipt().closed.reason, 'user-withdrawn');
    } else assert.equal(receipt().state, null);
    const result = await tool(c, 'session-a', off ? 'p2' : 'p1', 'mcp__t3-code__schedule_task', {
      scheduledTaskId: 'existing',
      prompt: 'change'
    });
    assert.equal(result.hookSpecificOutput.permissionDecision, undefined);
    assert.equal(receipt().uncoveredHelpers, undefined);
  }
});

test('active schedule edits are outside work, exact pauses require ownership, and review-only admission is inert', () => {
  const binding = { root: {}, parent: null, t3: { thread: 'thread-a', run: 'run-a', request: 'run-a', instance: 'agent' } };
  const c = { install: { host: 'claude' }, runtime: { receipt: () => ({ state: {} }) }, t3: () => null };
  assert.deepEqual(t3Work(c, binding, 'mcp__t3-code__schedule_task', { scheduledTaskId: 'existing', prompt: 'change' }), {
    work: 'delegate',
    unjoinable: true
  });
  assert.equal(
    t3Work(c, binding, 'mcp__t3-code__schedule_task', { scheduledTaskId: 'existing', enabled: false, clientRequestId: 'request' }).issue,
    T3_ISSUES.ownership
  );
  for (const [name, args] of [
    ['schedule_task', { scheduledTaskId: 'other', enabled: false }],
    ['t3_thread_interrupt', { threadId: 'other' }]
  ]) {
    const plan = planTool(c, binding, 'mcp__t3-code__' + name, args, undefined, 'call', false);
    assert.equal(plan.work.issue, T3_ISSUES.ownership, name);
    assert.equal(plan.admit(), null, name);
  }
});
