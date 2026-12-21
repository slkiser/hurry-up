import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Controller, emptyTokens, exclusiveTokens } from '../integrations/common.mjs';
import { dispatch } from '../src/runtime.mjs';
import { hash } from '../src/value.mjs';
import { snapshot, total } from '../src/pricing.mjs';
import { privateTemp } from './private-temp.mjs';

function fixture(t, prompt = 'HURRYUP 1s') {
  const dir = privateTemp('hurryup-runtime ');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let ms = 1000;
  const c = new Controller(
    {
      version: 1,
      installationId: 'test',
      host: 'test',
      hostVersion: '1',
      payloadHash: 'build',
      directory: dir,
      runtimeDirectory: join(dir, 'runtime'),
      activation: 'both',
      config: { mode: 'nudge' },
      capabilities: { steer: true, usage: true, children: true, stop: true }
    },
    { now: () => ({ wall: ms, mono: ms, boot: 'test' }) }
  );
  c.price = async () => null;
  const b = c.receive('root', 'turn', prompt);
  // The reading activates the budget at receipt: activation is a no-op kept for readability.
  return {
    c,
    b,
    advance: n => {
      ms += n;
    },
    activate: async () => assert.deepEqual(c.runtime.read(b.root).intent.limits, { timeMs: 1000 })
  };
}
test('R07: queued effects stay durable until explicit transport handoff', async t => {
  const f = fixture(t);
  await f.activate();
  f.advance(1200);
  let calls = 0;
  const driver = {
    transportAck: true,
    steer: async () => {
      calls++;
      return { queued: true };
    }
  };
  await f.c.boundary(f.b, { id: 'one', work: 'task' }, driver);
  assert.equal(f.c.runtime.effects(f.b.root)[0].status, 'pending');
  // A process crash loses the output array, not the pending durable effect.
  f.c.queuedDeliveries = [];
  await f.c.boundary(f.b, { id: 'one', work: 'task' }, driver);
  assert.equal(calls, 2);
  f.c.handoff();
  assert.equal(f.c.runtime.effects(f.b.root)[0].status, 'accepted');
  await f.c.boundary(f.b, { id: 'one', work: 'task' }, driver);
  assert.equal(calls, 2);
});
test('R08: root callback cannot claim a child effect', async t => {
  const f = fixture(t);
  await f.activate();
  const child = f.c.attach(f.b, 'child');
  f.advance(1200);
  f.c.event(child, { id: 'child-opportunity', type: 'boundary', work: 'task' });
  await f.c.boundary(
    f.b,
    { id: 'root-opportunity', work: 'task' },
    {
      canSteer: a => a === 'root',
      steer: async a => {
        assert.equal(a, 'root');
        return true;
      }
    }
  );
  const effect = f.c.runtime.effects(f.b.root).find(e => e.agent === 'child');
  assert.equal(effect.status, 'pending');
  assert.equal(effect.claim, undefined);
  await f.c.boundary(child, { id: 'child-opportunity', work: 'task' }, { canSteer: a => a === 'child', steer: async () => true });
  assert.equal(f.c.runtime.effects(f.b.root).find(e => e.id === effect.id).status, 'accepted');
});
test('R09: fresh successful delivery supersedes old uncertainty and inactive child does not block root', async t => {
  const f = fixture(t);
  await f.activate();
  const child = f.c.attach(f.b, 'child');
  f.advance(1200);
  await f.c.boundary(
    f.b,
    { id: 'failed', work: 'task' },
    {
      steer: async () => {
        throw new Error('disconnected');
      }
    }
  );
  const old = f.c.runtime.effects(f.b.root)[0];
  assert.equal(old.status, 'unconfirmed');
  const next = await f.c.boundary(f.b, { id: 'fresh', work: 'task' }, { steer: async () => true });
  assert.equal(next.allow, true);
  const saved = f.c.runtime.effects(f.b.root).find(e => e.id === old.id);
  assert.equal(saved.status, 'superseded');
  assert.ok(saved.supersededBy);
  await f.c.boundary(
    child,
    { id: 'failed-child', work: 'task' },
    {
      canSteer: a => a === 'child',
      steer: async () => {
        throw new Error('disconnected');
      }
    }
  );
  f.c.finish(child, 'done');
  assert.equal(
    (await f.c.boundary(f.b, { id: 'root-again', work: 'task' }, { canSteer: a => a === 'root', steer: async () => true })).allow,
    true
  );
});
test('dispatch does not rewrite delivered reminder history at a quiet boundary', async t => {
  const f = fixture(t),
    runtime = f.c.runtime,
    root = f.b.root;
  f.advance(1200);
  for (let i = 0; i < 25; i++)
    await dispatch(runtime, root, { id: `delivered:${i}`, type: 'boundary', agent: root.agent, work: 'task' }, { steer: async () => true });
  const history = runtime.effects(root);
  assert.equal(history.length, 25);
  assert.ok(history.every(e => e.status === 'accepted'));
  const transaction = t.mock.method(runtime.store, 'transaction');
  const result = await dispatch(
    runtime,
    root,
    { id: 'quiet', type: 'boundary', agent: root.agent, work: 'tick', remind: false },
    { steer: async () => assert.fail('No reminder is due') }
  );
  assert.equal(result.allow, true);
  assert.equal(transaction.mock.callCount(), 1, 'only the new boundary needs a record transaction, regardless of reminder history');
  assert.deepEqual(runtime.effects(root), history, 'delivery history stays available for audit');
});
test('dispatch retries an uncertain delivery only when the driver is idempotent', async t => {
  const f = fixture(t),
    runtime = f.c.runtime,
    root = f.b.root;
  f.advance(1200);
  const event = { id: 'interrupted-delivery', type: 'boundary', agent: root.agent, work: 'task' };
  runtime.event(root, event);
  runtime.claim(root, runtime.effects(root)[0].id); // A process exited after claiming, before recording delivery.
  let calls = 0;
  const driver = {
    steer: async () => {
      calls++;
      return true;
    }
  };
  const blocked = await dispatch(runtime, root, event, driver);
  assert.equal(blocked.allow, false);
  assert.equal(blocked.deliveryUnconfirmed, true);
  assert.equal(calls, 0);
  assert.equal(runtime.effects(root)[0].status, 'unconfirmed');
  const retried = await dispatch(runtime, root, event, { ...driver, idempotent: true });
  assert.equal(retried.allow, true);
  assert.equal(calls, 1);
  assert.equal(runtime.effects(root)[0].status, 'accepted');
});
test('R10: only a genuine new user reply resolves a question without resetting root, time or accounting', async t => {
  const f = fixture(t, 'HURRY UP 1m 2m\nHURRYUP fix it soon');
  const { c, b } = f;
  assert.equal(c.runtime.receipt(b.root).awaiting, true);
  assert.match(c.question(b), /Which limits should apply/);
  c.event(b, { id: 'covered', type: 'expect', activity: 'covered', pending: true, price: null });
  f.advance(2300);
  c.finish(b, 'question');
  const reply = c.receive('root', 'reply', 'HURRY UP 5m');
  assert.deepEqual(reply.root, b.root);
  assert.equal(c.question(reply), null);
  const state = c.runtime.read(reply.root);
  assert.equal(state.intent.limits.timeMs, 300000);
  assert.equal(state.start.wall, 1000);
  assert.equal(state.elapsed, 2300);
  assert.deepEqual(state.expected, ['covered']);
  assert.equal(state.people.root.active, true);
  assert.equal(c.receive('root', 'reply', 'HURRY UP 5m').root.turn, 'turn');
  assert.throws(() => c.receive('root', 'reply', 'HURRY UP 6m'), /reused/);
  const fresh = c.receive('root', 'another', 'ordinary new work');
  assert.notEqual(hash(fresh.root), hash(b.root));
  assert.equal(c.runtime.read(fresh.root), null);
});
test('observer boundary and finish snapshots preserve shared root receipt, limits and elapsed time without raw data', async t => {
  const f = fixture(t);
  await f.activate();
  const child = f.c.attach(f.b, 'child');
  f.advance(1200);
  const driver = { steer: async () => true };
  await f.c.boundary(f.b, { id: 'root-observed', work: 'task' }, driver);
  await f.c.boundary(child, { id: 'child-observed', work: 'task' }, driver);
  f.c.finish(child, 'child-done');
  f.c.finish(f.b, 'root-done');
  const records = readFileSync(join(f.c.install.runtimeDirectory, 'observations.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse)
    .filter(x => ['boundary', 'finish'].includes(x.kind));
  assert.equal(records.length, 4);
  assert.equal(new Set(records.map(x => x.limitsHash)).size, 1);
  for (const row of records) {
    assert.equal(row.receivedAt, 1000);
    assert.equal(row.elapsedMs, 1200);
    assert.equal(row.accounting.status, 'not-requested');
    assert.equal(row.accounting.estimatedUSD, null);
    assert.equal(row.refusalReason, null);
  }
  assert.ok(!JSON.stringify(records).includes('HURRYUP 1s'));
  assert.ok(!JSON.stringify(records).includes(f.c.install.runtimeDirectory));
});
test('observer accounting distinguishes unknown obligations, settled exact subtotal and refusal', async t => {
  const f = fixture(t, 'HURRYUP $5'),
    { c, b } = f;
  const data = { vendor: { models: { a: { cost: { input: 1, output: 2 } } } } };
  c.price = async (provider, model) => snapshot(data, provider, model, '2026-09-22T00:00:00.000Z');
  await c.select(b, { provider: 'vendor', model: 'a' });
  assert.equal(c.runtime.read(b.root).intent.limits.cost, '5000000000');
  await c.expect(b, 'request', { provider: 'vendor', model: 'a' });
  await c.boundary(b, { id: 'missing', work: 'task' }, { steer: async () => true });
  let state = c.observationSnapshot(b);
  assert.equal(state.accounting.status, 'unknown');
  assert.equal(state.accounting.expected, 1);
  assert.equal(state.accounting.covered, 0);
  assert.equal(state.refusalReason, 'accounting-unknown');
  await c.usage(b, {
    activity: 'request',
    provider: 'vendor',
    model: 'a',
    tokens: { ...emptyTokens(), input: 1250000 },
    semantics: exclusiveTokens
  });
  c.finish(b, 'done');
  state = c.observationSnapshot(b);
  assert.deepEqual(state.accounting, {
    status: 'known',
    basis: 'exact',
    approximateUSD: null,
    expected: 1,
    covered: 1,
    estimatedUSD: '1.250000000',
    knownSubtotalUSD: '1.250000000',
    unknownCount: 0,
    unknownHash: null,
    provisional: false,
    inflight: 0
  });
  assert.equal(state.refusalReason, null);
});
test('replayed native usage retains its original price snapshot after catalog refresh', async t => {
  const f = fixture(t, 'HURRYUP $5'),
    { c, b } = f;
  let rate = 1;
  c.price = async (provider, model) =>
    snapshot({ vendor: { models: { a: { cost: { input: rate, output: rate } } } } }, provider, model, '2026-09-22T00:00:00.000Z');
  await c.select(b, { provider: 'vendor', model: 'a' });
  assert.equal(c.runtime.read(b.root).intent.limits.cost, '5000000000');
  const observation = {
    activity: 'response',
    provider: 'vendor',
    model: 'a',
    tokens: { ...emptyTokens(), input: 1000000 },
    semantics: exclusiveTokens
  };
  await c.usage(b, observation);
  rate = 99;
  const replay = await c.usage(b, observation);
  assert.equal(replay.duplicate, true);
  const state = c.runtime.read(b.root);
  assert.equal(state.ledger.response.conflict, false);
  assert.equal(total(state.ledger).amount, '1000000000');
});
test('R16: different child model and root model switch use per-request snapshots', async t => {
  const f = fixture(t, 'HURRYUP $5'),
    { c, b } = f;
  const data = { vendor: { models: { a: { cost: { input: 1, output: 2 } }, b: { cost: { input: 3, output: 4 } } } } };
  c.price = async (provider, model) => snapshot(data, provider, model, '2026-09-22T00:00:00.000Z');
  await c.select(b, { provider: 'vendor', model: 'a' });
  assert.equal(c.runtime.read(b.root).intent.limits.cost, '5000000000');
  const child = c.attach(b, 'child');
  for (const [binding, activity, model] of [
    [child, 'child-b', 'b'],
    [b, 'root-b', 'b']
  ]) {
    await c.expect(binding, activity, { provider: 'vendor', model });
    const result = await c.usage(binding, {
      activity,
      provider: 'vendor',
      model,
      tokens: { ...emptyTokens(), input: 1000000 },
      semantics: exclusiveTokens
    });
    assert.equal(result.error, undefined);
  }
  const state = c.runtime.read(b.root);
  assert.equal(state.activities['child-b'].price.model, 'b');
  assert.equal(state.activities['root-b'].price.model, 'b');
  assert.equal(total(state.ledger, state.expected).known, true);
  assert.equal(total(state.ledger, state.expected).amount, '6000000000');
});
