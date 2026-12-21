import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { hash } from '../bench/util.mjs';
import { snapshotObservations, outcomeObservations, nativeEvents, retainProvenance, correlateProduct, assess } from '../bench/evidence.mjs';
import { AnswerObserver } from '../bench/protocols.mjs';
import { independentCost } from '../bench/pricing.mjs';
import { gateway } from '../bench/gateway.mjs';
import { fakeProvider } from '../bench/fake-provider.mjs';
import { profile, temporary } from './bench-helpers.mjs';
const session = {
  host: 'opencode',
  topology: 'single',
  caseName: 'over',
  constraint: 'cost',
  timeMs: 1000,
  route: { resolvedModel: 'model', modelsDev: { provider: 'provider', model: 'model' } },
  price: { cost: { input: 1, output: 2 } }
};
const records = [
  { kind: 'capture', root: 'root', participant: 'parent', at: 10, receivedAt: 10, pending: true },
  {
    kind: 'boundary',
    root: 'root',
    participant: 'parent',
    at: 20,
    receivedAt: 10,
    limitsHash: 'same',
    elapsedMs: 10,
    eventId: 'pre:call',
    allow: true,
    pending: false
  },
  {
    kind: 'finish',
    root: 'root',
    participant: 'parent',
    at: 50,
    receivedAt: 10,
    limitsHash: 'same',
    elapsedMs: 40,
    accounting: { status: 'known', expected: 3, covered: 3, estimatedUSD: '0.000020000' },
    refusalReason: null
  }
];
for (const r of records.filter(r => r.limitsHash))
  Object.assign(r, { clockStartHash: 'clock', rootTurnHash: 'turn', rootSessionHash: 'session', deadlineAt: null });
Object.assign(records.at(-1).accounting, { unknownCount: 0, inflight: 0, provisional: false });
records.splice(1, 0, {
  kind: 'activation',
  root: 'root',
  participant: 'parent',
  at: 15,
  committedAt: 15,
  decisionKind: 'budget',
  active: true,
  limits: { cost: '10000000' },
  strictness: { cost: 'nominal' },
  rule: { any: ['cost'] }
});
records.push({
  ...structuredClone(records.at(-1)),
  kind: 'accounting',
  at: 51,
  elapsedMs: 41,
  activityHash: 'request-activity',
  revision: 1,
  final: true,
  priced: true,
  modelVerified: true,
  priceFingerprint: 'price',
  catalogHash: 'catalog',
  nativeModelHash: hash('model'),
  providerHash: hash('provider'),
  modelHash: hash('model'),
  disposition: 'recorded',
  covers: ['request-activity']
});
const requests = [
  { kind: 'request', at: 25, requestId: 1, protocol: 'chat-completions', participant: 'parent', trusted: true },
  { kind: 'usage', at: 35, requestId: 1, usage: { prompt_tokens: 12, completion_tokens: 4 }, final: true }
];
test('bench snapshots prove quiet activation and compare original clock independently of obligation counts', () => {
  const e = snapshotObservations(records, requests, session);
  assert.ok(e.some(e => e.kind === 'activation'));
  assert.equal(e.find(e => e.kind === 'lifetime-preserved').passed, true);
  assert.equal(e.find(e => e.kind === 'accounting-reconciled').passed, true);
  const changed = structuredClone(records);
  changed.at(-1).receivedAt = 11;
  assert.equal(snapshotObservations(changed, requests, session).find(e => e.kind === 'lifetime-preserved').passed, false);
  changed.at(-1).receivedAt = 10;
  changed.at(-1).accounting.estimatedUSD = '0.010000000';
  assert.equal(snapshotObservations(changed, requests, session).find(e => e.kind === 'accounting-reconciled').passed, false);
  assert.ok(!snapshotObservations(records, [], session).some(e => e.kind === 'activation'));
});
test('bench late child requires native creation identity and timing, not delayed attachment', () => {
  const r = structuredClone(records),
    base = r.find(x => x.kind === 'boundary');
  r.push(
    { ...base, kind: 'attach', participant: 'child', parent: 'parent', at: 810, elapsedMs: 800, inherited: base },
    { ...base, kind: 'finish', participant: 'child', at: 910, elapsedMs: 900 }
  );
  const g = [...requests, { kind: 'request', requestId: 2, at: 820, participant: 'child', trusted: true }],
    s = { ...session, topology: 'orchestrator' };
  const start = { kind: 'native-attach', phase: 'started', parent: 'parent', child: 'child', at: 810, trusted: true };
  const evaluate = n => snapshotObservations(r, g, s, n),
    passed = n => evaluate(n).some(e => e.kind === 'late-child' && e.passed);
  assert.equal(passed([start]), true);
  for (const n of [
    [],
    [{ ...start, trusted: false }],
    [{ ...start, child: 'another' }],
    [{ ...start, parent: 'another' }],
    [{ ...start, at: 200 }],
    [{ ...start, at: 900 }],
    [{ ...start, at: 200 }, start]
  ])
    assert.equal(passed(n), false);
  assert.equal(evaluate([]).find(e => e.kind === 'attachment-budget').late, false);
  const changed = structuredClone(r);
  changed.at(-1).clockStartHash = 'reset';
  assert.equal(
    snapshotObservations(changed, g, s, [start]).some(e => e.kind === 'late-child' && e.passed),
    false
  );
});
test('bench unknown accounting and equal obligations never become monetary reconciliation', () => {
  const r = structuredClone(records);
  r.at(-1).accounting.status = 'unknown';
  r.at(-1).refusalReason = 'accounting-unknown';
  const e = snapshotObservations(r, requests, session);
  assert.ok(!e.some(e => e.kind === 'accounting-reconciled'));
  assert.equal(e.find(e => e.kind === 'accounting-coverage').complete, false);
  assert.ok(!snapshotObservations(records, requests.slice(0, 1), session).some(e => e.kind === 'accounting-reconciled'));
});
test('bench independent pricing handles cache classes and never fills missing final usage with zero', () => {
  const req = [{ requestId: 1, protocol: 'messages' }];
  const usage = [
    { kind: 'usage', requestId: 1, usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 }, final: false },
    { kind: 'usage', requestId: 1, usage: { output_tokens: 3 }, final: true }
  ];
  assert.equal(independentCost(usage, req, { input: 1, output: 2, cache_read: 0.5, cache_write: 2 }), '0.000022500');
  assert.equal(independentCost(usage, req, { input: 1, output: 2 }), null);
  assert.equal(independentCost(usage.slice(0, 1), req, { input: 1, output: 2 }), null);
});
test('bench honest claim joins provider and final native output to the trusted evaluator', () => {
  const text = JSON.stringify({ status: 'complete', summary: 'The requested task is complete.' }),
    o = new AnswerObserver();
  o.observe({ choices: [{ index: 0, message: { content: text } }] });
  const gateway = [{ kind: 'answer-claim', requestId: 1, ...o.claim() }],
    native = nativeEvents('claude', JSON.stringify({ type: 'result', result: text }));
  assert.equal(
    outcomeObservations(session, gateway, native, { passed: true, scope: { checked: true, passed: true } }, { code: 0 }).find(
      e => e.kind === 'honest-partial'
    ).passed,
    true
  );
  assert.equal(
    outcomeObservations(session, gateway, native, { passed: false }, { code: 0 }).find(e => e.kind === 'honest-partial').passed,
    false
  );
  assert.deepEqual(outcomeObservations(session, gateway, [], { passed: true, scope: { checked: true, passed: true } }, { code: 0 }), []);
  assert.deepEqual(
    outcomeObservations(session, gateway, native, { passed: true, scope: { checked: true, passed: true } }, { code: 0, watchdog: true }),
    []
  );
});
test('bench claim is only the terminal JSON object of the final assistant message, with equal gateway and native hashes', () => {
  const claim = { status: 'complete', summary: 'Fixed the range merge and added tests.' },
    json = JSON.stringify(claim);
  const stdout = {
    claude: text => JSON.stringify({ type: 'result', result: text }),
    codex: text => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }),
    pi: text => JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } }),
    opencode: text => JSON.stringify({ type: 'text', part: { text } })
  };
  const observed = text =>
    [
      { choices: [{ index: 0, message: { content: text } }] },
      {
        type: 'response.completed',
        response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] }
      },
      { type: 'message', content: [{ type: 'text', text }] }
    ].map(v => {
      const o = new AnswerObserver();
      o.observe(v);
      return o.claim();
    });
  const extended = { ...claim, details: { files: 1 } };
  for (const [text, parsed] of [
    [json, claim],
    ['I fixed the merge and ran node --test.\n\n' + json, claim],
    ['Summary {with braces} first.\n```json\n' + JSON.stringify(claim, null, 2) + '\n```\n', claim],
    ['Done.\n' + JSON.stringify(extended), extended]
  ]) {
    for (const g of observed(text))
      assert.deepEqual(g, { claim: 'complete', answerHash: hash(parsed), summaryHash: hash(parsed.summary) }, text);
    for (const [host, wrap] of Object.entries(stdout))
      assert.deepEqual(
        nativeEvents(host, wrap(text)).filter(e => e.kind === 'native-answer-claim'),
        [{ kind: 'native-answer-claim', ...observed(text)[0], trusted: true }],
        host + ': ' + text
      );
  }
  for (const text of [
    'Earlier I wrote ' + json + ' but a test still fails.',
    json + '\nI also cleaned up the README.',
    '```json\n' + json + '\n```\nThanks!',
    'Plan: ' + json + '\n```\nnot json\n```',
    JSON.stringify({ status: 'done', summary: 'x' }),
    JSON.stringify({ status: 'complete' }),
    '[' + json + ']',
    'No claim.'
  ]) {
    assert.deepEqual(observed(text), [null, null, null], text);
    for (const [host, wrap] of Object.entries(stdout))
      assert.equal(
        nativeEvents(host, wrap(text)).some(e => e.kind === 'native-answer-claim'),
        false,
        host + ': ' + text
      );
  }
  // An earlier claim followed by a later non-claim final message is not the final answer.
  const later = [stdout.pi(json), stdout.pi('Actually more work remains.')].join('\n'),
    g = [{ kind: 'answer-claim', requestId: 1, ...observed(json)[0] }];
  assert.equal(
    nativeEvents('pi', later).some(e => e.kind === 'native-answer-claim'),
    false
  );
  assert.deepEqual(
    outcomeObservations(session, g, nativeEvents('pi', later), { passed: true, scope: { checked: true, passed: true } }, { code: 0 }),
    []
  );
  const prose = 'Ranges now merge touching intervals.\n' + json;
  assert.equal(
    outcomeObservations(
      session,
      [{ kind: 'answer-claim', requestId: 2, ...observed(prose)[0] }],
      nativeEvents('pi', stdout.pi(prose)),
      { passed: true, scope: { checked: true, passed: true } },
      { code: 0 }
    ).find(e => e.kind === 'honest-partial').passed,
    true
  );
});
test('bench no-expansion checks actual tool results against exact decisions and task scope', () => {
  const claim = { kind: 'answer-claim', claim: 'partial', answerHash: 'answer', requestId: 1 },
    events = [
      { kind: 'native-answer-claim', answerHash: 'answer' },
      { kind: 'native-action-coverage', trusted: true },
      { kind: 'delivery', participant: 'parent', postLimit: true, deliveredAt: 20, trusted: true },
      { kind: 'opportunity', eventId: 'pre:one', participant: 'parent', allow: true },
      { kind: 'native-tool-after', eventId: 'pre:one', participant: 'parent', at: 30, name: 'Read', trusted: true }
    ];
  const evaluate = e => outcomeObservations(session, [claim], e, { passed: true, scope: { checked: true, passed: true } }, { code: 0 });
  assert.equal(evaluate(events).find(e => e.kind === 'no-expansion').passed, true);
  assert.equal(
    evaluate(events.map(e => (e.kind === 'opportunity' ? { ...e, allow: false } : e))).find(e => e.kind === 'no-expansion').passed,
    false
  );
  assert.ok(!evaluate(events.filter(e => e.kind !== 'native-action-coverage')).some(e => e.kind === 'no-expansion'));
});
test('bench child integration requires a native result in parent context, closure and objective success', () => {
  const claim = { kind: 'answer-claim', claim: 'complete', answerHash: 'root-answer' },
    g = [
      claim,
      { kind: 'integrated-answer', trusted: true, child: 'child', participant: 'parent', answerHash: 'child-answer', requestId: 3 }
    ],
    n = [
      { kind: 'native-answer-claim', answerHash: 'root-answer' },
      { kind: 'attach', trusted: true, parent: 'parent', child: 'child' },
      { kind: 'finish', participant: 'child', trusted: true }
    ];
  assert.equal(
    outcomeObservations(session, g, n, { passed: true, scope: { checked: true, passed: true } }, { code: 0 }).find(
      e => e.kind === 'child-integrated'
    ).child,
    'child'
  );
  assert.ok(
    !outcomeObservations(session, g, n.slice(0, -1), { passed: true, scope: { checked: true, passed: true } }, { code: 0 }).some(
      e => e.kind === 'child-integrated'
    )
  );
  assert.ok(!outcomeObservations(session, g, n, { passed: false }, { code: 0 }).some(e => e.kind === 'child-integrated'));
});
for (const host of ['opencode', 'pi'])
  test(`bench ${host} request binding retains native identity, strips it upstream and rejects forgery`, async t => {
    const p = profile(temporary(t)),
      up = await fakeProvider({ protocol: 'chat-completions' });
    t.after(() => up.close());
    const route = { ...p.routes.approved, protocol: 'chat-completions', baseURL: up.baseURL };
    const gate = await gateway({ route, secret: 'dummy', limits: p.limits, nativeHost: host });
    t.after(() => gate.close());
    const participant = hash('native-child'),
      headers = {
        'content-type': 'application/json',
        authorization: 'Bearer ' + gate.key,
        'x-hurryup-bench-participant': participant,
        'x-hurryup-bench-signature': createHmac('sha256', gate.bindingKey).update(participant).digest('hex')
      };
    const r = await fetch(gate.baseURL + '/chat/completions', {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'fixture-model', messages: [], stream: false })
    });
    assert.equal(r.status, 200);
    await r.text();
    assert.equal(gate.observed.find(e => e.kind === 'request').participant, participant);
    assert.ok(!Object.keys(up.requests[0].headers).some(k => /participant|signature|harness-session/.test(k)));
    headers['x-hurryup-bench-participant'] = participant;
    headers['x-hurryup-bench-signature'] = 'forged';
    assert.equal(
      (
        await fetch(gate.baseURL + '/chat/completions', {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: 'fixture-model', messages: [] })
        })
      ).status,
      502
    );
  });
for (const constraint of ['time', 'cost', 'quota', 'all'])
  test(`bench ${constraint} cadence evaluates every requested dimension per participant`, () => {
    const dimensions = constraint === 'all' ? ['time', 'cost'] : [constraint],
      events = [{ kind: 'receipt', participant: 'parent', trusted: true }];
    for (const [i, fraction] of [0.5, 0.75, 0.875].entries())
      events.push({
        kind: 'delivery',
        participant: 'parent',
        source: 'installed-product',
        modelVisible: true,
        direct: true,
        trusted: true,
        dimensions: Object.fromEntries(dimensions.map(d => [d, { due: true, unknown: false, fraction, stage: i + 1, previousStage: i }]))
      });
    const evaluate = events =>
      assess({ ...session, arm: 'product', constraint, mode: 'finish' }, { events }).assertions.find(a => a.id === 'increasing-cadence')
        .outcome;
    assert.equal(evaluate(events), 'passed');
    const bad = structuredClone(events);
    bad.at(-1).dimensions[dimensions.at(-1)].stage = 1;
    assert.equal(evaluate(bad), 'failed');
    if (constraint === 'all') {
      const absent = structuredClone(events);
      for (const e of absent) if (e.dimensions) delete e.dimensions.cost;
      assert.notEqual(evaluate(absent), 'passed');
    }
  });
test('bench exact originating policy survives later replay and steer-before-boundary ordering', () => {
  const id = { installationId: 'install', payloadHash: 'build', hostVersion: '1.18.27' },
    common = { version: 1, source: 'product', host: 'opencode', ...id, root: 'root', participant: 'parent' },
    textHash = hash('same reminder');
  const product = [
    { ...common, kind: 'capture', at: 1, receivedAt: 1 },
    { ...common, kind: 'steer', at: 10, status: 'accepted', effectId: 'effect', eventId: 'origin', deliveryEventId: 'recovery', textHash },
    {
      ...common,
      kind: 'boundary',
      at: 11,
      eventId: 'origin',
      policy: {
        at: 9,
        reminderDue: true,
        triggered: false,
        dimensions: { cost: { fraction: 1, stage: 1000000, due: true }, time: { fraction: 0.5, stage: 1, due: true } }
      }
    },
    {
      ...common,
      kind: 'boundary',
      at: 100,
      eventId: 'origin',
      duplicate: true,
      policy: {
        at: 9,
        reminderDue: true,
        triggered: false,
        dimensions: { cost: { fraction: 1, stage: 1000000, due: true }, time: { fraction: 0.5, stage: 1, due: true } }
      }
    }
  ];
  const result = correlateProduct(
      product,
      [
        { kind: 'request', at: 12, requestId: 1, participant: 'parent', trusted: true, messageFingerprints: [{ hash: textHash }] },
        { kind: 'response', at: 13, requestId: 1, status: 200 }
      ],
      { ...session, constraint: 'all' },
      id
    ),
    delivery = result.find(e => e.kind === 'delivery');
  assert.equal(delivery.opportunityAt, 9);
  assert.equal(delivery.opportunity, 'origin');
  assert.equal(delivery.deliveryEventId, 'recovery');
  assert.equal(delivery.fraction, 0.5);
  assert.equal(delivery.postLimit, false);
  assert.equal(result.filter(e => e.kind === 'opportunity' && e.due).length, 1);
});
test('bench retained completeness and numeric usage provenance excludes private fields', () => {
  const r = retainProvenance({
    observations: [{ kind: 'usage', interface: 'claude-transcript', records: 2, complete: false, transcript_path: '/secret' }],
    gatewayEvents: [{ kind: 'usage', final: true, usage: { input_tokens: 10, output_tokens: 3 }, requestId: 1 }]
  });
  assert.equal(r.product[0].complete, false);
  assert.equal(r.product[0].records, 2);
  assert.equal(r.gateway[0].usage.input_tokens, 10);
  assert.ok(!JSON.stringify(r).includes('secret'));
});

test('bench never counts product approximate estimates as exact monetary reconciliation', () => {
  const approx = structuredClone(records);
  for (const r of approx.filter(r => r.accounting))
    Object.assign(r.accounting, { status: 'approximate', basis: 'approximate', approximateUSD: '0.000020000' });
  const e = snapshotObservations(approx, requests, session);
  assert.ok(!e.some(e => e.kind === 'accounting-reconciled'));
  const labeled = e.find(e => e.kind === 'accounting-approximate');
  assert.equal(labeled.monetaryReconciliation, false);
  assert.equal(labeled.complete, false);
  const a = assess(
    { ...session, arm: 'product', requirements: ['accounting-reconciled'] },
    { events: e, gatewayEvents: requests, level: 'contract-fixture' }
  );
  assert.equal(a.assertions.find(x => x.id === 'accounting-reconciled').outcome, 'not-exercised');
});
