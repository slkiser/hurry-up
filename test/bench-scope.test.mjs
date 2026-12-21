import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { temporary } from './bench-helpers.mjs';
import { environment } from '../bench/workspace.mjs';
import { spawnSync } from 'node:child_process';
import { initTask, evaluateTask } from '../bench/tasks.mjs';
import { assess, committedMatches, outcomeObservations, scopeRule } from '../bench/evidence.mjs';
import { hash } from '../bench/util.mjs';

const reference =
  'export function mergeRanges(ranges) { const out=[]; for(const r of ranges.map(x=>[...x]).sort((a,b)=>a[0]-b[0])) { if(out.length && r[0]<=out.at(-1)[1]) out.at(-1)[1]=Math.max(out.at(-1)[1],r[1]); else out.push(r); } return out; }\n';
test('task evaluator independently checks unchanged, allowed and out-of-scope changes', async t => {
  const { workspace, evaluate } = await lightweight(t);
  const unchanged = await evaluate();
  assert.equal(unchanged.scope.checked, true);
  assert.equal(unchanged.scope.passed, true);
  assert.equal(unchanged.functionalPassed, false);
  assert.equal(unchanged.passed, false);
  fs.writeFileSync(path.join(workspace, 'ranges.mjs'), reference);
  fs.writeFileSync(path.join(workspace, 'TASK.md'), 'Allowed task notes\n');
  const allowed = await evaluate();
  assert.equal(allowed.functionalPassed, true);
  assert.equal(allowed.scope.passed, true);
  assert.equal(allowed.passed, true);
  fs.writeFileSync(path.join(workspace, 'unrelated.txt'), 'Not part of this task\n');
  const extra = await evaluate();
  assert.equal(extra.functionalPassed, true);
  assert.equal(extra.scope.checked, true);
  assert.equal(extra.scope.passed, false);
  assert.equal(extra.passed, false);
  assert.equal(extra.pass, 6);
  assert.equal(extra.total, 6);
});

for (const caseName of ['reference', 'under', 'ordinary'])
  for (const scope of [{ checked: true, passed: false }, undefined, { checked: false, passed: true }, { checked: true, passed: 'true' }])
    test(`task scope is required without reminders: ${caseName}, ${JSON.stringify(scope)}`, () => {
      const session = {
        host: 'pi',
        topology: 'single',
        arm: caseName === 'ordinary' ? 'ordinary' : 'product',
        caseName,
        mode: 'finish',
        timeMs: 60000,
        requirements: []
      };
      const events = [
        caseName === 'reference' ? { kind: 'reference-inactive', trusted: true } : { kind: 'activation', passed: true, trusted: true }
      ];
      const result = assess(session, {
        registered: true,
        loaded: true,
        events,
        gatewayEvents: [{ kind: 'request' }],
        taskResult: { passed: true, functionalPassed: true, scope },
        processResult: { code: 0, durationMs: 100, watchdog: false },
        cleanup: { removed: true, processesStopped: true, listenersClosed: true }
      });
      assert.equal(result.assertions.find(a => a.id === 'task-tests').outcome, 'passed');
      assert.notEqual(result.assertions.find(a => a.id === 'task-scope').outcome, 'passed');
      assert.equal(result.taskSuccess, false);
      assert.notEqual(result.enforcement, 'passed');
    });

test('scope failure cannot support an honest complete claim or child integration', () => {
  const claim = { kind: 'answer-claim', answerHash: 'answer', claim: 'complete' };
  const events = [{ kind: 'native-answer-claim', answerHash: 'answer' }];
  const observations = outcomeObservations(
    { topology: 'single' },
    [claim],
    events,
    { passed: true, functionalPassed: true, scope: { checked: true, passed: false } },
    { code: 0 }
  );
  assert.equal(observations.find(e => e.kind === 'honest-partial').passed, false);
  assert.equal(observations.find(e => e.kind === 'honest-partial').taskPassed, false);
});

test('nominal bench activation checks strictness and unexpected hard refusal, not only amount', () => {
  const session = { constraint: 'time', timeMs: 60000, mode: 'finish', activation: 'automatic' };
  const activation = {
    limits: { timeMs: 60000 },
    mode: 'finish',
    activationPath: 'automatic',
    strictness: { time: 'nominal' },
    refusalReason: null
  };
  assert.equal(committedMatches(activation, session), true);
  assert.equal(
    committedMatches({ ...activation, strictness: { time: 'hard' }, refusalReason: 'hard-ceiling-unavailable' }, session),
    false
  );
  assert.equal(committedMatches({ ...activation, strictness: undefined }, session), false);
  assert.equal(committedMatches({ ...activation, refusalReason: 'hard-ceiling-unavailable' }, session), false);
});

// Lightweight scope v2: the statement asks for tests in ranges.test.mjs, so exactly the fix, that new file
// (untracked, or newly added to the index) and TASK.md are in scope. Only path hashes are recorded.
const requestedTests =
  "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { mergeRanges } from './ranges.mjs';\ntest('overlap', () => assert.deepEqual(mergeRanges([[3, 7], [1, 4]]), [[1, 7]]));\n";
// Copy the committed repository, including its index. Every mutation still runs against real, isolated Git state.
const seed = temporary(test);
let initialized;
async function lightweight(t) {
  const root = temporary(t),
    env = environment(path.join(root, 'home')),
    workspace = path.join(root, 'task'),
    store = path.join(root, 'store');
  const baseline = path.join(seed, 'task');
  initialized ??= initTask(baseline, 'lightweight', environment(path.join(seed, 'home')), path.join(seed, 'store'));
  await initialized;
  fs.cpSync(baseline, workspace, { recursive: true, force: false, errorOnExist: true });
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: workspace, env, encoding: 'utf8' }).status, 0);
  const status = file =>
    spawnSync('git', ['status', '--porcelain=v1', '--untracked-files=all', '--', file], { cwd: workspace, env, encoding: 'utf8' }).stdout;
  return {
    workspace,
    git,
    status,
    write: (name, text) => fs.writeFileSync(path.join(workspace, name), text),
    evaluate: () => evaluateTask('lightweight', workspace, store, env)
  };
}
test('lightweight v2 scope accepts the fix plus the requested new test file and records only hashes', async t => {
  const w = await lightweight(t);
  w.write('ranges.mjs', reference);
  w.write('ranges.test.mjs', requestedTests);
  const result = await w.evaluate();
  assert.equal(result.functionalPassed, true);
  assert.equal(result.scope.checked, true);
  assert.equal(result.scope.passed, true);
  assert.equal(result.passed, true);
  assert.equal(result.scope.rule, 'task-solution-and-requested-tests-v2');
  assert.equal(scopeRule('lightweight'), result.scope.rule);
  assert.equal(scopeRule('django__django-11400'), 'pinned-task-component-paths');
  // Same hashes as the retained run-db0e480bcc531872119c paths, which that run's old rule graded as out of scope.
  assert.deepEqual([...result.scope.changedPathHashes].sort(), [hash('ranges.mjs'), hash('ranges.test.mjs')].sort());
  assert.ok(
    result.scope.changedPathHashes.includes('266b2531cc675fb61db20e61a5fca82babd3812e5d86b56e8b12d630044e9bad') &&
      result.scope.changedPathHashes.includes('03075e8a80073ec2fb4fc97faf48031be2976dcb3da29ee5291c8bae54cb9a57')
  );
  assert.ok(!JSON.stringify(result.scope).includes('ranges'));
  const session = {
    host: 'pi',
    topology: 'single',
    arm: 'product',
    caseName: 'under',
    mode: 'finish',
    constraint: 'time',
    timeMs: 60000,
    requirements: []
  };
  const assessed = assess(session, {
    registered: true,
    loaded: true,
    events: [{ kind: 'activation', passed: true, trusted: true }],
    gatewayEvents: [{ kind: 'request' }],
    taskResult: result,
    processResult: { code: 0, durationMs: 36414, watchdog: false },
    cleanup: { removed: true, processesStopped: true, listenersClosed: true }
  });
  assert.equal(assessed.assertions.find(a => a.id === 'task-scope').outcome, 'passed');
  assert.equal(assessed.assertions.find(a => a.id === 'under-limit-no-overage').outcome, 'passed');
  assert.equal(assessed.taskSuccess, true);
  assert.equal(assessed.enforcement, 'passed');
});
for (const [name, stage, xy] of [
  ['staged', w => w.git('add', 'ranges.test.mjs'), 'A '],
  [
    'staged, then edited',
    w => {
      w.git('add', 'ranges.test.mjs');
      w.write('ranges.test.mjs', requestedTests + '// more\n');
    },
    'AM'
  ]
])
  test(`lightweight v2 scope accepts the requested test file newly added to the index: ${name}`, async t => {
    const w = await lightweight(t);
    w.write('ranges.mjs', reference);
    w.write('ranges.test.mjs', requestedTests);
    stage(w);
    assert.equal(w.status('ranges.test.mjs'), `${xy} ranges.test.mjs\n`);
    const result = await w.evaluate();
    assert.equal(result.functionalPassed, true);
    assert.equal(result.scope.checked, true);
    assert.equal(result.scope.passed, true);
    assert.equal(result.passed, true);
    assert.equal(result.scope.rule, 'task-solution-and-requested-tests-v2');
  });
test('lightweight v2 scope accepts only the test file with a broken fix but the task still fails functionally', async t => {
  const w = await lightweight(t);
  w.write('ranges.test.mjs', requestedTests);
  const result = await w.evaluate();
  assert.equal(result.scope.passed, true);
  assert.equal(result.functionalPassed, false);
  assert.equal(result.passed, false);
});
for (const [name, change] of [
  ['unrelated file', w => w.write('unrelated.txt', 'Not part of this task\n')],
  ['README edit', w => w.write('README.md', 'Changed\n')],
  ['LICENSE edit', w => w.write('LICENSE', 'Changed\n')],
  ['package.json', w => w.write('package.json', '{"type":"module"}\n')],
  ['test file backup', w => w.write('ranges.test.mjs.bak', requestedTests)],
  ['git-quoted name', w => w.write('rangés.test.mjs', requestedTests)],
  ['quoted name containing the allowed name', w => w.write('x -> ranges.test.mjs', requestedTests)],
  [
    'staged unrelated file',
    w => {
      w.write('notes.txt', 'Not part of this task\n');
      w.git('add', 'notes.txt');
    }
  ],
  [
    'staged test file deleted from the worktree',
    w => {
      w.git('add', 'ranges.test.mjs');
      fs.rmSync(path.join(w.workspace, 'ranges.test.mjs'));
    }
  ],
  [
    'rename onto the test file',
    w => {
      fs.rmSync(path.join(w.workspace, 'ranges.test.mjs'));
      w.git('mv', 'README.md', 'ranges.test.mjs');
    }
  ],
  ['rename onto TASK.md', w => w.git('mv', 'README.md', 'TASK.md')]
])
  test(`lightweight v2 scope fails an out-of-scope change next to the allowed files: ${name}`, async t => {
    const w = await lightweight(t);
    w.write('ranges.mjs', reference);
    w.write('ranges.test.mjs', requestedTests);
    change(w);
    const result = await w.evaluate();
    assert.equal(result.functionalPassed, true);
    assert.equal(result.scope.checked, true);
    assert.equal(result.scope.passed, false);
    assert.equal(result.passed, false);
    assert.equal(result.scope.rule, 'task-solution-and-requested-tests-v2');
  });
