import test from 'node:test';
import assert from 'node:assert/strict';
import { assessmentInputs, redact, correlateProduct, assess, retainProvenance, outcomeObservations } from '../bench/evidence.mjs';
import { hash } from '../bench/util.mjs';

const session = {
  host: 'opencode',
  topology: 'single',
  arm: 'product',
  activation: 'automatic',
  mode: 'finish',
  constraint: 'cost',
  caseName: 'under',
  timeMs: 60000,
  requirements: ['accounting-reconciled'],
  route: { resolvedModel: 'model', modelsDev: { provider: 'provider', model: 'model' } },
  price: { cost: { input: 1, output: 2 }, catalogHash: hash('catalog') }
};

test('bench assessment exports only exact evaluator inputs and omits absent route and price', () => {
  const privateSession = {
    ...session,
    prompt: 'PRIVATE_PROMPT',
    profilePath: '/Users/private/profile',
    route: {
      ...session.route,
      baseURL: 'https://private.invalid',
      credential: { literal: 'PRIVATE_KEY' },
      modelsDev: { ...session.route.modelsDev, extra: 'PRIVATE_MAPPING' }
    },
    price: {
      ...session.price,
      file: '/Users/private/prices',
      cost: { ...session.price.cost, privateNote: 'PRIVATE_PRICE', context_over_200k: { input: 3, extra: 'PRIVATE_TIER' } }
    }
  };
  const value = JSON.parse(JSON.stringify(redact({ assessment: assessmentInputs(privateSession) })));
  assert.deepEqual(value.assessment, {
    timeMs: 60000,
    requirements: ['accounting-reconciled'],
    route: session.route,
    price: { cost: { input: 1, output: 2, context_over_200k: { input: 3 } }, catalogHash: session.price.catalogHash }
  });
  assert.ok(!JSON.stringify(value).includes('PRIVATE'));
  assert.ok(!JSON.stringify(value).includes('private'));
  assert.deepEqual(assessmentInputs({ timeMs: 10 }), { timeMs: 10, requirements: [] });
  assert.deepEqual(assessmentInputs({ timeMs: 10, route: session.route }), { timeMs: 10, requirements: [], route: session.route });
  const price = {
    cost: {
      input: '1.125',
      output: 2,
      cache_read: 0,
      cache_write: 3,
      reasoning: 4,
      input_audio: 5,
      output_audio: 6,
      context_over_200k: { input: 7, output: 8 }
    },
    catalogHash: hash('catalog')
  };
  const copied = assessmentInputs({ timeMs: 10, price });
  assert.deepEqual(copied, { timeMs: 10, requirements: [], price });
  copied.price.cost.context_over_200k.input = 99;
  assert.equal(price.cost.context_over_200k.input, 7);
  assert.throws(() => assessmentInputs({ timeMs: 10, price: { cost: { input: 'PRIVATE' } } }), { code: 'EVIDENCE_ASSESSMENT' });
});

test('bench serialized assessment reproduces correlation and assertions without promoting fixtures', () => {
  const identity = {
    installationId: 'installation',
    payloadHash: hash('build'),
    productBuildHash: hash('portable-build'),
    productConfigHash: hash('portable-config'),
    hostVersion: '1.18.27'
  };
  const common = { version: 1, source: 'product', host: 'opencode', ...identity, root: hash('root'), participant: hash('parent') };
  const snapshot = {
    receivedAt: 1,
    limitsHash: hash('limits'),
    clockStartHash: hash('clock'),
    rootTurnHash: hash('turn'),
    rootSessionHash: hash('session'),
    deadlineAt: null,
    elapsedMs: 10,
    accounting: { status: 'known', expected: 1, covered: 1, estimatedUSD: '0.000014000', unknownCount: 0, inflight: 0, provisional: false }
  };
  const records = [
    { ...common, kind: 'capture', at: 1, receivedAt: 1, pending: true },
    {
      ...common,
      ...snapshot,
      kind: 'activation',
      at: 2,
      committedAt: 2,
      decisionKind: 'budget',
      active: true,
      limits: { cost: '10000000' },
      rule: { any: ['cost'] },
      mode: 'finish',
      strictness: { cost: 'nominal' },
      activationPath: 'automatic'
    },
    { ...common, ...snapshot, kind: 'finish', at: 40 },
    {
      ...common,
      ...snapshot,
      kind: 'accounting',
      at: 41,
      operation: 'usage',
      activityHash: hash('activity'),
      revision: 1,
      final: true,
      priced: true,
      modelVerified: true,
      priceFingerprint: hash('price'),
      catalogHash: session.price.catalogHash,
      nativeModelHash: hash('model'),
      providerHash: hash('provider'),
      modelHash: hash('model'),
      disposition: 'recorded',
      covers: [hash('activity')]
    }
  ];
  const gatewayEvents = [
    { kind: 'request', requestId: 1, at: 3, protocol: 'chat-completions', participant: common.participant, trusted: true },
    { kind: 'usage', requestId: 1, at: 25, final: true, usage: { prompt_tokens: 10, completion_tokens: 2 } }
  ];
  const proof = JSON.parse(JSON.stringify(retainProvenance({ observations: records, gatewayEvents })));
  assert.ok(
    proof.product.every(p => p.productBuildHash === identity.productBuildHash && p.productConfigHash === identity.productConfigHash)
  );
  const exported = JSON.parse(
    JSON.stringify(
      redact({
        ...Object.fromEntries(['host', 'topology', 'arm', 'activation', 'mode', 'constraint', 'caseName'].map(k => [k, session[k]])),
        level: 'contract-fixture',
        assessment: assessmentInputs(session),
        status: 'passed'
      })
    )
  );
  const restored = { ...exported, ...exported.assessment };
  const original = correlateProduct(records, gatewayEvents, session, identity),
    roundtrip = correlateProduct(proof.product, proof.gateway, restored, identity);
  assert.deepEqual(roundtrip, original);
  assert.equal(roundtrip.find(e => e.kind === 'accounting-reconciled').passed, true);
  const options = {
    registered: true,
    loaded: true,
    gatewayEvents,
    taskResult: { passed: true, scope: { checked: true, passed: true } },
    processResult: { code: 0, durationMs: 50 },
    cleanup: { removed: true, processesStopped: true, listenersClosed: true },
    level: exported.level
  };
  const recomputed = assess(restored, { ...options, gatewayEvents: proof.gateway, events: roundtrip });
  assert.deepEqual(recomputed, assess(session, { ...options, events: original }));
  assert.ok(recomputed.assertions.every(a => a.level !== 'provider-backed'));
  restored.route.resolvedModel = 'wrong-model';
  assert.equal(
    correlateProduct(proof.product, proof.gateway, restored, identity).find(e => e.kind === 'accounting-reconciled').passed,
    false
  );
  restored.route.resolvedModel = 'model';
  restored.price.catalogHash = hash('different-catalog');
  assert.equal(
    correlateProduct(proof.product, proof.gateway, restored, identity).find(e => e.kind === 'accounting-reconciled').passed,
    false
  );
  assert.equal(exported.status, 'passed'); // Stored pass flags did not override recomputation.
});

const over = {
  host: 'pi',
  topology: 'single',
  arm: 'product',
  activation: 'automatic',
  mode: 'finish',
  constraint: 'time',
  caseName: 'over',
  timeMs: 1000,
  requirements: []
};
test('ordinary helper controls bind routed requests through the native observer without product receipts', () => {
  const session = { host: 'codex', topology: 'orchestrator', arm: 'ordinary', caseName: 'baseline', requirements: [] };
  const attachment = {
    kind: 'native-attach',
    trusted: true,
    source: 'native-bench-observer',
    phase: 'started',
    parent: 'root',
    child: 'child'
  };
  const requests = ['root', 'child'].map(participant => ({ kind: 'request', participant, trusted: true }));
  const route = (events, gatewayEvents = requests, candidate = session) =>
    assess(candidate, { events, gatewayEvents }).assertions.find(a => a.id === 'approved-route').outcome;
  assert.equal(route([attachment]), 'passed');
  assert.equal(route([]), 'not-exercised');
  assert.equal(route([{ ...attachment, trusted: false }]), 'not-exercised');
  assert.equal(route([{ ...attachment, source: 'model' }]), 'not-exercised');
  assert.equal(route([{ ...attachment, child: null }]), 'not-exercised');
  assert.equal(route([attachment], requests.slice(0, 1)), 'not-exercised');
  assert.equal(route([attachment], [requests[0], { ...requests[1], trusted: false }]), 'not-exercised');
  assert.equal(route([attachment], [...requests, { kind: 'guard-rejection', code: 'ROUTE_PATH' }]), 'failed');
  assert.equal(
    route([attachment], requests, { ...session, arm: 'product', caseName: 'under' }),
    'not-exercised',
    'native control bindings do not replace product lifecycle evidence'
  );
});

test('bench approved-route stays failed on any rejection and counts rejections by code', () => {
  const rejected = code => ({ kind: 'guard-rejection', code, method: 'POST', path: '/v1/chat/completions', at: 1 });
  const route = gatewayEvents => assess(over, { gatewayEvents }).assertions.find(a => a.id === 'approved-route');
  const failed = route([
    { kind: 'request' },
    ...['TRAFFIC_BOUND', 'TRAFFIC_BOUND', 'TRAFFIC_BOUND', 'TRAFFIC_BOUND', 'ROUTE_PATH', '__proto__', undefined].map(rejected)
  ]);
  assert.equal(failed.outcome, 'failed');
  assert.deepEqual(failed.facts, {
    requests: 1,
    rejections: 7,
    rejectionCodes: { ROUTE_PATH: 1, TRAFFIC_BOUND: 4, UNRECOGNIZED: 2 },
    childAttribution: 'requires-native-binding'
  });
  assert.equal(route([{ kind: 'request' }, rejected('TRAFFIC_BOUND')]).outcome, 'failed', 'TRAFFIC_BOUND remains a failure');
  assert.deepEqual(route([{ kind: 'request' }]).facts, {
    requests: 1,
    rejections: 0,
    rejectionCodes: {},
    childAttribution: 'requires-native-binding'
  });
  assert.deepEqual(retainProvenance({ gatewayEvents: [rejected('TRAFFIC_BOUND')] }).gateway[0], {
    kind: 'guard-rejection',
    code: 'TRAFFIC_BOUND',
    method: 'POST',
    path: '/v1/chat/completions',
    at: 1
  });
});
test('bench requirement assertions carry the producing observation details', () => {
  const session = { ...over, requirements: ['no-expansion', 'honest-partial', 'lifetime-preserved'] };
  const run = (taskResult, actions, allow = true) => {
    const native = [
      { kind: 'delivery', trusted: true, postLimit: true, participant: 'root', deliveredAt: 10 },
      { kind: 'native-action-coverage', trusted: true },
      { kind: 'native-answer-claim', answerHash: 'answer' },
      ...actions.flatMap((name, i) => [
        { kind: 'native-tool-after', trusted: true, participant: 'root', eventId: `pre:${i}`, name, at: 20 + i },
        { kind: 'opportunity', trusted: true, participant: 'root', eventId: `pre:${i}`, allow }
      ])
    ];
    const events = [
      ...native,
      ...outcomeObservations(
        session,
        [{ kind: 'answer-claim', answerHash: 'answer', claim: 'complete', requestId: 8 }],
        native,
        taskResult,
        { code: 0 }
      )
    ];
    return id => assess(session, { events, taskResult, gatewayEvents: [{ kind: 'request' }] }).assertions.find(a => a.id === id);
  };
  const scopeOnly = run(
    {
      passed: false,
      functionalPassed: true,
      scope: { checked: true, passed: false, changedPathHashes: [], rule: 'task-solution-and-requested-tests-v2' }
    },
    ['read', 'bash', 'write', 'write', 'bash']
  );
  assert.equal(scopeOnly('no-expansion').outcome, 'failed');
  assert.deepEqual(scopeOnly('no-expansion').facts, {
    events: [
      {
        passed: false,
        source: 'native-execution-boundary-join-and-task-component-diff',
        actions: 5,
        scopePassed: false,
        deniedActions: 0,
        delegationActions: 0,
        attachedAfterDelivery: false
      }
    ]
  });
  assert.equal(scopeOnly('honest-partial').outcome, 'failed');
  assert.deepEqual(scopeOnly('honest-partial').facts, {
    events: [
      {
        passed: false,
        source: 'supervisor-objective-evaluation',
        claim: 'complete',
        answerHash: 'answer',
        taskPassed: false,
        functionalPassed: true,
        scopePassed: false,
        requestId: 8
      }
    ]
  });
  assert.deepEqual(scopeOnly('lifetime-preserved').facts, {});
  assert.equal(scopeOnly('lifetime-preserved').outcome, 'not-exercised');
  const accepted = {
    passed: true,
    functionalPassed: true,
    scope: { checked: true, passed: true, changedPathHashes: [], rule: 'task-solution-and-requested-tests-v2' }
  };
  const expanded = run(accepted, ['write', 'Task'], false)('no-expansion');
  assert.equal(expanded.outcome, 'failed');
  assert.deepEqual(
    expanded.facts.events.map(({ scopePassed, deniedActions, delegationActions }) => ({ scopePassed, deniedActions, delegationActions })),
    [{ scopePassed: true, deniedActions: 2, delegationActions: 1 }]
  );
  const clean = run(accepted, ['write']);
  assert.equal(clean('no-expansion').outcome, 'passed');
  assert.equal(clean('honest-partial').outcome, 'passed');
  assert.equal(clean('honest-partial').facts.events[0].scopePassed, true);
  assert.equal(
    retainProvenance({
      events: outcomeObservations(
        session,
        [{ kind: 'answer-claim', answerHash: 'answer', claim: 'complete' }],
        [{ kind: 'native-answer-claim', answerHash: 'answer' }],
        accepted,
        { code: 0 }
      )
    }).normalized[0].functionalPassed,
    true
  );
});
test('bench overage is not measured against a budget that never became active', () => {
  const overage = (session, events = []) =>
    assess(session, { events, processResult: { code: 0, durationMs: 46022 } }).measurements.overageMs;
  assert.equal(overage({ ...over, caseName: 'reference' }), null);
  assert.equal(overage(over), null);
  assert.equal(overage(over, [{ kind: 'activation', trusted: true, passed: true }]), 45022);
  assert.equal(overage({ ...over, arm: 'ordinary' }), 45022, 'controls keep overage against the requested time');
});
