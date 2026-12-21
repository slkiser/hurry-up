import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Controller } from '../integrations/common.mjs';
import { contract } from '../integrations/registry.mjs';
import { install, status } from '../installer/lifecycle.mjs';
import { loadEvidence, matchEvidence } from '../installer/evidence.mjs';
import { hash } from '../src/value.mjs';
import { gateway as createGateway } from '../bench/gateway.mjs';
import { initTask, evaluateTask } from '../bench/tasks.mjs';
import { SCENARIOS } from '../bench/continuations.mjs';
import { retainProvenance, correlateProduct, assess, assessmentInputs, summarize } from '../bench/evidence.mjs';
import { trustCodexHooks } from './fixtures/codex-approval.mjs';

// Bench set (maintainer macOS): it drives the bench pipeline (task repositories, gateway, evaluator) end to end. The product
// importer itself is covered in the product set by product-evidence.test.mjs.
// Synthetic gateway and evaluator inputs test the importer, never native behavior.
// Even the deliberate provider-backed label below is an adversarial test fixture.
// Nothing from this file is imported into the completion ledger as native evidence.
function temporary(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acceptance import ü ')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
async function fixture(t, { installationActivation = 'automatic', alias = false, unexpectedFallback = false } = {}) {
  const root = temporary(t);
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const env = Object.fromEntries(
    ['PATH', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT'].filter(k => process.env[k]).map(k => [k, process.env[k]])
  );
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: path.join(home, '.codex'),
    HURRYUP_HOME: path.join(home, 'state'),
    XDG_CONFIG_HOME: path.join(home, 'config'),
    NO_COLOR: '1'
  });
  const script = path.join(root, 'version.cjs');
  fs.writeFileSync(script, "console.log('codex-cli 0.147.0');\n");
  const executable = path.join(root, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  // The extensionless stub can inherit either module type from its temporary directory.
  fs.writeFileSync(
    executable,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(script).href)});\n`,
    { mode: 0o700 }
  );
  const options = { host: 'codex', scope: 'global', activation: installationActivation, mode: 'finish', executable };
  const discovery = () => ({ host: 'codex', version: '0.147.0', available: true, checked: true, contract: contract('codex') });
  const target = install(options, { env, discovery });
  assert.equal(target.loaded, false);
  const disposableHome = path.join(root, 'disposable-home');
  fs.mkdirSync(disposableHome);
  const disposableEnv = {
    ...env,
    HOME: disposableHome,
    USERPROFILE: disposableHome,
    CODEX_HOME: path.join(disposableHome, '.codex'),
    HURRYUP_HOME: path.join(disposableHome, 'state'),
    XDG_CONFIG_HOME: path.join(disposableHome, 'config')
  };
  const disposable = install(options, { env: disposableEnv, discovery });
  assert.notEqual(disposable.installationId, target.installationId);
  assert.equal(disposable.productConfigHash, target.productConfigHash);
  const directory = path.join(disposableEnv.HURRYUP_HOME, 'installations', disposable.installationId);
  const config = JSON.parse(fs.readFileSync(path.join(directory, 'installation.json'), 'utf8'));
  const startedAt = Date.now();
  let elapsed = 0;
  const controller = new Controller(config, {
    now: () => ({ wall: startedAt + elapsed, mono: 1000 + elapsed, boot: 'import-fixture' }),
    fetcher: async () => assert.fail('No network in importer acceptance')
  });
  const binding = controller.receive('root-fixture', 'turn-fixture', 'HURRY UP 1m nudge\nRepair parser.');
  assert.deepEqual(controller.runtime.read(binding.root).intent.limits, { timeMs: 60000 }, 'read at receipt; no control call');
  assert.equal(controller.runtime.read(binding.root).intent.mode, 'finish');
  elapsed = 10;
  controller.finish(binding, 'end');
  const product = fs.readFileSync(path.join(config.runtimeDirectory, 'observations.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const activation = product.find(p => p.kind === 'activation');
  const route = {
    protocol: 'responses',
    model: alias ? 'fixture-alias' : 'fixture-model',
    resolvedModel: 'fixture-model',
    modelsDev: { provider: 'fixture-provider', model: 'fixture-model' },
    baseURL: 'http://127.0.0.1:1/v1'
  };
  let upstreamCalls = 0;
  const gate = await createGateway({
    route,
    nativeHost: 'codex',
    secret: 'test-only',
    limits: {
      concurrency: 1,
      requestsPerCell: 1,
      maxRequestBytes: 65536,
      maxResponseBytes: 65536,
      maxOutputTokens: 100,
      streamWallMs: 3000
    },
    fetchImpl: async () => {
      upstreamCalls++;
      return new Response(
        JSON.stringify({
          id: 'response-fixture',
          model: unexpectedFallback ? 'unexpected-model' : route.resolvedModel,
          output: [],
          usage: { input_tokens: 1, output_tokens: 1 }
        }),
        { headers: { 'content-type': 'application/json' } }
      );
    }
  });
  let gateway;
  try {
    const response = await fetch(gate.baseURL + '/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + gate.key, 'thread-id': 'root-fixture' },
      body: JSON.stringify({ model: route.model, input: 'test-only request', max_output_tokens: 10 })
    });
    assert.equal(response.status, unexpectedFallback ? 502 : 200);
    await response.arrayBuffer();
    assert.equal(upstreamCalls, 1);
    gateway = structuredClone(gate.observed);
  } finally {
    await gate.close();
  }
  assert.equal(gateway.find(g => g.kind === 'request').participant, activation.participant);
  const session = {
    route,
    id: 'acceptance-single-1',
    host: 'codex',
    cliVersion: '0.147.0',
    topology: 'single',
    arm: 'product',
    activation: 'automatic',
    mode: 'finish',
    constraint: 'time',
    caseName: 'under',
    scenario: 'baseline',
    scope: 'global',
    task: 'lightweight',
    timeMs: 60000,
    requirements: []
  };
  const cleanup = { removed: true, processesStopped: true, listenersClosed: true };
  // Use a checked candidate diff, not preparation's function-only reference result.
  const workspace = path.join(root, 'task'),
    store = path.join(root, 'task-store');
  await initTask(workspace, 'lightweight', env, store);
  fs.writeFileSync(
    path.join(workspace, 'ranges.mjs'),
    'export function mergeRanges(ranges){const sorted=ranges.map(r=>r.slice()).sort((a,b)=>a[0]-b[0]);const result=[];for(const range of sorted){const last=result.at(-1);if(last&&range[0]<=last[1])last[1]=Math.max(last[1],range[1]);else result.push(range);}return result;}\n'
  );
  const taskResult = await evaluateTask('lightweight', workspace, store, env);
  assert.equal(taskResult.passed, true);
  const events = correlateProduct(product, gateway, session, { ...config, processExited: true });
  const evaluated = assess(session, {
    registered: true,
    loaded: true,
    events,
    gatewayEvents: gateway,
    taskResult,
    processResult: { code: 0, durationMs: 10, watchdog: false },
    cleanup,
    level: 'provider-backed'
  });
  const plan = {
    digest: hash('synthetic-plan'),
    buildHash: hash('synthetic-build'),
    archiveHash: hash('synthetic-archive'),
    platform: { os: process.platform, arch: process.arch, node: process.versions.node },
    fixture: false,
    rows: [{ host: 'codex', topology: 'single', selected: true, sessions: [session.id] }]
  };
  const proof = {
    version: 1,
    planDigest: plan.digest,
    sessionId: session.id,
    ...retainProvenance({ observations: product, events, gatewayEvents: gateway })
  };
  const { route: _privateRoute, ...publicSession } = session;
  const result = {
    ...publicSession,
    ...evaluated,
    status: 'passed',
    buildHash: plan.buildHash,
    archiveHash: plan.archiveHash,
    platform: plan.platform,
    configHash: hash('synthetic-config'),
    productBuildHash: target.productBuildHash,
    productConfigHash: target.productConfigHash,
    resolvedModelHash: hash(route.resolvedModel),
    requestedModelHash: hash(route.model),
    routeFingerprint: hash(route),
    level: 'provider-backed',
    startedAt,
    cleanStart: true,
    watchdog: false,
    errorCode: null,
    assessment: assessmentInputs(session),
    provenance: { file: session.id + '.observations.json', sha256: hash(JSON.stringify(proof)) }
  };
  const report = summarize(plan, [result]);
  const bundle = evidence(root, { target, proof, plan, result, report });
  const { file, write } = bundle;
  const cli = command => {
    write();
    return spawnSync(
      process.execPath,
      ['bin/hurry-up.mjs', command, '--host', 'codex', '--scope', 'global', '--executable', executable, '--evidence', file, '--json'],
      { env, cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 }
    );
  };
  return { ...bundle, product, cli, options, env, discovery };
}

function evidence(root, { target, proof, plan, result, report }) {
  const file = path.join(root, 'report.json');
  assert.equal(report.results[0], result);
  const write = () => {
    result.provenance.sha256 = hash(JSON.stringify(proof));
    fs.writeFileSync(path.join(root, 'plan.json'), JSON.stringify(plan));
    fs.writeFileSync(path.join(root, result.id + '.observations.json'), JSON.stringify(proof));
    fs.writeFileSync(file, JSON.stringify(report));
  };
  const match = () => {
    write();
    return matchEvidence(loadEvidence(file), target);
  };
  return { root, target, proof, plan, result, report, file, write, match };
}

for (const [installationActivation, alias] of [
  ['automatic', false],
  ['both', false],
  ['both', true]
])
  test(`ACC-import: retained producer JSON with ${installationActivation} registration and ${alias ? 'requested alias' : 'direct model'} imports without marking local installation loaded`, async t => {
    const f = await fixture(t, { installationActivation, alias });
    assert.ok(f.product.every(p => p.productBuildHash === f.target.productBuildHash));
    assert.ok(
      f.proof.product.every(p => p.productBuildHash === f.target.productBuildHash),
      'bench must retain portable product identity'
    );
    const matched = f.match();
    assert.deepEqual(matched.sessions[0].reasons, []);
    assert.equal(matched.nativeVerified, true, 'positive test-only fixture exercises all importer joins');
    assert.equal(matched.localLoadVerified, false);
    trustCodexHooks(f.env.CODEX_HOME);
    for (const command of ['status', 'verify']) {
      const p = f.cli(command);
      assert.equal(p.status, 0, 'status/verify must accept the sanitized report schema');
      const r = JSON.parse(p.stdout).results[0];
      assert.equal(r.registered, true);
      assert.equal(r.approvals[0].state, 'approved (awaiting first use)');
      assert.equal(r.loaded, false);
      assert.equal(r.evidence.localLoadVerified, false);
      assert.equal(r.nativeVerified, true);
    }
    assert.equal(status(f.options, { env: f.env, discovery: f.discovery }).loaded, false);
  });

test('ACC-import: matching evidence cannot substitute for local Codex hook approval', async t => {
  const f = await fixture(t);
  for (const command of ['status', 'verify']) {
    const p = f.cli(command);
    assert.equal(p.status, command === 'verify' ? 4 : 0);
    const response = JSON.parse(p.stdout);
    if (command === 'verify') assert.equal(response.error.code, 'integrity');
    const r = response.results[0];
    assert.equal(r.registered, true);
    assert.equal(r.approvals[0].state, 'approval required (0/7)');
    assert.equal(r.loaded, false);
    assert.equal(r.evidence.localLoadVerified, false);
    assert.equal(r.nativeVerified, true);
  }
});

test('ACC-import: every published bench scenario remains readable without promoting fixtures', async t => {
  const f = await fixture(t);
  f.plan.fixture = true;
  for (const scenario of SCENARIOS) {
    f.result.scenario = scenario;
    const imported = f.match();
    assert.equal(imported.sessions[0].scenario, scenario);
    assert.equal(imported.nativeVerified, false, scenario);
  }
});

test('ACC-import: actual gateway rejects an unexpected fallback and retained JSON cannot certify it', async t => {
  const f = await fixture(t, { installationActivation: 'both', alias: true, unexpectedFallback: true });
  assert.ok(f.proof.gateway.some(g => g.kind === 'guard-rejection' && g.code === 'MODEL_FALLBACK'));
  assert.equal(f.match().nativeVerified, false);
});

// Only negative cases share a producer run. Freeze the data graph and clone it in one pass so report.results[0]
// and result stay the very same object inside each copy. No installation, file or closure is reused by a mutation.
function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) freeze(item);
  }
  return value;
}
let baseline;
async function mutationFixture(t) {
  baseline ??= fixture(t).then(({ target, proof, plan, result, report, match }) => {
    const verified = match();
    assert.deepEqual(verified.sessions[0].reasons, []);
    assert.equal(verified.nativeVerified, true);
    return freeze({ target, proof, plan, result, report });
  });
  const copy = evidence(temporary(t), structuredClone(await baseline));
  assert.equal(copy.match().nativeVerified, true, 'each copy must certify before mutation');
  return copy;
}

const mutations = {
  'fixture origin': f => {
    f.plan.fixture = true;
  },
  'deterministic result': f => {
    f.result.level = 'deterministic';
  },
  'contract-fixture result': f => {
    f.result.level = 'contract-fixture';
  },
  'mixed simulated observation': f => {
    f.proof.product[0].simulated = true;
  },
  'missing origin': f => {
    delete f.plan.fixture;
  },
  'wrong host version': f => {
    f.result.cliVersion = '0.0.1';
  },
  'wrong OS': f => {
    f.result.platform = { ...f.result.platform, os: 'wrong-os' };
  },
  'wrong Node': f => {
    f.result.platform = { ...f.result.platform, node: '0.0.1' };
  },
  'wrong architecture': f => {
    f.result.platform = { ...f.result.platform, arch: 'wrong-arch' };
  },
  'stale product build': f => {
    f.result.productBuildHash = hash('wrong-build');
  },
  'stale installed build': f => {
    f.target.installedBuildHash = hash('wrong-installed-build');
  },
  'changed configuration': f => {
    f.result.productConfigHash = hash('wrong-config');
  },
  'changed archive': f => {
    f.result.archiveHash = hash('wrong-archive');
  },
  'changed driver build': f => {
    f.result.buildHash = hash('wrong-driver');
  },
  'old observation': f => {
    f.result.startedAt -= 31 * 86400000;
  },
  'future observation': f => {
    f.result.startedAt += 86400000;
  },
  'missing product provenance': f => {
    f.proof.product = [];
  },
  'unattributed request': f => {
    delete f.proof.gateway[0].participant;
  },
  'untrusted request': f => {
    f.proof.gateway[0].trusted = false;
  },
  'fixture-only binding source': f => {
    f.proof.gateway[0].bindingSource = 'acceptance-only-fixture';
  },
  'missing request fingerprint': f => {
    delete f.proof.gateway[0].requestHash;
  },
  'unexpected request model': f => {
    f.proof.gateway[0].modelHash = hash('different-model');
  },
  'unexpected served model': f => {
    f.proof.gateway.find(g => g.kind === 'resolved-model').modelHash = hash('unexpected-fallback');
  },
  'missing served identity': f => {
    f.proof.gateway = f.proof.gateway
      .filter(g => g.kind !== 'resolved-model')
      .map(g => (g.kind === 'usage' ? { ...g, modelHash: null } : g));
  },
  'changed requested-model identity': f => {
    f.result.requestedModelHash = hash('different-request');
  },
  'forged activation summary': f => {
    f.proof.product = f.proof.product.filter(p => p.kind !== 'activation');
    f.proof.normalized.push({ kind: 'activation', passed: true, trusted: true });
  },
  'missing reported assertions': f => {
    f.result.assertions = [];
  },
  'skipped task assertion': f => {
    f.result.assertions.find(a => a.id === 'task-tests').facts.results[0].passed = false;
  },
  'reported success without cleanup': f => {
    f.result.measurements.cleanup.removed = false;
  },
  'watchdog intervention': f => {
    f.result.watchdog = true;
  }
};
for (const [name, mutate] of Object.entries(mutations))
  test(`ACC-import: ${name} cannot certify sanitized evidence`, async t => {
    const f = await mutationFixture(t);
    mutate(f);
    assert.equal(f.match().nativeVerified, false);
  });

for (const unsafe of ['traversal', 'symlink', 'bytes', 'plan', 'private'])
  test(`ACC-import: ${unsafe} provenance is rejected without publishing content`, async t => {
    const f = await mutationFixture(t);
    f.write();
    const proofFile = path.join(f.root, f.result.provenance.file);
    if (unsafe === 'traversal') {
      f.result.provenance.file = '../escaped.json';
      fs.writeFileSync(f.file, JSON.stringify(f.report));
    }
    if (unsafe === 'symlink') {
      const moved = path.join(f.root, 'moved.json');
      fs.renameSync(proofFile, moved);
      fs.symlinkSync(moved, proofFile);
    }
    if (unsafe === 'bytes') fs.appendFileSync(proofFile, '\n');
    if (unsafe === 'plan') {
      f.proof.planDigest = hash('wrong-plan');
      f.write();
    }
    if (unsafe === 'private') {
      f.result.stdout = 'private diagnostic fixture';
      f.write();
    }
    assert.throws(
      () => loadEvidence(f.file),
      e => ['path', 'evidence-format', 'evidence-private', 'evidence-integrity'].includes(e.code)
    );
  });
