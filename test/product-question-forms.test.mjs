import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Controller, emptyTokens, exclusiveTokens } from '../integrations/common.mjs';
import { hook } from '../integrations/hooks.mjs';
import { contract } from '../integrations/registry.mjs';
import { CLOSED_TEXT } from '../src/semantic.mjs';
import { PREFILLED } from '../integrations/common.mjs';
import { ROOT_WAITING } from '../integrations/codex-lifecycle.mjs';
import { deterministicFixture } from './product-harness.mjs';
import { privateTemp } from './private-temp.mjs';

// Hook inputs as Claude Code and Codex send them (question forms: AskUserQuestion, request_user_input), on a clock the test moves.
function setup(t, host, mode = 'finish') {
  const { dir, clock, config, options } = deterministicFixture(t, host, 'forms', {
    mode,
    hostVersion: contract(host).versions.at(-1),
    cost: null
  });
  const c = new Controller(config, options);
  c.t3Found = null; // Outside T3 Code, even when the tests run inside it.
  const turn = host === 'codex' ? { session_id: 'root', turn_id: 'ask' } : { session_id: 'root', prompt_id: 'ask' };
  const send = input => hook(c, { ...turn, ...input });
  const tool = host === 'codex' ? 'request_user_input' : 'AskUserQuestion';
  const form = (id, answer) =>
    host === 'codex'
      ? {
          tool_name: tool,
          tool_use_id: id,
          tool_input: { questions: [{ id: 'limit', header: 'Limit', question: 'How long may this take?', options: [] }] },
          ...(answer === undefined ? {} : { tool_response: JSON.stringify({ answers: { limit: { answers: [answer] } } }) })
        }
      : {
          tool_name: tool,
          tool_use_id: id,
          tool_input: {
            questions: [{ question: 'How long may this take?', header: 'Limit', options: [], multiSelect: false }],
            ...(answer === undefined ? {} : { answers: { 'How long may this take?': answer } })
          },
          tool_response: {}
        };
  const answer = async (id, text) => {
    await send({ hook_event_name: 'PreToolUse', ...form(id) });
    return send({ hook_event_name: 'PostToolUse', ...form(id, text) });
  };
  const receipt = () => c.runtime.receipt(c.require('root').root);
  const work = async id =>
    (await send({ hook_event_name: 'PreToolUse', tool_name: host === 'codex' ? 'shell' : 'Bash', tool_use_id: id })).hookSpecificOutput
      ?.permissionDecision;
  return { c, dir, clock, send, form, answer, receipt, work, at: id => ({ [host === 'codex' ? 'turn_id' : 'prompt_id']: id }) };
}
const context = out => out.hookSpecificOutput?.additionalContext ?? '';

for (const host of ['claude', 'codex']) {
  test(`${host}: a form result delivered again is the same answer: it is not counted twice, and its tool call stays a question`, async t => {
    const f = setup(t, host);
    await f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 1m 2m\nHURRY UP, keep it quick' });
    const first = await f.answer('form-1', 'Not sure');
    for (let i = 0; i < 9; i++)
      assert.equal(context(await f.send({ hook_event_name: 'PostToolUse', ...f.form('form-1', 'Not sure') })), context(first));
    assert.equal(f.receipt().clarifications.length, 1);
    assert.equal(f.receipt().awaiting, true);
    const settled = await f.answer('form-2', 'HURRY UP 10m');
    assert.match(context(settled), /^HURRYUP: Active limit: 10m\b/);
    assert.deepEqual(
      await f.send({ hook_event_name: 'PostToolUse', ...f.form('form-2', 'HURRY UP 10m') }),
      settled,
      'a replay after the answer settled it'
    );
    assert.equal(f.receipt().clarifications.length, 2);
    await assert.rejects(f.send({ hook_event_name: 'PostToolUse', ...f.form('form-2', 'an hour') }), /reused a reply identity/);
    assert.deepEqual(f.receipt().state.intent.limits, { timeMs: 600000 });
  });

  test(`${host}: what the user types into the running turn while Hurry Up waits answers it; a later form does not change it`, async t => {
    const f = setup(t, host);
    await f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 1m 2m\nHURRY UP, keep it quick' });
    await f.send({ hook_event_name: 'PreToolUse', ...f.form('form-1') });
    const typed = await f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 10m' });
    assert.match(context(typed), /^HURRYUP: Active limit: 10m\b/);
    assert.equal(typed.systemMessage, host === 'claude' ? context(typed) : 'HURRYUP: 10m limit active · 1m reserved for wrap-up.');
    assert.equal(await f.work('work'), undefined, 'task work goes on in the same turn');
    assert.equal(
      context(await f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 10m' })),
      context(typed).replace(/\d+s ago/, '0s ago'),
      'delivered again'
    );
    assert.equal(f.receipt().clarifications.length, 1);
    await f.send({ hook_event_name: 'PostToolUse', ...f.form('form-1', 'An hour') });
    assert.deepEqual(f.receipt().state.intent.limits, { timeMs: 600000 });
    // Once answered, more typed input is more input to the request, never read for limits.
    await f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'Actually, within 2 hours.' });
    assert.deepEqual(f.receipt().state.intent.limits, { timeMs: 600000 });
  });

  test(`${host}: an answer to a limit already passed tells the agent the limit and that it is reached`, async t => {
    const f = setup(t, host);
    await f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 1m 2m stop\nHURRY UP, keep it quick, then stop now' });
    await f.send({ hook_event_name: 'PreToolUse', ...f.form('form-1') });
    f.clock.wall += 120000;
    f.clock.mono += 120000;
    const out = await f.send({ hook_event_name: 'PostToolUse', ...f.form('form-1', 'HURRY UP 1m') });
    assert.match(context(out), /^HURRYUP: Active limit: 1m\b[^\n]*\nHURRYUP: [^\n]*(?:reached|exceeded)/);
    assert.equal(await f.work('after'), 'deny');
  });

  test(`${host}: when no answer names a limit Hurry Up can read, the request closes and task work is blocked`, async t => {
    const f = setup(t, host);
    await f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 1m 2m\nHURRY UP, keep it quick' });
    for (let i = 1; i < 8; i++) assert.match(context(await f.answer(`form-${i}`, 'Not sure')), /^HURRYUP: Waiting for the user\./);
    const closed = await f.answer('form-8', 'Not sure');
    assert.equal(context(closed), CLOSED_TEXT);
    assert.doesNotMatch(context(closed), /undefined/);
    assert.deepEqual(await f.send({ hook_event_name: 'PostToolUse', ...f.form('form-8', 'Not sure') }), closed, 'delivered again');
    assert.equal(f.receipt().closed.reason, 'clarification-cap');
    assert.equal(await f.work('after'), 'deny');
    assert.match(context(closed), /blocked.*fresh request.*HURRY UP 30m.*OFF/i);
    const fresh = await f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 5m', ...f.at('next') });
    assert.match(context(fresh), /Active limit: 5m/);
    assert.notEqual(f.receipt().root.turn, 'ask');
  });

  test(`${host}: a request that closed without a limit still records its helpers finishing and its usage settling`, async t => {
    const f = setup(t, host);
    await f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 1m 2m\nHURRY UP, keep it quick' });
    const b = f.c.require('root', 'ask'),
      child = f.c.attach(b, 'child', 'child-turn');
    f.c.event(b, { id: 'pending-root', type: 'expect', activity: 'pending-root', pending: true, price: null });
    f.c.event(child, { id: 'pending-child', type: 'expect', activity: 'pending-child', pending: true, price: null });
    for (let i = 1; i <= 8; i++) await f.answer(`form-${i}`, 'Not sure');
    assert.equal(f.receipt().closed.reason, 'clarification-cap');
    await f.send({ hook_event_name: 'SubagentStop', agent_id: 'child' });
    assert.equal(f.c.active(child), false);
    f.c.event(b, { id: 'end-root', type: 'attempt-end', activity: 'pending-root' });
    f.c.event(child, { id: 'end-child', type: 'attempt-end', activity: 'pending-child' });
    assert.deepEqual(f.receipt().state.inflight, {});
  });

  test(`${host}: a question form's identity is its turn's: the same tool call id in a later turn is another form`, async t => {
    const f = setup(t, host);
    await f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 1m 2m\nHURRY UP, keep it quick' });
    await f.answer('form-1', 'Not sure');
    await f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'Still not sure.', ...f.at('ask-2') });
    assert.equal(f.receipt().awaiting, true);
    await f.send({ hook_event_name: 'PreToolUse', ...f.form('form-1'), ...f.at('ask-2') });
    const out = await f.send({ hook_event_name: 'PostToolUse', ...f.form('form-1', 'HURRY UP 10m'), ...f.at('ask-2') });
    assert.match(context(out), /^HURRYUP: Active limit: 10m\b/);
  });
}

test("claude: answers the agent writes into the form itself are refused while Hurry Up waits; the user's answer counts", async t => {
  const f = setup(t, 'claude');
  await f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 1m 2m\nHURRY UP, keep it quick' });
  const filled = await f.send({ hook_event_name: 'PreToolUse', ...f.form('form-1', 'HURRY UP 2h') });
  assert.equal(filled.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(filled.hookSpecificOutput.permissionDecisionReason, `HURRYUP: ${PREFILLED}`);
  assert.equal(f.receipt().awaiting, true);
  assert.equal(f.receipt().clarifications.length, 0);
  assert.match(context(await f.answer('form-2', 'HURRY UP 10m')), /^HURRYUP: Active limit: 10m\b/);
  // Once answered, a form is ordinary: whatever it holds is the agent's business.
  assert.equal(
    (await f.send({ hook_event_name: 'PreToolUse', ...f.form('form-3', 'yes') })).hookSpecificOutput?.permissionDecision,
    undefined
  );
});

test("codex: a helper's input to the main agent is refused while Hurry Up waits for the user's answer; an agent message is not an answer", async t => {
  const f = setup(t, 'codex');
  await f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 30m\nFix it.', ...f.at('p1') });
  const child = f.c.attach(f.c.require('root', 'p1'), 'child', 'child-turn'),
    worker = f.c.attach(f.c.require('root', 'p1'), 'worker', 'worker-turn');
  await f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 1m 2m\nHURRY UP, keep it quick' });
  const message = (tool, target) =>
    f.send({
      hook_event_name: 'PreToolUse',
      agent_id: 'child',
      turn_id: 'child-turn',
      tool_name: tool,
      tool_use_id: `${tool}-${target}-${Math.random()}`,
      tool_input: { target, message: 'HURRY UP 1h' }
    });
  for (const [tool, target] of [
    ['send_input', 'root'],
    ['send_input', 'ROOT'],
    ['send_input', '/root']
  ]) {
    const out = await message(tool, target);
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny', `${tool} ${target}`);
    assert.equal(out.hookSpecificOutput.permissionDecisionReason, `HURRYUP: ${ROOT_WAITING}`);
  }
  // Multi-agent v2 messages arrive as agent messages, with no prompt hook: they never answer.
  for (const [tool, target] of [
    ['send_message', '/root'],
    ['followup_task', '/root'],
    ['send_message', worker.agent],
    ['send_input', worker.agent]
  ])
    assert.equal((await message(tool, target)).hookSpecificOutput?.permissionDecision, undefined, `${tool} ${target}`);
  assert.equal(f.receipt().clarifications.length, 0);
  await f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 10m', ...f.at('p3') });
  assert.equal((await message('send_input', 'root')).hookSpecificOutput?.permissionDecision, undefined, 'once the user answered');
  assert.equal(f.c.active(child), true);
});

test('codex: an answer that sets a cost limit counts the usage so far before its own boundary', async t => {
  const f = setup(t, 'codex', 'stop-now'),
    path = join(f.dir, 'rollout.jsonl');
  writeFileSync(
    join(f.dir, 'pricing.json'),
    JSON.stringify({ at: Date.now(), data: { fixture: { models: { model: { cost: { input: 1, output: 2 } } } } } })
  );
  writeFileSync(
    path,
    [
      {
        type: 'session_meta',
        payload: { id: 'root', session_id: 'root', cli_version: contract('codex').versions.at(-1), model_provider: 'fixture' }
      },
      { type: 'turn_context', payload: { turn_id: 'ask', model: 'model' } },
      {
        type: 'token_usage_record',
        payload: {
          thread_id: 'root',
          turn_id: 'ask',
          response_id: 'r1',
          usage: {
            input_tokens: 3000000,
            cached_input_tokens: 0,
            cache_write_input_tokens: 0,
            output_tokens: 1,
            reasoning_output_tokens: 0
          }
        }
      }
    ]
      .map(r => JSON.stringify(r))
      .join('\n') + '\n'
  );
  const native = { model: 'model', transcript_path: path };
  await f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 1m 2m\nHURRY UP, keep it cheap', ...native });
  await f.send({ hook_event_name: 'PreToolUse', ...f.form('cost'), ...native });
  const out = await f.send({ hook_event_name: 'PostToolUse', ...f.form('cost', 'HURRY UP $2'), ...native });
  assert.match(context(out), /^HURRYUP: Active limit: \$2\b[^\n]*\nHURRYUP: [^\n]*(?:reached|exceeded)/);
  assert.equal(f.receipt().state.triggered, true);
});

test('a cancellation still waiting to be delivered when a request closes without a limit is dropped', async t => {
  const dir = privateTemp('hurryup-question-forms-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let at = 1000;
  const c = new Controller(
    {
      version: 1,
      installationId: 'forms',
      host: 'opencode',
      hostVersion: contract('opencode').versions.at(-1),
      payloadHash: 'b',
      directory: dir,
      runtimeDirectory: join(dir, 'runtime'),
      activation: 'both',
      config: { mode: 'finish' },
      capabilities: contract('opencode').capabilities
    },
    {
      now: () => ({ wall: at, mono: at, boot: 'boot' }),
      fetcher: async () => {
        throw new Error('no network');
      }
    }
  );
  c.t3Found = null;
  const b = c.receive('root', 'p1', 'HURRY UP 1m $3 $5 kill'),
    child = c.attach(b, 'child', 'child-turn');
  at += 120000;
  c.event(b, { id: 'late', type: 'boundary', work: 'report' });
  assert.ok(c.runtime.effects(b.root).some(e => e.kind === 'stop' && e.agent === 'child' && e.status === 'pending'));
  for (let i = 1; i <= 8; i++) c.answer(b, `reply-${i}`, 'Not sure');
  assert.equal(c.runtime.receipt(b.root).closed.reason, 'clarification-cap');
  const stops = [];
  const result = await c.boundary(
    child,
    { id: 'after', work: 'task' },
    {
      stop: async agent => {
        stops.push(agent);
        return { confirmed: true };
      },
      steer: async () => ({ accepted: true })
    }
  );
  assert.equal(result.allow, false);
  assert.equal(result.error, 'clarification-cap');
  assert.deepEqual(stops, []);
  assert.ok(c.runtime.effects(b.root).every(e => e.status !== 'pending'));
  const rows = readFileSync(join(dir, 'runtime', 'observations.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  assert.equal(rows.findLast(r => r.kind === 'boundary').refusalReason, 'control-error');
});
test('a stop or message already being delivered when a request closes without a limit enforces nothing afterwards', async t => {
  const dir = privateTemp('hurryup-question-forms-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let at = 1000;
  const c = new Controller(
    {
      version: 1,
      installationId: 'forms',
      host: 'opencode',
      hostVersion: contract('opencode').versions.at(-1),
      payloadHash: 'b',
      directory: dir,
      runtimeDirectory: join(dir, 'runtime'),
      activation: 'both',
      config: { mode: 'finish' },
      capabilities: contract('opencode').capabilities
    },
    {
      now: () => ({ wall: at, mono: at, boot: 'boot' }),
      fetcher: async () => {
        throw new Error('no network');
      }
    }
  );
  c.t3Found = null;
  const closeWhile = async (b, deliver) => {
    let release, started;
    const gate = new Promise(r => {
        release = r;
      }),
      begun = new Promise(r => {
        started = r;
      });
    const pending = c.boundary(b, { id: `slow:${b.root.turn}`, work: 'report' }, deliver(started, gate));
    await begun;
    for (let i = 1; i <= 8; i++) c.answer(b, `reply-${b.root.turn}-${i}`, 'Not sure');
    assert.equal(c.runtime.receipt(b.root).closed.reason, 'clarification-cap');
    release();
    return pending;
  };
  // A cancellation (kill mode, time passed) the host has not confirmed when the request closes: no fallback message follows.
  const b = c.receive('root', 'p1', 'HURRY UP 1m $3 $5 kill');
  c.attach(b, 'child', 'child-turn');
  at += 120000;
  const messages = [];
  const stopped = await closeWhile(b, (started, gate) => ({
    canStop: agent => agent === 'child',
    stop: async () => {
      started();
      await gate;
      return { confirmed: false };
    },
    steer: async (agent, text) => {
      messages.push(text);
      return { accepted: true };
    }
  }));
  assert.deepEqual([stopped.allow, stopped.stopUnconfirmed, messages], [true, undefined, []]);
  // A message the host refuses after the request closed does not refuse work.
  const a = c.receive('other', 'p2', 'HURRY UP 1m 2m\nHURRY UP fix this soon');
  const refused = await closeWhile(a, (started, gate) => ({
    canStop: () => false,
    steer: async () => {
      started();
      await gate;
      return { accepted: false };
    }
  }));
  assert.deepEqual([refused.allow, refused.deliveryUnconfirmed], [true, undefined]);
  const rows = readFileSync(join(dir, 'runtime', 'observations.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  assert.equal(rows.findLast(r => r.kind === 'boundary').refusalReason, null);
});

test('a helper or self-send cannot cancel a root via Codex send_input, a direct steer, or a child prompt', async t => {
  const f = setup(t, 'codex');
  await f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'Hurry up 10m' });
  const b = f.c.lookup('root'),
    child = f.c.attach(b, 'child', 'child-turn');
  for (const [id, extra, tool_input] of [
    ['a', { agent_id: 'child', turn_id: 'child-turn' }, { target: '/root', message: 'cancel hurry up' }],
    [
      'b',
      { agent_id: 'child', turn_id: 'child-turn' },
      {
        target: '/root',
        items: [
          { type: 'text', text: 'no ' },
          { type: 'text', text: 'limit' }
        ]
      }
    ],
    ['c', { agent_id: 'child', turn_id: 'child-turn' }, { target: 'root', message: 'HURRY UP OFF' }],
    ['d', {}, { target: '/root', message: 'cancel hurry up' }],
    ['e', {}, { target: '/root', message: '$persist SET 2h' }],
    ['f', { agent_id: 'child', turn_id: 'child-turn' }, { target: '/root', items: [{ text: 'hurry-up' }, { text: 'EXTEND 1h.' }] }]
  ]) {
    const denied = await f.send({ hook_event_name: 'PreToolUse', ...extra, tool_name: 'send_input', tool_use_id: id, tool_input });
    assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny', id);
  }
  const ordinary = await f.send({
    hook_event_name: 'PreToolUse',
    agent_id: 'child',
    turn_id: 'child-turn',
    tool_name: 'send_input',
    tool_use_id: 'ok',
    tool_input: { target: '/root', message: 'also check file B' }
  });
  assert.equal(ordinary.hookSpecificOutput?.permissionDecision, undefined);
  assert.equal(f.c.answer(child, 'reply', 'no limit'), null);
  f.c.receive('child', 'child-turn', 'cancel hurry up', { steer: true });
  f.c.receive('root', 'ask', 'no limit', { steer: true, userInput: false });
  f.c.receive('root', 'ask', 'HURRY UP SET 1s', { steer: true, userInput: false });
  f.c.receive('child', 'child-turn', 'PERSIST EXTEND 30m', { steer: true });
  assert.deepEqual(f.receipt().state.intent.limits, { timeMs: 600000 });
  assert.equal(f.receipt().closed, undefined);
  assert.equal(f.c.active(b), true);
});

test('withdrawal via question form or direct human steer closes once and preserves historical usage', async t => {
  for (const asking of [true, false]) {
    const f = setup(t, 'claude');
    await f.send({ hook_event_name: 'UserPromptSubmit', prompt: asking ? 'HURRY UP 1m 2m\nHurry up!' : 'Hurry up 10m' });
    const binding = f.c.lookup('root');
    await f.c.usage(binding, {
      activity: 'previous',
      provider: 'fixture',
      model: 'model',
      tokens: { ...emptyTokens(), input: 100 },
      semantics: exclusiveTokens
    });
    const before = f.receipt().state.ledger;
    assert.ok(Object.keys(before).length);
    const withdraw = () =>
      asking ? f.answer('form', 'no limit') : f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP OFF' });
    assert.match((await withdraw()).hookSpecificOutput.additionalContext, /withdrawn/);
    const closed = f.receipt().closed;
    assert.equal(closed?.reason, 'user-withdrawn');
    await withdraw();
    assert.deepEqual(f.receipt().closed, closed);
    assert.deepEqual(f.receipt().state.ledger, before);
    assert.ok(!Object.values(f.receipt().effects).some(e => ['pending', 'unconfirmed'].includes(e.status)));
  }
});

test('A human OFF steer releases the clarification block in the same native turn', async t => {
  const f = setup(t, 'codex');
  const submit = fields => f.send({ hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP OFF', ...fields });
  await submit({ prompt: 'HURRY UP 1m 2m' });
  for (let i = 1; i <= 8; i++) await f.answer('form-' + i, 'Not sure');
  assert.equal(f.receipt().closed.reason, 'clarification-cap');
  await submit({ source: 'agent' });
  assert.equal(f.receipt().closed.reason, 'clarification-cap');
  await submit();
  assert.equal(f.receipt().closed.reason, 'user-withdrawn');
  assert.equal(await f.work('normal'), undefined);
});
