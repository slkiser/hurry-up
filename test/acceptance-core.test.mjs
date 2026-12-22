import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { start, reduce } from '../src/core.mjs';
import { read, intentOf } from '../src/intent.mjs';
import { Runtime, dispatch } from '../src/runtime.mjs';
import { Store } from '../src/store.mjs';

const root = { installation: 'acceptance-install', instance: 'instance', session: 'session', host: 'fixture', turn: 'turn', agent: 'root' };
const clock = n => ({ wall: 1_000_000 + n, mono: 10_000 + n, boot: 'acceptance-boot' });
const capabilities = { steer: true, usage: true, children: true, stop: true };
const state = prompt => start({ root, intent: intentOf(read(prompt), prompt), clock: clock(0), capabilities });
const boundary = (id, time, extra = {}) => ({ id, type: 'boundary', agent: 'root', work: 'work', clock: clock(time), ...extra });
function fixture(t) {
  const dir = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'hurry-up independent '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let time = 0;
  // The store's own directory is one Hurry Up creates (on Windows a pre-existing temp folder is not private).
  const runtime = new Runtime({ store: new Store(path.join(dir, 'store')), now: () => clock(time) });
  return {
    runtime,
    setTime: value => {
      time = value;
    }
  };
}

test('ACC-core: near-limit delegation closes before the deadline without changing it', () => {
  const r = reduce(state('HURRYUP 1m'), boundary('near', 53_000, { work: 'delegate' }));
  assert.equal(r.allow, false);
  assert.equal(r.state.triggered, false);
  assert.equal(r.state.intent.limits.timeMs, 60_000);
});
test('ACC-core: unknown cost blocks billable work but not trusted local status or closure', () => {
  const s = state('HURRYUP $5');
  assert.equal(reduce(s, boundary('task', 1)).allow, false);
  for (const work of ['status', 'close', 'report'])
    assert.equal(reduce(s, boundary(`local-${work}`, 2, { work, billable: false })).allow, true);
  assert.equal(reduce(s, boundary('billable-report', 3, { work: 'report', billable: true })).allow, false);
});
test('ACC-core: ordinary callback cannot resurrect a confirmed-stopped participant', () => {
  const s = state('HURRYUP 1m kill');
  let r = reduce(s, boundary('expire', 60_000));
  r = reduce(r.state, boundary('stopped', 60_001, { type: 'stop-result', epoch: 0, controlGeneration: 1, confirmed: true }));
  r = reduce(r.state, boundary('stale-active', 60_002, { active: true }));
  assert.equal(r.state.people.root.active, false);
  assert.equal(r.state.people.root.stop, 'confirmed');
  assert.equal(r.allow, false);
});
test('ACC-core: stale lifecycle callback cannot close a trusted resumed epoch', () => {
  let r = reduce(state('HURRYUP 1m'), boundary('finish', 1, { type: 'finish', epoch: 0, controlGeneration: 0 }));
  r = reduce(r.state, boundary('resume', 2, { type: 'resume', trusted: true, epoch: 1 }));
  r = reduce(r.state, boundary('old-finish', 3, { type: 'finish', epoch: 0, controlGeneration: 0 }));
  assert.equal(r.state.people.root.active, true);
  assert.equal(r.state.start.wall, clock(0).wall);
});
test('ACC-runtime: failed steering persists uncertainty; idempotent retry keeps its effect identity', async t => {
  const { runtime, setTime } = fixture(t),
    prompt = 'HURRYUP 1m';
  runtime.prepare(root, prompt, { capabilities });
  setTime(40_000);
  const keys = [];
  let r = await dispatch(runtime, root, boundary('delivery', 1), {
    idempotent: true,
    steer: async (_agent, _text, key) => {
      keys.push(key);
      throw new Error('test transport failed');
    }
  });
  assert.equal(r.allow, false);
  assert.equal(runtime.effects(root).filter(e => e.status === 'unconfirmed').length, 1);
  r = await dispatch(runtime, root, boundary('delivery', 1), {
    idempotent: true,
    steer: async (_agent, _text, key) => {
      keys.push(key);
      return { accepted: true };
    }
  });
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal(runtime.effects(root).filter(e => e.status === 'accepted').length, 1);
});
test('ACC-runtime: cancellation targets deepest owned descendants before root, never unrelated participants', async t => {
  const { runtime, setTime } = fixture(t),
    prompt = 'HURRYUP 1m kill';
  runtime.prepare(root, prompt, { capabilities });
  runtime.event(root, boundary('child', 0, { type: 'attach', child: 'child', parent: 'root' }));
  runtime.event(root, boundary('grandchild', 0, { type: 'attach', agent: 'child', child: 'grandchild', parent: 'child' }));
  setTime(60_000);
  const stopped = [];
  await dispatch(runtime, root, boundary('expired', 0), {
    stop: async agent => {
      stopped.push(agent);
      return { confirmed: true };
    },
    steer: async () => ({ accepted: true })
  });
  assert.deepEqual(stopped, ['grandchild', 'child', 'root']);
  assert.equal(runtime.read(root).people.root.stop, 'confirmed');
});
