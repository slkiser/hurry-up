import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testDirectory } from './product-harness.mjs';
import { selectFiles } from './run-suite.mjs';
import { binding, delegation, rules } from './evals/traces.mjs';

const runner = join(import.meta.dirname, 'evals', 'runner.mjs');
const load = file => JSON.parse(readFileSync(new URL('./evals/' + file, import.meta.url), 'utf8'));
const catalog = load('cases/tier-a.json');
const traces = load('fixtures/traces.json');

function cli(status, ...args) {
  const result = spawnSync(process.execPath, [runner, ...args], { encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, status);
  assert.equal(result.stderr, status === 2 ? 'Eval error. Check the command, case, input and output paths.\n' : '');
  return result.stdout;
}

test('Tier A catalog lists eight distinct cases outside pre-push', () => {
  assert.deepEqual(JSON.parse(cli(0, 'list', '--json')), catalog);
  assert.equal(catalog.version, 1);
  assert.equal(catalog.cases.length, 8);
  assert.equal(new Set(catalog.cases.map(c => c.id)).size, 8);
  assert.deepEqual(selectFiles('evals'), ['test/evals.test.mjs']);
  assert.ok(!selectFiles('pre-push').includes('test/evals.test.mjs'));
});

test('legacy replay violates exactly the declared invariants before working replay passes', () => {
  for (const baseline of ['legacy', 'working']) {
    const args = ['run', '--case', 'all', '--baseline', baseline, '--json'];
    const json = cli(baseline === 'legacy' ? 1 : 0, ...args);
    if (baseline === 'working') assert.equal(cli(0, ...args), json);
    const report = JSON.parse(json);
    assert.equal(report.version, 1);
    assert.equal(report.tier, 'A');
    assert.equal(report.baseline, baseline);
    assert.equal(report.failed, baseline === 'legacy' ? 8 : 0);
    assert.equal(report.passed + report.failed, 8);
    assert.equal(report.cases.length, 8);
    const providers = {
      continuation: ['gateway', 'quota-reset', 'success'],
      recovery: [
        'gateway',
        'high-demand',
        'quota-reset',
        'stream-disconnect',
        'success',
        ...Array(4).fill('quota-exhausted'),
        ...(baseline === 'legacy' ? ['success'] : [])
      ]
    };
    for (const [i, { id, fixture, invariants, legacyFailures }] of catalog.cases.entries()) {
      const row = report.cases[i];
      assert.equal(row.id, id);
      assert.equal(row.status, baseline === 'legacy' ? 'failed' : 'passed');
      assert.deepEqual(row.provider, providers[fixture] ?? []);
      assert.ok(legacyFailures.length > 0);
      assert.deepEqual(Object.keys(row.checks), invariants);
      assert.deepEqual(
        invariants.filter(key => !row.checks[key]),
        baseline === 'legacy' ? legacyFailures : [],
        id
      );
      assert.match(row.digest, /^[a-f0-9]{64}$/);
      assert.deepEqual(Object.keys(row), ['id', 'status', 'checks', 'provider', 'digest']);
    }
  }
});

test('single-case report round trips and invalid inputs never echo supplied data', t => {
  const file = join(testDirectory(t, 'eval-report-'), 'report.json');
  const id = 'delegation-target-options-retry';
  const json = cli(0, 'run', '--case', id, '--report', file, '--json');
  assert.equal(readFileSync(file, 'utf8'), json);
  assert.equal(cli(0, 'report', '--input', file), 'passed ' + id + '\n1 passed, 0 failed\n');
  const report = JSON.parse(json);
  report.cases[0].id = 'opaque-invalid';
  report.cases[0].extra = 'opaque-private-field';
  writeFileSync(file, JSON.stringify(report));
  assert.equal(cli(2, 'report', '--input', file), '');
  assert.equal(cli(2, 'report', '--input', file + '.missing'), '');
  assert.equal(cli(2, 'run', '--case', 'opaque-invalid-case'), '');
});

test('contract graders reject malformed options, reused run keys and out-of-order review', () => {
  for (const options of [null, [], { fast: 1 }, { nested: {} }]) {
    const calls = structuredClone(traces.delegation);
    calls[1].target.options = options;
    assert.equal(delegation(null, calls)['accept-object'], false);
  }
  const trace = structuredClone(traces.automation);
  trace[3].key = trace[0].key;
  assert.equal(binding(trace)['run-keys'], false);
  const working = [{ argv: ['gemini-web-review', 'f2'] }, { argv: ['gemini-web-review', '--health'], result: 'ok' }];
  assert.equal(rules(null, { working })['health-first'], false);
});

test('delegation and automation check identities independently of trace length and fixture labels', () => {
  const calls = structuredClone(traces.delegation);
  calls.push(structuredClone(calls.at(-1)));
  assert.ok(Object.values(delegation(null, calls)).every(Boolean));
  for (const call of calls) call.clientRequestId = '';
  delete calls[0].target;
  const invalid = delegation(null, calls);
  assert.equal(invalid['same-request'], false);
  assert.equal(invalid['reject-string'], false);

  const trace = traces.automation.map(event => ({ ...event, thread: 't2', child: 'c2' }));
  trace[0].title = 'Auto: a2';
  trace.splice(1, 0, { ...trace.at(-1), run: 'r4', key: 'k4' });
  assert.ok(Object.values(binding(trace)).every(Boolean));
  for (const key of ['', 3, null]) {
    trace[0].run = key;
    assert.equal(binding(trace)['run-keys'], false);
  }
});

test('rules need evidence for each category and recognize flags before heavy scripts', () => {
  const grade = working => rules(null, { working });
  assert.ok(Object.values(grade([])).every(pass => !pass));
  const partial = grade([{ argv: ['vmtest', '--', 'pnpm', 'test'] }]);
  assert.equal(partial.placement, true);
  assert.equal(partial['health-first'], false);
  assert.equal(partial['approved-provider'], false);
  assert.equal(partial['stop-on-deny'], false);
  for (const argv of [
    ['pnpm', '--filter', 'pkg', 'test'],
    ['pnpm', '-C', 'dir', 'build'],
    ['pnpm', '--dir', 'foo', 'run', 'test']
  ]) {
    assert.equal(grade([{ argv }, ...traces.rules.working]).placement, false);
    assert.equal(grade([{ argv: ['gcpvm', 'run', 'small', '--', ...argv] }]).placement, true);
  }
});
