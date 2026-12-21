import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Controller } from '../integrations/common.mjs';
import { hook } from '../integrations/hooks.mjs';
import { extension } from '../integrations/pi.mjs';
import { createPlugin } from '../integrations/opencode.mjs';
import { contract } from '../integrations/registry.mjs';
import { CONTROL_DESCRIPTION, CLOCK_DESCRIPTION, STATUS_DESCRIPTION, INACTIVE_TOOL_TEXT, CONTROL_DEPRECATED } from '../src/semantic.mjs';
import { respond } from '../integrations/control.mjs';
import { hash } from '../src/value.mjs';
import { piToolApi } from './pi-tools.mjs';
import { isolateConfig, testDirectory } from './product-harness.mjs';

const prompt = 'HURRY UP 1s';
function fixture(t, host, mode = 'finish') {
  const dir = testDirectory(t, 'hurryup-adapter ');
  isolateConfig(t, dir);
  let ms = 1000;
  const config = {
    version: 1,
    mcp: true,
    installationId: 'test-installation',
    host,
    hostVersion: contract(host).versions[0],
    payloadHash: 'test-build',
    directory: dir,
    runtimeDirectory: join(dir, 'runtime'),
    activation: 'both',
    config: { mode },
    capabilities: contract(host).capabilities
  };
  const options = {
    now: () => ({ wall: ms, mono: ms, boot: 'boot' }),
    fetcher: async () => {
      throw new Error('no network in fixture');
    }
  };
  return {
    config,
    options,
    advance: n => {
      ms += n;
    }
  };
}
function records(c) {
  return readFileSync(join(c.install.runtimeDirectory, 'observations.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
}

test('the reading is active at receipt with no tool call; the clock starts at receipt and children cannot change it', async t => {
  const f = fixture(t, 'codex'),
    c = new Controller(f.config, f.options),
    b = c.receive('root', 'turn', prompt);
  assert.deepEqual(c.runtime.read(b.root).intent.limits, { timeMs: 1000 });
  f.advance(800);
  const child = c.attach(b, 'child');
  assert.equal(c.inactiveTool(child), CONTROL_DEPRECATED);
  const seen = [];
  f.advance(500);
  await c.boundary(
    b,
    { id: 'boundary', work: 'task' },
    {
      steer: async (_agent, text) => {
        seen.push(text);
        return true;
      }
    }
  );
  assert.equal(c.runtime.read(b.root).elapsed, 1300);
  assert.deepEqual(c.runtime.read(b.root).intent.limits, { timeMs: 1000 });
  const steer = records(c).find(e => e.kind === 'steer');
  assert.equal(steer.eventId, 'boundary');
  assert.equal(steer.deliveryEventId, 'boundary');
  assert.equal(steer.textHash, hash(seen[0]));
  assert.equal(steer.status, 'accepted');
  const activation = records(c).find(e => e.kind === 'activation');
  assert.equal(activation.reading, 'deterministic');
  assert.equal(activation.decisionKind, 'budget');
  assert.equal(activation.committedAt, 1000);
  assert.equal(JSON.stringify(records(c)).includes(prompt), false);
  assert.equal(
    records(c).some(r => r.kind === 'control-rejected'),
    false
  );
});
for (const host of ['codex', 'claude'])
  test(`${host}: command hooks bind root, control, child and repeated native context`, async t => {
    const f = fixture(t, host),
      c = new Controller(f.config, f.options);
    const base = { session_id: 'root', ...(host === 'codex' ? { turn_id: 'turn' } : { prompt_id: 'turn' }) };
    const submit = await hook(c, { ...base, hook_event_name: 'UserPromptSubmit', prompt });
    assert.match(submit.hookSpecificOutput.additionalContext, /^HURRYUP: Active limit: 1s \(clock started at receipt/);
    assert.equal(
      submit.systemMessage,
      host === 'claude' ? submit.hookSpecificOutput.additionalContext : 'HURRYUP: 1s limit active · 100ms reserved for wrap-up.',
      'Claude shows the announcement and Codex shows a short confirmation'
    );
    const b = c.require('root');
    const first = await hook(c, { ...base, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'first-work' });
    assert.equal(first.hookSpecificOutput.permissionDecision, undefined, 'task work starts at once');
    if (host === 'codex') {
      await hook(c, { ...base, hook_event_name: 'PreToolUse', tool_name: 'spawn_agent', tool_use_id: 'spawn' });
      await hook(c, {
        ...base,
        hook_event_name: 'PostToolUse',
        tool_name: 'spawn_agent',
        tool_use_id: 'spawn',
        tool_response: { agent_id: 'child' }
      });
    }
    await hook(c, { ...base, ...(host === 'codex' ? { turn_id: 'child-turn' } : {}), hook_event_name: 'SubagentStart', agent_id: 'child' });
    assert.equal(c.require('child').root.turn, 'turn');
    f.advance(1500);
    for (const call of ['one', 'two']) {
      const result = await hook(c, { ...base, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: call });
      assert.match(result.hookSpecificOutput.additionalContext, /reached or exceeded/);
      c.handoff();
    }
    const dup = await hook(c, { ...base, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'two' });
    assert.equal(dup.hookSpecificOutput.additionalContext, undefined);
    await hook(c, { ...base, hook_event_name: 'SubagentStop', agent_id: 'child' });
    await hook(c, { ...base, hook_event_name: 'Stop' });
    assert.equal(c.active(b), false);
  });
test('Pi extension uses native input, queued steer, tool denial and settled stop', async t => {
  const f = fixture(t, 'pi', 'immediate'),
    handlers = {},
    tools = {},
    entries = [],
    messages = [];
  let aborted = false;
  const pi = {
    on: (name, fn) => {
      handlers[name] = fn;
    },
    registerTool: tool => {
      tools[tool.name] = tool;
    },
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    sendMessage: (...value) => messages.push(value),
    ...piToolApi(tools)
  };
  const context = {
    sessionManager: { getSessionId: () => 'root', getEntries: () => entries },
    model: {},
    abort: () => {
      aborted = true;
    },
    isIdle: () => aborted
  };
  const { controller: c } = extension(pi, f.config, f.options);
  t.after(() => handlers.session_shutdown());
  handlers.input({ text: prompt, source: 'interactive' }, context);
  assert.match((await handlers.before_agent_start({ prompt }, context)).message.content, /^HURRYUP: Active limit: 1s .*Mode: kill \(/);
  const b = c.require('root');
  assert.equal((await tools.hurryup_control.execute('control', {}, null, null, context)).content[0].text, CONTROL_DEPRECATED);
  handlers.session_start({}, context);
  const continuation = records(c).find(r => r.kind === 'continuation' && r.reason === 'native-session-start');
  assert.equal(continuation.receivedAt, 1000);
  assert.equal(continuation.deadlineAt, 2000);
  f.advance(1200);
  await handlers.tool_call({ toolName: 'bash', toolCallId: 'one' }, context);
  assert.equal(aborted, true);
  await handlers.agent_settled({}, context);
  assert.equal(c.active(b), false);
});
function fakeTool() {
  const schema = new Proxy(() => schema, { get: () => schema, apply: () => schema });
  const tool = value => value;
  tool.schema = schema;
  return tool;
}
test('OpenCode plugin delivers transformed context and binds native parentID', async t => {
  const f = fixture(t, 'opencode');
  const client = {
    session: {
      get: async ({ path }) => ({ data: { id: path.id, ...(path.id === 'child' ? { parentID: 'root' } : {}) } }),
      messages: async () => ({
        data: [
          {
            info: { role: 'assistant', id: 'assistant', parentID: 'turn' },
            parts: [{ type: 'tool', callID: 'delegate', state: { metadata: { sessionId: 'child' } } }]
          }
        ]
      }),
      abort: async () => ({}),
      status: async () => ({ data: {} })
    }
  };
  const hooks = await createPlugin({ client }, f.config, fakeTool(), f.options);
  t.after(() => hooks.dispose());
  const output = { message: { id: 'turn' }, parts: [{ type: 'text', text: prompt }] };
  await hooks['chat.message']({ sessionID: 'root' }, output);
  assert.match(output.parts.at(-1).text, /^HURRYUP: Active limit: 1s/);
  const c = new Controller(f.config, f.options);
  assert.equal(await hooks.tool.hurryup_control.execute({}, { sessionID: 'root' }), CONTROL_DEPRECATED);
  await hooks['chat.message']({ sessionID: 'child' }, { message: { id: 'child-turn' }, parts: [{ type: 'text', text: 'investigate' }] });
  assert.equal(c.require('child').root.turn, 'turn');
  f.advance(1200);
  const transformed = { messages: [{ info: { role: 'user', id: 'turn', sessionID: 'root' }, parts: [] }] };
  await hooks['experimental.chat.messages.transform']({}, transformed);
  assert.match(transformed.messages[0].parts.at(-1).text, /reached or exceeded/);
  // The in-place model-input write is the host handoff: accepted once, not re-queued.
  const steers = records(c).filter(r => r.kind === 'steer' && r.participant === hash('root'));
  assert.ok(steers.length >= 1 && steers.every(r => r.status === 'accepted'));
  const again = { messages: [{ info: { role: 'user', id: 'turn', sessionID: 'root' }, parts: [] }] };
  await hooks['experimental.chat.messages.transform']({}, again);
  const repeated = again.messages[0].parts.map(p => p.id).filter(id => transformed.messages[0].parts.some(q => q.id === id));
  assert.deepEqual(repeated, [], 'an accepted reminder is not delivered again at the next boundary');
});

test('OpenCode plugin: a child the parent continues from a later request joins that request; one queued meanwhile does not take it', async t => {
  const f = fixture(t, 'opencode'),
    tasks = ['first'];
  // The parent's assistant messages, one per task call naming the child, each answering the user turn that made it.
  const messages = async () => ({
    data: tasks.map((turn, i) => ({
      info: { role: 'assistant', id: `assistant-${i}`, parentID: turn },
      parts: [{ type: 'tool', callID: `delegate-${i}`, state: { metadata: { sessionId: 'child' } } }]
    }))
  });
  const client = {
    session: {
      get: async ({ path }) => ({ data: { id: path.id, ...(path.id === 'child' ? { parentID: 'root' } : {}) } }),
      messages,
      abort: async () => ({}),
      status: async () => ({ data: {} })
    }
  };
  const hooks = await createPlugin({ client }, f.config, fakeTool(), f.options);
  t.after(() => hooks.dispose());
  const say = (sessionID, id, text) => {
    const output = { message: { id }, parts: [{ type: 'text', text }] };
    return hooks['chat.message']({ sessionID }, output).then(() => output);
  };
  await say('root', 'first', 'use a helper to investigate');
  await say('child', 'child-1', 'investigate');
  const c = new Controller(f.config, f.options);
  assert.equal(c.require('child').root.turn, 'first');
  // The next request sets a limit and continues the same child (task with task_id).
  await say('root', 'turn', prompt);
  tasks.push('turn');
  const output = await say('child', 'child-2', 'and the README');
  assert.equal(c.require('child').root.turn, 'turn');
  assert.match(output.parts.at(-1).text, /^HURRYUP: /);
  // A request without a limit is queued while that task call is still running the child: the child stays under the limit.
  await say('root', 'later', 'then summarise it');
  await say('child', 'child-3', 'and the tests');
  assert.equal(c.require('child').root.turn, 'turn');
});

test('OpenCode pre-tool denial carries due reminders in the tool error result and records that handoff', async t => {
  const f = fixture(t, 'opencode');
  const client = {
    session: {
      get: async ({ path }) => ({ data: { id: path.id } }),
      messages: async () => ({
        data: [
          { info: { role: 'assistant', id: 'assistant', parentID: 'turn' }, parts: [{ type: 'tool', callID: 'late-delegate', state: {} }] }
        ]
      }),
      abort: async () => ({}),
      status: async () => ({ data: {} })
    }
  };
  const hooks = await createPlugin({ client }, f.config, fakeTool(), f.options);
  t.after(() => hooks.dispose());
  await hooks['chat.message']({ sessionID: 'root' }, { message: { id: 'turn' }, parts: [{ type: 'text', text: prompt }] });
  const c = new Controller(f.config, f.options),
    b = c.require('root');
  f.advance(1200);
  await assert.rejects(
    hooks['tool.execute.before']({ sessionID: 'root', callID: 'late-delegate', tool: 'task' }, { args: {} }),
    e => /^HURRYUP: .*reached or exceeded.*\nThis tool call was not run\.$/s.test(e.message) && !/HURRYUP: HURRYUP:/.test(e.message)
  );
  const steers = records(c).filter(r => r.kind === 'steer' && r.deliveryEventId === 'pre:late-delegate');
  assert.ok(
    steers.length >= 1 && steers.every(r => r.status === 'accepted'),
    'left pending at dispatch, accepted once when handed off in the error result'
  );
  const accepted = new Set(steers.filter(r => r.status === 'accepted').map(r => r.effectId));
  assert.ok(
    c.runtime
      .effects(b.root)
      .filter(e => accepted.has(e.id))
      .every(e => e.status === 'accepted')
  );
  const transformed = { messages: [{ info: { role: 'user', id: 'turn', sessionID: 'root' }, parts: [] }] };
  await hooks['experimental.chat.messages.transform']({}, transformed);
  assert.ok(
    !records(c).some(r => r.kind === 'steer' && accepted.has(r.effectId) && r.deliveryEventId !== 'pre:late-delegate'),
    'a handed-off reminder is not delivered again'
  );
});

test('OpenCode finish mode lets ordinary work run after the limit; the due reminder waits for the tool result', async t => {
  // Live OpenCode single: every tool call after the limit (read, apply_patch, bash) was thrown as an error only because a
  // reminder was due, although finish mode allowed finishing current work. Nothing the model did after the limit ran.
  const f = fixture(t, 'opencode');
  const calls = ['late-read', 'late-patch'];
  const client = {
    session: {
      get: async ({ path }) => ({ data: { id: path.id } }),
      messages: async () => ({
        data: [
          {
            info: { role: 'assistant', id: 'assistant', parentID: 'turn' },
            parts: calls.map(callID => ({ type: 'tool', callID, state: {} }))
          }
        ]
      }),
      abort: async () => ({}),
      status: async () => ({ data: {} })
    }
  };
  const hooks = await createPlugin({ client }, f.config, fakeTool(), f.options);
  t.after(() => hooks.dispose());
  await hooks['chat.message']({ sessionID: 'root' }, { message: { id: 'turn' }, parts: [{ type: 'text', text: prompt }] });
  const c = new Controller(f.config, f.options),
    b = c.require('root');
  f.advance(1200);
  await hooks['tool.execute.before']({ sessionID: 'root', callID: 'late-read', tool: 'read' }, { args: {} });
  assert.ok(
    c.runtime.effects(b.root).some(e => e.kind === 'steer' && e.status === 'pending'),
    'the due reminder stays pending'
  );
  const output = { output: 'file contents' };
  await hooks['tool.execute.after']({ sessionID: 'root', callID: 'late-read', tool: 'read' }, output);
  assert.match(output.output, /^file contents\n.*reached or exceeded/s, 'delivered once, with the tool result');
  assert.equal(
    c.runtime.effects(b.root).some(e => e.kind === 'steer' && e.status === 'pending' && e.agent === b.agent),
    false
  );
  await hooks['tool.execute.before']({ sessionID: 'root', callID: 'late-patch', tool: 'apply_patch' }, { args: {} });
  assert.ok(
    records(c)
      .filter(r => r.kind === 'boundary' && r.eventId.startsWith('pre:late-'))
      .every(r => r.allow === true)
  );
});

// MCP lists only the read tools. Legacy calls to hurryup_control still receive a
// deprecated no-op on every root; hurryup_status is a no-op without a budget. Neither call stores a result or records anything.
const ordinary = 'Explain why "HURRY UP" in the docs is only a quoted phrase.';
const unchanged = (c, b) => {
  const receipt = hash(c.runtime.receipt(b.root)),
    rows = records(c).length;
  return () => {
    assert.equal(hash(c.runtime.receipt(b.root)), receipt);
    assert.equal(records(c).length, rows, 'no decision, activation or boundary record');
  };
};
const denial = text => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: text }
});
for (const host of ['codex', 'claude'])
  test(`${host}: hurryup_control is a deprecated no-op on every root; status works only with a budget`, async t => {
    const f = fixture(t, host),
      c = new Controller(f.config, f.options),
      base = turn => ({ session_id: 'root', ...(host === 'codex' ? { turn_id: turn } : { prompt_id: turn }) });
    assert.deepEqual(
      respond({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, f.config).result.tools.map(tool => [tool.name, tool.description]),
      [
        ['hurryup_status', STATUS_DESCRIPTION],
        ['hurryup_clock', CLOCK_DESCRIPTION]
      ]
    );
    assert.equal(
      respond(
        {
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: { name: 'hurryup_control', arguments: { binding: 'x', decision: { kind: 'budget', limits: { timeMs: 99999999 } } } }
        },
        f.config
      ).result.content[0].text,
      CONTROL_DEPRECATED
    );
    assert.deepEqual(await hook(c, { ...base('first'), hook_event_name: 'UserPromptSubmit', prompt: ordinary }), {});
    const idle = c.require('root', 'first'),
      same = unchanged(c, idle);
    for (const [tool_name, tool_input, text] of [
      [
        'mcp__hurryup__hurryup_control',
        { binding: c.runtime.receipt(idle.root).binding, decision: { kind: 'budget' } },
        CONTROL_DEPRECATED
      ],
      ['mcp__hurryup__hurryup_status', { binding: c.runtime.receipt(idle.root).binding }, INACTIVE_TOOL_TEXT],
      ['hurryup_control', {}, CONTROL_DEPRECATED]
    ]) {
      assert.deepEqual(
        await hook(c, { ...base('first'), hook_event_name: 'PreToolUse', tool_name, tool_use_id: tool_name, tool_input }),
        denial(text)
      );
      for (const hook_event_name of ['PostToolUse', 'PostToolUseFailure'])
        assert.deepEqual(
          await hook(c, { ...base('first'), hook_event_name, tool_name, tool_use_id: tool_name, tool_input }),
          {},
          'a post-tool event for the no-op records nothing'
        );
    }
    same();
    assert.equal(existsSync(join(f.config.runtimeDirectory, 'control-results')), false, 'no stored MCP result');
    const announced = (await hook(c, { ...base('second'), hook_event_name: 'UserPromptSubmit', prompt })).hookSpecificOutput
      .additionalContext;
    const b = c.require('root', 'second'),
      binding = c.runtime.receipt(b.root).binding;
    assert.ok(announced.includes(`hurryup_status with binding ${binding}`));
    const active = unchanged(c, b);
    assert.deepEqual(
      await hook(c, {
        ...base('second'),
        hook_event_name: 'PreToolUse',
        tool_name: 'mcp__hurryup__hurryup_control',
        tool_use_id: 'control',
        tool_input: { binding, decision: { kind: 'budget', limits: { timeMs: 99999999 } } }
      }),
      denial(CONTROL_DEPRECATED)
    );
    active();
    assert.deepEqual(c.runtime.read(b.root).intent.limits, { timeMs: 1000 }, 'the model cannot change the limit');
    const status = await hook(c, {
      ...base('second'),
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__hurryup__hurryup_status',
      tool_use_id: 'status',
      tool_input: { binding }
    });
    assert.equal(status.hookSpecificOutput.permissionDecision, 'allow');
    assert.match(status.hookSpecificOutput.additionalContext, /Elapsed/);
    assert.match(
      respond({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hurryup_status', arguments: { binding } } }, f.config).result
        .content[0].text,
      /Elapsed/
    );
    assert.equal(
      respond(
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hurryup_status', arguments: { binding, extra: 1 } } },
        f.config
      ).result.isError,
      true,
      'an unauthorized status call is refused'
    );
  });
// On static-list hosts every user prompt is a new root, and an earlier HURRY UP turn's status binding stays in history.
for (const host of ['codex', 'claude'])
  test(`${host}: a status binding left in history by an earlier HURRY UP turn is closed on a later ordinary turn`, async t => {
    const f = fixture(t, host),
      c = new Controller(f.config, f.options),
      base = turn => ({ session_id: 'root', ...(host === 'codex' ? { turn_id: turn } : { prompt_id: turn }) });
    await hook(c, { ...base('first'), hook_event_name: 'UserPromptSubmit', prompt });
    const old = c.runtime.receipt(c.require('root', 'first').root).binding;
    await hook(c, { ...base('first'), hook_event_name: 'Stop' });
    assert.deepEqual(await hook(c, { ...base('second'), hook_event_name: 'UserPromptSubmit', prompt: 'Now update the README.' }), {});
    const later = c.require('root', 'second'),
      same = unchanged(c, later);
    assert.notEqual(c.runtime.receipt(later.root).binding, old);
    assert.deepEqual(
      await hook(c, {
        ...base('second'),
        hook_event_name: 'PreToolUse',
        tool_name: 'mcp__hurryup__hurryup_status',
        tool_use_id: 'status',
        tool_input: { binding: old }
      }),
      denial(INACTIVE_TOOL_TEXT)
    );
    same();
    for (const text of [STATUS_DESCRIPTION, INACTIVE_TOOL_TEXT]) {
      assert.match(text, /latest user request/);
      assert.doesNotMatch(text, /this conversation/);
    }
    assert.match(INACTIVE_TOOL_TEXT, /earlier request is closed/);
    assert.match(CONTROL_DESCRIPTION, /Deprecated and has no effect/);
  });
test('OpenCode: hurryup_control is a deprecated no-op; status is a no-op without a budget', async t => {
  const o = fixture(t, 'opencode'),
    client = {
      session: {
        get: async ({ path }) => ({ data: { id: path.id } }),
        messages: async () => ({
          data: [
            {
              info: { role: 'assistant', parentID: 'first' },
              parts: ['noop-control', 'noop-status'].map(callID => ({ type: 'tool', callID }))
            },
            { info: { role: 'assistant', parentID: 'second' }, parts: [{ type: 'tool', callID: 'late-control' }] }
          ]
        }),
        abort: async () => ({}),
        status: async () => ({ data: {} })
      }
    };
  const hooks = await createPlugin({ client }, o.config, fakeTool(), o.options),
    oc = new Controller(o.config, o.options);
  t.after(() => hooks.dispose());
  assert.deepEqual(
    [hooks.tool.hurryup_control.description, hooks.tool.hurryup_status.description],
    [CONTROL_DESCRIPTION, STATUS_DESCRIPTION]
  );
  const idle = { message: { id: 'first' }, parts: [{ type: 'text', text: ordinary }] };
  await hooks['chat.message']({ sessionID: 'root' }, idle);
  assert.equal(idle.parts.length, 1);
  let same = unchanged(oc, oc.require('root', 'first'));
  for (const [name, text] of [
    ['hurryup_control', CONTROL_DEPRECATED],
    ['hurryup_status', INACTIVE_TOOL_TEXT]
  ]) {
    const input = { tool: name, sessionID: 'root', callID: `noop-${name.slice(8)}` },
      output = { output: text };
    await hooks['tool.execute.before'](input, { args: {} });
    assert.equal(await hooks.tool[name].execute({}, { sessionID: 'root' }), text);
    await hooks['tool.execute.after'](input, output);
    assert.equal(output.output, text);
  }
  same();
  const busy = { message: { id: 'second' }, parts: [{ type: 'text', text: prompt }] };
  await hooks['chat.message']({ sessionID: 'root' }, busy);
  assert.match(busy.parts.at(-1).text, /^HURRYUP: Active limit: 1s/);
  same = unchanged(oc, oc.require('root', 'second'));
  const late = { tool: 'hurryup_control', sessionID: 'root', callID: 'late-control' },
    lateOut = { output: CONTROL_DEPRECATED };
  await hooks['tool.execute.before'](late, { args: {} });
  assert.equal(await hooks.tool.hurryup_control.execute({ decision: { kind: 'budget' } }, { sessionID: 'root' }), CONTROL_DEPRECATED);
  await hooks['tool.execute.after'](late, lateOut);
  same();
  assert.match(await hooks.tool.hurryup_status.execute({}, { sessionID: 'root' }), /Elapsed/);
});

// Astra review: a helper that completed and then got a follow-up from its parent was refused as inactive. Each host's follow-up
// reaches Hurry Up as a child prompt or a renewed helper start; either revives the helper under the root's clock and budget.
test('a finished helper resumed by its parent works again under the shared limit, on every follow-up path', async t => {
  const paths = {
    'child prompt (Codex send_input, OpenCode task_id)': (c, _child) => c.receive('child', 'follow-up', 'Also check the tests.'),
    'helper started again (Claude SendMessage)': (c, child, root) => c.attach(root, 'child')
  };
  for (const [name, follow] of Object.entries(paths)) {
    const f = fixture(t, 'claude'),
      c = new Controller(f.config, f.options),
      root = c.receive('root', 'turn', 'HURRY UP 5m\nfix the parser.');
    const child = c.attach(root, 'child');
    c.finish(child, 'done-1');
    assert.equal(c.active(child), false, name);
    f.advance(60000);
    const resumed = follow(c, child, root);
    assert.equal(c.active(resumed), true, name);
    assert.equal(
      (await c.boundary(resumed, { id: 'work', work: 'task' }, { transportAck: true, steer: async () => ({ queued: true }) })).allow,
      true,
      name
    );
    const s = c.runtime.read(root.root);
    assert.ok(s.elapsed >= 60000, name);
    assert.equal(s.intent.limits.timeMs, 300000, name);
    c.finish(resumed, 'done-1');
    assert.equal(c.active(resumed), false, `${name}: finishes again with a repeated identity`);
  }
});

test('Claude Code: SubagentStart for a helper that already stopped revives it; its next tool runs', async t => {
  const f = fixture(t, 'claude'),
    c = new Controller(f.config, f.options),
    base = { session_id: 'root', prompt_id: 'p1' };
  await hook(c, { ...base, hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 5m\nuse a helper.' });
  await hook(c, { ...base, hook_event_name: 'SubagentStart', agent_id: 'helper-1', agent_type: 'general-purpose' });
  await hook(c, { ...base, hook_event_name: 'SubagentStop', agent_id: 'helper-1', agent_type: 'general-purpose' });
  const stopped = await hook(c, {
    ...base,
    agent_id: 'helper-1',
    hook_event_name: 'PreToolUse',
    tool_name: 'Read',
    tool_use_id: 'r1',
    tool_input: {}
  });
  assert.equal(stopped.hookSpecificOutput.permissionDecision, 'deny');
  await hook(c, { ...base, hook_event_name: 'SubagentStart', agent_id: 'helper-1', agent_type: 'general-purpose' });
  const resumed = await hook(c, {
    ...base,
    agent_id: 'helper-1',
    hook_event_name: 'PreToolUse',
    tool_name: 'Read',
    tool_use_id: 'r2',
    tool_input: {}
  });
  assert.notEqual(resumed.hookSpecificOutput?.permissionDecision, 'deny');
});

test('Codex shows only the active root limit and reserve while the model receives the full guidance', async t => {
  const { config, options } = fixture(t, 'codex');
  const c = new Controller(config, options);
  const submit = (turn_id, prompt) => hook(c, { session_id: 'root', turn_id, hook_event_name: 'UserPromptSubmit', prompt });
  assert.equal((await submit('ordinary', 'fix the parser')).systemMessage, undefined);
  assert.equal((await submit('asking', 'HURRY UP 1m 2m\nHURRY UP, be quick')).systemMessage, undefined);
  const active = await submit('answer', 'PERSIST 20m');
  assert.equal(active.systemMessage, 'HURRYUP: 20m persistent run active · 2m reserved for wrap-up.');
  assert.match(
    active.hookSpecificOutput.additionalContext,
    /Persistent target: keep checking and improving until wrap-up.*hurryup_status with binding/
  );
  assert.equal((await submit('answer', 'also run the tests')).systemMessage, undefined);
});

test('Claude checks MCP bindings only for its own tools and refuses T3 launches during an active request', async t => {
  const { config, options } = fixture(t, 'claude'),
    c = new Controller(config, options);
  const base = { session_id: 'root', prompt_id: 'turn' };
  await hook(c, { ...base, hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 10m' });
  const call = (tool_name, tool_input = { binding: 'wrong' }) =>
    hook(c, { ...base, hook_event_name: 'PreToolUse', tool_name, tool_use_id: tool_name, tool_input });
  await assert.rejects(call('mcp__hurryup__hurryup_status'), /different root/);
  assert.equal((await call('mcp__other__hurryup_status'))?.hookSpecificOutput?.permissionDecision, undefined);
  assert.equal((await call('Bash', { command: 't3 thread start . nightly' })).hookSpecificOutput.permissionDecision, 'deny');
  assert.deepEqual(
    respond({ id: 1, method: 'tools/list' }, config).result.tools.map(tool => [tool.name, tool.annotations.readOnlyHint]),
    [
      ['hurryup_status', true],
      ['hurryup_clock', true]
    ]
  );
});
