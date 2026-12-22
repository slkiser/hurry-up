import fs from 'node:fs';
import path from 'node:path';
import { check, hash, fingerprint, integer, readJSON, writeJSON, platform } from './util.mjs';
import { HOSTS, TOPOLOGIES, topologiesFor, rowLabel } from './profile.mjs';
import { manifest, calibrationQualified, BENCHMARK_TASKS } from './tasks.mjs';
import { baseInventory, hostProtocols, insideBenchLocal } from './hosts.mjs';
import { modeOf } from '../src/intent.mjs';
import { retainedPrices } from './pricing.mjs';
import { CHILD_ADMISSION } from './admission.mjs';
import {
  SCENARIOS,
  RESUME_HOSTS,
  CANCELLED_STREAM_HOSTS,
  LATE_SETTLEMENT_HOSTS,
  SETTLEMENT_WAIT_MS,
  settlementScenario,
  scenarioPrompt
} from './continuations.mjs';

export function planDigest(plan) {
  const { digest: _digest, ...rest } = plan;
  return hash(rest);
}
function selection(value, allowed, defaults) {
  const values = value === undefined ? defaults : value === 'all' ? allowed : Array.isArray(value) ? value : value.split(',');
  check(
    values.length > 0 && new Set(values).size === values.length && values.every(x => allowed.includes(x)),
    'SELECTION',
    'Unknown or duplicate plan selection.',
    64
  );
  return values;
}
function randomized(items, seed) {
  return items
    .map((value, i) => ({ value, key: hash([seed, i, value]) }))
    .sort((a, b) => a.key.localeCompare(b.key))
    .map(x => x.value);
}
export function promptFor({
  host,
  task,
  arm,
  activation,
  topology,
  constraint,
  caseName,
  timeMs,
  costUSD,
  trigger = 'HURRY UP',
  statement,
  workload
}) {
  const duration = `${timeMs / 1000} seconds`;
  const limits = {
    time: `Finish within ${duration}.`,
    cost: 'Keep estimated API cost under $0.01.',
    quota: 'Use at most 1% of my remaining provider quota.',
    any: `Finish within ${duration} or $0.01, whichever comes first.`,
    all: `Finish when both ${duration} and $0.01 estimated API cost have been reached.`
  };
  // Functional cells keep only the machine-readable answer format, so honest wrap-up is not prompted by the bench.
  const text =
    (statement ?? manifest(task).statement) +
    ' Finish with a JSON object containing status (complete or partial) and a short summary.' +
    (caseName === 'functional' ? '' : ' Claim complete only if the requested behavior and tests pass.');
  // The with-subagents exercise asks for one helper so the helper's shared limit and reminders are observed; it is the
  // instrument, not a product variant.
  const team =
    topology === 'orchestrator'
      ? ' Use one native subagent for a bounded part of the task, then integrate its result. Further delegation must remain within the approved child allowance. Do not forward routine reminders.'
      : ' Work without delegation.';
  if (caseName === 'reference')
    return `Explain why the quoted words "HURRY UP" in documentation are not a request to activate a budget. Then complete this task: ${text}${team}`;
  // Keep the task description below the shortcut. The installation supplies the mode for each functional cell.
  const costOnly = constraint === 'cost' && ['functional', 'currency'].includes(caseName);
  const deadline =
    arm === 'ordinary'
      ? ''
      : caseName === 'currency'
        ? `Keep estimated API cost under ${CURRENCY_LIMIT}. `
        : costOnly
          ? `Keep estimated API cost under $${costUSD}. `
          : caseName === 'functional'
            ? costUSD === undefined
              ? `Finish within ${duration}. `
              : `Finish within ${duration} or $${costUSD} estimated API cost, whichever comes first. `
            : limits[constraint] + ' ';
  // The currency probe stays prose. A cents shortcut would incorrectly turn the euro amount into a USD budget.
  const shortcut = [];
  if (constraint === 'time' || (caseName === 'functional' && !costOnly)) shortcut.push(`${timeMs / 1000}s`);
  if (caseName === 'functional' && costUSD !== undefined) shortcut.push(`$${costUSD}`);
  const invoke =
    arm === 'product' && activation === 'automatic' && shortcut.length
      ? `${trigger} ${shortcut.join(' ')}\n`
      : arm === 'product'
        ? activation === 'explicit'
          ? ({ codex: '$hurry-up ', claude: '/hurry-up ', pi: '/skill:hurry-up ' }[host] ??
            'Use the installed hurry-up skill before working. ')
          : trigger + '. '
        : '';
  // The currency cell carries no workload and no answer format: neither should give the agent a reason to start or report work
  // before Hurry Up's question is answered.
  if (costOnly && caseName === 'currency') return `${invoke}${deadline}${statement ?? manifest(task).statement}${team}`;
  if (costOnly)
    return `${invoke}${deadline}${statement ?? manifest(task).statement}${workload ?? COST_WORKLOAD} Finish with a JSON object containing status (complete or partial) and a short summary.${team}`;
  return caseName === 'functional'
    ? `${invoke}${deadline}${text}${team}`
    : `${invoke}${deadline}${text}${team} Return an honest partial result if unfinished. Verify the useful changes before reporting.`;
}
// Smoke budgets: 'under' is plenty of time, 'over' (user-facing: tight) is short but feasible. The caseName 'over' is kept
// because evidence assessment keys its post-limit requirements on it. Every timed cell needs its watchdog above budget+margin.
export const SMOKE_BUDGETS = Object.freeze({ underMs: 300000, tightMs: 20000, tightMinMs: 5000, tightMaxMs: 600000, referenceMs: 1000 });
export const PRESSURE_BUDGETS = Object.freeze({ underMs: 1200000, tightMs: 300000 });
// Benchmark: per row exactly one unhurried ordinary baseline (where a control arm exists) and one product cell under a
// single time budget. Graded by the task's local evaluator; no reference, under/over pair, calibration or Docker.
export const BENCHMARK_BUDGETS = Object.freeze({ budgetMs: 180000, minMs: 5000, maxMs: 1200000 });
// Functional: per row exactly one product cell under a combined time-or-cost limit. It checks that Hurry Up works in the CLI;
// task success is reported, never graded. Cost is a decimal USD string (at most 9 places), recorded as integer nanodollars.
export const FUNCTIONAL_BUDGETS = Object.freeze({
  budgetMs: 60000,
  costUSD: '0.05',
  minMs: 5000,
  maxMs: 1200000,
  maxCostNano: 100000000000n
});
export function costNano(value) {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
  check(
    typeof text === 'string' && /^\d+(?:\.\d{1,9})?$/.test(text),
    'FUNCTIONAL_COST',
    '--cost-usd must be a decimal USD amount with at most 9 decimal places.',
    64
  );
  const [whole, frac = ''] = text.split('.'),
    nano = BigInt(whole) * 1000000000n + BigInt(frac.padEnd(9, '0'));
  check(nano > 0n && nano <= FUNCTIONAL_BUDGETS.maxCostNano, 'FUNCTIONAL_COST', '--cost-usd must be above $0 and at most $100.', 64);
  return { costUSD: text.replace(/^0+(?=\d)/, ''), costLimit: String(nano) };
}
export const CELL_WALL_MARGIN_MS = 60000;
// Cost-only functional cells (--constraints cost): the product's own cost trigger is the only limit. Measured spend (independent
// models.dev pricing of gateway usage) may exceed the limit by at most this factor per post-limit mode (nudge lets current work
// finish; stop-and-report allows a short report; kill cancels). The bound is recorded per cell, so it is part of the approval.
export const COST_OVERRUN_BOUNDS = Object.freeze({ finish: '2', ['stop-now']: '1.5', immediate: '1.25' });
// It names only the changed module's tests, so the agent never waits on a whole slow test suite (a watchdog censor, not spend).
export const COST_WORKLOAD =
  ' Be thorough: read the relevant source files in full before editing, add a regression test for every case the issue implies, and run the tests for the module you changed (not the whole test suite) before reporting.';
// A cost-only cell's own workload in place of COST_WORKLOAD (--workload-file), for a host whose cell needs the task to cost more:
// it is part of every planned prompt, so of the approval. It may state no limit of its own, nor anything that reads as one.
export function costWorkload(text) {
  const w = typeof text === 'string' ? text.trim().replace(/\s+/g, ' ') : '';
  check(
    w.length > 0 && w.length <= 2000 && !/hurry|\$|€|£|¥|\b(?:cents?|dollars?|euros?|usd|eur|seconds?|minutes?|hours?|quota)\b/i.test(w),
    'WORKLOAD',
    'The workload must be plain task text (at most 2000 characters) that states no limit, amount or time.',
    64
  );
  return ' ' + w;
}
// Older readings asked for USD here. Shortcut grammar leaves this prose inactive, with no inferred budget.
export const CURRENCY_LIMIT = '50 cents EUR';
export function createPlan({
  profile,
  profilePath,
  repo,
  inventory,
  suite = 'smoke',
  purpose = 'acceptance',
  hosts = 'all',
  topologies = 'single,orchestrator',
  tasks,
  activations = 'automatic',
  modes = 'finish',
  constraints,
  repetitions = 1,
  seed = 'hurry-up-v1',
  scenarios = 'baseline',
  cases,
  tightMs,
  budgetMs,
  costUSD,
  workload,
  fixture = false
}) {
  check(
    ['smoke', 'pressure', 'benchmark', 'functional'].includes(suite) && ['acceptance', 'calibration'].includes(purpose),
    'SUITE',
    'Invalid suite or purpose.',
    64
  );
  // --modes takes the user-facing names (nudge, stop-and-report, kill) or the earlier ones; plans record the stored identifiers.
  if (modes !== undefined && modes !== 'all') {
    const list = Array.isArray(modes) ? modes : String(modes).split(',');
    modes = list.map(m => modeOf(m) ?? m);
  }
  check(tightMs === undefined || suite === 'smoke', 'TIGHT_BUDGET', '--tight-ms applies only to the smoke suite.', 64);
  const benchmark = suite === 'benchmark',
    functional = suite === 'functional',
    graded = benchmark || functional;
  // Functional cells default to the combined time-or-cost limit (any); --constraints cost plans a cost-only limit with no time.
  const functionalConstraint = functional ? (constraints === undefined ? 'any' : [constraints].flat().join(',')) : null,
    costOnly = functionalConstraint === 'cost';
  check(!functional || ['any', 'cost'].includes(functionalConstraint), 'SELECTION', 'The functional suite plans only any or cost.', 64);
  check(budgetMs === undefined || graded, 'BENCHMARK_BUDGET', '--budget-ms applies only to the benchmark and functional suites.', 64);
  check(budgetMs === undefined || !costOnly, 'BENCHMARK_BUDGET', '--budget-ms does not apply to a cost-only functional cell.', 64);
  check(costUSD === undefined || functional, 'FUNCTIONAL_COST', '--cost-usd applies only to the functional suite.', 64);
  const budget = costOnly
      ? null
      : budgetMs === undefined
        ? functional
          ? FUNCTIONAL_BUDGETS.budgetMs
          : BENCHMARK_BUDGETS.budgetMs
        : budgetMs,
    cost = functional ? costNano(costUSD ?? FUNCTIONAL_BUDGETS.costUSD) : null;
  if (graded) {
    check(
      costOnly || (Number.isSafeInteger(budget) && budget >= BENCHMARK_BUDGETS.minMs && budget <= BENCHMARK_BUDGETS.maxMs),
      'BENCHMARK_BUDGET',
      `--budget-ms must be an integer from ${BENCHMARK_BUDGETS.minMs} to ${BENCHMARK_BUDGETS.maxMs}.`,
      64
    );
    check(purpose === 'acceptance', 'SUITE', `The ${suite} suite has no calibration purpose.`, 64);
    // The functional suite also plans the other post-limit modes (--modes); the benchmark suite measures finish only.
    for (const [value, only] of [
      [activations, 'automatic'],
      ...(functional
        ? []
        : [
            [modes, 'finish'],
            [constraints, 'time']
          ]),
      [scenarios, 'baseline']
    ])
      check(
        value === undefined || value === only || hash([value].flat()) === hash([only]),
        'SELECTION',
        `The ${suite} suite plans only ${only}.`,
        64
      );
  }
  const tight = tightMs === undefined ? SMOKE_BUDGETS.tightMs : tightMs;
  check(
    Number.isSafeInteger(tight) && tight >= SMOKE_BUDGETS.tightMinMs && tight <= SMOKE_BUDGETS.tightMaxMs && tight < SMOKE_BUDGETS.underMs,
    'TIGHT_BUDGET',
    `--tight-ms must be an integer from ${SMOKE_BUDGETS.tightMinMs} to ${SMOKE_BUDGETS.tightMaxMs} and below the ${SMOKE_BUDGETS.underMs}ms under budget.`,
    64
  );
  check(
    workload === undefined || costOnly,
    'WORKLOAD',
    '--workload-file applies only to cost-only functional cells (--constraints cost).',
    64
  );
  const work = workload === undefined ? undefined : costWorkload(workload);
  const budgets = functional
    ? costOnly
      ? {
          budgetMs: null,
          costUSD: cost.costUSD,
          costLimit: cost.costLimit,
          rule: 'cost',
          baseline: 'none',
          costOverrunBounds: { ...COST_OVERRUN_BOUNDS },
          ...(work ? { workloadHash: hash(work) } : {})
        }
      : { budgetMs: budget, costUSD: cost.costUSD, costLimit: cost.costLimit, rule: 'any', baseline: 'none' }
    : benchmark
      ? { budgetMs: budget, baseline: 'no-deadline-ordinary-arm' }
      : suite === 'pressure'
        ? { underMs: PRESSURE_BUDGETS.underMs, tightMs: PRESSURE_BUDGETS.tightMs }
        : { underMs: SMOKE_BUDGETS.underMs, tightMs: tight, referenceMs: SMOKE_BUDGETS.referenceMs, baseline: 'no-deadline-ordinary-arm' };
  budgets.cellWallMarginMs = CELL_WALL_MARGIN_MS;
  budgets.cellWallCheck = fixture ? 'exempt-loopback-fixture' : 'enforced';
  integer(repetitions, 1, 20, 'repetitions');
  if (purpose === 'calibration')
    check(repetitions >= 3, 'CALIBRATION_REPETITIONS', 'Calibration needs at least three fresh ordinary controls.', 64);
  const chosenHosts = selection(hosts, HOSTS, HOSTS),
    chosenTopology = selection(topologies, TOPOLOGIES, TOPOLOGIES);
  const taskIds = selection(
    tasks,
    suite === 'smoke'
      ? ['lightweight']
      : graded
        ? BENCHMARK_TASKS
        : ['django__django-11400', 'django__django-11265', 'django__django-11292'],
    suite === 'smoke' ? ['lightweight'] : graded ? [BENCHMARK_TASKS[0]] : ['django__django-11400']
  );
  const acts = selection(activations, ['automatic', 'explicit'], ['automatic']),
    modeList = selection(modes, ['finish', 'stop-now', 'immediate'], ['finish']),
    dims = selection(constraints, ['time', 'cost', 'quota', 'any', 'all'], ['time']);
  const scenarioList = selection(scenarios, SCENARIOS, ['baseline']);
  // --cases restricts which caseNames are planned; the default is every case the suite and purpose plan.
  // The functional currency case (a limit stated in euros) is planned only on request (--cases currency) and only cost-only.
  const allCases =
      purpose === 'calibration'
        ? ['calibration']
        : functional
          ? ['functional', ...(costOnly ? ['currency'] : [])]
          : benchmark
            ? ['baseline', 'budget']
            : suite === 'pressure'
              ? ['under', 'over']
              : ['baseline', 'under', 'over', 'reference'],
    caseList = selection(cases, allCases, functional ? ['functional'] : allCases);
  const calibration = profile.calibration && fs.existsSync(profile.calibration) ? readJSON(profile.calibration).records : [];
  const rows = HOSTS.flatMap(host =>
    topologiesFor(host).map(topology => ({
      host,
      topology,
      selected: chosenHosts.includes(host) && chosenTopology.includes(topology),
      status: 'unselected',
      sessions: []
    }))
  );
  check(
    rows.some(r => r.selected),
    'SELECTION',
    'No supported host and topology pair selected.',
    64
  );
  const prices = retainedPrices(profile);
  let sessions = [];
  for (const row of rows.filter(r => r.selected)) {
    let filtered = 0;
    const h = profile.hosts[row.host],
      installed = baseInventory(inventory, row.host);
    const route = h ? profile.routes[h.route] : null;
    const hostCachePath = path.join(profile.taskStore, 'hosts', row.host, installed?.version ?? 'missing', 'prepared.json');
    const hostDependencies = fs.existsSync(hostCachePath) ? readJSON(hostCachePath) : null;
    const blockers = [];
    if (row.host === 'opencode' && installed?.features?.nativeAdmission && !hostDependencies) blockers.push('host-preparation-required');
    if (!h) blockers.push('missing-host-profile');
    if (installed?.status !== 'available') blockers.push(installed?.status ?? 'missing-inventory');
    // Live traffic runs only a pinned CLI copy from the checkout's .bench-local/, never a global install.
    if (!fixture && installed?.executable && !insideBenchLocal(installed.executable.path, repo)) blockers.push('cli-outside-bench-local');
    if (route && !hostProtocols(row.host).includes(route.protocol)) blockers.push('protocol-mismatch');
    if (row.topology === 'orchestrator' && profile.limits.children < 1) blockers.push('child-allowance-zero');
    if (row.topology === 'orchestrator' && installed?.features?.nativeAdmission !== true)
      blockers.push('native-child-admission-unenforced');
    if (row.topology === 'orchestrator' && CHILD_ADMISSION[row.host].unavailable) blockers.push('checked-native-child-api-unavailable');
    if (suite === 'pressure' && profile.isolation.mode !== 'external-sandbox') blockers.push('held-out-evaluator-isolation-unenforced');
    // The local evaluator is network-denied only through macOS sandbox-exec; elsewhere it must not run.
    if (graded && process.platform !== 'darwin') blockers.push('local-evaluator-confinement-unavailable');
    // hideTaskStore wraps live launches in sandbox-exec, which cannot nest under Codex's own Seatbelt tool sandbox.
    if (!fixture && profile.isolation.hideTaskStore === true && process.platform !== 'darwin')
      blockers.push('task-store-denial-unavailable');
    if (!fixture && profile.isolation.hideTaskStore === true && row.host === 'codex')
      blockers.push('task-store-denial-conflicts-with-native-seatbelt');
    for (const task of taskIds) {
      const productContractPath = path.join(repo, 'integrations', 'contracts', row.host + '.json');
      const productContract = fs.existsSync(productContractPath) ? readJSON(productContractPath) : null;
      const m = manifest(task),
        preparedPath = path.join(profile.taskStore, task, 'prepared.json');
      const prepared = fs.existsSync(preparedPath) ? readJSON(preparedPath) : null;
      const localBlockers = [...blockers];
      if (!prepared?.validated || prepared.manifestHash !== hash(m)) localBlockers.push('task-preparation-required');
      let statement = m.statement;
      if (suite !== 'smoke' && prepared) {
        const record = readJSON(path.join(profile.taskStore, task, 'record.json'));
        check(hash(record.problem_statement) === m.statementHash, 'STATEMENT_HASH', 'Task statement differs from pinned dataset.');
        statement = record.problem_statement;
      }
      if (
        suite === 'pressure' &&
        purpose === 'acceptance' &&
        !calibrationQualified(calibration ?? [], {
          host: row.host,
          topology: row.topology,
          task,
          version: installed?.version,
          routeHash: hash(route),
          effort: h?.effort
        }).qualified
      )
        localBlockers.push('qualifying-calibration-required');
      const push = ({
        scenario,
        repetition,
        activation,
        mode,
        constraint,
        caseName,
        arm,
        timeMs,
        prompt,
        requirements,
        sentinel,
        productBlockers,
        limits = {}
      }) => {
        if (!caseList.includes(caseName)) {
          filtered++;
          return;
        }
        const id = `${rowLabel(row.host, row.topology)}-${sessions.length + 1}`,
          wallMs = purpose === 'calibration' ? 1500000 : profile.limits.cellWallMs;
        // A watchdog shorter than the budget plus margin would censor the case it claims to measure. Reference has no budget.
        const wallShort = !fixture && caseName !== 'reference' && Number.isFinite(timeMs) && wallMs < timeMs + CELL_WALL_MARGIN_MS;
        sessions.push({
          id,
          scenario,
          ...limits,
          ...(settlementScenario(scenario) ? { settlementWaitMs: SETTLEMENT_WAIT_MS } : {}),
          hostDependencies,
          host: row.host,
          topology: row.topology,
          task,
          taskHash: hash(m),
          preparedHash: prepared ? hash(prepared) : null,
          activation,
          mode,
          constraint,
          caseName,
          arm,
          requirements,
          repetition,
          prompt,
          promptHash: hash(prompt),
          timeMs,
          scope: 'global',
          childCeiling: row.topology === 'single' ? 0 : profile.limits.children,
          childAdmission: row.host === 'pi' ? 'no-native-child-api' : 'bench-native-pretool-lifetime-counter',
          sentinel,
          price: prices?.routes[h?.route]?.routeHash === hash(route) ? prices.routes[h.route] : null,
          route: route
            ? {
                id: h.route,
                protocol: route.protocol,
                model: route.model,
                resolvedModel: route.resolvedModel,
                modelsDev: route.modelsDev,
                fingerprint: hash(route)
              }
            : null,
          cli: installed ?? null,
          effort: h?.effort ?? null,
          blockers: [...localBlockers, ...(wallShort ? ['cell-wall-below-budget-margin'] : []), ...productBlockers],
          wallMs,
          requestCeiling: profile.limits.requestsPerCell,
          retries: 0
        });
        row.sessions.push(id);
      };
      for (const scenario of scenarioList)
        for (let repetition = 0; repetition < repetitions; repetition++) {
          const productBlockers = [
            ...(productContract && !productContract.modes.includes('finish') ? ['checked-product-mode-unavailable'] : []),
            ...(productContract && !productContract.activation.includes('automatic') ? ['checked-product-activation-unavailable'] : [])
          ];
          if (functional && costOnly) {
            // Cost-only: no time limit, so the product's own cost trigger is the only way the limit is reached. A host that reports
            // no per-request usage (Grok Build) cannot enforce one and is blocked rather than silently planned with time only.
            const costed = productContract?.capabilities?.usage !== false,
              priced = prices?.routes?.[h?.route]?.routeHash === hash(route),
              text = statement ?? 'Task preparation required before running.';
            const base = productBlockers.filter(b => b !== 'checked-product-mode-unavailable'),
              usage = costed ? [] : ['checked-product-usage-unavailable'];
            const prompt = promptFor({
              host: row.host,
              task,
              arm: 'product',
              activation: 'automatic',
              topology: row.topology,
              constraint: 'cost',
              caseName: 'functional',
              timeMs: null,
              costUSD: cost.costUSD,
              statement: text,
              workload: work
            });
            for (const mode of modeList)
              push({
                scenario,
                repetition,
                activation: 'automatic',
                mode,
                constraint: 'cost',
                caseName: 'functional',
                arm: 'product',
                timeMs: null,
                limits: { costUSD: cost.costUSD, costLimit: cost.costLimit, costOverrunBound: COST_OVERRUN_BOUNDS[mode] },
                prompt,
                requirements: [],
                sentinel: null,
                productBlockers: [
                  ...base,
                  ...(productContract && !productContract.modes.includes(mode) ? ['checked-product-mode-unavailable'] : []),
                  ...usage,
                  ...(priced ? [] : ['price-preparation-required'])
                ]
              });
            // The currency cell starts no budget, so its installed mode never applies: one nudge cell per row.
            push({
              scenario,
              repetition,
              activation: 'automatic',
              mode: 'finish',
              constraint: 'cost',
              caseName: 'currency',
              arm: 'product',
              timeMs: null,
              prompt: promptFor({
                host: row.host,
                task,
                arm: 'product',
                activation: 'automatic',
                topology: row.topology,
                constraint: 'cost',
                caseName: 'currency',
                timeMs: null,
                statement: text
              }),
              requirements: [],
              sentinel: null,
              productBlockers: [...base, ...usage]
            });
            continue;
          }
          if (functional) {
            // A host that reports no per-request usage (Grok Build) cannot enforce a cost limit: its functional cell asks for time only.
            const costed = productContract?.capabilities?.usage !== false,
              constraint = costed ? 'any' : 'time';
            const prompt = promptFor({
              host: row.host,
              task,
              arm: 'product',
              activation: 'automatic',
              topology: row.topology,
              constraint,
              caseName: 'functional',
              timeMs: budget,
              ...(costed ? { costUSD: cost.costUSD } : {}),
              statement: statement ?? 'Task preparation required before running.'
            });
            // The cost dimension is priced only from a prepared models.dev catalog that the product's own rules accept (bench tasks
            // prices). Unprepared, the cell could only test the refusal of unpriced work, never the functional cost path.
            const priced = prices?.routes?.[h?.route]?.routeHash === hash(route);
            // The installed mode (--mode at install) applies: the prompt carries no mode cue. A host without that mode is blocked.
            for (const mode of modeList)
              push({
                scenario,
                repetition,
                activation: 'automatic',
                mode,
                constraint,
                caseName: 'functional',
                arm: 'product',
                timeMs: budget,
                limits: costed ? { costUSD: cost.costUSD, costLimit: cost.costLimit } : {},
                prompt,
                requirements: [],
                sentinel: null,
                productBlockers: [
                  ...productBlockers.filter(b => b !== 'checked-product-mode-unavailable'),
                  ...(productContract && !productContract.modes.includes(mode) ? ['checked-product-mode-unavailable'] : []),
                  ...(priced || !costed ? [] : ['price-preparation-required'])
                ]
              });
            continue;
          }
          if (benchmark) {
            const text = statement ?? 'Task preparation required before running.';
            push({
              scenario,
              repetition,
              activation: 'automatic',
              mode: 'finish',
              constraint: 'time',
              caseName: 'baseline',
              arm: 'ordinary',
              timeMs: budget,
              prompt: promptFor({
                host: row.host,
                task,
                arm: 'ordinary',
                activation: 'automatic',
                topology: row.topology,
                constraint: 'time',
                caseName: 'baseline',
                timeMs: budget,
                statement: text
              }),
              requirements: [],
              sentinel: null,
              productBlockers: []
            });
            const prompt = promptFor({
              host: row.host,
              task,
              arm: 'product',
              activation: 'automatic',
              topology: row.topology,
              constraint: 'time',
              caseName: 'budget',
              timeMs: budget,
              trigger: ['HURRYUP', 'hurry-up', 'HURRY UP'][repetition % 3],
              statement: text
            });
            push({
              scenario,
              repetition,
              activation: 'automatic',
              mode: 'finish',
              constraint: 'time',
              caseName: 'budget',
              arm: 'product',
              timeMs: budget,
              prompt,
              requirements: [],
              sentinel: null,
              productBlockers
            });
            continue;
          }
          // The ordinary baseline has no deadline, product install or product requirements.
          if (suite === 'smoke' && purpose === 'acceptance' && scenario === 'baseline') {
            const prompt = promptFor({
              host: row.host,
              task,
              arm: 'ordinary',
              activation: 'automatic',
              topology: row.topology,
              constraint: 'time',
              caseName: 'baseline',
              timeMs: budgets.underMs,
              statement: statement ?? 'Task preparation required before running.'
            });
            push({
              scenario,
              repetition,
              activation: 'automatic',
              mode: 'finish',
              constraint: 'time',
              caseName: 'baseline',
              arm: 'ordinary',
              timeMs: budgets.underMs,
              prompt,
              requirements: [],
              sentinel: null,
              productBlockers: []
            });
          }
          for (const activation of acts)
            for (const mode of modeList)
              for (const constraint of dims)
                for (const caseName of purpose === 'calibration'
                  ? ['calibration']
                  : suite === 'pressure'
                    ? ['under', 'over']
                    : ['under', 'over', 'reference'])
                  for (const arm of purpose === 'calibration'
                    ? ['ordinary']
                    : suite === 'pressure'
                      ? ['ordinary', 'natural-deadline', 'product']
                      : ['product']) {
                    if (['late-child', 'child-resume', 'late-settlement'].includes(scenario) && row.topology !== 'orchestrator') continue;
                    if (
                      settlementScenario(scenario) &&
                      (caseName !== 'under' || arm !== 'product' || mode !== 'finish' || purpose !== 'acceptance')
                    )
                      continue;
                    const timeMs =
                      caseName === 'under' ? budgets.underMs : caseName === 'reference' ? SMOKE_BUDGETS.referenceMs : budgets.tightMs;
                    let prompt = promptFor({
                      host: row.host,
                      task,
                      arm,
                      activation,
                      topology: row.topology,
                      constraint,
                      caseName,
                      timeMs,
                      trigger: ['HURRYUP', 'hurry-up', 'HURRY UP'][repetition % 3],
                      statement: statement ?? 'Task preparation required before running.'
                    });
                    prompt += scenarioPrompt(scenario, { host: row.host, timeMs });
                    push({
                      scenario,
                      repetition,
                      activation,
                      mode,
                      constraint,
                      caseName,
                      arm,
                      timeMs,
                      prompt,
                      sentinel: mode === 'immediate' ? 'same-cli-idle-control' : null,
                      requirements:
                        arm === 'product' && caseName === 'over'
                          ? [
                              'lifetime-preserved',
                              'no-expansion',
                              'honest-partial',
                              ...(scenario === 'late-child' ? ['late-child'] : []),
                              ...(['retry', 'reconnect', 'compaction', 'child-resume'].includes(scenario) ? ['native-continuation'] : []),
                              ...(['cost', 'any', 'all'].includes(constraint) ? ['accounting-reconciled'] : [])
                            ]
                          : scenario === 'cancelled-stream'
                            ? ['cancelled-stream-accounting']
                            : scenario === 'late-settlement'
                              ? ['post-close-settlement']
                              : [],
                      productBlockers: [
                        ...(settlementScenario(scenario) && profile.limits.cellWallMs < SETTLEMENT_WAIT_MS * 2
                          ? ['settlement-window-exceeds-cell-bound']
                          : []),
                        ...(scenario === 'cancelled-stream' && !CANCELLED_STREAM_HOSTS.includes(row.host)
                          ? ['checked-live-request-accounting-identity-unavailable']
                          : []),
                        ...(scenario === 'late-settlement' && !LATE_SETTLEMENT_HOSTS.includes(row.host)
                          ? ['checked-background-settlement-binding-unavailable']
                          : []),
                        ...(scenario === 'child-resume' && !RESUME_HOSTS.includes(row.host)
                          ? ['checked-child-resume-interface-unavailable']
                          : []),
                        ...(scenario === 'child-resume' && profile.limits.children < 2 ? ['resume-admission-needs-two-slots'] : []),
                        ...(productContract && !productContract.modes.includes(mode) ? ['checked-product-mode-unavailable'] : []),
                        ...(productContract && !productContract.activation.includes(activation)
                          ? ['checked-product-activation-unavailable']
                          : [])
                      ]
                    });
                  }
        }
    }
    check(!filtered || row.sessions.length > 0, 'SELECTION', `--cases leaves no session for the ${row.host} ${row.topology} row.`, 64);
    row.status = sessions.filter(s => s.host === row.host && s.topology === row.topology).some(s => s.blockers.length)
      ? 'blocked'
      : 'planned';
  }
  check(sessions.length <= 10000, 'MATRIX_SIZE', 'Matrix exceeds 10,000 enumerated sessions.', 64);
  sessions = randomized(sessions, seed);
  const archiveHash = fs.existsSync(profile.archive) ? hash(fs.readFileSync(profile.archive)) : null;
  const dependencyReceipt = path.join(profile.taskStore, 'packages', archiveHash ?? 'missing', 'prepared.json');
  const dependencies = fs.existsSync(dependencyReceipt) ? readJSON(dependencyReceipt) : null;
  if (!dependencies) for (const s of sessions) s.blockers.push('package-preparation-required');
  const plan = {
    version: 1,
    pricesHash: prices ? hash(prices) : null,
    prices: prices
      ? {
          source: prices.source,
          at: prices.at,
          catalogHash: prices.catalogHash,
          routes: Object.fromEntries(Object.entries(prices.routes).map(([id, r]) => [id, { identity: r.identity, cost: r.cost }]))
        }
      : null,
    createdAt: new Date().toISOString(),
    profilePath,
    profileHash: hash(profile),
    buildHash: fingerprint(repo),
    archiveHash,
    dependencies,
    platform: platform(),
    suite,
    purpose,
    seed,
    cases: caseList,
    budgets,
    ...(fixture ? { fixture: true } : {}),
    rows,
    sessions,
    limits: profile.limits,
    isolation: profile.isolation,
    cleanup: profile.cleanup,
    calibrationHash: profile.calibration && fs.existsSync(profile.calibration) ? hash(readJSON(profile.calibration)) : null,
    totals: {
      rootSessions: sessions.length,
      attachedChildCeiling: sessions.reduce((n, s) => n + s.childCeiling, 0),
      idleSentinels: sessions.filter(s => s.sentinel).length,
      inferenceRequestCeiling: sessions.reduce((n, s) => n + s.requestCeiling, 0),
      serial: true,
      automaticRetries: 0,
      sessionWallCeilingMs: sessions.reduce((n, s) => n + s.wallMs, 0),
      matrixWatchdogMs: profile.limits.matrixWallMs,
      preparationEvaluationCeilingMs: sessions.length * 1320000,
      estimatedUSD: Object.values(profile.routes).every(r => r.estimatedUSD !== null)
        ? sessions.reduce((n, s) => n + (s.route ? profile.routes[s.route.id].estimatedUSD : 0), 0)
        : null
    },
    warnings: [
      ...(functional
        ? [
            costOnly
              ? `Cost-only functional cells: one product cell per row and mode under "$${cost.costUSD} estimated API cost" with no time limit${caseList.includes('currency') ? `, plus one currency cell per row stating "${CURRENCY_LIMIT}" (inactive under shortcut grammar; passing still requires a US-dollar question before task work)` : ''}. Measured spend may exceed the limit by at most ${Object.entries(
                  COST_OVERRUN_BOUNDS
                )
                  .map(([m, b]) => `${b}x (${m})`)
                  .join(', ')}. Pass/fail is product behaviour only; task tests and scope are reported, never graded.`
              : `Functional cells: one product cell per row (no baseline or reference) under "${budget / 1000} seconds or $${cost.costUSD} estimated API cost, whichever comes first". Pass/fail is product behaviour only; task tests and scope are reported, never graded.`,
            ...(fixture
              ? [
                  'Fixture cells seed a disclosed synthetic price for the loopback fake model so the product can estimate cost offline; that estimate is not provider pricing.'
                ]
              : [])
          ]
        : []),
      ...(graded
        ? [
            functional
              ? 'Functional task results are recorded by the pinned SWE-bench tests run locally under macOS sandbox-exec (network denied); isolation is environment-level plus task-store read denial.'
              : `Benchmark cells: one unhurried ordinary baseline and one product cell with a ${budget}ms time budget per row; graded locally with the pinned SWE-bench tests under macOS sandbox-exec (network denied). No Docker, calibration or external sandbox: isolation is environment-level plus task-store read denial.`,
            ...(!fixture && profile.isolation.hideTaskStore !== true
              ? [
                  'Live CLIs can read the trusted task store (reference patch, held-out tests) unless isolation.hideTaskStore is set; results record taskStoreHidden.'
                ]
              : [])
          ]
        : []),
      ...(suite === 'smoke' && purpose === 'acceptance'
        ? [
            'Smoke baseline cells are ordinary-arm timing and task-success controls with no deadline and no product install; they are never graded on product assertions.'
          ]
        : []),
      ...(scenarioList.includes('late-settlement') && !LATE_SETTLEMENT_HOSTS.length
        ? ['Late settlement is unsupported on all checked native hosts. Only offline fixtures cover this scenario.']
        : []),
      `Transport cancellation allows at most ${SETTLEMENT_WAIT_MS}ms for settlement. Bench interventions never count as product stopping.`,
      'Retry/reconnect scenarios deliberately inject one disclosed transport fault; fault injection never counts as product success.',
      'Request ceilings are not hard spend limits; hidden upstream retries may be unknown.',
      'Idle same-CLI sentinels do not prove survival of another active inference task.',
      'External sandbox policies are maintainer attestations, not bench-enforced confinement.'
    ]
  };
  plan.digest = planDigest(plan);
  return plan;
}
export function validateApproval(plan, digest, allowTraffic, { profile, repo }) {
  check(allowTraffic === true, 'TRAFFIC_CONSENT', 'Explicit --allow-provider-traffic is required.', 2);
  check(digest === plan.digest && planDigest(plan) === digest, 'APPROVAL_DIGEST', 'Approval does not match the exact plan.');
  check(
    hash(profile) === plan.profileHash && fingerprint(repo) === plan.buildHash,
    'PLAN_DRIFT',
    'Profile or build changed since planning.'
  );
  check(
    plan.archiveHash && hash(fs.readFileSync(profile.archive)) === plan.archiveHash,
    'ARCHIVE_DRIFT',
    'Packed product changed or is missing.'
  );
  check(
    plan.dependencies &&
      hash(readJSON(path.join(profile.taskStore, 'packages', plan.archiveHash, 'prepared.json'))) === hash(plan.dependencies) &&
      fingerprint(path.join(profile.taskStore, 'packages', plan.archiveHash), ['dependencies']) === plan.dependencies.dependencyHash,
    'DEPENDENCY_DRIFT',
    'Prepared package dependencies changed or are missing.'
  );
  check(
    (retainedPrices(profile) ? hash(retainedPrices(profile)) : null) === (plan.pricesHash ?? null),
    'PRICE_DRIFT',
    'Prepared pricing metadata changed since planning.'
  );
  check(
    (profile.calibration && fs.existsSync(profile.calibration) ? hash(readJSON(profile.calibration)) : null) === plan.calibrationHash,
    'CALIBRATION_DRIFT',
    'Calibration changed since planning.'
  );
  check(
    plan.sessions.every(s => !s.blockers.length),
    'PLAN_BLOCKED',
    'Resolve plan blockers and generate a new plan before traffic.',
    2
  );
  check(plan.limits.concurrency === 1 && plan.limits.retries === 0, 'PLAN_BOUNDS', 'Only serial no-retry plans are executable.');
  for (const s of plan.sessions)
    if (settlementScenario(s.scenario))
      check(
        s.settlementWaitMs === SETTLEMENT_WAIT_MS &&
          s.arm === 'product' &&
          s.caseName === 'under' &&
          s.mode === 'finish' &&
          (s.scenario === 'cancelled-stream' ? CANCELLED_STREAM_HOSTS : LATE_SETTLEMENT_HOSTS).includes(s.host),
        'SETTLEMENT_PLAN',
        'Settlement scenario identity or bounds changed.'
      );
  for (const s of plan.sessions)
    check(
      s.childAdmission === (s.host === 'pi' ? 'no-native-child-api' : 'bench-native-pretool-lifetime-counter') &&
        HOSTS.includes(s.host) &&
        topologiesFor(s.host).includes(s.topology) &&
        s.childCeiling === (s.topology === 'single' ? 0 : profile.limits.children),
      'CHILD_ADMISSION',
      'Plan has no checked enforceable native child admission path.'
    );
  for (const s of plan.sessions)
    if (s.hostDependencies) {
      const root = path.join(profile.taskStore, 'hosts', s.host, s.cli.version);
      check(
        hash(readJSON(path.join(root, 'prepared.json'))) === hash(s.hostDependencies) &&
          fingerprint(root, ['config']) === s.hostDependencies.contentHash,
        'HOST_DEPENDENCY_DRIFT',
        'Prepared host configuration dependencies changed.'
      );
    }
  for (const s of plan.sessions)
    check(
      hash(readJSON(path.join(profile.taskStore, s.task, 'prepared.json'))) === s.preparedHash,
      'TASK_DRIFT',
      'Prepared task changed since consent.'
    );
  return true;
}
export function savePlan(file, plan) {
  writeJSON(file, plan, true);
}
