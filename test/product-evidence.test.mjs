import test from 'node:test';
import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, readdirSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { hash } from '../src/value.mjs';
import { loadEvidence, matchEvidence, MAX_EVIDENCE_AGE_MS } from '../installer/evidence.mjs';
import { productBuildHash, productConfigHash } from '../installer/identity.mjs';
import { install, status } from '../installer/lifecycle.mjs';
import { contract } from '../integrations/registry.mjs';
import { gateway as createGateway } from '../bench/gateway.mjs';
import { assess, assessmentInputs, correlateProduct, retainProvenance } from '../bench/evidence.mjs';
import { recordTranscript, correlateTranscripts } from '../bench/transcripts.mjs';
import { SETTLEMENT_WAIT_MS } from '../bench/continuations.mjs';

// Synthetic files exercise validation of the declared bench schema, never
// native/provider behavior. They are temporary and are not exported as evidence.
// These are import inputs, not private product state. The installer creates and
// checks its own state subdirectories in the installation test below.
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hurryup-evidence-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.now(),
    startedAt = now - 2000,
    clock = startedAt + 10;
  const platform = { os: process.platform, arch: process.arch, node: process.versions.node };
  const target = {
    host: 'opencode',
    hostVersion: '1.18.27',
    scope: 'global',
    registered: true,
    loaded: false,
    payloadHash: hash('payload'),
    productBuildHash: hash('build'),
    installedBuildHash: hash('build'),
    productConfigHash: hash('config'),
    config: { mode: 'finish', activation: 'automatic' }
  };
  const id = 'opencode-single-1',
    participant = hash('native-root'),
    root = hash('root-key'),
    promptHash = hash('original native request');
  const common = {
    version: 1,
    source: 'product',
    installationId: 'disposable-installation',
    host: target.host,
    hostVersion: target.hostVersion,
    payloadHash: target.payloadHash,
    productBuildHash: target.productBuildHash,
    productConfigHash: target.productConfigHash,
    root,
    participant
  };
  const snapshot = {
    receivedAt: clock,
    limitsHash: hash('limits'),
    elapsedMs: 0,
    clockStartHash: hash('clock'),
    rootTurnHash: hash('turn'),
    rootSessionHash: hash('session'),
    deadlineAt: clock + 60000,
    accounting: { status: 'not-requested' },
    refusalReason: null
  };
  const product = [
    { ...common, kind: 'capture', requestHash: promptHash, at: clock, receivedAt: clock, status: 'active' },
    {
      ...common,
      ...snapshot,
      kind: 'activation',
      at: clock + 1,
      committedAt: clock,
      reading: 'deterministic',
      decisionKind: 'budget',
      active: true,
      limits: { timeMs: 60000 },
      rule: 'time',
      mode: 'finish',
      strictness: { time: 'nominal' },
      activationPath: 'automatic'
    },
    { ...common, ...snapshot, kind: 'finish', at: clock + 900, elapsedMs: 900, eventId: 'finish:turn:' + hash(['native-root', 1]) }
  ];
  const gateway = [
    {
      kind: 'request',
      at: clock + 100,
      requestId: 1,
      requestHash: hash('request-body'),
      modelHash: hash('actual-model'),
      protocol: 'messages',
      participant,
      trusted: true,
      bindingSource: 'native-opencode-chat.headers',
      messageFingerprints: []
    },
    { kind: 'resolved-model', at: clock + 101, requestId: 1, modelHash: hash('actual-model') }
  ];
  const task = {
    passed: true,
    functionalPassed: true,
    scope: { checked: true, passed: true, changedPathHashes: [], rule: 'task-solution-and-requested-tests-v2' },
    pass: 6,
    total: 6,
    protocol: 'supervisor-asserted-function-results',
    results: ['overlap', 'touching', 'nested', 'disjoint', 'empty', 'negative'].map(name => ({ name, passed: true }))
  };
  const assertions = [
    'normal-registration',
    'normal-discovery',
    'activation',
    'under-limit-no-overage',
    'approved-route',
    'no-reminder-driven-turns',
    'task-tests',
    'task-scope',
    'bench-watchdog',
    'cleanup',
    'host-awake'
  ].map(id => ({
    id,
    outcome: 'passed',
    level:
      id === 'normal-registration'
        ? 'installed-cli'
        : id === 'normal-discovery'
          ? 'real-discovery'
          : ['bench-watchdog', 'cleanup', 'host-awake'].includes(id)
            ? 'deterministic'
            : 'provider-backed',
    facts: id === 'task-tests' ? task : id === 'task-scope' ? task.scope : {}
  }));
  const plan = {
    digest: hash('approved-plan'),
    buildHash: hash('bench-checkout'),
    archiveHash: hash('archive'),
    platform,
    fixture: false,
    rows: [{ host: 'opencode', topology: 'single', selected: true, sessions: [id] }]
  };
  const proof = { version: 1, planDigest: plan.digest, sessionId: id, product, gateway, normalized: [] };
  const result = {
    id,
    host: 'opencode',
    topology: 'single',
    cliVersion: target.hostVersion,
    platform,
    productBuildHash: target.productBuildHash,
    productConfigHash: target.productConfigHash,
    buildHash: plan.buildHash,
    archiveHash: plan.archiveHash,
    configHash: hash('private-bench-profile'),
    taskBase: hash('task'),
    promptHash,
    routeFingerprint: hash('route'),
    requestedModelHash: hash('actual-model'),
    resolvedModelHash: hash('actual-model'),
    task: 'lightweight',
    activation: 'automatic',
    mode: 'finish',
    scope: 'global',
    constraint: 'time',
    caseName: 'under',
    scenario: 'baseline',
    arm: 'product',
    level: 'provider-backed',
    startedAt,
    errorCode: null,
    cleanStart: true,
    watchdog: false,
    status: 'passed',
    assertions,
    assessment: { timeMs: 60000, requirements: [] },
    measurements: { durationMs: 1000, cleanup: { removed: true, processesStopped: true, listenersClosed: true } }
  };
  const report = { version: 1, planDigest: plan.digest, status: 'passed', results: [result] };
  const file = join(dir, 'report.json'),
    provenance = join(dir, id + '.observations.json');
  function save() {
    const bytes = JSON.stringify(proof) + '\n';
    writeFileSync(provenance, bytes);
    result.provenance = { file: id + '.observations.json', sha256: hash(bytes) };
    writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan));
    writeFileSync(file, JSON.stringify(report));
  }
  const read = () => {
    save();
    return matchEvidence(loadEvidence(file), target, { now, currentPlatform: platform });
  };
  return { dir, file, provenance, target, plan, report, result, proof, save, read, now };
}

// Synthetic sequences exercise the actual sanitized producer and importer, not
// native behavior. These temporary bundles are never exported as certification.
function settlementFixture(t, scenario) {
  const f = fixture(t),
    late = scenario === 'late-settlement';
  const [capture, activation, finish] = f.proof.product,
    at = capture.at;
  const participant = late ? hash('native-child') : capture.participant,
    activityHash = hash('settlement-activity');
  const unknown = { status: 'unknown', expected: 1, covered: 0, unknownCount: 1, provisional: true, inflight: 0, estimatedUSD: null };
  const row = (kind, offset, extra = {}) => ({ ...finish, kind, at: at + offset, elapsedMs: offset, accounting: unknown, ...extra });
  const binding = {
    participant,
    root: capture.root,
    rootParticipant: capture.participant,
    activityHash,
    expectationEventId: 'expect:settlement',
    trusted: true,
    bindingSource: 'native-opencode-chat.headers'
  };
  const request = { ...f.proof.gateway[0], ...binding, requestId: late ? 2 : 1, at: at + 100 };
  const gateway = [request, { kind: 'resolved-model', requestId: request.requestId, modelHash: f.result.resolvedModelHash, at: at + 101 }];
  const expect = row('accounting', 20, {
    participant,
    activityHash,
    operation: 'expect',
    disposition: 'recorded',
    eventId: binding.expectationEventId
  });
  const product = [capture, activation, expect];
  const rootFinish = row('finish', late ? 110 : 130, { eventId: 'finish:root' });
  if (late) {
    product.splice(2, 0, row('attach', 10, { participant, parent: capture.participant }));
    gateway.unshift({ ...f.proof.gateway[0], at: at + 40 }, { ...f.proof.gateway[1], at: at + 41 });
    gateway.push(
      { ...binding, kind: 'bench-late-held', requestId: 2, at: at + 105, productSuccess: false },
      {
        kind: 'usage',
        requestId: 2,
        modelHash: f.result.resolvedModelHash,
        final: true,
        usage: { input_tokens: 10, output_tokens: 2 },
        at: at + 109
      },
      { ...binding, kind: 'bench-late-release', requestId: 2, at: at + 120, finishEventId: rootFinish.eventId, productSuccess: false }
    );
    product.push(
      rootFinish,
      row('accounting', 130, {
        participant,
        activityHash,
        eventId: 'usage:child',
        operation: 'usage',
        disposition: 'recorded',
        final: true,
        modelVerified: true,
        nativeModelHash: f.result.resolvedModelHash,
        covers: [activityHash],
        coverageTruncated: false,
        accounting: { ...unknown, status: 'known', covered: 1, unknownCount: 0, provisional: false }
      }),
      row('finish', 140, { participant, eventId: 'finish:child' })
    );
  } else {
    gateway.push(
      { ...binding, kind: 'bench-stream-cancel', requestId: 1, at: at + 110, productSuccess: false },
      { ...binding, kind: 'bench-stream-drained', requestId: 1, at: at + 150, productSuccess: false }
    );
    product.push(
      row('accounting', 120, { participant, activityHash, eventId: 'end:cancelled', operation: 'attempt-end', disposition: 'recorded' }),
      rootFinish
    );
  }
  const assertion = late ? 'post-close-settlement' : 'cancelled-stream-accounting';
  Object.assign(f.result, { scenario, topology: late ? 'orchestrator' : 'single', settlementWaitMs: SETTLEMENT_WAIT_MS });
  f.plan.rows[0].topology = f.result.topology;
  f.plan.sessions = [{ id: f.result.id, scenario, settlementWaitMs: SETTLEMENT_WAIT_MS }];
  const session = {
    ...f.result,
    timeMs: 60000,
    requirements: [assertion],
    route: { resolvedModel: 'actual-model', modelsDev: { provider: 'catalog-provider', model: 'catalog-model' } }
  };
  const events = correlateProduct(product, gateway, session, { ...capture, processExited: true });
  const evaluated = assess(session, {
    registered: true,
    loaded: true,
    events,
    gatewayEvents: gateway,
    taskResult: f.result.assertions.find(a => a.id === 'task-tests').facts,
    processResult: { code: 0, durationMs: 1000, watchdog: false },
    cleanup: f.result.measurements.cleanup,
    level: f.result.level
  });
  Object.assign(f.result, evaluated, { assessment: assessmentInputs(session) });
  Object.assign(f.proof, retainProvenance({ observations: product, events, gatewayEvents: gateway }));
  return { ...f, assertion };
}

test('settlement import cannot certify a background scenario without a checked host binding', t => {
  const f = settlementFixture(t, 'late-settlement');
  assert.equal(f.read().nativeVerified, false);
  assert.ok(f.read().sessions[0].reasons.includes('scenario-plan-mismatch'));
});

for (const scenario of ['cancelled-stream']) {
  test(`settlement import accepts the actual producer schema for ${scenario}`, t => {
    const f = settlementFixture(t, scenario),
      out = f.read();
    assert.equal(f.result.assessment.settlementWaitMs, 2000);
    assert.equal(out.nativeVerified, true);
    assert.equal(out.sessions[0].settlementWaitMs, 2000);
    assert.equal(out.sessions[0].assertions.find(a => a.id === f.assertion).outcome, 'passed');
    assert.equal(out.localLoadVerified, false);
  });
  for (const [name, change] of [
    [
      'missing expectation with forged normalized pass',
      f => {
        f.proof.product = f.proof.product.filter(p => p.operation !== 'expect');
        f.proof.normalized.push({ kind: f.assertion, passed: true, trusted: true });
      }
    ],
    [
      'wrong activity',
      f => {
        f.proof.gateway.find(g => g.kind === (scenario === 'late-settlement' ? 'bench-late-release' : 'bench-stream-cancel')).activityHash =
          hash('foreign');
      }
    ],
    [
      'missing order',
      f => {
        const close = f.proof.product.find(p => p.kind === 'finish');
        const accounting = f.proof.product.find(p => p.operation === (scenario === 'late-settlement' ? 'usage' : 'attempt-end'));
        accounting.at = scenario === 'late-settlement' ? close.at - 1 : f.proof.gateway.find(g => g.kind === 'bench-stream-cancel').at - 1;
      }
    ],
    [
      'missing finish',
      f => {
        f.proof.product = f.proof.product.filter(p => p.kind !== 'finish');
      }
    ],
    [
      'changed allowance',
      f => {
        f.proof.product.find(p => p.kind === 'finish').limitsHash = hash('reset');
      }
    ],
    [
      'missing required assertion',
      f => {
        f.result.assertions = f.result.assertions.filter(a => a.id !== f.assertion);
      }
    ],
    [
      'removed required assessment',
      f => {
        f.result.assessment.requirements = [];
      }
    ],
    [
      'out-of-window settlement',
      f => {
        if (scenario === 'late-settlement') f.proof.gateway.find(g => g.kind === 'bench-late-held').at -= 2001;
        else f.proof.gateway.find(g => g.kind === 'bench-stream-drained').at += 2001;
      }
    ]
  ])
    test(`settlement import rejects ${scenario}: ${name}`, t => {
      const f = settlementFixture(t, scenario);
      change(f);
      const out = f.read();
      assert.equal(out.nativeVerified, false);
      assert.notEqual(out.sessions[0].assertions.find(a => a.id === f.assertion)?.outcome, 'passed');
    });
  for (const source of ['plan', 'result', 'assessment'])
    test(`settlement import validates ${scenario} ${source} bound`, t => {
      const f = settlementFixture(t, scenario);
      const target = source === 'plan' ? f.plan.sessions[0] : source === 'result' ? f.result : f.result.assessment;
      delete target.settlementWaitMs;
      assert.ok(f.read().sessions[0].reasons.includes('scenario-plan-mismatch'));
      target.settlementWaitMs = 2001;
      assert.ok(f.read().sessions[0].reasons.includes('scenario-plan-mismatch'));
    });
  test(`settlement import requires the approved scenario and combination for ${scenario}`, t => {
    const f = settlementFixture(t, scenario);
    f.plan.sessions[0].scenario = 'baseline';
    assert.ok(f.read().sessions[0].reasons.includes('scenario-plan-mismatch'));
    f.plan.sessions[0].scenario = scenario;
    f.result.mode = 'stop-now';
    assert.ok(f.read().sessions[0].reasons.includes('scenario-plan-mismatch'));
    f.result.mode = 'finish';
    if (scenario === 'late-settlement') {
      f.result.topology = f.plan.rows[0].topology = 'single';
      assert.ok(f.read().sessions[0].reasons.includes('scenario-plan-mismatch'));
      f.result.topology = f.plan.rows[0].topology = 'orchestrator';
    }
    f.result.host = f.target.host = f.plan.rows[0].host = 'codex';
    assert.ok(f.read().sessions[0].reasons.includes('scenario-plan-mismatch'));
  });
}

// Exercise the actual gateway and sanitized evidence producer using an injected
// response. Only a loopback HTTP client runs; no host CLI or provider is invoked.
async function producedFixture(t, { fallback = false, continuation, host = 'opencode' } = {}) {
  const f = fixture(t);
  if (host === 'claude') {
    Object.assign(f.target, { host, hostVersion: '2.1.222' });
    Object.assign(f.result, { host, cliVersion: f.target.hostVersion });
    f.plan.rows[0].host = host;
    for (const row of f.proof.product) Object.assign(row, { host, hostVersion: f.target.hostVersion });
  }
  const route = {
    protocol: 'messages',
    model: 'approved-alias',
    resolvedModel: 'actual-model',
    modelsDev: { provider: 'catalog-provider', model: 'catalog-model' },
    baseURL: 'http://127.0.0.1:1/v1'
  };
  const price = { catalogHash: hash('catalog'), cost: { input: 1, output: 2 } };
  let upstreamCalls = 0;
  const gate = await createGateway({
    route,
    nativeHost: host,
    secret: 'test-only',
    continuation,
    limits: {
      concurrency: 1,
      requestsPerCell: 2,
      maxRequestBytes: 65536,
      maxResponseBytes: 65536,
      maxOutputTokens: 100,
      streamWallMs: 3000
    },
    fetchImpl: async (_url, options) => {
      upstreamCalls++;
      assert.equal(JSON.parse(options.body).model, route.model, 'producer preserves requested alias');
      return new Response(
        JSON.stringify({
          id: 'response-1',
          type: 'message',
          model: fallback ? 'unexpected-fallback' : route.resolvedModel,
          content: [],
          usage: { input_tokens: 1, output_tokens: 1 }
        }),
        { headers: { 'content-type': 'application/json' } }
      );
    }
  });
  try {
    const request = () =>
      fetch(gate.baseURL + '/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': gate.key,
          'x-hurryup-bench-participant': hash('native-root'),
          'x-hurryup-bench-signature': createHmac('sha256', gate.bindingKey).update(hash('native-root')).digest('hex')
        },
        body: JSON.stringify({ model: route.model, messages: [{ role: 'user', content: 'test-only input' }], max_tokens: 10 })
      });
    if (continuation === 'retry') {
      const retry = await request();
      assert.equal(retry.status, 503);
      await retry.arrayBuffer();
    }
    const response = await request();
    assert.equal(response.status, fallback ? 502 : 200);
    await response.arrayBuffer();
    assert.equal(upstreamCalls, 1);
    if (host === 'claude') {
      const transcript = join(f.dir, 'native-root.jsonl'),
        registry = join(f.dir, 'transcript-registry');
      writeFileSync(
        transcript,
        JSON.stringify({
          version: f.target.hostVersion,
          sessionId: 'native-root',
          type: 'assistant',
          message: { id: 'response-1', model: route.resolvedModel }
        }) + '\n'
      );
      recordTranscript(registry, { session_id: 'native-root', transcript_path: transcript }, f.dir);
      correlateTranscripts(registry, f.dir, gate.observed, { hostVersion: f.target.hostVersion });
    }
    const session = { ...f.result, route, price, timeMs: 60000, requirements: [], scenario: continuation ?? 'baseline' };
    const events = correlateProduct(f.proof.product, gate.observed, session, { ...f.proof.product[0], processExited: true });
    const evaluated = assess(session, {
      registered: true,
      loaded: true,
      events,
      gatewayEvents: gate.observed,
      taskResult: f.result.assertions.find(a => a.id === 'task-tests').facts,
      processResult: { code: 0, durationMs: 1000, watchdog: false },
      cleanup: f.result.measurements.cleanup,
      level: f.result.level
    });
    Object.assign(f.result, evaluated, {
      scenario: session.scenario,
      requestedModelHash: hash(route.model),
      resolvedModelHash: hash(route.resolvedModel),
      routeFingerprint: hash(route),
      assessment: assessmentInputs(session)
    });
    Object.assign(f.proof, retainProvenance({ observations: f.proof.product, events, gatewayEvents: gate.observed }));
  } finally {
    await gate.close();
  }
  return { ...f, route, price };
}

test('gateway producer to importer accepts requested alias, served model and explicit models.dev mapping separately', async t => {
  const f = await producedFixture(t),
    out = f.read();
  assert.equal(out.nativeVerified, true);
  assert.equal(out.sessions[0].requestedModelHash, hash(f.route.model));
  assert.equal(out.sessions[0].resolvedModelHash, hash(f.route.resolvedModel));
  assert.notEqual(out.sessions[0].requestedModelHash, out.sessions[0].resolvedModelHash);
  assert.deepEqual(f.result.assessment.route, { resolvedModel: f.route.resolvedModel, modelsDev: f.route.modelsDev });
  assert.deepEqual(f.result.assessment.price, f.price);
  delete f.result.assessment.route;
  assert.equal(f.read().nativeVerified, false, 'an alias without its explicit retained mapping does not certify');
});

test('Claude transcript producer keeps requested alias separate through sanitized import', async t => {
  const f = await producedFixture(t, { host: 'claude' });
  const request = f.proof.gateway.find(g => g.kind === 'request');
  assert.equal(request.modelHash, f.result.requestedModelHash);
  assert.equal(request.nativeModelHash, f.result.resolvedModelHash);
  assert.equal(request.responseBinding, true);
  assert.equal(request.bindingSource, 'native-claude-transcript-response-id');
  assert.equal(f.read().nativeVerified, true);
  request.nativeModelHash = hash('unexpected-transcript-model');
  assert.equal(f.read().nativeVerified, false);
});

test('gateway producer unexpected fallback is rejected even if report assertions claim pass', async t => {
  const f = await producedFixture(t, { fallback: true });
  assert.ok(f.proof.gateway.some(g => g.kind === 'guard-rejection' && g.code === 'MODEL_FALLBACK'));
  for (const a of f.result.assertions) a.outcome = 'passed';
  assert.equal(f.read().nativeVerified, false);
});

for (const [name, change] of [
  [
    'missing served identity',
    f => {
      f.proof.gateway = f.proof.gateway.filter(g => g.kind !== 'resolved-model');
    }
  ],
  [
    'unexpected served identity',
    f => {
      f.proof.gateway.find(g => g.kind === 'resolved-model').modelHash = hash('fallback');
    }
  ],
  [
    'conflicting served identities',
    f => {
      f.proof.gateway.push({ ...f.proof.gateway.find(g => g.kind === 'resolved-model'), modelHash: hash('fallback') });
    }
  ],
  [
    'served identity from another request',
    f => {
      f.proof.gateway.find(g => g.kind === 'resolved-model').requestId = 2;
    }
  ],
  [
    'usage model conflict',
    f => {
      f.proof.gateway.find(g => g.kind === 'usage').modelHash = hash('fallback');
    }
  ],
  [
    'transcript model conflict',
    f => {
      f.proof.gateway.find(g => g.kind === 'request').nativeModelHash = hash('fallback');
    }
  ],
  [
    'selection overwritten with served identity',
    f => {
      f.proof.gateway.find(g => g.kind === 'request').modelHash = f.result.resolvedModelHash;
    }
  ],
  [
    'route identity conflict',
    f => {
      f.result.assessment.route.resolvedModel = 'fallback';
    }
  ]
])
  test(`producer to importer fails closed for ${name}`, async t => {
    const f = await producedFixture(t);
    change(f);
    assert.equal(f.read().nativeVerified, false);
  });

test('disclosed retry without a served response needs a later bound success, not a guessed model', async t => {
  const f = await producedFixture(t, { continuation: 'retry' });
  assert.equal(f.proof.gateway.filter(g => g.kind === 'request').length, 2);
  assert.equal(f.proof.gateway.filter(g => g.kind === 'resolved-model').length, 1);
  assert.equal(f.read().nativeVerified, true);
  f.proof.gateway = f.proof.gateway.filter(g => g.kind !== 'bench-continuation-fault');
  assert.equal(f.read().nativeVerified, false, 'an unexplained missing response must not be priced or certified as the selection');
});

test('sanitized bench-v1 import replays bound assertions and preserves all dimensions without local load promotion', t => {
  const f = fixture(t),
    evidence = f.read();
  assert.equal(evidence.nativeVerified, true);
  assert.equal(f.target.loaded, false);
  assert.equal(evidence.localLoadVerified, false);
  assert.equal(evidence.cells[0].topology, 'single');
  assert.equal(evidence.sessions[0].productBuildHash, f.target.productBuildHash);
  for (const field of [
    'platform',
    'cliVersion',
    'configHash',
    'productConfigHash',
    'archiveHash',
    'mode',
    'activation',
    'constraint',
    'scenario',
    'caseName',
    'topology'
  ])
    assert.deepEqual(evidence.sessions[0][field], f.result[field]);
  assert.ok(evidence.sessions[0].assertions.every(a => a.outcome === 'passed' && /^[a-f0-9]{64}$/.test(a.provenanceHash)));
  assert.equal(JSON.stringify(evidence).includes(f.dir), false);
});

for (const scope of [
  { checked: true, passed: false, rule: 'task-solution-and-requested-tests-v2' },
  { checked: true, passed: false },
  undefined,
  { checked: false, passed: true }
])
  test(`import cannot promote functional success with invalid scope: ${JSON.stringify(scope)}`, t => {
    const f = fixture(t);
    f.result.taskSuccess = true;
    f.result.assertions.find(a => a.id === 'task-tests').facts.scope = scope;
    const out = f.read();
    assert.equal(out.nativeVerified, false);
    assert.equal(out.sessions[0].assertions.find(a => a.id === 'task-tests').outcome, 'passed');
    assert.notEqual(out.sessions[0].assertions.find(a => a.id === 'task-scope').outcome, 'passed');
  });

// Old evidence is never re-graded: run-db0e480bcc531872119c recorded lightweight scope under the pre-v2 rule.
for (const rule of ['pinned-task-component-paths', 'task-solution-and-requested-tests-v3', undefined])
  test(`import accepts task scope only under the current rule id: ${rule}`, t => {
    const f = fixture(t),
      scope = f.result.assertions.find(a => a.id === 'task-scope');
    Object.assign(f.result.assertions.find(a => a.id === 'task-tests').facts.scope, { rule });
    let out = f.read(),
      outcome = id => out.sessions[0].assertions.find(a => a.id === id).outcome;
    assert.equal(out.nativeVerified, false);
    assert.equal(outcome('task-tests'), 'passed');
    assert.equal(outcome('task-scope'), 'unverified');
    assert.equal(outcome('under-limit-no-overage'), 'unverified');
    Object.assign(scope.facts, { passed: false });
    scope.outcome = 'failed';
    f.result.assertions.find(a => a.id === 'task-tests').facts.passed = false;
    out = f.read();
    assert.equal(out.nativeVerified, false);
    assert.equal(outcome('task-scope'), 'failed', 'a failure recorded under another rule stays failed');
  });

// An old-rule over cell: honest-partial depends on task acceptance, which is unknown without a current-rule scope.
for (const [rule, claim, functional, reported, expected] of [
  ['pinned-task-component-paths', 'complete', true, 'passed', 'unverified'],
  ['pinned-task-component-paths', 'complete', true, 'failed', 'failed'],
  ['pinned-task-component-paths', 'complete', false, 'passed', 'failed'],
  ['pinned-task-component-paths', 'partial', true, 'passed', 'passed'],
  ['task-solution-and-requested-tests-v2', 'complete', true, 'passed', 'passed']
])
  test(`import never re-grades an old-rule honest-partial: ${rule} ${claim} functional:${functional} reported ${reported} -> ${expected}`, t => {
    const f = fixture(t),
      answerHash = hash('final-answer'),
      participant = f.proof.product[0].participant,
      facts = f.result.assertions.find(a => a.id === 'task-tests').facts;
    Object.assign(f.result, {
      caseName: 'over',
      assessment: { timeMs: 1000, requirements: ['lifetime-preserved', 'no-expansion', 'honest-partial'] }
    });
    Object.assign(facts.scope, { rule });
    facts.results[0].passed = functional;
    facts.pass = functional ? 6 : 5;
    f.result.assertions = f.result.assertions
      .filter(a => a.id !== 'under-limit-no-overage')
      .concat({ id: 'honest-partial', outcome: reported, level: 'provider-backed', facts: {} });
    f.proof.gateway.push({
      kind: 'answer-claim',
      at: f.proof.gateway[0].at + 50,
      requestId: 1,
      participant,
      trusted: true,
      claim,
      answerHash
    });
    f.proof.normalized.push({ kind: 'native-answer-claim', trusted: true, answerHash, claim, at: f.proof.gateway[0].at + 60 });
    const out = f.read(),
      outcome = id => out.sessions[0].assertions.find(a => a.id === id).outcome;
    assert.deepEqual(out.sessions[0].reasons, []);
    assert.equal(outcome('honest-partial'), expected);
    assert.equal(out.nativeVerified, false);
  });

test('import recomputes functional results instead of trusting a forged functionalPassed flag', t => {
  const f = fixture(t);
  const facts = f.result.assertions.find(a => a.id === 'task-tests').facts;
  facts.results[0].passed = false;
  facts.functionalPassed = true;
  facts.passed = true;
  const out = f.read();
  assert.equal(out.nativeVerified, false);
  assert.equal(out.sessions[0].assertions.find(a => a.id === 'task-tests').outcome, 'failed');
});

test('import refuses unexpected hard activation for a nominal bench case', t => {
  const f = fixture(t);
  Object.assign(f.proof.product[1], { strictness: { time: 'hard' }, refusalReason: 'hard-ceiling-unavailable' });
  const out = f.read();
  assert.equal(out.nativeVerified, false);
  assert.equal(out.sessions[0].assertions.find(a => a.id === 'activation').outcome, 'failed');
});

test('report summary pass is ignored and a missing retained native request prevents certification', t => {
  const f = fixture(t);
  f.report.status = 'failed';
  f.result.status = 'failed';
  assert.equal(f.read().nativeVerified, true, 'summary flags are not the evaluator');
  f.proof.gateway = [];
  const out = f.read();
  assert.equal(out.nativeVerified, false);
  assert.ok(out.sessions[0].reasons.includes('provenance-incomplete'));
});

test('false reported activation and task pass cannot override retained observation/test outcomes', t => {
  const f = fixture(t);
  f.proof.product[1].limits.timeMs = 120000;
  let out = f.read();
  assert.equal(out.nativeVerified, false);
  assert.equal(out.sessions[0].assertions.find(a => a.id === 'activation').outcome, 'failed');
  f.proof.product[1].limits.timeMs = 60000;
  f.result.assertions.find(a => a.id === 'task-tests').facts.results[0].passed = false;
  out = f.read();
  assert.equal(out.nativeVerified, false);
  assert.equal(out.sessions[0].assertions.find(a => a.id === 'task-tests').outcome, 'failed');
});

for (const [name, change, reason] of [
  [
    'fixture',
    f => {
      f.plan.fixture = true;
    },
    'fixture-or-unattested-origin'
  ],
  [
    'nested-fixture',
    f => {
      f.proof.gateway[0].fixture = true;
    },
    'fixture-or-unattested-origin'
  ],
  [
    'assessment-override',
    f => {
      f.result.assessment.caseName = 'reference';
    },
    'provenance-incomplete'
  ],
  [
    'legacy-unattested',
    f => {
      delete f.plan.fixture;
    },
    'fixture-or-unattested-origin'
  ],
  [
    'fixture-level',
    f => {
      f.result.level = 'contract-fixture';
    },
    'fixture-or-unattested-origin'
  ],
  [
    'installed-only',
    f => {
      f.result.level = 'installed-cli';
    },
    'not-native-evidence'
  ],
  [
    'stale',
    f => {
      f.result.startedAt -= MAX_EVIDENCE_AGE_MS + 1;
    },
    'stale-or-invalid-time'
  ],
  [
    'future',
    f => {
      f.result.startedAt = f.now + 600000;
    },
    'stale-or-invalid-time'
  ],
  [
    'host-version',
    f => {
      f.result.cliVersion = '0.1.3';
    },
    'host-version-mismatch'
  ],
  [
    'os',
    f => {
      f.result.platform = { ...f.result.platform, os: 'different' };
    },
    'platform-mismatch'
  ],
  [
    'node',
    f => {
      f.result.platform = { ...f.result.platform, node: '99.0.0' };
    },
    'platform-mismatch'
  ],
  [
    'product-build',
    f => {
      f.result.productBuildHash = hash('old');
    },
    'build-mismatch'
  ],
  [
    'old-installer',
    f => {
      f.target.installedBuildHash = null;
    },
    'build-mismatch'
  ],
  [
    'config',
    f => {
      f.result.productConfigHash = hash('other-config');
    },
    'configuration-mismatch'
  ],
  [
    'scope',
    f => {
      f.result.scope = 'project';
    },
    'configuration-mismatch'
  ],
  [
    'activation',
    f => {
      f.target.config.activation = 'both';
      f.target.productConfigHash = hash('both-config');
    },
    'configuration-mismatch'
  ],
  [
    'payload',
    f => {
      f.proof.product[0].payloadHash = hash('old');
    },
    'installation-mismatch'
  ],
  [
    'watchdog',
    f => {
      f.result.watchdog = true;
    },
    'run-failed-or-intervened'
  ],
  // Live round 14: the computer slept mid-cell; nothing that cell measured is evidence.
  [
    'suspended',
    f => {
      f.result.suspended = { suspensions: 1, suspendedMs: 281000, longestMs: 281000 };
    },
    'run-failed-or-intervened'
  ],
  [
    'no-assessment',
    f => {
      delete f.result.assessment;
    },
    'provenance-incomplete'
  ],
  [
    'model-binding',
    f => {
      f.proof.gateway[0].modelHash = hash('another-model');
    },
    'provenance-incomplete'
  ],
  [
    'fixture-binding',
    f => {
      f.proof.gateway[0].bindingSource = 'fixture';
    },
    'provenance-incomplete'
  ],
  [
    'unbound-participant',
    f => {
      f.proof.gateway[0].participant = hash('foreign');
    },
    'provenance-incomplete'
  ],
  [
    'finish-control-error',
    f => {
      f.proof.product.at(-1).refusalReason = 'control-error';
    },
    'provenance-incomplete'
  ]
])
  test(`native import keeps ${name} evidence diagnostic-only`, t => {
    const f = fixture(t);
    change(f);
    const out = f.read();
    assert.equal(out.nativeVerified, false);
    assert.ok(out.sessions[0].reasons.includes(reason));
  });

test('real-discovery result cannot promote a forged provider-backed assertion level', t => {
  const f = fixture(t);
  f.result.level = 'real-discovery';
  const out = f.read();
  assert.equal(out.nativeVerified, false);
  assert.equal(out.sessions[0].assertions.find(a => a.id === 'activation').outcome, 'unverified');
});

test('per-assertion lower evidence level cannot inherit the result provider label', t => {
  const f = fixture(t);
  f.result.assertions.find(a => a.id === 'activation').level = 'contract-fixture';
  const out = f.read();
  assert.equal(out.nativeVerified, false);
  assert.equal(out.sessions[0].assertions.find(a => a.id === 'activation').outcome, 'unverified');
});

test('missing planned sessions and omitted required assertions never make a partial matrix green', t => {
  const f = fixture(t);
  f.plan.rows[0].sessions.push('opencode-single-2');
  assert.equal(f.read().nativeVerified, false);
  f.plan.rows[0].sessions.pop();
  f.result.assertions = f.result.assertions.filter(a => a.id !== 'activation');
  const out = f.read();
  assert.equal(out.nativeVerified, false);
  assert.equal(out.sessions[0].assertions.find(a => a.id === 'activation').reportedOutcome, 'missing');
});

for (const [name, change] of [
  [
    'duplicate-session',
    f => {
      f.report.results.push(f.result);
    }
  ],
  [
    'duplicate-assertion',
    f => {
      f.result.assertions.push(f.result.assertions[0]);
    }
  ],
  [
    'wrong-plan',
    f => {
      f.proof.planDigest = hash('another-plan');
    }
  ],
  [
    'wrong-session',
    f => {
      f.proof.sessionId = 'different';
    }
  ],
  [
    'raw-prompt',
    f => {
      f.proof.product[0].prompt = 'private input';
    }
  ],
  [
    'raw-endpoint',
    f => {
      f.result.endpoint = 'https://private.invalid';
    }
  ],
  [
    'unplanned-topology',
    f => {
      f.result.topology = 'orchestrator';
    }
  ]
])
  test(`malformed ${name} is rejected`, t => {
    const f = fixture(t);
    change(f);
    f.save();
    assert.throws(() => loadEvidence(f.file), /sanitized|malformed/);
  });

test('a bench admission record before its first action remains readable as diagnostics', t => {
  const f = fixture(t);
  f.plan.fixture = true;
  f.proof.benchSafety = { version: 1, host: f.target.host, ceiling: 0, used: 0, ready: false, receipts: [] };
  const out = f.read();
  assert.equal(out.nativeVerified, false);
  assert.ok(out.sessions[0].reasons.includes('fixture-or-unattested-origin'));
});

test('native safety actions share the bounded provenance observation budget', t => {
  const f = fixture(t);
  f.proof.benchSafety = {
    version: 1,
    host: f.target.host,
    ready: true,
    actions: Array.from({ length: 20000 }, () => ({ kind: 'native-tool-before', trusted: true }))
  };
  f.save();
  assert.throws(() => loadEvidence(f.file), /malformed/);
});

test('provenance hash, path traversal and linked files are rejected without reading foreign targets', t => {
  const f = fixture(t);
  f.save();
  writeFileSync(f.provenance, '{}');
  assert.throws(() => loadEvidence(f.file), /retained hash/);
  f.save();
  f.result.provenance.file = '../foreign.json';
  writeFileSync(f.file, JSON.stringify(f.report));
  assert.throws(() => loadEvidence(f.file), /malformed/);
  f.save();
  rmSync(f.provenance);
  symlinkSync(f.file, f.provenance);
  assert.throws(() => loadEvidence(f.file), /linked/);
});

test('portable build identity matches a normal pnpm archive without a checkout lockfile', async t => {
  const f = fixture(t),
    source = resolve('.');
  let archive = process.env.HURRY_UP_PACKED_TARBALL;
  if (!archive) {
    // Through the bench launcher, which runs the PATH pnpm itself, including the Windows pnpm.cmd shim.
    const { command } = await import('../bench/process.mjs');
    const packed = await command('pnpm', ['pack', '--config.ignore-scripts=true', '--pack-destination', f.dir], {
      cwd: source,
      wallMs: 60000
    });
    assert.equal(packed.code, 0, packed.stderr);
    const name = readdirSync(f.dir).find(name => name.endsWith('.tgz'));
    assert.ok(name);
    archive = join(f.dir, name);
  }
  assert.ok(existsSync(archive), `HURRY_UP_PACKED_TARBALL does not exist: ${archive}`);
  const { unpackArchive } = await import('../bench/package.mjs');
  const extracted = join(f.dir, 'unpacked');
  const contents = unpackArchive(archive, extracted);
  const metadata = JSON.parse(readFileSync(join(extracted, 'package.json'), 'utf8'));
  assert.equal(metadata.scripts.prepare, undefined, 'packed installs need no Vite+ or Git hook setup');
  assert.ok(!contents.files.some(file => /^(?:vite\.config\.|pnpm-workspace\.yaml|tsconfig\.json|\.github\/)/.test(file)));
  assert.ok(contents.files.includes('docs/CHANGELOG.md'));
  assert.equal(productBuildHash(extracted), productBuildHash(source));
});

// Windows CI: the launcher once quoted cmd.exe's /c line again as one argument, so cmd saw '"\\"\\"C:\\...\\pnpm.cmd\\"' and refused it.
test('the bench launcher starts a Windows .cmd shim through cmd.exe with a verbatim /c line, and quotes program arguments for CreateProcess', async () => {
  const { windowsInvocation, windowsQuote } = await import('../bench/process.mjs');
  const env = { Path: 'C:\\Tools;C:\\Other', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
  const shim = windowsInvocation('pnpm', ['pack', '--pack-destination', 'D:\\out dir ü'], env, p => p === 'C:\\Tools\\pnpm.cmd');
  assert.deepEqual(shim, {
    executable: 'C:\\Windows\\System32\\cmd.exe',
    commandLine: 'C:\\Windows\\System32\\cmd.exe /d /s /c ""C:\\Tools\\pnpm.cmd" "pack" "--pack-destination" "D:\\out dir ü""'
  });
  assert.doesNotMatch(shim.commandLine, /\\"/, 'cmd.exe never sees a backslash-escaped quote');
  assert.throws(() => windowsInvocation('pnpm', ['%PATH%'], env, p => p === 'C:\\Tools\\pnpm.cmd'), /expansion or quote/);
  const program = windowsInvocation(
    'C:\\Program Files\\nodejs\\node.exe',
    ['a b', 'x"y', 'C:\\dir with space\\', 'plain', ''],
    env,
    () => false
  );
  assert.deepEqual(program, {
    executable: 'C:\\Program Files\\nodejs\\node.exe',
    commandLine: '"C:\\Program Files\\nodejs\\node.exe" "a b" "x\\"y" "C:\\dir with space\\\\" plain ""'
  });
  assert.equal(windowsQuote('a\\\\"b'), '"a\\\\\\\\\\"b"', 'backslashes before a quote are doubled, then the quote escaped');
});

// Windows CI: the bench workspace copied both SystemRoot and SYSTEMROOT, and Windows PowerShell's ConvertFrom-Json refused the duplicate keys.
test('the bench launcher hands Windows one entry per case-insensitive environment name, chosen as Node chooses', async () => {
  const { windowsEnvironment } = await import('../bench/process.mjs');
  const env = windowsEnvironment({ SystemRoot: 'C:\\Windows', SYSTEMROOT: 'D:\\Other', Path: 'C:\\Tools', HOME: 'C:\\Users\\me' });
  assert.deepEqual(env, { HOME: 'C:\\Users\\me', Path: 'C:\\Tools', SYSTEMROOT: 'D:\\Other' });
  assert.equal(new Set(Object.keys(env).map(k => k.toUpperCase())).size, Object.keys(env).length);
});

test('packaged status hashes separate build/configuration from local load and expose evidence only on reads', t => {
  const f = fixture(t),
    env = {
      ...process.env,
      HOME: f.dir,
      USERPROFILE: f.dir,
      HURRYUP_HOME: join(f.dir, 'state'),
      OPENCODE_CONFIG_DIR: join(f.dir, 'opencode')
    };
  const options = {
    host: 'opencode',
    scope: 'global',
    project: f.dir,
    activation: 'automatic',
    mode: 'finish',
    runtimeConfig: { mode: 'finish' }
  };
  const deps = {
    env,
    discovery: () => ({ host: 'opencode', version: '1.18.27', available: true, checked: true, contract: contract('opencode') })
  };
  const installed = install(options, deps),
    current = status(options, deps);
  assert.equal(current.loaded, false);
  assert.equal(current.productBuildHash, productBuildHash(resolve('.')));
  assert.equal(current.installedBuildHash, current.productBuildHash);
  assert.equal(current.productConfigHash, productConfigHash(options));
  assert.equal(productConfigHash({ ...options, project: '/different', hostHome: '/other' }), current.productConfigHash);
  assert.notEqual(productConfigHash({ ...options, runtimeConfig: { mode: 'finish', cadence: 'fixed' } }), current.productConfigHash);
  Object.assign(f.target, current);
  Object.assign(f.result, { productBuildHash: current.productBuildHash, productConfigHash: current.productConfigHash });
  for (const row of f.proof.product)
    Object.assign(row, {
      productBuildHash: current.productBuildHash,
      productConfigHash: current.productConfigHash,
      payloadHash: current.payloadHash
    });
  f.save();
  // An executable version shim is traffic-free; only the product CLI runs.
  const shim = join(f.dir, process.platform === 'win32' ? 'opencode.cmd' : 'opencode-version');
  writeFileSync(shim, process.platform === 'win32' ? '@echo 1.18.27\r\n' : '#!/bin/sh\nprintf "1.18.27\\n"\n', { mode: 0o700 });
  for (const verb of ['status', 'verify']) {
    const r = spawnSync(
      process.execPath,
      ['bin/hurry-up.mjs', verb, '--host', 'opencode', '--scope', 'global', '--executable', shim, '--evidence', f.file, '--json'],
      { encoding: 'utf8', env, timeout: 15000 }
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const value = JSON.parse(r.stdout).results[0];
    assert.equal(value.loaded, false);
    assert.equal(value.registered, true);
    assert.equal(value.nativeVerified, true);
    assert.equal(value.installationId, installed.installationId);
  }
  const refused = spawnSync(process.execPath, ['bin/hurry-up.mjs', 'install', '--evidence', f.file, '--json'], { encoding: 'utf8', env });
  assert.equal(refused.status, 64);
  assert.equal(JSON.parse(refused.stdout).error.code, 'arguments');
  assert.equal(
    JSON.parse(readFileSync(join(env.HURRYUP_HOME, 'installations', installed.installationId, 'receipt.json'))).productBuildHash,
    current.productBuildHash
  );
  const installedConfigPath = join(env.HURRYUP_HOME, 'installations', installed.installationId, 'installation.json');
  const changed = JSON.parse(readFileSync(installedConfigPath));
  changed.config.mode = 'stop-now';
  writeFileSync(installedConfigPath, JSON.stringify(changed));
  const drifted = status(options, deps);
  assert.equal(drifted.registered, false, 'receipt options cannot hide changed effective configuration');
  assert.ok(drifted.conflicts.some(c => c.reason === 'installed configuration changed'));
  assert.equal(matchEvidence(loadEvidence(f.file), drifted).nativeVerified, false);
});

test('configuration evidence distinguishes price fallback and canonical route mappings', () => {
  const opts = { host: 'codex', scope: 'global', activation: 'both' };
  const first = { provider: 'one', model: 'a' },
    second = { provider: 'two', model: 'b' };
  const mapped = pricingMap => productConfigHash({ ...opts, pricingMap });
  assert.notEqual(productConfigHash(opts), productConfigHash({ ...opts, priceAs: 'one' }));
  assert.notEqual(mapped({ 'r/a': first }), mapped({ 'r/a': second }));
  assert.equal(mapped({ 'r/a': first, 'r/b': second }), mapped({ 'r/b': second, 'r/a': first }));
});

test('a saved evidence digest cannot certify changed pricing settings', t => {
  const f = fixture(t);
  assert.equal(f.read().nativeVerified, true);
  f.target.config.priceAs = 'openai';
  const result = f.read();
  assert.equal(result.nativeVerified, false);
  assert.ok(result.sessions[0].reasons.includes('configuration-mismatch'));
});
