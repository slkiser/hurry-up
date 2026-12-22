import { pinnedPackage } from './pinned-cli.mjs';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { extension } from '../integrations/pi.mjs';
import { T3_ISSUES } from '../integrations/t3.mjs';
import { contract } from '../integrations/registry.mjs';
import { INACTIVE_TOOL_TEXT, CONTROL_DEPRECATED } from '../src/semantic.mjs';
import { read } from '../src/intent.mjs';
import { start } from '../src/core.mjs';
import { hash } from '../src/value.mjs';
import { promptFor } from '../bench/plan.mjs';
import { correlateProduct, assess } from '../bench/evidence.mjs';
import { textFingerprints } from '../bench/protocols.mjs';
import { piToolApi } from './pi-tools.mjs';
import { privateTemp } from './private-temp.mjs';

const prompt = timeMs =>
  'HURRY UP ' +
  timeMs +
  'ms\n' +
  promptFor({
    host: 'pi',
    task: 'lightweight',
    arm: 'product',
    activation: 'automatic',
    topology: 'single',
    constraint: 'time',
    caseName: timeMs === 60000 ? 'under' : 'over',
    timeMs
  });
const guarantee = 'Require a guaranteed hard ceiling for the time allowance.';
const referencePrompt = promptFor({
  host: 'pi',
  task: 'lightweight',
  arm: 'product',
  activation: 'automatic',
  topology: 'single',
  constraint: 'time',
  caseName: 'reference',
  timeMs: 60000
});

for (const ms of [60000, 1000])
  test(`reading: generated ${ms}ms deadline is nominal; guarantee wording in task text never changes the shortcut`, () => {
    const request = prompt(ms),
      nominal = read(request);
    assert.deepEqual(
      [nominal.status, nominal.limits, nominal.strictness, nominal.hard],
      ['active', { timeMs: ms }, { time: 'nominal' }, false]
    );
    const strict = read(request + ' ' + guarantee);
    assert.deepEqual([strict.limits, strict.strictness, strict.hard], [{ timeMs: ms }, { time: 'nominal' }, false]);
    assert.deepEqual(strict.evidence, nominal.evidence);
    assert.deepEqual(
      read(request + ` Quoted documentation: "${guarantee}"`).strictness,
      { time: 'nominal' },
      "quoted guarantee wording is not the user's request"
    );
  });

test('Inactive host issue in Pi blocks the session command through the native tool callback', async t => {
  const { c, handlers, ctx } = setup(t, '', { input: false });
  c.t3Found = { unknown: true };
  handlers.input({ text: 'ordinary work', source: 'interactive' }, ctx);
  const shell = command => handlers.tool_call({ toolName: 'bash', toolCallId: command, input: { command } }, ctx);
  assert.equal(await shell('pwd'), undefined);
  assert.deepEqual(await shell('hurry-up arm --cap 4h'), {
    block: true,
    reason: `HURRYUP: This request could not be verified. ${T3_ISSUES.host('pi')}`
  });
});

function setup(t, request, { legacyHard = false, mode = 'finish', activation = 'both', input = true } = {}) {
  const dir = privateTemp('pi-semantic-test-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'pricing.json'),
    JSON.stringify({ at: Date.now(), data: { fixture: { models: { model: { cost: { input: 1, output: 2 } } } } } })
  );
  let now = 1000,
    aborts = 0;
  const handlers = {},
    tools = {},
    entries = [],
    queued = [],
    requests = [],
    sendOptions = [],
    offered = [];
  const config = {
    version: 1,
    installationId: 'pi-semantic-test',
    host: 'pi',
    hostVersion: contract('pi').versions[0],
    payloadHash: hash('test-payload'),
    directory: dir,
    runtimeDirectory: join(dir, 'runtime'),
    activation,
    config: { mode },
    capabilities: contract('pi').capabilities
  };
  const pi = {
    on: (name, fn) => {
      handlers[name] = fn;
    },
    registerTool: tool => {
      tools[tool.name] = tool;
    },
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    sendMessage: (message, options) => {
      queued.push(message);
      sendOptions.push(options);
      f.onSend?.(message, options);
    },
    ...piToolApi(tools, offered)
  };
  const ctx = {
    sessionManager: { getSessionId: () => 'native-pi-root', getEntries: () => entries },
    model: { provider: 'fixture', id: 'model' },
    abort: () => {
      aborts++;
    },
    isIdle: () => false
  };
  const {
    controller: c,
    driver,
    current
  } = extension(pi, config, {
    now: () => ({ wall: now, mono: now, boot: 'test-boot' }),
    fetcher: async () => assert.fail('No pricing network in callback regression')
  });
  t.after(() => handlers.session_shutdown());
  if (input) handlers.input({ text: request, source: 'interactive' }, ctx);
  const binding = input ? c.require('native-pi-root') : null;
  if (legacyHard) {
    const old = c.runtime.store.transaction(binding.root, receipt => {
      const intent = { ...receipt.state.intent, hard: true, strictness: { time: 'hard' }, grammar: 'hurry-up-reading/7' };
      receipt.grammar = intent.grammar;
      receipt.reading = { ...receipt.reading, hard: true, strictness: intent.strictness, grammar: intent.grammar };
      receipt.digest = hash(receipt.reading);
      receipt.state = start({
        root: binding.root,
        intent,
        options: config.config,
        clock: receipt.received,
        capabilities: config.capabilities
      });
      return { value: receipt, result: receipt };
    });
    c.activation(binding, old);
  }
  const provider = async () => {
    await handlers.before_provider_request({}, ctx);
    requests.push({ index: requests.length + 1 });
  };
  const response = () =>
    handlers.message_end(
      {
        message: {
          role: 'assistant',
          provider: 'fixture',
          model: 'model',
          stopReason: 'toolUse',
          usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 }
        }
      },
      ctx
    );
  const observations = () => readFileSync(join(config.runtimeDirectory, 'observations.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const f = {
    c,
    binding,
    ctx,
    handlers,
    queued,
    sendOptions,
    driver,
    requests,
    provider,
    response,
    observations,
    aborts: () => aborts,
    advance: ms => {
      now += ms;
    },
    pi,
    tools,
    offered,
    current
  };
  return f;
}

test('Pi finishes when the last message first exceeds the time limit', async t => {
  const f = setup(t, 'HURRY UP 1m');
  await f.provider();
  f.advance(61000);
  assert.equal(f.c.runtime.read(f.binding.root).triggered, false);
  await f.response();
  assert.equal(f.c.runtime.read(f.binding.root).triggered, true);
  await f.handlers.agent_settled({}, f.ctx);
  assert.deepEqual(f.c.runtime.read(f.binding.root).inflight, {});
  assert.equal(f.c.active(f.binding), false);
});

test('Pi keeps a new prompt active when it arrives during settlement of an expired turn', async t => {
  const f = setup(t, 'HURRY UP 1m');
  await f.provider();
  f.advance(61000);
  const approximate = f.c.approximate.bind(f.c);
  t.mock.method(f.c, 'approximate', async (...args) => {
    f.handlers.input({ text: 'HURRY UP 5m', source: 'interactive' }, f.ctx);
    return approximate(...args);
  });
  await f.handlers.agent_settled({}, f.ctx);
  assert.notEqual(f.current().runId, f.binding.runId);
  assert.ok(f.c.active(f.current()));
  assert.equal(f.c.active(f.binding), false);
});

test('Pi interactive withdrawal during a run closes the current request in place', async t => {
  const f = setup(t, prompt(60000));
  await f.handlers.before_agent_start({ prompt: prompt(60000) }, f.ctx);
  assert.ok(f.c.active(f.binding));
  const entries = f.ctx.sessionManager.getEntries().length;
  await f.handlers.input({ source: 'interactive', streamingBehavior: 'steer', text: 'cancel hurry up' }, f.ctx);
  assert.equal(f.c.runtime.receipt(f.binding.root).closed?.reason, 'user-withdrawn');
  assert.equal(f.c.active(f.binding), false);
  assert.equal(f.ctx.sessionManager.getEntries().length, entries);
});

test('Pi ordinary steers and non-interactive withdrawals retain the active request', async t => {
  const f = setup(t, prompt(60000));
  const original = f.current();
  for (const event of [
    { source: 'interactive', streamingBehavior: 'steer', text: 'Explain cancel hurry up' },
    { source: 'extension', text: 'cancel hurry up' },
    { source: 'agent', streamingBehavior: 'steer', text: 'cancel hurry up' },
    { source: 'rpc', text: 'cancel hurry up' }
  ]) {
    await f.handlers.input(event, f.ctx);
    assert.equal(f.current(), original, event.source);
    assert.ok(f.c.active(original), event.source);
  }
});

for (const ms of [60000, 1000])
  for (const explicitHard of [false, true])
    test(`Pi real callbacks: ${ms}ms ${explicitHard ? 'stored legacy hard limit refuses' : 'nominal finish admits'} the first provider request with no control call`, async t => {
      const request = prompt(ms) + (explicitHard ? ' ' + guarantee : ''),
        f = setup(t, request, { legacyHard: explicitHard });
      const announced = (await f.handlers.before_agent_start({ prompt: request }, f.ctx)).message.content;
      assert.match(
        announced,
        new RegExp(
          `^HURRYUP: Active limit: ${ms / 1000 >= 60 ? '1m' : '1s'}${explicitHard ? ' \\(hard ceiling requested\\)' : ''} \\(clock started at receipt`
        )
      );
      const original = f.c.runtime.receipt(f.binding.root),
        state = f.c.runtime.read(f.binding.root);
      assert.deepEqual(state.start, original.received);
      assert.equal(state.intent.limits.timeMs, ms);
      if (explicitHard) {
        assert.match(announced, /Blocked until resolved: This harness cannot guarantee the strict ceiling requested/);
        assert.ok(f.observations().some(r => r.kind === 'activation' && r.refusalReason === 'hard-ceiling-unavailable'));
        await assert.rejects(f.provider, /Additional model work is blocked/);
        assert.equal(f.aborts(), 1);
        assert.equal(f.requests.length, 0);
      } else {
        await f.provider();
        f.advance(12324);
        await f.response();
        await f.provider();
        assert.equal(f.requests.length, 2);
        assert.equal(f.aborts(), 0);
        await f.response();
        const later = f.c.runtime.read(f.binding.root);
        assert.equal(later.elapsed, 12324);
        assert.equal(Object.keys(later.ledger).length, 2);
        assert.equal(Object.values(later.ledger)[0].observation.tokens.input, 10);
      }
      assert.deepEqual(f.queued, [], 'tool and admission boundaries queue no Pi steering');
      assert.equal(
        correlateProduct(f.observations(), [], { host: 'pi', topology: 'single' }, f.c.install).some(r => r.kind === 'delivery'),
        false,
        'queued steering is not model delivery'
      );
      await f.handlers.agent_settled({}, f.ctx);
      assert.equal(f.c.active(f.binding), false);
    });

test('Pi model-input boundary injects a due reminder into this request without another turn', async t => {
  const f = setup(t, prompt(1000));
  f.advance(600);
  const original = f.c.runtime.receipt(f.binding.root),
    messages = [{ role: 'user', content: 'Original task', timestamp: 0 }];
  const result = await f.handlers.context({ messages }, f.ctx);
  assert.equal(messages.length, 1);
  assert.equal(result.messages.length, 2);
  assert.match(result.messages[1].content, /HURRYUP:/);
  assert.equal(f.queued.length, 0);
  assert.deepEqual(f.c.runtime.receipt(f.binding.root).received, original.received);
  await f.handlers.agent_settled({}, f.ctx);
});
test('Pi aborts a provider request when its sequence record cannot be read', async t => {
  const f = setup(t, prompt(60000));
  const sequence = f.c.bindings.path({ sequence: `request:${f.binding.session}:${f.binding.turn}` });
  writeFileSync(sequence, 'invalid sequence record');
  await assert.rejects(f.provider());
  assert.equal(f.aborts(), 1, 'Pi catches callback errors and would send the request unless Hurry Up aborts');
  assert.equal(f.requests.length, 0);
});
for (const input of [true, false])
  test(`Pi aborts after failed ${input ? 'user input' : 'SDK prompt'} capture, until a new input is captured`, async t => {
    const f = setup(t, prompt(60000), { input: false }),
      receive = f.c.receive;
    f.c.receive = () => {
      throw new Error('capture failed');
    };
    if (input) assert.throws(() => f.handlers.input({ text: prompt(60000), source: 'interactive' }, f.ctx));
    await assert.rejects(f.handlers.before_agent_start({ prompt: prompt(60000) }, f.ctx));
    await assert.rejects(f.provider());
    assert.equal(f.aborts(), 1);
    f.c.receive = receive;
    await assert.rejects(f.handlers.before_agent_start({ prompt: prompt(60000) }, f.ctx), /Hurry Up/);
    f.handlers.input({ text: prompt(60000), source: 'interactive' }, f.ctx);
    await f.provider();
    assert.equal(f.requests.length, 1, 'a genuinely new input can recover');
  });

// Pi 1.2.0+ fires before_agent_start for a run an idle sendMessage(..., { triggerTurn: true }) starts: messageType "custom", no prompt.
test('Pi before_agent_start of a promptless custom run starts no request, aborts nothing, and leaves an active request alone', async t => {
  const custom = { messageType: 'custom', message: { role: 'custom', customType: 'ext', content: 'go', display: true, timestamp: 0 } };
  const f = setup(t, prompt(60000), { input: false });
  assert.equal(await f.handlers.before_agent_start(custom, f.ctx), undefined);
  assert.equal(f.current(), null, 'no user request, so none is captured');
  await f.provider();
  assert.equal(f.requests.length, 1);
  assert.equal(f.aborts(), 0, 'the untracked run is not aborted');
  // A later user prompt (an SDK entry that bypasses input) is still captured at its own before_agent_start.
  assert.match(
    (await f.handlers.before_agent_start({ messageType: 'user', prompt: prompt(60000) }, f.ctx)).message.content,
    /^HURRYUP: Active limit: 1m/
  );
  const root = f.current();
  assert.ok(root);
  // A custom run while that request is active continues it: same root, no second announcement, no abort.
  assert.equal(await f.handlers.before_agent_start(custom, f.ctx), undefined);
  assert.equal(f.current(), root);
  await f.provider();
  assert.equal(f.requests.length, 2);
  assert.equal(f.aborts(), 0);
  await f.handlers.agent_settled({ aborted: false }, f.ctx);
  assert.equal(f.c.active(root), false);
});

test('Pi active steering omits triggerTurn; idle delivery never requests a new turn', async t => {
  const f = setup(t, prompt(1000));
  await f.driver.steer(f.binding.agent, 'Active reminder', 'active');
  f.ctx.isIdle = () => true;
  await f.driver.steer(f.binding.agent, 'Idle reminder', 'idle');
  assert.deepEqual(f.sendOptions, [{ deliverAs: 'steer' }, { deliverAs: 'steer' }]);
  await f.handlers.agent_settled({}, f.ctx);
});

test('Pi deprecated control call is a no-op on an active root: binding, clock, limits and covered usage are unchanged', async t => {
  const request = prompt(60000),
    f = setup(t, request);
  await f.handlers.before_agent_start({ prompt: request }, f.ctx);
  await f.provider();
  f.advance(500);
  await f.response();
  const before = hash(f.c.runtime.receipt(f.binding.root)),
    rows = f.observations().length;
  const forged = {
    binding: f.c.runtime.receipt(f.binding.root).binding,
    decision: { kind: 'budget', limits: { timeMs: 99999999 }, strictness: { time: 'hard' } }
  };
  assert.equal((await f.tools.hurryup_control.execute('control', forged, null, null, f.ctx)).content[0].text, CONTROL_DEPRECATED);
  assert.equal(hash(f.c.runtime.receipt(f.binding.root)), before);
  assert.equal(f.observations().length, rows);
  await f.provider();
  f.advance(500);
  await f.response();
  const state = f.c.runtime.read(f.binding.root);
  assert.equal(f.requests.length, 2);
  assert.equal(f.aborts(), 0);
  assert.equal(state.elapsed, 1000);
  assert.deepEqual(state.intent.limits, { timeMs: 60000 });
  assert.equal(state.intent.strictness.time, 'nominal');
  assert.equal(Object.keys(state.ledger).length, 2);
  await f.handlers.agent_settled({}, f.ctx);
});

// Offline regressions on the real pi-agent-core loops in the isolated bench installs (never ~/.pi).
// A scripted stream function replaces the provider: no network, no model, no inference.
// Each checked solo SDK runs when its pinned install exists.
const piSDK = version => {
  const sdk = pinnedPackage('pi', version, '@earendil-works/pi-coding-agent');
  return sdk && pathToFileURL(join(sdk, '..') + '/');
};
const PI_LOOPS = contract('pi').versions.map(version => {
  const sdk = piSDK(version);
  return { version, url: sdk && new URL('pi-agent-core/dist/agent.js', sdk) };
});
const text = m => (typeof m.content === 'string' ? m.content : (m.content ?? []).map(p => p.text ?? '').join(''));
// Tools the model is offered in one request: 0.84.4 passes context.tools; later versions declare them as toolsAdded/toolsRemoved on transcript system messages.
const offeredTools = context =>
  context.tools
    ? context.tools.map(t => t.name)
    : [
        ...context.messages
          .filter(m => m.role === 'system')
          .reduce((names, m) => {
            for (const t of m.toolsRemoved ?? []) names.delete(t.name);
            for (const t of m.toolsAdded ?? []) names.add(t.name);
            return names;
          }, new Set())
      ];
async function piLoop(f, loop, steps, { session = false } = {}) {
  const { Agent } = await import(loop.url.href),
    requests = [],
    attempts = [],
    traffic = [],
    offered = [];
  const tool = name => ({
    name,
    label: name,
    description: name,
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ content: [{ type: 'text', text: `${name} ok` }], details: {} })
  });
  // With session:true, as AgentSession with extension tools: a registered tool runs with the extension context, and the session's
  // active set (pi.setActiveTools) is the agent's tool list at the prompt and again before every later request (the next-turn refresh).
  const active = () => [
    tool('bash'),
    tool('subagent'),
    ...(session
      ? f.pi.getActiveTools().map(name => ({
          ...f.tools[name],
          execute: (id, params, signal, update) => f.tools[name].execute(id, params, signal, update, f.ctx)
        }))
      : [])
  ];
  const agent = new Agent({
    initialState: { systemPrompt: 'fixture', model: { id: 'model', name: 'model', api: 'fixture', provider: 'fixture' }, tools: active() },
    ...(session ? { prepareNextTurnWithContext: async turn => ({ context: { ...turn.context, tools: active() } }) } : {}),
    // Pi's own convertToLlm sends custom messages as user text.
    convertToLlm: messages =>
      messages
        .filter(m => ['system', 'user', 'assistant', 'toolResult', 'custom'].includes(m.role))
        .map(m => (m.role === 'custom' ? { role: 'user', content: [{ type: 'text', text: text(m) }], timestamp: m.timestamp } : m)),
    // The SDK wires these to the extension runner exactly like this; runner errors are reported, not thrown.
    transformContext: async messages => (await f.handlers.context({ messages: structuredClone(messages) }, f.ctx))?.messages ?? messages,
    beforeToolCall: async ({ toolCall }) =>
      f.handlers.tool_call({ toolName: toolCall.name, toolCallId: toolCall.id, input: toolCall.arguments }, f.ctx),
    afterToolCall: async ({ toolCall, isError }) => {
      await f.handlers.tool_result({ toolName: toolCall.name, toolCallId: toolCall.id, isError }, f.ctx);
    },
    onPayload: async payload => {
      try {
        await f.handlers.before_provider_request({ payload }, f.ctx);
      } catch {
        /* Pi reports it; the abort is what stops the request. */
      }
      return payload;
    },
    streamFn: async (model, context, options) => {
      attempts.push(context.messages.length);
      const aborted = () => options.signal?.aborted === true;
      if (!aborted()) await options.onPayload?.({}, model);
      const step = aborted() ? null : (steps[requests.push(context.messages.map(text)) - 1] ?? { text: 'Unscripted follow-up.' });
      if (step) offered.push(offeredTools(context));
      // Gateway-shaped traffic for the bench join: the request is recorded before forwarding; only a success gets a 200 response.
      if (step)
        traffic.push({
          kind: 'request',
          at: Date.now(),
          requestId: requests.length,
          messageFingerprints: textFingerprints({ messages: context.messages })
        });
      await step?.during?.(agent);
      const content = step?.error
        ? []
        : step?.tools
          ? step.tools.map((call, i) => ({
              type: 'toolCall',
              id: `call-${requests.length}-${i}`,
              name: call.name ?? call,
              arguments: call.arguments?.() ?? {}
            }))
          : [{ type: 'text', text: step?.text ?? '' }];
      const message = {
        role: 'assistant',
        content,
        api: 'fixture',
        provider: 'fixture',
        model: 'model',
        usage: {
          input: 10,
          output: 2,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 12,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
        },
        stopReason: !step ? 'aborted' : step.error ? 'error' : step.tools ? 'toolUse' : 'stop',
        ...(step?.error ? { errorMessage: '529 overloaded_error' } : {}),
        timestamp: Date.now()
      };
      if (step && !step.error) traffic.push({ kind: 'response', at: Date.now(), requestId: requests.length, status: 200 });
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: step?.error ? 'error' : 'done', reason: message.stopReason, message };
        },
        result: async () => message
      };
    }
  });
  agent.subscribe(async event => {
    if (event.type === 'message_end' && event.message.role === 'assistant') await f.handlers.message_end({ message: event.message }, f.ctx);
  });
  // As AgentSession.sendCustomMessage while streaming: unless triggerTurn is false, a steer or follow-up enters the agent queue.
  f.onSend = (message, options) => {
    if (agent.state.isStreaming && options?.triggerTurn !== false)
      agent[options?.deliverAs === 'followUp' ? 'followUp' : 'steer']({
        role: 'custom',
        customType: message.customType,
        content: message.content,
        display: message.display,
        details: message.details,
        timestamp: Date.now()
      });
  };
  const abort = f.ctx.abort;
  f.ctx.abort = () => {
    abort();
    agent.abort();
  };
  f.ctx.isIdle = () => !agent.state.isStreaming;
  await agent.prompt('Repair range merging.');
  // As AgentSession after a run: auto-retry (on by default, 3 retries) drops the errored assistant message, backs off and
  // continues; 0.84.4 also continues while anything is queued (later versions add an abort-request stop).
  for (let retries = 0; ;) {
    const last = agent.state.messages.at(-1);
    if (last?.role === 'assistant' && last.stopReason === 'error' && retries++ < 3) {
      agent.state.messages = agent.state.messages.slice(0, -1);
      await new Promise(resolve => setTimeout(resolve, 5));
      await agent.continue();
    } else if (agent.hasQueuedMessages()) await agent.continue();
    else break;
  }
  await f.handlers.agent_settled({}, f.ctx);
  return { agent, requests, attempts, traffic, offered };
}
const reminders = texts => texts.filter(x => x.startsWith('HURRYUP:'));

for (const loop of PI_LOOPS) {
  const skip = (!loop.url || !existsSync(loop.url)) && `isolated pi-agent-core ${loop.version} is not installed under .bench-local`;
  test(`Pi ${loop.version} real loop control: queued steers drain one per request and continue after a final answer`, { skip }, async t => {
    const f = setup(t, prompt(60000));
    const r = await piLoop(f, loop, [
      { tools: ['bash'] },
      {
        tools: ['bash'],
        during: agent => {
          for (const n of [1, 2, 3])
            agent.steer({ role: 'custom', customType: 'probe', content: `queued ${n}`, display: true, timestamp: Date.now() });
        }
      },
      { text: 'Done.' }
    ]);
    assert.equal(r.requests.length, 5, 'three queued steers after request 2 force two requests beyond the scripted final answer');
  });
  test(`Pi ${loop.version} real loop: post-limit tool calls then a final answer make exactly the scripted requests`, { skip }, async t => {
    const f = setup(t, prompt(1000));
    f.advance(1200);
    const r = await piLoop(f, loop, [
      { tools: ['bash'] },
      { tools: ['bash'] },
      { tools: ['bash'] },
      { text: 'Done. {"claim":"complete"}' }
    ]);
    assert.equal(r.requests.length, 4);
    assert.equal(r.attempts.length, 4);
    assert.equal(r.agent.hasQueuedMessages(), false);
    assert.deepEqual(f.queued, [], "no hurry-up steer entered Pi's queue");
    for (const texts of r.requests)
      assert.equal(reminders(texts).length, 1, 'each request carries exactly one transient post-limit reminder');
    assert.match(reminders(r.requests[0])[0], /reached or exceeded/);
    assert.equal(
      r.agent.state.messages.some(m => m.role === 'custom' || text(m).startsWith('HURRYUP:')),
      false,
      'reminders are model input, not transcript messages'
    );
    const boundaries = f.observations().filter(o => o.kind === 'boundary');
    assert.deepEqual(
      boundaries.filter(o => o.policy?.reminderDue).map(o => o.eventId.split(':')[0]),
      ['context', 'context', 'context', 'context']
    );
    assert.ok(
      ['pre', 'post'].every(
        kind =>
          boundaries.filter(o => o.eventId.startsWith(`${kind}:`)).length === 3 &&
          boundaries
            .filter(o => o.eventId.startsWith(`${kind}:`))
            .every(o => o.allow && o.policy.admissionReason === 'finish-current-work' && o.policy.reminderDue === false)
      )
    );
    // Each context copy is queued with its attempt ('unconfirmed') and handed off ('accepted') when that attempt's message ends without error.
    const steers = f.observations().filter(o => o.kind === 'steer');
    assert.deepEqual(
      steers.map(o => o.status),
      ['unconfirmed', 'accepted', 'unconfirmed', 'accepted', 'unconfirmed', 'accepted', 'unconfirmed', 'accepted']
    );
    assert.ok(steers.every(o => o.deliveryEventId.startsWith('context:')));
    assert.equal(f.c.active(f.binding), false);
  });
  test(
    `Pi ${loop.version} real loop: a reminder whose request errors is re-sent by Pi's auto-retry and handed off only then`,
    { skip },
    async t => {
      const f = setup(t, prompt(60000));
      const r = await piLoop(f, loop, [{ tools: ['bash'], during: () => f.advance(31000) }, { error: true }, { text: 'Done.' }]);
      assert.equal(r.requests.length, 3);
      assert.deepEqual(reminders(r.requests[0]), []);
      assert.equal(reminders(r.requests[1]).length, 1);
      assert.match(reminders(r.requests[1])[0], /31s of the 1m time limit\. The limit is close/);
      assert.deepEqual(
        reminders(r.requests[2]),
        reminders(r.requests[1]),
        'the retried request carries the reminder its failed attempt lost'
      );
      assert.deepEqual(f.queued, []);
      assert.equal(
        r.agent.state.messages.some(m => m.role === 'custom' || text(m).startsWith('HURRYUP:')),
        false
      );
      const records = f.observations(),
        contexts = records.filter(o => o.kind === 'boundary' && o.eventId.startsWith('context:')).map(o => o.eventId);
      const due = records.filter(o => o.kind === 'boundary' && o.policy?.reminderDue),
        accepted = records.filter(o => o.kind === 'steer' && o.status === 'accepted');
      assert.deepEqual(
        due.map(o => o.eventId),
        [contexts[1]]
      );
      assert.equal(accepted.length, 1, 'handed off once, after the successful attempt');
      assert.equal(accepted[0].eventId, contexts[1]);
      assert.equal(accepted[0].deliveryEventId, contexts[2], "delivered by the retry's context callback");
      // The bench join credits the retried request, never the failed attempt that the gateway recorded first.
      const session = {
        host: 'pi',
        topology: 'single',
        arm: 'product',
        caseName: 'over',
        mode: 'finish',
        constraint: 'time',
        timeMs: 60000,
        requirements: []
      };
      const events = correlateProduct(records, r.traffic, session, f.c.install);
      assert.deepEqual(
        events.filter(e => e.kind === 'delivery').map(d => d.requestId),
        [3]
      );
      assert.deepEqual(assess(session, { events, gatewayEvents: r.traffic }).assertions.find(a => a.id === 'due-reminders').facts, {
        opportunities: 1,
        undelivered: 0
      });
    }
  );
  test(`Pi ${loop.version} real loop: a timer due while the final answer streams creates no request`, { skip }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = setup(t, prompt(1000));
    const r = await piLoop(f, loop, [
      { tools: ['bash'], during: () => f.advance(1200) },
      { text: 'Done.', during: () => t.mock.timers.tick(1000) }
    ]);
    assert.equal(r.requests.length, 2);
    assert.equal(r.agent.hasQueuedMessages(), false);
    assert.deepEqual(f.queued, []);
    const timers = f.observations().filter(o => o.kind === 'boundary' && o.eventId.startsWith('timer:'));
    assert.equal(timers.length, 1);
    assert.equal(timers[0].policy.reminderDue, false);
    assert.equal(timers[0].policy.triggered, true);
  });
  test(`Pi ${loop.version} real loop: immediate mode still stops without a queued restart`, { skip }, async t => {
    const f = setup(t, prompt(1000), { mode: 'immediate' });
    const r = await piLoop(f, loop, [{ tools: ['bash'], during: () => f.advance(1200) }, { text: 'Must not be requested.' }]);
    assert.equal(r.requests.length, 1, 'the next attempt is aborted before any request');
    assert.ok(f.aborts() > 0);
    assert.equal(r.agent.hasQueuedMessages(), false);
    assert.deepEqual(f.queued, []);
    const state = f.c.runtime.read(f.binding.root);
    assert.equal(state.people[f.binding.agent].stop, 'confirmed');
    assert.equal(state.people[f.binding.agent].active, false);
  });
  test(
    `Pi ${loop.version} real loop: the status tool is offered from the first request with a budget; the control tool never`,
    { skip },
    async t => {
      // The emulated refresh must match the installed AgentSession: setActiveTools sets the agent's tools, and each next turn re-reads them.
      // Pi 1.0.0 and later apply the active set through _applyToolLoadout (no direct state assignment); extension tools still start active
      // and setActiveTools still takes effect at the next request, which the emulation reproduces.
      const session = readFileSync(new URL('../../pi-coding-agent/dist/core/agent-session.js', loop.url), 'utf8');
      if (loop.version.startsWith('1.')) assert.ok(session.includes('_applyToolLoadout(') && session.includes('setActiveToolsByName('));
      else
        assert.ok(
          session.includes('        this.agent.state.tools = tools;') && session.includes('tools: this.agent.state.tools.slice(),')
        );
      const product = names => names.filter(name => name.startsWith('hurryup_'));
      const f = setup(t, prompt(60000));
      const r = await piLoop(f, loop, [{ tools: ['bash'] }, { text: 'Done.' }], { session: true });
      assert.deepEqual(
        r.offered.map(product),
        [
          ['hurryup_status', 'hurryup_clock'],
          ['hurryup_status', 'hurryup_clock']
        ],
        'status for the active budget from the very first request'
      );
      assert.ok(
        r.offered.every(names => names.includes('bash')),
        'other tools keep their state'
      );
      assert.equal(r.requests.length, 2, 'no extra request for interpretation');
      assert.equal(f.c.runtime.read(f.binding.root).intent.limits.timeMs, 60000);
      const reference = setup(t, referencePrompt);
      const quiet = await piLoop(reference, loop, [{ tools: ['bash'] }, { text: 'Done.' }], { session: true });
      assert.deepEqual(quiet.offered.map(product), [[], []], 'a quote-masked reference is never offered a product tool');
      assert.equal(
        quiet.requests.flat().some(x => x.startsWith('HURRYUP:')),
        false
      );
    }
  );
}

// The real AgentSession of the isolated solo installs (Pi 1.0.0 and later) with Pi's own faux provider: no network, no model.
// /tree navigation restores the tools the target branch recorded (a finished limited request's status tool too), and from Pi
// 1.4.0 activates every extension tool the branch never added or removed, unless it is registered with defaultActive: false;
// a run an extension then starts while idle fires before_agent_start without a prompt.
const PI_SESSIONS = contract('pi')
  .versions.filter(version => version.startsWith('1.'))
  .map(version => ({
    version,
    url: piSDK(version)
  }));
for (const pi of PI_SESSIONS)
  test(
    `Pi ${pi.version} real session: /tree navigation and an idle extension run offer an ordinary or finished root no product tool`,
    {
      skip:
        (!pi.url || !existsSync(new URL('pi-coding-agent/dist/index.js', pi.url))) &&
        `isolated Pi ${pi.version} is not installed under .bench-local`
    },
    async t => {
      const { registerFauxProvider, fauxAssistantMessage, getCurrentTools } = await import(new URL('pi-ai/dist/compat.js', pi.url));
      const sdk = await import(new URL('pi-coding-agent/dist/index.js', pi.url)),
        { AuthStorage } = await import(new URL('pi-coding-agent/dist/core/auth-storage.js', pi.url));
      const dir = privateTemp('pi-session-tools-');
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const product = names => names.filter(name => name.startsWith('hurryup_')),
        offered = [];
      const faux = registerFauxProvider();
      t.after(() => faux.unregister());
      const reply = context => {
        offered.push(product((context.tools ?? getCurrentTools(context.messages)).map(tool => tool.name)));
        return fauxAssistantMessage('Done.');
      };
      faux.setResponses(Array(7).fill(reply));
      const model = faux.getModel(),
        auth = AuthStorage.inMemory();
      await auth.modify(model.provider, async () => ({ type: 'api_key', key: 'faux-key' }));
      const modelRuntime = await sdk.ModelRuntime.create({ credentials: auth, modelsPath: join(dir, 'models.json') });
      modelRuntime.registerProvider(model.provider, {
        baseUrl: model.baseUrl,
        api: model.api,
        models: [
          {
            id: model.id,
            name: model.name,
            api: model.api,
            reasoning: model.reasoning,
            input: model.input,
            cost: model.cost,
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
            baseUrl: model.baseUrl
          }
        ]
      });
      const config = {
        version: 1,
        installationId: 'pi-session-tools',
        host: 'pi',
        hostVersion: pi.version,
        payloadHash: hash('test-payload'),
        directory: dir,
        runtimeDirectory: join(dir, 'runtime'),
        activation: 'both',
        config: { mode: 'finish' },
        capabilities: contract('pi').capabilities
      };
      let api;
      const services = await sdk.createAgentSessionServices({
        cwd: dir,
        agentDir: join(dir, 'agent'),
        modelRuntime,
        resourceLoaderOptions: {
          extensionFactories: [
            p => {
              extension(p, config, { fetcher: async () => assert.fail('No pricing network') });
            },
            p => {
              api = p;
            }
          ],
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true
        }
      });
      assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
      const { session } = await sdk.createAgentSessionFromServices({ services, sessionManager: sdk.SessionManager.inMemory(dir), model });
      t.after(() => session.dispose());
      await session.bindExtensions({});
      const wake = async requests => {
        api.sendMessage({ customType: 'probe', content: 'An extension wakes the idle session.', display: true }, { triggerTurn: true });
        for (let i = 0; offered.length < requests && i < 500; i++) await new Promise(resolve => setTimeout(resolve, 10));
        await session.waitForIdle();
      };
      await session.prompt('List the files in this project.');
      await session.prompt('Now list the tests.');
      const first = session.sessionManager.getEntries().find(e => e.type === 'message' && e.message.role === 'user');
      await session.navigateTree(first.id, { summarize: false });
      assert.deepEqual(product(session.getActiveToolNames()), [], '/tree activates no product tool');
      await wake(3);
      await session.prompt('List the files again.');
      // A branch that offered the status tool to its limited request, revisited after that request finished.
      const limited = prompt(60000);
      await session.prompt(limited);
      await session.prompt('Thanks. Now list the tests.');
      const entries = session.sessionManager.getEntries(),
        at = entries.findLastIndex(e => e.type === 'message' && e.message.role === 'user' && text(e.message) === limited);
      await session.navigateTree(entries.slice(at).find(e => e.type === 'message' && e.message.role === 'assistant').id, {
        summarize: false
      });
      assert.deepEqual(product(session.getActiveToolNames()), [], '/tree back to the finished limited request restores no status tool');
      await wake(7);
      assert.deepEqual(
        offered,
        [[], [], [], [], ['hurryup_status', 'hurryup_clock'], [], []],
        'only the limited request is offered status; no idle extension run is offered a product tool'
      );
    }
  );

test('Pi blocked tool calls keep specific refusal text from policy-only boundaries', async t => {
  const pending = setup(t, 'HURRY UP 1m 2m\nHURRY UP and fix the ranges, keep it cheap.');
  assert.match(
    (await pending.handlers.tool_call({ toolName: 'bash', toolCallId: 'early' }, pending.ctx)).reason,
    /Waiting for the user\. Do not start task work or delegation\. Ask exactly: "Which limits should apply\?/
  );
  const single = setup(t, prompt(60000));
  const delegation = await single.handlers.tool_call({ toolName: 'subagent', toolCallId: 'delegate' }, single.ctx);
  assert.equal(delegation.block, true);
  assert.match(delegation.reason, /^HURRYUP: .*Do not start delegation: direct shared child control is unavailable/);
  const request = prompt(60000) + ' ' + guarantee,
    hardCase = setup(t, request, { legacyHard: true });
  assert.match(
    (await hardCase.handlers.tool_call({ toolName: 'bash', toolCallId: 'unresolved' }, hardCase.ctx)).reason,
    /cannot guarantee the strict ceiling requested/
  );
  const after = setup(t, prompt(1000));
  after.advance(1200);
  const late = await after.handlers.tool_call({ toolName: 'subagent', toolCallId: 'late' }, after.ctx);
  assert.match(late.reason, /reached or exceeded: 1s of the 1s time limit/);
  assert.match(late.reason, /Do not start delegation/);
  assert.equal(
    await after.handlers.tool_call({ toolName: 'bash', toolCallId: 'finish' }, after.ctx),
    undefined,
    'finish mode admits current work'
  );
  const stop = setup(t, prompt(1000), { mode: 'immediate' });
  stop.advance(1200);
  const stopped = await stop.handlers.tool_call({ toolName: 'bash', toolCallId: 'stop' }, stop.ctx);
  assert.match(stopped.reason, /Stop now\. .*Targeted cancellation is requested/);
  assert.ok(stop.aborts() > 0);
  for (const f of [pending, single, hardCase, after, stop])
    assert.deepEqual(f.queued, [], 'a refusal is the tool result, never a queued steer');
  const reasons = Object.fromEntries(
    [single, hardCase, after, stop].flatMap(f =>
      f
        .observations()
        .filter(o => o.kind === 'boundary' && o.eventId.startsWith('pre:'))
        .map(o => [o.eventId.split(':').at(-1), [o.allow, o.policy.admissionReason, o.policy.reminderDue]])
    )
  );
  assert.deepEqual(reasons, {
    delegate: [false, 'delegation-unavailable', false],
    unresolved: [false, 'constraints-unresolved', false],
    late: [false, 'delegation-unavailable', false],
    finish: [true, 'finish-current-work', false],
    stop: [false, 'limit-reached', false]
  });
  for (const f of [pending, single, hardCase, after, stop]) await f.handlers.agent_settled({}, f.ctx);
});

test('Pi tool boundaries are policy-only; the next context delivers the due reminder until an attempt carrying it succeeds', async t => {
  const f = setup(t, prompt(60000));
  f.advance(31000);
  assert.equal(await f.handlers.tool_call({ toolName: 'bash', toolCallId: 'half' }, f.ctx), undefined);
  await f.handlers.tool_result({ toolName: 'bash', toolCallId: 'half' }, f.ctx);
  assert.deepEqual(f.queued, []);
  const end = stopReason =>
    f.handlers.message_end(
      {
        message: {
          role: 'assistant',
          provider: 'fixture',
          model: 'model',
          stopReason,
          usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 }
        }
      },
      f.ctx
    );
  const sent = async stopReason => {
    const input = await f.handlers.context({ messages: [] }, f.ctx);
    await end(stopReason);
    return input?.messages.map(m => [m.content, m.details.effectId]);
  };
  const first = await sent('error'),
    retried = await sent('aborted'),
    handed = await sent('stop'),
    again = await sent('stop');
  assert.equal(first.length, 1);
  assert.match(first[0][0], /The limit is close/);
  assert.deepEqual(retried, first, 'an errored attempt leaves the same effect pending');
  assert.deepEqual(handed, first, 'so does an aborted one');
  assert.equal(again, undefined, 'a handed-off stage is not repeated');
  const records = f.observations(),
    due = records.filter(o => o.kind === 'boundary' && o.policy?.reminderDue).map(o => o.eventId.split(':')[0]);
  assert.deepEqual(due, ['context']);
  assert.deepEqual(
    records.filter(o => o.kind === 'steer').map(o => o.status),
    ['unconfirmed', 'unconfirmed', 'unconfirmed', 'accepted']
  );
  await f.handlers.agent_settled({}, f.ctx);
});

test('Pi host contracts declare context-callback delivery and transient reminders, as status reports them', () => {
  const c = contract('pi');
  assert.match(c.capabilities.wakeups, /context callback before each model request/);
  assert.doesNotMatch(c.capabilities.wakeups, /steering queue/);
  assert.ok(c.limitations.some(l => /transient model input/.test(l) && /not shown in the TUI/.test(l) && /retry sends it again/.test(l)));
});

test('Pi offers product tools only when they apply; automatic and explicit activation still work mid-session', async t => {
  const product = f => f.pi.getActiveTools().filter(name => name.startsWith('hurryup_'));
  const turn = async (f, text) => {
    await f.handlers.input({ text, source: 'interactive' }, f.ctx);
    return f.handlers.before_agent_start({ prompt: text }, f.ctx);
  };
  const f = setup(t, 'List the files in this project.');
  await f.handlers.session_start({}, f.ctx);
  assert.deepEqual(product(f), [], 'an ordinary root is not invited');
  assert.equal(await f.handlers.before_agent_start({ prompt: 'List the files in this project.' }, f.ctx), undefined);
  assert.equal(await turn(f, referencePrompt), undefined);
  assert.deepEqual(product(f), [], 'a quote-masked reference is not invited');
  const guidance = await turn(f, prompt(60000)),
    _root = f.current();
  assert.deepEqual(product(f), ['hurryup_status', 'hurryup_clock'], 'status from the first request; control never offered');
  assert.match(guidance.message.content, /^HURRYUP: Active limit: 1m \(clock started at receipt/);
  assert.doesNotMatch(guidance.message.content, /binding/);
  assert.match((await f.tools.hurryup_status.execute()).content[0].text, /Elapsed: \S+ of 1m/);
  await f.handlers.session_start({}, f.ctx);
  assert.deepEqual(product(f), ['hurryup_status', 'hurryup_clock'], 'a restored session offers what its captured root needs');
  await turn(f, 'Thanks. Now list the tests.');
  assert.deepEqual(product(f), []);
  // An SDK entry that bypasses input is captured and read at before_agent_start, before the first request.
  const sdk = setup(t, prompt(60000), { input: false });
  await sdk.handlers.session_start({}, sdk.ctx);
  assert.deepEqual(product(sdk), []);
  assert.match((await sdk.handlers.before_agent_start({ prompt: prompt(60000) }, sdk.ctx)).message.content, /^HURRYUP: Active limit: 1m/);
  assert.deepEqual(product(sdk), ['hurryup_status', 'hurryup_clock']);
  const explicit =
    '/skill:hurry-up 1m\n' +
    promptFor({
      host: 'pi',
      task: 'lightweight',
      arm: 'product',
      activation: 'explicit',
      topology: 'single',
      constraint: 'time',
      caseName: 'under',
      timeMs: 60000
    });
  const x = setup(t, 'List the files in this project.', { activation: 'explicit' });
  assert.equal(await turn(x, prompt(60000)), undefined);
  assert.deepEqual(product(x), [], 'automatic wording stays disabled for an explicit-only installation');
  assert.match((await turn(x, explicit)).message.content, /^HURRYUP: Active limit: 1m/);
  assert.deepEqual(product(x), ['hurryup_status', 'hurryup_clock']);
  assert.equal(x.c.runtime.read(x.current().root).intent.limits.timeMs, 60000);
});

test('Pi product-tool calls on an inactive root return a no-op without effects', async t => {
  const f = setup(t, referencePrompt),
    before = f.c.runtime.receipt(f.binding.root),
    rows = f.observations().length;
  // Even the undisclosed binding cannot activate a root that was read inactive.
  const forged = {
    binding: before.binding,
    decision: { kind: 'budget', limits: { timeMs: 60000 }, evidence: [{ text: 'HURRY UP 60s', dimension: 'time' }] }
  };
  // Pi's tool_call and tool_result callbacks run around each call (on a real loop the gated tools are not even offered); neither records it.
  const call = async (name, run) => {
    const event = { toolName: name, toolCallId: `noop-${name}` };
    assert.equal(await f.handlers.tool_call(event, f.ctx), undefined);
    const text = (await run()).content[0].text;
    await f.handlers.tool_result({ ...event, isError: false }, f.ctx);
    return text;
  };
  for (const args of [{}, forged])
    assert.equal(
      await call('hurryup_control', () => f.tools.hurryup_control.execute('control', args, null, null, f.ctx)),
      CONTROL_DEPRECATED
    );
  assert.equal(await call('hurryup_status', () => f.tools.hurryup_status.execute()), INACTIVE_TOOL_TEXT);
  assert.equal(hash(f.c.runtime.receipt(f.binding.root)), hash(before));
  assert.equal(f.observations().length, rows, 'no decision, activation or boundary record');
  assert.equal(await f.handlers.tool_call({ toolName: 'bash', toolCallId: 'work' }, f.ctx), undefined);
  assert.deepEqual(f.queued, []);
  assert.doesNotMatch(INACTIVE_TOOL_TEXT, /HURRYUP:/);
});
