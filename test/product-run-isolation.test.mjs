import { beginSessionAbort } from '../integrations/routing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Controller } from '../integrations/common.mjs';
import { hook } from '../integrations/hooks.mjs';
import { handle as copilot } from '../integrations/copilot.mjs';
import { handle as antigravity } from '../integrations/antigravity.mjs';
import { handle as grok } from '../integrations/grok.mjs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deterministicFixture, controllerConfig, testDirectory, isolateConfig, testClock } from './product-harness.mjs';
import { windowsBoot } from '../src/store.mjs';
import { dispatch, invalidateControl } from '../src/runtime.mjs';

function fixture(t, host = 'opencode', prompt = 'HURRY UP 1m kill') {
  const dir = testDirectory(t, 'isolated-runs-');
  isolateConfig(t, dir, true);
  const clock = testClock();
  const config = controllerConfig(dir, host, { installationId: 'test' });
  const make = () => new Controller(config, { now: clock.now });
  const c = make();
  c.t3Found = null;
  const a = c.receive('root', 'first', prompt);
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
  test(host + ' accepts a parent exit across Windows boot clock jitter only for the same parent and boot', async t => {
    const { c, make, clock } = fixture(t, host);
    function windowsParent(controller, pid) {
      controller.hostLookup = null;
      controller.commandPid = pid;
      const origin = controller.commandOrigin.bind(controller);
      controller.commandOrigin = (parent, legacy) => origin(parent, legacy, 'win32');
    }
    windowsParent(c, process.pid);
    // Two hook processes estimate the same boot just either side of a minute boundary.
    const minute = 1800000000000;
    clock.boot = windowsBoot(minute - 1, 60);
    const root = c.receive('session', 'turn', 'HURRY UP 5m');
    const child = c.attach(root, 'child');
    const end = { session_id: root.session, hook_event_name: 'SessionEnd', reason: 'other' };
    const exit = async (pid, offset) => {
      const fresh = make();
      windowsParent(fresh, pid);
      clock.boot = windowsBoot(minute + offset, 60);
      await hook(fresh, end);
      return [c.active(root), c.active(child)];
    };
    assert.deepEqual(await exit(process.pid + 1, 1), [true, true]);
    assert.deepEqual(await exit(process.pid, 120000), [true, true]);
    assert.deepEqual(await exit(process.pid, 1), [false, false]);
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

for (const [host, handle, stop] of [
  ['copilot', copilot, { hookEventName: 'agentStop', sessionId: 'root' }],
  ['antigravity', antigravity, { hook_event_name: 'Stop', conversationId: 'root', terminationReason: 'NO_TOOL_CALL' }],
  ['grok', grok, { hookEventName: 'Stop', sessionId: 'root', reason: 'end_turn' }],
  ['cursor', grok, { hook_event_name: 'stop', conversation_id: 'root', status: 'completed' }]
])
  test(`${host} finishes when the persistent stop attempt first observes expiry`, async t => {
    const { c, a, advance } = fixture(t, host, 'PERSIST 1m');
    assert.equal(c.runtime.read(a.root).intent.persistent, true);
    advance(61000);
    await handle(c, stop);
    const state = c.runtime.read(a.root);
    assert.ok(Object.keys(state.events).some(id => id.startsWith('stop-attempt:')));
    assert.equal(state.triggered, true);
    assert.equal(state.people[a.agent].active, false);
  });

for (const path of ['supersede', 'teardownNow', 'endHelpers'])
  test(`${path} finishes all participants when settling a request first observes expiry`, async t => {
    const { c, a, advance } = fixture(t, 'opencode', 'HURRY UP 1m');
    const last = path === 'supersede' ? a : c.attach(c.attach(a, 'child'), 'leaf');
    await c.expect(last, 'outstanding');
    advance(61000);
    if (path === 'supersede') await c.supersede(a.session, 'next');
    else if (path === 'teardownNow') c.teardownNow();
    else {
      await c.endHelpers(a, 'exit');
      c.finish(a, 'exit');
    }
    const state = c.runtime.read(a.root);
    assert.equal(state.triggered, true);
    assert.deepEqual(state.inflight, {});
    assert.deepEqual(
      Object.keys(state.people).filter(agent => state.people[agent].active),
      []
    );
  });

test('Claude SessionEnd finishes after helper settlement first observes expiry', async t => {
  const { c, a, advance } = fixture(t, 'claude', 'HURRY UP 1m');
  const child = c.attach(a, 'child');
  await c.expect(child, 'last');
  advance(61000);
  await hook(c, { hook_event_name: 'SessionEnd', session_id: a.session, prompt_id: a.turn, reason: 'other' });
  assert.deepEqual(c.runtime.read(a.root).inflight, {});
  assert.equal(c.active(child), false);
  assert.equal(c.active(a), false);
});

test('expiry belongs only to the binding that crossed it, including through settlement', async t => {
  const { c, a, advance } = fixture(t);
  const other = c.lookup(a.session);
  await c.expect(a, 'last');
  advance(61000);
  await c.settleInflight(a, 'exit');
  assert.equal(c.finish(other, 'concurrent').stale, true);
  assert.equal(c.active(a), true);
  assert.equal(c.finish(a, 'exit').stale, undefined);
  assert.equal(c.active(a), false);
});

for (const change of ['run', 'epoch', 'revision', 'withdrawal'])
  test(`a binding that observed expiry loses authority after a concurrent ${change}`, async t => {
    const { c, a, advance } = fixture(t, 'claude', 'HURRY UP 1m');
    advance(61000);
    assert.equal((await c.expect(a, 'last')).advancedControl, 1);
    if (change === 'run') c.runtime.store.transaction(a.root, value => ({ value: { ...value, runId: 'another-run' } }));
    else if (change === 'epoch') {
      c.finish(c.lookup(a.session), 'interrupted');
      assert.ok(c.continueRoot(a.session, 'resumed').epoch > a.epoch);
    } else {
      c.receive(a.session, 'change', change === 'revision' ? 'HURRY UP SET 5m' : 'HURRY UP OFF');
      assert.equal(c.runtime.read(a.root).controlGeneration, 2);
    }
    const before = c.runtime.read(a.root);
    assert.equal(c.finish(a, 'late').stale, true);
    assert.deepEqual(c.runtime.read(a.root), before);
  });

test('a stale persistent stop cannot request more work after a limit revision', async t => {
  const { c, a } = fixture(t, 'claude', 'PERSIST 1m');
  c.receive(a.session, 'change', 'PERSIST SET 5m');
  const before = c.runtime.read(a.root);
  assert.equal(before.controlGeneration, 1);
  assert.equal((await c.stopAttempt(a)).allowStop, true);
  assert.equal(c.finish(a, 'late').stale, true);
  assert.deepEqual(c.runtime.read(a.root), before);
});

test('a revision during helper settlement prevents the old cleanup from finishing the helper or root', async t => {
  const { c, a, advance } = fixture(t, 'claude', 'HURRY UP 1m');
  const child = c.attach(a, 'child');
  await c.expect(child, 'last');
  advance(61000);
  const settle = c.settleInflight.bind(c);
  t.mock.method(c, 'settleInflight', async (...args) => {
    await settle(...args);
    c.receive(a.session, 'revision', 'HURRY UP SET 5m');
  });
  await c.endHelpers(a, 'exit');
  assert.equal(c.runtime.read(a.root).controlGeneration, 2);
  assert.equal(c.finish(a, 'late').stale, true);
  assert.ok(c.active(child));
  assert.ok(c.active(a));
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

test('delayed Copilot subagentStop cannot finish a second execution for the same parent', async t => {
  const { c, a, make } = fixture(t, 'copilot');
  const base = { sessionId: a.session, agentId: 'same-child', parentAgentId: a.agent };
  const send = (hookEventName, timestamp) => copilot(make(), { ...base, hookEventName, timestamp });
  await send('subagentStart', 100);
  const first = c.lookup(base.agentId);
  await send('subagentStop', 150);
  assert.equal(c.active(first), false);
  await send('subagentStart', 200);
  const next = c.lookup(base.agentId);
  assert.equal(next.epoch, first.epoch + 1);
  for (const old of [150, 200]) {
    await send('subagentStop', old);
    assert.ok(c.active(next));
  }
  await send('subagentStop');
  assert.ok(c.active(next));
  await send('subagentStop', 250);
  assert.equal(c.active(next), false);
});

test('a reused Copilot helper with no start timestamp waits for an authoritative parent exit', async t => {
  const { c, a } = fixture(t, 'copilot');
  const base = { sessionId: a.session, agentId: 'kid' };
  const send = hookEventName => copilot(c, { ...base, hookEventName });
  await send('subagentStart');
  await send('subagentStop');
  await send('subagentStart');
  const kid = c.lookup('kid');
  assert.ok(c.active(kid));
  await send('subagentStop');
  assert.ok(c.active(kid));
  await copilot(c, { hookEventName: 'sessionEnd', sessionId: a.session });
  assert.equal(c.active(kid), false);
});

test('v3 event replay accepts a missing initial epoch but rejects changed contents and later epochs', t => {
  const { c, a } = fixture(t);
  const event = { type: 'boundary', id: 'legacy', work: 'task', agent: a.agent };
  assert.equal(c.runtime.event(a.root, event).allow, true);
  const before = c.runtime.read(a.root);
  assert.equal(c.event(a, event).duplicate, true);
  assert.deepEqual(c.runtime.read(a.root), before);
  assert.equal(c.event(a, { ...event, work: 'delegate' }).error, 'event-conflict');
  c.finish(a, 'ended');
  const next = c.continueRoot(a.session, 'resumed');
  assert.equal(next.epoch, 1);
  assert.equal(c.event(next, event).error, 'event-conflict');
});

for (const [title, superseded] of [
  ['final transcript accounting crossing the limit lets Stop finish that execution', false],
  ['Stop cannot inherit a concurrent change of control while settling final usage', true]
])
  test(title, async t => {
    const f = deterministicFixture(t, 'codex', 'final-usage', { home: true });
    const c = new Controller(f.config, f.options);
    c.t3Found = null;
    const b = c.receive('root', 'last', 'HURRY UP 1m $2');
    const path = join(f.dir, 'last.jsonl');
    writeFileSync(
      path,
      [
        { type: 'session_meta', payload: { id: 'root', cli_version: '0.157.0', model_provider: 'fixture' } },
        { type: 'turn_context', payload: { turn_id: 'last', model: 'model' } },
        {
          type: 'token_usage_record',
          payload: {
            thread_id: 'root',
            turn_id: 'last',
            response_id: 'final',
            usage: { input_tokens: 123, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 }
          }
        }
      ]
        .map(row => JSON.stringify(row) + '\n')
        .join('')
    );
    if (superseded) {
      // Invalidate the captured callback before its first accounting event.
      const select = c.select.bind(c);
      t.mock.method(c, 'select', (...args) => {
        c.runtime.store.transaction(b.root, value => {
          invalidateControl(value);
          return { value };
        });
        return select(...args);
      });
    }
    f.advance(61000);
    await hook(c, {
      hook_event_name: 'Stop',
      session_id: b.session,
      turn_id: b.turn,
      transcript_path: path,
      last_assistant_message: 'Done.'
    });
    const state = c.runtime.read(b.root);
    assert.equal(state.triggered, true);
    assert.equal(state.controlGeneration, b.controlGeneration + (superseded ? 2 : 1));
    assert.ok(Object.values(state.ledger).some(entry => entry.observation.tokens.input === 123));
    assert.equal(state.people[b.agent].active, superseded);
  });
