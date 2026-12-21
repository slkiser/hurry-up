import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Controller } from '../integrations/common.mjs';
import { createPlugin } from '../integrations/opencode.mjs';
import { contract } from '../integrations/registry.mjs';
import { total } from '../src/pricing.mjs';
import { privateTemp } from './private-temp.mjs';

// OpenCode 1.18.27 compaction, as a confined run of the installed binary showed it: experimental.session.compacting, then the
// messages transform on a copy of the history it summarizes, then an assistant message (mode and agent "compaction",
// summary: true) answering a compaction user message OpenCode wrote itself. After an automatic compaction a synthetic
// "Continue" user message (never seen by chat.message) carries the running request on. Message ids ascend.
const session = 'ses_root';
const user = (id, parts = []) => ({ info: { role: 'user', id, sessionID: session }, parts });
const assistant = (id, parentID, extra = {}) => ({
  role: 'assistant',
  id,
  sessionID: session,
  parentID,
  mode: 'build',
  agent: 'build',
  providerID: 'fixture',
  modelID: 'model',
  time: {},
  ...extra
});
const summary = (id, parentID, extra = {}) => assistant(id, parentID, { mode: 'compaction', agent: 'compaction', summary: true, ...extra });
const done = (info, input, output) => ({
  ...info,
  time: { completed: 2 },
  finish: 'stop',
  tokens: { input, output, reasoning: 0, cache: { read: 0, write: 0 } }
});

function setup(t, prompt, messages = () => [], mode = 'finish') {
  const dir = privateTemp('hurryup-opencode-side ');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'pricing.json'),
    JSON.stringify({
      at: Date.now(),
      data: {
        fixture: {
          models: {
            model: { cost: { input: 2, output: 8 } },
            free: { cost: { input: 0, output: 0 } },
            summarizer: { cost: { input: 4, output: 16 } }
          }
        }
      }
    })
  );
  let ms = 1000;
  const config = {
    version: 1,
    installationId: 'opencode-side',
    host: 'opencode',
    hostVersion: contract('opencode').versions[0],
    payloadHash: 'build',
    directory: dir,
    runtimeDirectory: join(dir, 'runtime'),
    activation: 'both',
    config: { mode },
    capabilities: contract('opencode').capabilities
  };
  const options = {
    now: () => ({ wall: ms, mono: ms, boot: 'boot' }),
    fetcher: async () => {
      throw new Error('no network in fixture');
    }
  };
  const client = {
    session: {
      get: async ({ path }) => ({ data: { id: path.id } }),
      messages: async () => ({ data: messages() }),
      abort: async () => ({}),
      status: async () => ({ data: {} })
    }
  };
  const tool = value => value;
  tool.schema = new Proxy(() => tool.schema, { get: () => tool.schema, apply: () => tool.schema });
  return {
    config,
    options,
    client,
    tool,
    advance: n => {
      ms += n;
    },
    start: async () => {
      const hooks = await createPlugin({ client }, config, tool, options);
      t.after(() => hooks.dispose());
      await hooks['chat.message'](
        { sessionID: session, model: { providerID: 'fixture', modelID: 'model' } },
        { message: { id: 'msg_01' }, parts: [{ type: 'text', text: prompt }] }
      );
      const c = new Controller(config, options);
      return {
        hooks,
        c,
        b: c.require(session, 'msg_01'),
        updated: info => hooks.event({ event: { type: 'message.updated', properties: { info } } })
      };
    }
  };
}
const state = (c, b) => c.runtime.read(b.root);
const ledger = (c, b) => Object.values(state(c, b).ledger).map(e => e.observation);

test('OpenCode compaction in a root session is registered at admission and counted once, with its tokens', async t => {
  const { hooks, c, b, updated } = await setup(t, 'HURRY UP $5').start();
  await updated(assistant('msg_02', 'msg_01'));
  await hooks['experimental.chat.messages.transform']({}, { messages: [user('msg_01')] });
  await updated(done(assistant('msg_02', 'msg_01'), 8000, 50));
  // The compaction: its transform on a copy of the summarized history registers it; its summary is counted under it once complete.
  await hooks['experimental.session.compacting']({ sessionID: session }, { context: [] });
  await hooks['experimental.chat.messages.transform'](
    {},
    { messages: [user('msg_01'), { info: done(assistant('msg_02', 'msg_01'), 8000, 50), parts: [] }] }
  );
  assert.deepEqual(state(c, b).expected, ['msg_02', 'compaction:msg_02:2'], 'the compaction is registered from its admission');
  await updated(summary('msg_04', 'msg_03'));
  await updated(summary('msg_04', 'msg_03', { tokens: { input: 700, output: 40, reasoning: 0, cache: { read: 30, write: 0 } } }));
  assert.equal(
    ledger(c, b).some(o => o.id.startsWith('compaction:')),
    false,
    'not before it completes'
  );
  for (let i = 0; i < 2; i++) await updated(done(summary('msg_04', 'msg_03'), 700, 40));
  // Every charge for it, under its registered activity or the summary's own id: the repeated report replaces, never adds.
  const side = ledger(c, b).filter(o => o.id.startsWith('compaction:') || o.id === 'msg_04');
  assert.deepEqual(
    side.map(o => [o.participant, o.provider, o.model, o.tokens.input, o.tokens.output, o.final, Boolean(o.price)]),
    [[b.agent, 'fixture', 'model', 700, 40, true, true]]
  );
  assert.equal(total(state(c, b).ledger, state(c, b).expected).known, true);
  // A summary of no registered compaction whose model has no price under the cost limit is left out, and does not make the cost
  // unknown.
  await updated(done(summary('msg_06', 'msg_05', { modelID: 'unpriced' }), 500, 5));
  assert.equal(
    ledger(c, b).some(o => o.id === 'msg_06'),
    false
  );
  assert.equal(total(state(c, b).ledger, state(c, b).expected).known, true);
});

// OpenCode 1.x records usage a provider did not report (Session.getUsage) as zero tokens: such a response is estimated from the
// model input this plugin transformed for it, so a cost limit still holds.
test('OpenCode 1.x: a response whose usage OpenCode reports as zero is estimated from its input, and the next request is blocked', async t => {
  const { hooks, c, b, updated } = await setup(t, 'HURRY UP $0.05', () => [], 'immediate').start();
  await updated(assistant('msg_02', 'msg_01'));
  // About 50,000 tokens of input, $0.10 at the model's price.
  await hooks['experimental.chat.messages.transform']({}, { messages: [user('msg_01', [{ type: 'text', text: 'x'.repeat(200000) }])] });
  await updated(done(assistant('msg_02', 'msg_01'), 0, 0));
  const [estimate] = ledger(c, b).filter(o => o.id === 'msg_02');
  assert.equal(estimate.basis, 'approximate');
  assert.ok(estimate.tokens.input >= 50000, 'from its input');
  await assert.rejects(hooks['experimental.chat.messages.transform']({}, { messages: [user('msg_01')] }), /blocked/);
});

// A 1.x compaction is registered at admission with the history it summarizes: a summary reported without usage (OpenCode records
// what a provider did not report as zero) keeps an estimate from that input, so a cost limit still holds.
test('OpenCode 1.x: a compaction whose summary reports zero usage keeps an estimate from its input, and the next request is blocked', async t => {
  const { hooks, c, b, updated } = await setup(t, 'HURRY UP $0.05', () => [], 'immediate').start();
  await updated(assistant('msg_02', 'msg_01'));
  await hooks['experimental.chat.messages.transform']({}, { messages: [user('msg_01')] });
  await updated(done(assistant('msg_02', 'msg_01'), 100, 5));
  // It summarizes about 50,000 tokens of history, $0.10 at the model's price.
  await hooks['experimental.session.compacting']({ sessionID: session }, { context: [] });
  await hooks['experimental.chat.messages.transform'](
    {},
    {
      messages: [
        user('msg_01', [{ type: 'text', text: 'x'.repeat(200000) }]),
        { info: done(assistant('msg_02', 'msg_01'), 100, 5), parts: [] }
      ]
    }
  );
  await updated(done(summary('msg_04', 'msg_03'), 0, 0));
  const [estimate] = ledger(c, b).filter(o => o.id.startsWith('compaction:'));
  assert.equal(estimate?.basis, 'approximate');
  assert.ok(estimate.tokens.input >= 50000, 'from its input');
  await updated(assistant('msg_06', 'msg_01'));
  await assert.rejects(hooks['experimental.chat.messages.transform']({}, { messages: [user('msg_01')] }), /blocked/);
});

// The conversation's model a 1.x compaction is registered with is only a stand-in: its summary message names the compaction agent's
// model, which prices the estimate of a summary reported without usage; under a cost limit an unpriced one leaves the cost unknown.
for (const summarizer of ['summarizer', 'unpriced'])
  test(`OpenCode 1.x: a summary without usage is estimated at the model it names (${summarizer}), not a free conversation model`, async t => {
    const { hooks, c, b, updated } = await setup(t, 'HURRY UP $0.001', () => [], 'immediate').start();
    const free = { modelID: 'free' };
    await hooks['chat.params']({ sessionID: session, agent: 'build', model: { providerID: 'fixture', id: 'free' } });
    await updated(assistant('msg_02', 'msg_01', free));
    await hooks['experimental.chat.messages.transform']({}, { messages: [user('msg_01')] });
    await updated(done(assistant('msg_02', 'msg_01', free), 100, 5));
    // It summarizes about 50,000 tokens of history: $0.20 at the summarizer's price, nothing at the conversation's.
    await hooks['experimental.session.compacting']({ sessionID: session }, { context: [] });
    await hooks['experimental.chat.messages.transform'](
      {},
      {
        messages: [
          user('msg_01', [{ type: 'text', text: 'x'.repeat(200000) }]),
          { info: done(assistant('msg_02', 'msg_01', free), 100, 5), parts: [] }
        ]
      }
    );
    await updated(summary('msg_04', 'msg_03', { modelID: summarizer }));
    await updated(done(summary('msg_04', 'msg_03', { modelID: summarizer }), 0, 0));
    const [estimate] = ledger(c, b).filter(o => o.id.startsWith('compaction:'));
    assert.deepEqual([estimate?.basis, estimate?.model], ['approximate', summarizer]);
    assert.ok(estimate.tokens.input >= 50000, 'from its input');
    assert.equal(
      total(state(c, b).ledger, state(c, b).expected).known,
      summarizer === 'summarizer',
      'an unpriced summarizer leaves the cost unknown'
    );
    await updated(assistant('msg_06', 'msg_01', free));
    await assert.rejects(hooks['experimental.chat.messages.transform']({}, { messages: [user('msg_01')] }), /blocked/);
  });

test('OpenCode title and compaction chat.params do not replace the conversation model', async t => {
  const { hooks, c, b } = await setup(t, 'HURRY UP $5').start();
  await hooks['chat.params']({ sessionID: session, agent: 'build', model: { providerID: 'fixture', id: 'model' } });
  await hooks['chat.params']({ sessionID: session, agent: 'title', model: { providerID: 'fixture', id: 'small' } });
  await hooks['chat.params']({ sessionID: session, agent: 'compaction', model: { providerID: 'fixture', id: 'summarizer' } });
  // No assistant message yet: the next request is expected with the remembered conversation model (and priced with it).
  await hooks['experimental.chat.messages.transform']({}, { messages: [user('msg_01')] });
  assert.deepEqual(
    Object.values(state(c, b).activities).map(a => [a.provider, a.model]),
    [['fixture', 'model']]
  );
});

test('OpenCode continues the running request after an automatic compaction under the same root', async t => {
  let native = [];
  const f = setup(t, 'HURRY UP 1s', () => native),
    { hooks, c, b, updated } = await f.start();
  await updated(assistant('msg_02', 'msg_01'));
  await hooks['experimental.chat.messages.transform']({}, { messages: [user('msg_01')] });
  await updated(done(assistant('msg_02', 'msg_01'), 8000, 50));
  f.advance(1200);
  // The compaction's transform runs on a copy: a due reminder is not written into it, and stays pending.
  const copy = { messages: [user('msg_01'), { info: done(assistant('msg_02', 'msg_01'), 8000, 50), parts: [] }] };
  await hooks['experimental.session.compacting']({ sessionID: session }, { context: [] });
  await hooks['experimental.chat.messages.transform']({}, copy);
  assert.equal(copy.messages[0].parts.length, 0);
  assert.ok(c.runtime.effects(b.root).some(e => e.kind === 'steer' && e.status === 'pending' && e.agent === b.agent));
  await updated(done(summary('msg_04', 'msg_03'), 700, 40));
  // The synthetic continuation, its response (created before the transform) and that response's tool call: one root.
  await updated(assistant('msg_06', 'msg_05'));
  const next = {
    messages: [
      user('msg_03', [{ type: 'compaction' }]),
      { info: done(summary('msg_04', 'msg_03'), 700, 40), parts: [] },
      user('msg_05', [{ type: 'text', text: 'Continue if you have next steps', synthetic: true, metadata: { compaction_continue: true } }])
    ]
  };
  await hooks['experimental.chat.messages.transform']({}, next);
  assert.match(next.messages[2].parts.at(-1).text, /reached or exceeded/, "the pending reminder reaches the conversation's next request");
  assert.equal(c.lookup(session, 'msg_05').root.turn, b.root.turn);
  assert.deepEqual(state(c, b).expected, ['msg_02', 'compaction:msg_02:2', 'msg_06']);
  native = [{ info: assistant('msg_06', 'msg_05'), parts: [{ type: 'tool', callID: 'late-read' }] }];
  await hooks['tool.execute.before']({ sessionID: session, callID: 'late-read', tool: 'read' }, { args: {} });
  await updated(done(assistant('msg_06', 'msg_05'), 900, 5));
  assert.deepEqual(
    ledger(c, b)
      .map(o => [o.id, o.tokens.input])
      .sort(),
    [
      ['compaction:msg_02:2', 700],
      ['msg_02', 8000],
      ['msg_06', 900]
    ]
  );
  assert.deepEqual(state(c, b).inflight, {});
});

test('OpenCode does not adopt an unseen user message after a compaction from an earlier request', async t => {
  const { hooks } = await setup(t, 'HURRY UP 1s').start();
  await hooks['chat.message'](
    { sessionID: session },
    { message: { id: 'msg_09' }, parts: [{ type: 'text', text: 'Now update the README.' }] }
  );
  const messages = [
    user('msg_03', [{ type: 'compaction' }]),
    { info: done(summary('msg_04', 'msg_03'), 700, 40), parts: [] },
    user('msg_09'),
    user('msg_10')
  ];
  await assert.rejects(hooks['experimental.chat.messages.transform']({}, { messages }), /did not observe this original root request/);
});
