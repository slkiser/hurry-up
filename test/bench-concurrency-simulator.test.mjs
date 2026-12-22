import test from 'node:test';
import assert from 'node:assert/strict';
import { Runtime } from '../src/runtime.mjs';
import { hash } from '../src/value.mjs';
import { snapshot } from '../src/pricing.mjs';
import { emptyTokens, exclusiveTokens } from '../integrations/common.mjs';
import { testClock } from './product-harness.mjs';

// Tier 1. Replay both actors alone and in one store, keeping each actor's
// virtual times fixed. Native turn, helper, event and activity IDs collide.
const capabilities = { steer: true, children: true, stop: true, usage: true };
const price = snapshot({ fixture: { models: { model: { cost: { input: 1, output: 2 } } } } }, 'fixture', 'model', '2026-10-01T00:00:00Z');
const scripts = {
  work: ['task', 'delegate', 'task'],
  off: ['task', 'off', 'stale'],
  expire: ['task', 'expire', 'delegate'],
  cancel: ['expire', 'confirm', 'stale'],
  resume: ['finish', 'resume', 'stale'],
  revise: ['task', 'revise', 'stale'],
  account: ['expect', 'usage', 'duplicate'],
  late: ['expect', 'finish', 'usage']
};
const names = Object.keys(scripts);
function memory() {
  const records = new Map();
  return {
    directory: import.meta.dirname,
    read: root => structuredClone(records.get(hash(root)) ?? null),
    transaction(root, change) {
      const { value, result } = change(this.read(root));
      records.set(hash(root), structuredClone(value));
      return result;
    }
  };
}
function actor(store, session) {
  const clock = testClock(),
    runtime = new Runtime({ store, now: clock.now });
  const root = { host: 'fixture', session, agent: 'root', turn: 'turn' };
  const { runId } = runtime.prepare(root, 'HURRY UP 1m $1 kill', { capabilities, price });
  let seq = 0;
  function emit(type, fields = {}, agent = 'root') {
    const event = { id: String(++seq), type, agent, runId, epoch: 0, controlGeneration: 0, ...fields };
    const result = runtime.event(root, event);
    assert.equal(result.error, undefined, type);
    return result;
  }
  emit('attach', { parent: 'root', child: 'kid' });
  emit('attach', { parent: 'kid', child: 'leaf' }, 'kid');
  const observation = {
    id: 'same',
    participant: 'leaf',
    revision: 1,
    final: true,
    provider: 'fixture',
    model: 'model',
    tokens: { ...emptyTokens(), input: session === 'a' ? 100 : 200 },
    semantics: exclusiveTokens,
    price
  };
  const actions = {
    task: () => emit('boundary', { work: 'task' }, 'leaf'),
    delegate: () => emit('boundary', { work: 'delegate' }, 'kid'),
    off: () => runtime.clarify(root, 'edit', 'HURRY UP OFF'),
    revise: () => runtime.revise({ root, agent: 'root' }, 'edit', 'HURRY UP SET 2m', capabilities),
    expire: () => {
      clock.advance(61000);
      const result = emit('boundary', { work: 'task' });
      assert.equal(result.state.triggered, true);
      assert.deepEqual(result.stops.sort(), ['kid', 'leaf', 'root']);
      return result;
    },
    confirm: () => emit('stop-result', { confirmed: true, controlGeneration: 1 }),
    finish: () => emit('finish'),
    resume: () => emit('resume', { trusted: true, epoch: 1, expectedEpoch: 0 }),
    stale: () => {
      const result = emit('finish');
      assert.equal(result.stale, true);
      return result;
    },
    expect: () => emit('expect', { activity: 'same', pending: true }, 'leaf'),
    usage: () => emit('usage', { observation }, 'leaf'),
    duplicate: () => {
      seq--;
      const result = emit('usage', { observation }, 'leaf');
      assert.equal(result.duplicate, true);
      return result;
    }
  };
  const outcomes = [];
  return {
    step(action) {
      clock.advance(10);
      const { allow, messages, stops, stale, duplicate } = actions[action]();
      outcomes.push({ allow, messages, stops, stale, duplicate });
    },
    result() {
      const { state, effects, closed, revisions } = runtime.receipt(root);
      return { state, effects, closed, revisions, outcomes };
    }
  };
}
const solo = new Map();
function verify(left, right, order) {
  const store = memory(),
    actors = ['a', 'b'].map(session => actor(store, session)),
    offsets = [0, 0],
    scriptsByActor = [left, right];
  for (const i of order) actors[i].step(scriptsByActor[i][offsets[i]++]);
  for (const [i, session] of ['a', 'b'].entries()) {
    const actions = scriptsByActor[i],
      key = session + ':' + actions.join(',');
    if (!solo.has(key)) {
      const reference = actor(memory(), session);
      actions.forEach(reference.step);
      solo.set(key, reference.result());
    }
    assert.equal(offsets[i], actions.length);
    assert.deepEqual(actors[i].result(), solo.get(key), key + ' interleaved as ' + order.join(''));
  }
}

test('Tier 1 · 30 fixed pairs preserve both receipts, ledgers, decisions and pending effects', () => {
  for (const left of ['work', 'off', 'expire', 'resume', 'account', 'late'])
    for (const right of ['work', 'off', 'cancel', 'revise', 'account']) verify(scripts[left], scripts[right], [0, 1, 1, 0, 1, 0]);
});

function* merge(a, b, path = []) {
  if (!a && !b) yield path;
  if (a) yield* merge(a - 1, b, [...path, 0]);
  if (b) yield* merge(a, b - 1, [...path, 1]);
}
test('Tier 1 · exhaustive ordered deliveries for 12 races (240 schedules)', () => {
  let count = 0;
  for (const left of ['account', 'late', 'resume'])
    for (const right of ['off', 'expire', 'cancel', 'revise'])
      for (const order of merge(3, 3)) {
        verify(scripts[left], scripts[right], order);
        count++;
      }
  assert.equal(count, 240);
});

const samples = process.env.HURRYUP_CONCURRENCY_NIGHTLY === '1' || process.env.GITHUB_EVENT_NAME === 'schedule' ? 2000 : 200;
test('Tier 1 · ' + samples + ' seeded traces with nested helpers and overlapping native identities', () => {
  for (let seed = 1; seed <= samples; seed++) {
    let x = Math.imul(seed, 0x9e3779b9) >>> 0;
    const random = n => {
      x = (Math.imul(1664525, x) + 1013904223) >>> 0;
      return Math.floor((x * n) / 2 ** 32);
    };
    const trace = () => [
      ...Array.from({ length: random(5) }, () => (random(2) ? 'task' : 'delegate')),
      ...scripts[names[random(names.length)]]
    ];
    const a = trace(),
      b = trace(),
      order = [...a.map(() => 0), ...b.map(() => 1)];
    for (let i = order.length - 1; i > 0; i--) {
      const j = random(i + 1);
      [order[i], order[j]] = [order[j], order[i]];
    }
    try {
      verify(a, b, order);
    } catch (error) {
      throw new Error('Reproduce with seed ' + seed, { cause: error });
    }
  }
});
