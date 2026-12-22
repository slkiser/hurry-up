import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, appendFileSync, statSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { uninstall, status } from '../installer/lifecycle.mjs';
import { Controller } from '../integrations/common.mjs';
import { hash } from '../src/value.mjs';
import { admitCodexSpawn, recordCodexResult, startCodexChild, settleCodexHelpers } from '../integrations/codex-lifecycle.mjs';
import { values } from '../src/core.mjs';
import { fixture, installedFixture, codex, reason, denied, OTHER, ELSEWHERE } from './codex-test-helpers.mjs';

// A helper's usage counts once, for the request that spawned it, whichever of its turns' hooks read its file, also late ones.
// A cost-limited session whose usage Hurry Up prices (the rollouts name the provider, the hooks the model): a request, a helper
// response (its model, tool call and usage record, as Codex writes them before the tool's hook) and the ledger's helper usage.
async function priced(t, records = 'paginated', registered = false) {
  const model = 'gpt-test',
    f = await fixture(t, false, { registered }),
    x = codex(f, records, { provider: 'openai', model });
  writeFileSync(
    join(f.c.install.directory, 'pricing.json'),
    JSON.stringify({ at: Date.now(), data: { openai: { models: { [model]: { cost: { input: 1, output: 2 } } } } } })
  );
  const request = turn => x.request(turn, 'HURRYUP $5');
  const hookAt = (input, call, name = 'PostToolUse') =>
    f.send({ ...input, hook_event_name: name, tool_name: 'Bash', tool_use_id: call, tool_input: { command: 'true' }, tool_response: '' });
  const write = (input, call, response, tokens) =>
    appendFileSync(
      input.transcript_path,
      [
        { type: 'turn_context', payload: { turn_id: input.turn_id, model } },
        { type: 'response_item', payload: { type: 'function_call', call_id: call, name: 'exec_command' } },
        {
          type: 'token_usage_record',
          payload: {
            thread_id: input.agent_id,
            turn_id: input.turn_id,
            response_id: response,
            usage: {
              input_tokens: tokens,
              cached_input_tokens: 0,
              cache_write_input_tokens: 0,
              output_tokens: 1,
              reasoning_output_tokens: 0
            }
          }
        }
      ]
        .map(r => JSON.stringify(r) + '\n')
        .join('')
    );
  const respond = (input, call, response, tokens) => {
    write(input, call, response, tokens);
    return hookAt(input, call, 'PreToolUse');
  };
  const counted = root =>
    Object.values(f.c.runtime.read(root)?.ledger ?? {})
      .filter(e => e.observation.participant === 'child' && e.observation.id.startsWith('transcript-request:'))
      .map(e => e.observation.tokens.input)
      .sort();
  return { f, x, request, hookAt, write, respond, counted };
}
test("Codex v2: per-request totals stay exact across a helper's turns and late hooks, and no other request takes its usage", async t => {
  const { x, request, hookAt, respond, counted } = await priced(t);
  const a = await request('cost-turn');
  await x.spawn(a.parent, 'spawn');
  const child = x.create(a.parent, 'spawn', 'child');
  await x.result(a.parent, 'spawn');
  await x.start(child);
  const first = await respond(child, 'c1', 'r1', 40);
  assert.equal(denied(first), false, reason(first));
  await x.stop(child);
  const follow = await x.followup(a.parent, 'follow');
  assert.equal(denied(follow), false, reason(follow));
  const again = x.later(child, 'child-turn-2', a.parent),
    second = await respond(again, 'c2', 'r2', 30);
  assert.equal(denied(second), false, reason(second));
  await hookAt(child, 'c1'); // A late hook of the helper's first turn.
  await x.stop(again);
  await x.end(a.parent);
  const b = await request('next-turn');
  assert.match(reason(await x.followup(b.parent, 'other')), OTHER);
  assert.deepEqual(counted(a.root), [30, 40], 'each response of the helper once, in its own request');
  assert.deepEqual(counted(b.root), [], 'none in the next request');
});

test("Codex v2: usage a helper wrote after its last hook before a native interrupt is counted when its request's root ends", async t => {
  const { x, request, write, respond, counted } = await priced(t);
  const a = await request('cost-turn');
  await x.spawn(a.parent, 'spawn');
  const child = x.create(a.parent, 'spawn', 'child');
  await x.result(a.parent, 'spawn');
  await x.start(child);
  await respond(child, 'c1', 'r1', 40);
  write(child, 'c2', 'r2', 30); // Its next response, whose tool the interrupt cut off before any hook.
  x.interrupt(child);
  await x.end(a.parent);
  assert.deepEqual(counted(a.root), [30, 40]);
});

// Reproduced in review (round 7): the request's main turn ends while its helper still works, the next request starts, the
// helper writes another response and a native interrupt ends its turn (no hook), then the next request's main turn ends.
test('Codex v2: a helper of an earlier request that a native interrupt stopped finishes, with all its usage, when a later root turn ends', async t => {
  const { f, x, request, write, respond, counted } = await priced(t, 'paginated', true);
  const a = await request('cost-turn');
  await x.spawn(a.parent, 'spawn');
  const child = x.create(a.parent, 'spawn', 'child');
  await x.result(a.parent, 'spawn');
  await x.start(child);
  await respond(child, 'c1', 'r1', 40);
  await x.end(a.parent);
  assert.equal(f.c.active(f.c.require('child')), true, "still working after its request's main turn ended");
  const b = await request('next-turn');
  write(child, 'c2', 'r2', 30);
  x.interrupt(child);
  await x.end(b.parent);
  assert.deepEqual(counted(a.root), [30, 40], 'its own request counts both responses');
  assert.deepEqual(counted(b.root), [], 'the later request counts none');
  assert.equal(f.c.active(f.c.require('child')), false, 'finished');
  assert.equal(status(f.options, f.deps).active, false);
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

// interrupt_agent sends the interrupt and returns the target's previous status (interrupt_agent.rs); probed on 0.166.0, the
// helper's turn_aborted is already written when the call's PostToolUse runs.
for (const records of ['paginated', 'none'])
  for (const by of ['its own request', 'a later request']) {
    test(`Codex v2: a successful interrupt_agent from ${by} finishes the helper there, its usage counted for its own request (${records} records)`, async t => {
      const { f, x, request, write, respond, counted } = await priced(t, records);
      const a = await request('cost-turn');
      await x.spawn(a.parent, 'spawn');
      const child = x.create(a.parent, 'spawn', 'child');
      await x.result(a.parent, 'spawn');
      assert.notEqual((await x.start(child)).continue, false);
      await respond(child, 'c1', 'r1', 40);
      const caller = by === 'its own request' ? a : (await x.end(a.parent), await request('next-turn'));
      write(child, 'c2', 'r2', 30);
      x.interrupt(child);
      await x.interruptAgent(caller.parent, 'stop-it', '/root/review', 'child');
      assert.equal(f.c.active(f.c.require('child')), false, 'finished at the interrupt, before any root turn ends');
      assert.deepEqual(counted(a.root), [30, 40]);
      if (by === 'a later request') assert.deepEqual(counted(caller.root), []);
    });
  }

for (const end of ['SessionEnd', 'Stop'])
  test(`Codex ${end} finishes the helper and root when final helper usage first exceeds the cost limit`, async t => {
    const { f, x, request, write, counted } = await priced(t);
    const a = await request('cost-turn');
    await x.spawn(a.parent, 'spawn');
    const child = x.create(a.parent, 'spawn', 'child');
    await x.result(a.parent, 'spawn');
    await x.start(child);
    write(child, 'last', 'response', 6000000);
    x.interrupt(child);
    assert.equal(f.c.runtime.read(a.root).triggered, false);
    if (end === 'Stop') await x.end(a.parent);
    else await f.send({ session_id: 'family', hook_event_name: end, reason: 'other' });
    assert.deepEqual(counted(a.root), [6000000]);
    const state = f.c.runtime.read(a.root);
    assert.equal(state.triggered, true);
    assert.deepEqual(state.inflight, {});
    assert.equal(state.people.child.active, false);
    assert.equal(state.people[a.root.agent].active, false);
  });

test('Codex: when the session ends, a helper of an earlier request still working ends too, its usage counted for its own request', async t => {
  const { f, x, request, write, respond, counted } = await priced(t, 'paginated', true);
  const a = await request('cost-turn');
  await x.spawn(a.parent, 'spawn');
  const child = x.create(a.parent, 'spawn', 'child');
  await x.result(a.parent, 'spawn');
  await x.start(child);
  await respond(child, 'c1', 'r1', 40);
  await x.end(a.parent);
  await request('next-turn');
  write(child, 'c2', 'r2', 30); // Written after its last hook, before Codex exits.
  await f.send({ session_id: 'family', hook_event_name: 'SessionEnd', reason: 'other' });
  assert.equal(f.c.active(f.c.require('child')), false);
  assert.deepEqual(counted(a.root), [30, 40]);
  assert.equal(status(f.options, f.deps).active, false);
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

// Reproduced in review (round 8): the helper finishes its first turn (its stop hook ran), its own request's follow-up starts its
// next turn, which writes a response and is interrupted before any hook of it runs. Hurry Up never saw that turn, and the
// helper is not working as far as Hurry Up knows: each place that looks for interrupted helpers must still find it.
const reconcileAt = async (f, x, parent, how) =>
  how === 'interrupt_agent'
    ? await x.interruptAgent(parent, 'stop-it', '/root/review', 'child')
    : how === 'its root turn ending'
      ? await x.end(parent)
      : await f.send({ session_id: 'family', hook_event_name: 'SessionEnd', reason: 'other' });
for (const how of ['interrupt_agent', 'its root turn ending', 'the session ending'])
  test(`Codex v2: a follow-up turn of a finished helper that ran no hook before a native interrupt is counted for its own request (${how})`, async t => {
    const { f, x, request, write, respond, counted } = await priced(t);
    const a = await request('cost-turn');
    await x.spawn(a.parent, 'spawn');
    const child = x.create(a.parent, 'spawn', 'child');
    await x.result(a.parent, 'spawn');
    await x.start(child);
    await respond(child, 'c1', 'r1', 40);
    await x.stop(child);
    assert.equal(f.c.active(f.c.require('child')), false, 'finished by its stop hook');
    const follow = await x.followup(a.parent, 'follow');
    assert.equal(denied(follow), false, reason(follow));
    const again = x.later(child, 'child-turn-2', a.parent);
    write(again, 'c2', 'r2', 30);
    x.interrupt(again);
    await reconcileAt(f, x, a.parent, how);
    assert.deepEqual(counted(a.root), [30, 40], 'both responses, in its own request');
    assert.equal(values(f.c.runtime.read(a.root)).cost.unknown, false, 'every response of it is counted');
    assert.equal(f.c.active(f.c.require('child')), false);
  });

// Reproduced in review (round 8, final): Codex 0.166.0 can compact a helper's context before its first turn's start hook runs,
// so a helper interrupted there may have spent what no hook of it reads. Its spawn's result already names it (the parent's own
// record of the call), but Hurry Up never learned its session file: its request's cost is unknown once Codex ends it.
for (const how of ['interrupt_agent', 'the session ending'])
  test(`Codex v2: a helper interrupted before its first hook leaves its request's cost unknown (${how})`, async t => {
    const { f, x, request, write, counted } = await priced(t);
    const a = await request('cost-turn');
    await x.spawn(a.parent, 'spawn');
    const child = x.create(a.parent, 'spawn', 'child');
    await x.result(a.parent, 'spawn');
    assert.equal(f.c.active(f.c.require('child')), true, 'bound from its spawn');
    write(child, 'compact', 'r1', 40);
    x.interrupt(child);
    await x.end(a.parent);
    assert.equal(values(f.c.runtime.read(a.root)).cost.unknown, false, 'its root turn ending: it may still start');
    if (how === 'interrupt_agent') await x.interruptAgent((await request('next-turn')).parent, 'stop-it', '/root/review', 'child');
    else await f.send({ session_id: 'family', hook_event_name: 'SessionEnd', reason: 'other' });
    assert.deepEqual(counted(a.root), []);
    assert.equal(values(f.c.runtime.read(a.root)).cost.unknown, true, 'what it spent is unknown');
    assert.equal(f.c.active(f.c.require('child')), false, 'finished');
  });

// After that interrupt, a message from its own request starts its next turn, which runs the start hook the interrupt skipped.
// (Under a cost limit, the unknown cost already tells the request to stop billable work, so this is a time limit.)
test('Codex v2: a helper interrupted before its first hook resumes in its next turn under its own request', async t => {
  const f = await fixture(t),
    x = codex(f);
  await x.spawn(f.root, 'spawn');
  const child = x.create(f.root, 'spawn', 'child');
  await x.result(f.root, 'spawn');
  x.interrupt(child);
  await x.interruptAgent(f.root, 'stop-it', '/root/review', 'child');
  assert.equal(f.c.active(f.c.require('child')), false);
  const follow = await x.followup(f.root, 'follow');
  assert.equal(denied(follow), false, reason(follow));
  const again = x.later(child, 'child-turn-2', f.root);
  assert.notEqual((await x.start(again)).continue, false);
  assert.equal(f.c.active(f.c.require('child')), true, 'resumed');
  assert.deepEqual(await x.use(again), { root: hash(f.binding.root), allowed: true });
  await x.stop(again);
  assert.equal(f.c.active(f.c.require('child')), false);
});

// A helper its spawn's result bound runs its start hook first in a turn another request started (an interrupt skipped it in
// its spawn's turn): under a limit that turn is refused, as for a helper whose start hook binds it.
test("Codex v2: a helper bound from its spawn's result whose first hook runs in another request's turn is refused there", async t => {
  const f = await fixture(t),
    x = codex(f);
  await x.spawn(f.root, 'a');
  const first = x.create(f.root, 'a', 'child');
  await x.result(f.root, 'a');
  x.interrupt(first);
  const next = await x.request('new-turn');
  const resumed = x.later(first, 'child-turn-2', next.parent),
    output = await x.start(resumed);
  assert.equal(output.continue, false);
  assert.match(output.stopReason, ELSEWHERE);
  assert.deepEqual(await x.use(resumed), { root: null, allowed: false }, 'refused before any boundary');
  assert.equal(f.c.active(f.c.require('child')), false, 'finished');
});

// A turn Hurry Up never saw, newer than the one it last saw, defeats a check of only that last turn: the helper is still working
// in Hurry Up's records while Codex has moved it on.
test("Codex v2: a helper's newer turn that ran no hook is counted, and the helper finishes, when its root turn ends", async t => {
  const { f, x, request, write, respond, counted } = await priced(t, 'paginated', true);
  const a = await request('cost-turn');
  await x.spawn(a.parent, 'spawn');
  const child = x.create(a.parent, 'spawn', 'child');
  await x.result(a.parent, 'spawn');
  await x.start(child);
  await respond(child, 'c1', 'r1', 40);
  x.interrupt(child);
  const follow = await x.followup(a.parent, 'follow');
  assert.equal(denied(follow), false, reason(follow));
  const again = x.later(child, 'child-turn-2', a.parent);
  write(again, 'c2', 'r2', 30);
  x.interrupt(again);
  await x.end(a.parent);
  assert.deepEqual(counted(a.root), [30, 40]);
  assert.equal(f.c.active(f.c.require('child')), false, 'finished');
  assert.equal(status(f.options, f.deps).active, false);
});

// As above, but another request started the turn (its message unseen): that request's cost becomes unknown, whatever limit the
// helper's own request has.
for (const limit of ['a cost limit', 'no limit'])
  test(`Codex v2: a finished helper's turn another request started that ran no hook makes that request's cost unknown (helper's request: ${limit})`, async t => {
    const { f, x, request, write, respond, counted } = await priced(t);
    const a = limit === 'a cost limit' ? await request('cost-turn') : await x.request('cost-turn', 'Ordinary work');
    await x.spawn(a.parent, 'spawn');
    const child = x.create(a.parent, 'spawn', 'child');
    await x.result(a.parent, 'spawn');
    await x.start(child);
    if (limit === 'a cost limit') await respond(child, 'c1', 'r1', 40);
    await x.stop(child);
    await x.end(a.parent);
    const b = await request('next-turn');
    const elsewhere = x.later(child, 'child-turn-2', b.parent);
    write(elsewhere, 'c2', 'r2', 30);
    x.interrupt(elsewhere);
    await x.end(b.parent);
    if (limit === 'a cost limit') assert.deepEqual(counted(a.root), [40], "the helper's request counts none of that turn");
    assert.deepEqual(counted(b.root), [], "the turn's usage is read for neither");
    assert.equal(values(f.c.runtime.read(b.root)).cost.unknown, true, 'the request that started it: its cost is unknown');
  });

// Reproduced in review (round 8): more usage makes the helper's session file one Hurry Up cannot read (beyond the reader's record
// limit, or a malformed record) before Hurry Up reads it once more; the response it holds can't be counted, so the request's
// cost is unknown, not the earlier total.
for (const unreadable of ['too many records', 'a malformed record'])
  for (const how of ['its root turn ending', 'the session ending'])
    test(`Codex v2: an interrupted helper whose session file can't be read leaves its request's cost unknown (${unreadable}, ${how})`, async t => {
      const { f, x, request, write, respond, counted } = await priced(t);
      const a = await request('cost-turn');
      await x.spawn(a.parent, 'spawn');
      const child = x.create(a.parent, 'spawn', 'child');
      await x.result(a.parent, 'spawn');
      await x.start(child);
      await respond(child, 'c1', 'r1', 40);
      assert.equal(values(f.c.runtime.read(a.root)).cost.unknown, false);
      write(child, 'c2', 'r2', 30);
      appendFileSync(child.transcript_path, unreadable === 'too many records' ? '{}\n'.repeat(100001) : '{"type":\n');
      x.interrupt(child);
      await reconcileAt(f, x, a.parent, how);
      assert.deepEqual(counted(a.root), [40]);
      assert.equal(values(f.c.runtime.read(a.root)).cost.unknown, true, 'its cost is unknown');
      if (how === 'the session ending') assert.equal(f.c.active(f.c.require('child')), false, 'finished');
    });

// A v1 helper bound from its spawn's result and never seen by a hook of its own: Hurry Up never learned its session file.
test("Codex: a helper whose session file Hurry Up never learned leaves its request's cost unknown when the session ends", async t => {
  const { f, x, request } = await priced(t, '0.147.0');
  const a = await request('cost-turn');
  assert.equal(denied(await x.spawn(a.parent, 'v1-spawn')), false);
  await f.send({
    ...a.parent,
    transcript_path: x.file,
    model: 'gpt-test',
    hook_event_name: 'PostToolUse',
    tool_name: x.tool,
    tool_use_id: 'v1-spawn',
    tool_response: JSON.stringify({ agent_id: 'v1-child' })
  });
  assert.equal(f.c.active(f.c.require('v1-child')), true);
  assert.equal(values(f.c.runtime.read(a.root)).cost.unknown, false);
  await f.send({ session_id: 'family', hook_event_name: 'SessionEnd', reason: 'other' });
  assert.equal(f.c.active(f.c.require('v1-child')), false);
  assert.equal(values(f.c.runtime.read(a.root)).cost.unknown, true, 'what it spent is unknown');
});

// Each root turn's end looks at every listed helper; one whose file has not grown since Hurry Up read it whole is not opened again.
test('Codex v2: a finished helper whose file its stop hook read whole is not read again until it grows', async t => {
  const { f, x, request, write, respond, counted } = await priced(t);
  const a = await request('cost-turn');
  await x.spawn(a.parent, 'spawn');
  const child = x.create(a.parent, 'spawn', 'child');
  await x.result(a.parent, 'spawn');
  await x.start(child);
  await respond(child, 'c1', 'r1', 40);
  await x.stop(child);
  assert.deepEqual(f.c.bindings.read({ codexHelpers: 'family' }).child, {
    rollout: child.transcript_path,
    size: statSync(child.transcript_path).size
  });
  chmodSync(child.transcript_path, 0o000); // Opening it now would fail, and leave the request's cost unknown.
  await x.end(a.parent);
  assert.equal(values(f.c.runtime.read(a.root)).cost.unknown, false, 'not opened again');
  chmodSync(child.transcript_path, 0o600);
  const again = x.later(child, 'child-turn-2', a.parent);
  write(again, 'c2', 'r2', 30);
  x.interrupt(again);
  await x.end((await request('next-turn')).parent);
  assert.deepEqual(counted(a.root), [30, 40], 'read once it grew');
});

// Codex frees nothing in this list: a long session keeps it under its cap by dropping helpers Hurry Up no longer has (and
// finished helpers whose files are counted to their end) when a new helper would pass it.
test('Codex v2: a new helper is listed at the cap after helpers Hurry Up no longer has are dropped', async t => {
  const f = await fixture(t),
    x = codex(f);
  f.c.bindings.transaction({ codexHelpers: 'family' }, () => ({
    value: Object.fromEntries(Array.from({ length: 10000 }, (_, i) => [`gone-${i}`, {}])),
    result: null
  }));
  await x.spawn(f.root, 'spawn');
  const child = x.create(f.root, 'spawn', 'child');
  await x.result(f.root, 'spawn');
  assert.notEqual((await x.start(child)).continue, false);
  const list = f.c.bindings.read({ codexHelpers: 'family' });
  assert.ok(Object.keys(list).length <= 9000, `${Object.keys(list).length} listed`);
  assert.deepEqual(list.child, { rollout: child.transcript_path });
  assert.equal(await x.charged('child'), hash(f.binding.root));
});

// Reproduced in review (round 7): the later request's message to the helper went unseen (its hook was missed), so Codex ran a
// turn of the helper that request started; that turn's tool call is refused, and its stop hook read the whole helper file.
for (const limit of ['a cost limit', 'no limit']) {
  test(`Codex v2: a helper's turn another request started (${limit} there) is never charged to the helper's request${limit === 'a cost limit' ? "; that request's cost becomes unknown" : ''}`, async t => {
    const { f, x, request, respond, counted } = await priced(t);
    const a = await request('cost-turn');
    await x.spawn(a.parent, 'spawn');
    const child = x.create(a.parent, 'spawn', 'child');
    await x.result(a.parent, 'spawn');
    await x.start(child);
    await respond(child, 'c1', 'r1', 40);
    await x.stop(child);
    await x.end(a.parent);
    const b = limit === 'a cost limit' ? await request('next-turn') : await x.request('next-turn', 'More ordinary work');
    const elsewhere = x.later(child, 'child-turn-2', b.parent);
    assert.match(reason(await respond(elsewhere, 'c2', 'r2', 30)), ELSEWHERE, 'its tool call is refused');
    await x.stop(elsewhere);
    assert.deepEqual(counted(a.root), [40], "the helper's request counts none of that turn");
    assert.equal(f.c.lookup('child').root.turn, a.root.turn, "the helper stays its spawn's");
    if (limit === 'no limit') return;
    assert.deepEqual(counted(b.root), [], "the turn's usage is read for neither");
    assert.equal(values(f.c.runtime.read(b.root)).cost.unknown, true, 'the request that started it: its cost is unknown');
    const work = await f.send({
      ...b.parent,
      transcript_path: x.file,
      model: 'gpt-test',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: 'b-work',
      tool_input: { command: 'true' }
    });
    assert.equal(denied(work), true, 'and it starts no more billable work');
    assert.match(reason(work), /unknown/);
  });
}

// A turn with no tool call runs only its stop hook (probed, round 5), here after Codex wrote its task_complete.
test("Codex v2: a helper's turn another request started whose only hook is its stop, after it ended, is never charged to the helper's request", async t => {
  const { f, x, request, write, respond, counted } = await priced(t);
  const a = await request('cost-turn');
  await x.spawn(a.parent, 'spawn');
  const child = x.create(a.parent, 'spawn', 'child');
  await x.result(a.parent, 'spawn');
  await x.start(child);
  await respond(child, 'c1', 'r1', 40);
  await x.stop(child);
  await x.end(a.parent);
  const b = await request('next-turn');
  const elsewhere = x.later(child, 'child-turn-2', b.parent);
  write(elsewhere, 'c2', 'r2', 30);
  appendFileSync(
    elsewhere.transcript_path,
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'child-turn-2' } }) + '\n'
  );
  await x.stop(elsewhere);
  assert.deepEqual(counted(a.root), [40]);
  assert.equal(values(f.c.runtime.read(b.root)).cost.unknown, true);
});

test("Codex v2: a late hook of a helper's own turn never counts a later turn of it another request started", async t => {
  const { f, x, request, hookAt, write, respond, counted } = await priced(t);
  const a = await request('cost-turn');
  await x.spawn(a.parent, 'spawn');
  const child = x.create(a.parent, 'spawn', 'child');
  await x.result(a.parent, 'spawn');
  await x.start(child);
  await respond(child, 'c1', 'r1', 40);
  await x.stop(child);
  await x.end(a.parent);
  const b = await request('next-turn');
  // A turn the later request started (its message unseen) has written a response; no hook of it has run yet.
  write(x.later(child, 'child-turn-2', b.parent), 'c2', 'r2', 30);
  await hookAt(child, 'c1'); // A late hook of the helper's first turn reads its file.
  assert.deepEqual(counted(a.root), [40]);
  assert.equal(values(f.c.runtime.read(b.root)).cost.unknown, true, 'the turn is found for the request that started it');
});

// As in 'a start hook an interrupt moved to a later turn ...', priced: the deferred start hook runs in a turn the later request
// started (its message unseen), whose later hooks ran under the helper's request before.
test('Codex v2: the hooks after a start hook that ran in a turn another request started charge that turn to neither request', async t => {
  const { f, x, request, respond, counted } = await priced(t);
  const a = await request('cost-turn');
  await x.spawn(a.parent, 'a');
  const first = x.create(a.parent, 'a', 'child', { unrecorded: true });
  x.output('a', 'aborted by user after 0.1s');
  x.abort(a.parent);
  const b = await request('next-turn');
  const resumed = x.later(first, 'child-turn-2', b.parent);
  const started = await x.start(resumed),
    work = await respond(resumed, 'c2', 'r2', 30);
  await x.stop(resumed);
  assert.deepEqual(counted(a.root), [], "the helper's request counts none of that turn");
  assert.equal(values(f.c.runtime.read(b.root)).cost.unknown, true, 'the request that started it: its cost is unknown');
  assert.match(started.stopReason ?? '', ELSEWHERE);
  assert.match(reason(work), ELSEWHERE, "its tool call is refused as that request's work");
});

// Settling an interrupted helper reads its file before it finishes it; meanwhile a follow-up of its own request may resume it
// (a new epoch), whose work must keep running.
test('Codex v2: a helper resumed while its interrupted turn is being settled keeps its new turn and its requests in flight', async t => {
  const f = installedFixture(t),
    x = codex(f);
  await x.spawn(f.root, 'spawn');
  const child = x.create(f.root, 'spawn', 'child');
  await x.result(f.root, 'spawn');
  await x.start(child);
  x.interrupt(child);
  const settle = f.c.settleInflight.bind(f.c);
  let next;
  f.c.settleInflight = async (...args) => {
    f.c.settleInflight = settle;
    // The root's follow-up starts the helper's next turn: its first hook (another process) resumes it, and a request of that
    // turn is in flight.
    next = x.later(child, 'child-turn-2', f.root);
    assert.equal((await x.use(next)).allowed, true, 'the follow-up turn is allowed');
    f.c.event(f.c.require('child'), { id: 'expect:next-request', type: 'expect', activity: 'next-request', pending: true, price: null });
    return settle(...args);
  };
  await settleCodexHelpers(f.c, f.c.require('family'));
  assert.ok(next, 'the settling ran');
  assert.equal(f.c.active(f.c.require('child')), true, 'the resumed helper is still working');
  assert.equal(f.c.runtime.read(f.binding.root).inflight['next-request'], 'child', 'its new request is still in flight');
  assert.equal((await x.use(next)).allowed, true, 'its next call is allowed');
});

// A fork Codex 0.147.0 made, its session resumed on 0.166.0 (probed; test/fixtures): the fork's own records begin at a settings
// snapshot naming no thread (0.147.0 writes none), and the resume appends a snapshot naming the helper before its later turn.
for (const records of ['legacy', 'none']) {
  test(`Codex: a 0.147.0 fork resumed on 0.166.0 never takes its later turn for its spawn's (${records === 'legacy' ? 'with' : 'without'} the parent's spawn record)`, async t => {
    const f = installedFixture(t),
      fork = JSON.parse(readFileSync(new URL('./fixtures/codex-0.147.0-fork-resumed-0.166.0.json', import.meta.url), 'utf8'));
    const names = {
      PARENT: 'family',
      CHILD: 'child',
      SPAWN_TURN: f.root.turn_id,
      RESUME_TURN: 'new-turn',
      CHILD_FIRST_TURN: 'child-turn',
      CHILD_LATER_TURN: 'child-turn-2',
      call_fixture_1: 'spawn',
      call_fixture_7: 'follow'
    };
    const rows = list =>
      JSON.parse(JSON.stringify(list), (k, v) => (typeof v === 'string' && Object.hasOwn(names, v) ? names[v] : v)).filter(
        r => records === 'legacy' || !['sub_agent_activity', 'item_completed'].includes(r.payload?.type)
      );
    const write = (name, list) => {
      const path = join(f.dir, name);
      writeFileSync(
        path,
        rows(list)
          .map(r => JSON.stringify(r) + '\n')
          .join('')
      );
      return path;
    };
    const parent = write('fork-parent.jsonl', fork.parent),
      tool = 'collaborationspawn_agent',
      at = turn => ({ session_id: 'family', turn_id: turn, transcript_path: parent });
    await f.send({
      ...at(f.root.turn_id),
      hook_event_name: 'PreToolUse',
      tool_name: tool,
      tool_use_id: 'spawn',
      tool_input: { task_name: 'review', message: 'work' }
    });
    await f.send({
      ...at(f.root.turn_id),
      hook_event_name: 'PostToolUse',
      tool_name: tool,
      tool_use_id: 'spawn',
      tool_response: JSON.stringify({ task_name: '/root/review' })
    });
    await f.send({ ...at(f.root.turn_id), hook_event_name: 'Stop' });
    // The next request (resumed on 0.166.0) admits a spawn of its own; the helper's first hook Hurry Up sees is in its later turn.
    await f.send({ ...at('new-turn'), hook_event_name: 'UserPromptSubmit', prompt: 'HURRYUP 2m' });
    const next = f.c.require('family').root;
    await f.send({
      ...at('new-turn'),
      hook_event_name: 'PreToolUse',
      tool_name: tool,
      tool_use_id: 'b',
      tool_input: { task_name: 'other', message: 'work' }
    });
    await f.send({
      ...at('new-turn'),
      hook_event_name: 'PostToolUse',
      tool_name: tool,
      tool_use_id: 'b',
      tool_response: JSON.stringify({ task_name: '/root/other' })
    });
    const path = write('fork-child.jsonl', fork.child);
    const output = await f.send({
      session_id: 'family',
      agent_id: 'child',
      agent_type: 'default',
      turn_id: 'child-turn-2',
      transcript_path: path,
      hook_event_name: 'SubagentStart'
    });
    assert.equal(f.c.lookup('child')?.root.turn, f.binding.root.turn, 'the helper joins the request whose spawn made it');
    assert.equal(f.c.bindings.read({ codexSpawns: 'family' })[hash('b')].child, undefined, "the next request's spawn is not given it");
    assert.notEqual(hash(f.c.lookup('child').root), hash(next));
    // That later turn was started by the next request: refused, never charged to either as the helper's own work.
    assert.equal(output.continue, false);
    assert.match(output.stopReason, ELSEWHERE);
  });
}

// Another hook process may run while a start has decided its helper's request and recorded it, before its attach: the
// helper is not bound yet, which must not be taken for finished.
for (const order of ['early', 'late']) {
  test(`Codex v2: hooks run while a helper is being bound neither drop its spawn record nor discard its start (${order} start)`, async t => {
    const f = installedFixture(t),
      x = codex(f),
      other = new Controller(f.cfg),
      attach = f.c.attach.bind(f.c);
    await x.spawn(f.root, 'spawn');
    const child = x.create(f.root, 'spawn', 'child'),
      result = x.resultInput(f.root, 'spawn', '/root/review');
    if (order === 'late') await x.result(f.root, 'spawn');
    f.c.attach = (...args) => {
      // Another spawn is admitted (it prunes), and the spawn's result arrives (again, for a late start).
      admitCodexSpawn(
        other,
        f.binding,
        { tool_name: x.tool, tool_use_id: 'other', turn_id: f.root.turn_id, transcript_path: x.file },
        true
      );
      recordCodexResult(other, f.binding, result);
      return attach(...args);
    };
    try {
      startCodexChild(f.c, { ...child, hook_event_name: 'SubagentStart' });
    } finally {
      f.c.attach = attach;
    }
    if (order === 'early') x.output('spawn', JSON.stringify({ task_name: '/root/review' }));
    assert.equal(x.rows()[hash('spawn')]?.child, 'child', 'the spawn keeps the helper being bound');
    assert.equal(await x.charged('child'), hash(f.binding.root));
    // The name is reused in the next request: its helper is that request's.
    await x.stop(child);
    await x.end(f.root);
    const next = await x.request('new-turn');
    await x.spawn(next.parent, 'new-spawn');
    assert.notEqual((await x.start(x.create(next.parent, 'new-spawn', 'new-child'))).continue, false);
    assert.equal(await x.charged('new-child'), hash(next.root));
  });
}
