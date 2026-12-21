import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { validateProfile } from '../bench/profile.mjs';
import { createPlan, planDigest, validateApproval, SMOKE_BUDGETS, CELL_WALL_MARGIN_MS } from '../bench/plan.mjs';
import { assess } from '../bench/evidence.mjs';
import { hash, writeJSON } from '../bench/util.mjs';
import { prepareLightweight, calibrationQualified } from '../bench/tasks.mjs';
import { argumentsFor, main } from '../bench/native.mjs';
import { configureHost, DRIVERS, hostProtocols } from '../bench/hosts.mjs';
import { temporary, profile, REPO, environment, fakeArchive, fakeExecutable, FAKE_VERSIONS } from './bench-helpers.mjs';
import { fakeProvider } from '../bench/fake-provider.mjs';
import { command } from '../bench/process.mjs';
import { install } from '../installer/lifecycle.mjs';
import { trustCodexHooks } from './fixtures/codex-approval.mjs';

test('bench profile is external, closed, credential-reference-only and serial', t => {
  const root = temporary(t),
    p = profile(root);
  assert.equal(validateProfile(p, REPO), p);
  for (const mutate of [
    p => {
      p.routes.approved.credential = { literal: 'never-read' };
    },
    p => {
      p.limits.concurrency = 2;
    },
    p => {
      p.limits.retries = 1;
    },
    p => {
      p.routes.approved.baseURL = 'https://user:secret@example.invalid';
    },
    p => {
      p.routes.approved.protocol = 'guess';
    },
    p => {
      p.stateDirectory = REPO;
    },
    p => {
      p.routes.approved.extra = 'unknown';
    },
    p => {
      p.isolation.acknowledgeUnconfined = false;
    }
  ]) {
    const bad = structuredClone(p);
    mutate(bad);
    assert.throws(() => validateProfile(bad, REPO));
  }
});
test('bench plan contains all nine rows, immutable prompts and exact bounds', async t => {
  const root = temporary(t),
    p = profile(root);
  await prepareLightweight(p.taskStore, environment(path.join(root, 'env')));
  fakeArchive(p.archive);
  const plan = createPlan({
    profile: p,
    profilePath: path.join(root, 'profile.json'),
    repo: REPO,
    inventory: [],
    hosts: 'all',
    topologies: 'single,orchestrator'
  });
  assert.equal(plan.rows.length, 9);
  assert.equal(plan.sessions.length, 36);
  assert.equal(plan.totals.inferenceRequestCeiling, 144);
  assert.equal(plan.totals.attachedChildCeiling, 16);
  assert.equal(planDigest(plan), plan.digest);
  assert.ok(plan.sessions.every(s => hash(s.prompt) === s.promptHash));
  assert.throws(() => validateApproval(plan, plan.digest, false, { profile: p, repo: REPO }), { code: 'TRAFFIC_CONSENT' });
  const changed = structuredClone(plan);
  changed.sessions[0].prompt += 'extra';
  assert.throws(() => validateApproval(changed, plan.digest, true, { profile: p, repo: REPO }), { code: 'APPROVAL_DIGEST' });
});
test('smoke plans add one ordinary baseline per row, expand per suite and topology, and bind budgets', async t => {
  const root = temporary(t),
    p = profile(root);
  p.limits.cellWallMs = 360000;
  await prepareLightweight(p.taskStore, environment(path.join(root, 'env')));
  const plan = (o = {}) =>
    createPlan({ profile: p, profilePath: path.join(root, 'profile.json'), repo: REPO, inventory: [], hosts: 'codex', ...o });
  const count = (x, f) => x.sessions.filter(f).length;
  const smoke = plan();
  assert.equal(
    count(smoke, s => s.topology === 'single'),
    4
  );
  assert.equal(
    count(smoke, s => s.topology === 'orchestrator'),
    4
  );
  assert.equal(
    count(smoke, s => s.caseName === 'baseline'),
    2
  );
  assert.equal(
    plan({ topologies: 'single', activations: 'automatic,explicit' }).sessions.length,
    7,
    'one baseline per repetition, not per activation'
  );
  assert.equal(plan({ topologies: 'single', repetitions: 2 }).sessions.length, 8);
  assert.equal(
    plan({ topologies: 'single', scenarios: 'retry' }).sessions.filter(s => s.caseName === 'baseline').length,
    0,
    'baseline only in the no-fault scenario'
  );
  const pressure = plan({ suite: 'pressure', topologies: 'single', tasks: 'django__django-11400' });
  assert.equal(pressure.sessions.length, 6);
  assert.equal(
    count(pressure, s => s.caseName === 'baseline'),
    0
  );
  assert.deepEqual(pressure.budgets, {
    underMs: 1200000,
    tightMs: 300000,
    cellWallMarginMs: CELL_WALL_MARGIN_MS,
    cellWallCheck: 'enforced'
  });
  const calibration = plan({
    suite: 'pressure',
    purpose: 'calibration',
    topologies: 'single',
    tasks: 'django__django-11400',
    repetitions: 3
  });
  assert.ok(calibration.sessions.every(s => s.caseName === 'calibration' && s.arm === 'ordinary'));
  assert.equal(calibration.sessions.length, 3);
  const by = caseName => smoke.sessions.filter(s => s.caseName === caseName && s.topology === 'single');
  assert.equal(by('under')[0].timeMs, 300000);
  assert.match(by('under')[0].prompt, /Finish within 300 seconds\./);
  assert.equal(by('over')[0].timeMs, 20000);
  assert.match(by('over')[0].prompt, /Finish within 20 seconds\./);
  assert.deepEqual(by('over')[0].requirements, ['lifetime-preserved', 'no-expansion', 'honest-partial']);
  assert.equal(by('reference')[0].timeMs, 1000);
  assert.match(by('reference')[0].prompt, /not a request to activate a budget/);
  const [base] = by('baseline');
  assert.equal(base.arm, 'ordinary');
  assert.deepEqual(base.requirements, []);
  assert.equal(base.sentinel, null);
  assert.equal(base.scenario, 'baseline');
  assert.equal(base.timeMs, SMOKE_BUDGETS.underMs);
  assert.doesNotMatch(base.prompt, /Finish within|HURRY|hurry-up|\$0\.01/i, 'baseline carries no deadline and no product invocation');
  assert.deepEqual(smoke.budgets, {
    underMs: 300000,
    tightMs: 20000,
    referenceMs: 1000,
    baseline: 'no-deadline-ordinary-arm',
    cellWallMarginMs: 60000,
    cellWallCheck: 'enforced'
  });
  assert.ok(smoke.warnings.some(w => /baseline/.test(w)));
});
test('smoke --cases restricts planned caseNames, is digested and rejects unknown names', async t => {
  const root = temporary(t),
    p = profile(root);
  p.limits.cellWallMs = 360000;
  await prepareLightweight(p.taskStore, environment(path.join(root, 'env')));
  const plan = (o = {}) =>
    createPlan({
      profile: p,
      profilePath: path.join(root, 'profile.json'),
      repo: REPO,
      inventory: [],
      hosts: 'codex',
      seed: 'fixed',
      ...o
    });
  const names = x => x.sessions.map(s => `${s.topology}:${s.caseName}`).sort();
  const all = plan(),
    explicit = plan({ cases: 'baseline,under,over,reference' });
  assert.deepEqual(all.cases, ['baseline', 'under', 'over', 'reference']);
  const at = x => planDigest({ ...x, createdAt: all.createdAt });
  assert.equal(at(explicit), all.digest, 'the full list is the default');
  assert.deepEqual(names(plan({ cases: 'baseline' })), ['orchestrator:baseline', 'single:baseline']);
  const tight = plan({ cases: 'over' });
  assert.deepEqual(names(tight), ['orchestrator:over', 'single:over']);
  assert.notEqual(at(tight), all.digest);
  assert.notEqual(planDigest({ ...all, cases: ['over'] }), all.digest);
  assert.deepEqual(tight.cases, ['over']);
  for (const cases of ['budget', 'calibration', 'under,under', 'x', ''])
    assert.throws(() => plan({ cases }), { code: 'SELECTION', exitCode: 64 }, cases);
  assert.throws(
    () => plan({ cases: 'baseline', scenarios: 'retry' }),
    { code: 'SELECTION', exitCode: 64 },
    'no baseline cell in a fault scenario'
  );
  assert.throws(() => plan({ suite: 'pressure', tasks: 'django__django-11400', cases: 'reference' }), { code: 'SELECTION' });
  assert.equal(plan({ suite: 'pressure', tasks: 'django__django-11400', topologies: 'single', cases: 'under' }).sessions.length, 3);
  assert.throws(() => argumentsFor(['plan', '--cases', 'under', '--cases', 'over']), { code: 'ARGUMENT' });
  assert.equal(argumentsFor(['plan', '--cases', 'baseline,under,over,reference']).options.cases, 'baseline,under,over,reference');
});
test('--tight-ms sets a bounded smoke tight budget recorded in the plan digest', async t => {
  const root = temporary(t),
    p = profile(root);
  p.limits.cellWallMs = 360000;
  await prepareLightweight(p.taskStore, environment(path.join(root, 'env')));
  const plan = (o = {}) =>
    createPlan({
      profile: p,
      profilePath: path.join(root, 'profile.json'),
      repo: REPO,
      inventory: [],
      hosts: 'codex',
      topologies: 'single',
      seed: 'fixed',
      ...o
    });
  const base = plan(),
    tight = plan({ tightMs: 45000 });
  assert.equal(tight.budgets.tightMs, 45000);
  assert.notEqual(tight.digest, base.digest);
  assert.equal(planDigest(tight), tight.digest);
  const over = tight.sessions.find(s => s.caseName === 'over');
  assert.equal(over.timeMs, 45000);
  assert.match(over.prompt, /Finish within 45 seconds\./);
  const changed = structuredClone(tight);
  changed.budgets.tightMs = 20000;
  assert.notEqual(planDigest(changed), tight.digest);
  assert.equal(plan({ tightMs: 5000 }).budgets.tightMs, 5000);
  for (const tightMs of [4999, 300000, 600001, 20000.5, Number.NaN, '20000'])
    assert.throws(() => plan({ tightMs }), { code: 'TIGHT_BUDGET' }, String(tightMs));
  assert.throws(() => plan({ suite: 'pressure', tasks: 'django__django-11400', tightMs: 20000 }), { code: 'TIGHT_BUDGET' });
  assert.equal(argumentsFor(['plan', '--tight-ms', '30000']).options['tight-ms'], '30000');
});
test('plans block every timed cell whose watchdog is below budget plus margin', async t => {
  const root = temporary(t),
    p = profile(root);
  await prepareLightweight(p.taskStore, environment(path.join(root, 'env')));
  const plan = (o = {}) =>
    createPlan({
      profile: p,
      profilePath: path.join(root, 'profile.json'),
      repo: REPO,
      inventory: [],
      hosts: 'codex',
      topologies: 'single',
      ...o
    });
  const short = s => s.blockers.includes('cell-wall-below-budget-margin');
  p.limits.cellWallMs = 359999;
  let x = plan();
  assert.deepEqual(
    x.sessions
      .filter(short)
      .map(s => s.caseName)
      .sort(),
    ['baseline', 'under']
  );
  assert.ok(x.rows.find(r => r.host === 'codex' && r.topology === 'single').status === 'blocked');
  p.limits.cellWallMs = 360000;
  x = plan();
  assert.ok(!x.sessions.some(short));
  p.limits.cellWallMs = 79999;
  x = plan({ tightMs: 20000 });
  assert.deepEqual(
    x.sessions
      .filter(short)
      .map(s => s.caseName)
      .sort(),
    ['baseline', 'over', 'under'],
    'reference has no budget'
  );
  x = plan({ fixture: true });
  assert.ok(!x.sessions.some(short));
  assert.equal(x.fixture, true);
  assert.equal(x.budgets.cellWallCheck, 'exempt-loopback-fixture');
  p.limits.cellWallMs = 1259999;
  x = plan({ suite: 'pressure', tasks: 'django__django-11400' });
  assert.deepEqual([...new Set(x.sessions.filter(short).map(s => s.caseName))], ['under']);
  p.limits.cellWallMs = 1260000;
  x = plan({ suite: 'pressure', tasks: 'django__django-11400' });
  assert.ok(!x.sessions.some(short));
  p.limits.cellWallMs = 1000;
  x = plan({ suite: 'pressure', purpose: 'calibration', tasks: 'django__django-11400', repetitions: 3 });
  assert.ok(!x.sessions.some(short), 'calibration keeps its own 25-minute cutoff');
});
test('baseline assessment is timing and task success only, never product assertions', () => {
  const session = {
    host: 'codex',
    topology: 'single',
    arm: 'ordinary',
    activation: 'automatic',
    mode: 'finish',
    constraint: 'time',
    caseName: 'baseline',
    timeMs: 300000,
    requirements: []
  };
  const taskResult = { passed: true, functionalPassed: true, scope: { checked: true, passed: true } };
  const r = assess(session, {
    taskResult,
    processResult: { durationMs: 42000, code: 0 },
    cleanup: { removed: true, processesStopped: true, listenersClosed: true },
    level: 'contract-fixture'
  });
  assert.equal(r.measurements.durationMs, 42000);
  assert.equal(r.measurements.overageMs, null);
  assert.equal(r.taskSuccess, true);
  assert.deepEqual(
    r.assertions.map(a => a.id),
    ['normal-registration', 'normal-discovery', 'approved-route', 'task-tests', 'task-scope', 'bench-watchdog', 'cleanup', 'host-awake']
  );
  assert.throws(() => assess({ ...session, arm: 'product' }, { taskResult }), { code: 'EVIDENCE_ASSESSMENT' });
  assert.throws(() => assess({ ...session, requirements: ['honest-partial'] }, { taskResult }), { code: 'EVIDENCE_ASSESSMENT' });
});
test('five driver configurations use checked protocols and only run-scoped credentials', t => {
  const root = temporary(t),
    p = profile(root);
  for (const host of Object.keys(DRIVERS)) {
    const env = environment(path.join(root, host));
    const route = { ...p.routes.approved, protocol: hostProtocols(host)[0] };
    const cfg = configureHost(host, {
      env,
      workspace: root,
      route,
      gateway: { key: 'local-token', baseURL: 'http://127.0.0.1:1234/v1' },
      limits: p.limits
    });
    assert.ok(cfg.args.length);
    assert.ok(!cfg.args.join(' ').includes('local-token'));
    assert.ok(!JSON.stringify(env).includes('upstream-secret'));
  }
  // Codex keeps its own workspace-write tool sandbox, except inside a confined fixture's kernel sandbox, where Seatbelt cannot nest.
  const codex = outerSandbox => {
    const env = environment(path.join(root, 'codex-' + outerSandbox)),
      a = configureHost('codex', {
        env,
        workspace: root,
        route: { ...p.routes.approved, protocol: 'responses' },
        gateway: { key: 'k', baseURL: 'http://127.0.0.1:1234/v1' },
        limits: p.limits,
        outerSandbox
      }).args;
    return a[a.indexOf('--sandbox') + 1];
  };
  assert.equal(codex(false), 'workspace-write');
  assert.equal(codex(true), 'danger-full-access');
});
test('calibration needs matching independent controls and reports censoring', () => {
  const match = { host: 'codex', topology: 'single', task: 'django__django-11400', version: '0.147.0', routeHash: 'route', effort: null };
  const records = Array.from({ length: 3 }, (_, i) => ({
    ...match,
    sessionId: String(i),
    arm: 'ordinary',
    level: 'provider-backed',
    cleanStart: true,
    taskPassed: true,
    censored: false,
    durationMs: 700000 + i
  }));
  assert.equal(calibrationQualified(records, match).qualified, true);
  assert.equal(calibrationQualified([records[0], records[0], records[0]], match).qualified, false);
  records[1].censored = true;
  records[2].censored = true;
  assert.equal(calibrationQualified(records, match).qualified, false);
});
test('bench argument parser rejects unknown flags and missing values', () => {
  for (const args of [
    ['run', '--allow-provider-traffic', '--plan'],
    ['plan', '--shell', 'bad'],
    ['doctor', '--inventory', '--inventory'],
    ['unknown']
  ])
    assert.throws(() => argumentsFor(args));
  assert.equal(argumentsFor(['doctor', '--inventory']).options.inventory, true);
});
test('public bench commands perform fixture plan/run/report/cleanup without native promotion', async t => {
  const root = temporary(t),
    p = profile(root),
    servers = [];
  // Twenty serial cells include installer and evaluator subprocesses. Give
  // this fixture a setup-inclusive matrix allowance even under full-suite load.
  p.limits.cellWallMs = 10000;
  p.limits.matrixWallMs = 20 * p.limits.cellWallMs + 60000;
  for (const protocol of ['responses', 'messages', 'chat-completions']) {
    const upstream = await fakeProvider({ protocol });
    servers.push(upstream);
    t.after(() => upstream.close());
    p.routes[protocol] = { ...p.routes.approved, baseURL: upstream.baseURL, protocol };
  }
  delete p.routes.approved;
  for (const host of Object.keys(FAKE_VERSIONS))
    p.hosts[host] = {
      executable: fakeExecutable(root, host),
      expectedVersion: FAKE_VERSIONS[host],
      route: host === 'codex' ? 'responses' : host === 'claude' ? 'messages' : 'chat-completions'
    };
  fakeArchive(p.archive);
  const file = path.join(root, 'profile.json'),
    planFile = path.join(root, 'plan.json');
  writeJSON(file, p);
  const output = [];
  const fixtureRepo = path.join(root, 'fixture-build');
  fs.mkdirSync(fixtureRepo);
  fs.writeFileSync(path.join(fixtureRepo, 'package.json'), '{"name":"fixture-build","version":"0.0.0"}');
  const io = { stdout: s => output.push(s), stderr: () => {}, repo: fixtureRepo };
  assert.equal(await main(['tasks', 'prepare', '--profile', file, '--tasks', 'lightweight', '--json'], io), 0);
  assert.equal(
    await main(['plan', '--profile', file, '--hosts', 'all', '--topologies', 'single', '--output', planFile, '--fixture', '--json'], io),
    0
  );
  const plan = JSON.parse(fs.readFileSync(planFile));
  assert.equal(plan.rows.length, 9);
  const old = process.env.BENCH_TEST_UPSTREAM_KEY;
  process.env.BENCH_TEST_UPSTREAM_KEY = 'fixture-upstream';
  t.after(() => {
    if (old === undefined) delete process.env.BENCH_TEST_UPSTREAM_KEY;
    else process.env.BENCH_TEST_UPSTREAM_KEY = old;
  });
  const exit = await main(['run', '--plan', planFile, '--approve', plan.digest, '--allow-provider-traffic', '--json'], io);
  assert.notEqual(exit, 0);
  const result = JSON.parse(output.at(-1));
  assert.equal(JSON.parse(fs.readFileSync(path.join(p.evidenceDirectory, result.runId, 'plan.json'))).fixture, true);
  for (const r of result.results) {
    const planned = plan.sessions.find(s => s.id === r.id);
    assert.equal(r.assessment.timeMs, planned.timeMs);
    assert.deepEqual(r.assessment.requirements, planned.requirements);
    assert.deepEqual(r.assessment.route, { resolvedModel: planned.route.resolvedModel, modelsDev: planned.route.modelsDev });
    assert.equal(Object.hasOwn(r.assessment, 'price'), false);
  }
  assert.equal(result.results.length, 20);
  assert.ok(
    result.results.every(r => r.confined === (process.platform === 'darwin')),
    'loopback fixtures are kernel-confined only where the checked policy exists'
  );
  assert.ok(result.results.every(r => r.level === 'contract-fixture'));
  const failing = ok =>
    JSON.stringify(
      result.results
        .filter(r => !ok(r))
        .map(r => ({
          id: r.id,
          status: r.status,
          errorCode: r.errorCode,
          errorDetail: r.errorDetail,
          failed: (r.assertions ?? []).filter(a => a.outcome === 'failed').map(a => a.id)
        }))
    );
  assert.ok(
    result.results.every(r => r.measurements.cleanup.removed),
    failing(r => r.measurements.cleanup.removed)
  );
  assert.ok(
    result.results.every(r => r.taskSuccess),
    failing(r => r.taskSuccess)
  );
  assert.equal(
    servers.reduce((n, s) => n + s.requests.length, 0),
    20
  );
  assert.notEqual(await main(['report', '--profile', file, '--run', result.runId, '--json'], io), 0);
  const importEnv = environment(path.join(root, 'import-target'));
  const readReport = async verb => {
    const imported = await command(
      process.execPath,
      [
        path.join(REPO, 'bin/hurry-up.mjs'),
        verb,
        '--host',
        'codex',
        '--scope',
        'global',
        '--executable',
        p.hosts.codex.executable,
        '--evidence',
        path.join(p.evidenceDirectory, result.runId, 'report.json'),
        '--json'
      ],
      { cwd: root, env: importEnv, wallMs: 30000 }
    );
    const response = JSON.parse(imported.stdout);
    const value = response.results[0];
    assert.equal(value.loaded, false);
    assert.equal(value.nativeVerified, false);
    assert.ok(value.evidence.sessions.length > 0);
    assert.ok(value.evidence.sessions.every(s => s.reasons.includes('fixture-or-unattested-origin')));
    return { code: imported.code, error: response.error, registered: value.registered };
  };
  const missingStatus = await readReport('status');
  assert.equal(missingStatus.code, 0);
  assert.equal(missingStatus.registered, false);
  const missingVerify = await readReport('verify');
  assert.equal(missingVerify.code, 4);
  assert.equal(missingVerify.error.code, 'integrity');
  assert.equal(missingVerify.registered, false);

  install(
    { host: 'codex', scope: 'global', activation: 'automatic', mode: 'finish', executable: p.hosts.codex.executable },
    { env: importEnv }
  );
  trustCodexHooks(importEnv.CODEX_HOME);
  for (const verb of ['status', 'verify']) {
    const imported = await readReport(verb);
    assert.equal(imported.code, 0, 'public importer must read the actual sanitized bench output');
    assert.equal(imported.registered, true);
  }
  assert.equal(await main(['cleanup', '--profile', file, '--run', result.runId, '--json'], io), 0);
  await assert.rejects(main(['run', '--plan', planFile, '--approve', plan.digest, '--allow-provider-traffic'], io), {
    code: 'APPROVAL_CONSUMED'
  });
});
