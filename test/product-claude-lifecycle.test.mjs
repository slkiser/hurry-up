import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { uninstall, status } from '../installer/lifecycle.mjs';
import { lifecycleHook } from './product-install.mjs';
import { inProcessHook, observations, testClock } from './product-harness.mjs';
import { Controller, emptyTokens, exclusiveTokens, formAnswers } from '../integrations/common.mjs';
import { readTranscript } from '../integrations/transcript.mjs';
import { hash } from '../src/value.mjs';
import { snapshot } from '../src/pricing.mjs';
import { HOOK_BUDGET_MS, setDeadline } from '../src/store.mjs';
import { recipe } from '../installer/recipes.mjs';
import { mkdirSync } from 'node:fs';
import { privateTemp } from './private-temp.mjs';

// Synthetic command-hook inputs matching installed Claude 2.1.222. These tests
// use the installed entry point except where a clock or network dependency is injected.
function fixture(t) {
  const h = lifecycleHook(t, 'claude', '2.1.222');
  const c = new Controller(h.config),
    root = { session_id: 'root', prompt_id: 'prompt' };
  function start(prompt = 'Ordinary work') {
    h.send({ ...root, hook_event_name: 'UserPromptSubmit', prompt });
    return c.require('root');
  }
  return { ...h, c, root, start, records: observations(h.directory) };
}

test('installed Claude inactive child completes without adding budget instructions and uninstall succeeds', t => {
  const f = fixture(t),
    b = f.start();
  f.send({ ...f.root, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 'spawn' });
  assert.deepEqual(f.send({ ...f.root, hook_event_name: 'SubagentStart', agent_id: 'child' }), {});
  f.send({ ...f.root, hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: 'spawn' });
  f.send({ ...f.root, hook_event_name: 'SubagentStop', agent_id: 'child', stop_hook_active: false });
  f.send({ ...f.root, hook_event_name: 'Stop', stop_hook_active: false, background_tasks: [], session_crons: [] });
  assert.equal(f.records().filter(r => r.kind === 'attach').length, 1);
  assert.deepEqual(
    f
      .records()
      .filter(r => r.kind === 'finish')
      .map(r => r.participant),
    [hash('child'), hash('root')]
  );
  assert.equal(f.records().filter(r => r.kind === 'steer').length, 0);
  assert.equal(f.c.runtime.receipt(b.root).state, null);
  assert.equal(status(f.options, f.deps).active, false);
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

test('Claude child finish does not end its active root and root finish permits normal removal', t => {
  const f = fixture(t),
    b = f.start('HURRYUP 5m');
  f.send({ ...f.root, hook_event_name: 'SubagentStart', agent_id: 'child' });
  const child = f.c.require('child');
  f.send({ ...f.root, hook_event_name: 'SubagentStop', agent_id: 'child' });
  assert.equal(f.c.active(child), false);
  assert.equal(f.c.active(b), true);
  f.send({ ...f.root, hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(f.c.active(b), false);
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

test('Claude SessionEnd closes its root and the helpers that ended with the session, never a foreign session', t => {
  // Live Claude 2.1.281 orchestrator: the parent stopped its background helper with TaskStop, which fires no SubagentStop,
  // and the session then ended. The helper stayed 'active' forever and uninstall refused with 'active'.
  const f = fixture(t),
    b = f.start('HURRYUP 5m');
  f.send({ ...f.root, hook_event_name: 'SubagentStart', agent_id: 'child' });
  const child = f.c.require('child');
  assert.deepEqual(f.send({ session_id: 'foreign', hook_event_name: 'SessionEnd', reason: 'other' }), {});
  assert.equal(f.c.active(b), true);
  assert.equal(f.c.active(child), true);
  f.send({ session_id: 'root', hook_event_name: 'SessionEnd', reason: 'other' });
  assert.equal(f.c.active(b), false);
  assert.equal(f.c.active(child), false);
  assert.deepEqual(Object.keys(f.c.runtime.read(b.root).inflight), [], "the helper's upcoming first request no longer counts as in flight");
  assert.equal(status(f.options, f.deps).active, false);
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

test('Claude SessionEnd from /clear keeps helpers that may still run; a later SubagentStop finishes them', t => {
  const f = fixture(t),
    b = f.start('HURRYUP 5m');
  f.send({ ...f.root, hook_event_name: 'SubagentStart', agent_id: 'child' });
  const child = f.c.require('child');
  f.send({ session_id: 'root', hook_event_name: 'SessionEnd', reason: 'clear' });
  assert.equal(f.c.active(b), false);
  assert.equal(f.c.active(child), true);
  // Review: only process-ending reasons (Claude 2.1.281: prompt_input_exit, logout, other) end helpers; resume and any
  // unknown reason keep them, like clear.
  for (const reason of ['resume', 'some_future_reason', undefined]) {
    f.send({ session_id: 'root', hook_event_name: 'SessionEnd', ...(reason ? { reason } : {}) });
    assert.equal(f.c.active(child), true, String(reason));
  }
  assert.throws(() => uninstall(f.options, f.deps), /active or unsettled/);
  f.send({ ...f.root, hook_event_name: 'SubagentStop', agent_id: 'child' });
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

test('a quoted HURRYUP report is inactive, and Stop on an ask root never blocks: it shows the question and the next turn answers it', t => {
  const f = fixture(t);
  f.start();
  const notice = { session_id: 'root', prompt_id: 'notification' };
  assert.deepEqual(f.send({ ...notice, hook_event_name: 'UserPromptSubmit', prompt: 'A report mentions HURRYUP within 5 minutes' }), {});
  assert.equal(f.c.runtime.receipt(f.c.require('root').root).state, null);
  f.send({ ...notice, hook_event_name: 'Stop', stop_hook_active: false });
  const ask = { session_id: 'root', prompt_id: 'ask' };
  const announced = f.send({ ...ask, hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 1m 2m\nHURRYUP fix this soon' });
  assert.match(
    announced.systemMessage,
    /^HURRYUP: Waiting for the user\. Do not start task work or delegation\. Ask exactly: "Which limits should apply\?/
  );
  assert.equal(announced.hookSpecificOutput.additionalContext, announced.systemMessage, 'the user sees what the model is told');
  const b = f.c.require('root'),
    before = f.c.runtime.receipt(b.root);
  const work = f.send({ ...ask, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'early-work' });
  assert.equal(work.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(work.hookSpecificOutput.permissionDecisionReason, /Ask exactly/);
  for (const active of [false, true, true]) {
    const stop = f.send({ ...ask, hook_event_name: 'Stop', stop_hook_active: active });
    assert.equal(stop.decision, undefined, 'Stop never blocks for interpretation');
    assert.match(stop.systemMessage, /Waiting for the user's answer: Which limits should apply\?/);
  }
  assert.equal(status(f.options, f.deps).active, false, 'an ask root waiting for the user holds no active participant');
  const reply = { session_id: 'root', prompt_id: 'reply' };
  assert.match(
    f.send({ ...reply, hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 20m' }).systemMessage,
    /^HURRYUP: Active limit: 20m \(clock started at receipt/
  );
  const after = f.c.runtime.receipt(b.root);
  assert.deepEqual(after.received, before.received);
  assert.equal(after.awaiting, false);
  assert.deepEqual(after.state.intent.limits, { timeMs: 1200000 });
  assert.equal(
    f.send({ ...reply, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'work' }).hookSpecificOutput.permissionDecision,
    undefined
  );
  f.send({ ...reply, hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

test("Claude: the user's answer in a question form the agent opens answers Hurry Up's question within the turn", t => {
  const f = fixture(t),
    ask = { session_id: 'root', prompt_id: 'ask' };
  f.send({ ...ask, hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 1m 2m\nHURRYUP fix this soon' });
  const b = f.c.require('root'),
    before = f.c.runtime.receipt(b.root);
  const form = (id, question, answer) => ({
    ...ask,
    tool_name: 'AskUserQuestion',
    tool_use_id: id,
    tool_input: {
      questions: [
        {
          question,
          header: 'Limit',
          options: [
            { label: 'HURRY UP 20m', description: '' },
            { label: 'An hour', description: '' }
          ],
          multiSelect: false
        }
      ],
      ...(answer ? { answers: { [question]: answer } } : {})
    }
  });
  // Opening a form is allowed while Hurry Up waits; other task work is not.
  assert.equal(
    f.send({ ...form('form-1', 'How long may this take?'), hook_event_name: 'PreToolUse' }).hookSpecificOutput?.permissionDecision,
    undefined
  );
  assert.equal(
    f.send({ ...ask, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'early' }).hookSpecificOutput.permissionDecision,
    'deny'
  );
  // An answer that does not settle it: Hurry Up still waits, and says so.
  assert.match(
    f.send({ ...form('form-1', 'How long may this take?', 'Not sure'), hook_event_name: 'PostToolUse', tool_response: {} }).systemMessage,
    /^HURRYUP: Waiting for the user\. .*Ask exactly/
  );
  // Only the user's answers are read, never the agent's question (here naming another limit).
  f.send({ ...form('form-2', 'HURRY UP 1m'), hook_event_name: 'PreToolUse' });
  const answered = f.send({
    ...form('form-2', 'HURRY UP 1m', 'HURRY UP 20m'),
    hook_event_name: 'PostToolUse',
    tool_response: {}
  });
  assert.match(answered.systemMessage, /^HURRYUP: Active limit: 20m \(clock started at receipt/);
  assert.equal(answered.hookSpecificOutput.additionalContext, answered.systemMessage);
  const after = f.c.runtime.receipt(b.root);
  assert.deepEqual(after.received, before.received);
  assert.equal(after.awaiting, false);
  assert.deepEqual(after.state.intent.limits, { timeMs: 1200000 });
  assert.equal(after.clarifications.length, 2);
  assert.equal(
    f.send({ ...ask, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'work' }).hookSpecificOutput?.permissionDecision,
    undefined
  );
  // With no question outstanding a form is ordinary task work, and its answers are not read.
  f.send({ ...form('form-3', 'How long may this take?', 'An hour'), hook_event_name: 'PostToolUse', tool_response: {} });
  assert.deepEqual(f.c.runtime.receipt(b.root).state.intent.limits, { timeMs: 1200000 });
  f.send({ ...ask, hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

test("question form answers: only the user's answers are read, from Claude's tool input or result and Codex's result", () => {
  // Claude Code 2.1.281's own PostToolUse input after the user picked "Blue" (fixtures/claude-askuserquestion-posttooluse.json).
  assert.equal(
    formAnswers('claude', JSON.parse(readFileSync(new URL('./fixtures/claude-askuserquestion-posttooluse.json', import.meta.url), 'utf8'))),
    'Blue'
  );
  assert.equal(
    formAnswers('claude', { tool_input: { questions: [{ question: 'Q' }], answers: { Q: 'HURRY UP 10m', R: 3, S: '' } } }),
    'HURRY UP 10m'
  );
  assert.equal(
    formAnswers('claude', { tool_input: { questions: [] }, tool_response: { answers: { Q: 'one hour', R: '$2' } } }),
    'one hour\n$2'
  );
  assert.equal(formAnswers('claude', { tool_input: {}, tool_response: 'User has answered your questions: "Q"="ten minutes".' }), null);
  assert.equal(
    formAnswers('codex', { tool_response: JSON.stringify({ answers: { a: { answers: ['$3'] }, b: { answers: ['quickly', 4] } } }) }),
    '$3\nquickly'
  );
  assert.equal(formAnswers('codex', { tool_response: { answers: { a: { answers: ['$3'] } } } }), '$3');
  assert.equal(formAnswers('codex', { tool_response: 'not json' }), null);
  assert.equal(formAnswers('claude', { tool_input: { answers: { Q: 'x'.repeat(16 * 1024 + 1) } } }), null);
  assert.equal(formAnswers('pi', { tool_input: { answers: { Q: 'HURRY UP 10m' } } }), null);
});

test('Claude SessionEnd ends an ask root; its usage obligations stay recorded and nothing reactivates it', t => {
  const f = fixture(t),
    b = f.start('HURRY UP 1m 2m\nHURRYUP fix this soon');
  const before = f.c.runtime.receipt(b.root);
  f.c.event(b, { id: 'usage-obligation', type: 'expect', activity: 'usage-obligation', pending: false, price: null });
  f.send({ session_id: 'root', hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' });
  const after = f.c.runtime.receipt(b.root);
  assert.equal(after.awaiting, true);
  assert.equal(after.state.people[b.agent].active, false);
  assert.deepEqual(after.received, before.received);
  assert.ok(after.state.expected.includes('usage-obligation'));
  assert.equal(
    f.c.inactiveTool(b),
    'Hurry Up reads limits itself; ask the user if the announced limit is wrong. This call changed nothing.'
  );
  f.send({ session_id: 'root', hook_event_name: 'SessionEnd', reason: 'other' });
  assert.equal(f.c.runtime.receipt(b.root).state.people[b.agent].active, false);
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

test('an ended ask root retains an inflight attempt until a separate end observation', t => {
  const f = fixture(t),
    b = f.start('HURRY UP 1m 2m\nHURRYUP fix this soon');
  f.c.event(b, { id: 'attempt', type: 'expect', activity: 'attempt', pending: true, price: null });
  f.send({ session_id: 'root', hook_event_name: 'SessionEnd', reason: 'other' });
  assert.throws(() => uninstall(f.options, f.deps), /active or unsettled/);
  assert.equal(
    f
      .records()
      .filter(r => r.kind === 'finish')
      .at(-1).accounting.inflight,
    1
  );
  f.c.event(b, { id: 'attempt-ended', type: 'attempt-end', activity: 'attempt' });
  assert.equal(status(f.options, f.deps).active, false);
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

test('a clarifying reply keeps the original clock and obligations and does not end a carried child', async t => {
  const f = fixture(t),
    b = f.start('HURRY UP 1m 2m\nHURRYUP fix this soon');
  // An observed child attachment is tracked from its first moment, even while the root waits for the user.
  const child = f.c.attach(b, 'child');
  f.c.event(b, { id: 'old-attempt', type: 'expect', activity: 'old-attempt', pending: true, price: null });
  const before = f.c.runtime.receipt(b.root);
  f.send({ session_id: 'root', prompt_id: 'reply', hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 5m' });
  f.c.event(b, { id: 'new-attempt', type: 'expect', activity: 'new-attempt', pending: false, price: null });
  f.send({ session_id: 'root', hook_event_name: 'SessionEnd', reason: 'other' });
  const after = f.c.runtime.receipt(b.root);
  assert.deepEqual(after.received, before.received);
  assert.equal(after.awaiting, false);
  assert.equal(after.state.intent.limits.timeMs, 300000);
  assert.ok(after.state.expected.includes('old-attempt'));
  assert.ok(after.state.expected.includes('new-attempt'));
  // The helper ran in the ended session's process and ends with it; the root's own in-flight attempt still blocks removal.
  assert.equal(after.state.people[b.agent].active, false);
  assert.equal(f.c.active(child), false);
  assert.throws(() => uninstall(f.options, f.deps), /active or unsettled/);
});

test('parallel installed hook processes serialize guarded load-receipt writes', async t => {
  // Six writers with a 20 ms fsync stretch still overlap every write (the old read/replace race reproduces), and finish well
  // inside the product's 2 s lock wait even on a loaded CI runner (twelve writers at 40 ms came close to it). The product's
  // fail-closed wait is unchanged.
  const f = fixture(t),
    count = 6;
  // Widen fsync overlap to reproduce the old read/replace race deterministically.
  // Still execute the copied installed entry point, with its normal stdin/stdout.
  const script = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
const original = fs.fsyncSync; fs.fsyncSync = fd => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20); return original(fd); }; syncBuiltinESMExports();
process.argv[2] = ${JSON.stringify(f.config)}; process.stderr.write('ready\\n'); await import(${JSON.stringify(pathToFileURL(f.entry).href)});`;
  const children = Array.from({ length: count }, () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: f.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '',
      stderr = '';
    const ready = new Promise(resolve =>
      child.stderr.on('data', bytes => {
        stderr += bytes;
        if (stderr.includes('ready\n')) resolve();
      })
    );
    child.stdout.on('data', bytes => {
      stdout += bytes;
    });
    const done = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', code => resolve({ code, stdout, stderr }));
    });
    return { child, ready, done };
  });
  const watchdog = setTimeout(() => {
    for (const { child } of children) child.kill();
  }, 20000);
  try {
    await Promise.all(children.map(p => p.ready));
    for (const { child } of children)
      child.stdin.end(JSON.stringify({ session_id: 'unused', hook_event_name: 'SessionEnd', reason: 'other' }));
    for (const result of await Promise.all(children.map(p => p.done))) {
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {});
    }
    const loaded = JSON.parse(readFileSync(join(f.directory, 'loaded.json'), 'utf8'));
    assert.equal(loaded.installationId, f.c.install.installationId);
    assert.equal(loaded.payloadHash, f.c.install.payloadHash);
    assert.equal(status(f.options, f.deps).loaded, true);
    assert.equal(uninstall(f.options, f.deps).registered, false);
  } finally {
    clearTimeout(watchdog);
  }
});

test(
  'Claude discovery tells tested versions from untested ones, and installs on both',
  { skip: process.platform === 'win32' && 'POSIX shell fixture' },
  async t => {
    const { writeFileSync } = await import('node:fs'),
      { discover, requireCapabilities } = await import('../integrations/registry.mjs');
    const dir = privateTemp('claude-version-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const options = { scope: 'global', activation: 'automatic', mode: 'finish' };
    for (const [version, checked] of [
      ['2.1.222', true],
      ['2.1.281', true],
      ['2.1.310', true],
      ['2.1.316', true],
      ['2.1.280', false],
      ['2.1.282', false],
      ['2.1.309', false]
    ]) {
      const file = join(dir, `claude-${version}`);
      writeFileSync(file, `#!/bin/sh\necho "${version} (Claude Code)"\n`, { mode: 0o700 });
      const found = discover('claude', file, { PATH: process.env.PATH });
      assert.equal(found.version, version);
      assert.equal(found.checked, checked);
      assert.equal(requireCapabilities(found, options).host, 'claude');
    }
  }
);

test('Claude child start under a cost budget is an upcoming request, not unknown cost that stops the new child', async t => {
  const f = fixture(t);
  f.send({ ...f.root, hook_event_name: 'UserPromptSubmit', prompt: 'HURRYUP 5m $5' });
  const b = f.c.require('root'),
    price = snapshot({ fixture: { models: { model: { cost: { input: 1, output: 2 } } } } }, 'fixture', 'model');
  // The host's selected model, priced before the root's first request, supplies the missing root price.
  f.c.event(b, { id: 'model', type: 'model', price });
  assert.deepEqual(f.c.runtime.read(b.root).issues, []);
  writeFileSync(
    join(f.directory, 'pricing.json'),
    JSON.stringify({ at: Date.now(), data: { fixture: { models: { model: { cost: { input: 1, output: 2 } } } } } })
  );
  // The root's own first response, as its transcript would record it.
  await f.c.usage(b, {
    activity: `transcript-origin:${hash([b.root, b.agent])}`,
    revision: 1,
    final: true,
    provider: 'fixture',
    model: 'model',
    tokens: { ...emptyTokens(), input: 10, output: 2 },
    semantics: exclusiveTokens
  });
  const out = f.send({ ...f.root, hook_event_name: 'SubagentStart', agent_id: 'child' }),
    text = out.hookSpecificOutput?.additionalContext ?? '';
  assert.doesNotMatch(text, /unknown or unsettled|Stop additional work/);
  assert.match(text, /share the original root limits from your first moment/);
  const state = f.c.runtime.read(b.root),
    child = f.c.require('child');
  assert.deepEqual(Object.values(state.inflight), [child.agent], 'the child origin settles when its transcript records the first response');
  f.send({ ...f.root, hook_event_name: 'SubagentStop', agent_id: 'child' });
  f.send({ ...f.root, hook_event_name: 'Stop', stop_hook_active: false });
});

test('lifetime snapshots name the state revision they were taken at, so out-of-order writes can be ordered', t => {
  // Live Claude orchestrator (round 6): parallel hook processes of one helper wrote an older snapshot after a newer one.
  const f = fixture(t);
  f.start('HURRYUP 5m');
  for (const id of ['one', 'two'])
    f.send({ ...f.root, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: id, tool_input: { command: 'true' } });
  const revisions = f
    .records()
    .filter(r => r.kind === 'boundary')
    .map(r => r.stateRevision);
  assert.ok(revisions.length === 2 && revisions.every(Number.isSafeInteger) && revisions[0] < revisions[1], JSON.stringify(revisions));
});

test('messaging or resuming a helper is delegation: after the limit it cannot restart a finished helper', async t => {
  // Live Claude orchestrator (round 7): after the limit the parent's SendMessage twice resumed its finished background helper
  // (a new SubagentStart for the same agent), which then worked past the limit. Hurry Up had classed SendMessage as task work
  // (the classification of every host's tools is product-tool-classes.test.mjs).
  const f = fixture(t),
    { now, advance } = testClock(),
    send = inProcessHook(f.config, { now });
  await send({ ...f.root, hook_event_name: 'UserPromptSubmit', prompt: 'HURRYUP 10s' });
  const binding = f.c.require('root');
  assert.equal(f.c.runtime.read(binding.root).intent.limits.timeMs, 10000);
  const before = await send({
    ...f.root,
    hook_event_name: 'PreToolUse',
    tool_name: 'SendMessage',
    tool_use_id: 'early',
    tool_input: { to: 'child', message: 'hi' }
  });
  assert.notEqual(before.hookSpecificOutput?.permissionDecision, 'deny', 'before the limit a message is allowed');
  advance(10300);
  const after = await send({
    ...f.root,
    hook_event_name: 'PreToolUse',
    tool_name: 'SendMessage',
    tool_use_id: 'late',
    tool_input: { to: 'child', message: 'continue' }
  });
  assert.equal(after.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(after));
});

// External review: Claude Code discards a command hook's answer after its time limit and lets the tool call proceed through its
// normal permission flow. The hook answers inside its own, shorter deadline, with a refusal when its checks did not finish.
test('every host gives the hook more time than its own deadline, with room to answer', () => {
  const dir = join(tmpdir(), 'hurryup-recipe-timeouts'),
    limits = [];
  for (const host of ['claude', 'codex', 'grok'])
    for (const edit of recipe(
      { host, scope: 'global', project: dir, hostHome: join(dir, host), activation: 'automatic' },
      join(dir, 'install'),
      dir,
      { HOME: dir }
    )) {
      const hooks =
        edit.kind === 'json-array'
          ? [edit.value]
          : edit.kind === 'file' && edit.file.endsWith('.json')
            ? Object.values(JSON.parse(edit.content).hooks).flat()
            : [];
      for (const h of hooks.flatMap(group => group.hooks)) limits.push([host, h.timeout]);
    }
  assert.ok(limits.length >= 20);
  for (const [host, seconds] of limits)
    assert.ok(
      seconds * 1000 - HOOK_BUDGET_MS >= 2500,
      `${host}: ${seconds} s limit leaves at least 2.5 s past the ${HOOK_BUDGET_MS} ms deadline`
    );
});

test('a matching load receipt bypasses a held load lock and stays byte-for-byte unchanged', t => {
  const f = fixture(t);
  const path = join(f.directory, 'loaded.json');
  const before = readFileSync(path, 'utf8');
  mkdirSync(join(f.directory, 'load-lock', '.lock'));
  writeFileSync(join(f.directory, 'load-lock', '.lock', 'owner.json'), JSON.stringify({ pid: process.pid }));
  new Controller(f.config);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('a stale load receipt is refreshed for either a new installation or a new payload', t => {
  const f = fixture(t);
  const path = join(f.directory, 'loaded.json');
  const loaded = () => JSON.parse(readFileSync(path, 'utf8'));
  const current = loaded();
  for (const key of ['installationId', 'payloadHash']) {
    writeFileSync(path, JSON.stringify({ ...current, [key]: 'stale' }));
    new Controller(f.config);
    assert.equal(loaded()[key], current[key]);
  }
});

test('a hook that cannot finish its checks in time refuses the tool call itself before the host gives up', t => {
  const f = fixture(t);
  f.start('HURRYUP 5m');
  // A stale load receipt needs replacement, but another process holds the lock.
  writeFileSync(
    join(f.directory, 'loaded.json'),
    JSON.stringify({ version: 1, installationId: f.c.install.installationId, payloadHash: 'old' })
  );
  mkdirSync(join(f.directory, 'load-lock', '.lock'));
  writeFileSync(join(f.directory, 'load-lock', '.lock', 'owner.json'), JSON.stringify({ pid: process.pid }));
  const begun = Date.now();
  const result = spawnSync(process.execPath, [f.entry, f.config], {
    input: JSON.stringify({ ...f.root, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'late' }),
    encoding: 'utf8',
    env: { ...f.env, HURRYUP_HOOK_BUDGET_MS: '1500' },
    timeout: 15000
  });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  // Windows: the permission check may be the step that ran out of time.
  assert.match(out.permissionDecisionReason, /^HURRYUP: .*(hook time limit|permission check timed out)/);
  assert.ok(Date.now() - begun < 8000, 'answered within the budget, long before a 10 s host limit');
});

test('a hook still waiting when its deadline comes answers with a refusal and exits', async t => {
  const f = fixture(t),
    begun = Date.now();
  // The host never finishes sending the event: nothing else would ever answer.
  const child = spawn(process.execPath, [f.entry, f.config], {
    env: { ...f.env, HURRYUP_HOOK_BUDGET_MS: '800' },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let stdout = '',
    stderr = '';
  child.stdout.on('data', b => {
    stdout += b;
  });
  child.stderr.on('data', b => {
    stderr += b;
  });
  child.stdin.write('{"hook_event_name":');
  t.after(() => child.kill());
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 2, 'the blocking exit when the event is unknown');
  assert.match(stderr, /hook time limit/);
  assert.match(JSON.parse(stdout).stopReason, /^HURRYUP: .*hook time limit/);
  assert.ok(Date.now() - begun < 8000);
});

test('a downloaded $0 router price is no price, unless the pricing map names that model on purpose', async t => {
  const f = fixture(t),
    data = { orcarouter: { models: { 'orcarouter/auto': { cost: { input: 0, output: 0 } } } } };
  const c = new Controller(f.config, { fetcher: async () => new Response(JSON.stringify(data)) });
  assert.equal(await c.price('orcarouter', 'orcarouter/auto'), null, 'refused: a cost limit on it would never trigger');
  c.install.pricingMap = { 'orcarouter/orcarouter/auto': { provider: 'orcarouter', model: 'orcarouter/auto' } };
  assert.equal((await c.price('orcarouter', 'orcarouter/auto')).prices.input, 0);
});

test("--price-as: a model with no price of its own (a custom gateway) is priced as that provider's model of the same name", async t => {
  const f = fixture(t),
    data = {
      anthropic: { models: { 'claude-sonnet-4-6': { cost: { input: 3, output: 15 } } } },
      openai: { models: { 'gpt-x': { cost: { input: 2, output: 8 } } } },
      orcarouter: { models: { 'orcarouter/auto': { cost: { input: 0, output: 0 } } } },
      custom: { models: { 'claude-sonnet-4-6': { cost: { input: 0, output: 0 } } } }
    };
  const c = new Controller(f.config, { fetcher: async () => new Response(JSON.stringify(data)) });
  const gateway = 'endpoint-' + hash('https://gateway.example');
  assert.equal(await c.price(gateway, 'claude-sonnet-4-6'), null, 'without the setting: refused');
  c.install.priceAs = 'anthropic';
  const priced = await c.price(gateway, 'claude-sonnet-4-6');
  assert.deepEqual([priced.provider, priced.model, priced.prices.input], ['anthropic', 'claude-sonnet-4-6', 3]);
  assert.equal(await c.price(gateway, 'gpt-x'), null, 'a model that provider does not sell is still refused');
  assert.equal((await c.price('openai', 'gpt-x')).provider, 'openai', 'a model with its own price keeps it');
  assert.equal(await c.price('orcarouter', 'orcarouter/auto'), null, 'a $0 router pick is still no price');
  assert.equal(await c.price('custom', 'claude-sonnet-4-6'), null, 'a model listed at $0 under its own provider stays refused');
  c.install.pricingMap = { [`${gateway}/claude-sonnet-4-6`]: { provider: 'openai', model: 'gpt-x' } };
  assert.equal((await c.price(gateway, 'claude-sonnet-4-6')).provider, 'openai', 'the pricing map comes first');
  // Usage is recorded at that price, and the same request seen again is not priced again.
  delete c.install.pricingMap;
  const b = c.receive('session', 'turn', 'HURRY UP $1\nFix it.');
  const usage = {
    activity: 'request-1',
    provider: gateway,
    model: 'claude-sonnet-4-6',
    final: true,
    tokens: { ...emptyTokens(), input: 1000, output: 10 },
    semantics: exclusiveTokens
  };
  await c.usage(b, usage);
  const observed = c.runtime.read(b.root).ledger['request-1'];
  assert.deepEqual(
    [observed.observation.provider, observed.observation.price.provider, observed.priced.amount],
    ['anthropic', 'anthropic', String(3000000 + 150000)]
  );
  // Seen again with the price list unreachable: the price found before is kept.
  rmSync(join(c.install.directory, 'pricing.json'));
  c.fetcher = async () => {
    throw new Error('offline');
  };
  assert.equal((await c.usage(b, usage)).duplicate, true);
  // A request the CLI left in flight at exit is estimated under its own provider/model, so its later usage keeps that price.
  c.event(b, {
    id: 'expect-2',
    type: 'expect',
    activity: 'request-2',
    provider: gateway,
    model: 'claude-sonnet-4-6',
    price: observed.observation.price,
    pending: true
  });
  c.settleInflightNow(b, 'exit');
  assert.equal(c.runtime.read(b.root).ledger['request-2'].observation.nativeProviderHash, hash(gateway));
  await c.usage(b, { ...usage, activity: 'request-2' });
  assert.equal(c.runtime.read(b.root).ledger['request-2'].observation.price?.provider, 'anthropic', 'priced, not unknown');
});

test('the price download inside a hook gets only the time left before its deadline', async t => {
  const f = fixture(t);
  t.after(() => setDeadline());
  // A real download holds a socket open; the fake holds nothing, and AbortSignal.timeout's timer does not keep Node 22 running.
  const alive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(alive));
  const hanging = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const c = new Controller(f.config, { fetcher: hanging });
  setDeadline(performance.now() + 1000);
  const begun = performance.now();
  assert.equal(await c.price('anthropic', 'claude-sonnet-4-5'), null, 'no price, as for a failed download');
  assert.ok(performance.now() - begun < 2000, 'not the 8 s download limit');
});

test('Claude: a message typed while a turn runs is more input to it; a new prompt after an interrupt ends the earlier turn', t => {
  // Claude Code 2.1.281 sends a mid-turn message as UserPromptSubmit with the running turn's prompt_id, and fires no hook when
  // the user interrupts a turn: the next prompt simply has a new prompt_id.
  const f = fixture(t),
    b = f.start('HURRYUP 5m');
  const steer = f.send({ ...f.root, hook_event_name: 'UserPromptSubmit', prompt: 'Also check the README. HURRYUP within 1 hour' });
  assert.equal(steer.decision, undefined, 'never refused');
  assert.equal(f.c.require('root', 'prompt').root.turn, b.root.turn, 'the same request');
  assert.equal(f.c.runtime.read(b.root).intent.limits.timeMs, 300000, 'its text is not read for limits');
  assert.equal(f.records().filter(r => r.kind === 'continuation' && r.reason === 'root-steer').length, 1);
  assert.equal(f.c.active(b), true);
  f.send({ ...f.root, prompt_id: 'after-interrupt', hook_event_name: 'UserPromptSubmit', prompt: 'Ordinary work' });
  assert.equal(f.c.active(b), false, 'the interrupted request ended');
  assert.equal(status(f.options, f.deps).active, false);
});

test('Claude: delayed PostToolUse after interruption or Stop keeps the completed turn closed', t => {
  const f = fixture(t),
    first = f.start('HURRYUP 5m'),
    tool = {
      ...f.root,
      tool_name: 'Bash',
      tool_use_id: 'late',
      tool_input: { command: 'true' },
      model: 'claude-sonnet-4-5',
      context_window: { context_window_size: 200000 }
    };
  f.send({ ...tool, hook_event_name: 'PreToolUse' });
  const second = { ...f.root, prompt_id: 'after-interrupt' };
  f.send({ ...second, hook_event_name: 'UserPromptSubmit', prompt: 'HURRYUP 10m' });
  const current = f.c.require('root');
  assert.equal(f.c.active(first), false);
  const late = { ...tool, hook_event_name: 'PostToolUse', tool_response: { stdout: '' } };
  assert.deepEqual(f.send(late), {});
  assert.equal(f.c.active(first), false);
  assert.deepEqual(f.c.require('root').root, current.root);
  assert.equal(f.c.active(current), true);
  f.send({ ...tool, ...second, tool_use_id: 'stopped', hook_event_name: 'PreToolUse' });
  f.send({ ...second, hook_event_name: 'Stop', stop_hook_active: false });
  assert.deepEqual(f.send({ ...late, ...second, tool_use_id: 'stopped' }), {});
  assert.equal(f.c.active(current), false);
  assert.equal(status(f.options, f.deps).active, false);
});

test('Claude: a missing or cleaned up transcript has no records or file identity', t => {
  const f = fixture(t),
    path = join(f.directory, 'session.jsonl');
  const empty = { identity: null, size: 0, records: [] };
  assert.deepEqual(readTranscript(path), empty);
  writeFileSync(path, JSON.stringify({ type: 'system', version: '2.1.332' }) + '\n');
  assert.equal(readTranscript(path).records.length, 1);
  rmSync(path);
  assert.deepEqual(readTranscript(path), empty);
});

test('Claude: a turn started by a finished background task continues the request under its limit, never a new request', t => {
  const f = fixture(t),
    b = f.start('HURRYUP 5m');
  f.send({
    ...f.root,
    hook_event_name: 'Stop',
    stop_hook_active: false,
    background_tasks: [{ id: 'bg1', type: 'shell', status: 'running', description: 'sleep', command: 'sleep 3' }],
    session_crons: []
  });
  assert.equal(f.c.active(b), false);
  const out = f.send({
    session_id: 'root',
    prompt_id: 'woken',
    hook_event_name: 'UserPromptSubmit',
    prompt:
      '<task-notification>\n<task-id>bg1</task-id>\n<status>completed</status>\n<summary>Background command completed</summary>\n</task-notification>'
  });
  const woken = f.c.require('root', 'woken');
  assert.deepEqual(woken.root, b.root, 'the same request');
  assert.equal(f.c.active(woken), true, 'working again under the same limit');
  assert.match(out.hookSpecificOutput.additionalContext, /^HURRYUP: Active limit: 5m/);
  assert.equal(f.records().filter(r => r.kind === 'capture').length, 1, 'no new request was read');
  assert.deepEqual(
    f.send({ ...f.root, hook_event_name: 'Stop', stop_hook_active: false, background_tasks: [], session_crons: [] }),
    {},
    'a late Stop of the earlier turn'
  );
  assert.equal(f.c.active(woken), true, 'does not end the turn that continued the request');
  f.send({
    session_id: 'root',
    prompt_id: 'woken',
    hook_event_name: 'Stop',
    stop_hook_active: false,
    background_tasks: [],
    session_crons: []
  });
  assert.equal(f.c.active(woken), false);
  assert.equal(uninstall(f.options, f.deps).registered, false);
});
