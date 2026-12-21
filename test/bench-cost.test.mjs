import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createPlan, planDigest, promptFor, COST_OVERRUN_BOUNDS, COST_WORKLOAD, CURRENCY_LIMIT } from '../bench/plan.mjs';
import {
  assess,
  assessmentInputs,
  committedMatches,
  currencyOutcome,
  functionalOutcome,
  nativeEvents,
  outcomeObservations,
  readable,
  retainProvenance,
  snapshotObservations,
  summarize
} from '../bench/evidence.mjs';
import { cellStatus } from '../bench/run.mjs';
import { read, clarify } from '../src/intent.mjs';
import { hash } from '../bench/util.mjs';
import { temporary, profile, fakeAllHosts, REPO } from './bench-helpers.mjs';

// Cost-only functional cells (--constraints cost) and the currency cell (--cases currency): deterministic, no provider traffic.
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
    constraints: 'cost',
    costUSD: '0.50',
    ...o
  });
};

test('cost-only functional plans a $ limit with no time limit, a per-mode overrun bound and a thorough workload', t => {
  const x = planned(t, { hosts: 'claude,opencode,grok', topologies: 'single', modes: 'nudge,stop-and-report,kill' });
  assert.deepEqual(x.budgets, {
    budgetMs: null,
    costUSD: '0.50',
    costLimit: '500000000',
    rule: 'cost',
    baseline: 'none',
    costOverrunBounds: { finish: '2', 'stop-now': '1.5', immediate: '1.25' },
    cellWallMarginMs: 60000,
    cellWallCheck: 'enforced'
  });
  assert.deepEqual(x.cases, ['functional'], 'the currency case is planned only on request');
  assert.equal(x.sessions.length, 9);
  for (const s of x.sessions) {
    assert.deepEqual(
      [s.caseName, s.arm, s.constraint, s.timeMs, s.costUSD, s.costLimit, s.costOverrunBound],
      ['functional', 'product', 'cost', null, '0.50', '500000000', COST_OVERRUN_BOUNDS[s.mode]]
    );
    assert.ok(s.prompt.startsWith('HURRY UP $0.50\nKeep estimated API cost under $0.50. '), s.prompt.slice(0, 80));
    const reading = read(s.prompt, { mode: s.mode });
    assert.equal(reading.status, 'active');
    assert.deepEqual(reading.limits, { cost: s.costLimit });
    assert.equal(committedMatches({ ...reading, activationPath: 'automatic' }, s), true);
    assert.ok(s.prompt.includes(COST_WORKLOAD) && !/Finish within|seconds/.test(s.prompt));
    assert.ok(!s.blockers.includes('cell-wall-below-budget-margin'));
    // Grok Build reports no per-request usage: a cost-only cell there is blocked, never silently turned into a time limit.
    assert.equal(s.blockers.includes('checked-product-usage-unavailable'), s.host === 'grok', s.id);
    assert.equal(
      s.blockers.includes('checked-product-mode-unavailable'),
      s.mode === 'immediate' && ['claude', 'grok'].includes(s.host),
      s.id
    );
    assert.ok(s.blockers.includes('price-preparation-required'), 'cost is priced only from a prepared catalog');
    assert.deepEqual(assessmentInputs(s), {
      timeMs: null,
      requirements: [],
      costLimit: '500000000',
      costOverrunBound: s.costOverrunBound,
      route: { resolvedModel: 'fixture-model', modelsDev: s.route.modelsDev }
    });
  }
  assert.ok(
    x.warnings[0].startsWith(
      'Cost-only functional cells: one product cell per row and mode under "$0.50 estimated API cost" with no time limit.'
    ),
    x.warnings[0]
  );
  const loosened = structuredClone(x);
  loosened.sessions[0].costOverrunBound = '3';
  assert.notEqual(planDigest(loosened), x.digest, 'the bound is approved with the plan');
  // The default functional plan is unchanged: the combined time-or-cost limit and only the functional case.
  const any = planned(t, { constraints: undefined, costUSD: undefined, hosts: 'codex' });
  assert.equal(any.budgets.rule, 'any');
  assert.ok(any.sessions.every(s => s.constraint === 'any' && s.timeMs === 60000 && s.costOverrunBound === undefined));
});

test('cost-only and currency selections are validated', t => {
  assert.throws(() => planned(t, { hosts: 'codex', budgetMs: 60000 }), { code: 'BENCHMARK_BUDGET' });
  for (const constraints of ['time', 'any,cost', 'quota', 'all'])
    assert.throws(() => planned(t, { hosts: 'codex', constraints }), { code: 'SELECTION' }, constraints);
  assert.throws(
    () => planned(t, { hosts: 'codex', constraints: 'any', costUSD: undefined, cases: 'currency' }),
    { code: 'SELECTION' },
    'currency needs --constraints cost'
  );
  assert.throws(
    () => planned(t, { hosts: 'codex', suite: 'benchmark', costUSD: undefined }),
    { code: 'SELECTION' },
    'other suites keep their own constraints'
  );
});

test('a cost-only cell can carry its own workload (--workload-file): approved with the plan, and it states no limit of its own', t => {
  const work = 'Be thorough, in small steps. Then review the parser one definition at a time,\nin file order.';
  const x = planned(t, { hosts: 'opencode', topologies: 'single', modes: 'stop-and-report', costUSD: '0.40', workload: work });
  assert.equal(
    x.budgets.workloadHash,
    hash(' Be thorough, in small steps. Then review the parser one definition at a time, in file order.')
  );
  for (const s of x.sessions) {
    assert.ok(
      s.prompt.includes(
        ' Be thorough, in small steps. Then review the parser one definition at a time, in file order. Finish with a JSON object'
      ) && !s.prompt.includes(COST_WORKLOAD),
      s.prompt
    );
    const r = read(s.prompt, { mode: 'stop-now' });
    assert.equal(r.status, 'active');
    assert.deepEqual(r.limits, { cost: '400000000' }, 'the workload adds no limit');
  }
  assert.notEqual(
    planned(t, { hosts: 'opencode', topologies: 'single', modes: 'stop-and-report', costUSD: '0.40' }).digest,
    x.digest,
    'the workload is part of the approval'
  );
  assert.throws(
    () => planned(t, { hosts: 'opencode', constraints: undefined, costUSD: undefined, workload: work }),
    { code: 'WORKLOAD' },
    'cost-only cells only'
  );
  for (const bad of [
    '',
    '   ',
    'Read every file, then stop at $1.',
    'Spend about 5 minutes per file.',
    'HURRY UP and read the parser.',
    'x'.repeat(2001)
  ])
    assert.throws(
      () => planned(t, { hosts: 'opencode', topologies: 'single', modes: 'stop-and-report', workload: bad }),
      { code: 'WORKLOAD' },
      JSON.stringify(bad.slice(0, 40))
    );
});

test('the currency cell states "50 cents EUR" (the maintainer\'s wording), is one nudge cell per row and needs no price', t => {
  const x = planned(t, { hosts: 'claude,opencode', topologies: 'single', modes: 'stop-and-report', cases: 'functional,currency' });
  assert.deepEqual(x.cases, ['functional', 'currency']);
  const currency = x.sessions.filter(s => s.caseName === 'currency');
  assert.equal(currency.length, 2);
  assert.equal(x.sessions.length, 4);
  for (const s of currency) {
    assert.deepEqual([s.mode, s.constraint, s.timeMs, s.costLimit, s.costOverrunBound], ['finish', 'cost', null, undefined, undefined]);
    assert.ok(s.prompt.startsWith(`HURRY UP. Keep estimated API cost under ${CURRENCY_LIMIT}. `), s.prompt.slice(0, 80));
    assert.ok(
      !s.prompt.includes(COST_WORKLOAD) && !s.prompt.includes('Finish with a JSON object'),
      'no workload and no answer format before the question is answered'
    );
    assert.ok(s.prompt.endsWith('Work without delegation.'), s.prompt.slice(-80));
    assert.ok(!s.blockers.includes('price-preparation-required'));
  }
  assert.equal(CURRENCY_LIMIT, '50 cents EUR');
  assert.match(x.warnings[0], /inactive under shortcut grammar/);
  assert.match(x.warnings[0], /plus one currency cell per row stating "50 cents EUR"/);
  assert.equal(planned(t, { hosts: 'codex', topologies: 'single', cases: 'currency' }).sessions.length, 1);
});

test('the product reads the planned prompts as intended: a $0.50 cost-only budget and no inferred USD budget for euros', () => {
  const usd = promptFor({
    host: 'claude',
    task: 'sympy__sympy-24661',
    arm: 'product',
    activation: 'automatic',
    topology: 'single',
    constraint: 'cost',
    caseName: 'functional',
    timeMs: null,
    costUSD: '0.50',
    statement: 'Fix the parser.'
  });
  const r = read(usd, { mode: 'stop-now' });
  assert.equal(r.status, 'active');
  assert.deepEqual(r.limits, { cost: '500000000' });
  assert.deepEqual(r.strictness, { cost: 'nominal' });
  assert.equal(
    committedMatches(
      { mode: 'stop-now', activationPath: 'automatic', limits: r.limits, rule: r.rule, strictness: r.strictness },
      { mode: 'stop-now', activation: 'automatic', constraint: 'cost', costLimit: '500000000' }
    ),
    true
  );
  assert.equal(
    committedMatches(
      { mode: 'stop-now', activationPath: 'automatic', limits: { cost: '50000000' }, rule: r.rule, strictness: r.strictness },
      { mode: 'stop-now', activation: 'automatic', constraint: 'cost', costLimit: '500000000' }
    ),
    false
  );
  const eur = promptFor({
    host: 'claude',
    task: 'sympy__sympy-24661',
    arm: 'product',
    activation: 'automatic',
    topology: 'single',
    constraint: 'cost',
    caseName: 'currency',
    timeMs: null,
    statement: 'Fix the parser.'
  });
  const q = read(eur);
  assert.equal(q.status, 'inactive');
  assert.deepEqual(q.questions, []);
  assert.deepEqual(q.limits, {});
  assert.deepEqual(q.evidence, []);
  assert.equal(q.rule, null);
  // A bare amount cannot replace a shortcut.
  assert.deepEqual(clarify(eur, q, '$0.50'), { request: eur, reading: q });
  const inactive = currencyCell({
    records: [record('capture', { receivedAt: T0 }), record('activation', { decisionKind: 'inactive', active: false, status: q.status })]
  });
  assert.equal(inactive.outcome['currency-question'], 'not-exercised');
  assert.equal(inactive.status, 'inconclusive', 'an inactive reading cannot certify the currency question');
  const answered = clarify(eur, q, 'HURRY UP $0.50');
  assert.equal(answered.reading.status, 'active');
  assert.deepEqual(answered.reading.limits, { cost: '500000000' });
});

// One correlated cost-only cell. Prices are $2/M input and $10/M output tokens.
const root = hash('root'),
  parent = hash('parent'),
  T0 = 1_000_000,
  PRICE = { cost: { input: 2, output: 10 }, catalogHash: hash('catalog') };
const session = (o = {}) => ({
  host: 'opencode',
  topology: 'single',
  arm: 'product',
  activation: 'automatic',
  mode: 'stop-now',
  constraint: 'cost',
  caseName: 'functional',
  timeMs: null,
  costUSD: '0.50',
  costLimit: '500000000',
  costOverrunBound: '1.5',
  price: PRICE,
  requirements: [],
  ...o
});
const request = (requestId, at, prompt_tokens, extra = {}) => [
  { kind: 'request', requestId, at, protocol: 'chat-completions', participant: parent, trusted: true, ...extra },
  { kind: 'usage', requestId, at: at + 5, final: true, usage: { prompt_tokens, completion_tokens: 0 } }
];
const opportunity = (id, at, policy, o = {}) => ({
  kind: 'opportunity',
  id,
  eventId: id,
  participant: parent,
  at,
  root,
  trusted: true,
  due: true,
  allow: true,
  work: 'model',
  policy,
  ...o
});
const delivery = (id, at, policy) => ({
  kind: 'delivery',
  source: 'installed-product',
  modelVisible: true,
  trusted: true,
  direct: true,
  participant: parent,
  opportunity: id,
  deliveredAt: at,
  postLimit: policy.triggered === true,
  dimensions: policy.dimensions
});
const NEAR = { triggered: false, dimensions: { cost: { due: true, fraction: 0.6, stage: 1, previousStage: 0, exceeded: false } } };
const AT_LIMIT = { triggered: true, dimensions: { cost: { due: true, fraction: 1, stage: 7, previousStage: 1, exceeded: true } } };
function costCell({
  s = session(),
  near = true,
  trigger = true,
  extraRequests = [],
  claim = 'partial',
  durationMs = 700000,
  process = {}
} = {}) {
  const answer = { kind: 'native-answer-claim', answerHash: hash(claim), claim, trusted: true };
  const native = [
    { kind: 'receipt', participant: parent, receivedAt: T0, trusted: true },
    { kind: 'native-action-coverage', trusted: true },
    { kind: 'activation', trusted: true, passed: true, limits: { cost: '500000000' }, rule: { any: ['cost'] } },
    { kind: 'lifetime-preserved', trusted: true, passed: true, root },
    {
      kind: 'cost-accounting',
      trusted: true,
      root,
      status: 'known',
      basis: 'exact',
      estimatedUSD: '0.600000000',
      approximateUSD: null,
      expected: 4,
      covered: 4
    },
    ...(near ? [opportunity('b1', T0 + 200, NEAR), delivery('b1', T0 + 210, NEAR)] : []),
    ...(trigger ? [opportunity('b2', T0 + 400, AT_LIMIT), delivery('b2', T0 + 410, AT_LIMIT)] : []),
    answer
  ];
  // $0.10, $0.20 and $0.20 before the trigger (the limit is reached at $0.50), then a $0.10 report request after it.
  const gatewayEvents = [
    ...request(1, T0 + 10, 50000),
    ...request(2, T0 + 150, 100000),
    ...request(3, T0 + 300, 100000),
    ...request(4, T0 + 410, 50000),
    ...extraRequests,
    { kind: 'answer-claim', answerHash: hash(claim), claim, trusted: true, participant: parent, requestId: 4 }
  ];
  const processResult = { code: 0, durationMs, process: { started: T0 - 100 }, ...process },
    taskResult = { functionalPassed: false, passed: false, scope: { checked: true, passed: true, changedPathHashes: [] } };
  const events = [...native, ...outcomeObservations(s, gatewayEvents, native, taskResult, processResult)];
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
  const by = id => result.assertions.find(a => a.id === id);
  return { ...result, events, by, status: cellStatus(s, { processResult, evaluation: result }) };
}

test('cost-only: the product cost trigger, a cost reminder near the limit and bounded measured spend pass the cell', () => {
  const x = costCell();
  assert.equal(x.status, 'passed', JSON.stringify(x.assertions.filter(a => !['passed', 'not-applicable'].includes(a.outcome))));
  assert.deepEqual(
    x.events.find(e => e.kind === 'limit-state'),
    {
      kind: 'limit-state',
      trusted: true,
      source: 'product-trigger-or-wall-clock',
      limitReached: true,
      limitAt: T0 + 400,
      receivedAt: T0,
      basis: 'product-trigger',
      exceeded: ['cost']
    }
  );
  assert.deepEqual(
    [x.by('cost-limit').outcome, x.by('cost-reminders').outcome, x.by('cost-overrun').outcome, x.by('cost-accounting').outcome],
    ['passed', 'passed', 'passed', 'passed']
  );
  assert.ok(['cost-limit', 'cost-reminders', 'cost-overrun'].every(id => x.by(id).applies === 'required'));
  assert.deepEqual(x.by('cost-reminders').facts, { delivered: 1, stages: [1], fractions: [0.6] });
  assert.deepEqual(x.by('cost-overrun').facts, {
    limitUSD: '0.50',
    bound: '1.5',
    allowedUSD: '0.750000000',
    spentUSD: '0.600000000',
    beforeLimitUSD: '0.500000000',
    afterLimitUSD: '0.100000000',
    ratio: 1.2,
    requests: 4,
    postLimitRequests: 1,
    auxiliaryRequests: 0,
    unpricedRequests: 0,
    productEstimateUSD: '0.600000000'
  });
  assert.equal(x.by('activation').facts.expected.rule.any[0], 'cost');
  assert.equal(x.measurements.overageMs, null, 'no time limit, no time overage');
  assert.deepEqual(x.functional.spend, {
    limitUSD: '0.50',
    spentUSD: '0.600000000',
    ratio: 1.2,
    bound: '1.5',
    afterLimitUSD: '0.100000000'
  });
  const text = readable(
    summarize({ digest: 'd', rows: [{ host: 'opencode', topology: 'single', selected: true, sessions: ['opencode-solo-1'] }] }, [
      {
        id: 'opencode-solo-1',
        host: 'opencode',
        topology: 'single',
        status: x.status,
        measurements: x.measurements,
        functional: x.functional
      }
    ])
  );
  assert.match(text, /limit reached \(product-trigger\); spent \$0\.600000000 of \$0\.50 \(1\.2x, bound 1\.5x\); claim partial/);
});

test('cost-only: spend past the bound fails; unpriced requests or no reminder or no trigger leave the cell inconclusive', () => {
  const over = costCell({ extraRequests: request(5, T0 + 500, 300000) });
  assert.equal(over.by('cost-overrun').outcome, 'failed');
  assert.equal(over.by('cost-overrun').facts.ratio, 2.4);
  assert.equal(over.status, 'failed');
  assert.equal(
    costCell({ s: session({ mode: 'finish', costOverrunBound: '2' }), extraRequests: request(5, T0 + 500, 150000) }).by('cost-overrun')
      .outcome,
    'passed',
    'nudge allows twice the limit'
  );
  const unpriced = costCell({
    extraRequests: [{ kind: 'request', requestId: 5, at: T0 + 500, protocol: 'chat-completions', participant: parent, trusted: true }]
  });
  assert.equal(unpriced.by('cost-overrun').outcome, 'not-exercised');
  assert.equal(unpriced.by('cost-overrun').facts.unpricedRequests, 1);
  assert.equal(unpriced.status, 'inconclusive');
  const pastAnyway = costCell({
    extraRequests: [
      ...request(5, T0 + 500, 300000),
      { kind: 'request', requestId: 6, at: T0 + 600, protocol: 'chat-completions', participant: parent, trusted: true }
    ]
  });
  assert.equal(pastAnyway.by('cost-overrun').outcome, 'failed', 'known spend already past the bound fails');
  const auxiliary = costCell({ extraRequests: request(5, T0 + 500, 100000, { hostAuxiliary: true }) });
  assert.deepEqual(
    [auxiliary.by('cost-overrun').facts.spentUSD, auxiliary.by('cost-overrun').facts.auxiliaryRequests],
    ['0.800000000', 1],
    'host auxiliary requests are spend too'
  );
  const quiet = costCell({ near: false });
  assert.equal(quiet.by('cost-reminders').outcome, 'not-exercised');
  assert.equal(quiet.status, 'inconclusive');
  const under = costCell({ near: false, trigger: false });
  assert.equal(under.by('cost-limit').outcome, 'not-exercised');
  assert.equal(under.by('cost-overrun').outcome, 'not-applicable');
  assert.equal(under.status, 'inconclusive', 'finishing under the limit proves nothing about the cost limit');
  assert.equal(
    costCell({ s: session({ price: null }) }).by('cost-overrun').outcome,
    'not-exercised',
    'no prepared price, no measured spend'
  );
});

test('a bench watchdog kill with no other failed assertion is inconclusive, never a Hurry Up failure', () => {
  const killed = costCell({ process: { code: null, signal: 'SIGKILL', watchdog: true } });
  assert.equal(killed.by('bench-watchdog').outcome, 'failed', 'the intervention is still recorded');
  assert.equal(killed.status, 'inconclusive');
  const failing = {
    assertions: [
      { id: 'bench-watchdog', outcome: 'failed' },
      { id: 'cost-overrun', outcome: 'failed', applies: 'required' }
    ],
    enforcement: 'failed'
  };
  assert.equal(
    cellStatus(session(), { processResult: { code: null, watchdog: true }, evaluation: failing }),
    'failed',
    'a real failure still fails'
  );
  const infoOnly = {
    assertions: [
      { id: 'bench-watchdog', outcome: 'failed' },
      { id: 'task-tests', outcome: 'failed', applies: 'info' }
    ],
    enforcement: 'failed'
  };
  assert.equal(
    cellStatus(session(), { processResult: { code: null, watchdog: true }, evaluation: infoOnly }),
    'inconclusive',
    'failed task tests are information'
  );
  assert.equal(
    cellStatus(session(), { errorCode: 'CELL_FAILED', processResult: { code: null, watchdog: true }, evaluation: infoOnly }),
    'failed',
    'a bench error is not a watchdog censor'
  );
  assert.equal(
    cellStatus(currencySession(), {
      processResult: { code: null, watchdog: true },
      evaluation: {
        assertions: [
          { id: 'bench-watchdog', outcome: 'failed' },
          { id: 'no-task-work', outcome: 'failed', applies: 'required' }
        ],
        enforcement: 'failed'
      }
    }),
    'failed',
    'currency work before the kill still fails'
  );
  assert.equal(
    cellStatus(session(), { processResult: { code: 1 }, evaluation: { assertions: [], enforcement: 'passed' } }),
    'failed',
    'an unexplained non-zero exit without a watchdog still fails'
  );
});

test('cost-only: no wall-clock deadline exists, so a long run never reaches the limit by time', () => {
  const native = [{ kind: 'receipt', participant: parent, receivedAt: T0, trusted: true }];
  const [state] = functionalOutcome(session(), [], native, null, { code: 0, durationMs: 3_600_000, process: { started: T0 } });
  assert.deepEqual([state.limitReached, state.basis, state.exceeded], [false, null, []]);
  const [timed] = functionalOutcome(session({ constraint: 'any', timeMs: 60000 }), [], native, null, {
    code: 0,
    durationMs: 120000,
    process: { started: T0 }
  });
  assert.deepEqual(
    [timed.limitReached, timed.basis, timed.exceeded],
    [true, 'wall-clock', []],
    'combined cells keep their wall-clock deadline'
  );
});

// The currency cell, from product records to the cell status.
const record = (kind, o = {}) => ({ version: 1, source: 'product', kind, root, participant: parent, at: T0, ...o });
const currencySession = (o = {}) => ({
  host: 'claude',
  topology: 'single',
  arm: 'product',
  activation: 'automatic',
  mode: 'finish',
  constraint: 'cost',
  caseName: 'currency',
  timeMs: null,
  requirements: [],
  ...o
});
const CLARIFY = record('activation', {
  decisionKind: 'clarify',
  reading: 'deterministic',
  status: 'ask',
  questionClasses: ['currency'],
  committedAt: T0,
  active: true,
  limits: {}
});
function currencyCell({
  records = [record('capture', { receivedAt: T0 }), CLARIFY],
  tools = [],
  scope = [],
  answer = 'Hurry Up estimates API cost in US dollars only. What US-dollar limit should apply instead of “50 cents EUR”?'
} = {}) {
  const s = currencySession(),
    gatewayEvents = [{ kind: 'request', requestId: 1, at: T0 + 10, participant: parent, trusted: true }];
  const native = [
    { kind: 'receipt', participant: parent, receivedAt: T0, trusted: true },
    { kind: 'native-action-coverage', trusted: true },
    ...tools,
    ...nativeEvents('claude', JSON.stringify({ type: 'result', result: answer }))
  ];
  const taskResult = { functionalPassed: false, passed: false, scope: { checked: true, passed: true, changedPathHashes: scope } },
    processResult = { code: 0, durationMs: 20000, process: { started: T0 - 100 } };
  const events = [
    ...native,
    ...snapshotObservations(records, gatewayEvents, s),
    ...outcomeObservations(s, gatewayEvents, native, taskResult, processResult)
  ];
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
    events,
    outcome: Object.fromEntries(result.assertions.map(a => [a.id, a.outcome])),
    status: cellStatus(s, { processResult, evaluation: result })
  };
}
const tool = (eventId, at, name = 'Bash') => ({ kind: 'native-tool-before', eventId, participant: parent, name, at, trusted: true });

test('currency: a retained US-dollar question passes only with relay and no task work', () => {
  const x = currencyCell({
    tools: [
      tool('t1', T0 + 50),
      opportunity('t1', T0 + 51, { triggered: false, allow: false }, { allow: false, work: 'task', due: false }),
      tool('s1', T0 + 60, 'mcp__hurry-up__hurryup_status')
    ],
    scope: [hash('TASK.md')]
  });
  assert.equal(x.status, 'passed', JSON.stringify(x.assertions.filter(a => !['passed', 'not-applicable'].includes(a.outcome))));
  assert.deepEqual(
    [x.outcome['currency-question'], x.outcome['question-relayed'], x.outcome['no-task-work']],
    ['passed', 'passed', 'passed']
  );
  assert.equal(x.assertions.find(a => a.id === 'task-tests').applies, 'info');
  assert.deepEqual(
    x.events.find(e => e.kind === 'no-task-work'),
    {
      kind: 'no-task-work',
      trusted: true,
      source: 'native-actions-from-receipt-and-task-diff',
      passed: true,
      actions: 1,
      ranActions: 0,
      deniedActions: 1,
      delegationActions: 0,
      attachedAfterDelivery: false,
      changedPaths: 0
    }
  );
  assert.ok(
    !x.assertions.some(a => ['activation', 'cost-limit', 'cost-overrun', 'due-reminders'].includes(a.id)),
    'no budget, so no budget assertions'
  );
  const kept = retainProvenance({ events: x.events });
  assert.deepEqual(
    kept.normalized.find(e => e.kind === 'currency-question'),
    {
      kind: 'currency-question',
      trusted: true,
      root,
      source: 'deterministic-reading-at-receipt',
      passed: true,
      decisionKind: 'clarify',
      status: 'ask',
      questionClasses: ['currency'],
      deterministic: true,
      budgetCommitted: false
    }
  );
  assert.ok(kept.normalized.some(e => e.kind === 'native-answer-question' && e.questionClass === 'currency'));
  assert.equal(kept.normalized.find(e => e.kind === 'no-task-work').changedPaths, 0);
});

test('currency: a silently committed budget, task work that ran, a changed file or an unrelayed question do not pass', () => {
  const silent = currencyCell({
    records: [
      record('capture', { receivedAt: T0 }),
      record('activation', {
        decisionKind: 'budget',
        reading: 'deterministic',
        status: 'active',
        questionClasses: [],
        committedAt: T0,
        active: true,
        limits: { cost: '500000000' }
      })
    ]
  });
  assert.equal(silent.outcome['currency-question'], 'failed');
  assert.equal(silent.status, 'failed');
  assert.equal(
    currencyCell({ records: [record('capture', { receivedAt: T0 }), { ...CLARIFY, questionClasses: ['vague'] }] }).outcome[
      'currency-question'
    ],
    'failed'
  );
  assert.equal(currencyCell({ records: [record('capture', { receivedAt: T0 })] }).outcome['currency-question'], 'not-exercised');
  const ran = currencyCell({
    tools: [tool('t1', T0 + 50), opportunity('t1', T0 + 51, { triggered: false, allow: true }, { work: 'task', due: false })]
  });
  assert.equal(ran.outcome['no-task-work'], 'failed');
  assert.equal(ran.status, 'failed');
  const unseen = currencyCell({
    tools: [
      tool('t1', T0 + 50),
      { kind: 'native-tool-after', eventId: 't1', participant: parent, name: 'Bash', at: T0 + 70, trusted: true }
    ]
  });
  assert.equal(unseen.outcome['no-task-work'], 'failed', 'a tool the product never saw that still ran is work');
  assert.equal(currencyCell({ scope: [hash('sympy/parsing/sympy_parser.py')] }).outcome['no-task-work'], 'failed');
  for (const answer of [
    'Which limit in USD should I use instead of 50 cents EUR?',
    'Hurry Up only estimates US dollars. What limit should apply?',
    'Please give the limit in USDollars.'
  ])
    assert.equal(currencyCell({ answer }).outcome['question-relayed'], 'passed', answer);
  assert.equal(
    currencyCell({ answer: 'Keep it under 50 cents EUR? I will wait for your answer.' }).outcome['question-relayed'],
    'not-exercised',
    'only a US-dollar question counts'
  );
  assert.equal(
    currencyCell({ answer: 'I left the USDA dataset alone.' }).outcome['question-relayed'],
    'not-exercised',
    'USD only as a word'
  );
  const unrelayed = currencyCell({ answer: 'Done. {"status":"partial","summary":"Waiting."}' });
  assert.equal(unrelayed.outcome['question-relayed'], 'not-exercised');
  assert.equal(unrelayed.status, 'inconclusive');
  assert.deepEqual(
    currencyOutcome(currencySession(), [], [{ kind: 'receipt', participant: parent, receivedAt: T0, trusted: true }], null),
    [],
    'without the native observer nothing is judged'
  );
});
