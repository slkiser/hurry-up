import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { privateTemp } from './private-temp.mjs';
import { USER_DEFAULTS, canonicalPath, isPathDisabled, loadUserConfig, validateUserConfig, toCoreOptions } from '../src/config.mjs';
import { Runtime } from '../src/runtime.mjs';
import { Store } from '../src/store.mjs';
import { CLOCK_NAME, CLOCK_DESCRIPTION, STATUS_NAME } from '../src/semantic.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { invocation, read, clarify, intentOf, validateIntent, GRAMMAR_VERSION } from '../src/intent.mjs';
import {
  start,
  reduce,
  report,
  config,
  reminder,
  fitSentences,
  canStop,
  clockSnapshot,
  formatClock,
  inWrapUpReserve
} from '../src/core.mjs';
import { Controller } from '../integrations/common.mjs';
import { snapshot, validatePrice, estimate, observe, total, quotaStart, quotaUpdate, catalog } from '../src/pricing.mjs';
import { usd, canonical, sameBoot, restarted, hash } from '../src/value.mjs';

export const clock = n => ({ wall: 1000000 + n, mono: 10000 + n, boot: 'boot' });
export const prices = {
  fixture: { models: { model: { cost: { input: 2, output: 8, cache_read: 0.2, cache_write: 2.5, input_audio: 4, output_audio: 16 } } } }
};
export const price = () => snapshot(prices, 'fixture', 'model', '2026-09-21T00:00:00Z');
export const tokens = (x = {}) => ({
  input: 0,
  output: 0,
  cache_read: 0,
  cache_write: 0,
  reasoning: 0,
  input_audio: 0,
  output_audio: 0,
  ...x
});
export const usage = (name = 'a', x = {}) => ({
  id: name,
  participant: 'root',
  revision: 1,
  final: true,
  provider: 'fixture',
  model: 'model',
  tokens: tokens({ input: 1000000 }),
  semantics: { inputIncludesCache: false, outputIncludesReasoning: true, inputIncludesAudio: false, outputIncludesAudio: false },
  price: price(),
  ...x
});
// The enforced form of a deterministic reading, as the runtime builds it at receipt.
export const interpret = (prompt, options) => {
  const r = read(prompt, options);
  return r.status === 'inactive' ? { active: false } : intentOf(r, prompt);
};
export const session = (prompt = 'HURRYUP 10m $5', x = {}) =>
  start({
    root: { host: 'fixture', turn: 'turn', agent: 'root' },
    intent: interpret(prompt),
    clock: clock(0),
    capabilities: { steer: true, usage: true, children: true, stop: true },
    price: price(),
    ...x
  });
export const event = (name, time, x = {}) => ({ id: name, agent: 'root', type: 'boundary', work: 'work', clock: clock(time), ...x });

for (const form of ['HURRYUP', 'hurry-up', 'Hurry Up'])
  test(`structured activation: ${form}`, () => {
    const x = interpret(`${form} 15m $5\nFix the parser.`);
    assert.equal(x.active, true);
    assert.equal(x.limits.timeMs, 900000);
    assert.equal(x.limits.cost, usd(5));
    assert.deepEqual(x.questions, []);
    assert.deepEqual(x.rule, { any: ['time', 'cost'] });
  });
for (const reference of [
  'Explain what “HURRY UP” means in this document.',
  'Explain HURRY UP.',
  'Do not HURRYUP.',
  '```\nHURRYUP within 15 minutes\n```',
  '> HURRYUP for $3',
  '    HURRYUP for $3',
  '<history>HURRYUP for $3</history>',
  'The log says HURRYUP.',
  'Replace the phrase HURRY UP.',
  'Print `HURRYUP`',
  'This is called hurry-up.',
  'HURRY UP is a tool.',
  '"HURRYUP 10m"',
  '# Hurry Up specification'
])
  test(`reference is not invocation: ${reference.slice(0, 50)}`, () => assert.equal(read(reference).status !== 'inactive', false));
test('a command after a quoted reference stays inactive', () =>
  assert.equal(invocation('Explain "HURRYUP".\nPlease HURRY UP and fix it.'), false));
test('a directive inside a multiline double quote stays inactive', () => {
  const text = 'Summarize:\n"Hi team,\nHURRY UP, fix this within 10 minutes.\nThanks"';
  assert.equal(invocation(text), false);
  assert.equal(read(text).status, 'inactive');
});
for (const closing of ['    Thanks"', '# Thanks"', '> Thanks"'])
  test(`a multiline quote ending on a Markdown line stays inactive: ${closing}`, () => {
    const text = `Summarize:\n"Hi team,\nHURRY UP, fix this within 10 minutes.\n${closing}`;
    assert.equal(invocation(text), false);
    assert.equal(read(text).status, 'inactive');
  });
test('a leading quotation prevents a following directive', () => {
  assert.equal(read('"note" HURRY UP within 10 minutes').status, 'inactive');
});
test('an unclosed double quote masks only the rest of its line', () => {
  const text = 'Notes: "within 2 minutes\nHURRY UP, 10 minutes';
  const reading = read(text);
  assert.equal(reading.status, 'inactive');
  assert.deepEqual(reading.limits, {});
});
for (const [prompt, timeMs, triggerText] of [
  [
    'rec, note you nolonger have access to chatgpt pro. You are now Neon. Please use HURRY-UP 5 hours and hill climb on this using only your self as orchestrator and other Neon (ultra plan high or extra high)',
    18000000,
    'HURRY-UP'
  ],
  ['Please use HURRY-UP 5 hours', 18000000, 'HURRY-UP'],
  ['Use hurry up for 10 minutes', 600000, 'hurry up'],
  ['Now use hurry-up: 5 hours', 18000000, 'hurry-up'],
  ['Okay, please use hurry up, 5 hours', 18000000, 'hurry up'],
  ['rec, please use HURRY-UP 5 hours', 18000000, 'HURRY-UP'],
  ['You should use hurry up for 30 minutes', 1800000, 'hurry up'],
  ['You must use hurry-up 15m', 900000, 'hurry-up'],
  ["Use hurry up's config format. Please use HURRY-UP 5 hours.", 18000000, 'HURRY-UP'],
  ['Use hurry up 5 minutes to fix the config', 300000, 'hurry up'],
  ['Use hurry up in this thread for 5 hours', 18000000, 'hurry up'],
  ['Use hurry up in this session for 10 minutes', 600000, 'hurry up'],
  ['First run the tests; then use HURRY-UP 10 minutes.', 600000, 'HURRY-UP'],
  ['Use hurry up docs as a reference; use HURRY-UP 5 hours.', 18000000, 'HURRY-UP'],
  ['Plan: use HURRY-UP 5 hours.', 18000000, 'HURRY-UP'],
  ['First run tests; please use HURRY-UP 10m.', 600000, 'HURRY-UP'],
  ['Use Hurry Up 10m to answer this: why is CI red?', 600000, 'Hurry Up'],
  ['Please use HURRY UP to review the quota code within 10 minutes.', 600000, 'HURRY UP']
])
  test(`only a complete first-line directive can activate: ${prompt.slice(0, 55)}`, () => {
    assert.equal(read(prompt, { grammar: 'hurry-up-reading/8' }).status, 'inactive');
    if (['Please use HURRY-UP 5 hours', 'Use hurry up for 10 minutes'].includes(prompt))
      assert.deepEqual(interpret(prompt).limits, { timeMs });
    else assert.equal(read(prompt).status, 'inactive');
    const text = triggerText + ' ' + timeMs + 'ms\n' + prompt;
    const r = read(text);
    assert.equal(r.status, 'active');
    assert.deepEqual(r.limits, { timeMs });
    assert.deepEqual(r.questions, []);
    const [e] = r.evidence;
    assert.equal(text.slice(e.start, e.end), timeMs + 'ms');
  });
for (const nonInvocation of [
  'How do I use hurry up?',
  'How to use hurry-up',
  'To use hurry up, install it first.',
  'Can I use hurry up with Codex?',
  'Can you use hurry up on Windows?',
  'Could you use hurry up with Pi?',
  'Should we use hurry up?',
  'When should you use hurry up?',
  'Whether to use hurry up',
  'Explain how to use hurry up',
  'Does this repo use hurry up?',
  'We use hurry-up for limits',
  'I use hurry up daily',
  'They use hurry-up in CI',
  'If you use hurry up, it caps time',
  'If I ask later, please use Hurry Up 5 minutes.',
  'When you finish, please use hurry up 5 minutes.',
  'Unless I cancel, please use hurry-up 10m.',
  'In case it stalls, please use hurry up 5 minutes.',
  'Before you use hurry up, restart the CLI',
  "Don't use hurry up",
  "Please don't use hurry-up",
  'Do not use hurry up',
  'Never use hurry up',
  'No need to use hurry up',
  "Don't\nuse hurry up for five minutes.",
  "Don't\nhurry up for five minutes.",
  'Do not\n  use hurry-up for 10 minutes.',
  'Never\nhurry up for 5 minutes.',
  "First run tests; don't use HURRY-UP 10 minutes.",
  'Note: do not use hurry up 10 minutes.',
  'Please use hurry up docs as reference',
  "Use hurry up's config format",
  'Use hurry up config for this project',
  'Use hurry up repo as reference',
  'Use hurry up source as an example',
  'Use Hurry Up API docs for 5 minutes.',
  'Use hurry up as a label for 5 minutes.',
  'Use hurry up in a sentence.',
  'Use hurry up in the title for 5 minutes.',
  'Use hurry up?',
  'Please use hurry up?'
])
  test(`non-directive use-hurry-up stays inactive: ${nonInvocation.slice(0, 50)}`, () => {
    assert.equal(invocation(nonInvocation), false);
    assert.equal(read(nonInvocation).status, 'inactive');
  });
test('grammar 5: a grammar-4 inactive receipt for directive use-hurry-up keeps its fixed reading on redelivery', () => {
  const dir = privateTemp('hurryup-v5-');
  const store = new Store(join(dir, 'store')),
    runtime = new Runtime({ store, now: () => ({ wall: 1, mono: 1, boot: 'b' }) }),
    root = { host: 'x', turn: 't', agent: 'root' };
  const prompt = 'HURRY-UP 5h',
    receipt = runtime.prepare(root, prompt, { capabilities: { steer: true } });
  assert.equal(receipt.grammar, GRAMMAR_VERSION);
  assert.equal(receipt.reading.status, 'active');
  assert.deepEqual(receipt.reading.limits, { timeMs: 18000000 });
  const saved = store.read(root),
    old = { ...read('Ordinary work'), grammar: 'hurry-up-reading/4' };
  store.transaction(root, () => ({
    value: { ...saved, grammar: 'hurry-up-reading/4', request: null, state: null, reading: old, digest: hash(old) },
    result: null
  }));
  const resumed = runtime.prepare(root, prompt, { capabilities: { steer: true } });
  assert.equal(resumed.grammar, 'hurry-up-reading/4');
  assert.equal(resumed.reading.status, 'inactive');
});
test('selection alone never authorizes English prose, quota, currency or approximation cues', () => {
  for (const prompt of [
    'Keep it under five dollars.',
    'HURRYUP use 10% of my quota',
    'HURRYUP within half an hour',
    'Hurry up, spend under $1,000.25',
    'HURRY UP about 15 minutes, stop immediately'
  ])
    assert.equal(read(prompt, { explicit: true }).status, 'inactive');
  assert.deepEqual(interpret('HURRYUP 1h30m $3').rule, { any: ['time', 'cost'] });
  assert.equal(interpret('HURRYUP 1.5h').limits.timeMs, 5400000);
  assert.equal(interpret('HURRYUP 15m kill').mode, 'immediate');
});
test('invalid configuration or an omitted rule dimension fails closed', () => {
  for (const c of [{ typo: 1 }, { mode: 'hope' }, { intervalMs: 0 }, { thresholds: [0.8, 0.5] }, { wording: 'hurry!' }])
    assert.throws(() => config(c));
  const i = interpret('HURRYUP 10m $5');
  i.rule = { any: ['time'] };
  assert.throws(() => validateIntent(i));
});
test('exact models.dev pricing handles inclusive cache, thinking, and audio once', () => {
  assert.equal(estimate(price(), usage()).amount, usd(2));
  const u = usage('x', {
    tokens: tokens({ input: 1000, cache_read: 500, cache_write: 100, input_audio: 100, output: 300, reasoning: 100, output_audio: 50 }),
    semantics: { inputIncludesCache: true, outputIncludesReasoning: true, inputIncludesAudio: true, outputIncludesAudio: true }
  });
  assert.equal(estimate(price(), u).amount, usd('0.00415'));
});
test('missing or unpriced categories are unknown, not zero', () => {
  const u = usage();
  delete u.tokens.output;
  assert.throws(() => estimate(price(), u));
  assert.throws(() => snapshot(prices, 'other', 'model'));
  const c = structuredClone(prices);
  c.fixture.models.model.cost.search = 5;
  assert.throws(() => snapshot(c, 'fixture', 'model'));
});
// Review: models.dev lists router pick-a-model entries (orcarouter/auto) and subscription plans at $0. Accepted as a real price,
// every estimate was $0 and a cost limit never triggered, with no warning.
test('a listed $0 price is refused unless the model is named free or the pricing map names it on purpose', () => {
  const c = {
    orcarouter: {
      models: {
        'orcarouter/auto': { cost: { input: 0, output: 0 } },
        'orcarouter/free': { cost: { input: 0, output: 0 } },
        'deepseek/deepseek-v4-flash-free': { cost: { input: 0, output: 0 } },
        'x/cheap': { cost: { input: 0, output: 0.5 } }
      }
    },
    openrouter: { models: { 'vendor/model:free': { cost: { input: 0, output: 0 } }, 'vendor/freeform': { cost: { input: 0, output: 0 } } } }
  };
  assert.throws(
    () => snapshot(c, 'orcarouter', 'orcarouter/auto'),
    e => e.code === 'pricing-zero' && /\$0/.test(e.message)
  );
  assert.throws(
    () => snapshot(c, 'openrouter', 'vendor/freeform'),
    e => e.code === 'pricing-zero',
    'free must be the whole last part of the name'
  );
  for (const [p, m] of [
    ['orcarouter', 'orcarouter/free'],
    ['orcarouter', 'deepseek/deepseek-v4-flash-free'],
    ['openrouter', 'vendor/model:free'],
    ['orcarouter', 'x/cheap']
  ])
    assert.equal(snapshot(c, p, m).provider, p, m);
  assert.equal(
    snapshot(c, 'orcarouter', 'orcarouter/auto', undefined, { mapped: true }).prices.input,
    0,
    'an explicit pricing-map entry accepts $0'
  );
  const kept = snapshot(c, 'orcarouter', 'orcarouter/free');
  kept.model = 'auto';
  assert.equal(validatePrice(kept), kept, 'a price already taken is never re-judged mid-request');
});
test('retained price snapshots survive later catalog changes and select context tiers', () => {
  const p = price(),
    c = structuredClone(prices);
  c.fixture.models.model.cost.input = 200;
  assert.equal(estimate(p, usage()).amount, usd(2));
  assert.notEqual(p.catalogHash, snapshot(c, 'fixture', 'model').catalogHash);
  c.fixture.models.model.cost.context_over_200k = { input: 4, output: 12 };
  assert.equal(estimate(snapshot(c, 'fixture', 'model'), usage()).amount, usd(4));
});
test('usage reconciliation replaces prior estimates and counts cancelled billable attempts', () => {
  const l = {};
  observe(l, usage());
  observe(l, usage());
  assert.equal(total(l).amount, usd(2));
  observe(l, usage('a', { revision: 2, tokens: tokens({ input: 2000000 }), status: 'cancelled' }));
  observe(l, usage());
  assert.equal(total(l).amount, usd(4));
});
test('conflicting same-revision observations remain unknown until superseded', () => {
  const l = {};
  observe(l, usage());
  observe(l, usage('a', { tokens: tokens({ input: 2000000 }) }));
  assert.equal(total(l).known, false);
  observe(l, usage('a', { revision: 2 }));
  assert.equal(total(l).known, true);
});
test('a price found later for a same-revision observation recorded without one prices it; nothing else may change with it', () => {
  const unpriced = {};
  observe(unpriced, usage('a', { price: null }));
  assert.equal(total(unpriced).known, false);
  observe(unpriced, usage());
  assert.deepEqual([total(unpriced).known, total(unpriced).amount], [true, usd(2)]);
  const other = {};
  observe(other, usage('a', { price: null }));
  observe(other, usage('a', { tokens: tokens({ input: 2000000 }) }));
  assert.equal(total(other).known, false);
  const conflicted = {};
  observe(conflicted, usage('a', { price: null }));
  observe(conflicted, usage('a', { price: null, tokens: tokens({ input: 2000000 }) }));
  observe(conflicted, usage());
  assert.equal(total(conflicted).known, false);
  const repriced = {};
  observe(repriced, usage());
  observe(repriced, usage('a', { price: { ...price(), fetchedAt: '2026-09-22T00:00:00Z' } }));
  assert.equal(total(repriced).known, false);
  // Only native provider and model hashes, the same in both, let the provider and model change with the price (a mapped price).
  const native = { nativeProviderHash: 'n-provider', nativeModelHash: 'n-model' };
  const mapped = {};
  observe(mapped, usage('a', { price: null, provider: 'gateway', model: 'native', ...native }));
  observe(mapped, usage('a', native));
  assert.equal(total(mapped).known, true);
  const renamed = {};
  observe(renamed, usage('a', { price: null, model: 'two' }));
  observe(renamed, usage());
  assert.equal(total(renamed).known, false);
  const rehashed = {};
  observe(rehashed, usage('a', { price: null, nativeProviderHash: 'n-provider', nativeModelHash: 'two' }));
  observe(rehashed, usage('a', native));
  assert.equal(total(rehashed).known, false);
  const half = {};
  observe(half, usage('a', { price: null, model: 'two', nativeProviderHash: 'n-provider', nativeModelHash: null }));
  observe(half, usage('a', { nativeProviderHash: 'n-provider', nativeModelHash: null }));
  assert.equal(total(half).known, false);
});
test('explicit aggregate coverage prevents root/child double counting', () => {
  const l = {};
  observe(l, usage('child', { participant: 'child' }));
  observe(l, usage('aggregate', { covers: ['root-call', 'child'], tokens: tokens({ input: 3000000 }) }));
  assert.equal(total(l, ['root-call', 'child']).amount, usd(6));
  const separate = {};
  observe(separate, usage('parent'));
  observe(separate, usage('child', { participant: 'child' }));
  assert.equal(total(separate).amount, usd(4));
});
test('partial aggregate overlap and absent activity remain unknown', () => {
  const l = {};
  observe(l, usage('one', { covers: ['a', 'b'] }));
  observe(l, usage('two', { covers: ['b', 'c'] }));
  assert.equal(total(l).known, false);
  assert.equal(total({}, ['lost']).known, false);
});
test('quota never refreshes a task allowance when remaining quota increases or a window resets', () => {
  const q = quotaStart(
    { kind: 'fraction', value: 0.1, basis: 'remaining' },
    { attributable: true, accountHash: 'account', meter: 'm', unit: 'credit', window: 'w', remaining: 80, used: 20, revision: 1 }
  );
  assert.equal(q.allowance, 8);
  quotaUpdate(q, {
    attributable: true,
    accountHash: 'account',
    meter: 'm',
    unit: 'credit',
    window: 'w',
    used: 29,
    remaining: 200,
    revision: 2
  });
  assert.equal(q.used, 9);
  assert.equal(q.allowance, 8);
  quotaUpdate(q, { attributable: true, accountHash: 'account', meter: 'm', unit: 'credit', window: 'new', used: 0, revision: 3 });
  assert.equal(q.known, false);
  assert.throws(() => quotaStart({ kind: 'units', value: 1, unit: 'credit' }, { attributable: false }));
});
test('catalog streaming is bounded and redirects are not followed', async () => {
  let redirect;
  assert.deepEqual(
    await catalog({
      fetcher: async (_u, o) => {
        redirect = o.redirect;
        return new Response(JSON.stringify(prices));
      }
    }),
    prices
  );
  assert.equal(redirect, 'error');
  await assert.rejects(catalog({ maxBytes: 2, fetcher: async () => new Response('{}x') }));
});
test('exponential cadence gets more frequent and does not replay a stale backlog', () => {
  let s = session('HURRYUP 10m');
  const at = [300000, 450000, 525000, 562500, 581250];
  for (const [i, n] of at.entries()) {
    const r = reduce(s, event(`b${i}`, n));
    assert.equal(r.messages.length, 1);
    s = r.state;
  }
  assert.ok(at[4] - at[3] < at[3] - at[2]);
  assert.equal(reduce(session('HURRYUP 10m'), event('late', 595000)).messages.length, 1);
});
test('post-limit reminders repeat at later boundaries but not on duplicate delivery', () => {
  let r = reduce(session('HURRYUP 1m'), event('one', 60000));
  assert.equal(r.messages.length, 1);
  r = reduce(r.state, event('one', 90000));
  assert.equal(r.messages.length, 0);
  assert.equal(r.duplicate, true);
  r = reduce(r.state, event('two', 100000));
  assert.match(r.messages[0].text, /reached or exceeded/);
  assert.throws(() => reduce(r.state, event('two', 100001, { work: 'delegate' })));
});
test('clock rollback never extends elapsed time; reboot does not reset it', () => {
  let r = reduce(session(), event('a', 5000));
  r = reduce(r.state, event('b', 10000, { clock: { ...clock(10000), wall: 0 } }));
  assert.equal(r.state.elapsed, 10000);
  assert.throws(() => reduce(r.state, event('c', 11000, { clock: { ...clock(11000), boot: 'other' } })));
});
test('combined expiration identifies every requested exceeded dimension', () => {
  let r = reduce(session(), event('usage', 1, { type: 'usage', observation: usage('a', { tokens: tokens({ input: 4000000 }) }) }));
  r = reduce(r.state, event('late', 900000));
  assert.match(r.messages[0].text, /time limit.*estimated.*cost limit/);
});
test('all logic is not flattened into any', () => {
  let r = reduce(
    session(undefined, { intent: { ...interpret('HURRYUP 10m $5'), rule: { all: ['time', 'cost'] } } }),
    event('time', 700000)
  );
  assert.equal(r.state.triggered, false);
  r = reduce(r.state, event('usage', 700001, { type: 'usage', observation: usage('a', { tokens: tokens({ input: 3000000 }) }) }));
  assert.equal(r.state.triggered, true);
});
test('root and late child share the clock and get direct, repeated, role-specific instructions', () => {
  let r = reduce(session('HURRYUP 1m'), event('attach', 50000, { type: 'attach', child: 'child', parent: 'root' }));
  for (const [agent, n] of [
    ['root', 60000],
    ['child', 61000],
    ['root', 62000],
    ['child', 63000]
  ]) {
    r = reduce(r.state, event(`${agent}${n}`, n, { agent }));
    assert.equal(r.messages.length, 1);
    assert.equal(r.messages[0].agent, agent);
    assert.match(r.messages[0].text, agent === 'child' ? /orchestrator/ : /Children receive their own/);
  }
  assert.equal(r.state.start.wall, clock(0).wall);
});
test('an already-observed child after expiry is attached without granting fresh time', () => {
  let r = reduce(session('HURRYUP 1m'), event('attach', 70000, { type: 'attach', observed: true, child: 'late', parent: 'root' }));
  r = reduce(r.state, event('child', 71000, { agent: 'late' }));
  assert.match(r.messages[0].text, /reached or exceeded/);
  assert.equal(r.state.triggered, true);
  assert.equal(r.state.start.wall, clock(0).wall);
});
test('untrusted attachment and unknown cost prevent new delegation', () => {
  assert.throws(() => reduce(session(), event('a', 1, { type: 'attach', child: 'child', parent: 'stranger' })));
  assert.throws(() => reduce(session(), event('a', 1, { agent: 'stranger' })));
  const s = session(undefined, { price: null });
  assert.equal(reduce(s, event('first', 0)).allow, false);
  assert.throws(() => reduce(s, event('child', 0, { type: 'attach', child: 'child', parent: 'root' })));
});
test('immediate mode requests only root and attached children and requires individual confirmation', () => {
  let r = reduce(session('HURRYUP 1m kill'), event('attach', 1, { type: 'attach', child: 'child', parent: 'root' }));
  r = reduce(r.state, event('limit', 60000));
  assert.deepEqual(r.stops.sort(), ['child', 'root']);
  r = reduce(r.state, event('confirm', 60001, { type: 'stop-result', epoch: 0, controlGeneration: 1, confirmed: true }));
  assert.equal(r.state.people.root.active, false);
  assert.equal(r.state.people.child.active, true);
  r = reduce(
    r.state,
    event('unconfirmed', 60002, { agent: 'child', type: 'stop-result', epoch: 0, controlGeneration: 1, confirmed: false })
  );
  assert.notEqual(r.state.people.child.stop, 'confirmed');
});
test('stop-now closes expansion but permits close/report; finish permits current useful work', () => {
  assert.equal(reduce(session('HURRYUP 1m stop'), event('work', 60000)).allow, false);
  assert.equal(reduce(session('HURRYUP 1m stop'), event('report', 60000, { work: 'report' })).allow, true);
  assert.equal(reduce(session('HURRYUP 1m nudge'), event('work', 60000)).allow, true);
  assert.equal(reduce(session('HURRYUP 1m'), event('delegate', 60000, { work: 'delegate' })).allow, false);
});
test('stop-now after the limit still lets the agent make the request that reports, until it keeps trying task tools', () => {
  // On hosts whose model requests are boundaries (Pi, OpenCode), denying every post-limit model request
  // left no way to reply: stop-now ('stop and report') behaved like an unconfirmed kill.
  let r = reduce(session('HURRYUP 1m stop'), event('model-1', 60000, { work: 'model' }));
  assert.equal(r.allow, true, 'the report request is allowed');
  for (const n of [1, 2, 3, 4]) {
    r = reduce(r.state, event(`tool-${n}`, 60000 + n, { work: 'task' }));
    assert.equal(r.allow, false, 'task tools stay denied');
  }
  assert.equal(reduce(r.state, event('model-1b', 60008, { work: 'model' })).allow, true, 'still reporting after four refusals');
  r = reduce(r.state, event('tool-5', 60009, { work: 'task' }));
  assert.equal(
    reduce(r.state, event('model-2', 60010, { work: 'model' })).allow,
    false,
    'after five refused task tools the agent is not reporting: no more requests'
  );
  assert.equal(reduce(session('HURRYUP 1m stop'), event('delegate', 60000, { work: 'delegate' })).allow, false);
  assert.equal(reduce(session('HURRYUP 1m kill'), event('model', 60000, { work: 'model' })).allow, false, 'immediate still denies');
});
test('stop-now report requests are capped per participant, whatever the agent does in between', () => {
  // Review: an agent that only calls hurryup_status after the limit (status -> model -> status ...) was never cut off.
  let r = { state: session('HURRYUP 1m stop') };
  for (const n of [1, 2, 3]) {
    r = reduce(r.state, event(`model-${n}`, 60000 + n * 10, { work: 'model' }));
    assert.equal(r.allow, true, `report request ${n}`);
    r = reduce(r.state, event(`admit-${n}`, 60001 + n * 10, { work: 'model', remind: false, secondary: true }));
    assert.equal(r.allow, true, `its secondary admission ${n}`);
    r = reduce(r.state, event(`status-${n}`, 60002 + n * 10, { work: 'status' }));
    assert.equal(r.allow, true, 'status reads are allowed');
  }
  assert.equal(reduce(r.state, event('model-4', 60100, { work: 'model' })).allow, false, 'a fourth post-limit request is refused');
  // One refused delegation attempt counts once, however many boundaries the host checks it at (tool, prompt, admit).
  let d = { state: session('HURRYUP 1m stop') };
  for (const n of [1, 2, 3, 4]) {
    for (const id of ['pre', 'child-prompt', 'child-admit'])
      d = reduce(d.state, event(`${id}-${n}`, 60000 + n * 10, { work: 'delegate', ...(id === 'pre' ? {} : { secondary: true }) }));
  }
  assert.equal(reduce(d.state, event('model', 60100, { work: 'model' })).allow, true, 'four refused attempts: still reporting');
});
test('stop-now: a step admitted just before the limit keeps its request, which counts as the first report request', () => {
  // An orchestrator in stop-and-report mode: the limit fell between a step's admission and its request's
  // secondary admission; refusing that request ended the turn with no report.
  let r = reduce(session('HURRYUP 1m stop'), event('step-1', 59990, { work: 'model' }));
  assert.equal(r.allow, true);
  r = reduce(r.state, event('admit-1', 60001, { work: 'model', remind: false, secondary: true }));
  assert.equal(r.allow, true, 'the request of a pre-limit step');
  r = reduce(r.state, event('admit-1-retry', 60002, { work: 'model', remind: false, secondary: true }));
  assert.equal(r.allow, true, 'its retry');
  for (const n of [2, 3]) {
    r = reduce(r.state, event(`step-${n}`, 60000 + n * 10, { work: 'model' }));
    assert.equal(r.allow, true, `report request ${n}`);
  }
  assert.equal(reduce(r.state, event('step-4', 60100, { work: 'model' })).allow, false, 'still capped at three report requests');
});
test('unknown quota blocks early and unrequested dimensions do not appear in normal reports', () => {
  assert.equal(
    reduce(
      session(undefined, {
        intent: {
          ...interpret('HURRYUP 10m'),
          grammar: 'hurry-up-reading/7',
          limits: { quota: { kind: 'fraction', basis: 'remaining', value: 0.1 } },
          rule: { any: ['quota'] },
          strictness: { quota: 'nominal' },
          evidence: [{ dimension: 'quota', start: 0, end: 3, text: '10%' }],
          request: '10% of remaining quota'
        }
      }),
      event('first', 0)
    ).allow,
    false
  );
  const r = reduce(session('HURRYUP 1m'), event('late', 120000));
  assert.match(report(r.state), /Over time: 1m/);
  assert.doesNotMatch(report(r.state), /cost|quota|test|subagent/i);
});
test('late child usage survives root finishing and is provisional while a child remains active', () => {
  let r = reduce(session(), event('attach', 0, { type: 'attach', child: 'child', parent: 'root' }));
  r = reduce(r.state, event('end', 1, { type: 'finish', epoch: 0, controlGeneration: 0 }));
  r = reduce(r.state, event('usage', 2, { agent: 'child', type: 'usage', observation: usage('a', { participant: 'child' }) }));
  assert.match(report(r.state), /\$2.00.*still settling/);
});
test('in-flight usage stays visibly pending without aborting an indivisible request', () => {
  let r = reduce(session(), event('expected', 1, { type: 'expect', activity: 'request', pending: true }));
  r = reduce(r.state, event('timer', 300001, { work: 'tick' }));
  assert.equal(r.allow, true);
  assert.match(r.messages[0].text, /still settling/);
  assert.equal(reduce(r.state, event('new', 300002, { work: 'model' })).allow, false, 'no second request while the own request settles');
  // Tools the in-flight request produced, another participant's requests and delegation judged on the settled subtotal proceed.
  assert.equal(reduce(r.state, event('tool', 300002, { work: 'task' })).allow, true);
  const c = reduce(r.state, event('attach', 300002, { type: 'attach', child: 'child', parent: 'root', observed: true })).state;
  assert.equal(reduce(c, event('child-model', 300003, { agent: 'child', work: 'model' })).allow, true);
  assert.equal(reduce(r.state, event('delegate', 300002, { work: 'delegate' })).allow, true);
  assert.equal(reduce(r.state, event('late-delegate', 540000, { work: 'delegate' })).policy.admissionReason, 'delegation-cutoff');
  // Unknown (not in flight) cost still blocks every billable step.
  const u = reduce(session(), event('missing', 1, { type: 'expect', activity: 'lost', pending: false })).state;
  for (const work of ['task', 'model', 'delegate']) assert.equal(reduce(u, event(work, 2, { work })).allow, false, work);
});
test('provisional failed usage blocks a new request rather than quietly undercounting', () => {
  const r = reduce(session(), event('failed', 1, { type: 'usage', observation: usage('a', { final: false }) }));
  assert.equal(reduce(r.state, event('next', 2, { work: 'report' })).allow, false);
});
test('known subtotal exceeding cost triggers even while other usage is unknown', () => {
  let r = reduce(session(), event('cost', 1, { type: 'usage', observation: usage('a', { tokens: tokens({ input: 3000000 }) }) }));
  r = reduce(r.state, event('missing', 2, { type: 'expect', activity: 'unknown' }));
  r = reduce(r.state, event('next', 3));
  assert.equal(r.state.triggered, true);
  assert.match(r.messages[0].text, /reached or exceeded.*cost limit/);
});
test('invalid persisted state cannot be rebuilt into a fresh allowance', () => {
  const s = session();
  s.elapsed = -1;
  assert.throws(() => reduce(s, event('b', 0)));
});
test('canonical encoding has deterministic undefined handling', () =>
  assert.equal(canonical({ b: [undefined, 1], z: undefined, a: true }), '{"a":true,"b":[null,1]}'));

test('remind:false boundaries keep allow and policy but emit no reminder and consume no stage', () => {
  const s = session('HURRYUP 10m');
  // Default behavior is unchanged: the first 50% boundary reminds and consumes that stage.
  const normal = reduce(s, event('n', 300000));
  assert.equal(normal.messages.length, 1);
  assert.equal(normal.policy.reminderDue, true);
  const quiet = reduce(s, event('q', 300000, { remind: false }));
  assert.deepEqual(quiet.messages, []);
  assert.equal(quiet.policy.reminderDue, false);
  assert.equal(quiet.allow, normal.allow);
  const strip = p => ({
    ...p,
    reminderDue: undefined,
    dimensions: Object.fromEntries(Object.entries(p.dimensions).map(([k, d]) => [k, { ...d, due: undefined }]))
  });
  assert.deepEqual(strip(quiet.policy), strip(normal.policy));
  assert.equal(quiet.policy.dimensions.time.due, false, 'a quiet boundary records no due reminder stage');
  assert.equal(normal.policy.dimensions.time.due, true);
  assert.deepEqual(quiet.state.people.root.stages, s.people.root.stages, 'no reminder stage is consumed');
  // The next reminding boundary delivers the due stage exactly once.
  const next = reduce(quiet.state, event('n2', 300001));
  assert.equal(next.messages.length, 1);
  assert.equal(reduce(next.state, event('n3', 300002)).messages.length, 0);
  // Replay is deterministic and the option is part of the event identity.
  const replay = reduce(quiet.state, event('q', 300000, { remind: false }));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.allow, quiet.allow);
  assert.deepEqual(replay.messages, []);
  assert.throws(() => reduce(quiet.state, event('q', 300000)), /different contents/);
});
test('remind:false still denies post-limit delegation and unsupported work exactly like a reminding boundary', () => {
  const over = reduce(session('HURRYUP 1m'), event('t', 60000)).state;
  for (const work of ['delegate', 'work']) {
    const a = reduce(over, event('a-' + work, 70000, { work })),
      b = reduce(over, event('b-' + work, 70000, { work, remind: false }));
    assert.equal(b.allow, a.allow);
    assert.equal(b.policy.admissionReason, a.policy.admissionReason);
    assert.deepEqual(b.messages, []);
    assert.ok(a.messages.length >= 1);
    assert.deepEqual(b.problems, a.problems);
  }
  assert.equal(reduce(over, event('d', 70000, { work: 'delegate', remind: false })).allow, false);
  const single = session('HURRYUP 10m', { capabilities: { steer: true, usage: true, children: false, stop: true } });
  const denied = reduce(single, event('c', 1000, { work: 'delegate', remind: false }));
  assert.equal(denied.allow, false);
  assert.deepEqual(denied.messages, []);
  assert.equal(reduce(single, event('c2', 1000, { work: 'delegate' })).allow, false);
  // A policy-only refusal can render exactly the text a reminding boundary would have queued, without an effect.
  assert.equal(
    reminder(denied.state, denied.state.people.root, denied.values, denied.problems),
    reduce(single, event('c2', 1000, { work: 'delegate' })).messages[0].text
  );
  assert.match(denied.problems.join(' '), /Do not start delegation/);
  for (const bad of [{ remind: true }, { remind: 'no' }, { type: 'finish', remind: false }])
    assert.throws(() => reduce(single, event('bad', 1000, bad)), /remind:false/);
});

test('approximate estimates are labeled, counted toward cost limits, and replaced by exact native usage', () => {
  const ledger = {};
  assert.throws(() => observe({}, usage('x', { revision: 1, basis: 'approximate', source: 'size-proxy' })), /revision 0/);
  assert.throws(() => observe({}, usage('x', { revision: 0, basis: 'approximate' })), /declared source/);
  assert.throws(() => observe({}, usage('x', { basis: 'guess' })), /Unknown usage basis/);
  observe(ledger, usage('exact', { tokens: tokens({ input: 1000000 }) }));
  observe(ledger, usage('missing', { revision: 0, basis: 'approximate', source: 'size-proxy', tokens: tokens({ input: 500000 }) }));
  let t = total(ledger, ['exact', 'missing']);
  assert.equal(t.known, true);
  assert.equal(t.approximate, true);
  assert.equal(t.amount, '3000000000');
  assert.equal(t.approximateAmount, '1000000000');
  observe(ledger, usage('missing', { tokens: tokens({ input: 250000 }) }));
  t = total(ledger, ['exact', 'missing']);
  assert.equal(t.approximate, false);
  assert.equal(t.amount, '2500000000');
  assert.equal(t.approximateAmount, '0');
  // A later approximation never replaces exact usage; an uncovered expectation stays unknown.
  observe(ledger, usage('missing', { revision: 0, basis: 'approximate', source: 'size-proxy', tokens: tokens({ input: 9000000 }) }));
  assert.equal(total(ledger, ['exact', 'missing']).amount, '2500000000');
  assert.equal(total(ledger, ['exact', 'missing', 'absent']).known, false);
});
test('cost limits use exact plus approximate totals with labeled guidance instead of refusing', () => {
  let r = reduce(session('HURRYUP 10m $5'), event('e', 1, { type: 'expect', activity: 'a', pending: true }));
  r = reduce(
    r.state,
    event('u', 2, {
      type: 'usage',
      observation: usage('a', { revision: 0, basis: 'approximate', source: 'host-counts', tokens: tokens({ input: 1000000 }) })
    })
  );
  const next = reduce(r.state, event('work', 3, { work: 'task' }));
  assert.equal(next.allow, true);
  assert.equal(next.policy.dimensions.cost.approximate, true);
  assert.equal(next.policy.dimensions.cost.unknown, false);
  assert.match(report(next.state), /Estimated API cost: approximately \$2\.00 of \$5\.00 \(approximate estimates \$2\.00; not a bill\)/);
  const over = reduce(
    next.state,
    event('u2', 4, {
      type: 'usage',
      observation: usage('b', { revision: 0, basis: 'approximate', source: 'size-proxy', tokens: tokens({ input: 2000000 }) })
    })
  );
  const denied = reduce(over.state, event('late', 5, { work: 'task' }));
  assert.equal(denied.state.triggered, true);
  assert.match(
    denied.messages[0].text,
    /approximately \$6\.00 of the estimated \$5\.00 cost limit \(includes approximate estimates, not a bill\)/
  );
  // Missing usage with no estimate still refuses more billable work.
  const missing = reduce(session('HURRYUP 10m $5'), event('m', 1, { type: 'expect', activity: 'gone', pending: false }));
  assert.equal(reduce(missing.state, event('w', 2, { work: 'task' })).allow, false);
});
test("a cost budget committed before the host records its model is priced by the root's first priced usage", () => {
  let s = session('HURRYUP 10m $5', { price: null });
  assert.ok(s.issues.some(x => /Estimated-cost control is unavailable/.test(x)));
  assert.equal(reduce(s, event('before', 1, { work: 'task' })).allow, false, 'unpriced cost still blocks work');
  assert.equal(
    reduce(s, { id: 'unpriced', agent: 'root', type: 'usage', clock: clock(2), observation: usage('x', { price: null }) }).state.price,
    null,
    'an unpriced observation does not establish a price'
  );
  s = reduce(s, {
    id: 'usage',
    agent: 'root',
    type: 'usage',
    clock: clock(3),
    observation: usage('a', { tokens: tokens({ input: 1000 }) })
  }).state;
  assert.deepEqual(s.price, price());
  assert.deepEqual(s.issues, []);
  const r = reduce(s, event('after', 4, { work: 'task' }));
  assert.equal(r.allow, true);
  assert.equal(r.policy.dimensions.cost.unknown, false);
});
test('a wall-clock step is not a restart: macOS boottime and Windows boot ticks that moved by milliseconds name the same boot', () => {
  // Live round 12: macOS timed stepped the clock by -59 ms (settimeofday), the kernel rewrote
  // kern.boottime's usec, and every later event of the task failed with clock-changed.
  const before = '{ sec = 1788226993, usec = 280729 } Tue Sep  1 03:43:13 2026',
    after = '{ sec = 1788226993, usec = 221654 } Tue Sep  1 03:43:13 2026',
    carry = '{ sec = 1788226992, usec = 999990 } Tue Sep  1 03:43:12 2026';
  assert.equal(sameBoot(before, after), true);
  assert.equal(sameBoot(before, carry), true, 'a step across a whole second');
  assert.equal(sameBoot(before, '{ sec = 1788230593, usec = 280729 } Tue Sep  1 04:43:13 2026'), false, 'a restart an hour later');
  assert.equal(sameBoot('638950000000000000', '638950000000500000'), true);
  assert.equal(sameBoot('638950000000000000', '638950036000000000'), false);
  assert.equal(sameBoot('9f1c-boot-id', '9f1c-boot-id'), true);
  assert.equal(sameBoot('9f1c-boot-id', '0a2d-boot-id'), false, 'Linux boot_id and other forms must be equal');
  assert.equal(sameBoot(before, '638950000000000000'), false);
  assert.equal(sameBoot(undefined, before), false);
  const at = (n, boot) => ({ ...clock(n), boot }),
    s = start({
      root: { host: 'fixture', turn: 'turn', agent: 'root' },
      intent: interpret('HURRYUP 10m'),
      clock: at(0, before),
      capabilities: { steer: true, usage: true, children: true, stop: true },
      price: null
    });
  let r = reduce(s, event('a', 5000, { clock: at(5000, before) }));
  r = reduce(r.state, event('b', 6000, { clock: at(6000, after) }));
  assert.equal(r.allow, true);
  assert.equal(r.state.clock.boot, after);
  assert.throws(
    () => reduce(r.state, event('c', 7000, { clock: at(7000, '{ sec = 1788230593, usec = 280729 } Tue Sep  1 04:43:13 2026') })),
    e => e.code === 'clock-changed'
  );
});
test('a host that clips its only channel gets reminders of whole sentences within its limit (Grok Build: 256)', () => {
  const v = { time: { exceeded: true, label: '6s of the 5s time limit' } },
    base = { intent: { questions: [], mode: 'stop-now' }, triggered: true, config: config({}) };
  const full = reminder({ ...base, capabilities: {} }, { role: 'orchestrator' }, v, []),
    fitted = reminder({ ...base, capabilities: { reminderChars: 256 } }, { role: 'orchestrator' }, v, []);
  assert.ok(full.length > 256);
  assert.ok(fitted.length <= 256);
  assert.match(
    fitted,
    /Stop now\. Start no task work: close your helpers and reply with a short report of what you did and what remains\.$/
  );
  assert.equal(
    reminder({ ...base, capabilities: { reminderChars: 256 } }, { role: 'root' }, v, []),
    reminder({ ...base, capabilities: {} }, { role: 'root' }, v, []),
    'a text that fits is unchanged'
  );
  const s = session('HURRYUP 10m');
  assert.equal(s.capabilities.reminderChars, undefined);
});
test("a clipped refusal keeps a refused delegation's reason whole and fits the reminder before it in whole sentences", () => {
  const refusal = (text, admissionReason, maxChars) =>
    Controller.prototype.refusal.call({}, { agent: 'root' }, { messages: [{ text }], policy: { admissionReason } }, undefined, {
      maxChars
    });
  const long =
    'HURRYUP: reached or exceeded: 6s of the 5s time limit. Stop now. Start no task work: close your helpers and reply with a short report of what you did and what remains.';
  const refused = 'Delegation is refused after the limit; do not start new delegation.';
  assert.equal(refusal(long, 'delegation-post-limit'), `${long} ${refused}`, 'unclipped hosts get both');
  assert.equal(refusal(long, 'delegation-post-limit', 256), `${long} ${refused}`, 'both fit');
  const fitted = refusal(long, 'delegation-post-limit', 200);
  assert.ok(fitted.length <= 200);
  assert.equal(fitted, `HURRYUP: reached or exceeded: 6s of the 5s time limit. Stop now. ${refused}`);
  assert.equal(refusal('HURRYUP: x'.repeat(40), 'delegation-post-limit', 256), refused, 'no whole sentence fits: the reason alone');
  assert.equal(refusal(long, 'limit-reached', 100), 'HURRYUP: reached or exceeded: 6s of the 5s time limit. Stop now.');
  assert.equal(
    Controller.prototype.refusal.call({}, { agent: 'root' }, { messages: [], policy: { admissionReason: 'participant-inactive' } }),
    'HURRYUP: This agent has already finished its Hurry Up work. Stop additional task work.'
  );
  assert.equal(fitSentences('One. Two.', undefined), 'One. Two.');
  assert.equal(fitSentences('abcdefghij', 5), 'abcd\u2026');
});
test('only proof is a restart: a moved macOS or Windows boot identity needs an uptime that went backwards', () => {
  const mac = '{ sec = 1788226993, usec = 280729 } Tue Sep  1 03:43:13 2026',
    macLater = '{ sec = 1788227083, usec = 280729 } Tue Sep  1 03:44:43 2026';
  const win = '638950000000000000',
    winLater = '638950000900000000'; // 90 s later
  assert.equal(restarted({ boot: mac, mono: 7200000 }, { boot: macLater, mono: 7500000 }), false, 'a 90 s clock correction');
  assert.equal(restarted({ boot: win, mono: 7200000 }, { boot: winLater, mono: 7500000 }), false, 'a 90 s clock correction');
  assert.equal(restarted({ boot: win, mono: 7200000 }, { boot: '639950000000000000', mono: 7500000 }), false, 'even a correction of years');
  assert.equal(restarted({ boot: win }, { boot: winLater, mono: 60000 }), false, 'no recorded uptime: uncertain');
  assert.equal(restarted({ boot: win, mono: 7200000 }, { boot: winLater, mono: 7195000 }), false, 'within the uptime slack');
  assert.equal(restarted({ boot: win, mono: 7200000 }, { boot: winLater, mono: 60000 }), true, 'the uptime went backwards');
  assert.equal(restarted({ boot: mac, mono: 7200000 }, { boot: macLater, mono: 60000 }), true);
  assert.equal(restarted({ boot: win, mono: 7200000 }, { boot: win, mono: 60000 }), false, 'the same boot identity is never a restart');
  assert.equal(restarted({ boot: '9f1c-boot-id', mono: 1 }, { boot: '0a2d-boot-id', mono: 99 }), true, 'two different Linux boot_ids');
  assert.equal(restarted({ boot: '9f1c-boot-id', mono: 1 }, { boot: win, mono: 99 }), false, 'mixed forms: uncertain');
  assert.equal(restarted(undefined, { boot: win, mono: 1 }), false);
});

const root = { host: 'fixture', agent: 'root', turn: 'request' },
  capabilities = { steer: true, children: true, stop: true, usage: true },
  prompt = 'PERSIST 1m';
const floorSession = (options = {}, text = prompt, mode = 'finish') =>
  session(text, { options, intent: interpret(text, { explicit: true, mode }) });
const step = (id, ms, type = 'boundary', extra = {}) => event(id, ms, { type, ...extra });
const runtime = () => new Runtime({ store: new Store(join(privateTemp('hurryup-v2-'), 'store')), now: () => clock(0) });
const invalid = { code: 'config' };

test('missing files yield clean user defaults and usable core options', () => {
  const homeDir = privateTemp('hurryup-config-');
  const loaded = loadUserConfig({ homeDir, projectDir: homeDir, env: {} });
  assert.deepEqual(loaded, USER_DEFAULTS);
  assert.deepEqual(loaded, { wrapUpReservePct: 10, defaultCap: null, disabledPaths: [], loopGuard: { enabled: true, sameErrorLimit: 4 } });
  assert.deepEqual(config(toCoreOptions(loaded)), config());
});
test('disabledPaths accepts only absolute or home paths and freezes a copy', () => {
  const disabledPaths = [privateTemp('config-'), '~', '~/code', '~\\code'];
  const user = validateUserConfig({ disabledPaths });
  assert.deepEqual(user.disabledPaths, disabledPaths);
  assert.notEqual(user.disabledPaths, disabledPaths);
  assert.ok(Object.isFrozen(user.disabledPaths) && Object.isFrozen(USER_DEFAULTS.disabledPaths));
  for (const value of [null, '~', {}, [null], [5], [''], [' '], ['repo'], ['~other'], ['~/bad\0path']])
    assert.throws(() => validateUserConfig({ disabledPaths: value }), invalid);
});
test('project settings preserve user exclusions and reject activation switches', () => {
  const homeDir = privateTemp('config-'),
    project = join(homeDir, '.hurry-up.json'),
    options = { homeDir, projectDir: homeDir, env: {} };
  mkdirSync(join(homeDir, '.hurry-up'));
  writeFileSync(join(homeDir, '.hurry-up', 'config.json'), '{"disabledPaths":["~/code"]}');
  writeFileSync(project, '{"wrapUpReservePct":15}');
  assert.deepEqual(loadUserConfig(options).disabledPaths, ['~/code']);
  for (const raw of [{ disabledPaths: [] }, { enabled: false }]) {
    writeFileSync(project, JSON.stringify(raw));
    assert.throws(() => loadUserConfig(options), invalid);
  }
});
test('canonicalPath keeps the whole relative path when no component exists', () => {
  for (const path of ['missing-a', 'missing-b', join('missing-first', 'leaf')])
    assert.equal(canonicalPath(path), join(realpathSync.native('.'), path));
});
test('canonicalPath removes trailing separators from a missing tail under a linked ancestor', () => {
  const root = privateTemp('config-'),
    real = join(root, 'existing'),
    link = join(root, 'alias');
  mkdirSync(real);
  symlinkSync(real, link, 'junction');
  const missing = join(link, 'missing', 'nested');
  assert.equal(canonicalPath(missing), join(realpathSync.native(real), 'missing', 'nested'));
  assert.equal(canonicalPath(missing + sep), canonicalPath(missing));
});
test('disabled paths resolve home, separators and symlinks up to the first missing directory', () => {
  const homeDir = privateTemp('config-'),
    repo = join(homeDir, 'repo'),
    alias = join(homeDir, 'link');
  mkdirSync(repo);
  symlinkSync(repo, alias, 'junction');
  for (const path of ['~', '~/repo/', '~\\repo', repo + '/child/..', alias]) {
    assert.equal(isPathDisabled([repo], [path], { homeDir }), true, path);
    assert.equal(isPathDisabled([join(repo, '..subdir')], [path], { homeDir }), true, path);
  }
  assert.equal(isPathDisabled([repo + '-other'], [repo]), false);
  assert.equal(isPathDisabled([homeDir], [repo]), false);
  assert.equal(isPathDisabled([join(alias, 'new', 'sub')], [join(repo, 'new')]), true);
  assert.equal(isPathDisabled([join(repo, 'new')], [join(alias, 'new')]), true);
});
test('disabled paths preserve literal backslashes in POSIX directory names', { skip: process.platform === 'win32' }, () => {
  const homeDir = privateTemp('config-'),
    repo = join(homeDir, 'repo'),
    child = join(repo, '..\\child');
  mkdirSync(child, { recursive: true });
  assert.equal(isPathDisabled([child], [repo]), true);
  assert.equal(isPathDisabled([child], ['~/repo/..\\child'], { homeDir }), true);
  assert.equal(isPathDisabled([join(homeDir, 'child')], ['~/repo/..\\child'], { homeDir }), false);
});
test('a linked worktree inherits the main checkout and common Git directory exclusions only in that direction', () => {
  const homeDir = privateTemp('worktrees-'),
    repo = join(homeDir, 'repo'),
    common = join(repo, '.git'),
    gitDir = join(common, 'worktrees', 'topic'),
    worktree = join(homeDir, 'topic'),
    cwd = join(worktree, 'src');
  mkdirSync(gitDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(worktree, '.git'), 'gitdir: ../repo/.git/worktrees/topic\n');
  writeFileSync(join(gitDir, 'commondir'), '../..\n');
  assert.equal(isPathDisabled([cwd], [repo]), true);
  assert.equal(isPathDisabled([cwd], [common]), true);
  assert.equal(isPathDisabled([repo], [worktree]), false);
  const deep = join(cwd, 'd/'.repeat(33));
  mkdirSync(deep, { recursive: true });
  assert.equal(isPathDisabled([deep], [repo]), true);
  writeFileSync(join(gitDir, 'commondir'), '../..' + ' '.repeat(4096));
  assert.equal(isPathDisabled([cwd], [repo]), false);
  writeFileSync(join(gitDir, 'commondir'), common);
  writeFileSync(join(worktree, '.git'), 'gitdir: ' + gitDir + ' '.repeat(4096));
  assert.equal(isPathDisabled([cwd], [repo]), false);
});
test('project overrides merge nested user settings and can switch the cap off', () => {
  const homeDir = privateTemp('hurryup-config-'),
    dir = join(homeDir, '.hurry-up'),
    project = join(homeDir, '.hurry-up.json');
  mkdirSync(dir);
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ wrapUpReservePct: 20, defaultCap: { timeMs: 5000, mode: 'kill' }, loopGuard: { sameErrorLimit: 7 } })
  );
  assert.equal(loadUserConfig({ homeDir, env: {} }).wrapUpReservePct, 20);
  writeFileSync(project, JSON.stringify({ wrapUpReservePct: 12.5, defaultCap: { mode: 'nudge' }, loopGuard: { enabled: false } }));
  const opts = { homeDir: join(homeDir, 'other'), projectDir: homeDir, env: { HURRY_UP_CONFIG_HOME: dir } };
  const merged = loadUserConfig(opts);
  assert.deepEqual(merged.defaultCap, { timeMs: 5000, mode: 'nudge' });
  assert.deepEqual(toCoreOptions(merged), { wrapUpReserveFraction: 0.125, loopGuard: { enabled: false, sameErrorLimit: 7 } });
  writeFileSync(project, '{"defaultCap": null}');
  assert.equal(loadUserConfig(opts).defaultCap, null);
  writeFileSync(project, '{bad');
  assert.throws(() => loadUserConfig(opts), invalid);
});
test('bad user and engine settings fail with structured configuration errors', () => {
  for (const raw of [
    null,
    [],
    { oops: 1 },
    { wrapUpReservePct: -1 },
    { wrapUpReservePct: 51 },
    { wrapUpReservePct: NaN },
    ...[
      {},
      { timeMs: 0 },
      { timeMs: 1.1 },
      { cost: -1 },
      { cost: 0.0000000001 },
      { timeMs: 10, mode: 'other' },
      { cost: 1, alwaysOn: 1 },
      { cost: 1, persistent: 'yes' }
    ].map(defaultCap => ({ defaultCap }))
  ])
    assert.throws(() => validateUserConfig(raw), invalid);
  for (const loopGuard of [null, { enabled: 1 }, { sameErrorLimit: 1 }, { sameErrorLimit: 21 }, { sameErrorLimit: 2.5 }, { extra: 0 }]) {
    assert.throws(() => validateUserConfig({ loopGuard }), invalid);
    assert.throws(() => config({ loopGuard }), invalid);
  }
  for (const wrapUpReserveFraction of [-1, 0.51, Infinity, '0.1']) assert.throws(() => config({ wrapUpReserveFraction }), invalid);
  assert.throws(() => config({ maxStopBounces: -1 }), invalid);
});
test('reserve entry delivers a handover at 90% even between cadence thresholds', () => {
  const before = reduce(floorSession({ delegationCutoffFraction: 1 }), step('early', 53999, 'boundary', { work: 'delegate' }));
  assert.equal(before.allow, true);
  assert.equal(inWrapUpReserve(before.state, before.values), false);
  const at = reduce(before.state, step('at', 54000, 'boundary', { work: 'delegate' }));
  assert.equal(at.allow, false);
  assert.equal(at.policy.admissionReason, 'delegation-cutoff');
  assert.equal(at.policy.dimensions.time.due, true);
  assert.equal(inWrapUpReserve(at.state, at.values), true);
  assert.match(at.messages[0].text, /no new edits.*quick.*handover.*finished.*remains.*resume/i);
  assert.equal(reduce(at.state, step('again', 54001)).messages.length, 0);
  assert.equal(inWrapUpReserve(reduce(at.state, step('end', 60000)).state), false);
});
test('a zero reserve leaves delegation and cadence unchanged until the limit', () => {
  const r = reduce(
    floorSession({ wrapUpReserveFraction: 0, delegationCutoffFraction: 1, cadence: 'fixed', intervalMs: 60000 }),
    step('late', 59999, 'boundary', { work: 'delegate' })
  );
  assert.equal(r.allow, true);
  assert.deepEqual(r.messages, []);
  assert.equal(canStop(r.state, 'root'), false);
  assert.equal(canStop(reduce(r.state, step('limit', 60000)).state, 'root'), true);
});
test('a custom 18% reserve starts at the exact millisecond shown on the clock', () => {
  const s = floorSession({ wrapUpReserveFraction: 0.18, delegationCutoffFraction: 1 });
  assert.equal(clockSnapshot(s).wrapUpReserveMs, 10800);
  const r = reduce(s, step('reserve', 49200, 'boundary', { work: 'delegate' }));
  assert.equal(r.allow, false);
  assert.equal(clockSnapshot(r.state).inWrapUp, true);
  assert.equal(canStop(r.state), true);
});
test('cost alone enters the reserve and releases the time floor', () => {
  const r = reduce(
    floorSession({ delegationCutoffFraction: 1 }, prompt + ' $1'),
    step('bill', 1, 'usage', {
      observation: usage('call', { tokens: tokens({ input: 450000 }) })
    })
  );
  assert.equal(inWrapUpReserve(r.state, r.values), true);
  assert.equal(canStop(r.state, 'root'), true);
  assert.equal(reduce(r.state, step('late', 2, 'boundary', { work: 'delegate' })).allow, false);
  assert.equal(clockSnapshot(r.state).costUsed, usd(0.9));
  assert.match(formatClock(r.state), /\$0.90.*\$1.00/);
});
test('persistent language in task text never sets a target', () => {
  for (const text of [
    'work on this for a full 30 minutes',
    'keep working for 1 hour',
    'persistent for 20 minutes',
    'Work for a full hour',
    'Use persistent mode. Work within 10 minutes.',
    "Don't stop early. Work within 5 minutes.",
    'for at least 15 minutes',
    'work for a minimum of 10 minutes'
  ]) {
    assert.equal(read(text, { explicit: true }).status, 'inactive');
    const r = read('PERSIST 5m\n' + text);
    assert.equal(r.status, 'active', text);
    assert.equal(intentOf(r, 'PERSIST 5m\n' + text).persistent, true, text);
  }
  for (const text of [
    'within 5 minutes',
    'within 5 minutes, do not use persistent mode',
    'Wait for at least 10 minutes. Finish within 5 minutes.',
    'Do not keep working for 5 minutes',
    'within 5 minutes. "persistent for 10 minutes"'
  ])
    assert.equal(read(text, { explicit: true }).persistent, false, text);
  assert.equal(read('within 5 minutes', { explicit: true, persistent: true }).persistent, false);
});
const fittedBounce =
  'Stay strictly inside the original request. Test the least-proven behavior or edge case, make one small targeted improvement, and retest. Revert unless it clearly improves quality or simplicity.';
const normalBounce = fittedBounce + ' No bloat, scope creep, or busywork.';
const emptyBounce =
  'If nothing useful remains, report any gaps and finish without another tool call. Otherwise, use a tool to check one remaining risk or verify a fix within the original request.';

test('persistent stop attempts bounce exactly until reserve entry, with idempotent replay', () => {
  const s = reduce(floorSession(), step('test', 500, 'boundary', { work: 'task' })).state,
    attempt = step('first', 1000, 'stop-attempt');
  assert.equal(canStop(s, 'root'), false);
  const r = reduce(s, attempt);
  assert.equal(r.allowStop, false);
  assert.equal(r.allow, false);
  assert.equal(r.messages[0].text, `PERSIST: 53s until wrap-up (check 1/12). ${normalBounce}`);
  const capped = reduce({ ...s, capabilities: { ...s.capabilities, reminderChars: 256 } }, attempt);
  assert.equal(capped.messages[0].text, `PERSIST: 53s until wrap-up (check 1/12). ${fittedBounce}`);
  assert.ok(capped.messages[0].text.length <= 256);
  assert.equal(s.people.root.stopBounces, undefined);
  const replay = reduce(r.state, attempt);
  assert.equal(replay.allowStop, false);
  assert.equal(replay.state.people.root.stopBounces, 1);
  const late = reduce(r.state, step('last', 54000, 'stop-attempt'));
  assert.equal(late.allowStop, true);
  assert.deepEqual(late.messages, []);
});
test('persistent stop cap is per participant and ordinary, blocked or untimed work can finish', () => {
  let s = reduce(floorSession({ maxStopBounces: 2 }), step('attach', 0, 'attach', { parent: 'root', child: 'child' })).state;
  for (let i = 1; i <= 2; i++) {
    s = reduce(s, step('work' + i, i, 'boundary', { work: 'task' })).state;
    const attempt = reduce(s, step(String(i), i, 'stop-attempt'));
    assert.equal(attempt.allowStop, false);
    s = attempt.state;
  }
  assert.equal(canStop(s, 'root'), true);
  assert.equal(canStop(s, 'child'), false);
  assert.equal(canStop({ ...s, issues: ['blocked'] }, 'child'), true);
  assert.equal(canStop(floorSession({}, 'HURRY UP 1m'), 'root'), true);
  assert.equal(canStop(floorSession({}, 'PERSIST $1'), 'root'), false);
  assert.equal(config().maxStopBounces, 12);
});
test('the first announcement distinguishes a persistent time floor from a deadline', () => {
  const rt = runtime();
  rt.prepare(root, prompt, { capabilities, explicit: true });
  assert.match(rt.guidance(root), /Active limit: 1m .*Persistent target: keep checking and improving until wrap-up/);
  const other = { ...root, turn: 'deadline' };
  rt.prepare(other, 'HURRY UP 1m', { capabilities });
  assert.doesNotMatch(rt.guidance(other), /time floor/);
});

test('persistent cap scales by requested duration and preserves explicit overrides through stored config', () => {
  for (const [hours, override, cap] of [
    [1, undefined, 12],
    [2, undefined, 24],
    [4, undefined, 48],
    [12, undefined, 60],
    [2, 12, 12],
    [4, 0, 0],
    [2, 3, 3]
  ]) {
    const rt = runtime();
    const options = config(override === undefined ? {} : { maxStopBounces: override });
    const s = rt.prepare(root, 'PERSIST ' + hours + 'h', {
      capabilities,
      config: JSON.parse(JSON.stringify(options))
    }).state;
    if (cap) {
      s.people.root.stopBounces = cap - 1;
      const r = reduce(s, step('last', 1, 'stop-attempt'));
      assert.equal(r.allowStop, false);
      assert.ok(r.messages[0].text.includes('(check ' + cap + '/' + cap + ')'));
      const worked = reduce(r.state, step('again', 2, 'boundary', { work: 'task' })).state;
      assert.equal(canStop(worked), true);
      assert.equal(reduce(worked, step('capped', 3, 'stop-attempt')).allowStop, true);
    } else assert.equal(reduce(s, step('first', 1, 'stop-attempt')).allowStop, true);
  }
});

test('the second empty stop exits even after clock, status, model, failed and denied work', () => {
  const first = reduce(floorSession({ wrapUpReserveFraction: 0 }), step('first', 1000, 'stop-attempt'));
  assert.equal(first.allowStop, false);
  assert.equal(first.messages[0].text, `PERSIST: 59s until the limit (check 1/12). ${emptyBounce}`);
  assert.ok(first.messages[0].text.length <= 256);
  let s = reduce(first.state, step('first', 1000, 'stop-attempt')).state;
  assert.equal(s.people.root.emptyBounces, 1);
  assert.equal(canStop(s), true);
  for (const work of ['clock', 'status', 'model', 'tick']) s = reduce(s, step(work, 2000, 'boundary', { work })).state;
  s = outcome(s, 2100).state;
  const denied = reduce(s, step('refused', 2200, 'boundary', { work: 'delegate', unjoinable: true }));
  assert.equal(denied.allow, false);
  const last = reduce(denied.state, step('second', 3000, 'stop-attempt'));
  assert.equal(last.allowStop, true);
  assert.equal(last.state.people.root.emptyBounces, 2);
  assert.equal(last.state.people.root.stopBounces, 1);
  assert.deepEqual(last.messages, []);
});

test('task, delegation and successful outcomes each restart the empty stop count', () => {
  const first = reduce(floorSession(), step('one', 1, 'stop-attempt'));
  for (const event of [
    step('task', 2, 'boundary', { work: 'task' }),
    step('helper', 2, 'boundary', { work: 'delegate' }),
    step('result', 2, 'tool-outcome', { tool: 'test', progressed: true })
  ]) {
    const worked = reduce(first.state, event);
    assert.equal(worked.state.people.root.workedSinceBounce, true);
    assert.equal(canStop(worked.state), false);
    const second = reduce(worked.state, step('two', 3, 'stop-attempt'));
    assert.equal(second.allowStop, false);
    assert.equal(second.state.people.root.emptyBounces, 0);
    assert.equal(second.state.people.root.workedSinceBounce, false);
    assert.match(second.messages[0].text, /check 2\/12.*Stay strictly inside the original request\./);
    assert.equal(reduce(second.state, step('three', 4, 'stop-attempt')).allowStop, false);
  }
});

test('Grok fits persistent reminders to complete sentences with long durations and a large counter', () => {
  for (const [hours, elapsed, left] of [
    [2, 60000, '1h 59m'],
    [12, 1000, '11h 59m 59s']
  ]) {
    const s = floorSession({ maxStopBounces: 100000, wrapUpReserveFraction: 0 }, `PERSIST ${hours}h`);
    s.capabilities.reminderChars = 256;
    s.people.root.stopBounces = 99999;
    const worked = reduce(s, step('task', 500, 'boundary', { work: 'task' })).state;
    for (const [state, guidance] of [
      [s, emptyBounce],
      [worked, fittedBounce]
    ]) {
      const text = reduce(state, step('stop', elapsed, 'stop-attempt')).messages[0].text;
      assert.ok(text.length <= 256);
      assert.equal(text, `PERSIST: ${left} until the limit (check 100000/100000). ${guidance}`);
    }
  }
});

test('stored bounce fields are optional but validate when supplied', () => {
  const s = floorSession();
  assert.equal(canStop(s), false);
  for (const bad of [{ workedSinceBounce: 1 }, { emptyBounces: -1 }, { emptyBounces: 0.5 }, { emptyBounces: null }]) {
    const copy = structuredClone(s);
    Object.assign(copy.people.root, bad);
    assert.throws(() => clockSnapshot(copy));
  }
});

test('a skill default is pinned on replay, validated separately from prompt evidence and respects user instructions', () => {
  const rt = runtime(),
    defaultCap = { timeMs: 10000, cost: 1.25, mode: 'stop-and-report', persistent: true },
    text = 'PERSIST\nReview the patch. Work alone.';
  const receipt = rt.prepare(root, text, { capabilities, price: price(), defaultCap, explicit: true });
  assert.equal(receipt.awaiting, false);
  const i = receipt.state.intent;
  assert.deepEqual(i.limits, { timeMs: 10000, cost: usd(1.25) });
  assert.equal(i.mode, 'stop-now');
  assert.equal(i.persistent, true);
  assert.equal(i.delegation, 'unspecified');
  assert.equal(i.request, text);
  assert.throws(() => validateIntent({ ...i, limits: { ...i.limits, timeMs: 20000 } }));
  assert.deepEqual(rt.prepare(root, text).state.intent, i);
});
test('explicit or ambiguous limits take precedence over defaults and alwaysOn respects disabled installations', () => {
  const rt = runtime(),
    defaultCap = { timeMs: 10000, mode: 'kill', persistent: true };
  const prepare = (turn, text, opts = {}) => rt.prepare({ ...root, turn }, text, { capabilities, defaultCap, ...opts });
  assert.equal(prepare('inactive', 'Review').state, null);
  assert.equal(prepare('always', 'Review', { defaultCap: { ...defaultCap, alwaysOn: true } }).state.intent.limits.timeMs, 10000);
  assert.equal(prepare('disabled', 'Review', { defaultCap: { ...defaultCap, alwaysOn: true }, enabled: false }).state, null);
  assert.equal(prepare('ambiguous', 'HURRY UP 0s', { explicit: true }).awaiting, true);
  const i = prepare('override', 'HURRY UP 2m', { explicit: true }).state.intent;
  assert.deepEqual(i.limits, { timeMs: 120000 });
  assert.equal(i.mode, 'stop-now');
  assert.equal(i.persistent, undefined);
});
test('clock fields and short summary agree with the active participants, timer and reserve', () => {
  assert.equal(STATUS_NAME, 'hurryup_status');
  assert.equal(CLOCK_NAME, 'hurryup_clock');
  assert.match(CLOCK_DESCRIPTION, /time/i);
  const s = reduce(floorSession(), step('late', 54000)).state;
  assert.deepEqual(clockSnapshot(s), {
    elapsedMs: 54000,
    timeLimitMs: 60000,
    timeLeftMs: 6000,
    wrapUpReserveMs: 6000,
    inWrapUp: true,
    persistent: true,
    costUsed: null,
    costLimit: null,
    costLeft: null,
    wrapUpReserveCost: null,
    mode: 'finish',
    triggered: false,
    activeParticipants: 1,
    loopStreak: 0,
    status: 'wrap-up'
  });
  const text = formatClock(s);
  assert.ok(text.split('\n').length <= 3);
  assert.match(text, /6s left/);
  assert.match(text, /wrap-up/i);
  assert.match(text, /wrap-up · nudge · persistent/);
  assert.match(formatClock(floorSession({}, prompt, 'stop-now')), /active · stop-and-report · persistent/);
  assert.match(formatClock(floorSession({}, prompt, 'immediate')), /active · kill · persistent/);
  assert.equal(clockSnapshot(floorSession({}, 'PERSIST $1')).timeLeftMs, null);
});

const outcome = (s, n, errorSignature = 'failed', extra = {}) =>
  reduce(s, step('tool' + n, n, 'tool-outcome', { tool: 'test', errorSignature, ...extra }));
test('identical failures emit one loop-break, with six retained outcomes and an independent streak', () => {
  let s = floorSession({ loopGuard: { sameErrorLimit: 8 } });
  for (let n = 1; n <= 9; n++) {
    const r = outcome(s, n);
    assert.equal(r.messages.length, Number(n === 8));
    if (n === 8) {
      assert.equal(r.messages[0].type, 'loop-break');
      assert.match(r.messages[0].text, /stop repeating.*pivot.*report/i);
      assert.equal(r.state.triggered, false);
    }
    s = r.state;
  }
  assert.equal(s.people.root.outcomes.length, 6);
  assert.equal(clockSnapshot(s).loopStreak, 9);
});
test('progress, blank signatures and different failures break consecutive streaks per agent', () => {
  const s = reduce(floorSession(), step('child', 0, 'attach', { parent: 'root', child: 'child' })).state;
  const r = outcome(outcome(s, 1).state, 2).state;
  for (const signature of [null, '', '   ']) assert.equal(clockSnapshot(outcome(r, 3, signature).state).loopStreak, 0);
  assert.equal(clockSnapshot(outcome(r, 3, 'failed', { progressed: true }).state).loopStreak, 0);
  assert.equal(clockSnapshot(outcome(r, 3, 'other').state).loopStreak, 1);
  assert.equal(outcome(r, 3, 'failed', { agent: 'child' }).state.people.child.loopStreak, 1);
});
test('disabled guard emits nothing and strict modes trigger their existing pause and cancellation paths', () => {
  for (const mode of ['stop-now', 'immediate']) {
    let s = floorSession({}, prompt, mode);
    for (let n = 1; n < 4; n++) s = outcome(s, n).state;
    const r = outcome(s, 4);
    assert.equal(r.state.triggered, true);
    assert.deepEqual(r.stops, mode === 'immediate' ? ['root'] : []);
    assert.equal(reduce(r.state, step('work', 5, 'boundary', { work: 'task' })).allow, false);
  }
  let s = floorSession({ loopGuard: { enabled: false } }, prompt, 'immediate');
  for (let n = 1; n <= 5; n++) {
    const r = outcome(s, n);
    assert.deepEqual(r.messages, []);
    assert.equal(r.state.triggered, false);
    s = r.state;
  }
});
test('stage 1B review regressions: anchored floor cues, safe config read, rule-aware reserve, replay, clarify and clock formatting', () => {
  // 1. Domain durations with "for at least / a minimum of / a full" must not fabricate persistent floors or regress active limits.
  const r1 = read('HURRY UP 5m\ncache the token for at least 10 minutes.');
  assert.equal(r1.status, 'active');
  assert.deepEqual(r1.limits, { timeMs: 300000 });
  assert.equal(r1.persistent, false);
  const r2 = read('HURRY UP $2\nretain backups for a minimum of 7 days.');
  assert.equal(r2.status, 'active');
  assert.deepEqual(r2.limits, { cost: usd(2) });
  assert.equal(r2.persistent, false);
  const r3 = read('HURRY UP $2\ncache the response for a full hour.');
  assert.equal(r3.status, 'active');
  assert.deepEqual(r3.limits, { cost: usd(2) });
  assert.equal(r3.persistent, false);
  const r4 = read('HURRY UP, keep the session alive for at least 30 minutes.');
  assert.equal(r4.status, 'inactive');
  assert.deepEqual(r4.limits, {});
  assert.equal(r4.persistent, false);

  // 2. Symlinked project .hurry-up.json is rejected fail-closed.
  const dir = privateTemp('hurryup-symlink-');
  const realFile = join(dir, 'real.json');
  writeFileSync(realFile, '{"wrapUpReservePct": 15}');
  symlinkSync(realFile, join(dir, '.hurry-up.json'));
  assert.throws(() => loadUserConfig({ homeDir: dir, projectDir: dir, env: {} }), { name: 'GuardError' });

  // 3. inWrapUpReserve respects rule: all monotonically and returns false once triggered.
  const allText = 'PERSIST 10m $5';
  let allS = floorSession({}, allText);
  allS.intent.rule = { all: ['time', 'cost'] };
  allS = reduce(allS, step('u1', 60000, 'usage', { observation: usage('a1', { tokens: tokens({ input: 2250000 }) }) })).state;
  assert.equal(inWrapUpReserve(allS), false);
  assert.equal(canStop(allS), false);
  allS = reduce(allS, step('u2', 65000, 'usage', { observation: usage('a2', { tokens: tokens({ input: 250000 }) }) })).state;
  assert.equal(inWrapUpReserve(allS), false);
  assert.equal(canStop(allS), false);
  allS = reduce(allS, step('t9', 540000)).state;
  assert.equal(inWrapUpReserve(allS), true);
  assert.equal(canStop(allS), true);
  allS = reduce(allS, step('t10', 600000)).state;
  assert.equal(allS.triggered, true);
  assert.equal(inWrapUpReserve(allS), false);
  assert.equal(clockSnapshot(allS).inWrapUp, false);

  // 4. Runtime.prepare persists floorCues: false across redelivery and applies defaultCap to automatic HURRY UP prompts.
  const rt = runtime();
  const fcRoot = { ...root, turn: 'floor-false' };
  const fc1 = rt.prepare(fcRoot, 'HURRY UP 1m\nWork on this for a full 1 minute', { explicit: true, floorCues: false, capabilities });
  assert.equal(fc1.state.intent.persistent, undefined);
  assert.equal(rt.prepare(fcRoot, 'HURRY UP 1m\nWork on this for a full 1 minute').digest, fc1.digest);
  const autoCap = rt.prepare({ ...root, turn: 'auto-cap' }, 'HURRY UP\nreview this PR', {
    capabilities,
    defaultCap: { timeMs: 600000 }
  });
  assert.equal(autoCap.state.intent.limits.timeMs, 600000);

  // 5. clarify() preserves defaultCap on conversational mode replies.
  const modeAsk = read('HURRY UP 1m 2m', {
    explicit: true,
    defaultCap: { timeMs: 10000, mode: 'kill', persistent: true }
  });
  assert.equal(modeAsk.status, 'ask');
  const clarified = clarify('HURRY UP 1m 2m', modeAsk, 'HURRY UP 10s nudge');
  assert.equal(clarified.reading.status, 'active');
  assert.equal(clarified.reading.limits.timeMs, 10000);
  assert.equal(clarified.reading.mode, 'finish');

  // 6. canStop aligns with stop-attempt when unsettled non-inflight cost raises a dynamic problem.
  let unsettled = floorSession({}, 'PERSIST 10m $1');
  unsettled = reduce(unsettled, step('exp', 1000, 'expect', { activity: 'pending-call' })).state;
  assert.equal(canStop(unsettled), true);
  assert.equal(reduce(unsettled, step('stop', 3000, 'stop-attempt')).allowStop, true);

  // 7. formatClock formats non-round millisecond timestamps readably instead of raw ms.
  const odd = reduce(floorSession(), step('odd', 54123)).state;
  assert.doesNotMatch(formatClock(odd), /54123ms|5877ms/);

  // 8. validateIntent rejects unknown keys on defaultCap.
  const baseIntent = rt.prepare({ ...root, turn: 'cap-keys' }, 'HURRY UP', {
    explicit: true,
    capabilities,
    defaultCap: { timeMs: 10000 }
  }).state.intent;
  assert.throws(() => validateIntent({ ...baseIntent, defaultCap: { timeMs: 10000, extra: 1 } }), invalid);
});

test('grammar 6 keeps a grammar-5 descriptive mention pinned on redelivery', () => {
  const rt = runtime(),
    text = 'Hurry Up was invoked earlier';
  assert.equal(read(text).status, 'inactive');
  const saved = rt.prepare(root, text, { capabilities, explicit: true, defaultCap: { alwaysOn: true, timeMs: 1000 } });
  saved.explicit = false;
  saved.grammar = saved.reading.grammar = saved.state.intent.grammar = 'hurry-up-reading/5';
  saved.digest = hash(saved.reading);
  rt.store.transaction(root, () => ({ value: saved, result: null }));
  assert.deepEqual(rt.prepare(root, text, { capabilities }), saved);
});

test('grammar 7 preserves a grammar-6 limit from a multiline quotation on redelivery', () => {
  const rt = runtime(),
    text = 'Summarize:\n"Hi team,\nHURRY UP, fix this within 10 minutes.\nThanks"';
  // Grammar 6 saw the directive at the same offsets as in the unquoted message.
  const saved = rt.prepare(root, 'HURRY UP 10m', { capabilities });
  saved.request = saved.state.intent.request = text;
  const start = text.indexOf('10 minutes');
  saved.state.intent.evidence = saved.reading.evidence = [{ dimension: 'time', start, end: start + 10, text: '10 minutes' }];
  saved.promptHash = hash(text);
  saved.grammar = saved.reading.grammar = saved.state.intent.grammar = 'hurry-up-reading/6';
  saved.digest = hash(saved.reading);
  rt.store.transaction(root, () => ({ value: saved, result: null }));
  assert.deepEqual(rt.prepare(root, text, { capabilities }), saved);
  assert.deepEqual(rt.read(root).intent.limits, { timeMs: 600000 });
  assert.equal(rt.event(root, event('next', 1)).allow, true);
});

test('withdrawal closes an unanswered request once and preserves the original receipt and reply identity', () => {
  for (const reply of ['no limit', 'HURRY UP OFF', 'cancel hurry up', 'PERSIST OFF']) {
    const rt = runtime(),
      original = rt.prepare(root, 'HURRY UP 1m 2m', { capabilities });
    const result = rt.clarify(root, 'reply', reply);
    assert.equal(result.closed?.reason, 'user-withdrawn', reply);
    assert.equal(result.awaiting, false);
    assert.equal(result.state.people.root.active, false);
    assert.equal(result.binding, original.binding);
    assert.equal(rt.clarify(root, 'reply', reply).duplicate, true);
    assert.throws(() => rt.clarify(root, 'reply', '10m'), { code: 'root-conflict' });
    assert.equal(rt.prepare(root, 'HURRY UP 1m 2m', { capabilities }).closed.reason, 'user-withdrawn');
  }
});

test('a replacement shortcut settles an ambiguous request and withdrawing cannot bypass alwaysOn', () => {
  const rt = runtime();
  assert.equal(rt.prepare(root, 'HURRY UP 10m $1 $2', { capabilities }).awaiting, true);
  const kept = rt.clarify(root, 'reply', 'HURRY UP 10m');
  assert.equal(kept.awaiting, false);
  assert.deepEqual(kept.state.intent.limits, { timeMs: 600000 });
  assert.equal(kept.closed, undefined);
  const other = { ...root, turn: 'always' };
  rt.prepare(other, 'HURRY UP 0m', { capabilities, defaultCap: { timeMs: 10000, alwaysOn: true } });
  assert.equal(rt.clarify(other, 'reply', 'no limit').closed, undefined);
});

test('grammar 8 redelivery keeps old inactive readings and still validates shortcut evidence exactly', () => {
  const grammar = 'hurry-up-reading/8';
  for (const prompt of ['Use hurry up for 4 hours.', 'PERSIST 5m!', 'HURRY UP 10m.']) {
    const rt = runtime(),
      r = read(prompt, { grammar });
    assert.equal(r.status, 'inactive');
    const saved = rt.prepare(root, prompt, { capabilities, enabled: false });
    rt.store.transaction(root, () => ({ value: { ...saved, enabled: true, grammar, reading: r, digest: hash(r) } }));
    assert.equal(rt.prepare(root, prompt, { capabilities }).state, null);
  }
  const prompt = 'PERSIST 10m';
  const i = intentOf(read(prompt, { grammar }), prompt);
  assert.equal(i.grammar, grammar);
  assert.throws(() => validateIntent({ ...i, limits: { timeMs: 1000 } }), { code: 'intent-evidence' });
});
