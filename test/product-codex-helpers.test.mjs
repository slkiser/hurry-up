import test from 'node:test';
import assert from 'node:assert/strict';
import { uninstall, status } from '../installer/lifecycle.mjs';
import { hash } from '../src/value.mjs';
import { fixture, installedFixture, codex, reason, denied, OTHER, UNKNOWN, UNMATCHED, ELSEWHERE } from './codex-test-helpers.mjs';

for (const records of ['paginated', 'legacy', '0.147.0'])
  for (const order of ['early', 'late']) {
    test(`Codex v2: a helper joins the request whose turn spawned it, from Codex's own records (${order} start, ${records} records)`, async t => {
      const f = installedFixture(t),
        x = codex(f, records);
      await x.spawn(f.root, 'spawn');
      const child = x.create(f.root, 'spawn', 'child');
      if (order === 'early') {
        assert.notEqual((await x.start(child)).continue, false);
        await x.result(f.root, 'spawn');
      } else {
        await x.result(f.root, 'spawn');
        assert.notEqual((await x.start(child)).continue, false);
      }
      assert.equal(await x.charged('child'), hash(f.binding.root));
      assert.equal(x.rows()[hash('spawn')].child, 'child', 'the spawn records the helper it made');
    });
  }

for (const records of ['paginated', 'legacy', '0.147.0'])
  for (const order of ['early', 'late']) {
    test(`Codex v2: a helper given an ended helper's name joins its own request (${order} start, ${records} records)`, async t => {
      const f = await fixture(t),
        x = codex(f, records);
      await x.spawn(f.root, 'spawn');
      const first = x.create(f.root, 'spawn', 'child');
      await x.result(f.root, 'spawn');
      await x.start(first);
      await x.stop(first);
      await x.end(f.root);
      const next = await x.request('new-turn');
      assert.notDeepEqual(next.root, f.binding.root);
      await x.spawn(next.parent, 'new-spawn');
      const child = x.create(next.parent, 'new-spawn', 'new-child');
      if (order === 'early') {
        assert.notEqual((await x.start(child)).continue, false);
        await x.result(next.parent, 'new-spawn');
      } else {
        await x.result(next.parent, 'new-spawn');
        assert.notEqual((await x.start(child)).continue, false);
      }
      assert.equal(await x.charged('new-child'), hash(next.root), 'the reused name spends the new request');
      assert.equal(f.c.runtime.read(next.root).intent.limits.timeMs, 120000);
    });
  }

// Hurry Up's clock and the helper's rollout timestamp are host wall time at millisecond precision: a step or a tie must not
// move a helper. The first request leaves a spawn whose helper's thread ended before its start hook ran, and a failed spawn.
for (const skew of ['backward', 'equal', 'forward']) {
  test(`Codex v2: a host clock step or tie never moves a helper to another request (${skew})`, async t => {
    const f = await fixture(t),
      x = codex(f);
    await x.spawn(f.root, 'lost');
    x.create(f.root, 'lost', 'lost-child');
    await x.result(f.root, 'lost');
    await x.spawn(f.root, 'failed');
    x.output('failed', 'fork_context is not supported in MultiAgentV2; use fork_turns instead');
    await x.end(f.root);
    const next = await x.request('new-turn');
    await x.spawn(next.parent, 'new-spawn');
    const at = x.rows()[hash('lost')]?.at ?? Date.now();
    const born = new Date(skew === 'backward' ? Date.now() - 3600000 : skew === 'forward' ? Date.now() + 3600000 : at).toISOString();
    const child = x.create(next.parent, 'new-spawn', 'new-child', { born });
    assert.notEqual((await x.start(child)).continue, false, 'the helper is not refused');
    await x.result(next.parent, 'new-spawn');
    assert.equal(await x.charged('new-child'), hash(next.root), 'the helper spends the request that spawned it');
  });
}

// Codex 0.166.0 runs no PostToolUse for a failed call (registry.rs): the spawn leaves only its output in the session file.
for (const records of ['paginated', 'legacy', '0.147.0', 'none']) {
  test(`Codex v2: a failed spawn (no result hook) neither blocks nor takes the next request's helper (${records} records)`, async t => {
    const f = await fixture(t),
      x = codex(f, records);
    await x.spawn(f.root, 'failed');
    x.output('failed', 'fork_context is not supported in MultiAgentV2; use fork_turns instead');
    await x.end(f.root);
    const next = await x.request('new-turn');
    await x.spawn(next.parent, 'new-spawn');
    const child = x.create(next.parent, 'new-spawn', 'new-child');
    assert.notEqual((await x.start(child)).continue, false, "the next request's early helper is not refused");
    await x.result(next.parent, 'new-spawn');
    assert.equal(await x.charged('new-child'), hash(next.root));
    assert.equal(x.rows()[hash('failed')], undefined, 'the failed spawn is settled from its output and dropped');
  });
}

// An interrupt cancels a running spawn, which may already have made a helper: such a spawn is never taken for failed.
for (const records of ['paginated', 'legacy', 'none']) {
  test(`Codex v2: an interrupted spawn is kept, and counts only where Codex's records do not name the helper's spawn (${records} records)`, async t => {
    const f = await fixture(t),
      x = codex(f, records);
    await x.spawn(f.root, 'cut');
    x.output('cut', 'aborted by user after 0.1s');
    x.abort(f.root);
    const next = await x.request('new-turn');
    await x.spawn(next.parent, 'new-spawn');
    assert.ok(x.rows()[hash('cut')], 'the interrupted spawn is kept');
    const output = await x.start(x.create(next.parent, 'new-spawn', 'new-child'));
    if (records === 'none') {
      // Either request's spawn could have made it: refused, never charged by guess.
      assert.equal(output.continue, false);
      assert.match(output.stopReason, UNMATCHED);
      assert.equal(f.c.lookup('new-child'), null);
      return;
    }
    assert.notEqual(output.continue, false);
    await x.result(next.parent, 'new-spawn');
    assert.equal(await x.charged('new-child'), hash(next.root));
  });
}

for (const recorded of [true, false]) {
  test(`Codex v2: concurrent spawns in one turn each record their own helper (${recorded ? 'spawn records written' : 'only turn attribution'} at the starts)`, async t => {
    const f = await fixture(t),
      x = codex(f);
    await x.spawn(f.root, 'a', '/root/a');
    await x.spawn(f.root, 'b', '/root/b');
    const a = x.create(f.root, 'a', 'child-a', { path: '/root/a', unrecorded: !recorded }),
      b = x.create(f.root, 'b', 'child-b', { path: '/root/b', unrecorded: !recorded });
    assert.notEqual((await x.start(b)).continue, false);
    assert.notEqual((await x.start(a)).continue, false);
    if (!recorded) {
      x.record(f.root, 'a', 'child-a', '/root/a');
      x.record(f.root, 'b', 'child-b', '/root/b');
    }
    await x.result(f.root, 'b', '/root/b');
    await x.result(f.root, 'a', '/root/a');
    assert.deepEqual([await x.charged('child-a'), await x.charged('child-b')], [hash(f.binding.root), hash(f.binding.root)]);
    assert.deepEqual([x.rows()[hash('a')].child, x.rows()[hash('b')].child], ['child-a', 'child-b']);
  });
}

// The copied history names the parent's own turns, which name another parent turn.
for (const records of ['paginated', 'legacy']) {
  test(`Codex v2: a forked helper is matched from its own first turn, not the parent history copied into its file (${records})`, async t => {
    const f = await fixture(t),
      x = codex(f, records);
    await x.spawn(f.root, 'spawn');
    const child = x.create(f.root, 'spawn', 'child', { fork: true, unrecorded: true });
    assert.notEqual((await x.start(child)).continue, false);
    x.record(f.root, 'spawn', 'child');
    await x.result(f.root, 'spawn');
    assert.equal(await x.charged('child'), hash(f.binding.root));
    assert.equal(x.rows()[hash('spawn')].child, 'child');
  });
}

test("Codex v2: in a forked helper's file without the record where its own history begins, no copied turn is taken for its first", async t => {
  const f = await fixture(t),
    x = codex(f);
  await x.spawn(f.root, 'spawn');
  // The copied turns name the parent's turn, as the helper's own first turn would: none of them is read.
  const copied = x.create(f.root, 'spawn', 'child', { fork: true, boundary: false, unrecorded: true });
  await x.end(f.root);
  const next = await x.request('new-turn');
  await x.spawn(next.parent, 'new-spawn');
  // With the parent's record of the spawn, that record decides.
  x.record(f.root, 'spawn', 'child');
  assert.notEqual((await x.start(copied)).continue, false);
  assert.equal(await x.charged('child'), hash(f.binding.root));
});

// Codex runs a helper's start hook in the first of its turns to reach it (hook_runtime.rs run_pending_session_start_hooks): an
// interrupt during the first turn's startup skips it (tasks/regular.rs), and the next turn, which a message started, runs it.
// The helper's first turn is still its spawn's, and the helper belongs to its spawn's request.
for (const named of [true, false]) {
  test(`Codex v2: a start hook an interrupt moved to a later turn joins the helper's spawn; that turn ${named ? 'started by another request under a limit is refused' : 'naming no request continues'}`, async t => {
    const f = await fixture(t),
      x = codex(f);
    // Request A's spawn made its helper but was interrupted before recording it; the helper's first turn ended at startup.
    await x.spawn(f.root, 'a');
    const first = x.create(f.root, 'a', 'child', { unrecorded: true });
    x.output('a', 'aborted by user after 0.1s');
    x.abort(f.root);
    // Request B admits a spawn of its own. Its message to A's helper names a path no record of A's spawn gives: refused.
    const next = await x.request('new-turn');
    await x.spawn(next.parent, 'b', '/root/other');
    assert.match((await x.followup(next.parent, 'follow')).hookSpecificOutput?.permissionDecisionReason ?? '', UNKNOWN);
    // Had the message reached the helper anyway, its turn runs the pending start hook.
    const resumed = x.later(first, 'child-turn-2', named ? next.parent : null),
      output = await x.start(resumed);
    assert.equal(x.rows()[hash('a')]?.child, 'child', "A's spawn records its helper");
    assert.equal(x.rows()[hash('b')]?.child, undefined, "B's spawn is not given A's helper");
    assert.equal(f.c.lookup('child').root.turn, f.binding.root.turn, 'the helper belongs to A');
    if (named) {
      assert.equal(output.continue, false);
      assert.match(output.stopReason, ELSEWHERE);
      assert.deepEqual(await x.use(resumed), { root: null, allowed: false }, 'refused before any boundary');
    } else {
      assert.notEqual(output.continue, false);
      assert.deepEqual(await x.use(resumed), { root: hash(f.binding.root), allowed: true });
    }
    // B's own helper still joins B's spawn.
    const own = x.create(next.parent, 'b', 'other', { path: '/root/other' });
    assert.notEqual((await x.start(own)).continue, false);
    await x.result(next.parent, 'b', '/root/other');
    assert.equal(x.rows()[hash('b')].child, 'other');
    assert.equal(await x.charged('other'), hash(next.root));
  });
}

// A helper belongs to the request whose spawn made it. Its later turn started by that request continues it there; a message
// from another request is refused while either has a limit, by the helper's path (absolute or relative) or thread id.
for (const records of ['paginated', 'legacy']) {
  test(`Codex v2: a helper's later turn its own request starts continues it; another request's message to it is refused (${records})`, async t => {
    const f = await fixture(t),
      x = codex(f, records);
    await x.spawn(f.root, 'spawn');
    const child = x.create(f.root, 'spawn', 'child');
    await x.result(f.root, 'spawn');
    await x.start(child);
    await x.stop(child);
    assert.equal(denied(await x.followup(f.root, 'follow-1')), false);
    const again = x.later(child, 'child-turn-2', f.root);
    assert.deepEqual(await x.use(again), { root: hash(f.binding.root), allowed: true }, 'resumed under its own request');
    await x.stop(again);
    await x.end(f.root);
    const next = await x.request('new-turn');
    for (const target of ['/root/review', 'review', 'child'])
      assert.match(reason(await x.followup(next.parent, `follow-${target}`, target)), OTHER, target);
    // Codex's record of a turn another request started (a message Hurry Up did not see): the helper is not resumed, and stays A's.
    const third = x.later(child, 'child-turn-3', next.parent);
    assert.deepEqual(await x.use(third), { root: null, allowed: false }, 'refused before any boundary');
    assert.equal(f.c.lookup('child').root.turn, f.binding.root.turn, "the helper stays A's");
    assert.equal(f.c.runtime.read(next.root).people.child, undefined, 'B never has the helper');
    assert.equal((await x.use(again)).root, hash(f.binding.root), 'a late hook of its earlier turn stays with A');
  });
}

// Codex names the root request turn a helper's turn descends from, also for a message from another helper. The original
// parent's activity does not decide a revival: the turn Codex records does.
for (const sibling of ['same request', 'another request']) {
  test(`Codex v2: a helper's message to a helper of ${sibling === 'same request' ? 'the same request' : 'another request'} is ${sibling === 'same request' ? 'allowed, and resumes it after the root has finished' : 'refused'}`, async t => {
    const f = await fixture(t),
      x = codex(f);
    await x.spawn(f.root, 'spawn');
    const child = x.create(f.root, 'spawn', 'child');
    await x.result(f.root, 'spawn');
    await x.start(child);
    await x.stop(child);
    const owner =
      sibling === 'same request' ? { parent: f.root, root: f.binding.root } : (await x.end(f.root), await x.request('new-turn'));
    await x.spawn(owner.parent, 'sibling-spawn', '/root/sibling');
    const helper = x.create(owner.parent, 'sibling-spawn', 'sibling', { path: '/root/sibling' });
    await x.start(helper);
    await x.result(owner.parent, 'sibling-spawn', '/root/sibling');
    if (sibling === 'same request') {
      await x.end(f.root);
      assert.equal(f.c.active(f.c.require('family')), false, 'the root has finished');
    }
    const out = await x.message(helper, 'collaborationfollowup_task', 'sibling-follow', { target: '/root/review', message: 'more' });
    if (sibling === 'another request') {
      assert.match(reason(out), OTHER);
      return;
    }
    assert.equal(denied(out), false);
    const turn = f.helperTurn(child, 'child-turn-2', { parentTurn: 'sibling-turn', rootTurn: f.root.turn_id });
    assert.deepEqual(
      await x.use(turn),
      { root: hash(f.binding.root), allowed: true },
      'resumed from the turn Codex records, though its parent finished'
    );
  });
}

// No limit on either side: nothing is counted, so nothing is refused, and the helper still belongs to the request that made it.
for (const limits of ['first', 'second', 'none']) {
  test(`Codex v2: a message to a helper of an earlier request ${limits === 'none' ? 'without any limit is allowed and moves nothing' : `is refused under the ${limits} request's limit, whether the helper is busy or idle`}`, async t => {
    const f = await fixture(t, limits === 'first'),
      x = codex(f);
    await x.spawn(f.root, 'spawn');
    const child = x.create(f.root, 'spawn', 'child');
    await x.result(f.root, 'spawn');
    await x.start(child);
    await x.end(f.root);
    const next = await x.request('new-turn', limits === 'second' ? 'HURRYUP 2m' : 'More ordinary work');
    for (const busy of [true, false]) {
      if (!busy) await x.stop(child);
      for (const target of ['/root/review', 'review', 'child']) {
        const out = await x.followup(next.parent, `follow-${busy}-${target}`, target);
        if (limits === 'none') assert.equal(denied(out), false, target);
        else assert.match(reason(out), OTHER, `${busy ? 'busy' : 'idle'} ${target}`);
      }
    }
    x.later(child, 'child-turn-2', next.parent);
    await x.use({ ...child, turn_id: 'child-turn-2' });
    assert.equal(f.c.lookup('child').root.turn, f.binding.root.turn, 'the helper stays with the request that spawned it');
  });
}

// A turn Codex names no request for (Codex 0.147.0 writes no root_turn_id).
test("Codex v2: a helper's later turn naming no request resumes it only while its parent still works", async t => {
  const f = await fixture(t),
    x = codex(f, '0.147.0');
  await x.spawn(f.root, 'spawn');
  const child = x.create(f.root, 'spawn', 'child');
  await x.result(f.root, 'spawn');
  await x.start(child);
  await x.stop(child);
  const again = x.later(child, 'child-turn-2');
  assert.deepEqual(await x.use(again), { root: hash(f.binding.root), allowed: true }, 'its parent still works');
  await x.stop(again);
  await x.end(f.root);
  await x.request('new-turn');
  assert.deepEqual(
    await x.use(x.later(child, 'child-turn-3')),
    { root: hash(f.binding.root), allowed: false },
    'after it, the turn is refused, never moved to the next request'
  );
});

// Codex runs no stop hook for a helper whose turn a native interrupt ended (turn_aborted; hook_runtime.rs skips a helper's
// interrupt hooks), as probed on 0.166.0 (interrupt_agent on a running helper).
test("Codex v2: a helper a native interrupt stopped is not left working once its request's root has ended", async t => {
  const f = await fixture(t, true, { registered: true }),
    x = codex(f);
  await x.spawn(f.root, 'spawn');
  const child = x.create(f.root, 'spawn', 'child');
  await x.result(f.root, 'spawn');
  await x.start(child);
  await x.use(child);
  x.interrupt(child);
  await x.end(f.root);
  assert.equal(f.c.active(f.c.require('child')), false, "finished at the root's end");
  assert.equal(status(f.options, f.deps).active, false);
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

for (const by of ['own', 'other']) {
  test(`Codex v2: after a native interrupt, the helper's next turn ${by === 'own' ? 'its own request starts resumes it' : 'another request starts is refused, not run as its earlier work'}`, async t => {
    const f = await fixture(t),
      x = codex(f);
    await x.spawn(f.root, 'spawn');
    const child = x.create(f.root, 'spawn', 'child');
    await x.result(f.root, 'spawn');
    await x.start(child);
    x.interrupt(child);
    const sender = by === 'own' ? { parent: f.root, root: f.binding.root } : await x.request('new-turn');
    // A message Hurry Up did not see (as from another request) or did (from its own) started the next turn.
    const next = x.later(child, 'child-turn-2', sender.parent);
    assert.deepEqual(await x.use(next), by === 'own' ? { root: hash(f.binding.root), allowed: true } : { root: null, allowed: false });
    assert.equal(f.c.lookup('child').root.turn, f.binding.root.turn, "the helper stays its spawn's");
  });
}

// Codex 0.166.0 runs no PostToolUse for a hook that failed or timed out, and Hurry Up then reads the spawn's output instead.
test('Codex v2 without native spawn records: a result read from the output when its hook was missed frees the name as the hook would', async t => {
  const f = await fixture(t),
    x = codex(f, 'none');
  // Request A's helper at the path ended before its start hook ran.
  await x.spawn(f.root, 'lost');
  x.create(f.root, 'lost', 'lost-child');
  await x.result(f.root, 'lost');
  await x.end(f.root);
  const next = await x.request('new-turn');
  await x.spawn(next.parent, 'new-spawn');
  const child = x.create(next.parent, 'new-spawn', 'new-child');
  // Request B's spawn at the same path succeeded, but its result hook never ran: only its output is in the file.
  x.output('new-spawn', JSON.stringify({ task_name: '/root/review' }));
  assert.notEqual((await x.start(child)).continue, false, "A's spawn released the path: only B's could have made the helper");
  assert.equal(await x.charged('new-child'), hash(next.root));
  assert.equal(x.rows()[hash('lost')].closed, true, "A's spawn is closed");
  // The result hook arriving late changes nothing.
  assert.notEqual((await f.send(x.resultInput(next.parent, 'new-spawn', '/root/review'))).continue, false);
  assert.equal(await x.charged('new-child'), hash(next.root));
});

test('Codex v2: repeated hooks change nothing: a second admission, start or result', async t => {
  const f = await fixture(t),
    x = codex(f);
  await x.spawn(f.root, 'spawn');
  await x.spawn(f.root, 'spawn');
  const child = x.create(f.root, 'spawn', 'child');
  assert.notEqual((await x.start(child)).continue, false);
  assert.notEqual((await x.start(child)).continue, false);
  await x.result(f.root, 'spawn');
  assert.notEqual((await f.send(x.resultInput(f.root, 'spawn', '/root/review'))).continue, false);
  assert.equal(f.records().filter(r => r.kind === 'attach' && !r.duplicate).length, 1);
  assert.equal(await x.charged('child'), hash(f.binding.root));
  assert.deepEqual(
    Object.keys(x.rows()).filter(k => !['done', 'count', 'paths'].includes(k)),
    [hash('spawn')]
  );
});

test('Codex v2: a helper whose recorded spawn Hurry Up never admitted is refused', async t => {
  const f = await fixture(t),
    x = codex(f);
  await x.spawn(f.root, 'spawn');
  const output = await x.start(x.create(f.root, 'unseen', 'child'));
  assert.equal(output.continue, false);
  assert.match(output.stopReason, UNMATCHED);
  assert.equal(f.c.lookup('child'), null);
});

for (const order of ['early', 'late']) {
  test(`Codex v2 without native spawn records: a helper joins only when every spawn that could have made it is of one request (${order} start)`, async t => {
    const f = await fixture(t),
      x = codex(f, 'none');
    // The first request's spawn named the path, but its helper's thread ended before its start hook ran (freeing the path).
    await x.spawn(f.root, 'lost');
    x.create(f.root, 'lost', 'lost-child');
    await x.result(f.root, 'lost');
    await x.end(f.root);
    const next = await x.request('new-turn');
    await x.spawn(next.parent, 'new-spawn');
    const child = x.create(next.parent, 'new-spawn', 'new-child');
    if (order === 'early') {
      // Before the new spawn's result, the first request's spawn could have made this helper too: refused, never guessed.
      const output = await x.start(child);
      assert.equal(output.continue, false);
      assert.match(output.stopReason, UNMATCHED);
      assert.equal(f.c.lookup('new-child'), null);
      return;
    }
    // The new spawn's result names the path, so the first request's spawn had released it: only the new one remains.
    await x.result(next.parent, 'new-spawn');
    assert.notEqual((await x.start(child)).continue, false);
    assert.equal(await x.charged('new-child'), hash(next.root));
  });
}

test('Codex v2: a spawn result delivered again after its record was dropped changes nothing', async t => {
  const f = await fixture(t),
    x = codex(f);
  await x.spawn(f.root, 'spawn');
  const child = x.create(f.root, 'spawn', 'child');
  await x.result(f.root, 'spawn');
  await x.start(child);
  await x.stop(child);
  await x.spawn(f.root, 'next', '/root/next'); // Its admission drops the first spawn's record: that helper has finished.
  assert.equal(x.rows()[hash('spawn')], undefined);
  const again = await f.send(x.resultInput(f.root, 'spawn', '/root/review'));
  assert.notEqual(again.continue, false, 'the repeated result is not a parentage failure');
  assert.equal(f.c.active(f.binding), true);
});

test('Codex v1: a result naming its helper records it on the spawn, which is dropped once that helper finishes', async t => {
  const f = await fixture(t);
  await f.spawn();
  await f.spawned();
  assert.equal(f.c.bindings.read({ codexSpawns: 'family' })[hash('spawn')].child, 'child');
  const child = f.nativeChild();
  await f.send({ ...child, hook_event_name: 'SubagentStart' });
  await f.send({ ...child, transcript_path: null, agent_transcript_path: child.transcript_path, hook_event_name: 'SubagentStop' });
  await f.spawn(f.root, 'next');
  assert.equal(f.c.bindings.read({ codexSpawns: 'family' })[hash('spawn')], undefined, "the finished helper's spawn is dropped");
  assert.notEqual((await f.spawned()).continue, false, 'and its result delivered again changes nothing');
});

test('Codex drops the records of spawns whose helpers have finished, so a long session does not reach the record cap', async t => {
  const f = await fixture(t),
    x = codex(f);
  for (const n of [1, 2, 3]) {
    const call = `spawn-${n}`,
      path = `/root/task-${n}`;
    await x.spawn(f.root, call, path);
    const child = x.create(f.root, call, `child-${n}`, { path });
    await x.result(f.root, call, path);
    assert.notEqual((await x.start(child)).continue, false);
    if (n < 3) await x.stop(child);
  }
  await x.spawn(f.root, 'spawn-4', '/root/task-4');
  const kept = Object.keys(x.rows())
    .filter(k => !['done', 'count', 'paths'].includes(k))
    .sort();
  assert.deepEqual(kept, [hash('spawn-3'), hash('spawn-4')].sort(), "only the running helper's spawn and the new one are kept");
  assert.deepEqual(
    Object.fromEntries(Object.entries(x.rows().paths).map(([path, held]) => [path, held.child])),
    { '/root/task-1': 'child-1', '/root/task-2': 'child-2' },
    "a dropped spawn's finished helper keeps its path"
  );
});
