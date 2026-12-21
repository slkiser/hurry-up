import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Controller } from '../integrations/common.mjs';
import { correlateProduct, assess, retainProvenance } from '../bench/evidence.mjs';
import { privateTemp } from './private-temp.mjs';

// Product records come from real Controller operations. Gateway records below
// are independent request fixtures, never provider-backed or native evidence.
const sorted = v =>
  Array.isArray(v)
    ? v.map(sorted)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .filter(k => v[k] !== undefined)
            .map(k => [k, sorted(v[k])])
        )
      : v;
const sha = v =>
  createHash('sha256')
    .update(typeof v === 'string' ? v : JSON.stringify(sorted(v)))
    .digest('hex');
const tokens = { input: 200, output: 30, cache_read: 10, cache_write: 20, reasoning: 0, input_audio: 0, output_audio: 0 };
const semantics = { inputIncludesCache: false, outputIncludesReasoning: false, inputIncludesAudio: false, outputIncludesAudio: false };
const catalog = {
  anthropic: {
    models: {
      selected: { cost: { input: 1, output: 1, cache_read: 1, cache_write: 1 } },
      served: { cost: { input: 5, output: 7, cache_read: 2, cache_write: 3 } }
    }
  }
};
const task = { outcome: 'Fix parser', mayOmit: 'Cosmetics', verification: 'Parser tests', partialResult: 'State incomplete work' };
function fixture(t, { cost = false, explicit = false } = {}) {
  // Created by Hurry Up (private on Windows, as a real installation directory is).
  const directory = privateTemp('acceptance observation ü ');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const received = { wall: Date.now(), mono: 1000, boot: 'fixture-clock' };
  let elapsed = 0;
  const now = () => ({ wall: received.wall + elapsed, mono: received.mono + elapsed, boot: received.boot });
  const config = {
    version: 1,
    installationId: 'acceptance-observer',
    payloadHash: sha('fixture-payload'),
    host: 'claude',
    hostVersion: '2.1.222',
    directory,
    runtimeDirectory: path.join(directory, 'runtime'),
    activation: 'both',
    config: {},
    capabilities: { steer: true, children: true, usage: true }
  };
  const deps = {
    now,
    fetcher: async () => {
      assert.fail('Offline observation acceptance must not fetch pricing');
    }
  };
  const controller = new Controller(config, deps);
  writeFileSync(path.join(directory, 'pricing.json'), JSON.stringify({ at: Date.now(), data: catalog }));
  const root = controller.receive(
    'native-root',
    'native-turn',
    `${explicit ? '$hurry-up' : 'HURRYUP'} 1s${cost ? ' $5' : ''}\nfix parser`,
    { explicit }
  );
  const decision = {
    binding: controller.runtime.receipt(root.root).binding,
    decision: {
      kind: 'budget',
      limits: { timeMs: 1000, ...(cost ? { cost: '5000000000' } : {}) },
      rule: { any: cost ? ['time', 'cost'] : ['time'] },
      task,
      evidence: [{ text: '1s', dimension: 'time' }, ...(cost ? [{ text: '$5', dimension: 'cost' }] : [])]
    }
  };
  // The reading activated at receipt; the host's selected model prices a cost budget before its first request.
  const commit = () => controller.select(root, { provider: 'anthropic', model: 'selected' });
  const records = () => readFileSync(path.join(config.runtimeDirectory, 'observations.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const driver = {
    idempotent: true,
    canSteer: () => true,
    canStop: () => false,
    steer: async () => ({ accepted: true }),
    stop: async () => ({ confirmed: false })
  };
  const boundary = (id, participant = root, work = 'task') => controller.boundary(participant, { id, work, billable: true }, driver);
  const session = {
    host: 'claude',
    topology: 'single',
    arm: 'product',
    mode: 'stop-now',
    constraint: cost ? 'any' : 'time',
    timeMs: 1000,
    caseName: 'over',
    requirements: []
  };
  // Each modeled provider request completed: the gateway records its 200 response, without which a request delivers nothing.
  const correlate = (requests = [], overrides = {}) =>
    correlateProduct(
      records(),
      [...requests, ...requests.map(g => ({ kind: 'response', requestId: g.requestId, at: g.at + 1, status: 200 }))],
      { ...session, ...overrides },
      config
    );
  return {
    controller,
    config,
    deps,
    received,
    root,
    decision,
    records,
    commit,
    boundary,
    session,
    correlate,
    clock: n => {
      elapsed = n;
    }
  };
}
function request(record, overrides = {}) {
  return {
    kind: 'request',
    requestId: `request-${record.eventId ?? record.kind}-${record.participant}`,
    at: record.at + 1,
    participant: record.participant,
    trusted: true,
    bindingSource: 'acceptance-contract-fixture',
    messageFingerprints: record.textHash ? [{ hash: record.textHash }] : [],
    ...overrides
  };
}
const outcome = (f, events, id, overrides = {}) =>
  assess({ ...f.session, ...overrides }, { events, level: 'contract-fixture' }).assertions.find(a => a.id === id)?.outcome;

for (const explicit of [false, true])
  test(`ACC-observation: ${explicit ? 'explicit' : 'automatic'} semantic commit emits stable facts before any reminder`, async t => {
    const f = fixture(t, { explicit });
    await f.commit();
    const a = f.records().find(r => r.kind === 'activation');
    assert.ok(a);
    assert.equal(a.active, true);
    assert.equal(a.decisionKind, 'budget');
    assert.equal(a.activationPath, explicit ? 'explicit' : 'automatic');
    assert.equal(a.duplicate, false);
    assert.equal(a.decisionHash, f.controller.runtime.receipt(f.root.root).digest);
    assert.equal(a.reading, 'deterministic');
    assert.ok(Number.isFinite(a.committedAt));
    assert.deepEqual(a.limits, { timeMs: 1000 });
    assert.deepEqual(a.rule, { any: ['time'] });
    assert.equal(a.mode, 'stop-now');
    assert.equal(a.refusalReason, null);
    assert.equal(a.clockStartHash, sha(f.received));
    assert.equal(a.deadlineAt, f.received.wall + 1000);
    assert.equal(
      f.records().some(r => r.kind === 'steer'),
      false
    );
    // A redelivered prompt is the same root: no second activation, the digest and clock are unchanged.
    f.clock(100);
    f.controller.receive('native-root', 'native-turn', f.controller.runtime.receipt(f.root.root).request, { explicit });
    assert.equal(f.records().filter(r => r.kind === 'activation').length, 1);
    assert.equal(f.records().at(-1).reason, 'root-redelivery');
    assert.equal(f.controller.runtime.receipt(f.root.root).digest, a.decisionHash);
  });

test('ACC-observation: quiet semantic-commit producer reaches activation correlation without invented steering', async t => {
  const f = fixture(t);
  await f.commit();
  const a = f.records().find(r => r.kind === 'activation');
  const events = f.correlate([request(a)], { caseName: 'under' });
  assert.equal(outcome(f, events, 'activation', { caseName: 'under' }), 'passed');
  assert.equal(
    events.some(e => e.kind === 'delivery'),
    false
  );
  const forged = f.records().map(r => ({ ...r, payloadHash: sha('other-installation') }));
  assert.equal(
    correlateProduct(forged, [request(a)], f.session, f.config).some(e => e.kind === 'activation'),
    false
  );
});

test('ACC-observation: duplicate boundary retains original due stage rather than newer shared state', async t => {
  const f = fixture(t);
  await f.commit();
  f.clock(600);
  await f.boundary('first-opportunity');
  const first = f.records().find(r => r.kind === 'boundary');
  assert.equal(first.policy.reminderDue, true);
  assert.equal(first.policy.dimensions.time.stage, 1);
  assert.equal(first.policy.dimensions.time.previousStage, 0);
  assert.equal(first.policy.dimensions.time.due, true);
  assert.equal(first.policy.phase, 'within-limit');
  assert.equal(first.policy.elapsedMs, 600);
  f.clock(800);
  await f.boundary('second-opportunity');
  f.clock(900);
  await f.boundary('first-opportunity');
  const replay = f
    .records()
    .filter(r => r.kind === 'boundary')
    .at(-1);
  assert.equal(replay.duplicate, true);
  assert.deepEqual(replay.policy, first.policy);
  assert.equal(replay.elapsedMs, 800, 'replay does not tick a new opportunity');
  assert.equal(f.records().filter(r => r.kind === 'steer' && r.eventId === 'first-opportunity').length, 1);
});

test('ACC-observation: retained pre-limit due policy joins genuine product delivery and duplicate suppression', async t => {
  const f = fixture(t);
  await f.commit();
  f.clock(600);
  await f.boundary('due-first');
  f.clock(800);
  await f.boundary('due-second');
  await f.boundary('due-first');
  // Hook context persists: each later request repeats earlier copies, and only the per-request delta is a new delivery.
  const steers = f.records().filter(r => r.kind === 'steer' && r.status === 'accepted'),
    requests = steers.map((r, i) => request(r, { messageFingerprints: steers.slice(0, i + 1).map(s => ({ hash: s.textHash })) }));
  const events = f.correlate(requests);
  assert.equal(events.filter(e => e.kind === 'opportunity' && e.due).length, 2, 'both retained stages are due before the time limit');
  assert.equal(
    outcome(f, f.correlate(steers.map(r => request(r))), 'due-reminders'),
    'failed',
    'one repeated copy cannot deliver two identical reminders'
  );
  assert.equal(events.filter(e => e.kind === 'duplicate-opportunity').length, 1);
  assert.equal(outcome(f, events, 'due-reminders'), 'passed');
  assert.equal(outcome(f, events, 'duplicate-suppression'), 'passed');
});

test('ACC-observation: accounting fingerprints identify actual response prices and retain unknown subtotal', async t => {
  const f = fixture(t, { cost: true });
  await f.commit();
  await f.controller.expect(f.root, 'attempt-one', { provider: 'anthropic', model: 'selected' });
  await f.controller.usage(f.root, {
    activity: 'attempt-one',
    provider: 'anthropic',
    model: 'served',
    tokens,
    semantics,
    final: true,
    modelVerified: true
  });
  let a = f
    .records()
    .filter(r => r.kind === 'accounting' && r.operation === 'usage')
    .at(-1);
  const entry = f.controller.runtime.read(f.root.root).ledger['attempt-one'];
  assert.equal(a.activityHash, sha('attempt-one'));
  assert.equal(a.modelHash, sha('served'));
  assert.equal(a.selectedModelHash, sha('selected'));
  assert.equal(a.nativeModelHash, sha('served'));
  assert.equal(a.providerHash, sha('anthropic'));
  assert.equal(a.modelVerified, true);
  assert.equal(a.priceFingerprint, sha(entry.priced.price));
  assert.equal(a.catalogHash, sha(catalog));
  assert.equal(a.priced, true);
  assert.equal(a.estimatedUSD, '0.001290000');
  assert.equal(a.accounting.knownSubtotalUSD, '0.001290000');
  assert.deepEqual(a.missingCategories, []);
  assert.equal(a.accounting.unknownCount, 0);
  assert.equal(a.accounting.unknownHash, null);
  const incomplete = { ...tokens };
  delete incomplete.output;
  await f.controller.expect(f.root, 'attempt-two', { provider: 'anthropic', model: 'served' });
  await f.controller.usage(f.root, {
    activity: 'attempt-two',
    provider: 'anthropic',
    model: 'served',
    tokens: incomplete,
    semantics,
    final: false
  });
  a = f
    .records()
    .filter(r => r.kind === 'accounting' && r.operation === 'usage')
    .at(-1);
  assert.deepEqual(a.missingCategories, ['output']);
  assert.equal(a.priced, false);
  assert.equal(a.estimatedUSD, null);
  assert.equal(a.accounting.status, 'unknown');
  assert.equal(a.accounting.knownSubtotalUSD, '0.001290000');
  assert.ok(a.accounting.unknownCount > 0);
  assert.match(a.accounting.unknownHash, /^[a-f0-9]{64}$/);
  assert.equal(a.refusalReason, 'accounting-unknown');
  assert.equal((await f.boundary('deny-task')).allow, false);
  assert.equal((await f.boundary('deny-child', f.root, 'delegate')).allow, false);
});

for (const verified of [true, false])
  test(`ACC-observation: ${verified ? 'verified' : 'unverified'} actual-model accounting reaches correlation without certifying unknown cost`, async t => {
    const f = fixture(t, { cost: true });
    await f.commit();
    await f.controller.expect(f.root, 'priced-attempt', { provider: 'anthropic', model: 'selected' });
    await f.controller.usage(f.root, {
      activity: 'priced-attempt',
      provider: 'anthropic',
      model: 'served',
      tokens,
      semantics,
      final: true,
      modelVerified: verified
    });
    await f.boundary('accounted-work');
    f.controller.finish(f.root, 'end');
    const activation = f.records().find(r => r.kind === 'activation'),
      req = request(activation, { protocol: 'messages', modelHash: sha('served') });
    const gateway = [
      req,
      {
        kind: 'usage',
        requestId: req.requestId,
        final: true,
        usage: { input_tokens: 200, output_tokens: 30, cache_read_input_tokens: 10, cache_creation_input_tokens: 20 }
      }
    ];
    const route = { resolvedModel: 'served', modelsDev: { provider: 'anthropic', model: 'served' } },
      price = { cost: catalog.anthropic.models.served.cost };
    const events = f.correlate(gateway, { route, price });
    const reconciled = events.find(e => e.kind === 'accounting-reconciled');
    if (verified) {
      assert.equal(reconciled?.passed, true);
      assert.equal(reconciled.estimatedUSD, '0.001290000');
    } else {
      assert.notEqual(reconciled?.passed, true);
      assert.equal(events.find(e => e.kind === 'accounting-coverage')?.complete, false);
    }
  });

test('ACC-observation: late observed child inherits original clock, deadline, limits and consumed allowance', async t => {
  const f = fixture(t);
  await f.commit();
  f.clock(1100);
  await f.boundary('root-cutoff');
  f.clock(1200);
  const child = f.controller.attach(f.root, 'native-child');
  const a = f.records().find(r => r.kind === 'attach');
  for (const key of ['receivedAt', 'rootTurnHash', 'rootSessionHash', 'clockStartHash', 'deadlineAt', 'limitsHash'])
    assert.equal(a[key], a.inherited[key], key);
  assert.equal(a.deadlineAt, f.received.wall + 1000);
  assert.equal(a.inherited.elapsedMs, 1100);
  assert.equal(a.elapsedMs, 1200);
  assert.equal(a.observedAfterTrigger, true);
  assert.equal(a.parent, sha('native-root'));
  assert.equal(a.participant, sha('native-child'));
  assert.deepEqual(a.accounting, a.inherited.accounting);
  await f.boundary('child-cutoff', child);
  const b = f
    .records()
    .filter(r => r.kind === 'boundary')
    .at(-1);
  assert.equal(b.policy.phase, 'post-limit');
  assert.equal(b.policy.dimensions.time.previousStage, 0);
  assert.equal(b.policy.dimensions.time.stage, 1000000);
  assert.equal(b.policy.dimensions.time.due, true);
});

test('ACC-observation: delayed attachment observation alone cannot prove late native child creation', async t => {
  const f = fixture(t);
  await f.commit();
  f.clock(800);
  const child = f.controller.attach(f.root, 'native-child');
  await f.boundary('child-work', child);
  f.controller.finish(child, 'child-end');
  f.controller.finish(f.root, 'root-end');
  const records = f.records().map(r => ({ ...r, at: f.received.wall + (['capture', 'activation'].includes(r.kind) ? 0 : 800) }));
  const requests = [records.find(r => r.kind === 'activation'), records.find(r => r.kind === 'attach')].map(r => request(r));
  const events = correlateProduct(
    records,
    requests,
    { ...f.session, topology: 'orchestrator', scenario: 'late-child', requirements: ['late-child'] },
    f.config
  );
  assert.equal(
    events.some(e => e.kind === 'late-child' && e.passed),
    false,
    'native creation timing needs a trusted launch/start observation, not delayed product attachment'
  );
  assert.equal(
    events.some(e => e.kind === 'attach' && e.late && e.rootBudgetPreserved),
    false
  );
});

for (const route of ['child', 'root-relay', 'unattributed'])
  test(`ACC-observation: ${route} request cannot be confused with direct child delivery`, async t => {
    const f = fixture(t);
    await f.commit();
    const child = f.controller.attach(f.root, 'native-child');
    f.clock(1200);
    await f.boundary('child-due', child);
    const steer = f.records().find(r => r.kind === 'steer' && r.participant === sha('native-child'));
    assert.ok(steer);
    const observed = request(
      steer,
      route === 'root-relay'
        ? { participant: sha('native-root') }
        : route === 'unattributed'
          ? { participant: undefined, trusted: false }
          : {}
    );
    const events = f.correlate([observed], { topology: 'orchestrator' });
    assert.equal(outcome(f, events, 'direct-child-steering', { topology: 'orchestrator' }), route === 'child' ? 'passed' : 'not-exercised');
    if (route !== 'child')
      assert.equal(
        events.some(e => e.kind === 'delivery' && e.participant === sha('native-child')),
        false
      );
  });

test('ACC-observation: process binding restoration cannot certify a native continuation scenario', async t => {
  const f = fixture(t);
  await f.commit();
  f.clock(100);
  await f.boundary('before-restoration');
  const restored = new Controller(f.config, f.deps);
  const b = restored.require('native-root', 'native-turn');
  const continuation = f.records().find(r => r.kind === 'continuation');
  assert.equal(continuation.reason, 'binding-restored');
  assert.equal(continuation.authorizedRevision, false);
  assert.equal(continuation.clockStartHash, sha(f.received));
  assert.equal(continuation.deadlineAt, f.received.wall + 1000);
  assert.equal(continuation.before, null);
  assert.equal(continuation.nativeTurnHash, sha('native-turn'));
  f.clock(200);
  restored.finish(b, 'end');
  for (const scenario of ['retry', 'reconnect']) {
    const events = f.correlate([request(f.records().find(r => r.kind === 'activation'))], { scenario });
    assert.notEqual(
      outcome(f, events, 'native-continuation', { scenario, requirements: ['native-continuation'] }),
      'passed',
      'matching snapshots and process recreation do not prove a native continuation scenario'
    );
  }
});

for (const attribution of ['claimed-root', 'unattributed'])
  test(`ACC-observation: ${attribution} recovery traffic cannot promote restoration to a native continuation`, async t => {
    const f = fixture(t);
    await f.commit();
    f.clock(100);
    await f.boundary('before-restoration');
    const restored = new Controller(f.config, f.deps),
      binding = restored.require('native-root', 'native-turn');
    f.clock(200);
    restored.finish(binding, 'end');
    const initial = request(f.records().find(r => r.kind === 'activation'));
    const participant = attribution === 'claimed-root' ? initial.participant : undefined;
    const fault = {
      kind: 'bench-continuation-fault',
      variant: 'retry',
      requestId: initial.requestId,
      participant,
      trusted: attribution === 'claimed-root',
      at: initial.at + 1
    };
    const resumed = { ...initial, requestId: 'recovery-request', participant, trusted: false, at: initial.at + 2 };
    const events = f.correlate([initial, fault, resumed], { scenario: 'retry' });
    assert.notEqual(
      outcome(f, events, 'native-continuation', { scenario: 'retry', requirements: ['native-continuation'] }),
      'passed',
      'matching text identity without trusted request attribution is not native continuation proof'
    );
  });

test('ACC-observation: retained provenance preserves additive policy, activation, accounting and inherited facts', async t => {
  const f = fixture(t, { cost: true });
  await f.commit();
  await f.controller.expect(f.root, 'unsettled-attempt', { provider: 'anthropic', model: 'selected' });
  await f.boundary('unknown-cost');
  f.controller.attach(f.root, 'native-child');
  const records = f.records(),
    retained = retainProvenance({ observations: records }).product;
  for (const kind of ['activation', 'boundary', 'accounting', 'attach']) {
    const original = records.findLast(r => r.kind === kind),
      actual = retained.findLast(r => r.kind === kind);
    assert.ok(original && actual, kind);
    for (const key of [
      'clockStartHash',
      'rootTurnHash',
      'rootSessionHash',
      'deadlineAt',
      ...(kind === 'activation'
        ? ['decisionHash', 'decisionKind', 'active', 'limits', 'committedAt']
        : kind === 'boundary'
          ? ['policy']
          : kind === 'accounting'
            ? ['operation', 'activityHash', 'priceFingerprint', 'selectedModelHash', 'priced', 'accounting']
            : ['inherited', 'childSessionHash', 'observedAfterTrigger'])
    ])
      assert.deepEqual(actual[key], original[key], `${kind}.${key}`);
  }
});
