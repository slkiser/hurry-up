import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Controller, packageVersion } from '../integrations/common.mjs';
import { setupPlugin, OPENCODE_PACKAGES } from '../integrations/opencode.mjs';
import { contract, versionIn } from '../integrations/registry.mjs';
import { total } from '../src/pricing.mjs';
import { privateTemp } from './private-temp.mjs';

// OpenCode 2.0.29's plugin context as a confined run of the installed binary showed it (contracts/opencode.json inspection):
// hooks registered by name, tools added through a transform, and one event stream whose events carry their payload under data
// and arrive after the hooks that caused them. Each context call is followed by one session.step.started; a step reports its
// own usage in session.step.ended once its tools have run.
const MODEL = { id: 'model', providerID: 'fixture', variant: 'default' };
const TOKENS = { input: 8000, output: 50, reasoning: 0, cache: { read: 0, write: 0 } };
const flush = async () => {
  for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r));
};

function host(sessions = {}) {
  const hooks = {},
    tools = [],
    interrupted = [],
    queue = [];
  let wake = null,
    n = 0,
    last = 0;
  const ctx = {
    location: { directory: '/work' },
    session: {
      hook: async (name, fn) => {
        hooks[name] = fn;
        return {};
      },
      get: async ({ sessionID }) => sessions[sessionID] ?? { id: sessionID, model: MODEL },
      interrupt: async ({ sessionID }) => {
        interrupted.push(sessionID);
        return { interrupted: true };
      }
    },
    tool: {
      hook: async (name, fn) => {
        hooks[`tool.${name}`] = fn;
        return {};
      },
      transform: async fn => {
        fn({ add: t => tools.push(t) });
        return {};
      }
    },
    event: {
      subscribe: ({ signal }) =>
        (async function* () {
          while (!signal.aborted) {
            if (queue.length) yield queue.shift();
            else
              await new Promise(r => {
                wake = r;
                signal.addEventListener('abort', r, { once: true });
              });
          }
        })()
    }
  };
  // Each event is stamped after the one before (two in the same millisecond would otherwise tie).
  const emit = async (type, data, created = (last = Math.max(Date.now(), last) + 1)) => {
    queue.push({ id: `evt_${++n}`, type, created, data });
    wake?.();
    await flush();
  };
  return { ctx, hooks, tools, interrupted, emit };
}
function fixture(t, { mode = 'finish', activation = 'both', settleMs } = {}) {
  const dir = privateTemp('hurryup-opencode2 ');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'pricing.json'),
    JSON.stringify({
      at: Date.now(),
      data: {
        fixture: { models: { model: { cost: { input: 2, output: 8, cache_read: 0.2 } }, summarizer: { cost: { input: 1, output: 2 } } } }
      }
    })
  );
  let ms = 1000;
  const config = {
    version: 1,
    installationId: 'opencode2',
    host: 'opencode',
    hostVersion: '2.0.29',
    payloadHash: 'build',
    directory: dir,
    runtimeDirectory: join(dir, 'runtime'),
    activation,
    config: { mode },
    capabilities: contract('opencode').capabilities
  };
  const options = {
    now: () => ({ wall: ms, mono: ms, boot: 'boot' }),
    fetcher: async () => {
      throw new Error('no network in fixture');
    },
    hostVersion: '2.0.29',
    ...(settleMs ? { settleMs } : {})
  };
  const start = async (h = host()) => {
    const cleanup = await setupPlugin(h.ctx, config, options);
    t.after(() => cleanup?.());
    const c = new Controller(config, options);
    return { ...h, c, cleanup };
  };
  return {
    dir,
    config,
    options,
    start,
    advance: n => {
      ms += n;
    }
  };
}
// The event timestamps and the settlement timeout are independent: a report can be
// delivered late, with the same timestamp as a later admission. Keep the real event stream.
function settlement(t, options) {
  const f = fixture(t, options);
  let written = Date.now();
  t.mock.method(Date, 'now', () => written);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const elapse = async ms => {
    written += ms;
    t.mock.timers.tick(ms);
    await flush();
  };
  const expire = async pending => {
    let done = false;
    const settled = () => {
      done = true;
    };
    pending.then(settled, settled);
    t.mock.timers.tick(options.settleMs - 1);
    await flush();
    assert.equal(done, false, 'still waiting just before the settlement timeout');
    t.mock.timers.tick(1);
    await flush();
    assert.equal(done, true, 'settled at the timeout');
    return pending;
  };
  return { ...f, elapse, expire };
}

const prompt = async (h, sessionID, messageID, text, extra = {}) => {
  const e = { sessionID, messageID, prompt: { text, ...extra }, delivery: 'steer' };
  await h.hooks.prompt(e);
  return e;
};
const request = async (h, sessionID, messages, model = MODEL) => {
  const e = { sessionID, agent: 'build', model, system: [{ type: 'text', text: 'You are OpenCode.' }], messages, tools: {}, options: {} };
  await h.hooks.context(e);
  return e;
};
const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }] });
const called = (id, call, name = 'read') => ({ id, role: 'assistant', content: [{ type: 'tool-call', id: call, name, input: {} }] });
const result = (call, name = 'read') => ({
  role: 'tool',
  content: [{ type: 'tool-result', id: call, name, result: { type: 'text', value: 'Read me.' } }]
});
const started = (h, sessionID, id, model = MODEL) =>
  h.emit('session.step.started', { sessionID, assistantMessageID: id, agent: 'build', model, started: 0 });
const ended = (h, sessionID, id, tokens = TOKENS) =>
  h.emit('session.step.ended', { sessionID, assistantMessageID: id, finish: 'stop', cost: 0, tokens });
const tool = (sessionID, messageID, id, name = 'read', input = {}) => ({ tool: name, sessionID, agent: 'build', messageID, id, input });
const state = (c, b) => c.runtime.read(b.root);
const ledger = (c, b) => Object.values(state(c, b).ledger).map(e => e.observation);

test('OpenCode 2 finishes when the last step first exceeds the cost limit', async t => {
  const h = await fixture(t).start();
  const p = await prompt(h, 'root', 'first', 'HURRY UP $0.01');
  const b = h.c.require('root');
  await request(h, 'root', [user('first', p.prompt.text)]);
  // The event stream can report delivery after the model hook registered its request.
  await h.emit('session.inbox.delivered', { sessionID: 'root', inboxID: 'first' });
  await started(h, 'root', 'last');
  assert.equal(state(h.c, b).triggered, false);
  await ended(h, 'root', 'last');
  assert.equal(state(h.c, b).triggered, true);
  await h.emit('session.execution.succeeded', { sessionID: 'root' });
  assert.deepEqual(state(h.c, b).inflight, {});
  assert.equal(h.c.active(b), false);
});

test('OpenCode 1.18.27 also calls setup, with a context of catalog domains only: there setupPlugin does nothing', async t => {
  const f = fixture(t);
  assert.equal(
    await setupPlugin(
      { options: {}, agent: {}, aisdk: {}, catalog: {}, command: {}, integration: {}, plugin: {}, reference: {}, skill: {} },
      f.config,
      f.options
    ),
    undefined
  );
  assert.equal(existsSync(join(f.dir, 'loaded.json')), false, 'no controller was started');
});

test('OpenCode 2: the prompt carries the announcement; each model request is counted exactly from its own step', async t => {
  const f = fixture(t),
    h = await f.start();
  assert.deepEqual(
    h.tools.map(x => [x.name, x.options.codemode]),
    [
      ['hurryup_status', false],
      ['hurryup_clock', false]
    ],
    'the status tool is a top-level tool; the deprecated control tool is not offered'
  );
  const p = await prompt(h, 'ses_root', 'msg_01', 'HURRY UP $5');
  assert.match(p.prompt.text, /^HURRY UP \$5\n\nHURRYUP: Active limit: \$5\.00/);
  const b = h.c.require('ses_root', 'msg_01'),
    first = user('msg_01', p.prompt.text);
  await request(h, 'ses_root', [first]);
  await started(h, 'ses_root', 'msg_02');
  await h.hooks['tool.execute.before'](tool('ses_root', 'msg_02', 'call_1'));
  // The next request starts before OpenCode publishes the step's usage: it waits for it, then is admitted under the cost limit.
  let admitted = false;
  const next = request(h, 'ses_root', [first, called('msg_02', 'call_1'), result('call_1')]).then(() => {
    admitted = true;
  });
  await flush();
  assert.equal(admitted, false, "waits for the previous request's usage");
  await ended(h, 'ses_root', 'msg_02');
  await next;
  assert.ok(admitted);
  await started(h, 'ses_root', 'msg_03');
  await ended(h, 'ses_root', 'msg_03', { ...TOKENS, input: 8100, reasoning: 7, cache: { read: 30, write: 0 } });
  const own = ledger(h.c, b);
  assert.deepEqual(
    own.map(o => [
      o.id,
      o.provider,
      o.model,
      o.tokens.input,
      o.tokens.output,
      o.tokens.reasoning,
      o.tokens.cache_read,
      o.basis ?? 'exact',
      Boolean(o.price)
    ]),
    [
      ['request:ses_root:1', 'fixture', 'model', 8000, 50, 0, 0, 'exact', true],
      ['request:ses_root:2', 'fixture', 'model', 8100, 50, 7, 30, 'exact', true]
    ]
  );
  assert.equal(total(state(h.c, b).ledger, state(h.c, b).expected).known, true);
  await h.emit('session.execution.succeeded', { sessionID: 'ses_root' });
  assert.equal(h.c.active(b), false, "the execution's end finishes the request");
});

test('OpenCode 2: due reminders reach the next model request and a tool result', async t => {
  const f = fixture(t),
    h = await f.start();
  const p = await prompt(h, 'ses_root', 'msg_01', 'HURRY UP 1s\nread TASK.md');
  const first = user('msg_01', p.prompt.text);
  await request(h, 'ses_root', [first]);
  await started(h, 'ses_root', 'msg_02');
  await h.hooks['tool.execute.before'](tool('ses_root', 'msg_02', 'call_1'));
  f.advance(1200);
  const after = { ...tool('ses_root', 'msg_02', 'call_1'), status: 'completed', result: { content: [{ type: 'text', text: 'Read me.' }] } };
  await h.hooks['tool.execute.after'](after);
  assert.match(
    after.result.content.at(-1).text,
    /^HURRYUP: reached or exceeded: 1s of the 1s time limit\. Stop expanding scope/,
    'into the tool result'
  );
  await ended(h, 'ses_root', 'msg_02');
  f.advance(60000);
  const e = await request(h, 'ses_root', [first, called('msg_02', 'call_1'), result('call_1')]);
  assert.equal(e.messages.length, 4, 'a user message after the tool result');
  assert.match(e.messages.at(-1).content[0].text, /^HURRYUP: reached or exceeded: 1m 1s of the 1s time limit/);
  // Appended to a request's last user message when it ends with one.
  const other = await prompt(h, 'ses_other', 'msg_01', 'HURRY UP 1s\nread TASK.md');
  f.advance(1200);
  const tail = await request(h, 'ses_other', [user('msg_01', other.prompt.text)]);
  assert.equal(tail.messages.length, 1);
  assert.match(tail.messages[0].content.at(-1).text, /^HURRYUP: reached or exceeded: 1s of the 1s time limit/);
});

test('OpenCode 2 stop-and-report: after the limit a tool call is refused with the reminder and the report request runs', async t => {
  const f = fixture(t, { mode: 'stop-now' }),
    h = await f.start();
  const p = await prompt(h, 'ses_root', 'msg_01', 'HURRY UP 1s\nread TASK.md');
  const first = user('msg_01', p.prompt.text),
    b = h.c.require('ses_root', 'msg_01');
  await request(h, 'ses_root', [first]);
  await started(h, 'ses_root', 'msg_02');
  f.advance(1200);
  await assert.rejects(
    h.hooks['tool.execute.before'](tool('ses_root', 'msg_02', 'call_1', 'shell', { command: 'ls' })),
    /^Error: HURRYUP: reached or exceeded: 1s of the 1s time limit\. Stop now\.[^]*\nThis tool call was not run\.$/
  );
  await h.hooks['tool.execute.after']({
    ...tool('ses_root', 'msg_02', 'call_1', 'shell'),
    status: 'error',
    error: { type: 'unknown', message: 'refused' }
  });
  await ended(h, 'ses_root', 'msg_02');
  await request(h, 'ses_root', [first, called('msg_02', 'call_1', 'shell'), result('call_1', 'shell')]);
  const rows = state(h.c, b);
  assert.equal(rows.people[b.agent].reports, 1, 'the report request is admitted');
  // The status tool still answers.
  const status = h.tools.find(x => x.name === 'hurryup_status');
  assert.match((await status.execute({}, { sessionID: 'ses_root' })).content[0].text, /Elapsed/);
});

test('OpenCode 2 kill mode: the limit interrupts the session; its execution.interrupted event confirms the stop', async t => {
  const f = fixture(t, { mode: 'immediate' }),
    h = await f.start();
  const p = await prompt(h, 'ses_root', 'msg_01', 'HURRY UP 1s kill\nread TASK.md');
  const b = h.c.require('ses_root', 'msg_01');
  await request(h, 'ses_root', [user('msg_01', p.prompt.text)]);
  await started(h, 'ses_root', 'msg_02');
  f.advance(1200);
  await assert.rejects(h.hooks['tool.execute.before'](tool('ses_root', 'msg_02', 'call_1', 'shell')), /This tool call was not run/);
  await flush();
  assert.deepEqual(h.interrupted, ['ses_root']);
  assert.equal(state(h.c, b).people[b.agent].stop, 'unconfirmed');
  await h.emit('session.step.failed', {
    sessionID: 'ses_root',
    assistantMessageID: 'msg_02',
    error: { type: 'aborted', message: 'interrupted' },
    tokens: { input: 900, output: 3, reasoning: 2, cache: { read: 0, write: 0 } }
  });
  await h.emit('session.execution.interrupted', { sessionID: 'ses_root', reason: 'user' });
  assert.equal(state(h.c, b).people[b.agent].stop, 'confirmed');
  assert.equal(h.c.active(b), false);
  const counted = ledger(h.c, b);
  assert.deepEqual(
    counted.map(o => [o.id, o.basis, o.source, o.tokens.input, o.tokens.output]),
    [['request:ses_root:1', 'approximate', 'host-counts', 900, 5]],
    'the interrupted step is estimated from the counts it reports'
  );
});

test('OpenCode 2 helpers: a subagent session is attached at its first prompt, told it shares the limit, and counted under it', async t => {
  const f = fixture(t),
    sessions = { ses_kid: { id: 'ses_kid', parentID: 'ses_root', agent: 'general', model: MODEL } };
  const h = await f.start(host(sessions));
  const p = await prompt(h, 'ses_root', 'msg_01', 'HURRY UP 5m\nuse a helper to read TASK.md');
  const b = h.c.require('ses_root', 'msg_01');
  await request(h, 'ses_root', [user('msg_01', p.prompt.text)]);
  await started(h, 'ses_root', 'msg_02');
  await h.hooks['tool.execute.before'](
    tool('ses_root', 'msg_02', 'call_1', 'subagent', { agent: 'general', description: 'Read the task', prompt: 'CHILDMARK read TASK.md' })
  );
  const kid = await prompt(h, 'ses_kid', 'msg_k1', 'You are a subagent spawned by another session.\nCHILDMARK read TASK.md');
  assert.match(kid.prompt.text, /\n\nHURRYUP: You are a helper sharing the user's Hurry Up limit/);
  const k = h.c.require('ses_kid');
  assert.deepEqual([k.parent, k.root], [b.agent, b.root]);
  await request(h, 'ses_kid', [user('msg_k1', kid.prompt.text)]);
  await started(h, 'ses_kid', 'msg_k2');
  await ended(h, 'ses_kid', 'msg_k2');
  await h.emit('session.execution.succeeded', { sessionID: 'ses_kid' });
  assert.equal(h.c.active(k), false, 'the helper finishes with its execution');
  await ended(h, 'ses_root', 'msg_02');
  const s = state(h.c, b);
  assert.deepEqual(
    Object.values(s.ledger)
      .map(e => [e.observation.id, e.observation.participant])
      .sort(),
    [
      ['request:ses_kid:1', k.agent],
      ['request:ses_root:1', b.agent]
    ]
  );
  assert.equal(h.c.active(b), true, 'the root works on');
  // The parent continuing the helper by sessionID sends it another prompt: more input for the same helper.
  await prompt(h, 'ses_kid', 'msg_k3', 'You are a subagent spawned by another session.\nCHILDMARK and the README');
  assert.equal(h.c.active(k), true);
});

test('OpenCode 2: a failed attempt and a retried one are estimated; a compaction is counted as a side request', async t => {
  const f = fixture(t),
    h = await f.start();
  const p = await prompt(h, 'ses_root', 'msg_01', 'HURRY UP $5');
  const b = h.c.require('ses_root', 'msg_01'),
    first = user('msg_01', p.prompt.text);
  await request(h, 'ses_root', [first]);
  await started(h, 'ses_root', 'msg_02');
  await h.emit('session.retry.scheduled', {
    sessionID: 'ses_root',
    assistantMessageID: 'msg_02',
    attempt: 1,
    at: 0,
    error: { type: 'api', message: '500' }
  });
  // The retry is a request of its own under the same assistant message id.
  await request(h, 'ses_root', [first]);
  await started(h, 'ses_root', 'msg_02');
  await ended(h, 'ses_root', 'msg_02');
  await h.emit('session.compaction.ended', {
    sessionID: 'ses_root',
    reason: 'auto',
    model: { id: 'summarizer', providerID: 'fixture' },
    text: 'Summary.',
    recent: '',
    cost: 0,
    tokens: { input: 700, output: 40, reasoning: 0, cache: { read: 0, write: 0 } }
  });
  const counted = Object.fromEntries(
    ledger(h.c, b).map(o => [o.id.replace(/^compaction:.*/, 'compaction'), [o.basis ?? 'exact', o.model, o.tokens.input]])
  );
  assert.equal(counted['request:ses_root:1'][0], 'approximate');
  assert.ok(counted['request:ses_root:1'][2] > 0, "estimated from the request's input size");
  assert.deepEqual(counted['request:ses_root:2'], ['exact', 'model', 8000]);
  assert.deepEqual(counted.compaction, ['exact', 'summarizer', 700]);
  assert.equal(total(state(h.c, b).ledger, state(h.c, b).expected).known, true);
});

test('OpenCode 2: a request whose step usage never arrives is estimated after the wait, and its late usage replaces the estimate', async t => {
  const f = settlement(t, { settleMs: 50 }),
    h = await f.start();
  const p = await prompt(h, 'ses_root', 'msg_01', 'HURRY UP $5');
  const b = h.c.require('ses_root', 'msg_01'),
    first = user('msg_01', p.prompt.text);
  await request(h, 'ses_root', [first]);
  await started(h, 'ses_root', 'msg_02');
  await f.expire(request(h, 'ses_root', [first, called('msg_02', 'call_1'), result('call_1')]));
  assert.equal(ledger(h.c, b).find(o => o.id === 'request:ses_root:1').basis, 'approximate');
  await ended(h, 'ses_root', 'msg_02');
  assert.equal(ledger(h.c, b).find(o => o.id === 'request:ses_root:1').basis, undefined, 'exact');
});

test("OpenCode 2: a user message OpenCode writes itself continues the session's latest request; a new user prompt is a new request", async t => {
  const f = fixture(t),
    h = await f.start();
  const p = await prompt(h, 'ses_root', 'msg_01', 'HURRY UP 5m\nread TASK.md');
  const b = h.c.require('ses_root', 'msg_01'),
    first = user('msg_01', p.prompt.text);
  await request(h, 'ses_root', [first]);
  await started(h, 'ses_root', 'msg_02');
  await ended(h, 'ses_root', 'msg_02');
  await h.emit('session.execution.succeeded', { sessionID: 'ses_root' });
  assert.equal(h.c.active(b), false);
  // A background helper's result arrives as a message OpenCode writes (no prompt hook) and starts another execution.
  await request(h, 'ses_root', [first, user('msg_03', '<subagent state="completed">Done.</subagent>')]);
  const continued = h.c.require('ses_root', 'msg_03');
  assert.deepEqual(continued.root, b.root);
  assert.equal(h.c.active(b), true);
  await started(h, 'ses_root', 'msg_04');
  await ended(h, 'ses_root', 'msg_04');
  // A queued prompt is received while that execution runs; the running execution's end does not finish it.
  await prompt(h, 'ses_root', 'msg_05', 'HURRY UP 2m\nnow fix the bug.');
  const queued = h.c.require('ses_root', 'msg_05');
  assert.notDeepEqual(queued.root, b.root);
  await h.emit('session.execution.succeeded', { sessionID: 'ses_root' });
  assert.equal(h.c.active(b), false);
  await h.emit('session.inbox.delivered', { sessionID: 'ses_root', inboxID: 'msg_05' });
  assert.equal(h.c.active(queued), true);
  await h.emit('session.execution.failed', { sessionID: 'ses_root', error: { type: 'api', message: 'no model' } });
  assert.equal(h.c.active(queued), false, 'an execution that ended before any model request ends its request');
});

test('OpenCode 2: an execution that ends in the same millisecond as the delivery that started it ends that request', async t => {
  const f = fixture(t),
    h = await f.start();
  const p = await prompt(h, 'ses_root', 'msg_01', 'HURRY UP 5m\nread TASK.md');
  const b = h.c.require('ses_root', 'msg_01');
  await request(h, 'ses_root', [user('msg_01', p.prompt.text)]);
  await started(h, 'ses_root', 'msg_02');
  await prompt(h, 'ses_root', 'msg_03', 'HURRY UP 2m\nnow fix the bug.');
  const queued = h.c.require('ses_root', 'msg_03');
  await ended(h, 'ses_root', 'msg_02');
  await h.emit('session.execution.succeeded', { sessionID: 'ses_root' });
  assert.equal(h.c.active(b), false);
  // OpenCode stamps events in milliseconds: the delivery and the end of the execution it started can share one.
  const at = Date.now() + 10;
  await h.emit('session.inbox.delivered', { sessionID: 'ses_root', inboxID: 'msg_03' }, at);
  assert.equal(h.c.active(queued), true);
  await h.emit('session.execution.failed', { sessionID: 'ses_root', error: { type: 'api', message: 'no model' } }, at);
  assert.equal(h.c.active(queued), false);
});

test('OpenCode 2 helpers: a helper the parent continues from a later request joins that request and its limit', async t => {
  const f = fixture(t),
    sessions = { ses_kid: { id: 'ses_kid', parentID: 'ses_root', agent: 'general', model: MODEL } };
  const h = await f.start(host(sessions));
  // A request without a limit starts the helper.
  await prompt(h, 'ses_root', 'msg_01', 'use a helper to read TASK.md');
  const a = h.c.require('ses_root', 'msg_01');
  await request(h, 'ses_root', [user('msg_01', 'use a helper to read TASK.md')]);
  await prompt(h, 'ses_kid', 'msg_k1', 'You are a subagent spawned by another session.\nread TASK.md');
  assert.deepEqual(h.c.require('ses_kid').root, a.root);
  await h.emit('session.execution.succeeded', { sessionID: 'ses_kid' });
  await h.emit('session.execution.succeeded', { sessionID: 'ses_root' });
  // The next request sets a limit and continues the same helper by sessionID.
  const p = await prompt(h, 'ses_root', 'msg_03', 'HURRY UP 5m\nask the same helper for the README too');
  const b = h.c.require('ses_root', 'msg_03');
  await request(h, 'ses_root', [user('msg_01', 'use a helper to read TASK.md'), user('msg_03', p.prompt.text)]);
  const kid = await prompt(h, 'ses_kid', 'msg_k3', 'You are a subagent spawned by another session.\nand the README');
  assert.match(kid.prompt.text, /\n\nHURRYUP: You are a helper sharing the user's Hurry Up limit/);
  const k = h.c.require('ses_kid');
  assert.deepEqual([k.parent, k.root], [b.agent, b.root]);
  assert.equal(h.c.active(k), true);
});

test("OpenCode 2: a compaction's usage is counted before the next model request is admitted", async t => {
  const f = settlement(t, { mode: 'immediate' }),
    h = await f.start();
  const p = await prompt(h, 'ses_root', 'msg_01', 'HURRY UP $0.01');
  const b = h.c.require('ses_root', 'msg_01'),
    first = user('msg_01', p.prompt.text);
  await h.hooks.compaction({ sessionID: 'ses_root', messages: [first] });
  // The next request waits for the compaction's report, which arrives after it asked: $0.02 of summarizer input.
  let waited = true;
  const next = request(h, 'ses_root', [first]).finally(() => {
      waited = false;
    }),
    refused = assert.rejects(next, /blocked/);
  await f.elapse(50);
  assert.equal(waited, true);
  await h.emit('session.compaction.ended', {
    sessionID: 'ses_root',
    reason: 'auto',
    model: { id: 'summarizer', providerID: 'fixture' },
    text: 'Summary.',
    recent: '',
    cost: 0,
    tokens: { input: 20000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  });
  await refused;
  assert.equal(state(h.c, b).triggered, true);
});

test('OpenCode 2: a compaction reported after its wait ran out is not taken for the next compaction', async t => {
  const f = settlement(t, { mode: 'immediate', settleMs: 300 }),
    h = await f.start();
  const p = await prompt(h, 'ses_root', 'msg_01', 'HURRY UP $0.01');
  const b = h.c.require('ses_root', 'msg_01'),
    first = user('msg_01', p.prompt.text);
  const report = (input, created) =>
    h.emit(
      'session.compaction.ended',
      {
        sessionID: 'ses_root',
        reason: 'auto',
        model: { id: 'summarizer', providerID: 'fixture' },
        text: 'Summary.',
        recent: '',
        cost: 0,
        tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
      },
      created
    );
  await h.hooks.compaction({ sessionID: 'ses_root', messages: [first] });
  const written = Date.now();
  await f.elapse(5);
  // The second compaction is admitted once the first one's wait runs out; the first one's report arrives after that.
  await f.expire(h.hooks.compaction({ sessionID: 'ses_root', messages: [first] }));
  await report(100, written);
  let waited = true;
  const next = request(h, 'ses_root', [first]).finally(() => {
      waited = false;
    }),
    refused = assert.rejects(next, /blocked/);
  await f.elapse(100);
  assert.equal(waited, true, 'the next request still waits for the second compaction');
  await report(20000);
  await refused;
  assert.equal(state(h.c, b).triggered, true);
});

test('OpenCode 2: a compaction that never reported is dropped when its execution ends', async t => {
  const f = settlement(t, { mode: 'immediate', settleMs: 300 }),
    h = await f.start();
  const p = await prompt(h, 'ses_root', 'msg_01', 'use a helper to read TASK.md'),
    first = user('msg_01', p.prompt.text);
  // Another hook refuses this compaction after Hurry Up admitted it: no report follows, and the execution ends.
  await request(h, 'ses_root', [first]);
  await f.expire(h.hooks.compaction({ sessionID: 'ses_root', messages: [first] }));
  await f.elapse(5);
  await h.emit('session.execution.succeeded', { sessionID: 'ses_root' });
  const q = await prompt(h, 'ses_root', 'msg_03', 'HURRY UP $0.01'),
    later = [first, user('msg_03', q.prompt.text)];
  const b = h.c.require('ses_root', 'msg_03');
  await request(h, 'ses_root', later);
  // The next compaction reports in the millisecond it was admitted (a hook supplied its summary): $0.02.
  const before = Date.now();
  await f.expire(h.hooks.compaction({ sessionID: 'ses_root', messages: later }));
  await h.emit(
    'session.compaction.ended',
    {
      sessionID: 'ses_root',
      reason: 'auto',
      model: { id: 'summarizer', providerID: 'fixture' },
      text: 'Summary.',
      recent: '',
      cost: 0,
      tokens: { input: 20000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
    },
    before
  );
  await assert.rejects(request(h, 'ses_root', later), /blocked/);
  assert.equal(state(h.c, b).triggered, true);
});

test('OpenCode 2: a compaction that never reported is dropped when its execution ends, though the next execution continues its request', async t => {
  const f = settlement(t, { mode: 'immediate', settleMs: 300 }),
    h = await f.start();
  const p = await prompt(h, 'ses_root', 'msg_01', 'use a helper to read TASK.md'),
    first = user('msg_01', p.prompt.text);
  await request(h, 'ses_root', [first]);
  await f.expire(h.hooks.compaction({ sessionID: 'ses_root', messages: [first] }));
  // Another hook refuses that compaction; its execution ends, and the next one continues the same request before that end
  // event arrives.
  await f.elapse(5);
  const end = Date.now();
  await f.elapse(5);
  await f.expire(request(h, 'ses_root', [first]));
  await h.emit('session.execution.succeeded', { sessionID: 'ses_root' }, end);
  // The user steers that execution into a limited request; its compaction reports in the millisecond it was admitted: $0.02.
  const q = await prompt(h, 'ses_root', 'msg_03', 'HURRY UP $0.01'),
    later = [first, user('msg_03', q.prompt.text)];
  const b = h.c.require('ses_root', 'msg_03');
  await f.expire(request(h, 'ses_root', later));
  const before = Date.now();
  await f.expire(h.hooks.compaction({ sessionID: 'ses_root', messages: later }));
  await h.emit(
    'session.compaction.ended',
    {
      sessionID: 'ses_root',
      reason: 'auto',
      model: { id: 'summarizer', providerID: 'fixture' },
      text: 'Summary.',
      recent: '',
      cost: 0,
      tokens: { input: 20000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
    },
    before
  );
  await assert.rejects(request(h, 'ses_root', later), /blocked/);
  assert.equal(state(h.c, b).triggered, true);
});

test('OpenCode 2: a compaction report whose owner a millisecond tie leaves open is counted for each request it may belong to', async t => {
  const f = settlement(t, { mode: 'immediate', settleMs: 300 }),
    h = await f.start();
  const p = await prompt(h, 'ses_root', 'msg_01', 'use a helper to read TASK.md'),
    first = user('msg_01', p.prompt.text);
  await request(h, 'ses_root', [first]);
  await f.elapse(1);
  const admitted = Date.now();
  await f.expire(h.hooks.compaction({ sessionID: 'ses_root', messages: [first] }));
  // Another hook refuses that compaction; its execution ends in the millisecond it was admitted, and the next execution
  // continues the same request before that end event arrives.
  await f.elapse(1);
  await f.expire(request(h, 'ses_root', [first]));
  await h.emit('session.execution.succeeded', { sessionID: 'ses_root' }, admitted);
  const q = await prompt(h, 'ses_root', 'msg_03', 'HURRY UP $0.01'),
    later = [first, user('msg_03', q.prompt.text)];
  const b = h.c.require('ses_root', 'msg_03');
  await f.elapse(1);
  await f.expire(request(h, 'ses_root', later));
  // The limited request's compaction reports in the millisecond it was admitted (a hook supplied its summary): $0.02.
  await f.elapse(1);
  await f.expire(h.hooks.compaction({ sessionID: 'ses_root', messages: later }));
  await h.emit(
    'session.compaction.ended',
    {
      sessionID: 'ses_root',
      reason: 'auto',
      model: { id: 'summarizer', providerID: 'fixture' },
      text: 'Summary.',
      recent: '',
      cost: 0,
      tokens: { input: 20000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
    },
    Date.now()
  );
  // The tied report charges both requests, but only settles the earlier entry.
  await assert.rejects(f.expire(request(h, 'ses_root', later)), /blocked/);
  assert.equal(state(h.c, b).triggered, true);
});

test('OpenCode 2: an explicit-only installation is activated by the hurry-up skill attachment or the /hurry-up command', async t => {
  const f = fixture(t, { activation: 'explicit' }),
    h = await f.start();
  const plain = await prompt(h, 'ses_a', 'msg_01', 'HURRY UP 5m\nread TASK.md');
  assert.equal(plain.prompt.text, 'HURRY UP 5m\nread TASK.md', 'not activated without an explicit invocation');
  const skill = await prompt(h, 'ses_b', 'msg_01', 'HURRY UP 5m\nread TASK.md', { skills: [{ id: 'hurry-up' }] });
  assert.match(skill.prompt.text, /HURRYUP: Active limit: 5m/);
  const command = await prompt(h, 'ses_c', 'msg_01', '/hurry-up 5m\nread TASK.md');
  assert.match(command.prompt.text, /HURRYUP: Active limit: 5m/);
});

// A compaction OpenCode never reports (2.1.4 discards background summaries it does not use) is part of its request's cost: it
// is estimated from its input once the next request has waited for it, and a late report replaces the estimate.
test('OpenCode 2: a compaction still unreported after the wait is estimated before the next request is admitted; its report replaces the estimate', async t => {
  const f = settlement(t, { mode: 'immediate', settleMs: 300 }),
    h = await f.start();
  const p = await prompt(h, 'ses_root', 'msg_01', 'HURRY UP $0.05');
  const b = h.c.require('ses_root', 'msg_01'),
    first = user('msg_01', p.prompt.text);
  // About 50,000 tokens of input, $0.10 at the model's price.
  await h.hooks.compaction({
    sessionID: 'ses_root',
    model: MODEL,
    system: [],
    messages: [first, { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(200000) }] }]
  });
  await assert.rejects(f.expire(request(h, 'ses_root', [first])), /blocked/, 'the next request is refused on the estimate');
  const compactions = () =>
    ledger(h.c, b)
      .filter(o => o.id.startsWith('compaction:'))
      .map(o => [o.basis ?? 'exact', o.model, o.tokens.input]);
  const [estimate] = compactions();
  assert.deepEqual([compactions().length, estimate[0], estimate[1]], [1, 'approximate', 'model']);
  assert.ok(estimate[2] >= 50000, 'from its input');
  await h.emit('session.compaction.ended', {
    sessionID: 'ses_root',
    reason: 'auto',
    model: { id: 'summarizer', providerID: 'fixture' },
    text: 'Summary.',
    cost: 0,
    tokens: { input: 100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  });
  assert.deepEqual(compactions(), [['exact', 'summarizer', 100]]);
  assert.equal(total(state(h.c, b).ledger, state(h.c, b).expected).known, true);
});

// OpenCode records usage a provider did not report (an OpenAI-compatible stream without usage) as zero tokens: such a step is
// estimated from its input, so a cost limit still holds.
test('OpenCode 2: a step whose usage OpenCode reports as zero is estimated from its input, and the next request is blocked', async t => {
  const f = fixture(t, { mode: 'immediate', settleMs: 300 }),
    h = await f.start();
  const p = await prompt(h, 'ses_root', 'msg_01', 'HURRY UP $0.05'),
    b = h.c.require('ses_root', 'msg_01');
  // About 50,000 tokens of input, $0.10 at the model's price.
  const messages = [user('msg_01', p.prompt.text), { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(200000) }] }];
  await request(h, 'ses_root', messages);
  await started(h, 'ses_root', 'msg_02');
  await ended(h, 'ses_root', 'msg_02', { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
  const [estimate] = ledger(h.c, b).filter(o => o.id === 'request:ses_root:1');
  assert.equal(estimate.basis, 'approximate');
  assert.ok(estimate.tokens.input >= 50000, 'from its input');
  await assert.rejects(request(h, 'ses_root', messages), /blocked/);
});

// A provider need not report usage, and OpenCode counts what it misses as zero: a compaction that ended without usage is free
// only when a hook supplied its summary (OpenCode hands every plugin's hook the same event), else it keeps its estimate.
test('OpenCode 2: a compaction that ended without usage keeps its estimate unless a hook supplied its summary', async t => {
  const f = fixture(t, { mode: 'immediate', settleMs: 300 }),
    h = await f.start();
  const none = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
  const compaction = x =>
    ledger(h.c, x)
      .filter(o => o.id.startsWith('compaction:'))
      .map(o => o.basis ?? 'exact');
  for (const [session, result] of [
    ['ses_a', undefined],
    ['ses_b', { summary: 'Supplied by another plugin.' }],
    ['ses_c', null]
  ]) {
    const supplied = Boolean(result);
    const p = await prompt(h, session, 'msg_01', 'HURRY UP $0.05'),
      first = user('msg_01', p.prompt.text),
      b = h.c.require(session, 'msg_01');
    // About 50,000 tokens of input, $0.10 at the model's price.
    const e = {
      sessionID: session,
      model: MODEL,
      system: [],
      messages: [first, { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(200000) }] }]
    };
    await h.hooks.compaction(e);
    if (result !== undefined) e.result = result;
    await h.emit('session.compaction.ended', { sessionID: session, reason: 'auto', model: MODEL, text: 'Summary.', cost: 0, tokens: none });
    if (supplied) {
      await request(h, session, [first]);
      assert.deepEqual(compaction(b), ['exact'], 'a supplied summary costs nothing');
    } else {
      await assert.rejects(request(h, session, [first]), /blocked/, 'the estimate stands');
      assert.deepEqual(compaction(b), ['approximate']);
    }
  }
});

// The generic settlement of a finishing request knows only its largest reported context; a compaction it leaves unreported is
// estimated from its own saved input first.
test('OpenCode 2: a compaction unreported when its request finishes is estimated from its own input', async t => {
  const f = settlement(t, { mode: 'immediate', settleMs: 300 }),
    h = await f.start();
  const p = await prompt(h, 'ses_root', 'msg_01', 'HURRY UP $1'),
    first = user('msg_01', p.prompt.text),
    b = h.c.require('ses_root', 'msg_01');
  await request(h, 'ses_root', [first]);
  await started(h, 'ses_root', 'msg_02');
  await ended(h, 'ses_root', 'msg_02', { input: 1000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } });
  await h.hooks.compaction({
    sessionID: 'ses_root',
    model: MODEL,
    system: [],
    messages: [first, { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(200000) }] }]
  });
  await f.elapse(5);
  await h.emit('session.execution.succeeded', { sessionID: 'ses_root' });
  assert.equal(h.c.active(b), false);
  const [estimate] = ledger(h.c, b).filter(o => o.id.startsWith('compaction:'));
  assert.equal(estimate.basis, 'approximate');
  assert.ok(estimate.tokens.input >= 50000, `estimated from its input, not the 1,000-token context (${estimate.tokens.input})`);
});

// A failed compaction's report names no model: its usage is priced at the compaction's own model (here a compaction agent's
// model dearer than the conversation's), not the conversation's.
test("OpenCode 2: a failed compaction's usage is priced at the compaction's own model", async t => {
  const f = fixture(t, { mode: 'immediate', settleMs: 300 }),
    h = await f.start();
  const SUMMARIZER = { id: 'summarizer', providerID: 'fixture' };
  const p = await prompt(h, 'ses_root', 'msg_01', 'HURRY UP $0.05'),
    first = user('msg_01', p.prompt.text),
    b = h.c.require('ses_root', 'msg_01');
  await request(h, 'ses_root', [first], SUMMARIZER);
  await started(h, 'ses_root', 'msg_02', SUMMARIZER);
  await ended(h, 'ses_root', 'msg_02', { input: 100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
  await h.hooks.compaction({ sessionID: 'ses_root', model: MODEL, system: [], messages: [first] });
  // 30,000 input tokens: $0.06 at the compaction's model, $0.03 at the conversation's.
  await h.emit('session.compaction.failed', {
    sessionID: 'ses_root',
    reason: 'auto',
    error: { type: 'compaction.failed', message: 'fixture' },
    cost: 0,
    tokens: { input: 30000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  });
  const [counted] = ledger(h.c, b).filter(o => o.id.startsWith('compaction:'));
  assert.deepEqual([counted.basis ?? 'exact', counted.model, counted.tokens.input], ['exact', 'model', 30000]);
  await assert.rejects(request(h, 'ses_root', [first], SUMMARIZER), /blocked/);
});

// 2.1.4's experimental.background_compaction: a background summary is admitted through the compaction hook outside any
// compaction run (no session.compaction.started), and OpenCode reports its usage only when a later compaction swaps it in,
// running no hook of its own. That report is charged to the request the summary was started in, after it ended.
test("OpenCode 2.1.4: a background summary swapped in by a later request's compaction is charged to the request that started it", async t => {
  const f = settlement(t, { mode: 'immediate', settleMs: 300 }),
    h = await f.start();
  const p = await prompt(h, 'ses_root', 'msg_01', 'HURRY UP $1'),
    first = user('msg_01', p.prompt.text);
  const a = h.c.require('ses_root', 'msg_01');
  await request(h, 'ses_root', [first]);
  await started(h, 'ses_root', 'msg_02');
  await ended(h, 'ses_root', 'msg_02');
  await h.hooks.compaction({ sessionID: 'ses_root', messages: [first] });
  await f.elapse(5);
  await h.emit('session.execution.succeeded', { sessionID: 'ses_root' });
  assert.equal(h.c.active(a), false, 'the request ended with its background summary unreported');
  const q = await prompt(h, 'ses_root', 'msg_03', 'HURRY UP $1'),
    later = [first, user('msg_03', q.prompt.text)];
  const b = h.c.require('ses_root', 'msg_03');
  let waited = true;
  const next = request(h, 'ses_root', later).finally(() => {
    waited = false;
  });
  await f.elapse(50);
  assert.equal(waited, false, 'the next request does not wait for the held summary');
  await next;
  await h.emit('session.compaction.started', { sessionID: 'ses_root', reason: 'auto' });
  await h.emit('session.compaction.ended', {
    sessionID: 'ses_root',
    reason: 'auto',
    model: { id: 'summarizer', providerID: 'fixture' },
    text: 'Summary.',
    cost: 0,
    tokens: { input: 700, output: 40, reasoning: 0, cache: { read: 0, write: 0 } }
  });
  const compactions = x =>
    ledger(h.c, x)
      .filter(o => o.id.startsWith('compaction:'))
      .map(o => [o.model, o.tokens.input]);
  assert.deepEqual(compactions(a), [['summarizer', 700]]);
  assert.deepEqual(compactions(b), []);
  // A compaction that runs its own hook later is charged to its own request: the summary was taken.
  await h.emit('session.compaction.started', { sessionID: 'ses_root', reason: 'auto' });
  await f.elapse(1);
  await f.expire(h.hooks.compaction({ sessionID: 'ses_root', messages: later }));
  await f.elapse(5);
  await h.emit('session.compaction.ended', {
    sessionID: 'ses_root',
    reason: 'auto',
    model: { id: 'summarizer', providerID: 'fixture' },
    text: 'Summary.',
    cost: 0,
    tokens: { input: 900, output: 40, reasoning: 0, cache: { read: 0, write: 0 } }
  });
  assert.deepEqual([compactions(a), compactions(b)], [[['summarizer', 700]], [['summarizer', 900]]]);
});

// On 2.1.4 a compaction OpenCode runs is announced (session.compaction.started) before its hook: one another hook refuses is
// dropped at its execution's end and never held as a background summary.
test('OpenCode 2.1.4: a refused compaction inside its run is not held for a later swap', async t => {
  const f = settlement(t, { mode: 'immediate', settleMs: 300 }),
    h = await f.start();
  const p = await prompt(h, 'ses_root', 'msg_01', 'HURRY UP $1'),
    first = user('msg_01', p.prompt.text);
  const a = h.c.require('ses_root', 'msg_01');
  await request(h, 'ses_root', [first]);
  await h.emit('session.compaction.started', { sessionID: 'ses_root', reason: 'auto' });
  await f.elapse(1);
  await f.expire(h.hooks.compaction({ sessionID: 'ses_root', messages: [first] }));
  await f.elapse(5);
  await h.emit('session.execution.succeeded', { sessionID: 'ses_root' });
  const q = await prompt(h, 'ses_root', 'msg_03', 'HURRY UP $1'),
    later = [first, user('msg_03', q.prompt.text)];
  const b = h.c.require('ses_root', 'msg_03');
  await request(h, 'ses_root', later);
  await h.emit('session.compaction.started', { sessionID: 'ses_root', reason: 'auto' });
  await h.emit('session.compaction.ended', {
    sessionID: 'ses_root',
    reason: 'auto',
    model: { id: 'summarizer', providerID: 'fixture' },
    text: 'Summary.',
    cost: 0,
    tokens: { input: 700, output: 40, reasoning: 0, cache: { read: 0, write: 0 } }
  });
  const compactions = x =>
    ledger(h.c, x)
      .filter(o => o.id.startsWith('compaction:') && o.basis !== 'approximate')
      .map(o => o.tokens.input);
  assert.deepEqual(
    [compactions(a), compactions(b)],
    [[], [700]],
    'the refused compaction, estimated when its execution ended, takes no later report'
  );
});

test('OpenCode 2 is told apart from 1.x by its version output and its npm package', t => {
  const c = contract('opencode');
  assert.equal(versionIn('opencode v2.0.29\n', c.versionPattern), '2.0.29');
  assert.equal(versionIn('1.18.27\n', c.versionPattern), '1.18.27');
  assert.ok(['2.0.29', '2.1.4', '2.2.5', '1.18.27', '1.19.4'].every(v => c.versions.includes(v)));
  assert.equal(c.versions.includes('2.0.31'), false, 'a version between two checked ones is not checked');
  const dir = privateTemp('hurryup-opencode2-package ');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, version] of [
    ['@opencode/cli', '2.0.29'],
    ['@opencode/cli-darwin-arm64', '2.0.29'],
    ['opencode-darwin-arm64', '1.18.27'],
    ['@opencode/plugin', '9.9.9']
  ]) {
    const bin = join(dir, name.replace('/', '__'), 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, '..', 'package.json'), JSON.stringify({ name, version }));
    writeFileSync(join(bin, 'opencode'), '');
    assert.equal(packageVersion(join(bin, 'opencode'), OPENCODE_PACKAGES), name === '@opencode/plugin' ? null : version, name);
  }
});

test('OpenCode 2 arms an ordinary request with the open step estimate and replaces it with the final count', async t => {
  const f = fixture(t, { mode: 'stop-now' }),
    h = await f.start();
  const old = process.env.HURRYUP_HOME;
  process.env.HURRYUP_HOME = f.dir;
  t.after(() => {
    if (old === undefined) delete process.env.HURRYUP_HOME;
    else process.env.HURRYUP_HOME = old;
  });
  const p = await prompt(h, 'ses_root', 'msg_user', '/persist check the fix');
  const b = h.c.require('ses_root');
  assert.equal(state(h.c, b), null);
  await request(h, 'ses_root', [user('msg_user', p.prompt.text)]);
  await started(h, 'ses_root', 'msg_reply');
  await h.hooks['tool.execute.before'](
    tool('ses_root', 'msg_reply', 'call', 'bash', { command: 'hurry-up arm --persist --spend 1', cwd: process.cwd() })
  );
  assert.equal(state(h.c, b).intent.persistent, true);
  assert.equal(ledger(h.c, b).length, 1);
  assert.equal(ledger(h.c, b)[0].basis, 'approximate');
  assert.ok(ledger(h.c, b)[0].tokens.output > 0);
  await ended(h, 'ses_root', 'msg_reply');
  assert.equal(ledger(h.c, b).length, 1);
  assert.equal(ledger(h.c, b)[0].tokens.input, TOKENS.input);
  assert.equal(total(state(h.c, b).ledger).amount, '16400000');
});

test('OpenCode 2: expiry in the old request cannot interrupt a helper reassigned to another request', async t => {
  const f = fixture(t, { mode: 'immediate', settleMs: 20 });
  const h = await f.start(host({ kid: { id: 'kid', parentID: 'root', model: MODEL } }));
  const a = await prompt(h, 'root', 'msg_a', 'HURRY UP 1s kill');
  await request(h, 'root', [user('msg_a', a.prompt.text)]);
  await prompt(h, 'kid', 'msg_k', 'Work.');
  const b = await prompt(h, 'root', 'msg_b', 'HURRY UP 5m');
  await request(h, 'root', [user('msg_b', b.prompt.text)]);
  await prompt(h, 'kid', 'msg_next', 'Other work.');
  f.advance(1200);
  await assert.rejects(request(h, 'root', [user('msg_a', a.prompt.text)]));
  await flush();
  assert.deepEqual(h.interrupted, []);
  assert.equal(h.c.active(h.c.lookup('kid')), true);
});

test('OpenCode 2 closes the newer model binding when a late exact compaction first exceeds the budget', async t => {
  const f = settlement(t, { settleMs: 300 }),
    h = await f.start(),
    sessionID = 'root';
  const p = await prompt(h, sessionID, 'turn', 'HURRY UP $0.05');
  const b = h.c.require(sessionID);
  const messages = [user('turn', p.prompt.text)];
  await h.hooks.compaction({ sessionID, model: MODEL, system: [], messages });
  await f.expire(request(h, sessionID, messages));
  await started(h, sessionID, 'second');
  await ended(h, sessionID, 'second');
  assert.equal(ledger(h.c, b).find(o => o.side).basis, 'approximate');
  assert.equal(state(h.c, b).triggered, false);
  await h.emit('session.compaction.ended', { sessionID, model: MODEL, tokens: { ...TOKENS, input: 30000 } });
  assert.equal(state(h.c, b).triggered, true);
  assert.equal(ledger(h.c, b).filter(o => o.side && o.tokens.input === 30000).length, 1);
  await h.emit('session.execution.succeeded', { sessionID });
  assert.deepEqual(state(h.c, b).inflight, {});
  assert.equal(h.c.active(b), false, 'the late crossing belongs to this execution');
});

test('OpenCode 2 cannot borrow a concurrent revision after delayed compaction crosses the limit', async t => {
  const f = settlement(t, { settleMs: 300 }),
    h = await f.start(),
    sessionID = 'root';
  const p = await prompt(h, sessionID, 'turn', 'HURRY UP $0.05');
  const b = h.c.require(sessionID),
    messages = [user('turn', p.prompt.text)];
  await h.hooks.compaction({ sessionID, model: MODEL, system: [], messages });
  await f.expire(request(h, sessionID, messages));
  await started(h, sessionID, 'second');
  await ended(h, sessionID, 'second');
  await h.emit('session.compaction.ended', { sessionID, model: MODEL, tokens: { ...TOKENS, input: 30000 } });
  assert.equal(state(h.c, b).triggered, true);
  h.c.runtime.revise(b, 'edit', 'HURRY UP SET $1', h.c.install.capabilities);
  const revised = state(h.c, b);
  assert.equal(revised.controlGeneration, 2);
  await h.emit('session.execution.succeeded', { sessionID });
  assert.deepEqual(state(h.c, b), revised);
});
