import test from 'node:test';
import assert from 'node:assert/strict';
import { Controller } from '../integrations/common.mjs';
import { Runtime } from '../src/runtime.mjs';
import { Store, locked, lockState, recoverLock } from '../src/store.mjs';
import { hash } from '../src/value.mjs';
import { controllerConfig, deterministicFixture, testClock, testDirectory } from './product-harness.mjs';
import { CAPACITY, distribution, measureCapacity, releaseWorkers, withWorkers } from '../bench/concurrency.mjs';

const worker = new URL('./bench-concurrency-worker.mjs', import.meta.url);
const root = { host: 'fixture', turn: 'turn', agent: 'root' };
function race(directory, key, action, count = 2) {
  const jobs = Array.from({ length: count }, (_, index) => ({ directory, key, action, index }));
  return withWorkers(worker, jobs, releaseWorkers);
}
for (const [label, key, digest] of [
  ['admission', 'counter', undefined],
  ['run', root, hash(root)]
]) {
  test('Tier 4 · four processes commit every ' + label + ' write exactly once', async t => {
    const directory = testDirectory(t, 'writers-');
    await race(directory, key, 'increment', 4);
    assert.deepEqual(
      new Store(directory).read(key).sort((a, b) => a - b),
      Array.from({ length: 80 }, (_, i) => i)
    );
    assert.equal(lockState(directory, null, digest).state, 'free');
  });
  test('Tier 4 · recover a killed ' + label + ' writer only after proven exit', async t => {
    const directory = testDirectory(t, 'crash-'),
      store = new Store(directory);
    store.transaction(key, () => ({ value: 'committed' }));
    await withWorkers(worker, [{ directory, key, action: 'hold' }], async ([owner]) => {
      assert.deepEqual(await owner.ready, { held: true, value: 'committed' });
      assert.equal(lockState(directory, null, digest).state, 'busy');
      assert.throws(() => recoverLock(directory, null, digest), { code: 'locked' });
      assert.throws(() => locked(directory, () => assert.fail(), 0, digest), { code: 'locked' });
      assert.ok(owner.child.kill('SIGKILL'));
      await owner.closed;
      assert.equal(lockState(directory, null, digest).state, 'stale');
      assert.equal(store.read(key), 'committed');
      assert.equal(recoverLock(directory, null, digest), true);
      assert.equal(recoverLock(directory, null, digest), false);
      store.transaction(key, value => ({ value: value + ' again' }));
      assert.equal(store.read(key), 'committed again');
    });
  });
}

test('Tier 4 · an independent receipt commits before a held writer exits', async t => {
  const directory = testDirectory(t, 'independent-'),
    other = { ...root, turn: 'peer' };
  await withWorkers(worker, [{ directory, key: root, action: 'hold' }], async () => {
    await race(directory, other, 'increment', 1);
    assert.equal(new Store(directory).read(other).length, 20);
    assert.equal(lockState(directory, null, hash(root)).state, 'busy');
  });
  assert.equal(recoverLock(directory, null, hash(root)), true);
});
test('Tier 4 · two preparations cannot replace the winning prompt', async t => {
  const directory = testDirectory(t, 'prepare-'),
    result = await race(directory, root, 'prepare');
  const receipt = new Store(directory).read(root);
  assert.equal(result.filter(x => x === 'conflict').length, 1);
  assert.equal(receipt.request, 'HURRY UP ' + (1 + result.indexOf(receipt.runId)) + 'm');
});
test('Tier 4 · simultaneous event redeliveries commit a single decision', async t => {
  const directory = testDirectory(t, 'replay-'),
    runtime = new Runtime({ store: new Store(directory), now: testClock().now });
  runtime.prepare(root, 'HURRY UP 1m', { capabilities: { steer: true } });
  assert.deepEqual((await race(directory, root, 'replay', 4)).sort(), [false, true, true, true]);
  assert.deepEqual(Object.keys(runtime.read(root).events), ['once']);
});
test('Tier 4 · racing parents cannot both claim one native helper', async t => {
  const f = deterministicFixture(t, 'opencode', 'race');
  const c = new Controller(controllerConfig(f.dir, 'opencode', { installationId: 'race' }), f.options);
  c.t3Found = null;
  const parents = [0, 1].map(i => c.receive('parent-' + i, 'turn', 'HURRY UP 1m'));
  const results = await race(f.dir, null, 'attach'),
    winner = c.require('kid').runId;
  assert.equal(results.filter(x => x === 'conflict').length, 1);
  assert.ok(results.includes(winner));
  for (const [index, b] of parents.entries()) {
    assert.equal(Boolean(c.runtime.read(b.root).people.kid), b.runId === winner);
    assert.equal(results[index] === winner, b.runId === winner);
  }
});

test('Tier 4 · a full participant table refuses overflow without starving another root', t => {
  const f = deterministicFixture(t, 'opencode', 'bounded');
  const c = new Controller(f.config, f.options);
  c.t3Found = null;
  const a = c.receive('one', 'turn', 'HURRY UP 1h'),
    b = c.receive('two', 'turn', 'HURRY UP 1h');
  const kid = c.attach(a, 'first');
  c.runtime.store.transaction(a.root, value => {
    const people = value.state.people;
    for (let i = 2; i < 255; i++) people['kid-' + i] = structuredClone(people[kid.agent]);
    return { value };
  });
  c.attach(a, 'last');
  const full = c.runtime.read(a.root);
  assert.equal(Object.keys(full.people).length, 256);
  assert.equal(c.event(a, { type: 'attach', id: 'overflow', child: 'overflow', parent: a.agent }).error, 'capacity');
  assert.deepEqual(c.runtime.read(a.root), full);
  assert.equal(c.attach(b, 'overflow').runId, b.runId);
});

test('Tier 4 · the capacity grid covers all 16 cells and reports nearest-rank tails', () => {
  assert.equal(CAPACITY.length, 16);
  for (const roots of [1, 4, 16, 32])
    for (const helpers of [0, 4])
      for (const events of [100, 5000]) assert.ok(CAPACITY.some(c => c.roots === roots && c.helpers === helpers && c.events === events));
  assert.deepEqual(distribution(Array.from({ length: 100 }, (_, i) => 100 - i)), { p50: 50, p95: 95, p99: 99, max: 100 });
});
test('Tier 4 · warm hook samples count only verified persisted decisions', async () => {
  const cell = CAPACITY.find(c => c.roots === 4 && c.helpers === 4 && c.events === 100);
  const result = await measureCapacity(cell);
  assert.equal(result.samples, 12);
  for (const n of [result.overBudget, result.retries, result.observationRetries, result.observationTimeouts])
    assert.ok(Number.isSafeInteger(n) && n >= 0);
  assert.ok(result.observationTimeouts <= result.observationRetries);
  assert.ok(result.overBudget <= result.samples);
  assert.equal(result.writerWaitMs.max, 0, 'different roots have independent receipt locks');
  assert.equal(result.retries, 0);
  assert.deepEqual(result.lockWaitMs, result.observationWaitMs);
  assert.ok(result.receiptBytes > 0 && result.elapsedMs > 0 && Number.isFinite(result.hooksPerSecond) && result.hooksPerSecond > 0);
  for (const { p50, p95, p99, max } of [result.hookMs, result.lockWaitMs, result.writerWaitMs, result.observationWaitMs])
    assert.ok(0 <= p50 && p50 <= p95 && p95 <= p99 && p99 <= max);
});
