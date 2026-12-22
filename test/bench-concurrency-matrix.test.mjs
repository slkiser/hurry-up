import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { Controller, emptyTokens, exclusiveTokens } from '../integrations/common.mjs';
import { T3_DRIVERS, t3Turn } from '../integrations/t3.mjs';
import { snapshot } from '../src/pricing.mjs';
import { controllerConfig, testClock } from './product-harness.mjs';
import { app, temp, t3, turn, tool, CURRENT_SCHEMA } from './t3-test-helpers.mjs';

// Tier 3. A is a T3 root. B can share the adapter, the checkout, or
// both. Mixed hosts cannot be installed in the same profile.
const axes = {
  pair: ['codex+codex', 'codex+t3-codex', 'claude+claude', 'claude+t3-claude', 'claude+t3-codex', 'codex+opencode', 'codex+pi'],
  profile: ['shared', 'distinct'],
  cwd: ['same', 'different'],
  policy: ['finish', 'stop-now'],
  limit: ['time', 'cost'],
  depth: [0, 1, 2],
  action: ['withdraw', 'expire', 'finish', 'resume', 'revise', 'cancel'],
  projection: ['ready', 'late'],
  delivery: ['duplicate', 'stale']
};
function candidates() {
  let rows = [{}];
  for (const [key, values] of Object.entries(axes)) rows = rows.flatMap(row => values.map(value => ({ ...row, [key]: value })));
  return rows.filter(({ pair, profile }) => profile === 'distinct' || pair.endsWith(pair.split('+')[0]));
}
function pairs(row) {
  const fields = Object.entries(row).map(([name, value]) => name + '=' + value);
  return fields.flatMap((a, i) => fields.slice(i + 1).map(b => a + ' ' + b));
}
// Greedy set cover with declaration order as the tie breaker. Cache the
// uncovered pairs of each candidate so the search stays small and stable.
function cover(rows) {
  const choices = rows.map(row => ({ row, remaining: pairs(row) })),
    selected = [];
  for (;;) {
    const best = choices.reduce((a, b) => (b.remaining.length > a.remaining.length ? b : a));
    if (!best.remaining.length) return selected;
    selected.push(best.row);
    const seen = new Set(best.remaining);
    for (const choice of choices) choice.remaining = choice.remaining.filter(pair => !seen.has(pair));
  }
}
const valid = candidates(),
  matrix = cover(valid);
test('Tier 3 · every feasible pair is covered inside the integration budget', () => {
  assert.deepEqual(new Set(matrix.flatMap(pairs)), new Set(valid.flatMap(pairs)));
  assert.ok(matrix.length >= 42 && matrix.length <= 60, String(matrix.length));
});

const sameTask = 'Inspect the parser.';
const price = snapshot({ fixture: { models: { model: { cost: { input: 1, output: 2 } } } } }, 'fixture', 'model', '2026-10-01T00:00:00Z');
async function exercise(t, row, triple = false) {
  const dir = temp(t),
    db = t3(dir, { schema: CURRENT_SCHEMA }),
    serverArgs = app(dir),
    clock = testClock();
  const [first, second] = row.pair.split('+');
  async function open(name, host, inT3, profile) {
    const cwd = join(dir, row.cwd === 'same' ? 'checkout' : name),
      directory = join(dir, 'installations', profile.repeat(24));
    mkdirSync(cwd, { recursive: true });
    const config = controllerConfig(directory, host, { installationId: profile.repeat(24), config: { mode: row.policy } });
    const c = new Controller(config, { now: clock.now, fetcher: async () => assert.fail('unexpected network') });
    c.hostLookup = null;
    c.price = async () => price;
    c.t3Found = inT3
      ? { pid: 4242, stateDir: db.stateDir, serverArgs, args: host === 'codex' ? 'codex app-server' : 'claude --output-format stream-json' }
      : null;
    const session = 'session-' + name,
      text = (name === 'a' ? (row.limit === 'time' ? 'HURRY UP 1m' : 'HURRY UP $0.01') : 'HURRY UP 10m') + '\n' + sameTask;
    let route;
    if (inT3) {
      const publish = () => turn(db, { thread: 'thread-' + name, run: 'run-' + name, native: session, driver: T3_DRIVERS[host], text });
      const delayed = name === 'a' && row.projection === 'late';
      if (!delayed) publish();
      let retries = 0;
      const found = await t3Turn(c, { session_id: session, prompt: text, cwd }, session, {
        wait: async () => {
          assert.equal(++retries, 1);
          publish();
        }
      });
      assert.equal(retries, Number(delayed));
      assert.equal(found.kind, 'user', found.issue ?? found.block);
      route = found.t3;
    }
    const b = c.receive(session, 'same-turn', text, { cwd, t3: route });
    if (inT3) assert.equal(c.t3Run('thread-' + name, 'run-' + name).runId, b.runId);
    return { c, b };
  }
  const { c, b } = await open('a', first, true, 'a');
  const others = [await open('b', second.replace('t3-', ''), second.startsWith('t3-'), row.profile === 'shared' ? 'a' : 'b')];
  if (triple) others.push(await open('c', first, false, 'a'));
  const receipt = ({ c, b }) => c.runtime.receipt(b.root);
  const event = { id: 'shared-event', type: 'boundary', work: 'task' };
  for (const peer of others) {
    assert.notEqual(peer.b.runId, b.runId);
    assert.equal(peer.c.event(peer.b, event).allow, true);
    if (peer.c.install.capabilities.children) {
      const child = peer.c.attach(peer.b, 'child-' + peer.b.session);
      if (peer.b.root.installation === b.root.installation) {
        assert.throws(() => c.attach(b, child.session), { code: 'binding' });
        assert.equal(c.runtime.read(b.root).people[child.agent], undefined);
      }
    }
  }
  const before = others.map(receipt);
  let owner = b;
  for (let i = 0; i < row.depth; i++) owner = c.attach(owner, 'own-' + i);
  assert.equal(owner.runId, b.runId);
  const usage = async input =>
    c.usage(owner, {
      activity: 'same',
      provider: 'fixture',
      model: 'model',
      tokens: { ...emptyTokens(), input },
      semantics: exclusiveTokens
    });
  if (row.limit === 'cost') await c.select(b, { provider: 'fixture', model: 'model' });
  assert.equal(c.event(b, event).allow, true);
  if (row.delivery === 'duplicate') assert.equal(c.event(b, event).duplicate, true);
  else {
    const beforeLate = receipt({ c, b });
    assert.equal(c.event(b, { id: 'late', type: 'finish', runId: 'prior-run' }).stale, true);
    assert.deepEqual(receipt({ c, b }), beforeLate);
  }
  const state = () => c.runtime.read(b.root);
  switch (row.action) {
    case 'withdraw':
      c.runtime.clarify(b.root, 'reply', 'HURRY UP OFF');
      assert.equal(receipt({ c, b }).closed.reason, 'user-withdrawn');
      break;
    case 'expire': {
      if (row.limit === 'cost') assert.equal((await usage(20000)).error, undefined);
      else clock.advance(61000);
      const result = c.event(b, { ...event, id: 'expired' });
      assert.equal(state().triggered, true);
      assert.equal(result.allow, row.policy === 'finish');
      break;
    }
    case 'finish':
      c.finish(owner, 'done');
      assert.equal(c.active(owner), false);
      break;
    case 'resume': {
      c.finish(b, 'done');
      const resumed = c.continueRoot(b.session, 'again');
      assert.equal(c.finish(b, 'late').stale, true);
      assert.equal(c.active(resumed), true);
      break;
    }
    case 'revise':
      c.runtime.revise(b, 'reply', 'HURRY UP SET 2m', c.install.capabilities);
      assert.equal(state().intent.limits.timeMs, 120000);
      assert.equal(c.finish(b, 'late').stale, true);
      break;
    case 'cancel': {
      const peer = others[0].b;
      if (!peer.t3) turn(db, { thread: 'thread-b', run: 'run-b', native: 'foreign', text: sameTask });
      db.subagent({ id: 'other-task', parent: 'thread-b', run: 'run-b', child: 'foreign-kid' });
      const out = await tool(c, b.session, b.turn, 'mcp__t3_code__task_cancel', { taskId: 'other-task' });
      assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
      break;
    }
  }
  assert.deepEqual(others.map(receipt), before);
  for (const peer of others) {
    assert.equal(peer.c.lookup(peer.b.session).runId, peer.b.runId);
    assert.equal(peer.c.event(peer.b, { ...event, id: 'after' }).allow, true);
    if (peer.c.install.capabilities.children) assert.equal(peer.c.lookup('child-' + peer.b.session).runId, peer.b.runId);
  }
}
for (const row of matrix) test('Tier 3 · ' + Object.values(row).join(' '), t => exercise(t, row));
for (const host of ['codex', 'claude'])
  for (const action of axes.action)
    test('Tier 3 · ' + host + ' T3 siblings + standalone with shared hooks · ' + action, t =>
      exercise(
        t,
        {
          pair: host + '+t3-' + host,
          profile: 'shared',
          cwd: 'same',
          policy: 'stop-now',
          limit: 'cost',
          depth: 2,
          action,
          projection: 'late',
          delivery: 'duplicate'
        },
        true
      )
    );
