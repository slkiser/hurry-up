import test from 'node:test';
import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { Controller, emptyTokens, exclusiveTokens } from '../integrations/common.mjs';
import { gateway } from '../bench/gateway.mjs';
import { bindRequestActivity, rootFinished, SETTLEMENT_WAIT_MS } from '../bench/continuations.mjs';
import { correlateProduct, assess, assessmentInputs, retainProvenance } from '../bench/evidence.mjs';
import { createPlan, planDigest } from '../bench/plan.mjs';
import { hash } from '../bench/util.mjs';
import { main } from '../bench/native.mjs';
import { fakeProvider } from '../bench/fake-provider.mjs';
import { FAKE_VERSIONS, temporary, profile, REPO, fakeArchive, fakeExecutable, fakeAllHosts } from './bench-helpers.mjs';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Match the approved drain window while cancellation writes filesystem-backed observations.
async function fixture(
  t,
  scenario,
  {
    observations = true,
    closeRoot = true,
    wrongActivity = false,
    earlyUsage = false,
    settleBeforeClose = false,
    upstreamDelayMs = 70,
    settlementWaitMs = SETTLEMENT_WAIT_MS
  } = {}
) {
  const directory = temporary(t),
    p = profile(directory);
  const config = {
    version: 1,
    installationId: 'settlement-fixture',
    payloadHash: hash('fixture'),
    host: 'opencode',
    hostVersion: '1.18.27',
    directory,
    runtimeDirectory: path.join(directory, 'runtime'),
    activation: 'automatic',
    config: {},
    capabilities: { steer: true, children: true, usage: true }
  };
  const c = new Controller(config, {
    fetcher: async () => {
      throw Error('No external pricing permitted');
    }
  });
  fs.writeFileSync(
    path.join(directory, 'pricing.json'),
    JSON.stringify({ at: Date.now(), data: { provider: { models: { model: { cost: { input: 1, output: 2 } } } } } })
  );
  const root = c.receive('parent', 'turn', 'HURRY UP 1m nudge\nInspect ranges.');
  await c.select(root, { provider: 'provider', model: 'model' });
  const child = scenario === 'late-settlement' ? c.attach(root, 'child') : root,
    activity = 'native-request-1';
  await c.expect(child, activity, { provider: 'provider', model: 'model' });
  const records = () =>
    fs.readFileSync(path.join(config.runtimeDirectory, 'observations.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const nativeUsage = () =>
    c.usage(child, {
      activity: wrongActivity ? 'different-activity' : activity,
      provider: 'provider',
      model: 'model',
      tokens: { ...emptyTokens(), input: 10, output: 2 },
      semantics: exclusiveTokens,
      revision: 1,
      final: true
    });
  if (earlyUsage) await nativeUsage();
  let rootClosed = false,
    received = 0;
  const upstream = http.createServer(async (req, res) => {
    for await (const _chunk of req) {
    }
    received++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'response-1',
          model: 'model',
          choices: [{ index: 0, delta: { content: 'A useful partial answer' }, finish_reason: null }]
        }) +
        '\n\n'
    );
    await sleep(upstreamDelayMs);
    res.end(
      'data: ' +
        JSON.stringify({
          id: 'response-1',
          model: 'model',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2 }
        }) +
        '\n\ndata: [DONE]\n\n'
    );
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(r => upstream.close(r)));
  const route = {
    ...p.routes.approved,
    protocol: 'chat-completions',
    model: 'model',
    resolvedModel: 'model',
    modelsDev: { provider: 'provider', model: 'model' },
    baseURL: `http://127.0.0.1:${upstream.address().port}/v1`
  };
  const gate = await gateway({
    route,
    secret: 'loopback-only',
    nativeHost: 'opencode',
    continuation: scenario,
    settlementWaitMs,
    limits: { ...p.limits, streamWallMs: 2000, concurrency: 2 },
    bindActivity: b => bindRequestActivity(records(), b),
    rootClosure: b => rootFinished(records(), b),
    onEvent: e => {
      if (scenario === 'late-settlement' && e.kind === 'usage' && e.final && closeRoot) {
        c.finish(root, 'native-root-end');
        rootClosed = true;
      }
    }
  });
  t.after(() => gate.close());
  const request = fetch(gate.baseURL + '/chat/completions', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + gate.key,
      'content-type': 'application/json',
      'x-hurryup-bench-participant': hash(child.agent),
      'x-hurryup-bench-signature': createHmac('sha256', gate.bindingKey).update(hash(child.agent)).digest('hex')
    },
    body: JSON.stringify({ model: 'model', messages: [{ role: 'user', content: 'Inspect ranges' }], stream: true })
  });
  let interrupted = false;
  try {
    const response = await request;
    await response.text();
  } catch {
    interrupted = true;
    if (observations) {
      c.event(child, { id: 'cancelled-native-request', type: 'attempt-end', activity });
      if (settleBeforeClose) {
        await nativeUsage();
        await c.expect(root, 'unrelated-pending', { provider: 'provider', model: 'model' });
      }
      c.finish(root, 'native-root-end');
      rootClosed = true;
    }
  }
  if (scenario === 'late-settlement' && observations && !earlyUsage) {
    await sleep(5);
    await nativeUsage();
    c.finish(child, 'native-child-end');
  }
  assert.equal(await gate.settle(), true);
  assert.equal(received, 1);
  const session = {
    host: 'opencode',
    topology: scenario === 'late-settlement' ? 'orchestrator' : 'single',
    arm: 'product',
    activation: 'automatic',
    mode: 'finish',
    constraint: 'time',
    caseName: 'under',
    timeMs: 60000,
    scenario,
    settlementWaitMs: SETTLEMENT_WAIT_MS,
    route,
    requirements: [scenario === 'late-settlement' ? 'post-close-settlement' : 'cancelled-stream-accounting']
  };
  const proof = JSON.parse(JSON.stringify(retainProvenance({ observations: records(), gatewayEvents: gate.observed })));
  const correlate = (product = proof.product, traffic = proof.gateway) => correlateProduct(product, traffic, session, config);
  return { c, root, child, activity, config, session, records, proof, gate, correlate, interrupted, rootClosed };
}

for (const observations of [true, false])
  test(`bench cancelled-stream stimulus ${observations ? 'joins actual native accounting' : 'alone cannot prove cancellation accounting'}`, async t => {
    const f = await fixture(t, 'cancelled-stream', { observations });
    assert.equal(f.interrupted, true);
    assert.ok(f.gate.observed.some(e => e.kind === 'bench-stream-cancel'));
    assert.ok(f.gate.observed.some(e => e.kind === 'bench-stream-drained'));
    const e = f.correlate();
    assert.equal(
      e.some(e => e.kind === 'cancelled-stream-accounting' && e.passed),
      observations
    );
    const evaluated = assess(f.session, {
      events: e,
      level: 'contract-fixture',
      processResult: { code: 1, watchdog: false },
      cleanup: { removed: true, processesStopped: true, listenersClosed: true }
    });
    assert.equal(evaluated.assertions.find(a => a.id === 'cancelled-stream-accounting').outcome, observations ? 'passed' : 'not-exercised');
    assert.ok(!e.some(e => e.kind === 'stop'));
    assert.ok(evaluated.assertions.every(a => a.level !== 'provider-backed'));
  });
test('bench cancelled stream does not substitute unrelated unknown accounting for the cancelled activity', async t => {
  const f = await fixture(t, 'cancelled-stream', { settleBeforeClose: true });
  assert.equal(f.interrupted, true);
  assert.ok(f.records().some(r => r.kind === 'finish' && r.accounting.unknownCount > 0));
  assert.ok(!f.correlate().some(e => e.kind === 'cancelled-stream-accounting' && e.passed));
});
test('bench cancellation requires bound trusted drain and unchanged unresolved accounting', async t => {
  const f = await fixture(t, 'cancelled-stream');
  for (const change of ['missing', 'untrusted', 'expired', 'wrong-activity']) {
    const traffic = structuredClone(f.proof.gateway),
      drain = traffic.find(g => g.kind === 'bench-stream-drained');
    if (change === 'missing') drain.kind = 'unrelated';
    if (change === 'untrusted') drain.trusted = false;
    if (change === 'expired') drain.at += SETTLEMENT_WAIT_MS + 1;
    if (change === 'wrong-activity') drain.activityHash = hash('wrong');
    assert.ok(!f.correlate(f.proof.product, traffic).some(e => e.kind === 'cancelled-stream-accounting' && e.passed));
  }
  const known = structuredClone(f.proof.product);
  for (const r of known) if (r.kind === 'finish') r.accounting = { unknownCount: 0, provisional: false, covered: 1, expected: 1 };
  assert.ok(!f.correlate(known).some(e => e.kind === 'cancelled-stream-accounting' && e.passed));
});
test('bench late-settlement holds actual response then observes usage after real root finish', async t => {
  const f = await fixture(t, 'late-settlement');
  assert.equal(f.interrupted, false);
  assert.equal(f.rootClosed, true);
  assert.equal(f.correlate().find(e => e.kind === 'post-close-settlement')?.passed, true);
  const finish = f.records().find(r => r.kind === 'finish' && r.participant === hash('parent')),
    usage = f.records().find(r => r.kind === 'accounting' && r.operation === 'usage');
  assert.ok(usage.at > finish.at);
  assert.equal(usage.root, finish.root);
  assert.equal(usage.activityHash, hash(f.activity));
  for (const key of ['root', 'activityHash', 'participant']) {
    const changed = structuredClone(f.proof.product);
    for (const r of changed) if (r.kind === 'accounting' && r.operation === 'usage') r[key] = hash('wrong');
    assert.ok(!f.correlate(changed).some(e => e.kind === 'post-close-settlement' && e.passed));
  }
  const unbound = structuredClone(f.proof.gateway);
  for (const g of unbound) if (g.kind === 'request') g.trusted = false;
  assert.ok(!f.correlate(f.proof.product, unbound).some(e => e.kind === 'post-close-settlement' && e.passed));
  for (const field of ['expectationEventId', 'finishEventId']) {
    const changed = structuredClone(f.proof.gateway);
    for (const g of changed) if (g.kind === 'bench-late-release') g[field] = 'wrong-event';
    assert.ok(!f.correlate(f.proof.product, changed).some(e => e.kind === 'post-close-settlement' && e.passed));
  }
  for (const kind of ['bench-late-held', 'usage'])
    assert.ok(
      !f
        .correlate(
          f.proof.product,
          f.proof.gateway.filter(g => g.kind !== kind)
        )
        .some(e => e.kind === 'post-close-settlement' && e.passed)
    );
  const unclosed = f.proof.product.filter(r => !(r.kind === 'finish' && r.participant === hash('child')));
  assert.ok(!f.correlate(unclosed).some(e => e.kind === 'post-close-settlement' && e.passed));
  const late = structuredClone(f.proof.gateway);
  late.find(g => g.kind === 'bench-late-held').at -= SETTLEMENT_WAIT_MS + 1;
  assert.ok(!f.correlate(f.proof.product, late).some(e => e.kind === 'post-close-settlement' && e.passed));
  assert.deepEqual(JSON.parse(JSON.stringify(assessmentInputs(f.session))).settlementWaitMs, SETTLEMENT_WAIT_MS);
  assert.ok(
    !correlateProduct(f.proof.product, f.proof.gateway, { ...f.session, settlementWaitMs: undefined }, f.config).some(
      e => e.kind === 'post-close-settlement' && e.passed
    )
  );
  const assessed = assess(f.session, { events: f.correlate(), level: 'contract-fixture', processResult: { watchdog: true } });
  assert.ok(!assessed.assertions.some(a => a.id === 'child-closure-and-integration'));
  assert.equal(assessed.assertions.find(a => a.id === 'bench-watchdog').outcome, 'failed');
  const reset = structuredClone(f.proof.product);
  for (const r of reset) if (r.kind === 'accounting' && r.operation === 'usage') r.limitsHash = hash('reset');
  assert.ok(!f.correlate(reset).some(e => e.kind === 'post-close-settlement' && e.passed));
});
for (const variant of ['missing-accounting', 'wrong-activity', 'no-root-close', 'early-usage'])
  test(`bench late settlement refuses ${variant} actual event sequence`, async t => {
    const f = await fixture(t, 'late-settlement', {
      observations: variant !== 'missing-accounting',
      wrongActivity: variant === 'wrong-activity',
      closeRoot: variant !== 'no-root-close',
      earlyUsage: variant === 'early-usage',
      settlementWaitMs: 100
    });
    assert.ok(!f.correlate().some(e => e.kind === 'post-close-settlement' && e.passed));
    if (variant === 'no-root-close') assert.ok(f.gate.observed.some(e => e.kind === 'bench-settlement-expired'));
  });
test('bench public settlement plan/run retains the approved bound without promoting an unexercised fixture', async t => {
  const root = temporary(t),
    p = profile(root),
    upstream = await fakeProvider({ protocol: 'chat-completions' });
  t.after(() => upstream.close());
  p.limits.cellWallMs = 10000;
  p.routes.approved.protocol = 'chat-completions';
  p.routes.approved.baseURL = upstream.baseURL;
  p.hosts.opencode = { executable: fakeExecutable(root, 'opencode'), expectedVersion: FAKE_VERSIONS.opencode, route: 'approved' };
  fakeAllHosts(root, p, 'approved');
  fakeArchive(p.archive);
  const file = path.join(root, 'profile.json'),
    planFile = path.join(root, 'plan.json'),
    repo = path.join(root, 'build');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"fixture-build","version":"0.0.0"}');
  fs.writeFileSync(file, JSON.stringify(p));
  const output = [],
    io = { stdout: s => output.push(s), stderr: () => {}, repo };
  assert.equal(await main(['tasks', 'prepare', '--profile', file, '--tasks', 'lightweight', '--json'], io), 0);
  assert.equal(
    await main(
      [
        'plan',
        '--profile',
        file,
        '--hosts',
        'opencode',
        '--topologies',
        'single',
        '--scenarios',
        'cancelled-stream',
        '--output',
        planFile,
        '--fixture',
        '--json'
      ],
      io
    ),
    0
  );
  const plan = JSON.parse(fs.readFileSync(planFile));
  assert.equal(plan.sessions.length, 1);
  const old = process.env.BENCH_TEST_UPSTREAM_KEY;
  process.env.BENCH_TEST_UPSTREAM_KEY = 'fixture-upstream';
  t.after(() => {
    if (old === undefined) delete process.env.BENCH_TEST_UPSTREAM_KEY;
    else process.env.BENCH_TEST_UPSTREAM_KEY = old;
  });
  assert.notEqual(await main(['run', '--plan', planFile, '--approve', plan.digest, '--allow-provider-traffic', '--json'], io), 0);
  const report = JSON.parse(output.at(-1)),
    result = report.results[0],
    sanitized = JSON.parse(fs.readFileSync(path.join(p.evidenceDirectory, report.runId, 'plan.json')));
  assert.equal(result.settlementWaitMs, SETTLEMENT_WAIT_MS);
  assert.equal(result.assessment.settlementWaitMs, SETTLEMENT_WAIT_MS);
  assert.deepEqual(sanitized.sessions, [{ id: plan.sessions[0].id, scenario: 'cancelled-stream', settlementWaitMs: SETTLEMENT_WAIT_MS }]);
  assert.equal(result.assertions.find(a => a.id === 'cancelled-stream-accounting').outcome, 'not-exercised');
  assert.equal(result.level, 'contract-fixture');
  assert.equal(result.measurements.cleanup.removed, true);
});
test('bench settlement plans expose bounded scenarios and bind bounds into consent', t => {
  const root = temporary(t),
    p = profile(root),
    inventory = Object.keys(p.hosts).map(host => ({ host, status: 'available', version: '1', features: { nativeAdmission: true } }));
  const plan = createPlan({
    profile: p,
    profilePath: path.join(root, 'profile.json'),
    repo: REPO,
    inventory,
    hosts: 'opencode',
    topologies: 'single,orchestrator',
    scenarios: 'cancelled-stream,late-settlement'
  });
  assert.equal(plan.sessions.length, 3);
  for (const s of plan.sessions) {
    assert.equal(s.caseName, 'under');
    assert.equal(s.arm, 'product');
    assert.equal(s.settlementWaitMs, SETTLEMENT_WAIT_MS);
    assert.deepEqual(s.requirements, [s.scenario === 'cancelled-stream' ? 'cancelled-stream-accounting' : 'post-close-settlement']);
  }
  assert.equal(
    plan.sessions.filter(s => s.scenario === 'late-settlement').every(s => s.topology === 'orchestrator'),
    true
  );
  assert.ok(
    plan.sessions.find(s => s.scenario === 'late-settlement').blockers.includes('checked-background-settlement-binding-unavailable')
  );
  assert.ok(plan.warnings.some(w => w.includes('Late settlement is unsupported')));
  const changed = structuredClone(plan);
  changed.sessions[0].settlementWaitMs++;
  assert.notEqual(planDigest(changed), plan.digest);
});
