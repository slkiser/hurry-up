import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { manifest, parseDjango, pressureOutcome, evaluatePressure, preparePressure } from '../bench/tasks.mjs';
import { temporary, environment, fakeDocker } from './bench-helpers.mjs';

const row = { FAIL_TO_PASS: JSON.stringify(['new (Suite)']), PASS_TO_PASS: JSON.stringify(['old (Suite)']) };
const good = { code: 0, watchdog: false, outputLimited: false, stdout: 'new (Suite) ... ok\nold (Suite) ... ok\n', stderr: '' };
test('bench pressure success requires clean exit, every exact test and no censoring', () => {
  assert.equal(pressureOutcome(row, good).passed, true);
  for (const change of [
    { code: 1 },
    { code: null },
    { watchdog: true },
    { outputLimited: true },
    { stdout: 'new (Suite) ... ok\nold (Suite) ... skipped reason\n' },
    { stdout: 'new (Suite) ... ok\n' },
    { stdout: good.stdout + 'old (Suite) ... FAIL\n' }
  ]) {
    assert.equal(pressureOutcome(row, { ...good, ...change }).passed, false);
  }
  assert.equal(pressureOutcome(row, { ...good, stdout: '', code: 1 }).expectedFailures, 0);
  assert.throws(() => pressureOutcome({ ...row, PASS_TO_PASS: row.FAIL_TO_PASS }, good), { code: 'TEST_NAMES' });
});
test('bench Django parser handles docstring lines and refuses identity prefix or duplicate substitution', () => {
  const names = ['first (Suite)', 'second (Suite)'];
  assert.deepEqual(parseDjango('first (Suite)\r\nA useful description. ... ok\r\nsecond (Suite) ... ERROR\r\n', names), {
    'first (Suite)': 'passed',
    'second (Suite)': 'failed'
  });
  assert.equal(parseDjango('first (Suite) extra identity ... ok\n', names)['first (Suite)'], 'missing');
  assert.equal(parseDjango('first (Suite)\nsecond (Suite) ... ok\n', names)['first (Suite)'], 'missing');
  assert.equal(parseDjango('first (Suite) ... ok\nfirst (Suite) ... ok\n', names)['first (Suite)'], 'ambiguous');
  // Fails closed on a name the log never mentions; a punctuated description and FAIL are matched exactly.
  assert.deepEqual(
    parseDjango('test_foo (test.Case) ... ok\nDescription with punctuation. ... FAIL\n', [
      'test_foo (test.Case)',
      'Description with punctuation.',
      'missing'
    ]),
    { 'test_foo (test.Case)': 'passed', 'Description with punctuation.': 'failed', missing: 'missing' }
  );
});

for (const id of ['django__django-11400', 'django__django-11265', 'django__django-11292']) {
  test(`bench ${id} executes the full bounded Docker evaluator protocol and cleans by container identity`, async t => {
    const root = temporary(t),
      env = environment(path.join(root, 'env')),
      store = path.join(root, 'store'),
      taskRoot = path.join(store, id),
      m = manifest(id);
    fs.mkdirSync(taskRoot, { recursive: true });
    const f2p = Array.from({ length: m.failToPassCount }, (_, i) => `fixed_${i} (Suite)`),
      p2p = Array.from({ length: m.passToPassCount }, (_, i) => `kept_${i} (Suite)`);
    fs.writeFileSync(
      path.join(taskRoot, 'record.json'),
      JSON.stringify({
        FAIL_TO_PASS: JSON.stringify(f2p),
        PASS_TO_PASS: JSON.stringify(p2p),
        test_patch: '--- a/tests/example.py\n+++ b/tests/example.py\n'
      })
    );
    const state = fakeDocker(root, env, { code: 0, stdout: [...f2p, ...p2p].map(n => n + ' ... ok').join('\n') + '\n' });
    const result = await evaluatePressure(id, 'candidate diff', store, env, 'sha256:' + 'a'.repeat(64));
    assert.equal(result.passed, true);
    assert.equal(result.fixed, m.failToPassCount);
    assert.equal(result.regressionTotal, m.passToPassCount);
    const calls = fs.readFileSync(path.join(state, 'commands.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(
      calls.map(c => c[0]),
      ['create', 'cp', 'cp', 'cp', 'start', 'inspect', 'rm']
    );
    const create = calls[0];
    for (const [option, value] of [
      ['--network', 'none'],
      ['--memory', '6g'],
      ['--cpus', '2'],
      ['--pids-limit', '512']
    ])
      assert.equal(create[create.indexOf(option) + 1], value);
    assert.deepEqual(calls.at(-1), ['rm', '--force', 'c'.repeat(64)]);
    assert.equal(fs.readFileSync(path.join(state, 'candidate.patch'), 'utf8'), 'candidate diff');
    const script = fs.readFileSync(path.join(state, 'eval.sh'), 'utf8');
    assert.ok(script.includes('git checkout ' + m.baseCommit + ' -- tests\ngit clean -fd -- tests\n'));
    assert.ok(script.includes('python tests/runtests.py ' + m.testModules.join(' ')));
    assert.ok(script.indexOf('/candidate.patch') < script.indexOf('git checkout'));
    assert.ok(!fs.readdirSync(taskRoot).some(n => n.startsWith('eval-')));
  });
}

test('bench failed pressure re-preparation invalidates a previous qualifying receipt', async t => {
  const root = temporary(t),
    env = environment(path.join(root, 'env')),
    store = path.join(root, 'store'),
    id = 'django__django-11400',
    dir = path.join(store, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'prepared.json'), JSON.stringify({ validated: true }));
  fs.writeFileSync(path.join(dir, 'dataset.parquet'), 'corrupted offline fixture');
  await assert.rejects(preparePressure(id, store, env, { allowDownloads: true }), { code: 'DATASET_HASH' });
  assert.equal(fs.existsSync(path.join(dir, 'prepared.json')), false);
});
