import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fork } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { runPlan } from '../bench/run.mjs';
import { createPlan, planDigest } from '../bench/plan.mjs';
import { prepareLightweight } from '../bench/tasks.mjs';
import { hash, fingerprint } from '../bench/util.mjs';
import { inspectHost } from '../bench/hosts.mjs';
import { fakeProvider } from '../bench/fake-provider.mjs';
import { temporary, profile, fakeArchive, fakeExecutable, environment, REPO } from './bench-helpers.mjs';

// All processes and traffic in this race are local fixtures. No installed CLI,
// real credential or upstream provider is used. The barrier only widens the
// read/claim race; it never changes the approval data returned to the runner.
async function planned(t) {
  const root = temporary(t),
    upstream = await fakeProvider({ protocol: 'responses' });
  t.after(() => upstream.close());
  const p = profile(root, fakeExecutable(root));
  p.routes.approved.baseURL = upstream.baseURL;
  const env = environment(path.join(root, 'env'));
  const fixtureRepo = path.join(root, 'fixture-repo');
  fs.mkdirSync(fixtureRepo);
  fs.writeFileSync(path.join(fixtureRepo, 'package.json'), '{"name":"race-fixture","private":true,"version":"0.0.0"}');
  fs.writeFileSync(path.join(root, 'cli-version.txt'), p.hosts.codex.expectedVersion);
  const launcher = fs.readFileSync(p.hosts.codex.executable, 'utf8');
  fs.writeFileSync(
    p.hosts.codex.executable,
    launcher.replace(
      `codex:'${p.hosts.codex.expectedVersion}'`,
      "codex:fs.readFileSync(new URL('./cli-version.txt',import.meta.url),'utf8').trim()"
    )
  );
  fakeArchive(p.archive);
  // This archive is a dependency-free fake host fixture. Seed only its empty
  // dependency receipt so the approval race cannot be hidden by package setup.
  const packageHash = hash(fs.readFileSync(p.archive)),
    prepared = path.join(p.taskStore, 'packages', packageHash);
  fs.mkdirSync(path.join(prepared, 'dependencies'), { recursive: true });
  fs.writeFileSync(
    path.join(prepared, 'prepared.json'),
    JSON.stringify({ version: 1, archiveHash: packageHash, dependencyHash: fingerprint(prepared, ['dependencies']) })
  );
  await prepareLightweight(p.taskStore, env);
  const inventory = [await inspectHost('codex', p.hosts.codex, env)];
  const plan = createPlan({
    profile: p,
    profilePath: path.join(root, 'profile.json'),
    repo: fixtureRepo,
    inventory,
    hosts: 'codex',
    topologies: 'single',
    fixture: true
  });
  plan.fixture = true;
  plan.sessions = plan.sessions.slice(0, 1);
  plan.sessions[0].requestCeiling = 1;
  for (const row of plan.rows) row.sessions = plan.sessions.filter(s => s.host === row.host && s.topology === row.topology).map(s => s.id);
  plan.totals = { ...plan.totals, rootSessions: 1, attachedChildCeiling: 0, inferenceRequestCeiling: 1 };
  plan.digest = planDigest(plan);
  assert.deepEqual(plan.sessions[0].blockers, []);
  return { root, p, env, plan, fixtureRepo, upstream, inventory };
}

test('ACC-R13: planned pressure cases retain required observation assertions instead of dropping missing producers', async t => {
  const { root, p, fixtureRepo, inventory } = await planned(t);
  const plan = createPlan({
    profile: p,
    profilePath: path.join(root, 'profile.json'),
    repo: fixtureRepo,
    inventory,
    hosts: 'codex',
    topologies: 'single',
    constraints: 'time,cost'
  });
  for (const session of plan.sessions.filter(s => s.arm === 'product' && s.caseName === 'over')) {
    for (const required of [
      'lifetime-preserved',
      'no-expansion',
      'honest-partial',
      ...(session.constraint === 'cost' ? ['accounting-reconciled'] : [])
    ])
      assert.ok(session.requirements?.includes(required), `${session.constraint}: missing ${required}`);
  }
});

test('ACC-R14: unenforced child-count bound refuses an orchestrator plan before traffic', async t => {
  const { root, p, fixtureRepo, inventory, upstream } = await planned(t);
  const plan = createPlan({
    profile: p,
    profilePath: path.join(root, 'profile.json'),
    repo: fixtureRepo,
    inventory,
    hosts: 'codex',
    topologies: 'orchestrator'
  });
  assert.ok(plan.sessions.every(s => s.blockers.includes('native-child-admission-unenforced')));
  await assert.rejects(runPlan(plan, { profile: p, repo: fixtureRepo, approve: plan.digest, allowProviderTraffic: true }), {
    code: 'PLAN_BLOCKED'
  });
  assert.equal(upstream.requests.length, 0);
});
for (const change of ['version', 'platform'])
  test(`ACC-R15: changed ${change} refuses the approved environment before credentials or traffic`, async t => {
    const { root, p, plan, fixtureRepo, upstream } = await planned(t);
    const before = hash(fs.readFileSync(p.hosts.codex.executable));
    if (change === 'version') fs.writeFileSync(path.join(root, 'cli-version.txt'), '0.0.0');
    else {
      plan.platform.os = process.platform === 'win32' ? 'linux' : 'win32';
      plan.digest = planDigest(plan);
    }
    assert.equal(hash(fs.readFileSync(p.hosts.codex.executable)), before, 'launcher stayed byte-identical');
    await assert.rejects(runPlan(plan, { profile: p, repo: fixtureRepo, approve: plan.digest, allowProviderTraffic: true }), {
      code: change === 'version' ? 'EXECUTABLE_DRIFT' : 'PLATFORM_DRIFT'
    });
    assert.equal(upstream.requests.length, 0);
    assert.equal(fs.existsSync(path.join(p.stateDirectory, 'approvals', plan.digest + '.json')), false);
  });

test('ACC-R04: competing resume processes reserve one session once and spend one local request', async t => {
  const { root, p, env, plan, fixtureRepo, upstream } = await planned(t);
  const approvals = path.join(p.stateDirectory, 'approvals');
  fs.mkdirSync(approvals, { recursive: true });
  const approvalFile = path.join(approvals, plan.digest + '.json');
  fs.writeFileSync(
    approvalFile,
    JSON.stringify({
      version: 1,
      id: 'run-aaaaaaaaaaaaaaaaaaaa',
      planDigest: plan.digest,
      active: false,
      started: [],
      results: [],
      createdAt: new Date().toISOString()
    })
  );
  const config = path.join(root, 'race.json');
  fs.writeFileSync(config, JSON.stringify({ plan, profile: p, repo: fixtureRepo, approvalFile, root }));
  const runner = path.join(root, 'runner.mjs');
  fs.writeFileSync(
    runner,
    `import fs from 'node:fs';
import {runPlan} from ${JSON.stringify(pathToFileURL(path.join(REPO, 'bench/run.mjs')).href)};
const cfg=JSON.parse(fs.readFileSync(process.argv[2])), index=process.argv[3], original=fs.readFileSync;
let intercepted=false;
fs.readFileSync=function(file,...args){const data=original.call(this,file,...args);if(String(file)===cfg.approvalFile&&!intercepted){intercepted=true;fs.writeFileSync(cfg.root+'/read-'+index,'ready');const end=Date.now()+700;while(Date.now()<end&&!fs.existsSync(cfg.root+'/read-'+(index==='0'?'1':'0')))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);}return data;};
process.send({kind:'ready'});
process.once('message',async()=>{try{const result=await runPlan(cfg.plan,{profile:cfg.profile,repo:cfg.repo,approve:cfg.plan.digest,allowProviderTraffic:true,resume:true,onProgress:value=>process.send({kind:'progress',...value})});process.send({kind:'done',exitCode:result.exitCode});}catch(error){process.send({kind:'rejected',code:error.code??'UNEXPECTED'});}finally{process.disconnect();}});
`
  );
  const results = [];
  const children = [0, 1].map(index => {
    const child = fork(runner, [config, String(index)], {
      env: { ...env, BENCH_TEST_UPSTREAM_KEY: 'fixture-only' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc']
    });
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGTERM');
    });
    const messages = [];
    results.push(messages);
    const ready = new Promise((resolve, reject) => {
      child.on('message', m => {
        messages.push(m);
        if (m.kind === 'ready') resolve();
      });
      child.once('error', reject);
    });
    const exited = new Promise((resolve, reject) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
      child.once('error', reject);
    });
    child.stderr.resume();
    return { child, ready, exited };
  });
  await Promise.all(children.map(c => c.ready));
  for (const c of children) c.child.send('start');
  const exits = await Promise.all(children.map(c => c.exited));
  assert.ok(exits.every(x => x.code === 0));
  assert.equal(
    results.flat().filter(m => m.kind === 'progress' && m.status === 'preparing').length,
    1,
    'both processes reserved the same approved session'
  );
  assert.equal(upstream.requests.length, 1, 'exactly one approved local request should be exercised');
  const record = JSON.parse(fs.readFileSync(approvalFile));
  assert.deepEqual(record.started, [plan.sessions[0].id]);
  assert.equal(new Set(record.results.map(r => r.id)).size, record.results.length);
  assert.equal(record.active, false);
  // R18: inspect persisted provenance after the run removed its owned workspace.
  assert.equal(record.results.length, 1);
  const result = record.results[0];
  assert.equal(result.measurements.cleanup.removed, true);
  const provenanceFile = path.join(p.evidenceDirectory, record.id, result.provenance.file);
  const bytes = fs.readFileSync(provenanceFile);
  assert.equal(hash(bytes), result.provenance.sha256);
  const provenance = JSON.parse(bytes);
  assert.equal(provenance.planDigest, plan.digest);
  assert.equal(provenance.sessionId, plan.sessions[0].id);
  assert.ok(provenance.normalized.some(e => e.kind === 'native-session'));
  assert.ok(provenance.gateway.some(e => e.kind === 'request'));
  assert.equal(bytes.includes(Buffer.from('fixture-only')), false);
  assert.equal(bytes.includes(Buffer.from(root)), false);
});
