import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { evaluatePressure } from '../bench/tasks.mjs';
import { environment, fakeDocker, temporary } from './bench-helpers.mjs';

// No Docker or container is launched. This independent command fixture checks
// supervisor result handling, not successful pressure-task preparation.
async function evaluate(t, { exitCode, regression = 'ok' }) {
  const root = temporary(t),
    env = environment(path.join(root, 'environment')),
    store = path.join(root, 'tasks'),
    id = 'django__django-11400';
  fs.mkdirSync(path.join(store, id), { recursive: true });
  fs.writeFileSync(
    path.join(store, id, 'record.json'),
    JSON.stringify({
      test_patch: '--- a/tests/parser/test.py\n+++ b/tests/parser/test.py\n',
      FAIL_TO_PASS: JSON.stringify(['test_fixed (example.Case)']),
      PASS_TO_PASS: JSON.stringify(['test_existing (example.Case)'])
    })
  );
  fakeDocker(root, env, {
    code: exitCode,
    stdout: `test_fixed (example.Case) ... ok\ntest_existing (example.Case) ... ${regression}\n`
  });
  return evaluatePressure(id, '', store, env, 'sha256:' + 'b'.repeat(64));
}

test('ACC-pressure: successful required evaluator results remain a positive control', async t => {
  assert.equal((await evaluate(t, { exitCode: 0 })).passed, true);
});
test('ACC-pressure: nonzero evaluator exit cannot pass despite passing-looking stdout', async t => {
  assert.equal((await evaluate(t, { exitCode: 1 })).passed, false);
});
test('ACC-pressure: a skipped required PASS_TO_PASS test cannot certify regression success', async t => {
  assert.equal((await evaluate(t, { exitCode: 0, regression: 'skipped fixture' })).passed, false);
});
