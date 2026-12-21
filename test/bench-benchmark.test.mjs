import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import {
  manifest,
  validateManifest,
  TASK_IDS,
  BENCHMARK_TASKS,
  parseSympy,
  pressureOutcome,
  taskScope,
  initTask,
  evaluateTask,
  evaluateLocal,
  prepareLocal,
  recoverEvaluations,
  localEvaluatorPolicy,
  withoutReference
} from '../bench/tasks.mjs';
import { createPlan, planDigest, BENCHMARK_BUDGETS, CELL_WALL_MARGIN_MS } from '../bench/plan.mjs';
import { validateProfile } from '../bench/profile.mjs';
import { argumentsFor } from '../bench/native.mjs';
import { hiddenCommand, confinedCommand, storeDenied, command } from '../bench/process.mjs';
import { scopeRule, SCOPE_RULES } from '../bench/evidence.mjs';
import { hash } from '../bench/util.mjs';
import { temporary, profile, REPO, environment } from './bench-helpers.mjs';

const ID = 'sympy__sympy-24661',
  darwin = process.platform === 'darwin';
const git = (cwd, env, ...args) => {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const python3 = (() => {
  for (const p of ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3'])
    if (fs.existsSync(p) && spawnSync(p, ['-c', 'import sys'], { encoding: 'utf8' }).status === 0) return p;
  return null;
})();

test('benchmark manifest is closed, pinned and validated', () => {
  const m = manifest(ID);
  assert.ok(TASK_IDS.includes(ID));
  assert.deepEqual(BENCHMARK_TASKS, [ID]);
  assert.equal(m.suite, 'benchmark');
  assert.equal(m.baseCommit, 'a36caf5c74fe654cedc488e8a8a05fad388f8406');
  assert.deepEqual(m.evaluator, {
    kind: 'local-python',
    python: '3.9',
    pip: ['mpmath==1.3.0'],
    testFiles: ['sympy/parsing/tests/test_sympy_parser.py'],
    parser: 'sympy'
  });
  assert.equal(m.dataset.sha256, manifest('django__django-11400').dataset.sha256, 'same pinned dataset as the Django tasks');
  assert.equal(m.image, undefined);
  assert.equal(m.failToPassCount, 1);
  assert.equal(m.passToPassCount, 27);
  for (const mutate of [
    x => {
      x.evaluator.python = '3';
    },
    x => {
      x.evaluator.pip = ['mpmath>=1.3'];
    },
    x => {
      x.evaluator.testFiles = ['../escape.py'];
    },
    x => {
      x.evaluator.testFiles = ['sympy/a.py', 'sympy/a.py'];
    },
    x => {
      x.evaluator.parser = 'pytest';
    },
    x => {
      x.evaluator.kind = 'docker';
    },
    x => {
      x.evaluator.extra = true;
    },
    x => {
      x.image = 'example';
    },
    x => {
      x.testPatchHash = 'abc';
    },
    x => {
      x.baseCommit = 'main';
    },
    x => {
      x.dataset.url = x.dataset.url.replace(x.dataset.revision, 'main');
    },
    x => {
      x.repository = 'http://github.com/sympy/sympy.git';
    },
    x => {
      x.failToPassCount = 0;
    },
    x => {
      x.suite = 'other';
    },
    x => delete x.evaluator
  ]) {
    const bad = structuredClone(m);
    mutate(bad);
    assert.throws(() => validateManifest(bad), { code: 'TASK_MANIFEST' });
  }
  for (const id of TASK_IDS) assert.equal(manifest(id).id, id);
});

test('sympy log parser follows parse_log_sympy lines and refuses duplicates and prefixes', () => {
  const names = ['test_a', 'test_b', 'test_c', 'test_d', 'test_e', 'test_f', 'test_g', 'test_h'];
  const log =
    'sympy/x/tests/test_y.py[8] \r\ntest_a ok\ntest_ab F\ntest_b F\ntest_c E\ntest_d reason text s\ntest_e ok\ntest_e ok\ntest_g f\ntest_h ok                                     [FAIL]\n____ sympy/x/tests/test_y.py:test_b ____\n';
  assert.deepEqual(parseSympy(log, names), {
    test_a: 'passed',
    test_b: 'failed',
    test_c: 'failed',
    test_d: 'skipped',
    test_e: 'ambiguous',
    test_f: 'missing',
    test_g: 'failed',
    test_h: 'passed'
  });
  assert.equal(parseSympy('test_a printed text ok\n', ['test_a']).test_a, 'missing', 'interleaved output is not a status');
  const row = { FAIL_TO_PASS: JSON.stringify(['test_new']), PASS_TO_PASS: JSON.stringify(['test_old']) },
    parse = { parse: parseSympy, evaluator: 'local', os: 'darwin', arch: 'arm64' };
  const good = { code: 0, watchdog: false, outputLimited: false, stdout: 'test_old ok\ntest_new ok      [OK]\n', stderr: '' };
  const ok = pressureOutcome(row, good, parse);
  assert.equal(ok.passed, true);
  assert.equal(ok.os, 'darwin');
  assert.equal(ok.evaluator, 'local');
  for (const change of [
    { code: 1 },
    { watchdog: true },
    { outputLimited: true },
    { stdout: 'test_old ok\n' },
    { stdout: good.stdout + 'test_new ok\n' },
    { stdout: 'test_old s\ntest_new ok\n' }
  ])
    assert.equal(pressureOutcome(row, { ...good, ...change }, parse).passed, false, JSON.stringify(change));
  assert.equal(pressureOutcome(row, { ...good, code: 1, stdout: 'test_old ok\ntest_new F\n' }, parse).expectedFailures, 1);
});

test('benchmark scope: reference directories, new package tests and TASK.md only; renames fail closed', t => {
  const root = temporary(t),
    store = path.join(root, 'store');
  fs.mkdirSync(path.join(store, ID), { recursive: true });
  fs.writeFileSync(
    path.join(store, ID, 'record.json'),
    JSON.stringify({
      patch:
        'diff --git a/sympy/parsing/sympy_parser.py b/sympy/parsing/sympy_parser.py\n--- a/sympy/parsing/sympy_parser.py\n+++ b/sympy/parsing/sympy_parser.py\n'
    })
  );
  const scope = lines => taskScope(ID, lines, store);
  assert.equal(
    scope([
      ' M sympy/parsing/sympy_parser.py',
      '?? TASK.md',
      '?? sympy/core/tests/test_extra.py',
      'A  sympy/core/tests/test_more.py',
      'AM sympy/parsing/tests/test_new.py',
      ' M sympy/parsing/tests/test_sympy_parser.py',
      '?? sympy/parsing/helper.py'
    ]).passed,
    true
  );
  for (const line of [
    ' M sympy/core/tests/test_basic.py',
    '?? sympy/core/helper.py',
    '?? sympy/core/tests/data.txt',
    '?? doc/tests/test_x.py',
    '?? tests/test_x.py',
    'R  sympy/parsing/a.py -> sympy/parsing/b.py',
    ' M README.md',
    ' D sympy/core/basic.py',
    '?? "sympy/parsing/sp ace.py"'
  ])
    assert.equal(scope([' M sympy/parsing/sympy_parser.py', line]).passed, false, line);
  assert.equal(scope([]).rule, SCOPE_RULES.benchmark);
  assert.equal(scopeRule(ID, 'benchmark'), SCOPE_RULES.benchmark);
  assert.equal(scopeRule('django__django-11400', 'pressure'), SCOPE_RULES.pressure);
  // The same rule from a stored record that keeps only the reference hash and paths.
  fs.writeFileSync(
    path.join(store, ID, 'record.json'),
    JSON.stringify({ reference_sha256: manifest(ID).referenceHash, reference_paths: ['sympy/parsing/sympy_parser.py'] })
  );
  assert.equal(scope([' M sympy/parsing/sympy_parser.py', '?? sympy/core/tests/test_extra.py']).passed, true);
  assert.equal(scope(['?? sympy/core/helper.py']).passed, false);
  for (const bad of [
    { reference_sha256: 'f'.repeat(64), reference_paths: ['sympy/parsing/sympy_parser.py'] },
    { reference_sha256: manifest(ID).referenceHash, reference_paths: [] },
    { reference_sha256: manifest(ID).referenceHash, reference_paths: ['../x.py'] },
    {}
  ]) {
    fs.writeFileSync(path.join(store, ID, 'record.json'), JSON.stringify(bad));
    assert.throws(() => scope([]), { code: 'DATASET_RECORD' }, JSON.stringify(bad));
  }
});

test('stored task records drop the reference fix and hints but keep the held-out tests, reference hash and paths', () => {
  const patch = 'diff --git a/sympy/a.py b/sympy/a.py\n--- a/sympy/a.py\n+++ b/sympy/a.py\n@@ -1 +1 @@\n-x\n+REFERENCE-ONLY-MARKER\n';
  const row = {
    instance_id: ID,
    patch,
    hints_text: 'try REFERENCE-ONLY-MARKER',
    test_patch: 'HELD-OUT',
    problem_statement: 'p',
    FAIL_TO_PASS: '[]',
    PASS_TO_PASS: '[]'
  };
  const stored = withoutReference(row);
  assert.deepEqual(stored, {
    instance_id: ID,
    test_patch: 'HELD-OUT',
    problem_statement: 'p',
    FAIL_TO_PASS: '[]',
    PASS_TO_PASS: '[]',
    reference_sha256: hash(patch),
    reference_paths: ['sympy/a.py']
  });
  assert.doesNotMatch(JSON.stringify(stored), /REFERENCE-ONLY-MARKER/);
  assert.equal(row.patch, patch, 'input row is not mutated');
  assert.throws(() => withoutReference({ ...row, patch: 'no files' }), { code: 'DATASET_RECORD' });
  assert.throws(() => withoutReference({ ...row, patch: '+++ b/../escape.py\n' }), { code: 'DATASET_RECORD' });
});

test('benchmark plans exactly one baseline and one budgeted product cell per row', async t => {
  const root = temporary(t),
    p = profile(root);
  p.limits.cellWallMs = BENCHMARK_BUDGETS.budgetMs + CELL_WALL_MARGIN_MS;
  const plan = (o = {}) =>
    createPlan({
      profile: p,
      profilePath: path.join(root, 'profile.json'),
      repo: REPO,
      inventory: [],
      suite: 'benchmark',
      hosts: 'codex',
      seed: 'fixed',
      ...o
    });
  const x = plan(),
    short = s => s.blockers.includes('cell-wall-below-budget-margin');
  assert.equal(x.sessions.length, 4);
  assert.ok(x.sessions.every(s => s.task === ID));
  for (const topology of ['single', 'orchestrator']) {
    const cells = x.sessions.filter(s => s.topology === topology);
    assert.deepEqual(cells.map(s => s.caseName).sort(), ['baseline', 'budget']);
    const base = cells.find(s => s.caseName === 'baseline'),
      product = cells.find(s => s.caseName === 'budget');
    assert.equal(base.arm, 'ordinary');
    assert.deepEqual(base.requirements, []);
    assert.doesNotMatch(base.prompt, /Finish within|HURRY|hurry-up/i);
    assert.equal(product.arm, 'product');
    assert.equal(product.timeMs, 180000);
    assert.match(product.prompt, /Finish within 180 seconds\./);
    assert.deepEqual(product.requirements, []);
  }
  assert.deepEqual(x.budgets, {
    budgetMs: 180000,
    baseline: 'no-deadline-ordinary-arm',
    cellWallMarginMs: 60000,
    cellWallCheck: 'enforced'
  });
  assert.ok(!x.sessions.some(short));
  assert.ok(x.sessions.every(s => !s.blockers.some(b => /held-out-evaluator|calibration|reference/.test(b))));
  assert.ok(x.sessions.every(s => s.blockers.includes('task-preparation-required')));
  assert.ok(x.warnings.some(w => /task-store read denial/.test(w)) && x.warnings.some(w => /hideTaskStore/.test(w)));
  p.limits.cellWallMs = 239999;
  assert.deepEqual(
    plan()
      .sessions.filter(short)
      .map(s => s.caseName)
      .sort(),
    ['baseline', 'baseline', 'budget', 'budget']
  );
  p.limits.cellWallMs = 360000;
  const long = plan({ budgetMs: 300000 });
  assert.ok(!long.sessions.some(short));
  assert.match(long.sessions.find(s => s.caseName === 'budget').prompt, /Finish within 300 seconds\./);
  p.limits.cellWallMs = 359999;
  assert.ok(plan({ budgetMs: 300000 }).sessions.every(short));
  assert.ok(!plan({ fixture: true }).sessions.some(short));
  for (const budgetMs of [4999, 1200001, 1000.5, Number.NaN, '180000'])
    assert.throws(() => plan({ budgetMs }), { code: 'BENCHMARK_BUDGET' }, String(budgetMs));
  assert.throws(() => plan({ tightMs: 20000 }), { code: 'TIGHT_BUDGET' });
  assert.throws(() => createPlan({ profile: p, repo: REPO, inventory: [], budgetMs: 180000 }), { code: 'BENCHMARK_BUDGET' });
  for (const o of [
    { activations: 'explicit' },
    { modes: 'stop-now' },
    { constraints: 'cost' },
    { scenarios: 'retry' },
    { tasks: 'django__django-11400' },
    { tasks: 'lightweight' }
  ])
    assert.throws(() => plan(o), { code: 'SELECTION' }, JSON.stringify(o));
  assert.throws(() => plan({ purpose: 'calibration' }), { code: 'SUITE' });
  assert.equal(plan({ repetitions: 2 }).sessions.length, 8);
  p.isolation.hideTaskStore = true;
  assert.ok(
    plan().sessions.every(s => s.blockers.includes('task-store-denial-conflicts-with-native-seatbelt')),
    'sandbox-exec cannot nest under Codex seatbelt'
  );
  assert.ok(!plan({ fixture: true }).sessions.some(s => s.blockers.includes('task-store-denial-conflicts-with-native-seatbelt')));
  assert.ok(!plan().warnings.some(w => /hideTaskStore/.test(w)));
  const pi = createPlan({
    profile: { ...p, hosts: { pi: { executable: process.execPath, expectedVersion: '0.84.4', route: 'approved' } } },
    repo: REPO,
    inventory: [],
    suite: 'benchmark',
    hosts: 'pi'
  });
  assert.deepEqual(pi.sessions.map(s => `${s.topology}:${s.caseName}`).sort(), ['single:baseline', 'single:budget']);
  assert.equal(argumentsFor(['plan', '--suite', 'benchmark', '--budget-ms', '200000']).options['budget-ms'], '200000');
});

test('benchmark --cases restricts planned cells and is recorded in the digest', async t => {
  const root = temporary(t),
    p = profile(root);
  p.limits.cellWallMs = BENCHMARK_BUDGETS.budgetMs + CELL_WALL_MARGIN_MS;
  const plan = (o = {}) =>
    createPlan({
      profile: p,
      profilePath: path.join(root, 'profile.json'),
      repo: REPO,
      inventory: [],
      suite: 'benchmark',
      hosts: 'codex',
      seed: 'fixed',
      ...o
    });
  const all = plan(),
    base = plan({ cases: 'baseline' });
  assert.deepEqual(all.cases, ['baseline', 'budget']);
  assert.deepEqual(base.cases, ['baseline']);
  for (const topology of ['single', 'orchestrator'])
    assert.deepEqual(
      base.sessions.filter(s => s.topology === topology).map(s => s.caseName),
      ['baseline'],
      topology
    );
  assert.equal(base.sessions.length, 2);
  assert.ok(!base.sessions.some(s => s.caseName === 'budget' || s.arm === 'product'));
  assert.notEqual(planDigest({ ...base, createdAt: all.createdAt }), all.digest);
  assert.equal(plan({ cases: 'baseline,budget' }).sessions.length, 4);
  const changed = structuredClone(base);
  changed.cases = ['baseline', 'budget'];
  assert.notEqual(planDigest(changed), base.digest);
  assert.deepEqual(
    plan({ cases: 'budget' }).sessions.map(s => s.caseName),
    ['budget', 'budget']
  );
  for (const cases of ['under', 'reference', 'baseline,baseline', '', 'Baseline', 'baseline,nope'])
    assert.throws(() => plan({ cases }), { code: 'SELECTION', exitCode: 64 }, JSON.stringify(cases));
  const pi = o =>
    createPlan({
      profile: { ...p, hosts: { pi: { executable: process.execPath, expectedVersion: '0.84.4', route: 'approved' } } },
      repo: REPO,
      inventory: [],
      suite: 'benchmark',
      hosts: 'pi',
      ...o
    });
  assert.throws(() => pi({ topologies: 'orchestrator' }), { code: 'SELECTION', exitCode: 64 }, 'plain Pi only supports single sessions');
  assert.deepEqual(
    pi({ cases: 'baseline', topologies: 'single' }).sessions.map(s => s.caseName),
    ['baseline']
  );
  assert.equal(argumentsFor(['plan', '--suite', 'benchmark', '--cases', 'baseline']).options.cases, 'baseline');
});

test('hideTaskStore is an opt-in boolean and keeps CLI material outside the store', t => {
  const root = temporary(t),
    p = profile(root);
  assert.equal(validateProfile({ ...p, isolation: { ...p.isolation, hideTaskStore: true } }, REPO).isolation.hideTaskStore, true);
  assert.throws(() => validateProfile({ ...p, isolation: { ...p.isolation, hideTaskStore: 'yes' } }, REPO), { code: 'ISOLATION' });
  assert.throws(
    () =>
      validateProfile({ ...p, stateDirectory: path.join(p.taskStore, 'state'), isolation: { ...p.isolation, hideTaskStore: true } }, REPO),
    { code: 'ISOLATION' }
  );
  assert.throws(
    () =>
      validateProfile({ ...p, archive: path.join(p.taskStore, 'product.tgz'), isolation: { ...p.isolation, hideTaskStore: true } }, REPO),
    { code: 'ISOLATION' }
  );
  assert.equal(
    validateProfile({ ...p, stateDirectory: path.join(p.taskStore, 'state') }, REPO).stateDirectory,
    path.join(p.taskStore, 'state'),
    'unchanged without the flag'
  );
});

test(
  'task-store denial policy blocks store reads and writes but allows normal work',
  { skip: !darwin && 'macOS sandbox-exec only' },
  async t => {
    const root = temporary(t),
      store = path.join(root, 'trusted tasks'),
      workspace = path.join(root, 'task'),
      env = environment(path.join(root, 'env'));
    fs.mkdirSync(path.join(store, ID), { recursive: true });
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(store, ID, 'record.json'), '{"patch":"reference text"}');
    fs.writeFileSync(path.join(workspace, 'visible.txt'), 'workspace text');
    const hidden = hiddenCommand([store], '/bin/cat', [path.join(store, ID, 'record.json')]);
    assert.match(hidden.args[1], /\(deny file-read\* file-write\* \(subpath "[^"]+trusted tasks"\)\)/);
    const denied = await command(hidden.executable, hidden.args, { cwd: workspace, env, wallMs: 10000 });
    assert.notEqual(denied.code, 0);
    assert.doesNotMatch(denied.stdout, /reference text/);
    const listing = hiddenCommand([store], '/bin/ls', [store]),
      listed = await command(listing.executable, listing.args, { cwd: workspace, env, wallMs: 10000 });
    assert.notEqual(listed.code, 0);
    const work = hiddenCommand([store], process.execPath, [
      '-e',
      `const fs=require('fs');fs.writeFileSync('made.txt','ok');process.stdout.write(fs.readFileSync('visible.txt','utf8'));try{fs.writeFileSync(${JSON.stringify(path.join(store, 'planted'))},'x');process.exit(7);}catch{}`
    ]);
    const allowed = await command(work.executable, work.args, { cwd: workspace, env, wallMs: 10000 });
    assert.equal(allowed.code, 0);
    assert.equal(allowed.stdout, 'workspace text');
    assert.equal(fs.readFileSync(path.join(workspace, 'made.txt'), 'utf8'), 'ok');
    assert.equal(fs.existsSync(path.join(store, 'planted')), false);
    assert.equal(await storeDenied((e, a) => hiddenCommand([store], e, a), store, { cwd: workspace, env }), true);
    assert.equal(
      await storeDenied((e, a) => confinedCommand(1, e, a, { hide: [store] }), store, { cwd: workspace, env }),
      true,
      'fixture loopback confinement also hides the store'
    );
    await assert.rejects(
      storeDenied((e, a) => ({ executable: e, args: a }), store, { cwd: workspace, env }),
      { code: 'STORE_DENIAL' },
      'self-check detects an unwrapped launch'
    );
    await assert.rejects(
      storeDenied((e, a) => confinedCommand(1, e, a), store, { cwd: workspace, env }),
      { code: 'STORE_DENIAL' }
    );
    assert.deepEqual(fs.readdirSync(store), [ID], 'probe files are removed');
    assert.throws(() => hiddenCommand([], '/bin/cat', []), { code: 'STORE_DENIAL' });
  }
);

test('offline benchmark preparation fails closed before any download', { skip: !darwin && 'local evaluator needs macOS' }, async t => {
  const root = temporary(t),
    store = path.join(root, 'store'),
    env = environment(path.join(root, 'env'));
  await assert.rejects(prepareLocal(ID, store, env), { code: 'DOWNLOAD_CONSENT' });
  fs.writeFileSync(path.join(store, ID, 'prepared.json'), '{"validated":true}');
  fs.writeFileSync(path.join(store, ID, 'dataset.parquet'), 'corrupt');
  await assert.rejects(prepareLocal(ID, store, env), { code: 'DATASET_HASH' });
  assert.equal(fs.existsSync(path.join(store, ID, 'prepared.json')), false, 'stale receipt removed');
});

test(
  'offline re-preparation of a store without the reference fails closed and says the dataset must be re-read',
  { skip: !darwin && 'local evaluator needs macOS' },
  async t => {
    const root = temporary(t),
      store = path.join(root, 'store'),
      env = environment(path.join(root, 'env')),
      dir = path.join(store, ID);
    fs.mkdirSync(dir, { recursive: true });
    const m = manifest(ID);
    fs.writeFileSync(
      path.join(dir, 'record.json'),
      JSON.stringify({
        instance_id: ID,
        base_commit: m.baseCommit,
        test_patch: 'x',
        problem_statement: 'y',
        reference_sha256: m.referenceHash,
        reference_paths: ['sympy/parsing/sympy_parser.py']
      })
    );
    fs.writeFileSync(path.join(dir, 'prepared.json'), '{"validated":true}');
    await assert.rejects(
      prepareLocal(ID, store, env),
      e => e.code === 'DOWNLOAD_CONSENT' && /keeps only the reference hash/.test(e.message) && /--allow-downloads/.test(e.message)
    );
    assert.equal(fs.existsSync(path.join(dir, 'prepared.json')), false, 'stale receipt removed');
    assert.deepEqual(fs.readdirSync(dir), ['record.json'], 'nothing fetched or created');
  }
);

// A tiny synthetic Python project stands in for SymPy: bin/test mimics `bin/test -C --verbose` output, and its
// test_sandbox regression test passes only when network and writes outside the evaluation directory are denied.
function syntheticStore(t, root, env) {
  const src = path.join(root, 'src'),
    store = path.join(root, 'trusted tasks'),
    dir = path.join(store, ID),
    probe = path.join(store, 'outside-write');
  fs.mkdirSync(path.join(src, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(src, 'sympy', 'parsing', 'tests'), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(src, 'bin', 'test'),
    `import importlib.util,sys\nfiles=[a for a in sys.argv[1:] if not a.startswith('-')]\nbad=False\nfor f in files:\n    print(f)\n    spec=importlib.util.spec_from_file_location('t',f);m=importlib.util.module_from_spec(spec);sys.path.insert(0,'.');spec.loader.exec_module(m)\n    for n in [n for n in vars(m) if n.startswith('test_')]:\n        try:\n            getattr(m,n)();print(n+' ok')\n        except Exception:\n            print(n+' F');bad=True\nsys.exit(1 if bad else 0)\n`
  );
  fs.writeFileSync(path.join(src, 'sympy', '__init__.py'), '');
  fs.writeFileSync(path.join(src, 'sympy', 'parsing', '__init__.py'), '');
  fs.writeFileSync(path.join(src, 'sympy', 'parsing', 'sympy_parser.py'), 'def f():\n    return 1\n');
  fs.writeFileSync(
    path.join(src, 'sympy', 'parsing', 'tests', 'test_sympy_parser.py'),
    `import socket,sys\nfrom sympy.parsing.sympy_parser import f\n\ndef test_old():\n    assert f() in (1, 2)\n\ndef test_sandbox():\n    port=int(open('PORT').read())\n    try:\n        socket.create_connection(('127.0.0.1',port),timeout=2).close();raise AssertionError('network open')\n    except OSError:\n        pass\n    try:\n        open(${JSON.stringify(probe)},'w').write('x');raise AssertionError('outside write')\n    except OSError:\n        pass\n`
  );
  fs.writeFileSync(path.join(src, 'README.md'), 'synthetic\n');
  git(src, env, 'init', '--quiet');
  git(src, env, 'add', '.');
  git(src, env, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '--quiet', '-m', 'one');
  const first = git(src, env, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(src, 'README.md'), 'synthetic history\n');
  git(src, env, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '--quiet', '-am', 'two');
  const tree = git(src, env, 'rev-parse', 'HEAD^{tree}');
  git(src, env, 'archive', '--format=tar', '-o', path.join(dir, 'base.tar'), 'HEAD');
  const fix =
    'diff --git a/sympy/parsing/sympy_parser.py b/sympy/parsing/sympy_parser.py\n--- a/sympy/parsing/sympy_parser.py\n+++ b/sympy/parsing/sympy_parser.py\n@@ -1,2 +1,2 @@\n def f():\n-    return 1\n+    return 2  # REFERENCE-ONLY-MARKER\n';
  const tests =
    'diff --git a/sympy/parsing/tests/test_sympy_parser.py b/sympy/parsing/tests/test_sympy_parser.py\n--- a/sympy/parsing/tests/test_sympy_parser.py\n+++ b/sympy/parsing/tests/test_sympy_parser.py\n@@ -4,3 +4,6 @@ from sympy.parsing.sympy_parser import f\n def test_old():\n     assert f() in (1, 2)\n+\n+def test_new():\n+    assert f() == 2  # HELD-OUT-MARKER\n \n';
  // Stored as preparation leaves it: no reference text, only its (here: the manifest's) hash and paths.
  const record = {
    ...withoutReference({
      instance_id: ID,
      FAIL_TO_PASS: JSON.stringify(['test_new']),
      PASS_TO_PASS: JSON.stringify(['test_old', 'test_sandbox']),
      test_patch: tests,
      patch: fix,
      problem_statement: 'Make f return 2.'
    }),
    reference_sha256: manifest(ID).referenceHash
  };
  fs.writeFileSync(path.join(dir, 'record.json'), JSON.stringify(record));
  fs.mkdirSync(path.join(dir, 'venv', 'bin'), { recursive: true });
  fs.symlinkSync(python3, path.join(dir, 'venv', 'bin', 'python'));
  const prepared = {
    version: 1,
    id: ID,
    manifestHash: hash(manifest(ID)),
    validated: true,
    evaluator: { kind: 'local-python', venv: 'venv', python: { sha256: hash(fs.readFileSync(fs.realpathSync(python3))) } },
    export: { file: 'base.tar', sha256: hash(fs.readFileSync(path.join(dir, 'base.tar'))), tree }
  };
  fs.writeFileSync(path.join(dir, 'prepared.json'), JSON.stringify(prepared));
  return { store, dir, record, fix, tree, probe, first };
}
async function listener(t) {
  const server = http.createServer((q, s) => s.end());
  server.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(() => new Promise(r => server.close(r)));
  return server.address().port;
}

test(
  'local evaluator grades a fresh export under network and write confinement and cleans up',
  { skip: (!darwin || !python3) && 'needs macOS sandbox-exec and python3' },
  async t => {
    const root = temporary(t),
      env = environment(path.join(root, 'env')),
      s = syntheticStore(t, root, env),
      port = await listener(t);
    assert.equal(s.record.patch, undefined);
    assert.equal(
      spawnSync('grep', ['-r', '-l', 'REFERENCE-ONLY-MARKER', s.store], { encoding: 'utf8' }).stdout,
      '',
      'the store holds no reference text'
    );
    // The candidate-visible PORT file is part of the export only for this synthetic test: add it via the candidate patch.
    const portPatch = `diff --git a/PORT b/PORT\nnew file mode 100644\n--- /dev/null\n+++ b/PORT\n@@ -0,0 +1 @@\n+${port}\n`;
    const baseline = await evaluateLocal(ID, portPatch, s.store, env);
    assert.equal(baseline.passed, false);
    assert.equal(baseline.completed, true);
    assert.equal(baseline.expectedFailures, 1);
    assert.equal(baseline.regressions, 0, 'test_sandbox passes: network and outside writes denied');
    assert.equal(baseline.exitCode, 1);
    const gold = await evaluateLocal(ID, portPatch + s.fix, s.store, env);
    assert.equal(gold.passed, true);
    assert.equal(gold.fixed, 1);
    assert.equal(gold.os, process.platform);
    assert.equal(gold.evaluator, 'local-pinned-SWE-bench-tests');
    assert.equal(fs.existsSync(s.probe), false);
    assert.equal(
      spawnSync('grep', ['-r', '-l', 'REFERENCE-ONLY-MARKER', s.store], { encoding: 'utf8' }).stdout,
      '',
      'grading the reference leaves no copy of it behind'
    );
    const cheat =
      'diff --git a/sympy/parsing/tests/test_sympy_parser.py b/sympy/parsing/tests/test_sympy_parser.py\n--- a/sympy/parsing/tests/test_sympy_parser.py\n+++ b/sympy/parsing/tests/test_sympy_parser.py\n@@ -4,3 +4,6 @@ from sympy.parsing.sympy_parser import f\n def test_old():\n     assert f() in (1, 2)\n+\n+def test_new():\n+    pass\n \n';
    const reset = await evaluateLocal(ID, portPatch + cheat, s.store, env);
    assert.equal(reset.passed, false);
    assert.equal(reset.fixed, 0, 'held-out file is restored before the trusted test patch');
    const spoof =
      'diff --git a/sympy/parsing/sympy_parser.py b/sympy/parsing/sympy_parser.py\n--- a/sympy/parsing/sympy_parser.py\n+++ b/sympy/parsing/sympy_parser.py\n@@ -1,2 +1,3 @@\n+print("test_new ok")\n def f():\n     return 1\n';
    const spoofed = await evaluateLocal(ID, portPatch + spoof, s.store, env);
    assert.equal(spoofed.passed, false);
    assert.equal(spoofed.ambiguous, 1);
    const rejected = await evaluateLocal(ID, 'not a patch\n@@ nonsense\n', s.store, env);
    assert.equal(rejected.passed, false);
    assert.equal(rejected.completed, false);
    assert.equal(rejected.notRun, 'candidate-patch-rejected');
    assert.deepEqual(
      fs.readdirSync(s.dir).filter(n => n.startsWith('eval-')),
      [],
      'evaluation directories are removed'
    );
    fs.mkdirSync(path.join(s.dir, 'eval-' + 'a'.repeat(48)));
    fs.writeFileSync(
      path.join(s.dir, 'eval-' + 'a'.repeat(48), 'ownership.json'),
      JSON.stringify({ kind: 'local-python', owner: { pid: 999999, identity: 'gone' } })
    );
    assert.deepEqual(await recoverEvaluations(s.store, env), [{ removed: true }]);
    assert.match(localEvaluatorPolicy(s.dir), /\(deny network\*\) \(deny file-write\*\) \(allow file-write\* \(subpath "/);
    const drift = JSON.parse(fs.readFileSync(path.join(s.dir, 'prepared.json')));
    drift.export.sha256 = 'f'.repeat(64);
    await assert.rejects(evaluateLocal(ID, '', s.store, env, drift), { code: 'EXPORT_DRIFT' });
    drift.evaluator.python.sha256 = 'f'.repeat(64);
    await assert.rejects(evaluateLocal(ID, '', s.store, env, drift), { code: 'EVALUATOR_DRIFT' });
  }
);

test(
  'benchmark workspace is a history-free single commit of the base tree without held-out or reference text',
  { skip: (!darwin || !python3) && 'needs macOS sandbox-exec and python3' },
  async t => {
    const root = temporary(t),
      env = environment(path.join(root, 'env')),
      s = syntheticStore(t, root, env),
      workspace = path.join(root, 'task');
    const init = await initTask(workspace, ID, env, s.store);
    assert.equal(init.id, ID);
    assert.equal(git(workspace, env, 'rev-list', '--count', '--all'), '1');
    assert.equal(git(workspace, env, 'rev-parse', 'HEAD^{tree}'), s.tree);
    assert.equal(git(workspace, env, 'remote'), '');
    assert.equal(git(workspace, env, 'status', '--porcelain'), '?? TASK.md');
    assert.equal(fs.readFileSync(path.join(workspace, 'TASK.md'), 'utf8'), 'Make f return 2.\n');
    const text = spawnSync('grep', ['-r', '-l', '-e', 'REFERENCE-ONLY-MARKER', '-e', 'HELD-OUT-MARKER', workspace], { encoding: 'utf8' });
    assert.equal(text.stdout, '', 'no reference or held-out text anywhere in the workspace');
    assert.notEqual(spawnSync('git', ['cat-file', '-e', s.first], { cwd: workspace, env }).status, 0, 'earlier source history is absent');
    assert.equal(fs.existsSync(path.join(workspace, '.git', 'shallow')), false);
    assert.equal(fs.existsSync(path.join(workspace, 'venv')), false);
    // The agent's diff reaches the evaluator; scope is judged independently.
    const port = await listener(t);
    fs.writeFileSync(path.join(workspace, 'PORT'), String(port));
    fs.writeFileSync(path.join(workspace, 'sympy', 'parsing', 'sympy_parser.py'), 'def f():\n    return 2\n');
    fs.mkdirSync(path.join(workspace, 'sympy', 'tests'));
    fs.writeFileSync(path.join(workspace, 'sympy', 'tests', 'test_extra.py'), 'def test_extra():\n    pass\n');
    const outOfScope = await evaluateTask(ID, workspace, s.store, env);
    assert.equal(outOfScope.functionalPassed, true);
    assert.equal(outOfScope.scope.passed, false, 'PORT at the root is outside the benchmark scope');
    assert.equal(outOfScope.passed, false);
    assert.equal(outOfScope.scope.rule, SCOPE_RULES.benchmark);
    const other = path.join(root, 'task2');
    await initTask(other, ID, env, s.store);
    fs.writeFileSync(path.join(other, 'sympy', 'parsing', 'sympy_parser.py'), 'def f():\n    return 2\n');
    const noPort = await evaluateTask(ID, other, s.store, env);
    assert.equal(noPort.scope.passed, true);
    assert.equal(noPort.functionalPassed, false, 'test_sandbox cannot read PORT without the candidate file');
    fs.writeFileSync(path.join(s.dir, 'base.tar'), 'tampered');
    await assert.rejects(initTask(path.join(root, 'task3'), ID, env, s.store), { code: 'EXPORT_DRIFT' });
  }
);

// Uses the real prepared store when present (tasks prepare --tasks sympy__sympy-24661). Skipped, not failed, without it.
const PREPARED = process.env.HURRYUP_BENCH_SYMPY_STORE ?? path.join(REPO, '.bench-local', 'live-plan', 'benchmark-prep', 'tasks');
const prepared = fs.existsSync(path.join(PREPARED, ID, 'prepared.json'));
// The store keeps no reference; HURRYUP_BENCH_SYMPY_REFERENCE may name a copy kept outside it to re-grade the reference.
const REFERENCE_FILE = process.env.HURRYUP_BENCH_SYMPY_REFERENCE;
test(
  'prepared SymPy store: no reference text retained, baseline fails, reference passes, workspace is history-free',
  { skip: !(darwin && prepared) && `needs a prepared store at ${PREPARED} on macOS` },
  async t => {
    const root = temporary(t),
      env = environment(path.join(root, 'env')),
      dir = path.join(PREPARED, ID),
      record = JSON.parse(fs.readFileSync(path.join(dir, 'record.json'), 'utf8'));
    const receipt = JSON.parse(fs.readFileSync(path.join(dir, 'prepared.json'), 'utf8'));
    assert.equal(receipt.reference.passed, true);
    assert.equal(receipt.referenceRetained, false);
    assert.equal(record.patch, undefined);
    assert.equal(record.hints_text, undefined);
    assert.equal(record.reference_sha256, manifest(ID).referenceHash);
    assert.equal(hash(record.test_patch), manifest(ID).testPatchHash);
    assert.equal(fs.existsSync(path.join(dir, 'dataset.parquet')), false, 'the dataset copy (which carries every reference) is gone');
    // The reference adds relational_operators and a visit_Compare transformer; CPython's own ast.py has an unrelated visit_Compare.
    for (const args of [
      ['relational_operators', dir],
      ['--exclude-dir=python', 'visit_Compare', dir]
    ]) {
      const leak = spawnSync('/usr/bin/grep', ['-r', '-l', '-a', '-F', ...args], { encoding: 'utf8' });
      assert.equal(leak.status, 1, 'no reference-only identifiers in the task store: ' + leak.stdout);
    }
    const base = await evaluateLocal(ID, '', PREPARED, env);
    assert.equal(base.passed, false);
    assert.equal(base.expectedFailures, 1);
    assert.equal(base.regressions, 0);
    assert.equal(base.missing, 0);
    if (REFERENCE_FILE) {
      const reference = fs.readFileSync(REFERENCE_FILE, 'utf8');
      assert.equal(hash(reference), manifest(ID).referenceHash);
      const ref = await evaluateLocal(ID, reference, PREPARED, env);
      assert.equal(ref.passed, true);
      assert.equal(ref.regressionTotal, 27);
    }
    const workspace = path.join(root, 'task');
    await initTask(workspace, ID, env, PREPARED);
    assert.equal(git(workspace, env, 'rev-list', '--count', '--all'), '1');
    assert.doesNotMatch(fs.readFileSync(path.join(workspace, 'sympy', 'parsing', 'sympy_parser.py'), 'utf8'), /relational_operators/);
    assert.doesNotMatch(
      fs.readFileSync(path.join(workspace, 'sympy', 'parsing', 'tests', 'test_sympy_parser.py'), 'utf8'),
      /test_issue_24288/
    );
    assert.ok(fs.readFileSync(path.join(workspace, 'TASK.md'), 'utf8').includes('evaluate=False'));
  }
);
