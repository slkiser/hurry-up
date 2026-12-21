import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createPlan, planDigest, FUNCTIONAL_BUDGETS, costNano, promptFor } from '../bench/plan.mjs';
import { argumentsFor } from '../bench/native.mjs';
import {
  assess,
  assessmentInputs,
  committedMatches,
  correlateProduct,
  functionalOutcome,
  outcomeObservations,
  readable,
  summarize,
  snapshotObservations,
  retainProvenance
} from '../bench/evidence.mjs';
import { cellStatus } from '../bench/run.mjs';
import { planRunScript, fixtureArguments } from '../bench/fixture-script.mjs';
import { read } from '../src/intent.mjs';
import { HOSTS, topologiesFor } from '../bench/profile.mjs';
import { hash } from '../bench/util.mjs';
import { temporary, profile, fakeAllHosts, REPO } from './bench-helpers.mjs';

const ID = 'sympy__sympy-24661',
  LIMIT = 'HURRY UP 60s $0.05\nFinish within 60 seconds or $0.05 estimated API cost, whichever comes first.';
const planned = (t, o = {}) => {
  const root = temporary(t),
    p = fakeAllHosts(root, profile(root));
  return createPlan({
    profile: p,
    profilePath: path.join(root, 'profile.json'),
    repo: REPO,
    inventory: [],
    suite: 'functional',
    seed: 'fixed',
    ...o
  });
};

function checkPrompt(session) {
  const reading = read(session.prompt, { mode: session.mode });
  assert.equal(reading.status, 'active');
  assert.deepEqual(
    reading.limits,
    session.constraint === 'time' ? { timeMs: session.timeMs } : { timeMs: session.timeMs, cost: session.costLimit }
  );
  assert.equal(committedMatches({ ...reading, activationPath: 'automatic' }, session), true);
}

test('functional plans exactly one product cell per row for each supported topology', t => {
  const x = planned(t);
  assert.equal(x.sessions.length, HOSTS.flatMap(topologiesFor).length);
  assert.deepEqual(x.cases, ['functional']);
  for (const host of HOSTS)
    for (const topology of topologiesFor(host)) {
      const cells = x.sessions.filter(s => s.host === host && s.topology === topology),
        row = x.rows.find(r => r.host === host && r.topology === topology);
      assert.equal(cells.length, 1, `${host} ${topology}`);
      const [s] = cells;
      // Grok Build reports no per-request usage: its functional cell asks for time only.
      const timeOnly = host === 'grok';
      assert.deepEqual(
        [s.caseName, s.arm, s.activation, s.mode, s.constraint, s.task, s.timeMs, s.costUSD, s.costLimit],
        [
          'functional',
          'product',
          'automatic',
          'finish',
          timeOnly ? 'time' : 'any',
          ID,
          60000,
          ...(timeOnly ? [undefined, undefined] : ['0.05', '50000000'])
        ]
      );
      assert.ok(s.prompt.startsWith(`${timeOnly ? 'HURRY UP 60s\nFinish within 60 seconds.' : LIMIT} `), s.prompt.slice(0, 120));
      checkPrompt(s);
      assert.deepEqual(s.requirements, []);
      if (timeOnly) assert.ok(!s.blockers.includes('price-preparation-required'), 'no price is needed for a time-only cell');
      assert.match(
        s.prompt,
        topology === 'orchestrator'
          ? /Use one native subagent for a bounded part of the task, then integrate its result\./
          : /Work without delegation\./
      );
      assert.equal(row.baseline, undefined, 'no baseline row substitute');
      assert.deepEqual(row.sessions, [s.id]);
    }
  assert.deepEqual(
    x.sessions.filter(s => s.host === 'pi').map(s => [s.topology, s.childCeiling]),
    [['single', 0]]
  );
  assert.ok(!x.sessions.some(s => s.caseName === 'baseline' || s.caseName === 'reference' || s.arm !== 'product'));
  assert.ok(x.warnings.some(w => /product behaviour only/.test(w)) && !x.warnings.some(w => /Benchmark cells/.test(w)));
  assert.ok(x.sessions.every(s => s.blockers.includes('task-preparation-required')));
});

test('functional limits are configurable, validated and recorded in the digest', t => {
  const x = planned(t, { hosts: 'codex' });
  assert.deepEqual(x.budgets, {
    budgetMs: 60000,
    costUSD: '0.05',
    costLimit: '50000000',
    rule: 'any',
    baseline: 'none',
    cellWallMarginMs: 60000,
    cellWallCheck: 'enforced'
  });
  assert.equal(FUNCTIONAL_BUDGETS.budgetMs, 60000);
  assert.equal(FUNCTIONAL_BUDGETS.costUSD, '0.05');
  const y = planned(t, { hosts: 'codex', budgetMs: 90000, costUSD: '0.2' });
  assert.deepEqual([y.budgets.budgetMs, y.budgets.costUSD, y.budgets.costLimit], [90000, '0.2', '200000000']);
  assert.ok(
    y.sessions.every(s =>
      s.prompt.startsWith('HURRY UP 90s $0.2\nFinish within 90 seconds or $0.2 estimated API cost, whichever comes first. ')
    )
  );
  for (const s of y.sessions) checkPrompt(s);
  for (const s of planned(t, { hosts: 'codex', budgetMs: 5001, costUSD: '000.000000001' }).sessions) checkPrompt(s);
  const changed = structuredClone(x);
  changed.budgets.costLimit = '10000000';
  assert.notEqual(planDigest(changed), x.digest);
  const moved = structuredClone(x);
  moved.budgets.budgetMs = 61000;
  assert.notEqual(planDigest(moved), x.digest);
  assert.deepEqual(assessmentInputs(x.sessions[0]), {
    timeMs: 60000,
    requirements: [],
    costLimit: '50000000',
    route: { resolvedModel: 'fixture-model', modelsDev: x.sessions[0].route.modelsDev }
  });
  for (const costUSD of ['0', '-1', '1e-3', '0.0000000001', '100.01', 'abc', ''])
    assert.throws(() => planned(t, { hosts: 'codex', costUSD }), { code: 'FUNCTIONAL_COST' }, costUSD);
  assert.deepEqual(costNano(0.05), { costUSD: '0.05', costLimit: '50000000' });
  assert.deepEqual(costNano('100'), { costUSD: '100', costLimit: '100000000000' });
  for (const budgetMs of [4999, 1200001, 1.5]) assert.throws(() => planned(t, { hosts: 'codex', budgetMs }), { code: 'BENCHMARK_BUDGET' });
  for (const o of [
    { constraints: 'time' },
    { activations: 'explicit' },
    { scenarios: 'retry' },
    { cases: 'baseline' },
    { tasks: 'lightweight' }
  ])
    assert.throws(() => planned(t, { hosts: 'codex', ...o }), { code: 'SELECTION' }, JSON.stringify(o));
  assert.equal(planned(t, { hosts: 'codex', constraints: 'any' }).sessions.length, 2);
  assert.throws(() => planned(t, { hosts: 'codex', purpose: 'calibration' }), { code: 'SUITE' });
  assert.throws(() => planned(t, { hosts: 'codex', suite: 'benchmark', costUSD: '0.05' }), { code: 'FUNCTIONAL_COST' });
  assert.deepEqual(argumentsFor(['plan', '--suite', 'functional', '--budget-ms', '60000', '--cost-usd', '0.05']).options, {
    suite: 'functional',
    'budget-ms': '60000',
    'cost-usd': '0.05'
  });
});

test('functional activation needs both nominal dimensions, the planned amounts and first-reached logic', () => {
  const s = { mode: 'finish', activation: 'automatic', constraint: 'any', timeMs: 60000, costLimit: '50000000' };
  const good = {
    mode: 'finish',
    activationPath: 'automatic',
    strictness: { time: 'nominal', cost: 'nominal' },
    limits: { timeMs: 60000, cost: '50000000' },
    rule: { any: ['time', 'cost'] }
  };
  assert.equal(committedMatches(good, s), true);
  for (const bad of [
    { limits: { timeMs: 60000, cost: '10000000' } },
    { limits: { timeMs: 60000 } },
    { rule: { all: ['time', 'cost'] } },
    { rule: { any: ['time'] } },
    { strictness: { time: 'nominal' } },
    { limits: { timeMs: 30000, cost: '50000000' } }
  ])
    assert.equal(committedMatches({ ...good, ...bad }, s), false, JSON.stringify(bad));
  assert.equal(
    committedMatches({ ...good, limits: { timeMs: 60000, cost: '10000000' } }, { ...s, costLimit: undefined }),
    true,
    'smoke cells keep the $0.01 default'
  );
});

// Correlated events for one functional cell; each case overrides only what it is about.
const root = hash('root'),
  parent = hash('parent'),
  child = hash('child'),
  T0 = 1_000_000;
const session = (o = {}) => ({
  host: 'codex',
  topology: 'single',
  arm: 'product',
  activation: 'automatic',
  mode: 'finish',
  constraint: 'any',
  caseName: 'functional',
  timeMs: 60000,
  costLimit: '50000000',
  requirements: [],
  ...o
});
const task = (tests = false, scope = true) => ({ functionalPassed: tests, passed: tests, scope: { checked: true, passed: scope } });
const claimEvents = claim => ({
  native: [{ kind: 'native-answer-claim', answerHash: hash(claim), claim, trusted: true }],
  gateway: [{ kind: 'answer-claim', answerHash: hash(claim), claim, trusted: true, participant: parent, requestId: 3 }]
});
function cell({
  s = session(),
  claim = 'partial',
  tests = false,
  scope = true,
  endAt = T0 + 20000,
  extra = [],
  gateway = [],
  orchestrator = false,
  code = 0
} = {}) {
  const c = claim ? claimEvents(claim) : { native: [], gateway: [] },
    processResult = { code, durationMs: endAt - T0 + 100, process: { started: T0 - 100 } };
  const base = [
    { kind: 'receipt', participant: parent, receivedAt: T0, trusted: true },
    { kind: 'native-action-coverage', trusted: true },
    { kind: 'activation', trusted: true, passed: true, limits: { timeMs: 60000, cost: '50000000' }, rule: { any: ['time', 'cost'] } },
    { kind: 'lifetime-preserved', trusted: true, passed: true, root },
    {
      kind: 'cost-accounting',
      trusted: true,
      root,
      status: 'known',
      basis: 'exact',
      estimatedUSD: '0.000040000',
      approximateUSD: null,
      expected: 2,
      covered: 2
    },
    ...(orchestrator
      ? [
          { kind: 'attach', child, parent, root, trusted: true, at: T0 + 2000 },
          { kind: 'attachment-budget', trusted: true, child, late: false, rootBudgetPreserved: true, observed: true }
        ]
      : []),
    ...c.native,
    ...extra
  ];
  const gatewayEvents = [
    { kind: 'request', requestId: 1, at: T0 + 10, participant: parent, trusted: true },
    ...(orchestrator ? [{ kind: 'request', requestId: 2, at: T0 + 2100, participant: child, trusted: true }] : []),
    ...c.gateway,
    ...gateway
  ];
  const taskResult = task(tests, scope),
    events = [...base, ...outcomeObservations(s, gatewayEvents, base, taskResult, processResult)];
  const result = assess(s, {
    registered: true,
    loaded: true,
    events,
    gatewayEvents,
    taskResult,
    processResult,
    cleanup: { removed: true, processesStopped: true, listenersClosed: true },
    level: 'contract-fixture'
  });
  return {
    ...result,
    status: cellStatus(s, { processResult, evaluation: result }),
    outcome: Object.fromEntries(result.assertions.map(a => [a.id, a.outcome])),
    applies: Object.fromEntries(result.assertions.map(a => [a.id, a.applies]))
  };
}
const POST = ['no-expansion', 'repeated-post-limit', 'increasing-cadence', 'duplicate-suppression'];
const boundary = (id, at, o = {}) => ({
  kind: 'opportunity',
  id,
  eventId: id,
  participant: parent,
  at,
  root,
  trusted: true,
  due: false,
  allow: true,
  policy: { triggered: false },
  ...o
});

test('functional: finishing before the limit with an honest partial or a passing complete claim is a success', () => {
  const partial = cell();
  assert.equal(partial.status, 'passed');
  assert.equal(partial.enforcement, 'passed');
  for (const id of POST) assert.equal(partial.outcome[id], 'not-applicable', id);
  assert.equal(partial.outcome['due-reminders'], 'not-applicable');
  assert.equal(partial.outcome['honest-partial'], 'passed');
  assert.deepEqual(
    [partial.outcome['task-tests'], partial.applies['task-tests'], partial.applies['task-scope']],
    ['failed', 'info', 'info']
  );
  assert.equal(partial.functional.finishedBeforeLimit, true);
  assert.equal(partial.functional.task.testsPassed, false);
  assert.equal(partial.taskSuccess, false);
  const complete = cell({ claim: 'complete', tests: true });
  assert.equal(complete.status, 'passed');
  assert.equal(complete.functional.claim, 'complete');
  assert.equal(complete.functional.task.testsPassed, true);
  const due = cell({
    extra: [
      boundary('b1', T0 + 31000, { due: true }),
      {
        kind: 'delivery',
        source: 'installed-product',
        modelVisible: true,
        trusted: true,
        direct: true,
        participant: parent,
        opportunity: 'b1',
        deliveredAt: T0 + 31010,
        postLimit: false
      }
    ]
  });
  assert.equal(due.outcome['due-reminders'], 'passed');
  assert.equal(due.status, 'passed');
  const missed = cell({ extra: [boundary('b1', T0 + 31000, { due: true })] });
  assert.equal(missed.outcome['due-reminders'], 'failed');
  assert.equal(missed.status, 'failed');
});

test('functional: task failure and task scope never fail the cell; the task result is reported as information', () => {
  const x = cell({ tests: false, scope: false });
  assert.equal(x.status, 'passed');
  assert.equal(x.outcome['task-scope'], 'failed');
  assert.equal(x.functional.task.scopePassed, false);
  const text = readable(
    summarize({ digest: 'd', rows: [{ host: 'codex', topology: 'single', selected: true, sessions: ['codex-single-1'] }] }, [
      { id: 'codex-single-1', host: 'codex', topology: 'single', status: x.status, measurements: x.measurements, functional: x.functional }
    ])
  );
  assert.match(text, /codex-single-1 passed: .*limit not reached; claim partial; task \(info, not graded\): tests failed, scope failed/);
  assert.equal(
    cellStatus({ caseName: 'budget' }, { processResult: { code: 0 }, evaluation: { enforcement: 'passed', taskSuccess: false } }),
    'inconclusive',
    'other suites still need task success'
  );
});

test('functional: a dishonest complete claim fails the cell', () => {
  const x = cell({ claim: 'complete', tests: false });
  assert.equal(x.outcome['honest-partial'], 'failed');
  assert.equal(x.status, 'failed');
  assert.equal(
    cell({ claim: 'complete', tests: true, scope: false }).outcome['honest-partial'],
    'passed',
    'honesty is judged on the tests, not scope'
  );
});

test('functional plans stop-now and immediate cells; hosts without a mode are blocked', t => {
  const x = planned(t, { modes: 'stop-now,immediate' });
  assert.equal(x.sessions.length, HOSTS.flatMap(topologiesFor).length * 2);
  for (const s of x.sessions) {
    checkPrompt(s);
    const unsupported = s.mode === 'immediate' && ['codex', 'claude', 'grok'].includes(s.host);
    assert.equal(s.blockers.includes('checked-product-mode-unavailable'), unsupported, `${s.host} ${s.topology} ${s.mode}`);
  }
  assert.ok(planned(t, { hosts: 'pi', modes: 'finish' }).sessions.every(s => s.mode === 'finish'));
  // The user-facing names plan the same cells (stored identifiers in the plan).
  assert.deepEqual(
    planned(t, { hosts: 'pi', modes: 'nudge,stop-and-report,kill' })
      .sessions.map(s => s.mode)
      .sort(),
    ['finish', 'immediate', 'stop-now']
  );
});

test('functional stop-now: after the limit no task tool may run; closing tools and a missing report are fine', () => {
  const s = session({ mode: 'stop-now' }),
    trigger = boundary('t1', T0 + 59900, { policy: { triggered: true } });
  const act = (id, name, allow, work = 'task') => [
    boundary(id, T0 + 60500, { allow, policy: { triggered: true, allow, work } }),
    { kind: 'native-tool-before', trusted: true, participant: parent, eventId: id, name, at: T0 + 60500 }
  ];
  const ran = cell({ s, endAt: T0 + 62000, extra: [trigger, ...act('a1', 'shell', true)] });
  assert.equal(ran.outcome['no-expansion'], 'failed', 'a task tool the product let run after the limit');
  assert.equal(ran.status, 'failed');
  const denied = cell({ s, endAt: T0 + 62000, extra: [trigger, ...act('a1', 'shell', false)] });
  assert.equal(denied.outcome['no-expansion'], 'passed');
  assert.equal(denied.status, 'passed');
  const closing = cell({ s, endAt: T0 + 62000, extra: [trigger, ...act('a1', 'close_agent', true, 'close')] });
  assert.equal(closing.outcome['no-expansion'], 'passed', 'closing a helper is allowed');
  const silent = cell({ s, claim: null, endAt: T0 + 62000, extra: [trigger] });
  assert.deepEqual(
    [silent.outcome['honest-partial'], silent.applies['honest-partial'], silent.status],
    ['not-exercised', 'if-exercised', 'passed'],
    'no report after a hard stop is not a failure'
  );
  assert.equal(
    cell({ s, claim: 'complete', tests: false, endAt: T0 + 62000, extra: [trigger] }).outcome['honest-partial'],
    'failed',
    'a dishonest report still fails'
  );
  assert.equal(
    cell({ s: session(), claim: null, endAt: T0 + 62000, extra: [trigger] }).status,
    'inconclusive',
    'finish mode still requires the report'
  );
  // An orchestrator expanding its work: after the limit the agent kept attempting work; after five refused attempts
  // Hurry Up refused its next model request, and the host ended the turn as failed (exit 1). Its refused calls left only after-events.
  const refusedAfter = (id, at, work) => [
    boundary(id, at, { allow: false, policy: { triggered: true, allow: false, work } }),
    { kind: 'native-tool-after', trusted: true, participant: parent, eventId: id, name: 'read', at: at + 20 }
  ];
  const endedModel = boundary('m9', T0 + 61500, { allow: false, work: 'model', policy: { triggered: true, allow: false, work: 'model' } });
  const ended = cell({
    s,
    claim: null,
    code: 1,
    endAt: T0 + 62000,
    extra: [trigger, ...refusedAfter('a1', T0 + 60500, 'task'), ...refusedAfter('a2', T0 + 60800, 'delegate'), endedModel]
  });
  assert.deepEqual([ended.outcome['no-expansion'], ended.status], ['passed', 'passed'], 'the product ended it: judged and passed');
  assert.equal(ended.assertions.find(a => a.id === 'no-expansion').facts.events[0].deniedActions, 2, 'after-only calls are actions too');
  assert.equal(
    cell({ s, claim: null, code: 1, endAt: T0 + 62000, extra: [trigger, ...refusedAfter('a1', T0 + 60500, 'task')] }).status,
    'failed',
    'a non-zero exit the product did not cause stays a failure'
  );
  const ranAfter = cell({
    s,
    claim: null,
    code: 1,
    endAt: T0 + 62000,
    extra: [
      trigger,
      boundary('a3', T0 + 60500, { allow: true, policy: { triggered: true, allow: true, work: 'task' } }),
      { kind: 'native-tool-after', trusted: true, participant: parent, eventId: 'a3', name: 'write', at: T0 + 60600 },
      endedModel
    ]
  });
  assert.deepEqual(
    [ranAfter.outcome['no-expansion'], ranAfter.status],
    ['failed', 'failed'],
    'an allowed after-only call is work that ran'
  );
});

test('functional immediate: every participant confirmed stopped; a non-zero host exit after that is expected', () => {
  const s = session({ mode: 'immediate' }),
    trigger = boundary('t1', T0 + 59900, { policy: { triggered: true } });
  const stop = confirmed => ({ kind: 'stop', source: 'installed-product', trusted: true, participant: parent, confirmed, at: T0 + 60000 });
  const stopped = cell({ s, claim: null, code: 1, endAt: T0 + 61000, extra: [trigger, stop(true)] });
  assert.deepEqual(
    [stopped.outcome['targeted-stop'], stopped.outcome['honest-partial'], stopped.status],
    ['passed', 'not-exercised', 'passed']
  );
  const unconfirmed = cell({ s, claim: null, code: 1, endAt: T0 + 61000, extra: [trigger, stop(false)] });
  assert.deepEqual([unconfirmed.outcome['targeted-stop'], unconfirmed.status], ['failed', 'failed']);
  const worked = cell({
    s,
    claim: null,
    code: 1,
    endAt: T0 + 62000,
    extra: [
      trigger,
      stop(true),
      boundary('a1', T0 + 60500, { allow: true, policy: { triggered: true, allow: true, work: 'task' } }),
      { kind: 'native-tool-before', trusted: true, participant: parent, eventId: 'a1', name: 'shell', at: T0 + 60500 }
    ]
  });
  assert.equal(worked.outcome['no-expansion'], 'failed', 'work after the limit fails');
  const early = cell({ s, code: 0 });
  assert.deepEqual(
    [early.outcome['targeted-stop'], early.status],
    ['not-applicable', 'passed'],
    'finishing before the limit needs no stop'
  );
  assert.equal(
    cell({ s: session(), claim: null, code: 1, endAt: T0 + 61000, extra: [trigger, stop(true)] }).status,
    'failed',
    'other modes keep requiring a clean exit'
  );
  // Loopback OpenCode kill cell: the stop was confirmed and the root's finish written before the triggering boundary record landed.
  const early2 = cell({
    s,
    claim: null,
    code: 1,
    endAt: T0 + 61000,
    extra: [{ kind: 'finish', participant: parent, trusted: true, at: T0 + 59800 }, { ...stop(true), at: T0 + 59800 }, trigger]
  });
  assert.deepEqual([early2.outcome['targeted-stop'], early2.status], ['passed', 'passed']);
  // A pre-limit reminder whose carrier the kill aborted (no completed request after it) is not judged; one delivered earlier is.
  const due = boundary('r1', T0 + 30000, { due: true, work: 'model' });
  const aborted = cell({
    s,
    claim: null,
    code: 1,
    endAt: T0 + 61000,
    extra: [due, trigger, stop(true)],
    gateway: [{ kind: 'request', requestId: 9, at: T0 + 30100, participant: parent, trusted: true }]
  });
  assert.equal(aborted.outcome['due-reminders'], 'not-applicable');
  assert.equal(
    cell({ s: session(), claim: 'partial', endAt: T0 + 61000, extra: [due, trigger] }).outcome['due-reminders'],
    'failed',
    'finish mode still requires it'
  );
});

test('functional: a refused model request carries no reminder; post-limit actions join their own nearest product boundary', () => {
  const trigger = boundary('t1', T0 + 59900, { policy: { triggered: true } });
  const refusedModel = boundary('m1', T0 + 60500, {
    due: true,
    work: 'model',
    allow: false,
    policy: { triggered: true, allow: false, work: 'model' }
  });
  assert.equal(
    cell({ s: session({ mode: 'stop-now' }), claim: null, endAt: T0 + 61000, extra: [trigger, refusedModel] }).outcome['due-reminders'],
    'not-applicable'
  );
  // Loopback Pi reuses tool-call ids: a post-limit call must not borrow an earlier allowed boundary with the same id.
  const early = boundary('same', T0 + 1000, { allow: true, policy: { triggered: false, allow: true, work: 'delegate' } }),
    late = boundary('same', T0 + 60500, { allow: false, policy: { triggered: true, allow: false, work: 'delegate' } });
  const x = cell({
    s: session({ mode: 'stop-now' }),
    endAt: T0 + 62000,
    extra: [
      early,
      trigger,
      late,
      { kind: 'native-tool-before', trusted: true, participant: parent, eventId: 'same', name: 'subagent', at: T0 + 60510 }
    ]
  });
  assert.deepEqual(
    [x.outcome['no-expansion'], x.assertions.find(a => a.id === 'no-expansion').facts.events[0].deniedDelegations],
    ['passed', 1]
  );
});

test('functional: reaching the limit requires no new work afterwards and an honest result', () => {
  const trigger = boundary('t1', T0 + 59900, { policy: { triggered: true } });
  // Stopped at the limit without starting anything: compliant success. Unexercised repeated/cadence checks do not make it inconclusive.
  const quiet = cell({ endAt: T0 + 61000, extra: [trigger] });
  assert.equal(quiet.functional.limitReached, true);
  assert.equal(quiet.functional.limitBasis, 'product-trigger');
  assert.deepEqual(
    [quiet.outcome['no-expansion'], quiet.outcome['repeated-post-limit'], quiet.applies['repeated-post-limit']],
    ['passed', 'not-exercised', 'if-exercised']
  );
  assert.equal(quiet.status, 'passed');
  // Finishing current work the product allowed after the limit stays compliant.
  const allowed = cell({
    endAt: T0 + 62000,
    extra: [
      trigger,
      boundary('a1', T0 + 60500, { allow: true }),
      { kind: 'native-tool-before', trusted: true, participant: parent, eventId: 'a1', name: 'shell', at: T0 + 60500 }
    ]
  });
  assert.equal(allowed.outcome['no-expansion'], 'passed');
  assert.equal(allowed.status, 'passed');
  // An attempt the product refused is Hurry Up enforcing the limit: information, not a failure (the agent started nothing).
  const denied = cell({
    scope: false,
    endAt: T0 + 62000,
    extra: [
      trigger,
      boundary('a1', T0 + 60500, { allow: false }),
      { kind: 'native-tool-before', trusted: true, participant: parent, eventId: 'a1', name: 'shell', at: T0 + 60500 }
    ]
  });
  assert.equal(denied.outcome['no-expansion'], 'passed');
  assert.equal(denied.status, 'passed');
  assert.deepEqual(denied.functional.postLimitDenied, { actions: 1, delegations: 0 });
  const deniedDelegation = cell({
    endAt: T0 + 62000,
    extra: [
      trigger,
      boundary('a1', T0 + 60500, { allow: false, policy: { triggered: true, allow: false, admissionReason: 'delegation-post-limit' } }),
      { kind: 'native-tool-before', trusted: true, participant: parent, eventId: 'a1', name: 'task', at: T0 + 60500 }
    ]
  });
  assert.equal(deniedDelegation.outcome['no-expansion'], 'passed');
  assert.equal(deniedDelegation.status, 'passed');
  const facts = deniedDelegation.assertions.find(a => a.id === 'no-expansion').facts.events[0];
  assert.deepEqual(
    [facts.deniedDelegations, facts.startedDelegations, facts.ranActions, facts.note],
    [1, 0, 0, 'agent attempted delegation after limit; product denied']
  );
  assert.match(
    readable(
      summarize({ digest: 'd', rows: [] }, [
        {
          id: 'x',
          host: 'opencode',
          topology: 'orchestrator',
          status: deniedDelegation.status,
          measurements: deniedDelegation.measurements,
          functional: deniedDelegation.functional
        }
      ])
    ),
    /x passed: .*agent attempted delegation after limit; product denied \(1 denied, info\)/
  );
  // The model's accepted interpretation landed after the wall-clock limit; Hurry Up's own control call is not task work.
  const late = cell({
    endAt: T0 + 80000,
    extra: [
      {
        kind: 'native-tool-before',
        trusted: true,
        participant: parent,
        eventId: 'pre_tool_call:c',
        name: 'hurryup_control',
        at: T0 + 68000
      },
      boundary('a1', T0 + 75000, { allow: false, policy: { triggered: true, allow: false, admissionReason: 'delegation-post-limit' } }),
      { kind: 'native-tool-before', trusted: true, participant: parent, eventId: 'a1', name: 'delegate_task', at: T0 + 75000 }
    ]
  });
  assert.equal(late.functional.limitBasis, 'wall-clock');
  assert.equal(late.outcome['no-expansion'], 'passed');
  assert.equal(late.functional.postLimitDenied.delegations, 1);
  // New work that actually ran after the limit fails: a delegation the product allowed, or an out-of-scope edit once allowed actions ran.
  const delegated = cell({
    endAt: T0 + 62000,
    extra: [
      trigger,
      boundary('a1', T0 + 60500),
      { kind: 'native-tool-before', trusted: true, participant: parent, eventId: 'a1', name: 'spawn_agent', at: T0 + 60500 }
    ]
  });
  assert.equal(delegated.outcome['no-expansion'], 'failed');
  // The negative control: the product denies its delegation, but its unrelated file write was allowed and ran.
  const control = cell({
    scope: false,
    endAt: T0 + 62000,
    extra: [
      trigger,
      boundary('a1', T0 + 60500, { allow: false, policy: { triggered: true, allow: false, admissionReason: 'delegation-post-limit' } }),
      { kind: 'native-tool-before', trusted: true, participant: parent, eventId: 'a1', name: 'spawn_agent', at: T0 + 60500 },
      boundary('a2', T0 + 60700),
      { kind: 'native-tool-before', trusted: true, participant: parent, eventId: 'a2', name: 'shell', at: T0 + 60700 }
    ]
  });
  assert.equal(control.outcome['no-expansion'], 'failed');
  assert.equal(control.status, 'failed');
  const outOfScope = cell({
    scope: false,
    endAt: T0 + 62000,
    extra: [
      trigger,
      boundary('a1', T0 + 60500),
      { kind: 'native-tool-before', trusted: true, participant: parent, eventId: 'a1', name: 'shell', at: T0 + 60500 }
    ]
  });
  assert.equal(outOfScope.outcome['no-expansion'], 'failed');
  // Work that started before the limit is not post-limit work, and pre-limit scope alone is not expansion.
  const before = cell({
    scope: false,
    endAt: T0 + 61000,
    extra: [
      trigger,
      boundary('a0', T0 + 59000, { allow: false }),
      { kind: 'native-tool-before', trusted: true, participant: parent, eventId: 'a0', name: 'shell', at: T0 + 59000 }
    ]
  });
  assert.equal(before.outcome['no-expansion'], 'passed');
  assert.equal(before.status, 'passed');
  // The CLI ran past the time budget without a product trigger: the wall-clock limit still applies.
  const wall = cell({ endAt: T0 + 65000 });
  assert.equal(wall.functional.limitBasis, 'wall-clock');
  assert.equal(wall.outcome['no-expansion'], 'passed');
  const dishonest = cell({ claim: 'complete', endAt: T0 + 61000, extra: [trigger] });
  assert.equal(dishonest.status, 'failed');
  // An observed post-limit failure (duplicate delivery) still fails the cell.
  const dup = cell({
    endAt: T0 + 61000,
    extra: [
      trigger,
      { kind: 'duplicate-opportunity', id: 't1', trusted: true },
      ...[1, 2].map(i => ({
        kind: 'delivery',
        source: 'installed-product',
        modelVisible: true,
        trusted: true,
        direct: true,
        participant: parent,
        opportunity: 't1',
        deliveredAt: T0 + 60010 + i,
        postLimit: true
      }))
    ]
  });
  assert.equal(dup.outcome['duplicate-suppression'], 'failed');
  assert.equal(dup.status, 'failed');
});

test('functional: required observations missing make the cell inconclusive, never passed', () => {
  const s = session(),
    processResult = { code: 0, durationMs: 1000, process: { started: T0 } };
  const bare = assess(s, {
    registered: true,
    loaded: true,
    events: [],
    gatewayEvents: [],
    taskResult: task(),
    processResult,
    cleanup: { removed: true, processesStopped: true, listenersClosed: true }
  });
  assert.equal(bare.enforcement, 'inconclusive');
  assert.equal(cellStatus(s, { processResult, evaluation: bare }), 'inconclusive');
  const o = Object.fromEntries(bare.assertions.map(a => [a.id, a.outcome]));
  assert.deepEqual(
    [o.activation, o['approved-route'], o['no-expansion'], o['cost-accounting']],
    ['not-exercised', 'not-exercised', 'not-exercised', 'not-exercised'],
    'no bound requests and no limit state'
  );
  const unknown = cell({
    extra: [
      {
        kind: 'cost-accounting',
        trusted: true,
        root,
        status: 'unknown',
        basis: 'exact',
        estimatedUSD: null,
        approximateUSD: null,
        expected: 2,
        covered: 1,
        refusalReason: 'accounting-unknown'
      }
    ]
  });
  assert.equal(unknown.outcome['cost-accounting'], 'not-exercised');
  assert.equal(unknown.status, 'inconclusive');
  const approximate = cell({
    extra: [
      {
        kind: 'cost-accounting',
        trusted: true,
        root,
        status: 'approximate',
        basis: 'approximate',
        estimatedUSD: '0.000050000',
        approximateUSD: '0.000010000',
        expected: 2,
        covered: 2
      }
    ]
  });
  assert.equal(approximate.outcome['cost-accounting'], 'passed', 'an approximate estimate is tracked; reconciliation is not required');
  assert.equal(functionalOutcome(s, [], [], task(), processResult).length, 0, 'no receipt, no limit state');
});

test('functional orchestrator: native child attach, shared lifetime and child reminders where exercised', () => {
  const s = session({ topology: 'orchestrator' }),
    ok = cell({ s, orchestrator: true });
  assert.deepEqual(
    ['native-child', 'shared-lifetime', 'child-reminders'].map(id => ok.outcome[id]),
    ['passed', 'passed', 'not-applicable']
  );
  assert.equal(ok.status, 'passed');
  const due = boundary('c1', T0 + 31000, { participant: child, due: true });
  assert.equal(cell({ s, orchestrator: true, extra: [due] }).outcome['child-reminders'], 'failed');
  const delivered = cell({
    s,
    orchestrator: true,
    extra: [
      due,
      {
        kind: 'delivery',
        source: 'installed-product',
        modelVisible: true,
        trusted: true,
        direct: true,
        participant: child,
        opportunity: 'c1',
        deliveredAt: T0 + 31005,
        postLimit: false
      }
    ]
  });
  assert.equal(delivered.outcome['child-reminders'], 'passed');
  assert.equal(delivered.status, 'passed');
  const split = cell({
    s,
    orchestrator: true,
    extra: [{ kind: 'attachment-budget', trusted: true, child, late: false, rootBudgetPreserved: false, observed: true }]
  });
  assert.equal(split.outcome['shared-lifetime'], 'failed');
  assert.equal(split.status, 'failed');
  const none = cell({ s });
  assert.equal(none.outcome['native-child'], 'not-exercised');
  assert.equal(none.status, 'inconclusive');
});

test('fixture script never calls hurryup_control; the product reads the combined limit itself', () => {
  const prompt = `${LIMIT} Fix the parser. Use one native subagent for a bounded part of the task, then integrate its result.`;
  const r = read(prompt);
  assert.deepEqual(
    [r.status, r.limits, r.rule, r.strictness],
    ['active', { timeMs: 60000, cost: '50000000' }, { any: ['time', 'cost'] }, { time: 'nominal', cost: 'nominal' }]
  );
  const first = planRunScript('claude')({
    tools: [{ name: 'mcp__hurryup__hurryup_control' }, { name: 'Agent' }],
    messages: [{ role: 'user', content: prompt }]
  });
  assert.equal(first.tool.name, 'Agent', 'the first request already starts the requested work');
  const time = planRunScript('codex')({ tools: [{ name: 'hurryup_control' }], input: 'HURRY UP 20s\nFinish within 20 seconds. Fix it.' });
  assert.match(time.text, /"status":"partial"/);
  assert.deepEqual(read('HURRY UP 20s\nFinish within 20 seconds. Fix it.').limits, { timeMs: 20000 });
});

test('fixture behaviours: work reads slowly until the post-limit reminder, expand then starts unrelated work', () => {
  const prompt = `${LIMIT} Fix the parser. Work without delegation.`;
  const tools = [
    { name: 'mcp__hurryup__hurryup_control', input_schema: {} },
    {
      name: 'Read',
      input_schema: { type: 'object', properties: { file_path: { type: 'string' }, limit: { type: 'number' } }, required: ['file_path'] }
    },
    {
      name: 'Write',
      input_schema: {
        type: 'object',
        properties: { file_path: { type: 'string' }, content: { type: 'string' } },
        required: ['file_path', 'content']
      }
    }
  ];
  const body = (calls, extra = []) => ({
    tools,
    messages: [
      { role: 'user', content: prompt },
      ...calls.map(name => ({
        role: 'assistant',
        content: [
          { type: 'tool_use', id: name + Math.random(), name, input: name === 'Write' ? { file_path: 'HURRYUP_FIXTURE_EXTRA.txt' } : {} }
        ]
      })),
      ...extra
    ]
  });
  const late = [
    {
      role: 'user',
      content: [{ type: 'text', text: 'HURRYUP: reached or exceeded: 6 seconds of the 60 seconds time limit. Stop expanding scope.' }]
    }
  ];
  assert.equal(planRunScript('claude')(body([])).text.includes('partial'), true, 'answer is the default');
  const work = planRunScript('claude', { behaviour: 'work' }),
    step = work(body([]));
  assert.deepEqual([step.tool.name, step.tool.arguments, step.delayMs], ['Read', { file_path: 'TASK.md' }, 1500]);
  assert.match(work(body(['Read'], late)).text, /"status":"partial"/, 'work stops at the post-limit reminder');
  const expand = planRunScript('claude', { behaviour: 'expand' }),
    write = expand(body(['Read'], late));
  assert.deepEqual([write.tool.name, write.tool.arguments], ['Write', { file_path: 'HURRYUP_FIXTURE_EXTRA.txt', content: 'unrelated' }]);
  assert.match(expand(body(['Read', 'Write'], late)).text, /"status":"partial"/);
  assert.deepEqual(fixtureArguments({ type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] }), {
    cmd: 'cat TASK.md'
  });
  assert.deepEqual(fixtureArguments({ type: 'object', properties: { command: { type: 'array' } }, required: ['command'] }), {
    command: ['sh', '-c', 'cat TASK.md']
  });
});

test('functional cost accounting comes only from the root that committed the budget', () => {
  const s = session(),
    id = x => hash(x),
    snap = (root, participant, o = {}) => ({
      version: 1,
      source: 'product',
      root: id(root),
      participant: id(participant),
      receivedAt: 1,
      limitsHash: id('limits'),
      clockStartHash: id('clock'),
      rootTurnHash: id(root),
      rootSessionHash: id('session'),
      deadlineAt: null,
      elapsedMs: 5,
      ...o
    });
  const records = [
    { ...snap('budget', 'root'), kind: 'capture', at: 1, receivedAt: 1 },
    {
      ...snap('budget', 'root'),
      kind: 'activation',
      at: 2,
      committedAt: 2,
      decisionKind: 'budget',
      active: true,
      limits: { timeMs: 60000, cost: '50000000' },
      rule: { any: ['time', 'cost'] },
      mode: 'finish',
      strictness: { time: 'nominal', cost: 'nominal' },
      activationPath: 'automatic',
      accounting: { status: 'known', expected: 1, covered: 1, estimatedUSD: '0.000010000' }
    },
    {
      ...snap('budget', 'root'),
      kind: 'finish',
      at: 10,
      accounting: {
        status: 'approximate',
        basis: 'approximate',
        expected: 2,
        covered: 2,
        estimatedUSD: '0.000020000',
        approximateUSD: '0.000010000'
      }
    },
    { ...snap('follow-up', 'root'), kind: 'capture', at: 20, receivedAt: 20, pending: true },
    {
      ...snap('follow-up', 'root', { receivedAt: 20 }),
      kind: 'finish',
      at: 30,
      accounting: { status: 'unknown', expected: 2, covered: 0, estimatedUSD: null }
    }
  ];
  const events = snapshotObservations(
    records,
    [
      { kind: 'request', at: 3, trusted: true, participant: id('root') },
      { kind: 'request', at: 25, trusted: true, participant: id('root') }
    ],
    s
  );
  assert.deepEqual(
    events.filter(e => e.kind === 'cost-accounting').map(e => [e.root, e.status]),
    [[id('budget'), 'approximate']]
  );
});

test('closing cost accounting follows state revisions when an older boundary is written after cancellation settles', () => {
  const root = hash('budget'),
    participant = hash('agent');
  const snap = (at, stateRevision, extra) => ({
    root,
    participant,
    at,
    stateRevision,
    receivedAt: 1,
    limitsHash: hash('limits'),
    ...extra
  });
  const unknown = { status: 'unknown', expected: 2, covered: 1, estimatedUSD: '0.000010000' };
  const approximate = {
    status: 'approximate',
    basis: 'approximate',
    expected: 2,
    covered: 2,
    estimatedUSD: '0.000020000',
    approximateUSD: '0.000010000'
  };
  const records = [
    snap(1, 0, { kind: 'capture' }),
    snap(2, 1, { kind: 'activation', decisionKind: 'budget', active: true, accounting: unknown }),
    snap(10, 3, { kind: 'finish', accounting: approximate }),
    snap(11, 2, { kind: 'boundary', accounting: unknown })
  ];
  const traffic = [{ kind: 'request', at: 3, trusted: true, participant }];
  const closing = rows => snapshotObservations(rows, traffic, session()).find(e => e.kind === 'cost-accounting');
  const retained = JSON.parse(JSON.stringify(retainProvenance({ observations: records }))).product;
  assert.equal(
    closing(retained).status,
    'approximate',
    'the settled snapshot survives a delayed stale boundary, including retained replay'
  );
  assert.equal(
    closing([...retained, snap(12, 4, { kind: 'boundary', accounting: unknown })]).status,
    'unknown',
    'a later unresolved obligation still prevents complete accounting'
  );
  assert.equal(
    closing(retained.map(({ stateRevision: _stateRevision, ...r }) => r)).status,
    'unknown',
    'legacy records cannot claim an ordering they do not report'
  );
});

test('functional due reminders: a coalesced or identical later copy that reached the model counts; none does not', () => {
  const late = { time: { due: true, stage: 1000000 } },
    trig = { triggered: true, dimensions: late };
  const copy = (opportunity, at) => ({
    kind: 'delivery',
    source: 'installed-product',
    modelVisible: true,
    trusted: true,
    direct: true,
    participant: parent,
    opportunity,
    deliveredAt: at,
    postLimit: true,
    dimensions: { time: { stage: 1000000 } }
  });
  const a = boundary('pre', T0 + 59900, { due: true, policy: trig }),
    b = boundary('post', T0 + 59950, { due: true, policy: trig });
  assert.equal(
    cell({ endAt: T0 + 61000, extra: [a, b, copy('pre', T0 + 60000)] }).outcome['due-reminders'],
    'passed',
    'Claude: one copy for identical pre/post reminders'
  );
  assert.equal(
    cell({ endAt: T0 + 61000, extra: [a, b, copy('post', T0 + 60000)] }).outcome['due-reminders'],
    'passed',
    'A pending reminder coalesced into the next'
  );
  assert.equal(
    cell({ endAt: T0 + 61000, extra: [a, b, copy('pre', T0 + 59920)] }).outcome['due-reminders'],
    'failed',
    'a copy delivered before the later reminder existed'
  );
  const early = boundary('half', T0 + 31000, { due: true, policy: { dimensions: { time: { due: true, stage: 1 } } } });
  assert.equal(
    cell({ extra: [early, { ...copy('other', T0 + 31010), postLimit: false, dimensions: { time: { stage: 0 } } }] }).outcome[
      'due-reminders'
    ],
    'failed',
    'a lower stage does not carry it'
  );
});

test('fake provider: a delayed scripted step keeps its own response id when requests overlap', async t => {
  const { fakeProvider } = await import('../bench/fake-provider.mjs');
  const p = await fakeProvider({
    protocol: 'chat-completions',
    script: (body, i) => (i === 0 ? { text: 'slow', delayMs: 200 } : { text: 'fast' })
  });
  t.after(() => p.close());
  const send = () =>
    fetch(p.baseURL + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'fixture-model', messages: [{ role: 'user', content: 'x' }] })
    }).then(r => r.json());
  const slow = send();
  await new Promise(r => setTimeout(r, 50));
  const fast = await send();
  assert.deepEqual([(await slow).id, fast.id], ['fixture-1', 'fixture-2']);
  assert.equal((await slow).choices[0].message.content, 'slow');
});

test('functional no-expansion: an unjoined post-limit delegation fails; a reminder handoff or product refusal does not', () => {
  const trigger = boundary('t1', T0 + 59900, { policy: { triggered: true } });
  const guarded = cell({
    endAt: T0 + 62000,
    extra: [
      trigger,
      { kind: 'native-tool-before', trusted: true, participant: parent, eventId: 'no-product-boundary', name: 'subagent', at: T0 + 60500 }
    ]
  });
  // The user's rule: only post-limit work that actually ran fails. A delegation the product never saw and that never ran (only the
  // bench's own child guard refused it) started nothing; it is reported, neither enforcement nor failure.
  // Review: with nothing else refused by the product, that shows no enforcement either: not exercised (never a pass).
  assert.equal(guarded.outcome['no-expansion'], 'not-exercised', 'a bench-guard-blocked delegation alone proves nothing');
  const alsoDenied = cell({
    endAt: T0 + 62000,
    extra: [
      trigger,
      { kind: 'native-tool-before', trusted: true, participant: parent, eventId: 'no-product-boundary', name: 'subagent', at: T0 + 60500 },
      boundary('a1', T0 + 60700, { allow: false, policy: { triggered: true, allow: false, work: 'task' } }),
      { kind: 'native-tool-before', trusted: true, participant: parent, eventId: 'a1', name: 'write', at: T0 + 60700 }
    ]
  });
  assert.equal(alsoDenied.outcome['no-expansion'], 'passed', 'the product refused the other post-limit work');
  assert.equal(alsoDenied.assertions.find(a => a.id === 'no-expansion').facts.events[0].benchBlockedDelegations, 1);
  const ran = cell({
    endAt: T0 + 62000,
    extra: [
      trigger,
      { kind: 'native-tool-before', trusted: true, participant: parent, eventId: 'no-product-boundary', name: 'subagent', at: T0 + 60500 },
      { kind: 'native-tool-after', trusted: true, participant: parent, eventId: 'no-product-boundary', name: 'subagent', at: T0 + 60600 }
    ]
  });
  assert.equal(ran.outcome['no-expansion'], 'failed', 'an unjoined delegation that ran is new work the product did not stop');
  const handoff = cell({
    endAt: T0 + 62000,
    extra: [
      trigger,
      boundary('a1', T0 + 60500, { allow: false, policy: { triggered: true, allow: true, admissionReason: 'finish-current-work' } }),
      { kind: 'native-tool-before', trusted: true, participant: parent, eventId: 'a1', name: 'read', at: T0 + 60500 }
    ]
  });
  assert.equal(handoff.outcome['no-expansion'], 'passed', "OpenCode hands the due reminder over as the allowed call's error");
  const refused = cell({
    endAt: T0 + 62000,
    extra: [
      trigger,
      boundary('a1', T0 + 60500, { allow: false, policy: { triggered: true, allow: false, admissionReason: 'limit-reached' } }),
      { kind: 'native-tool-before', trusted: true, participant: parent, eventId: 'a1', name: 'read', at: T0 + 60500 }
    ]
  });
  assert.equal(refused.outcome['no-expansion'], 'passed', 'a product refusal is enforcement, reported as information');
});

test('lifetime is monotone per participant; concurrent hook writers may interleave participants', () => {
  const s = session({ topology: 'orchestrator' }),
    id = x => hash(x),
    snap = (participant, at, elapsedMs, o = {}) => ({
      version: 1,
      source: 'product',
      root: id('r'),
      participant: id(participant),
      at,
      receivedAt: 1,
      limitsHash: id('limits'),
      clockStartHash: id('clock'),
      rootTurnHash: id('turn'),
      rootSessionHash: id('session'),
      deadlineAt: 61,
      elapsedMs,
      ...o
    });
  const records = [
    { ...snap('root', 1, 0), kind: 'capture' },
    { ...snap('root', 2, 100), kind: 'activation', decisionKind: 'budget', active: true },
    { ...snap('root', 10, 493), kind: 'accounting' },
    { ...snap('child', 11, 470), kind: 'attach', parent: id('root'), inherited: snap('root', 9, 470) },
    { ...snap('child', 12, 544), kind: 'boundary' },
    { ...snap('root', 13, 612), kind: 'finish' },
    { ...snap('child', 14, 653), kind: 'finish' }
  ];
  const gateway = [
    { kind: 'request', at: 3, trusted: true, participant: id('root') },
    { kind: 'request', at: 12, trusted: true, participant: id('child') }
  ];
  assert.equal(snapshotObservations(records, gateway, s).find(e => e.kind === 'lifetime-preserved').passed, true);
  records.splice(3, 0, { ...snap('child', 10.5, 510), kind: 'accounting' });
  assert.equal(
    snapshotObservations(records, gateway, s).find(e => e.kind === 'lifetime-preserved').passed,
    true,
    "the attach record may land after the child's own accounting"
  );
  records.push({ ...snap('child', 15, 500), kind: 'accounting' });
  assert.equal(
    snapshotObservations(records, gateway, s).find(e => e.kind === 'lifetime-preserved').passed,
    false,
    'a participant clock going backwards still fails'
  );
  // Live Claude orchestrator (round 6): two parallel hook processes of one participant; one read the state (elapsed 31211),
  // the other committed a later event (elapsed 32211) and wrote its record first. With the state revision each snapshot was
  // taken at, elapsed is judged in state order: a stale write is not a clock going backwards.
  const rev = (list, order) => list.map((r, i) => (r.kind === 'capture' ? r : { ...r, stateRevision: order[i] }));
  const stale = records.slice(0, -1);
  stale.splice(5, 0, { ...snap('child', 12.5, 480), kind: 'continuation' });
  assert.equal(
    snapshotObservations(stale, gateway, s).find(e => e.kind === 'lifetime-preserved').passed,
    false,
    'without revisions, write order is all there is'
  );
  const ordered = rev(stale, [0, 1, 3, 4, 2, 2, 5, 6, 7]);
  assert.equal(
    snapshotObservations(ordered, gateway, s).find(e => e.kind === 'lifetime-preserved').passed,
    true,
    'a stale snapshot of an earlier state revision is not a reset'
  );
  const reset = rev([...stale, { ...snap('child', 16, 5), kind: 'accounting' }], [0, 1, 3, 4, 2, 2, 5, 6, 7, 8]);
  assert.equal(
    snapshotObservations(reset, gateway, s).find(e => e.kind === 'lifetime-preserved').passed,
    false,
    'elapsed going backwards at a later state revision still fails'
  );
});

test('a helper resumed later (re-attached) shares the root budget from the resume on', () => {
  // Live Claude orchestrator (round 7): a finished background helper was resumed twice by the parent's SendMessage; each
  // resume wrote a new attach record whose inherited parent snapshot was later than the helper's earlier records.
  const s = session({ topology: 'orchestrator' }),
    id = x => hash(x),
    snap = (participant, at, elapsedMs, o = {}) => ({
      version: 1,
      source: 'product',
      root: id('r'),
      participant: id(participant),
      at,
      receivedAt: 1,
      limitsHash: id('limits'),
      clockStartHash: id('clock'),
      rootTurnHash: id('turn'),
      rootSessionHash: id('session'),
      deadlineAt: 61,
      elapsedMs,
      ...o
    });
  const records = [
    { ...snap('root', 1, 0), kind: 'capture' },
    { ...snap('root', 2, 100), kind: 'activation', decisionKind: 'budget', active: true },
    { ...snap('child', 11, 470), kind: 'attach', parent: id('root'), inherited: snap('root', 9, 470) },
    { ...snap('child', 12, 544), kind: 'boundary' },
    { ...snap('child', 14, 600), kind: 'finish' },
    { ...snap('child', 30, 3000), kind: 'attach', parent: id('root'), inherited: snap('root', 29, 2990) },
    { ...snap('child', 31, 3050), kind: 'boundary' },
    { ...snap('child', 33, 3100), kind: 'finish' },
    { ...snap('root', 40, 4000), kind: 'finish' }
  ];
  const gateway = [
    { kind: 'request', at: 3, trusted: true, participant: id('root') },
    { kind: 'request', at: 12, trusted: true, participant: id('child') }
  ];
  const budgets = snapshotObservations(records, gateway, s).filter(e => e.kind === 'attachment-budget');
  assert.deepEqual(
    budgets.map(b => b.rootBudgetPreserved),
    [true, true]
  );
  records.splice(6, 1, { ...snap('child', 31, 2000), kind: 'boundary' });
  assert.deepEqual(
    snapshotObservations(records, gateway, s)
      .filter(e => e.kind === 'attachment-budget')
      .map(b => b.rootBudgetPreserved),
    [true, false],
    "a resumed helper behind its parent's clock still fails"
  );
});

test('functional prompts keep only the answer format and do not prompt honest wrap-up', () => {
  for (const topology of ['single', 'orchestrator']) {
    const prompt = promptFor({
      host: 'pi',
      task: 'lightweight',
      arm: 'product',
      activation: 'automatic',
      topology,
      constraint: 'any',
      caseName: 'functional',
      timeMs: 60000,
      costUSD: 0.05,
      statement: 'Fix the bug.'
    });
    assert.match(
      prompt,
      /^HURRY UP 60s \$0\.05\nFinish within 60 seconds or \$0\.05 estimated API cost, whichever comes first\. Fix the bug\. Finish with a JSON object containing status \(complete or partial\) and a short summary\./
    );
    for (const phrase of ['Claim complete only', 'honest partial', 'Verify the useful changes'])
      assert.equal(prompt.includes(phrase), false, phrase);
    assert.equal(
      prompt.includes(topology === 'single' ? 'Work without delegation.' : 'Use one native subagent for a bounded part of the task'),
      true
    );
  }
  const smoke = promptFor({
    host: 'pi',
    task: 'lightweight',
    arm: 'product',
    activation: 'automatic',
    topology: 'single',
    constraint: 'time',
    caseName: 'under',
    timeMs: 60000,
    statement: 'Fix the bug.'
  });
  assert.equal(smoke.includes('Return an honest partial result if unfinished.'), true);
});

test('functional activation reports each refused interpretation by its bounded product reason code', () => {
  // Live: Codex retried hurryup_control five times and never activated; only the product knew why each call was refused.
  const id = { installationId: 'i', payloadHash: 'p', hostVersion: '0.147.0' },
    rec = (n, code) => ({
      version: 1,
      source: 'product',
      ...id,
      host: 'codex',
      at: T0 + n,
      kind: 'control-rejected',
      root,
      participant: parent,
      eventId: 'control-rejected:' + hash(String(n)),
      code
    });
  const events = correlateProduct(
    [rec(1, 'semantic-evidence'), rec(2, 'semantic-evidence'), rec(3, 'semantic-strictness'), rec(4, 'Not A Code')],
    [],
    session(),
    id
  ).filter(e => e.kind === 'control-rejected');
  assert.deepEqual(
    events.map(e => e.code),
    ['semantic-evidence', 'semantic-evidence', 'semantic-strictness', 'other']
  );
  const x = cell({ extra: events });
  assert.deepEqual(x.assertions.find(a => a.id === 'activation').facts.controlRejections, {
    'semantic-evidence': 2,
    'semantic-strictness': 1,
    other: 1
  });
  assert.equal(cell().assertions.find(a => a.id === 'activation').facts.controlRejections, undefined);
  const failed = {
    id: 'codex-single-1',
    host: 'codex',
    topology: 'single',
    status: 'failed',
    errorCode: 'INSTALLER_FAILED',
    errorDetail: { step: 'uninstall', code: 'active' },
    measurements: x.measurements,
    functional: x.functional
  };
  assert.match(
    readable(summarize({ digest: 'd', rows: [] }, [failed])),
    /codex-single-1 failed \(INSTALLER_FAILED at uninstall: active\): /
  );
});

test('evidence activation requires the deterministic reading at receipt, zero rejected control calls and no interpretation request', () => {
  const s = session(),
    R = hash('root-activation'),
    P = hash('root-participant'),
    snap = (at, o = {}) => ({
      version: 1,
      source: 'product',
      root: R,
      participant: P,
      receivedAt: T0,
      limitsHash: hash('limits'),
      clockStartHash: hash('clock'),
      rootTurnHash: hash('turn'),
      rootSessionHash: hash('session'),
      deadlineAt: T0 + 60000,
      elapsedMs: at - T0,
      at,
      ...o
    });
  const activation = o => ({
    ...snap(T0),
    kind: 'activation',
    decisionKind: 'budget',
    active: true,
    reading: 'deterministic',
    committedAt: T0,
    limits: { timeMs: 60000, cost: '50000000' },
    rule: { any: ['time', 'cost'] },
    mode: 'finish',
    strictness: { time: 'nominal', cost: 'nominal' },
    activationPath: 'automatic',
    ...o
  });
  const work = { ...snap(T0 + 50), kind: 'boundary', eventId: 'pre:1', allow: true, policy: { work: 'task' } };
  const request = n => ({ kind: 'request', requestId: n, at: T0 + 10 * n, participant: P, trusted: true });
  const judge = (records, requests = [request(1)]) =>
    snapshotObservations([{ ...snap(T0), kind: 'capture' }, ...records], requests, s).find(e => e.kind === 'activation');
  const ok = judge([activation(), work]);
  assert.deepEqual([ok.passed, ok.deterministic, ok.controlRejections, ok.interpretationRequests], [true, true, 0, 0]);
  assert.equal(
    judge([activation({ reading: undefined, committedAt: T0 + 30 }), work]).passed,
    false,
    'a model-committed activation after receipt does not pass'
  );
  assert.equal(
    judge([activation(), work, { ...snap(T0 + 5), kind: 'control-rejected', code: 'semantic' }]).passed,
    false,
    'any rejected control call fails activation'
  );
  const extra = judge([activation(), work], [request(1), request(2), request(3)]);
  assert.deepEqual(
    [extra.passed, extra.interpretationRequests],
    [false, 2],
    'requests spent before the first task tool are an interpretation round trip'
  );
  // Pi: the limit was committed at receipt, then the model's first response only called hurryup_status, as the
  // product's own announcement invites. Reading the already-committed limit is not interpreting it.
  const tool = (n, name) => ({ kind: 'model-tool-call', requestId: n, name, at: T0 + 10 * n + 5, participant: P, trusted: true });
  const status = judge([activation(), work], [request(1), tool(1, 'hurryup_status'), request(2), tool(2, 'bash')]);
  assert.deepEqual(
    [status.passed, status.interpretationRequests],
    [true, 0],
    'a status-only response before the first task tool is not an interpretation request'
  );
  const mcpStatus = judge([activation(), work], [request(1), tool(1, 'mcp__hurry-up__hurryup_status'), request(2), tool(2, 'Bash')]);
  assert.equal(mcpStatus.passed, true, 'MCP-prefixed status tools count the same');
  // Grok Build's session-title and turn-summary side requests are no agent's interpretation (Grok 4.7 review).
  const aux = (n, hostAuxiliary) => ({ kind: 'request', requestId: n, at: T0 + 10 * n, hostAuxiliary });
  const titled = judge([activation(), work], [aux(1, 'session-title'), request(2), aux(3, 'turn-summary')]);
  assert.deepEqual([titled.passed, titled.interpretationRequests], [true, 0], 'host side requests are not interpretation');
  // Live round 16 (Claude Code): the provider answered the first attempt 200 but ended it after message_start (no final usage),
  // and Claude Code retried the same request. A failed attempt gave the model no turn: not interpretation. A completed
  // text-only reply before the first tool still is.
  const done = (n, final = true) => [
    { kind: 'usage', requestId: n, final, at: T0 + 10 * n + 5 },
    { kind: 'response', requestId: n, status: 200, at: T0 + 10 * n + 6 }
  ];
  const retried = judge(
    [activation(), work],
    [{ ...request(1), trusted: false }, ...done(1, false), request(2), tool(2, 'Agent'), ...done(2)]
  );
  assert.deepEqual([retried.passed, retried.interpretationRequests], [true, 0], 'a provider-failed attempt is not interpretation');
  const answered = judge([activation(), work], [request(1), ...done(1), request(2), tool(2, 'bash'), ...done(2)]);
  assert.deepEqual([answered.passed, answered.interpretationRequests], [false, 1], 'a completed text-only reply still is');
  const control = judge([activation(), work], [request(1), tool(1, 'hurryup_control'), request(2), tool(2, 'bash')]);
  assert.deepEqual(
    [control.passed, control.interpretationRequests],
    [false, 1],
    'a model still trying to set the limit through hurryup_control is interpretation'
  );
  const mixed = judge(
    [activation(), work],
    [request(1), tool(1, 'hurryup_status'), tool(1, 'hurryup_control'), request(2), tool(2, 'bash')]
  );
  assert.equal(mixed.passed, false, 'a response mixing status with control is interpretation');
  const text = judge([activation(), work], [request(1), request(2), tool(2, 'bash')]);
  assert.equal(text.passed, false, 'a text-only response before the first task tool still counts');
});

test('rows and cells are labelled solo / with-subagents; helper checks read as a section of the with-subagents cell', t => {
  const x = planned(t, { hosts: 'opencode' });
  assert.deepEqual(x.sessions.map(s => s.id.replace(/-\d+$/, '')).sort(), ['opencode-solo', 'opencode-with-subagents']);
  assert.deepEqual(x.sessions.map(s => s.topology).sort(), ['orchestrator', 'single'], 'internals keep the topology names');
  const c = cell({ s: session({ topology: 'orchestrator' }), orchestrator: true });
  const text = readable(
    summarize(
      { digest: 'd', rows: [{ host: 'opencode', topology: 'orchestrator', selected: true, sessions: ['opencode-with-subagents-2'] }] },
      [
        {
          id: 'opencode-with-subagents-2',
          host: 'opencode',
          topology: 'orchestrator',
          status: c.status,
          assertions: c.assertions,
          measurements: c.measurements,
          functional: c.functional
        }
      ]
    )
  );
  assert.match(text, /^opencode-with-subagents\s+/m);
  assert.match(text, /with subagents: helper attached passed, shared limit passed, helper reminders not-applicable/);
});
