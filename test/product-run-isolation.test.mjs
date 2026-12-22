import { beginSessionAbort } from '../integrations/routing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Controller } from '../integrations/common.mjs';
import { hook } from '../integrations/hooks.mjs';
import { handle as copilot } from '../integrations/copilot.mjs';
import { controllerConfig, testDirectory, isolateConfig, testClock } from './product-harness.mjs';
import { dispatch } from '../src/runtime.mjs';

function fixture(t, host = 'opencode') {
  const dir = testDirectory(t, 'isolated-runs-');
  isolateConfig(t, dir, true);
  const clock = testClock();
  const config = controllerConfig(dir, host, { installationId: 'test' });
  const make = () => new Controller(config, { now: clock.now });
  const c = make();
  c.t3Found = null;
  const a = c.receive('root', 'first', 'HURRY UP 1m kill');
  return { c, a, make, ...clock };
}

test('a receipt writer can commit unrelated work while another run is locked', t => {
  const { c, a } = fixture(t);
  const b = c.receive('other', 'second', 'HURRY UP 1m');
  const store = c.runtime.store;
  store.transaction(a.root, value => {
    const result = c.event(b, { id: 'free', type: 'boundary', work: 'task' });
    assert.equal(result.allow, true, result.error);
    return { value };
  });
  assert.ok(c.runtime.read(b.root).events.free);
});

test('a conflicting attachment never creates a participant on the losing receipt', t => {
  const { c, a } = fixture(t);
  const b = c.receive('other', 'second', 'HURRY UP 1m');
  c.attach(a, 'kid');
  assert.throws(() => c.attach(b, 'kid'), { code: 'binding' });
  assert.equal(c.runtime.read(b.root).people.kid, undefined);
  assert.deepEqual(c.lookup('kid').root, a.root);
});

test('interrupted helper publication recovers the original claim after the membership write', t => {
  const { c, a, make } = fixture(t);
  const transaction = c.bindings.transaction.bind(c.bindings);
  t.mock.method(c.bindings, 'transaction', (key, ...rest) => {
    if (key.session === 'kid' && c.runtime.read(a.root).people.kid) throw new Error('interrupted');
    return transaction(key, ...rest);
  });
  assert.throws(() => c.attach(a, 'kid'), /interrupted/);
  const other = make();
  assert.deepEqual(other.lookup('kid')?.root, a.root);
  assert.deepEqual(other.lookup('kid', 'attached'), other.lookup('kid'));
  assert.equal(other.runtime.read(a.root).people.kid.active, true);
});

test('a late finish cannot close a newer execution or a different control generation', t => {
  const { c, a } = fixture(t);
  const original = structuredClone(a);
  c.finish(a, 'stop');
  const resumed = c.continueRoot('root', 'second');
  assert.equal(c.finish(original, 'late').stale, true);
  assert.ok(c.active(resumed));
  assert.ok(resumed.runId);
  assert.equal(resumed.runId, a.runId);
  assert.ok(resumed.epoch > original.epoch);
  assert.equal(c.runtime.event(a.root, { id: 'missing', type: 'finish', agent: a.agent }).stale, true);
  assert.equal(c.event(resumed, { id: 'future', type: 'finish', epoch: resumed.epoch + 1 }).stale, true);
  assert.equal(c.event(resumed, { id: 'other', type: 'finish', controlGeneration: 99 }).stale, true);
  assert.ok(c.active(resumed));
});

test('a claimed stop resolving after resumption cannot stop the new execution', async t => {
  const { c, a, advance } = fixture(t);
  advance(61000);
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const work = dispatch(
    c.runtime,
    a.root,
    { id: 'expired', type: 'boundary', agent: a.agent, work: 'task' },
    {
      stop: async () => {
        started.resolve();
        return pending.promise;
      },
      steer: async () => true
    }
  );
  await started.promise;
  const expired = c.lookup('root');
  c.finish(expired, 'interrupted');
  const resumed = c.continueRoot('root', 'second');
  pending.resolve(true);
  await work;
  assert.equal(c.active(resumed), true);
  assert.equal(c.runtime.read(a.root).people.root.stop, 'requested');
  assert.ok(expired.controlGeneration > a.controlGeneration);
  assert.ok(
    c.runtime
      .effects(a.root)
      .filter(e => e.epoch === a.epoch)
      .every(e => e.status === 'superseded')
  );
});

test('withdrawal invalidates pending effects and forbids late helper admission', t => {
  const { c, a, advance } = fixture(t);
  advance(40000);
  c.event(a, { id: 'work', type: 'boundary', work: 'task' });
  const closed = c.receive('root', 'off', 'HURRY UP OFF');
  const r = c.runtime.receipt(a.root);
  assert.equal(r.closed.reason, 'user-withdrawn');
  assert.ok(r.state.controlGeneration > a.controlGeneration);
  assert.equal(closed.runId, a.runId);
  assert.ok(Object.values(r.effects).every(e => e.status === 'superseded'));
  assert.throws(() => c.attach(a, 'kid'));
  assert.equal(c.lookup('kid'), null);
});

for (const host of ['claude', 'codex'])
  test(host + ' ignores stale SessionEnd after a different host reuses the session', async t => {
    const { c, a, make } = fixture(t, host);
    const fresh = make();
    fresh.t3Found = null;
    fresh.hostProcess = { pid: 4321, boot: 'test', mono: 123 };
    fresh.hostLookup = null;
    c.hostLookup = null;
    c.hostProcess = { pid: 1234, boot: 'test', mono: 100 };
    c.seenHost(a);
    const b = fresh.receive('root', 'next', 'HURRY UP 5m');
    const kid = fresh.attach(b, 'kid');
    const end = { session_id: 'root', hook_event_name: 'SessionEnd', reason: 'other' };
    await hook(c, end);
    assert.equal(fresh.active(b), true);
    assert.equal(fresh.active(kid), true);
    await hook(fresh, end);
    assert.equal(fresh.active(b), false);
    assert.equal(fresh.active(kid), false);
  });

test('Copilot cannot revive, use or stop a helper from a different parent root', async t => {
  const { c, a } = fixture(t, 'copilot');
  const kid = c.attach(a, 'kid');
  c.finish(kid, 'done');
  const b = c.receive('other', 'second', 'HURRY UP 5m');
  const input = { sessionId: b.session, agentId: 'kid' };
  await copilot(c, { ...input, hookEventName: 'subagentStart' });
  assert.equal(c.active(kid), false);
  const out = await copilot(c, { ...input, hookEventName: 'preToolUse', toolName: 'bash', toolArgs: {} });
  assert.equal(out.permissionDecision, 'deny');
  c.revive(kid, 'valid');
  await copilot(c, { ...input, hookEventName: 'subagentStop' });
  assert.equal(c.active(kid), true);
});

test('a failed receipt write leaves no authoritative helper and a retry can claim it', t => {
  const { c, a, make } = fixture(t);
  const other = c.receive('second', 'other', 'HURRY UP 5m');
  t.mock.method(c.runtime, 'event', () => ({ error: 'failed' }));
  assert.throws(() => c.attach(a, 'child'), { code: 'parentage' });
  const next = make();
  assert.equal(next.lookup('child'), null);
  assert.equal(next.runtime.read(a.root).people.child, undefined);
  assert.equal(next.attach(other, 'child').runId, other.runId);
});

test('another process cannot reassign a native session while its abort is outstanding', async t => {
  const { c, a, make, advance } = fixture(t);
  const kid = c.attach(a, 'child', 'turn-a');
  const b = c.receive('other', 'second', 'HURRY UP 5m');
  const released = Promise.withResolvers();
  advance(61000);
  c.event(a, { id: 'stop', type: 'boundary', work: 'task' });
  const effect = c.runtime.effects(a.root).find(e => e.kind === 'stop' && e.agent === kid.agent);
  const claim = c.runtime.claim(a.root, effect.id);
  assert.equal(
    beginSessionAbort(c, a.root, claim, () => released.promise),
    true
  );
  const next = make();
  assert.throws(() => next.attach(b, 'child', 'turn-b'), { code: 'abort' });
  assert.equal(next.runtime.read(b.root).people.child, undefined);
  released.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(next.attach(b, 'child', 'turn-b').runId, b.runId);
  assert.equal(
    beginSessionAbort(c, a.root, claim, () => assert.fail()),
    false
  );
});

test('stale settlement can retire only obligations of its own execution', async t => {
  const { c, a } = fixture(t);
  const register = (b, activity) => c.event(b, { id: 'register-' + activity, type: 'expect', pending: true, activity });
  register(a, 'original');
  c.finish(a, 'done');
  const next = c.continueRoot('root', 'next');
  register(next, 'recent');
  assert.equal(c.event(a, { id: 'late', type: 'attempt-end', activity: 'recent' }).stale, true);
  await c.settleInflight(a, 'settling');
  assert.deepEqual(c.runtime.read(a.root).inflight, { recent: next.agent });
});

test('a fresh controller cannot attribute an anonymous exit after native identity reuse', async t => {
  const { c, a, make } = fixture(t, 'claude');
  c.finish(a, 'end');
  const next = c.receive(a.session, 'new', 'HURRY UP 4m');
  const late = make();
  late.hostLookup = null;
  const end = { hook_event_name: 'SessionEnd', reason: 'other', session_id: a.session };
  await hook(late, end);
  assert.ok(c.active(next));
  await hook(late, { ...end, prompt_id: next.turn });
  assert.equal(c.active(next), false);
});

test('host confirmation settles a claimed stop atomically and rejects stale stop results', t => {
  const { c, a, advance } = fixture(t);
  advance(61000);
  c.event(a, { id: 'stop', type: 'boundary', work: 'task' });
  const effect = c.runtime.effects(a.root).find(e => e.kind === 'stop');
  const claim = c.runtime.claim(a.root, effect.id);
  const current = c.lookup(a.session);
  const event = { id: 'stale', type: 'stop-result', confirmed: true, agent: a.agent, controlGeneration: current.controlGeneration };
  assert.equal(c.runtime.event(a.root, event).stale, true);
  assert.equal(c.runtime.event(a.root, { ...event, epoch: current.epoch, controlGeneration: a.controlGeneration }).stale, true);
  assert.ok(c.active(current));
  c.confirmStop(current, 'confirmed');
  assert.equal(c.active(current), false);
  assert.equal(c.runtime.effects(a.root).find(e => e.claim === claim.claim).status, 'confirmed');
  c.runtime.acknowledge(a.root, claim, 'unconfirmed');
  assert.equal(c.runtime.effects(a.root).find(e => e.claim === claim.claim).status, 'confirmed');
});

test('a late callback for an earlier delivery claim cannot replace its retry', t => {
  const { c, a, advance } = fixture(t);
  advance(61000);
  c.event(a, { id: 'stop', type: 'boundary', work: 'task' });
  const effect = c.runtime.effects(a.root).find(e => e.kind === 'stop');
  const first = c.runtime.claim(a.root, effect.id);
  const second = c.runtime.claim(a.root, effect.id, { retryUnconfirmed: true });
  assert.equal(c.runtime.acknowledge(a.root, first, 'confirmed').status, 'superseded');
  assert.equal(c.runtime.effects(a.root).find(e => e.claim === second.claim).status, 'unconfirmed');
});

test('reviving a helper leaves the previous execution binding unchanged', t => {
  const { c, a } = fixture(t);
  const kid = c.attach(a, 'child');
  const original = structuredClone(kid);
  c.finish(kid, 'end');
  const next = c.revive(kid, 'later');
  assert.deepEqual(kid, original);
  assert.equal(next.epoch, original.epoch + 1);
  assert.equal(c.finish(kid, 'stale').stale, true);
  assert.ok(c.active(next));
});
