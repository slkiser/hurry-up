import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Controller, emptyTokens, exclusiveTokens } from '../integrations/common.mjs';
import { policyFacts } from '../integrations/observations.mjs';
import { start, reduce } from '../src/core.mjs';
import { snapshot } from '../src/pricing.mjs';
import { hash } from '../src/value.mjs';
import { privateTemp } from './private-temp.mjs';

const catalog = { vendor: { models: { a: { cost: { input: 1, output: 2 } }, b: { cost: { input: 3, output: 4 } } } } };
const priced = (provider = 'vendor', model = 'a') => snapshot(catalog, provider, model, '2026-09-22T00:00:00.000Z');
const driver = { steer: async () => true };
function fixture(t, prompt = 'HURRYUP 1s', activation = 'both') {
  const directory = privateTemp('hurryup-observations ');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let ms = 1000;
  const config = {
    version: 1,
    installationId: 'test',
    host: 'fixture',
    hostVersion: '1',
    payloadHash: 'build',
    directory,
    runtimeDirectory: join(directory, 'runtime'),
    activation,
    config: {},
    capabilities: { steer: true, usage: true, children: true, stop: true }
  };
  const options = {
    now: () => ({ wall: ms, mono: ms, boot: 'PRIVATE boot identifier' }),
    fetcher: async () => {
      throw new Error('Network forbidden');
    }
  };
  const make = () => {
    const c = new Controller(config, options);
    c.price = async (p, m) => (p && m ? priced(p, m) : null);
    return c;
  };
  const c = make(),
    b = c.receive('PRIVATE root session', 'PRIVATE root turn', prompt);
  const rows = kind =>
    readFileSync(join(config.runtimeDirectory, 'observations.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(JSON.parse)
      .filter(r => !kind || r.kind === kind);
  // The reading activated at receipt; the host's selected model prices a cost budget before its first request.
  const commit = (binding = b) => c.select(binding, { provider: 'vendor', model: 'a' });
  return {
    c,
    b,
    config,
    make,
    rows,
    commit,
    advance: n => {
      ms += n;
    }
  };
}

test('deterministic activation is recorded at receipt without steering; redelivery keeps its digest and commit time', async t => {
  const f = fixture(t);
  const first = f.rows('activation')[0];
  assert.equal(first.active, true);
  assert.equal(first.activationPath, 'automatic');
  assert.equal(first.decisionKind, 'budget');
  assert.equal(first.reading, 'deterministic');
  assert.equal(first.status, 'active');
  assert.deepEqual(first.limits, { timeMs: 1000 });
  assert.deepEqual(first.rule, { any: ['time'] });
  assert.deepEqual(first.strictness, { time: 'nominal' });
  assert.equal(first.mode, 'stop-now');
  assert.equal(first.receivedAt, 1000);
  assert.equal(first.committedAt, 1000);
  assert.equal(first.deadlineAt, 2000);
  assert.equal(first.elapsedMs, 0);
  await f.c.boundary(f.b, { id: 'quiet', work: 'task', billable: true }, driver);
  assert.equal(f.rows('steer').length, 0);
  assert.equal(f.rows('boundary')[0].policy.reminderDue, false);
  f.advance(200);
  f.c.receive(f.b.session, f.b.turn, 'HURRYUP 1s');
  assert.equal(f.rows('activation').length, 1, 'a redelivered prompt is not a second activation');
  const again = f.c.runtime.prepare(f.b.root, 'HURRYUP 1s');
  assert.equal(again.digest, f.c.runtime.receipt(f.b.root).digest);
  assert.equal(again.received.wall, 1000);
  const encoded = JSON.stringify(f.rows());
  for (const secret of ['PRIVATE', f.config.directory, 'HURRYUP 1s']) assert.equal(encoded.includes(secret), false);
});

test('reference, disabled, explicit and ask activations are recorded independently of reminders', async t => {
  const reference = fixture(t, 'Explain "HURRY UP" within 1 second');
  assert.equal(reference.rows('activation')[0].active, false);
  assert.equal(reference.rows('activation')[0].decisionKind, 'inactive');
  assert.equal(reference.rows('activation')[0].limits, null);
  const disabled = fixture(t, 'HURRYUP 1s', 'explicit');
  assert.equal(disabled.rows('activation')[0].activationPath, 'disabled');
  assert.equal(disabled.rows('activation')[0].active, false);
  const explicit = fixture(t, '/hurry-up 1s', 'explicit');
  assert.equal(explicit.rows('activation')[0].activationPath, 'explicit');
  assert.deepEqual(explicit.rows('activation')[0].limits, { timeMs: 1000 });
  assert.equal(explicit.rows('steer').length, 0);
  const plain = fixture(t, 'An ordinary task');
  assert.equal(plain.rows('activation')[0].decisionKind, 'inactive');
  const ask = fixture(t, 'HURRY UP 1m 2m\nHURRYUP spend $3 or $5'),
    row = ask.rows('activation')[0];
  assert.deepEqual(
    [row.active, row.decisionKind, row.status, row.questionClasses, row.refusalReason],
    [true, 'clarify', 'ask', ['invalid'], 'awaiting-user']
  );
});

test('boundary policy retains original due stage across disk replay and later elapsed time', async t => {
  const f = fixture(t);
  f.advance(600);
  const event = { id: 'crossed-half', work: 'task', billable: true };
  await f.c.boundary(f.b, event, driver);
  const first = f.rows('boundary')[0];
  assert.deepEqual(first.policy.dimensions.time, {
    used: 600,
    limit: 1000,
    fraction: 0.6,
    unknown: false,
    exceeded: false,
    stage: 1,
    previousStage: 0,
    due: true
  });
  f.advance(500);
  await f.c.boundary(f.b, { id: 'later', work: 'task' }, driver);
  const restored = f.make(),
    b = restored.require(f.b.session, f.b.turn);
  await restored.boundary(b, event, driver);
  const replay = f.rows('boundary').at(-1);
  assert.equal(replay.duplicate, true);
  assert.deepEqual(replay.policy, first.policy);
  assert.equal(replay.elapsedMs, 1100);
  assert.equal(f.rows('steer').filter(r => r.eventId === event.id).length, 1);
  const saved = restored.runtime.receipt(b.root).state.events[event.id].policy;
  assert.deepEqual(policyFacts(saved), first.policy);
});

test('policy exposes cutoff, post-limit work, local closure and delivery failure separately', async t => {
  const f = fixture(t, 'HURRYUP 1s nudge');
  f.advance(900);
  await f.c.boundary(f.b, { id: 'delegation', work: 'delegate', billable: true }, driver);
  let row = f.rows('boundary').at(-1);
  assert.equal(row.allow, false);
  assert.equal(row.policy.delegationPhase, 'cutoff');
  assert.equal(row.policy.admissionReason, 'delegation-cutoff');
  assert.equal(row.policy.expansion, 'delegation');
  f.advance(200);
  await f.c.boundary(f.b, { id: 'finish-work', work: 'task', billable: true }, driver);
  row = f.rows('boundary').at(-1);
  assert.equal(row.policy.admissionReason, 'finish-current-work');
  assert.equal(row.policy.expansion, 'unknown');
  assert.equal(row.policy.dimensions.time.due, true);
  await f.c.boundary(f.b, { id: 'closure', work: 'close', billable: false }, driver);
  row = f.rows('boundary').at(-1);
  assert.equal(row.policy.admissionReason, 'local-closure');
  assert.equal(row.policy.expansion, 'none');
  await f.c.boundary(f.b, { id: 'lost-delivery', work: 'task' }, { steer: async () => false });
  row = f.rows('boundary').at(-1);
  assert.equal(row.policy.allow, true);
  assert.equal(row.allow, false);
  assert.equal(row.refusalReason, 'delivery-unconfirmed');
});

for (const combination of ['any', 'all'])
  test(`retained ${combination} policy distinguishes time/cost/quota stages and combined trigger`, () => {
    const root = { host: 'fixture', turn: 'turn', agent: 'root' },
      clock = { wall: 1000, mono: 1000, boot: 'boot' };
    const request = 'HURRY UP: 1 second, $2, 10 requests of quota',
      span = (dimension, text) => ({ dimension, start: request.indexOf(text), end: request.indexOf(text) + text.length, text });
    const intent = {
      active: true,
      request,
      limits: { timeMs: 1000, cost: '2000000000', quota: { kind: 'units', value: 10, unit: 'request' } },
      rule: { [combination]: ['time', 'cost', 'quota'] },
      mode: 'finish',
      questions: [],
      delegation: 'unspecified',
      evidence: [span('time', '1 second'), span('cost', '$2'), span('quota', '10 requests')]
    };
    let state = start({
      root,
      intent,
      clock,
      capabilities: { steer: true, usage: true, children: true },
      price: priced(),
      quota: { attributable: true, accountHash: 'account', meter: 'meter', unit: 'request', window: 'window', used: 100, revision: 1 }
    });
    const step = event => {
      const result = reduce(state, { agent: 'root', clock: { ...clock, wall: 1600, mono: 1600 }, ...event });
      state = result.state;
      return result;
    };
    step({
      id: 'usage',
      type: 'usage',
      observation: {
        id: 'request',
        participant: 'root',
        revision: 1,
        final: true,
        provider: 'vendor',
        model: 'a',
        price: priced(),
        tokens: { ...emptyTokens(), input: 2000000 },
        semantics: exclusiveTokens
      }
    });
    step({
      id: 'quota',
      type: 'quota',
      observation: { attributable: true, accountHash: 'account', meter: 'meter', unit: 'request', window: 'window', used: 106, revision: 2 }
    });
    const first = step({ id: 'first', type: 'boundary', work: 'task' }).policy;
    assert.equal(first.triggered, combination === 'any');
    assert.equal(first.dimensions.time.stage, 1);
    assert.equal(first.dimensions.cost.stage, 1000000);
    assert.equal(first.dimensions.quota.stage, 1);
    for (const value of Object.values(first.dimensions)) assert.equal(value.due, true);
    assert.equal(first.dimensions.cost.used, '2000000000');
    assert.equal(first.dimensions.quota.used, 6);
    const next = step({ id: 'next', type: 'boundary', work: 'task' }).policy;
    assert.equal(next.dimensions.cost.due, combination === 'any');
    assert.equal(next.dimensions.time.due, false);
    assert.equal(next.reminderDue, combination === 'any');
    step({
      id: 'quota-full',
      type: 'quota',
      observation: { attributable: true, accountHash: 'account', meter: 'meter', unit: 'request', window: 'window', used: 110, revision: 3 }
    });
    const done = step({ id: 'done', type: 'boundary', work: 'task', clock: { ...clock, wall: 2100, mono: 2100 } }).policy;
    assert.equal(done.triggered, true);
    for (const value of Object.values(done.dimensions)) assert.equal(value.due, true);
  });

test('unknown quota records requested dimension and safe refusal, never a measured allowance', async t => {
  const f = fixture(t, 'HURRYUP use 10 requests of quota');
  // A pre-v8 quota receipt continues to enforce its stored constraint.
  const { c, b } = f;
  const legacy = c.runtime.store.transaction(b.root, old => {
    const request = 'HURRYUP use 10 requests of quota';
    const intent = {
      active: true,
      request,
      grammar: 'hurry-up-reading/7',
      limits: { quota: { kind: 'units', value: 10, unit: 'request' } },
      rule: { any: ['quota'] },
      mode: 'finish',
      questions: [],
      delegation: 'unspecified',
      evidence: [{ dimension: 'quota', start: 12, end: 23, text: '10 requests' }]
    };
    old.grammar = intent.grammar;
    old.request = request;
    old.reading = { ...old.reading, ...intent, status: 'active' };
    old.digest = hash(old.reading);
    old.state = start({ root: b.root, intent, clock: old.received, capabilities: c.install.capabilities });
    delete old.baseline;
    return { value: old, result: old };
  });
  c.activation(b, legacy);
  const activation = f.rows('activation').at(-1);
  assert.equal(activation.limits.quota.unitHash, hash('request'));
  assert.equal(activation.refusalReason, 'quota-unavailable');
  await f.c.boundary(f.b, { id: 'quota-unknown', work: 'task', billable: true }, driver);
  const row = f.rows('boundary')[0];
  assert.equal(row.allow, false);
  assert.equal(row.policy.dimensions.quota.unknown, true);
  assert.equal(row.policy.dimensions.quota.used, null);
  assert.equal(row.policy.dimensions.quota.limit, null);
  assert.equal(row.policy.dimensions.quota.fraction, null);
  assert.equal(row.policy.dimensions.quota.due, true);
});

test('accounting records actual model mapping, revisions, conflicts, categories and late settlement', async t => {
  const f = fixture(t, 'HURRYUP $5'),
    { c, b } = f;
  await f.commit();
  const nativeProvider = 'PRIVATE native provider',
    nativeModel = 'PRIVATE served model';
  c.install.pricingMap = { [`${nativeProvider}/${nativeModel}`]: { provider: 'vendor', model: 'b' } };
  c.price = async (p, m) => (p === nativeProvider ? priced('vendor', 'b') : priced(p, m));
  await c.expect(b, 'PRIVATE attempt', { provider: 'vendor', model: 'a' });
  let row = f.rows('accounting').at(-1);
  assert.equal(row.modelVerified, false);
  assert.equal(row.selectedModelHash, hash('a'));
  assert.equal(row.modelHash, null);
  assert.equal(row.accounting.unknownCount, 1);
  const usage = {
    activity: 'PRIVATE attempt',
    provider: nativeProvider,
    model: nativeModel,
    tokens: { ...emptyTokens(), input: 1000000 },
    semantics: exclusiveTokens
  };
  await c.usage(b, { ...usage, final: false });
  row = f.rows('accounting').at(-1);
  assert.equal(row.nativeProviderHash, hash(nativeProvider));
  assert.equal(row.nativeModelHash, hash(nativeModel));
  assert.equal(row.modelHash, hash('b'));
  assert.equal(row.providerHash, hash('vendor'));
  assert.equal(row.priceFingerprint, hash(priced('vendor', 'b')));
  assert.equal(row.catalogHash, hash(catalog));
  assert.equal(row.modelVerified, true);
  assert.equal(row.revision, 1);
  assert.equal(row.final, false);
  assert.equal(row.accounting.status, 'provisional');
  assert.equal(row.estimatedUSD, '3.000000000');
  assert.equal(row.categoryKeys.length, 7);
  assert.deepEqual(row.missingCategories, []);
  assert.deepEqual(row.covers, [hash(usage.activity)]);
  assert.equal(row.coverageHash, hash([usage.activity]));
  assert.equal(row.semanticsHash, hash(exclusiveTokens));
  c.finish(b, 'done-before-settlement');
  await c.usage(b, { ...usage, revision: 2 });
  row = f.rows('accounting').at(-1);
  assert.equal(row.accounting.status, 'known');
  assert.equal(row.final, true);
  assert.equal(row.revision, 2);
  await c.usage(b, { ...usage, revision: 1 });
  row = f.rows('accounting').at(-1);
  assert.equal(row.disposition, 'stale');
  assert.equal(row.observedRevision, 1);
  assert.equal(row.revision, 2);
  await c.usage(b, { ...usage, revision: 2, tokens: { ...emptyTokens(), input: 2000000 } });
  row = f.rows('accounting').at(-1);
  assert.equal(row.disposition, 'conflict');
  assert.equal(row.priced, false);
  assert.equal(row.estimatedUSD, null);
  assert.equal(row.accounting.status, 'unknown');
  await c.usage(b, { ...usage, revision: 3 });
  row = f.rows('accounting').at(-1);
  assert.equal(row.disposition, 'recorded');
  assert.equal(row.accounting.estimatedUSD, '3.000000000');
  assert.equal(row.accounting.unknownCount, 0);
  assert.equal(JSON.stringify(f.rows()).includes('PRIVATE'), false);
});

test('accounting preserves known subtotal beside missing categories, unresolved attempts and unverified model', async t => {
  const f = fixture(t, 'HURRYUP $5'),
    { c, b } = f;
  await f.commit();
  const usage = { provider: 'vendor', model: 'a', tokens: { ...emptyTokens(), input: 1000000 }, semantics: exclusiveTokens };
  await c.usage(b, { ...usage, activity: 'known' });
  await c.expect(b, 'failed', { provider: 'vendor', model: 'a' });
  c.event(b, { id: 'failed-end', type: 'attempt-end', activity: 'failed' });
  let row = f.rows('accounting').at(-1);
  assert.equal(row.operation, 'attempt-end');
  assert.equal(row.accounting.inflight, 0);
  assert.equal(row.accounting.status, 'unknown');
  assert.equal(row.accounting.knownSubtotalUSD, '1.000000000');
  await c.usage(b, { ...usage, activity: 'partial', tokens: { input: 4, output: 3 } });
  row = f.rows('accounting').at(-1);
  assert.equal(row.priced, false);
  assert.ok(row.missingCategories.includes('cache_read'));
  assert.equal(row.accounting.unknownCount, 2);
  await c.expect(b, 'selected-only', { provider: 'vendor', model: 'a' });
  await c.usage(b, { ...usage, activity: 'selected-only', modelVerified: false });
  row = f.rows('accounting').at(-1);
  assert.equal(row.modelVerified, false);
  assert.equal(row.priceFingerprint, null);
  assert.equal(row.priced, false);
  assert.equal(row.accounting.estimatedUSD, '1.000000000');
  const covers = Array.from({ length: 257 }, (_, i) => `coverage-${i}`);
  await c.usage(b, { ...usage, activity: 'wide-aggregate', aggregate: true, covers });
  row = f.rows('accounting').at(-1);
  assert.equal(row.coverageCount, 257);
  assert.equal(row.covers.length, 256);
  assert.equal(row.coverageTruncated, true);
  assert.equal(row.coverageHash, hash([...covers].sort()));
});

test('the first request of a cost budget is priced from the selected model and accounted as recorded, never pending', async t => {
  const f = fixture(t, 'HURRYUP $5'),
    { c, b } = f;
  assert.equal(f.rows('activation')[0].refusalReason, 'accounting-unknown', 'unpriced until the host names its model');
  await f.commit();
  assert.deepEqual(c.runtime.read(b.root).issues, []);
  await c.expect(b, 'first', { provider: 'vendor', model: 'a' });
  await c.usage(b, {
    activity: 'first',
    provider: 'vendor',
    model: 'a',
    tokens: { ...emptyTokens(), input: 1000000 },
    semantics: exclusiveTokens
  });
  const row = f.rows('accounting').at(-1);
  assert.equal(row.disposition, 'recorded');
  assert.equal(row.priced, true);
  assert.equal(row.accounting.estimatedUSD, '1.000000000');
  assert.ok(f.rows('accounting').every(r => r.disposition !== 'pending'));
});

test('restoration, redelivery and observed late attachment preserve shared root lifetime', async t => {
  const f = fixture(t);
  f.advance(1200);
  await f.c.boundary(f.b, { id: 'expired', work: 'task' }, driver);
  const before = f.rows('boundary').at(-1),
    child = f.c.attach(f.b, 'PRIVATE child');
  const attach = f.rows('attach')[0];
  for (const key of ['rootTurnHash', 'rootSessionHash', 'receivedAt', 'deadlineAt', 'clockStartHash', 'limitsHash']) {
    assert.equal(attach[key], before[key]);
    assert.equal(attach.inherited[key], before[key]);
  }
  assert.equal(attach.observedAfterTrigger, true);
  assert.equal(attach.elapsedMs, 1200);
  assert.equal(attach.parent, hash(f.b.agent));
  f.c.receive(child.session, 'PRIVATE new child turn', 'PRIVATE child prompt');
  let row = f.rows('continuation').at(-1);
  assert.equal(row.reason, 'child-input');
  assert.equal(row.identityHash, hash('PRIVATE new child turn'));
  assert.equal(row.authorizedRevision, false);
  f.c.receive(f.b.session, f.b.turn, 'HURRYUP 1s');
  assert.equal(f.rows('continuation').at(-1).reason, 'root-redelivery');
  const restored = f.make();
  restored.require(f.b.session, f.b.turn);
  restored.require(f.b.session, f.b.turn);
  row = f.rows('continuation').at(-1);
  assert.equal(row.reason, 'binding-restored');
  assert.equal(row.before, null);
  assert.equal(row.deadlineAt, before.deadlineAt);
  assert.equal(row.clockStartHash, before.clockStartHash);
  assert.equal(f.rows('continuation').filter(r => r.reason === 'binding-restored').length, 1);
  assert.equal(JSON.stringify(f.rows()).includes('PRIVATE'), false);
});

test('clarification observations identify an authorized revision but retain original clock and accounting', async t => {
  const f = fixture(t, 'HURRY UP 1m 2m\nHURRYUP fix it soon'),
    { c, b } = f;
  c.event(b, { id: 'old-attempt', type: 'expect', activity: 'old-attempt', pending: true, price: null });
  f.advance(2000);
  c.finish(b, 'asked');
  c.receive(b.session, 'PRIVATE reply', 'HURRY UP 5m');
  const received = f.rows('continuation').find(r => r.reason === 'clarification-received'),
    row = f.rows('continuation').at(-1);
  assert.equal(received.authorizedRevision, true);
  assert.equal(received.before.accounting.expected, 1);
  assert.equal(row.reason, 'clarification-committed');
  assert.equal(row.receivedAt, row.before.receivedAt);
  assert.equal(row.clockStartHash, row.before.clockStartHash);
  assert.equal(row.rootTurnHash, hash(b.root.turn));
  assert.equal(row.deadlineAt, 301000);
  assert.equal(row.elapsedMs, 2000);
  assert.equal(row.accounting.expected, 1);
  const activation = f.rows('activation').at(-1);
  assert.deepEqual(
    [activation.decisionKind, activation.clarifications, activation.committedAt, activation.limits],
    ['budget', 1, 3000, { timeMs: 300000 }]
  );
  assert.equal(JSON.stringify(f.rows()).includes('PRIVATE'), false);
});

test('public retained policy drops unexpected string fields instead of exposing private labels', () => {
  const row = policyFacts({
    at: 'PRIVATE',
    work: 'PRIVATE',
    admissionReason: 'PRIVATE',
    dimensions: { time: { used: 'PRIVATE', label: 'PRIVATE', stage: 1 }, private: { used: 'PRIVATE' } }
  });
  assert.equal(row.at, null);
  assert.equal(row.work, null);
  assert.equal(row.admissionReason, null);
  assert.equal(row.dimensions.time.used, null);
  assert.equal(JSON.stringify(row).includes('PRIVATE'), false);
});
