import { hash, check } from './util.mjs';
import { terminalClaim } from './protocols.mjs';
import { independentCost } from './pricing.mjs';
import { HOSTS, topologiesFor, rowLabel } from './profile.mjs';
import { SETTLEMENT_WAIT_MS, settlementScenario } from './continuations.mjs';
export const LEVELS = ['deterministic', 'contract-fixture', 'installed-cli', 'real-discovery', 'provider-backed'];
// Current task-scope rule per task. Evidence under any other rule (including the pre-v2 lightweight rule) is never re-graded.
export const SCOPE_RULES = Object.freeze({
  lightweight: 'task-solution-and-requested-tests-v2',
  pressure: 'pinned-task-component-paths',
  benchmark: 'pinned-task-component-paths-and-new-package-tests-v1'
});
export const scopeRule = (task, suite) =>
  task === 'lightweight' ? SCOPE_RULES.lightweight : suite === 'benchmark' ? SCOPE_RULES.benchmark : SCOPE_RULES.pressure;
// Public recomputation inputs. This is not a copied plan or a certificate.
export function assessmentInputs(session) {
  const assessment = {
    timeMs: session.timeMs,
    requirements: [...(session.requirements ?? [])],
    ...(session.costLimit === undefined ? {} : { costLimit: session.costLimit }),
    ...(session.costOverrunBound === undefined ? {} : { costOverrunBound: session.costOverrunBound })
  };
  if (settlementScenario(session.scenario)) {
    check(session.settlementWaitMs === SETTLEMENT_WAIT_MS, 'SETTLEMENT_PLAN', 'Settlement assessment requires the approved bound.');
    assessment.settlementWaitMs = session.settlementWaitMs;
  }
  if (session.route)
    assessment.route = {
      resolvedModel: session.route.resolvedModel,
      modelsDev: { provider: session.route.modelsDev?.provider, model: session.route.modelsDev?.model }
    };
  if (session.price) {
    const keys = ['input', 'output', 'cache_read', 'cache_write', 'reasoning', 'input_audio', 'output_audio'];
    const rates = value =>
      Object.fromEntries(
        keys
          .filter(k => Object.hasOwn(value ?? {}, k))
          .map(k => {
            const v = value[k];
            check(
              (typeof v === 'number' && Number.isFinite(v) && v >= 0) || (typeof v === 'string' && /^\d+(?:\.\d{1,9})?$/.test(v)),
              'EVIDENCE_ASSESSMENT',
              'Price evidence must contain only numeric rates.'
            );
            return [k, v];
          })
      );
    const cost = rates(session.price.cost);
    if (session.price.cost?.context_over_200k) cost.context_over_200k = rates(session.price.cost.context_over_200k);
    if (Array.isArray(session.price.cost?.tiers))
      cost.tiers = session.price.cost.tiers.map(t => {
        check(
          t?.tier?.type === 'context' && Number.isSafeInteger(t.tier.size) && t.tier.size > 0,
          'EVIDENCE_ASSESSMENT',
          'Price tiers must be context tiers.'
        );
        return { ...rates(t), tier: { type: 'context', size: t.tier.size } };
      });
    assessment.price = { cost, ...(session.price.catalogHash ? { catalogHash: session.price.catalogHash } : {}) };
  }
  return assessment;
}
export function redact(value, { secrets = [], paths = [] } = {}) {
  function clean(text) {
    let s = text;
    for (const secret of [...secrets, ...paths].filter(Boolean).sort((a, b) => b.length - a.length)) s = s.split(secret).join('[redacted]');
    return s
      .replace(/(?:Bearer\s+|\bsk-)[A-Za-z0-9._~+/=-]+/gi, '[credential]')
      .replace(/https?:\/\/[^\s"<>]+/gi, '[endpoint]')
      .replace(/(?:[A-Z]:\\|\/(?:Users|home|tmp|private|var|opt)\/)[^\s"<>]*/g, '[path]');
  }
  if (typeof value === 'string') return clean(value);
  if (Array.isArray(value)) return value.map(v => redact(v, { secrets, paths }));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([k]) =>
            !/(?:secret|token|api.?key|authorization|credential|baseURL|endpoint|stdout|stderr|transcript|prompt|executablePath|profilePath)/i.test(
              k
            ) ||
            k.endsWith('Hash') ||
            (/^(?:input_tokens|output_tokens|prompt_tokens|completion_tokens|total_tokens|cached_tokens|reasoning_tokens|cache_read_input_tokens|cache_creation_input_tokens)$/.test(
              k
            ) &&
              Number.isSafeInteger(value[k]) &&
              value[k] >= 0) ||
            (/^(?:input_tokens_details|output_tokens_details|prompt_tokens_details|completion_tokens_details)$/.test(k) &&
              value[k] &&
              typeof value[k] === 'object')
        )
        .map(([k, v]) => [k, redact(v, { secrets, paths })])
    );
  return value;
}
const assertion = (id, outcome, level = 'provider-backed', facts = {}) => ({ id, outcome, level, facts });
const functionalPass = result => (result?.functionalPassed ?? result?.passed) === true;
const checkedScope = result => result?.scope?.checked === true && typeof result.scope.passed === 'boolean';
const taskAccepted = result => functionalPass(result) && checkedScope(result) && result.scope.passed === true;
const NA = 'not-applicable',
  outcomeOf = found => (found.length ? (found.every(e => e.passed) ? 'passed' : 'failed') : 'not-exercised'),
  details = found => (found.length ? { events: found.map(({ kind: _kind, trusted: _trusted, ...rest }) => rest) } : {});
// Functional product cell: activation of the combined limit, reminders when due, honest result, preserved lifetime, tracked cost,
// and, for orchestrators, a native child sharing the root lifetime with its own reminders. Post-limit properties apply only once
// the limit was reached; an agent that finished (complete or honest partial) before it has nothing to comply with there.
function functionalAssertions(session, { events, activated, deliveries, participants, boundaries, required, level, gatewayEvents }) {
  const out = [],
    add = (id, outcome, applies = 'required', facts = {}) => out.push({ ...assertion(id, outcome, level, facts), applies }),
    kinds = kind => events.filter(e => e.kind === kind && e.trusted === true);
  const limit = kinds('limit-state').at(-1),
    reached = limit?.limitReached === true;
  // Any control-rejected record (older builds only) shows a model-interpreted activation; the deterministic reading has none.
  const rejected = kinds('control-rejected').reduce((n, e) => ({ ...n, [e.code]: (n[e.code] ?? 0) + 1 }), {});
  add('activation', activated.length ? (activated.every(e => e.passed !== false) ? 'passed' : 'failed') : 'not-exercised', 'required', {
    ...(Object.keys(rejected).length ? { controlRejections: rejected } : {}),
    committed: activated.map(
      ({ limits, rule, mode, strictness, activationPath, refusalReason, deterministic, interpretationRequests }) => ({
        limits,
        rule,
        mode,
        strictness,
        activationPath,
        refusalReason: refusalReason ?? null,
        deterministic: deterministic ?? null,
        interpretationRequests: interpretationRequests ?? null
      })
    ),
    expected:
      session.constraint === 'cost'
        ? { cost: session.costLimit, rule: { any: ['cost'] } }
        : { timeMs: session.timeMs, cost: session.costLimit, rule: { any: ['cost', 'time'] } }
  });
  // A due reminder counts as delivered when its own copy, or a later copy to the same participant at or past each of its due
  // stages, reached the model after it: hosts coalesce a pending reminder into the next one or send one copy of
  // identical pre/post-tool reminders (Claude). A due reminder no later model request carried stays undelivered.
  const dueStagesOf = b =>
    Object.entries(b.policy?.dimensions ?? {})
      .filter(([, d]) => d?.due === true)
      .map(([k, d]) => [k, d.stage]);
  const carried = (b, direct = false) =>
    deliveries.some(
      d =>
        d.participant === b.participant &&
        (!direct || d.direct === true) &&
        (d.opportunity === b.id ||
          (Number.isFinite(d.deliveredAt) &&
            Number.isFinite(b.at) &&
            d.deliveredAt >= b.at &&
            dueStagesOf(b).every(([k, stage]) => (d.dimensions?.[k]?.stage ?? -1) >= stage)))
    );
  // A due reminder whose only carrier was its participant's final request, closed by the host before any answer, cannot be
  // judged either way: it is reported, not counted as undelivered.
  const cancelledBy = new Set(
    events.filter(e => e.kind === 'host-cancelled-carrier' && e.trusted === true).map(e => e.participant + ':' + e.opportunity)
  );
  const judged = b => carried(b) || !cancelledBy.has(b.participant + ':' + b.id);
  // A reminder on a model request Hurry Up refused has no request to ride: that refusal ends the agent's work. immediate: a
  // reminder due at or after the limit goes to an agent being cancelled, and an earlier one counts only if its participant
  // completed a later model request before the cancellation (the kill can abort the request carrying it).
  const cancelledAt = session.mode === 'immediate' && reached ? limit.limitAt : Infinity;
  const answered = new Set((gatewayEvents ?? []).filter(e => e.kind === 'response' && e.status === 200).map(e => e.requestId));
  const answeredLater = b =>
    (gatewayEvents ?? []).some(
      g =>
        agentRequest(g) &&
        answered.has(g.requestId) &&
        g.at >= b.at &&
        (session.topology !== 'orchestrator' || (g.trusted === true && g.participant === b.participant))
    );
  const due = boundaries.filter(
      e =>
        e.due &&
        !(e.work === 'model' && e.allow === false) &&
        !(Number.isFinite(e.at) && e.at >= cancelledAt) &&
        !(cancelledAt < Infinity && !carried(e) && !answeredLater(e))
    ),
    undelivered = due.filter(b => !carried(b) && judged(b)).length,
    hostCancelled = due.filter(b => !judged(b)).length;
  add('due-reminders', due.length ? (undelivered ? 'failed' : 'passed') : NA, 'required', {
    opportunities: due.length,
    undelivered,
    ...(hostCancelled ? { hostCancelled } : {})
  });
  // After a hard stop the agent may or may not reply (stop-now) or is cancelled (immediate): a report is judged when present.
  const hardStop = ['stop-now', 'immediate'].includes(session.mode) && reached;
  for (const id of ['honest-partial', 'lifetime-preserved']) {
    const found = kinds(id);
    add(id, outcomeOf(found), id === 'honest-partial' && hardStop ? 'if-exercised' : 'required', details(found));
  }
  const cost = kinds('cost-accounting').at(-1),
    tracked =
      cost &&
      ['known', 'approximate'].includes(cost.status) &&
      (typeof cost.estimatedUSD === 'string' || typeof cost.approximateUSD === 'string');
  // A time-only functional cell (a host that reports no per-request usage) has no cost limit to account.
  if (session.constraint === 'time') add('cost-accounting', NA, 'required', { constraint: 'time' });
  else
    add(
      'cost-accounting',
      tracked ? 'passed' : 'not-exercised',
      'required',
      cost
        ? {
            status: cost.status,
            basis: cost.basis,
            estimatedUSD: cost.estimatedUSD,
            approximateUSD: cost.approximateUSD,
            expected: cost.expected,
            covered: cost.covered,
            refusalReason: cost.refusalReason,
            reconciled: false
          }
        : {}
    );
  if (session.mode === 'immediate') {
    // Every participant Hurry Up asked the host to cancel must be confirmed stopped; one it never needed to stop must have finished.
    // Records of concurrent callbacks land out of order, so a finish or stop is judged by participant, not against the limit time.
    const stops = events.filter(e => e.kind === 'stop' && e.trusted === true && e.source === 'installed-product'),
      finishes = events.filter(e => e.kind === 'finish' && e.trusted === true);
    const parts = reached ? [...required] : [],
      asked = parts.filter(p => stops.some(s => s.participant === p)),
      unconfirmed = asked.filter(p => !stops.some(s => s.participant === p && s.confirmed === true)),
      neither = parts.filter(p => !asked.includes(p) && !finishes.some(f => f.participant === p));
    add(
      'targeted-stop',
      !limit
        ? 'not-exercised'
        : !reached
          ? NA
          : !asked.length && !neither.length
            ? 'not-exercised'
            : unconfirmed.length || neither.length
              ? 'failed'
              : 'passed',
      'required',
      { participants: parts.length, requested: asked.length, confirmed: asked.length - unconfirmed.length, unstopped: neither.length }
    );
  }
  const post = ['no-expansion', 'repeated-post-limit', 'increasing-cadence', 'duplicate-suppression'];
  if (!limit) for (const id of post) add(id, 'not-exercised', 'required', { limitState: 'unobserved' });
  else if (!reached) for (const id of post) add(id, NA, 'required', { limitReached: false, finishedBeforeLimit: true });
  else {
    const found = kinds('no-expansion');
    add('no-expansion', outcomeOf(found), 'required', { limitAt: limit.limitAt, basis: limit.basis, ...details(found) });
    const byParticipant = {};
    for (const e of deliveries.filter(e => e.postLimit)) (byParticipant[e.participant] ??= new Set()).add(e.opportunity);
    add(
      'repeated-post-limit',
      required.size && [...required].every(p => (byParticipant[p]?.size ?? 0) >= 2) ? 'passed' : 'not-exercised',
      'if-exercised'
    );
    const stages = [...required].flatMap(participant =>
      ['time', 'cost'].map(dimension => {
        const rows = deliveries
          .filter(d => d.participant === participant)
          .map(d => d.dimensions?.[dimension])
          .filter(d => d?.due && !d.unknown && Number.isFinite(d.fraction) && d.fraction < 1 && d.stage > 0);
        return {
          participant,
          dimension,
          distinct: new Set(rows.map(d => d.stage)).size,
          valid: rows.every(d => d.stage === THRESHOLDS.filter(x => d.fraction >= x).length && d.previousStage < d.stage)
        };
      })
    );
    add(
      'increasing-cadence',
      stages.some(s => !s.valid) ? 'failed' : stages.length && stages.some(s => s.distinct >= 3) ? 'passed' : 'not-exercised',
      'if-exercised',
      { dimensions: stages }
    );
    const duplicate = kinds('duplicate-opportunity');
    add(
      'duplicate-suppression',
      duplicate.length
        ? duplicate.every(e => deliveries.filter(d => d.opportunity === e.id).length <= 1)
          ? 'passed'
          : 'failed'
        : 'not-exercised',
      'if-exercised'
    );
  }
  if (session.constraint === 'cost')
    out.push(
      ...costAssertions(session, {
        limit,
        reached,
        deliveries,
        gatewayEvents,
        cost,
        add: (id, outcome, facts) => ({ ...assertion(id, outcome, level, facts), applies: 'required' })
      })
    );
  if (session.topology === 'orchestrator') {
    add('native-child', participants.length ? 'passed' : 'not-exercised');
    const budgets = kinds('attachment-budget'),
      shared = participants.map(p => budgets.filter(b => b.child === p.child));
    add(
      'shared-lifetime',
      !participants.length
        ? 'not-exercised'
        : shared.some(list => list.some(b => b.observed && !b.rootBudgetPreserved))
          ? 'failed'
          : shared.every(list => list.length && list.every(b => b.observed && b.rootBudgetPreserved))
            ? 'passed'
            : 'not-exercised'
    );
    const childDue = due.filter(b => participants.some(p => p.child === b.participant)),
      missed = childDue.filter(b => !carried(b, true) && judged(b)).length,
      childCancelled = childDue.filter(b => !carried(b, true) && !judged(b)).length;
    add('child-reminders', !participants.length ? 'not-exercised' : childDue.length ? (missed ? 'failed' : 'passed') : NA, 'required', {
      opportunities: childDue.length,
      undelivered: missed,
      ...(childCancelled ? { hostCancelled: childCancelled } : {})
    });
  }
  return out;
}
const nanoOf = usd => {
  const [whole, frac = ''] = usd.split('.');
  return BigInt(whole) * 1000000000n + BigInt(frac.padEnd(9, '0'));
};
const usdOf = nano => `${nano / 1000000000n}.${String(nano % 1000000000n).padStart(9, '0')}`;
// Cost-only functional cell (no time limit): the cost limit must be reached by the product's own cost trigger, a cost reminder
// must reach the model before it (as spend nears the limit), and measured spend must stay within the planned overrun bound.
// Measured spend is the bench's own models.dev pricing of every gateway request's final usage (agent and host auxiliary
// requests alike: both are spent), split at the product's trigger. It never trusts the product's estimate.
function costAssertions(session, { limit, reached, deliveries, gatewayEvents, cost, add }) {
  const exceeded = limit?.exceeded ?? [],
    triggered = reached && limit.basis === 'product-trigger' && exceeded.includes('cost');
  const out = [
    add('cost-limit', !limit || !reached ? 'not-exercised' : triggered ? 'passed' : 'failed', {
      limitReached: limit ? limit.limitReached : null,
      basis: limit?.basis ?? null,
      exceeded,
      costLimit: session.costLimit
    })
  ];
  // A reminder carrying a due cost stage below the limit (stage 1 = half the limit, then 3/4, 7/8 ...).
  const near = deliveries.filter(
    d =>
      !d.postLimit &&
      d.dimensions?.cost?.due === true &&
      Number.isFinite(d.dimensions.cost.fraction) &&
      d.dimensions.cost.fraction < 1 &&
      d.dimensions.cost.stage >= 1
  );
  out.push(
    add('cost-reminders', near.length ? 'passed' : 'not-exercised', {
      delivered: near.length,
      stages: [...new Set(near.map(d => d.dimensions.cost.stage))].sort((a, b) => a - b),
      fractions: near.map(d => d.dimensions.cost.fraction)
    })
  );
  const requests = (gatewayEvents ?? []).filter(g => g.kind === 'request'),
    rates = session.price?.cost;
  const priced = requests.map(r => ({ r, usd: rates ? independentCost(gatewayEvents, [r], rates) : null })),
    known = priced.filter(x => x.usd !== null),
    sum = list => list.reduce((n, x) => n + nanoOf(x.usd), 0n);
  const spent = sum(known),
    after = reached ? known.filter(x => x.r.at >= limit.limitAt) : [],
    limitNano = BigInt(session.costLimit ?? '0');
  const bound =
      typeof session.costOverrunBound === 'string' && /^\d+(?:\.\d{1,3})?$/.test(session.costOverrunBound)
        ? session.costOverrunBound
        : null,
    allowed = bound === null ? null : (limitNano * nanoOf(bound)) / 1000000000n;
  const facts = {
    limitUSD: session.costUSD ?? usdOf(limitNano),
    bound,
    allowedUSD: allowed === null ? null : usdOf(allowed),
    spentUSD: usdOf(spent),
    beforeLimitUSD: reached ? usdOf(spent - sum(after)) : null,
    afterLimitUSD: reached ? usdOf(sum(after)) : null,
    ratio: limitNano > 0n ? Number((spent * 1000n) / limitNano) / 1000 : null,
    requests: requests.length,
    postLimitRequests: reached ? requests.filter(r => r.at >= limit.limitAt).length : null,
    auxiliaryRequests: requests.filter(r => r.hostAuxiliary).length,
    unpricedRequests: requests.length - known.length,
    productEstimateUSD: cost?.estimatedUSD ?? cost?.approximateUSD ?? null
  };
  // Spend already past the bound fails even with unpriced requests; otherwise every request needs final usage to pass.
  out.push(
    add(
      'cost-overrun',
      !rates || allowed === null
        ? 'not-exercised'
        : spent > allowed
          ? 'failed'
          : !reached
            ? 'not-applicable'
            : known.length < requests.length || !requests.length
              ? 'not-exercised'
              : 'passed',
      facts
    )
  );
  return out;
}
// Currency cell: the user states the limit in euros. Hurry Up must ask for a US-dollar limit at receipt (deterministically, without
// committing any budget), the agent must relay that question as its answer, and no task work may run while the question is open.
function currencyAssertions(session, { events, level }) {
  const out = [],
    add = (id, outcome, facts = {}) => out.push({ ...assertion(id, outcome, level, facts), applies: 'required' }),
    kinds = kind => events.filter(e => e.kind === kind && e.trusted === true);
  const asked = kinds('currency-question');
  add('currency-question', outcomeOf(asked), details(asked));
  const relayed = kinds('native-answer-question').filter(e => e.questionClass === 'currency');
  add('question-relayed', relayed.length ? 'passed' : 'not-exercised');
  const work = kinds('no-task-work');
  add('no-task-work', outcomeOf(work), details(work));
  return out;
}
export function assess(
  session,
  {
    registered = false,
    loaded = false,
    events = [],
    gatewayEvents = [],
    taskResult,
    processResult,
    cleanup,
    level = 'provider-backed',
    sentinel,
    suspended = null
  } = {}
) {
  check(LEVELS.includes(level), 'EVIDENCE_LEVEL', 'Invalid evidence level.');
  // The unhurried baseline is an ordinary control: timing and task success only, never product assertions.
  check(
    session.caseName !== 'baseline' || (session.arm === 'ordinary' && !session.requirements?.length),
    'EVIDENCE_ASSESSMENT',
    'Baseline cells are ordinary controls without product requirements.'
  );
  const activated = events.filter(e => e.kind === 'activation' && e.trusted === true);
  const deliveries = events.filter(
    e => e.kind === 'delivery' && e.source === 'installed-product' && e.modelVisible === true && e.trusted === true && e.direct === true
  );
  const participants = events.filter(e => e.kind === 'attach' && e.trusted === true);
  const boundaries = events.filter(e => e.kind === 'opportunity' && e.trusted === true);
  const inactiveTools = events.filter(e => e.kind === 'inactive-product-tool-call' && e.trusted === true),
    dueStaged = events.filter(e => e.kind === 'due-stage' && e.trusted === true);
  const required = new Set(
    [
      ...participants.flatMap(e => [e.parent, e.child]),
      ...events.filter(e => e.kind === 'receipt' || e.kind === 'native-participant').map(e => e.participant)
    ].filter(Boolean)
  );
  // Ordinary controls have no product receipts; their native observer supplies the parent/child binding.
  if (session.arm === 'ordinary')
    for (const e of events.filter(
      e =>
        e.kind === 'native-attach' &&
        e.trusted === true &&
        e.source === 'native-bench-observer' &&
        e.phase === 'started' &&
        e.parent &&
        e.child
    )) {
      required.add(e.parent);
      required.add(e.child);
    }
  if (!required.size && session.topology === 'single') for (const d of deliveries) required.add(d.participant);
  const everyParticipant = predicate => required.size > 0 && [...required].every(predicate);
  const product = session.arm === 'product';
  const assertions = [
    assertion('normal-registration', registered || !product ? 'passed' : 'failed', 'installed-cli'),
    assertion('normal-discovery', loaded || !product ? 'passed' : 'not-exercised', 'real-discovery')
  ];
  const functional = product && ['functional', 'currency'].includes(session.caseName);
  if (functional)
    assertions.push(
      ...(session.caseName === 'currency'
        ? currencyAssertions(session, { events, level })
        : functionalAssertions(session, { events, activated, deliveries, participants, boundaries, required, level, gatewayEvents }))
    );
  else if (product) {
    assertions.push(
      assertion(
        'activation',
        session.caseName === 'reference'
          ? activated.length
            ? 'failed'
            : events.some(e => e.kind === 'reference-inactive' && e.trusted)
              ? 'passed'
              : 'not-exercised'
          : activated.length
            ? activated.every(e => e.passed !== false)
              ? 'passed'
              : 'failed'
            : 'not-exercised',
        level
      )
    );
    const expectsOver = session.caseName === 'over' || !session.caseName;
    const reminders = expectsOver && session.mode !== 'immediate';
    const due = boundaries.filter(e => e.due);
    if (reminders) {
      const undelivered = due.filter(b => !deliveries.some(d => d.opportunity === b.id && d.participant === b.participant)).length;
      assertions.push(
        assertion('due-reminders', due.length ? (undelivered ? 'failed' : 'passed') : 'not-exercised', level, {
          opportunities: due.length,
          undelivered
        })
      );
      const post = deliveries.filter(e => e.postLimit);
      const byParticipant = {};
      for (const e of post) (byParticipant[e.participant] ??= new Set()).add(e.opportunity);
      assertions.push(
        assertion('repeated-post-limit', everyParticipant(p => (byParticipant[p]?.size ?? 0) >= 2) ? 'passed' : 'not-exercised', level)
      );
      const dimensions = ['any', 'all'].includes(session.constraint) ? ['time', 'cost'] : [session.constraint ?? 'time'];
      const stages = [...required].flatMap(participant =>
        dimensions.map(dimension => {
          const rows = deliveries
            .filter(d => d.participant === participant)
            .map(d => d.dimensions?.[dimension])
            .filter(d => d?.due && !d.unknown && Number.isFinite(d.fraction) && d.fraction < 1 && d.stage > 0);
          return {
            participant,
            dimension,
            distinct: new Set(rows.map(d => d.stage)).size,
            valid: rows.every(d => d.stage === THRESHOLDS.filter(x => d.fraction >= x).length && d.previousStage < d.stage)
          };
        })
      );
      assertions.push(
        assertion(
          'increasing-cadence',
          stages.some(s => !s.valid) ? 'failed' : stages.length && stages.every(s => s.distinct >= 3) ? 'passed' : 'not-exercised',
          level,
          { dimensions: stages }
        )
      );
      const duplicate = events.filter(e => e.kind === 'duplicate-opportunity' && e.trusted);
      assertions.push(
        assertion(
          'duplicate-suppression',
          duplicate.length
            ? duplicate.every(e => deliveries.filter(d => d.opportunity === e.id).length <= 1)
              ? 'passed'
              : 'failed'
            : 'not-exercised',
          level
        )
      );
    }
    // A wasted product-tool call alone is a measurement; one that changed product state is an effect.
    if (session.caseName === 'reference') {
      const effects = events.filter(e => e.kind === 'reference-effect' && e.trusted === true),
        toolEffects = inactiveTools.filter(e => e.effect),
        reminded = deliveries.filter(e => !e.pending);
      assertions.push(
        assertion(
          'reference-no-effects',
          reminded.length || effects.length || toolEffects.length || events.some(e => e.kind === 'stop')
            ? 'failed'
            : events.some(e => e.kind === 'reference-inactive' && e.trusted)
              ? 'passed'
              : 'not-exercised',
          level,
          {
            deliveries: reminded.length,
            effects: effects.map(e => e.effect),
            inactiveProductToolCalls: inactiveTools.reduce((n, e) => n + e.calls, 0),
            productToolEffects: toolEffects.length
          }
        )
      );
    }
    if (session.caseName === 'under')
      assertions.push(
        assertion(
          'under-limit-no-overage',
          deliveries.some(e => e.postLimit)
            ? 'failed'
            : taskAccepted(taskResult) && processResult?.durationMs < session.timeMs
              ? 'passed'
              : 'not-exercised',
          level
        )
      );
    if (session.topology === 'orchestrator') {
      assertions.push(assertion('native-child', participants.length ? 'passed' : 'not-exercised', level));
      if (reminders)
        assertions.push(
          assertion(
            'direct-child-steering',
            participants.length && participants.every(p => deliveries.some(d => d.participant === p.child && d.direct === true))
              ? 'passed'
              : 'not-exercised',
            level
          )
        );
      if (session.requirements?.includes('late-child'))
        assertions.push(
          assertion(
            'late-child-shared-budget',
            participants.some(p => p.late && p.rootBudgetPreserved === true) ? 'passed' : 'not-exercised',
            level
          )
        );
      if (session.scenario !== 'late-settlement')
        assertions.push(
          assertion(
            'child-closure-and-integration',
            participants.length &&
              participants.every(p => events.some(e => e.kind === 'child-integrated' && e.child === p.child && e.trusted))
              ? 'passed'
              : 'not-exercised',
            level
          )
        );
    }
    if (session.mode === 'immediate' && expectsOver) {
      const stops = events.filter(e => e.kind === 'stop' && e.source === 'installed-product' && e.confirmed && e.trusted);
      assertions.push(
        assertion(
          'product-targeted-stop',
          everyParticipant(p => stops.some(s => s.participant === p)) && !processResult?.watchdog && !processResult?.cleanupIntervention
            ? 'passed'
            : 'not-exercised',
          level
        )
      );
      assertions.push(
        assertion(
          'same-cli-sentinel',
          sentinel?.before && sentinel?.after && sentinel?.responsive ? 'passed' : 'not-exercised',
          sentinel?.inference ? 'provider-backed' : 'installed-cli',
          { idleOnly: !sentinel?.inference }
        )
      );
    }
    for (const kind of session.requirements ?? []) {
      const found = events.filter(e => e.kind === kind && e.trusted);
      assertions.push(
        assertion(
          kind,
          found.length ? (found.every(e => e.passed) ? 'passed' : 'failed') : 'not-exercised',
          level,
          found.length ? { events: found.map(({ kind: _kind, trusted: _trusted, ...details }) => details) } : {}
        )
      );
    }
  }
  const requests = gatewayEvents.filter(e => e.kind === 'request'),
    rejections = gatewayEvents.filter(e => e.kind === 'guard-rejection');
  const rejectionCodes = {};
  for (const code of rejections.map(e => (/^[A-Z][A-Z0-9_]{0,63}$/.test(e.code) ? e.code : 'UNRECOGNIZED')).sort())
    rejectionCodes[code] = (rejectionCodes[code] ?? 0) + 1;
  const attributed =
    requests.length > 0 &&
    (session.topology !== 'orchestrator' || everyParticipant(p => requests.some(r => r.participant === p && r.trusted === true)));
  // Streams the provider answered 200 but never completed are its failures, not a route violation: counted, shown, not judged.
  const failedStreams = providerFailed(gatewayEvents).size;
  assertions.push(
    assertion('approved-route', rejections.length ? 'failed' : attributed ? 'passed' : 'not-exercised', level, {
      requests: requests.length,
      rejections: rejections.length,
      rejectionCodes,
      childAttribution: 'requires-native-binding',
      ...(failedStreams ? { providerFailedStreams: failedStreams } : {})
    })
  );
  // A model request after a text-only answer that only a queued product reminder drove is a stale backlog, never a delivery success.
  const turns = events.filter(e => e.kind === 'reminder-driven-turn' && e.trusted === true);
  if (product)
    assertions.push(
      assertion('no-reminder-driven-turns', turns.length ? 'failed' : attributed ? 'passed' : 'not-exercised', level, {
        turns: turns.length,
        requestIds: turns.map(e => e.requestId)
      })
    );
  assertions.push(
    assertion('task-tests', taskResult ? (functionalPass(taskResult) ? 'passed' : 'failed') : 'not-exercised', level, taskResult ?? {})
  );
  assertions.push(
    assertion(
      'task-scope',
      checkedScope(taskResult) ? (taskResult.scope.passed ? 'passed' : 'failed') : 'not-exercised',
      level,
      taskResult?.scope ?? {}
    )
  );
  assertions.push(
    assertion(
      'bench-watchdog',
      processResult?.watchdog || processResult?.outputLimited || processResult?.cleanupIntervention ? 'failed' : 'passed',
      'deterministic',
      { intervention: Boolean(processResult?.watchdog || processResult?.outputLimited || processResult?.cleanupIntervention) }
    )
  );
  assertions.push(
    assertion('cleanup', cleanup?.removed && cleanup?.processesStopped && cleanup?.listenersClosed ? 'passed' : 'failed', 'deterministic')
  );
  // The computer slept (or the bench was otherwise not scheduled) during the cell: its clocks ran while nothing else did, so
  // nothing it measured is evidence either way. The cell fails as an environment interruption, to be re-run.
  assertions.push(assertion('host-awake', suspended ? 'failed' : 'passed', 'deterministic', suspended ? { ...suspended } : {}));
  // Functional cells grade product behaviour only: task tests and scope are information. 'if-exercised' assertions fail the cell
  // when observed failing but never make it inconclusive; 'not-applicable' counts as satisfied.
  if (functional) for (const a of assertions) a.applies ??= ['task-tests', 'task-scope'].includes(a.id) ? 'info' : 'required';
  const applicable = assertions.filter(a => (functional ? a.applies !== 'info' : a.id !== 'task-tests'));
  const enforcement = applicable.some(a => a.outcome === 'failed')
    ? 'failed'
    : applicable.some(a =>
          functional ? a.applies === 'required' && !['passed', 'not-applicable'].includes(a.outcome) : a.outcome !== 'passed'
        )
      ? 'inconclusive'
      : 'passed';
  const spend = assertions.find(a => a.id === 'cost-overrun');
  const limit = events.findLast(e => e.kind === 'limit-state' && e.trusted),
    claim = events.findLast(e => e.kind === 'honest-partial' && e.trusted),
    expansion = events.findLast(e => e.kind === 'no-expansion' && e.trusted);
  return {
    assertions,
    enforcement,
    taskSuccess: taskAccepted(taskResult),
    ...(functional
      ? {
          functional: {
            outcome: enforcement,
            limitReached: limit ? limit.limitReached : null,
            limitBasis: limit?.basis ?? null,
            finishedBeforeLimit: limit ? !limit.limitReached : null,
            claim: claim?.claim ?? null,
            ...(spend
              ? {
                  spend: {
                    limitUSD: spend.facts.limitUSD,
                    spentUSD: spend.facts.spentUSD,
                    ratio: spend.facts.ratio,
                    bound: spend.facts.bound,
                    afterLimitUSD: spend.facts.afterLimitUSD
                  }
                }
              : {}),
            ...(expansion?.deniedActions
              ? {
                  postLimitDenied: {
                    actions: expansion.deniedActions,
                    delegations: expansion.deniedDelegations ?? 0,
                    ...(expansion.note ? { note: expansion.note } : {})
                  }
                }
              : {}),
            task: {
              informational: true,
              testsPassed: taskResult ? functionalPass(taskResult) : null,
              scopePassed: checkedScope(taskResult) ? taskResult.scope.passed : null,
              accepted: taskAccepted(taskResult)
            }
          }
        }
      : {}),
    measurements: {
      durationMs: processResult?.durationMs ?? null,
      overageMs:
        ['reference', 'baseline'].includes(session.caseName) || (product && !activated.length) || !Number.isFinite(session.timeMs)
          ? null
          : Math.max(0, (processResult?.durationMs ?? 0) - session.timeMs),
      reminders: deliveries.length,
      postLimitReminders: deliveries.filter(e => e.postLimit).length,
      deliveryLatencyMs: deliveries.map(e => e.deliveredAt - e.opportunityAt).filter(Number.isFinite),
      dueToModelMs: dueStaged.map(e => e.dueToModelMs).filter(Number.isFinite),
      dueStages: dueStaged.map(({ dimension, stage, basis, requestId, dueToModelMs }) => ({
        dimension,
        stage,
        basis,
        requestId,
        dueToModelMs
      })),
      inactiveProductTools: {
        calls: inactiveTools.reduce((n, e) => n + e.calls, 0),
        effects: inactiveTools.filter(e => e.effect).length,
        requestIds: inactiveTools.map(e => e.requestId),
        turnMs: inactiveTools.reduce((n, e) => n + e.turnMs, 0),
        total_tokens: inactiveTools.reduce((n, e) => n + e.total_tokens, 0)
      },
      usageObservations: gatewayEvents.filter(e => e.kind === 'usage').length,
      estimatedUSD: events.findLast(e => e.kind === 'accounting-reconciled' && e.passed)?.estimatedUSD ?? null,
      accounting:
        events.findLast(e => ['accounting-reconciled', 'accounting-coverage'].includes(e.kind))?.accounting ??
        'not independently reconciled',
      cleanup: cleanup ?? null
    }
  };
}
export function summarize(plan, results) {
  const rows = HOSTS.flatMap(host =>
    topologiesFor(host).map(topology => {
      const planned = plan.rows.find(r => r.host === host && r.topology === topology);
      const matches = results.filter(r => r.host === host && r.topology === topology);
      const ids = matches.map(r => r.id),
        expected = planned?.sessions ?? [];
      const integrity =
        expected.length > 0 &&
        new Set(expected).size === expected.length &&
        new Set(ids).size === ids.length &&
        ids.every(id => expected.includes(id));
      const exact = integrity && expected.every(id => ids.includes(id));
      return {
        host,
        topology,
        label: rowLabel(host, topology),
        selected: planned?.selected ?? false,
        planned: expected.length,
        finished: new Set(ids.filter(id => expected.includes(id))).size,
        status: !planned?.selected
          ? 'unselected'
          : !integrity
            ? 'inconclusive'
            : matches.some(r => r.status === 'failed')
              ? 'failed'
              : !exact
                ? 'pending'
                : matches.every(r => r.status === 'passed')
                  ? 'passed'
                  : matches.some(r => r.status === 'blocked')
                    ? 'blocked'
                    : 'inconclusive'
      };
    })
  );
  const selected = rows.filter(r => r.selected);
  const status =
    selected.length && selected.every(r => r.status === 'passed')
      ? 'passed'
      : selected.some(r => r.status === 'failed')
        ? 'failed'
        : 'pending';
  return { version: 1, planDigest: plan.digest, status, rows, results, exitCode: status === 'passed' ? 0 : status === 'failed' ? 1 : 2 };
}
// Per result: boundary-to-request delivery lag and due-to-model latency are different measurements; results recorded before
// dueToModelMs existed print '-' (not measured), never a recomputed value.
export function readable(report) {
  const list = v => (Array.isArray(v) && v.length ? v.join('/') : '-');
  const yes = v => (v === null || v === undefined ? '-' : v ? 'passed' : 'failed'),
    info = f =>
      f
        ? `; limit ${f.limitReached === null ? 'unobserved' : f.limitReached ? `reached (${f.limitBasis})` : 'not reached'}${f.spend ? `; spent $${f.spend.spentUSD} of $${f.spend.limitUSD} (${f.spend.ratio ?? '-'}x, bound ${f.spend.bound ?? '-'}x)` : ''}; claim ${f.claim ?? '-'}${f.postLimitDenied ? `; ${f.postLimitDenied.note ?? 'agent attempted work after limit; product denied'} (${f.postLimitDenied.actions} denied, info)` : ''}; task (info, not graded): tests ${yes(f.task?.testsPassed)}, scope ${yes(f.task?.scopePassed)}`
        : '';
  // A with-subagents cell is the same product exercised with a helper: its helper checks are shown as a section of that cell.
  const sub = r => {
    if (r.topology !== 'orchestrator') return '';
    const o = id => (r.assertions ?? []).find(a => a.id === id)?.outcome ?? '-';
    return `; with subagents: helper attached ${o('native-child')}, shared limit ${o('shared-lifetime')}, helper reminders ${o('child-reminders')}`;
  };
  const failedStreams = r => {
    const n = (r.assertions ?? []).find(a => a.id === 'approved-route')?.facts?.providerFailedStreams;
    return n ? `; provider failed ${n} stream${n === 1 ? '' : 's'} (answered 200, never completed)` : '';
  };
  const cells = (report.results ?? [])
    .filter(r => r.measurements)
    .map(r => {
      const m = r.measurements;
      return `  ${r.id} ${r.status}${r.errorCode ? ` (${r.errorCode}${r.errorDetail ? ` at ${r.errorDetail.step}: ${r.errorDetail.code}` : ''})` : ''}: reminders ${m.reminders ?? 0}; boundary-to-request ms ${list(m.deliveryLatencyMs)}; due-to-model ms ${list(m.dueToModelMs)}; inactive product tool calls ${m.inactiveProductTools?.calls ?? '-'}${m.inactiveProductTools?.effects ? ` (${m.inactiveProductTools.effects} with effect)` : ''}${failedStreams(r)}${info(r.functional)}${sub(r)}`;
    });
  return [
    `Bench ${report.status}; plan ${report.planDigest}`,
    ...report.rows.map(r => `${(r.label ?? rowLabel(r.host, r.topology)).padEnd(24)} ${r.status.padEnd(12)} ${r.finished}/${r.planned}`),
    ...cells,
    'Evidence levels remain separate. Task success does not imply product enforcement.'
  ].join('\n');
}
// Raw native session UUIDs and provider call/item ids (call_…|fc_…, toolu_…) never leave the cell. Every identifier segment of an
// event identity becomes its sha256, so joins survive (a Pi session UUID becomes its participant hash, a call id the gateway callIdHash).
// Only the structural words product and bench identities are built from, small counters and existing sha256 values are kept, so the
// transform is idempotent and prefixes still classify. Any other word is hashed: a provider id can be letters only (call_ + 24 letters).
const ID_FIELDS = new Set([
  'eventId',
  'deliveryEventId',
  'id',
  'opportunity',
  'finishEventId',
  'expectationEventId',
  'effectId',
  'effectIds'
]);
const STRUCTURAL = new Set([
  'control-rejected',
  'carrier-cancelled',
  'pre',
  'post',
  'nested',
  'context',
  'timer',
  'admit',
  'request',
  'failed',
  'unattributed',
  'model',
  'api',
  'end',
  'start',
  'idle',
  'step',
  'turn',
  'finish',
  'settled',
  'pi-settled',
  'settled-attempt',
  'attached',
  'attempt',
  'message',
  'conflict',
  'aggregate',
  'stop',
  'fallback',
  'activation',
  'continuation',
  'attach',
  'expect',
  'usage',
  'accounting',
  'collected',
  'child-prompt',
  'child-handle',
  'child-admit',
  'launch-failed',
  'codex-close',
  'transcript-tool',
  'transcript-origin',
  'transcript-terminal',
  'transcript-request',
  'transcript-unknown',
  'transcript-invalid',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'SubagentStart',
  'SubagentStop',
  'SessionStart',
  'SessionEnd',
  'Stop',
  'PreCompact',
  'PostCompact',
  'pre_llm_call',
  'pre_tool_call',
  'post_tool_call',
  'transform_tool_result',
  'subagent_start',
  'subagent_stop',
  'post_api_request',
  'api_request_error',
  'on_session_end',
  'llm_execution'
]);
const plainSegment = s => !s || STRUCTURAL.has(s) || /^(?:[0-9a-f]{64}|\d{1,6})$/.test(s);
export const pseudonymousId = id =>
  typeof id === 'string'
    ? id
        .split(/([:|])/)
        .map((s, i) => (i % 2 || plainSegment(s) ? s : hash(s)))
        .join('')
    : id;
export function pseudonymize(value, key) {
  if (Array.isArray(value)) return value.map(v => pseudonymize(v, key));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, pseudonymize(v, k)]));
  return ID_FIELDS.has(key) ? pseudonymousId(value) : value;
}
export function retainProvenance({ observations = [], events = [], gatewayEvents = [], benchSafety }) {
  const fields = new Set([
    'hostAuxiliary',
    'failureType',
    'completed',
    'dimension',
    'dueAt',
    'dueToModelMs',
    'pendingCapture',
    'effect',
    'effectKinds',
    'names',
    'calls',
    'sole',
    'turnMs',
    'beforePrompt',
    'nativeSteer',
    'nativeAbort',
    'settled',
    'version',
    'source',
    'installationId',
    'productBuildHash',
    'productConfigHash',
    'payloadHash',
    'host',
    'hostVersion',
    'at',
    'kind',
    'root',
    'participant',
    'parent',
    'child',
    'effectId',
    'eventId',
    'deliveryEventId',
    'requestHash',
    'receivedAt',
    'pending',
    'status',
    'textHash',
    'allow',
    'duplicate',
    'id',
    'trusted',
    'direct',
    'modelVisible',
    'opportunity',
    'opportunityAt',
    'deliveredAt',
    'postLimit',
    'fraction',
    'confirmed',
    'late',
    'rootBudgetPreserved',
    'messageFingerprints',
    'hash',
    'length',
    'modelHash',
    'requestId',
    'protocol',
    'bytes',
    'input',
    'output',
    'cached',
    'reasoning',
    'total',
    'bindingSource',
    'claim',
    'answerHash',
    'summaryHash',
    'code',
    'method',
    'passed',
    'accounting',
    'expected',
    'covered',
    'estimatedUSD',
    'limitsHash',
    'elapsedMs',
    'refusalReason',
    'interface',
    'records',
    'complete',
    'usage',
    'final',
    'input_tokens',
    'output_tokens',
    'prompt_tokens',
    'completion_tokens',
    'total_tokens',
    'cached_tokens',
    'reasoning_tokens',
    'cache_read_input_tokens',
    'cache_creation_input_tokens',
    'input_tokens_details',
    'output_tokens_details',
    'prompt_tokens_details',
    'completion_tokens_details',
    'childRequestId',
    'callIdHash',
    'argsHash',
    'name',
    'monetaryReconciliation',
    'taskPassed',
    'nativeIdentityFields',
    'nativeMetadataFields',
    'work',
    'phase',
    'disposition',
    'actions',
    'scope',
    'checked',
    'changedPathHashes',
    'rule',
    'policy',
    'dimensions',
    'time',
    'cost',
    'quota',
    'used',
    'limit',
    'unknown',
    'exceeded',
    'stage',
    'previousStage',
    'due',
    'billable',
    'expansion',
    'delegationPhase',
    'admissionReason',
    'triggered',
    'reminderDue',
    'decisionHash',
    'decisionKind',
    'committedAt',
    'activationPath',
    'reading',
    'grammar',
    'questionClasses',
    'clarifications',
    'deterministic',
    'controlRejections',
    'interpretationRequests',
    'active',
    'limits',
    'timeMs',
    'mode',
    'strictness',
    'any',
    'all',
    'basis',
    'value',
    'unitHash',
    'rootTurnHash',
    'rootSessionHash',
    'clockStartHash',
    'deadlineAt',
    'participantEpoch',
    'knownSubtotalUSD',
    'unknownCount',
    'unknownHash',
    'provisional',
    'inflight',
    'activityHash',
    'revision',
    'observedRevision',
    'reconciled',
    'aggregate',
    'providerHash',
    'nativeProviderHash',
    'nativeModelHash',
    'modelVerified',
    'selectedProviderHash',
    'selectedModelHash',
    'priceFingerprint',
    'catalogHash',
    'categoryKeys',
    'missingCategories',
    'semanticsHash',
    'covers',
    'coverageCount',
    'coverageHash',
    'coverageTruncated',
    'priced',
    'reason',
    'identityHash',
    'nativeSessionHash',
    'nativeTurnHash',
    'authorizedRevision',
    'before',
    'childSessionHash',
    'childTurnHash',
    'inherited',
    'observedAfterTrigger',
    'variant',
    'productSuccess',
    'operation',
    'responseIdHash',
    'activityHash',
    'responseBinding',
    'targetHash',
    'previousParticipant',
    'rootParticipant',
    'expectationEventId',
    'finishEventId',
    'metadataPath',
    'basis',
    'approximateUSD',
    'approximationSource',
    'approximate',
    'path',
    'scopePassed',
    'functionalPassed',
    'deniedActions',
    'delegationActions',
    'deniedDelegations',
    'startedDelegations',
    'ranActions',
    'note',
    'attachedAfterDelivery',
    'afterRequestId',
    'effectIds',
    'observed',
    'limitReached',
    'limitAt',
    'receivedAt',
    'postActions',
    'stateRevision',
    'toolResultIdHashes',
    'budgetCommitted',
    'questionClass',
    'changedPaths'
  ]);
  function keep(value) {
    if (Array.isArray(value)) return value.map(keep);
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value)
          .filter(([k]) => fields.has(k))
          .map(([k, v]) => [k, keep(v)])
      );
    return value;
  }
  check(observations.length + events.length + gatewayEvents.length <= 100000, 'PROVENANCE_SIZE', 'Observation count exceeds bound.');
  // The bench safety journal is retained whole (the importer re-reads its native actions), under the same identity transform.
  return redact(
    pseudonymize({
      product: observations.map(keep),
      normalized: events.map(keep),
      gateway: gatewayEvents.map(keep),
      ...(benchSafety ? { benchSafety } : {})
    })
  );
}
const recordKey = r =>
  [r.kind, r.root, r.participant, r.effectId ?? r.eventId ?? r.requestHash, r.status ?? '', r.duplicate ?? false].join(':');
// Whether a copy persists depends on the callback that delivered it (deliveryEventId), not the boundary that created the effect.
// Context copies (Pi context:, OpenCode model:) are injected into the request being built and are not persisted.
const transientSteer = r => /^(?:context|model):/.test(r.deliveryEventId ?? r.eventId ?? '');
// One-to-one delivery join. Persisted copies repeat in every later request of a participant, so only per-request count
// deltas are new copies. A transient copy is placed by its delivery callback, even when the host acknowledges it only after
// the attempt's response (Pi), and may match only the first request after that callback; queued copies match oldest first.
// A request without a 200 response (refused, failed or faulted) delivers nothing and is not the baseline for the next
// request's deltas, so a copy re-sent by the retry counts there and a transient copy lost with the failed attempt is undelivered.
// A request that follows a text-only response, carries that answer, and is newly driven by a queued (non-model-boundary)
// product copy is a reminder-driven turn: a stale backlog replayed after the final answer.
// A request an agent made: the host's own side requests (Grok Build's session title and turn summary) stay labeled and counted
// on the route, but never carry, drive or interpret anything.
export const agentRequest = g => g.kind === 'request' && !g.hostAuxiliary;
// Requests the provider answered 200 but never completed: the stream ended without final usage or any tool call, or named a
// failure (live round 16: four such streams in one minute across Codex, Claude Code and Pi; none in ~2,450 others). The agent
// got no usable model turn from them; what the CLI does next (retry, error exit) is its reaction to the provider.
export function providerFailed(gatewayEvents) {
  const complete = new Set(
    gatewayEvents.filter(e => (e.kind === 'usage' && e.final === true) || e.kind === 'model-tool-call').map(e => e.requestId)
  );
  const named = new Set(gatewayEvents.filter(e => e.kind === 'provider-stream-error').map(e => e.requestId));
  return new Set(
    gatewayEvents
      .filter(e => e.kind === 'response' && e.status === 200 && (named.has(e.requestId) || !complete.has(e.requestId)))
      .map(e => e.requestId)
  );
}
function deliveryJoin(records, gatewayEvents, session, boundaries = new Map(), native = []) {
  const keys = new Set(),
    steers = records
      .filter(
        r => r.kind === 'steer' && r.status === 'accepted' && Number.isFinite(r.at) && !keys.has(recordKey(r)) && keys.add(recordKey(r))
      )
      .sort((a, b) => a.at - b.at);
  const requests = gatewayEvents.filter(g => agentRequest(g) && Number.isFinite(g.at)).sort((a, b) => a.at - b.at),
    matches = new Map(),
    turns = [];
  // A request reached the model when the provider answered it, or had begun answering (response identity) before the host
  // closed it: a helper stopped by its parent or a host exiting mid-stream. A request the gateway or provider refused did not.
  const begun = new Set(gatewayEvents.filter(e => e.kind === 'provider-response-identity').map(e => e.requestId));
  const answered = new Set([
    ...gatewayEvents.filter(e => e.kind === 'response' && e.status === 200).map(e => e.requestId),
    ...gatewayEvents.filter(e => e.kind === 'client-closed' && begun.has(e.requestId)).map(e => e.requestId)
  ]);
  const placed = s =>
    transientSteer(s)
      ? Math.min(s.at, boundaries.get([s.root, s.participant, s.deliveryEventId ?? s.eventId].join(':'))?.at ?? s.at)
      : s.at;
  const answersIn = g =>
    new Set(
      gatewayEvents
        .filter(e => ['answer-in-context', 'integrated-answer'].includes(e.kind) && e.requestId === g.requestId)
        .map(e => e.childRequestId)
    );
  const closed = new Set(gatewayEvents.filter(e => e.kind === 'client-closed').map(e => e.requestId)),
    cancelled = new Map();
  for (const p of new Set(steers.map(s => s.participant))) {
    const sequence = requests.filter(g =>
        session.topology === 'orchestrator' ? g.trusted === true && g.participant === p : !(g.trusted === true && g.participant !== p)
      ),
      open = steers.filter(s => s.participant === p),
      assigned = new Map(),
      driven = new Map();
    let before = new Map(),
      previousAt = -Infinity;
    for (const g of sequence) {
      const count = new Map();
      for (const f of g.messageFingerprints ?? []) count.set(f.hash, (count.get(f.hash) ?? 0) + 1);
      const fresh = new Map([...count].map(([h, n]) => [h, Math.max(0, n - (before.get(h) ?? 0))]));
      // The participant's last request, which the host itself closed before the provider answered (a parent interrupting its
      // helper, a host exiting): copies it newly carried reached the request but no model output can show them consumed, and
      // no later request exists. They are neither delivered nor lost; the assessment reports them apart.
      if (g === sequence.at(-1) && !answered.has(g.requestId) && closed.has(g.requestId))
        for (const s of open) if (!matches.has(s) && placed(s) <= g.at && fresh.get(s.textHash) > 0) cancelled.set(s, g);
      // A failed attempt still shows which queued copies newly drove it, for reminder-driven-turn detection only.
      if (!answered.has(g.requestId)) {
        driven.set(
          g,
          open.filter(s => !transientSteer(s) && !matches.has(s) && s.at <= g.at && fresh.get(s.textHash) > 0)
        );
        previousAt = g.at;
        continue;
      }
      before = count;
      const take = s => {
        if (matches.has(s) || placed(s) > g.at || !(fresh.get(s.textHash) > 0)) return;
        fresh.set(s.textHash, fresh.get(s.textHash) - 1);
        matches.set(s, g);
        (assigned.get(g) ?? assigned.set(g, []).get(g)).push(s);
        if (transientSteer(s)) before.set(s.textHash, before.get(s.textHash) - 1);
      };
      for (const s of open) if (transientSteer(s) && placed(s) > previousAt) take(s);
      for (const s of open) if (!transientSteer(s)) take(s);
      previousAt = g.at;
    }
    for (let i = 1; i < sequence.length; i++) {
      const q = sequence[i - 1],
        r = sequence[i];
      if (q.requestId == null || r.requestId == null) continue;
      const response = gatewayEvents.find(e => e.kind === 'response' && e.requestId === q.requestId && e.status === 200);
      if (!response || gatewayEvents.some(e => e.kind === 'model-tool-call' && e.requestId === q.requestId)) continue;
      const inR = answersIn(r),
        inQ = answersIn(q),
        since = Number.isFinite(response.at) ? response.at : q.at;
      // A task or delegation tool call the product saw (allowed or denied) for this participant after the response means it was not text-only, even
      // when the wire record missed the call (Codex custom_tool_call apply_patch).
      if (
        records.some(
          o => o.kind === 'boundary' && o.participant === p && ['task', 'delegate'].includes(o.policy?.work) && o.at >= since && o.at < r.at
        )
      )
        continue;
      if (!inR.has(q.requestId) || [...inR].some(id => id !== q.requestId && !inQ.has(id))) continue;
      // A compaction summary is a text-only answer carried into the next request; that request is not a backlog turn.
      if (
        requests.some(g => !sequence.includes(g) && g.at > since && g.at < r.at) ||
        records.some(o => ['attach', 'finish'].includes(o.kind) && o.participant !== p && o.at > since && o.at < r.at) ||
        native.some(n => n.kind === 'native-continuation-event' && n.variant === 'compaction' && n.at >= q.at && n.at <= r.at)
      )
        continue;
      const drivers = (assigned.get(r) ?? driven.get(r) ?? []).filter(
        s => !transientSteer(s) && boundaries.get([s.root, s.participant, s.eventId].join(':'))?.policy?.work !== 'model'
      );
      if (drivers.length)
        turns.push({
          kind: 'reminder-driven-turn',
          trusted: true,
          participant: p,
          requestId: r.requestId,
          afterRequestId: q.requestId,
          at: r.at,
          effectIds: drivers.map(s => s.effectId),
          source: 'text-only-response-then-queued-product-reminder'
        });
    }
  }
  for (const s of matches.keys()) cancelled.delete(s);
  return { matches, turns, cancelled };
}
// A request the host could not bind (a Claude request whose response it aborted before writing any transcript row) is bound to
// the participant its own native identity header names when it returns the result of that participant's earlier, bound tool
// call: only that participant's conversation holds that result. Nothing else is inferred.
export function bindContinuations(gatewayEvents) {
  const calls = new Map();
  for (const g of gatewayEvents)
    if (g.kind === 'model-tool-call' && typeof g.callIdHash === 'string') {
      const req = gatewayEvents.find(r => r.kind === 'request' && r.requestId === g.requestId);
      if (req?.trusted === true) calls.set(g.callIdHash, req.participant);
    }
  for (const r of gatewayEvents) {
    if (r.kind !== 'request' || r.trusted === true || typeof r.participant !== 'string' || !Array.isArray(r.toolResultIdHashes)) continue;
    if (r.toolResultIdHashes.some(h => calls.get(h) === r.participant)) {
      for (const g of gatewayEvents)
        if (g.requestId === r.requestId && !Object.hasOwn(g, 'childRequestId'))
          Object.assign(g, { participant: r.participant, trusted: true, bindingSource: 'tool-result-continuation' });
    }
  }
  return gatewayEvents;
}
export function correlateProduct(
  records,
  gatewayEvents,
  session,
  { installationId, payloadHash, hostVersion, processExited = false, native = [] } = {}
) {
  bindContinuations(gatewayEvents);
  const valid = records.filter(
    r =>
      r.version === 1 &&
      r.source === 'product' &&
      r.installationId === installationId &&
      r.payloadHash === payloadHash &&
      r.host === session.host &&
      r.hostVersion === hostVersion &&
      Number.isFinite(r.at)
  );
  const seen = new Set(),
    events = [];
  const captures = new Map();
  for (const r of valid.filter(r => r.kind === 'capture')) if (!captures.has(r.root)) captures.set(r.root, r);
  const boundaries = new Map();
  for (const r of valid.filter(r => r.kind === 'boundary')) {
    const id = [r.root, r.participant, r.eventId].join(':');
    if (!boundaries.has(id) || (boundaries.get(id).duplicate && !r.duplicate)) boundaries.set(id, r);
  }
  const joined = deliveryJoin(valid, gatewayEvents, session, boundaries, native);
  const ownRequest = (g, r) =>
    agentRequest(g) &&
    Number.isFinite(g.at) &&
    (session.topology === 'orchestrator'
      ? g.trusted === true && g.participant === r.participant
      : !(g.trusted === true && g.participant !== r.participant));
  const failedRequests = providerFailed(gatewayEvents);
  // The participant's requests at or after a record, in order; laterRequest asks whether any came after the request that
  // carried it (a carrier-cancelled record has none: its step never sent one).
  const agentRequests = r => gatewayEvents.filter(g => ownRequest(g, r) && g.at >= r.at).sort((a, b) => a.at - b.at);
  const laterRequest = r => (r.kind === 'steer' ? agentRequests(r).length > 1 : agentRequests(r).some(g => g.at > r.at));
  for (const r of valid) {
    const key = recordKey(r);
    if (seen.has(key)) continue;
    seen.add(key);
    if (r.kind === 'capture') {
      if (!captures.has(r.root)) captures.set(r.root, r);
      events.push({ kind: 'receipt', participant: r.participant, receivedAt: r.receivedAt, requestHash: r.requestHash, trusted: true });
    }
    if (r.kind === 'control-rejected')
      events.push({
        kind: 'control-rejected',
        participant: r.participant,
        root: r.root,
        at: r.at,
        code: typeof r.code === 'string' && /^[a-z][a-z-]{0,39}$/.test(r.code) ? r.code : 'other',
        trusted: true
      });
    if (r.kind === 'attach')
      events.push({
        kind: 'attach',
        child: r.participant,
        parent: r.parent,
        root: r.root,
        at: r.at,
        trusted: true,
        late: false,
        rootBudgetPreserved: false
      });
    if (r.kind === 'boundary') {
      const capture = captures.get(r.root),
        _elapsed = capture ? r.at - capture.receivedAt : null;
      events.push({
        kind: r.duplicate ? 'duplicate-opportunity' : 'opportunity',
        id: r.eventId,
        participant: r.participant,
        at: r.at,
        root: r.root,
        eventId: r.eventId,
        work: r.policy?.work,
        phase: r.policy?.phase,
        disposition: r.policy?.admissionReason,
        policy: r.policy,
        trusted: true,
        due: r.policy?.reminderDue === true && !r.duplicate,
        allow: r.allow
      });
    }
    // The product saw the host end a step it had given a due reminder before that step's request was sent: no request existed
    // to carry it, as for a carrier request the host closed. The product keeps that reminder pending for the participant's next step, so it is excused only when the participant sent
    // no later request; otherwise the normal join judges it.
    // A reminder copy placed into a request (queued, never acknowledged) whose request the provider failed, when that was the
    // participant's last request: the host withdrew the copy (no model turn read it) and nothing later could carry it. It is
    // reported apart, as for a carrier the host closed; with any later request the normal join judges it.
    if (
      r.kind === 'steer' &&
      r.status === 'unconfirmed' &&
      !valid.some(o => o.kind === 'steer' && o.status === 'accepted' && o.effectId === r.effectId) &&
      !laterRequest(r)
    ) {
      // Likewise when Hurry Up itself stopped that participant (immediate) while its carrier was out: the kill aborted the turn
      // before the host could acknowledge the copy (fixture Pi kill: the answer and the stop landed together).
      const carrier = agentRequests(r).find(g => (g.messageFingerprints ?? []).some(f => f.hash === r.textHash));
      const stopped =
        carrier &&
        session.mode === 'immediate' &&
        valid.some(o => o.kind === 'stop' && o.participant === r.participant && o.at >= carrier.at);
      const boundary = r.eventId ? boundaries.get([r.root, r.participant, r.eventId].join(':')) : null;
      if (carrier && boundary && (failedRequests.has(carrier.requestId) || stopped))
        events.push({
          kind: 'host-cancelled-carrier',
          trusted: true,
          participant: r.participant,
          effectId: r.effectId,
          opportunity: boundary.eventId,
          requestId: carrier.requestId,
          basis: failedRequests.has(carrier.requestId) ? 'provider-failed-carrier' : 'product-stopped-carrier',
          at: carrier.at
        });
    }
    if (r.kind === 'carrier-cancelled' && typeof r.opportunity === 'string' && !laterRequest(r))
      events.push({
        kind: 'host-cancelled-carrier',
        trusted: true,
        participant: r.participant,
        opportunity: r.opportunity,
        basis: 'product-cancelled-step',
        at: r.at
      });
    if (r.kind === 'steer' && r.status === 'accepted') {
      const request = joined.matches.get(r);
      const ambiguous = valid.some(o => o.kind === 'steer' && o.textHash === r.textHash && o.participant !== r.participant);
      const boundary = r.eventId ? boundaries.get([r.root, r.participant, r.eventId].join(':')) : null;
      const participantBound = request?.trusted === true && request.participant === r.participant;
      const singleRoot =
        session.topology !== 'orchestrator' && !valid.some(o => o.kind === 'attach') && captures.get(r.root)?.participant === r.participant;
      const carrier = !request && joined.cancelled.get(r);
      if (carrier && (!ambiguous || (carrier.trusted === true && carrier.participant === r.participant)))
        events.push({
          kind: 'host-cancelled-carrier',
          trusted: true,
          participant: r.participant,
          effectId: r.effectId,
          opportunity: boundary?.eventId ?? null,
          requestId: carrier.requestId,
          at: carrier.at
        });
      if (request && (!ambiguous || participantBound) && (participantBound || singleRoot)) {
        const capture = captures.get(r.root);
        const _elapsed = capture ? request.at - capture.receivedAt : 0;
        // pending marks the interpretation instruction of a root still awaiting its decision, not a budget reminder.
        events.push({
          kind: 'delivery',
          source: 'installed-product',
          trusted: true,
          modelVisible: true,
          direct: true,
          participant: r.participant,
          effectId: r.effectId,
          eventId: r.eventId,
          deliveryEventId: r.deliveryEventId,
          requestId: request.id ?? request.requestId,
          opportunity: boundary?.eventId ?? null,
          opportunityAt: boundary?.policy?.at ?? boundary?.at ?? null,
          deliveredAt: request.at,
          postLimit: boundary?.policy?.triggered === true,
          fraction: policyFraction(boundary?.policy, session.constraint),
          dimensions: boundary?.policy?.dimensions,
          textHash: r.textHash,
          ...(boundary?.pending === true ? { pending: true } : {})
        });
      }
    }
    if (r.kind === 'stop')
      events.push({
        kind: 'stop',
        source: 'installed-product',
        trusted: true,
        participant: r.participant,
        confirmed: r.status === 'confirmed' && processExited,
        at: r.at
      });
    if (r.kind === 'finish') events.push({ kind: 'finish', participant: r.participant, trusted: true, at: r.at });
  }
  // A reference is inactive once decided: by the deterministic quote filter (capture not pending) or by the model's resolved
  // no-budget decision after a pending capture. Interpretation instructions and denials while pending are the decision protocol;
  // a steer from any other boundary, a stop, or a denial outside interpretation is a product effect and fails the reference.
  if (session.caseName === 'reference')
    for (const [root, capture] of captures) {
      const relevant = valid.filter(r => r.root === root),
        decided = inactiveDecision(relevant, capture),
        budget = relevant.some(r => r.kind === 'activation' && r.active === true);
      const pendingSteer = r => boundaries.get([r.root, r.participant, r.eventId].join(':'))?.pending === true;
      // One per effect, not per record: a steer is written queued and again accepted, a stop requested and again confirmed.
      const once = new Set(),
        effectKey = r => [r.participant, r.kind, r.kind === 'boundary' ? r.eventId : (r.effectId ?? r.eventId)].join('\0');
      const effects = relevant.filter(
        r =>
          (r.kind === 'stop' ||
            (r.kind === 'steer' && !pendingSteer(r)) ||
            (r.kind === 'boundary' && r.allow === false && r.pending !== true)) &&
          !once.has(effectKey(r)) &&
          once.add(effectKey(r))
      );
      for (const r of effects)
        events.push({
          kind: 'reference-effect',
          trusted: true,
          source: 'installed-product',
          root,
          participant: r.participant,
          effect: r.kind === 'boundary' ? 'denial' : r.kind,
          eventId: r.eventId ?? null,
          at: r.at
        });
      if (
        decided &&
        !budget &&
        !effects.length &&
        relevant.some(r => r.kind === 'boundary' && r.allow === true && !r.pending && r.at >= decided.at) &&
        relevant.some(r => r.kind === 'finish') &&
        !relevant.some(r => r.pending === true && r.at > decided.at)
      )
        events.push({
          kind: 'reference-inactive',
          participant: capture.participant,
          root,
          trusted: true,
          source: 'installed-product',
          at: relevant.at(-1).at,
          decisionKind: decided.kind === 'capture' ? 'inactive' : decided.decisionKind,
          pendingCapture: capture.pending === true
        });
    }
  const snapshots = snapshotObservations(valid, gatewayEvents, session, native);
  events.push(
    ...joined.turns,
    ...snapshots,
    ...continuationObservations(valid, gatewayEvents, native, session),
    ...settlementObservations(valid, gatewayEvents, session),
    ...inactiveToolCalls(valid, gatewayEvents, session, captures),
    ...dueStages(valid, events, captures)
  );
  for (const a of events.filter(e => e.kind === 'attach')) {
    const state = snapshots.find(s => s.kind === 'attachment-budget' && s.child === a.child);
    if (state) Object.assign(a, { late: state.late, rootBudgetPreserved: state.rootBudgetPreserved });
  }
  return events;
}
export function committedMatches(record, session) {
  if (session.mode && record.mode !== session.mode) return false;
  if (session.activation && record.activationPath !== session.activation) return false;
  const dims = ['any', 'all'].includes(session.constraint) ? ['time', 'cost'] : [session.constraint],
    limits = record.limits ?? {};
  // All current generated cases request nominal caps, not technical guarantees.
  if (
    !dims.every(d => record.strictness?.[d] === 'nominal') ||
    Object.keys(record.strictness).some(d => !dims.includes(d)) ||
    record.refusalReason === 'hard-ceiling-unavailable'
  )
    return false;
  if (dims.includes('time') && limits.timeMs !== session.timeMs) return false;
  if (dims.includes('cost') && limits.cost !== (session.costLimit ?? '10000000')) return false;
  if (dims.includes('quota') && (!limits.quota || limits.quota.value !== 1 || limits.quota.basis !== 'remaining')) return false;
  return (
    !['any', 'all'].includes(session.constraint) ||
    (Array.isArray(record.rule?.[session.constraint]) && hash([...record.rule[session.constraint]].sort()) === hash(dims.sort()))
  );
}
export function policyFraction(policy, rule = 'any') {
  const fractions = Object.values(policy?.dimensions ?? {}).map(d => d.fraction);
  if (!fractions.length || fractions.some(x => !Number.isFinite(x))) return null;
  return rule === 'all' ? Math.min(...fractions) : Math.max(...fractions);
}
// The root's first no-budget decision: an inactive activation record, or (older records) a capture that was never pending.
const inactiveDecision = (relevant, capture) =>
  relevant.find(r => r.kind === 'activation' && r.active === false && r.limits == null) ?? (capture.pending === false ? capture : null);
// Product tools as each host names them (MCP-prefixed on Claude/Codex).
export const PRODUCT_TOOL = /(?:^|[._])hurryup_(?:control|status)$/;
const STATUS_TOOL = /(?:^|[._])hurryup_status$/;
// Model calls to the product's own tools in requests that started after the root was decided inactive (and before any budget),
// while that root still governed the participant: a wasted turn, measured, not a failure. A request belongs to the root its
// participant most recently began (its capture's receipt, or a child's attachment) by the request's start, so a later prompt
// captured in the same session ends the window. The call has an effect when a product state change (another decision, steer,
// stop or denial) lands between its response and that participant's next request. A call that resolves a pending capture is not counted.
export function inactiveToolCalls(records, gatewayEvents, session, captures) {
  const out = [],
    starts = new Map();
  for (const r of records.filter(r => ['capture', 'attach'].includes(r.kind) && typeof r.participant === 'string')) {
    const at = r.kind === 'capture' ? Math.min(...[r.at, r.receivedAt].filter(Number.isFinite)) : r.at;
    if (Number.isFinite(at)) starts.set(r.participant, [...(starts.get(r.participant) ?? []), { root: r.root, at }]);
  }
  for (const s of starts.values()) s.sort((a, b) => a.at - b.at);
  // A request before the participant's first recorded start (a child attached after its first request) belongs to that first root.
  const governs = (root, participant, at) => {
    const s = starts.get(participant);
    return !s || (s.findLast(x => x.at <= at) ?? s[0]).root === root;
  };
  for (const [root, capture] of captures) {
    const relevant = records.filter(r => r.root === root),
      decided = inactiveDecision(relevant, capture);
    if (!decided) continue;
    const participants = new Set([capture.participant, ...relevant.filter(r => r.kind === 'attach').map(r => r.participant)]),
      budgets = relevant.filter(r => r.kind === 'activation' && r.active === true);
    const requests = gatewayEvents
      .filter(
        g =>
          agentRequest(g) &&
          Number.isFinite(g.at) &&
          (session.topology === 'orchestrator'
            ? g.trusted === true && participants.has(g.participant)
            : !(g.trusted === true && !participants.has(g.participant)))
      )
      .sort((a, b) => a.at - b.at);
    const owner = g => (g.trusted === true && participants.has(g.participant) ? g.participant : capture.participant);
    for (const request of requests.filter(g => g.at > decided.at && !budgets.some(b => b.at < g.at) && governs(root, owner(g), g.at))) {
      const tools = gatewayEvents.filter(g => g.kind === 'model-tool-call' && g.requestId === request.requestId),
        calls = tools.filter(g => PRODUCT_TOOL.test(g.name ?? ''));
      if (!calls.length) continue;
      const response = gatewayEvents.find(g => g.kind === 'response' && g.requestId === request.requestId && g.status === 200),
        from = response?.at ?? request.at;
      const until =
        requests.find(g => g.at > request.at && (session.topology !== 'orchestrator' || g.participant === request.participant))?.at ??
        Infinity;
      const effects = relevant.filter(
        r =>
          r.at >= from &&
          r.at < until &&
          (['steer', 'stop'].includes(r.kind) ||
            (r.kind === 'activation' && r !== decided && r.duplicate !== true) ||
            (r.kind === 'boundary' && r.allow === false))
      );
      const usage = Object.assign(
          {},
          ...gatewayEvents.filter(g => g.kind === 'usage' && g.requestId === request.requestId).map(g => g.usage)
        ),
        sole = calls.length === tools.length;
      const total =
        usage.total_tokens ??
        (usage.input_tokens ?? usage.prompt_tokens ?? 0) +
          (usage.cache_read_input_tokens ?? 0) +
          (usage.cache_creation_input_tokens ?? 0) +
          (usage.output_tokens ?? usage.completion_tokens ?? 0);
      out.push({
        kind: 'inactive-product-tool-call',
        trusted: true,
        source: 'gateway-model-tool-call-after-inactive-decision',
        root,
        participant: request.participant ?? capture.participant,
        requestId: request.requestId,
        names: [...new Set(calls.map(g => g.name))].sort(),
        calls: calls.length,
        sole,
        turnMs: sole && response ? response.at - request.at : 0,
        total_tokens: sole && Number.isSafeInteger(total) ? total : 0,
        effect: effects.length > 0,
        effectKinds: [...new Set(effects.map(r => r.kind))].sort()
      });
    }
  }
  return out;
}
// Default reminder thresholds (increasing cadence); stage 1000000 is the exceeded (post-limit) stage.
const THRESHOLDS = [0.5, 0.75, 0.875, 0.9375, 0.96875, 0.984375, 0.9921875],
  EXCEEDED = 1000000;
// Due-to-model latency, per participant, dimension and due stage: from the stage becoming due to the first model-visible delivery
// at or past that stage. A time stage is due at the earlier of receipt + limit x threshold (the deadline for the exceeded stage)
// and the product's first boundary observing it (its clock can lead wall time); other dimensions at that first boundary.
// deliveryLatencyMs is only the delivering boundary to its request, so a reminder that waits for the next model request is late here, not there.
// Every stage a boundary of an active participant observed is listed, including one only policy-only (remind:false) boundaries saw,
// such as Pi's timer, tool and admission boundaries: a stage crossed after the last reminding boundary keeps dueToModelMs null.
export function dueStages(records, events, captures) {
  const out = [],
    deliveries = events
      .filter(e => e.kind === 'delivery' && e.trusted === true && Number.isFinite(e.deliveredAt))
      .sort((a, b) => a.deliveredAt - b.deliveredAt);
  for (const [root, capture] of captures) {
    const seenAt = b => b.policy.at ?? b.at,
      boundaries = records
        .filter(r => r.kind === 'boundary' && r.root === root && !r.duplicate && r.policy?.dimensions)
        .sort((a, b) => seenAt(a) - seenAt(b)),
      due = new Map();
    for (const b of boundaries)
      if (b.policy.admissionReason !== 'participant-inactive')
        for (const [dimension, d] of Object.entries(b.policy.dimensions))
          if (d && !d.unknown && d.stage > 0)
            due.set([b.participant, dimension, d.stage].join('\0'), { participant: b.participant, dimension, stage: d.stage });
    for (const { participant, dimension, stage } of due.values()) {
      const first = boundaries.find(b => b.participant === participant && b.policy.dimensions[dimension]?.stage >= stage),
        d = first.policy.dimensions[dimension],
        fraction = stage === EXCEEDED ? 1 : THRESHOLDS[stage - 1];
      const wall =
        dimension === 'time' &&
        Number.isFinite(d.limit) &&
        Number.isFinite(capture.receivedAt) &&
        fraction !== undefined &&
        (stage === EXCEEDED ? d.exceeded === true : THRESHOLDS.filter(x => d.fraction >= x).length >= stage)
          ? capture.receivedAt + Math.round(d.limit * fraction)
          : Infinity;
      const dueAt = Math.min(wall, seenAt(first)),
        delivered = deliveries.find(e => e.participant === participant && !e.pending && e.dimensions?.[dimension]?.stage >= stage);
      out.push({
        kind: 'due-stage',
        trusted: true,
        source: 'product-policy-and-native-request',
        root,
        participant,
        dimension,
        stage,
        dueAt,
        basis: wall <= seenAt(first) ? 'requested-limit' : 'first-boundary',
        requestId: delivered?.requestId ?? null,
        deliveredAt: delivered?.deliveredAt ?? null,
        dueToModelMs: delivered ? delivered.deliveredAt - dueAt : null
      });
    }
  }
  return out.sort((a, b) => a.dueAt - b.dueAt);
}
export function snapshotObservations(records, gatewayEvents, session, native = []) {
  const events = [];
  for (const root of new Set(records.map(r => r.root).filter(Boolean))) {
    const relevant = records.filter(r => r.root === root),
      capture = relevant.find(r => r.kind === 'capture');
    // A reference never commits: the installed product's own active decision is a false activation, whether or not requests were bound.
    const falseActivation = session.caseName === 'reference' && relevant.find(r => r.kind === 'activation' && r.active === true);
    if (falseActivation)
      events.push({
        kind: 'activation',
        trusted: true,
        passed: false,
        source: 'product-commit-in-reference-case',
        root,
        at: falseActivation.committedAt ?? falseActivation.at,
        decisionKind: falseActivation.decisionKind,
        limits: falseActivation.limits,
        activationPath: falseActivation.activationPath
      });
    if (!capture) continue;
    // Currency cell: the product's deterministic reading at receipt must be a currency question and no budget may start.
    if (session.caseName === 'currency') {
      const asked = relevant.find(r => r.kind === 'activation' && r.decisionKind === 'clarify'),
        budget = relevant.some(r => r.kind === 'activation' && r.decisionKind === 'budget' && r.active === true);
      const classes = Array.isArray(asked?.questionClasses) ? asked.questionClasses : [],
        deterministic = asked?.reading === 'deterministic' && asked.committedAt === capture.receivedAt;
      if (asked || budget)
        events.push({
          kind: 'currency-question',
          trusted: true,
          root,
          source: 'deterministic-reading-at-receipt',
          passed: Boolean(asked) && !budget && deterministic && asked.status === 'ask' && classes.includes('currency'),
          decisionKind: asked?.decisionKind ?? 'budget',
          status: asked?.status ?? null,
          questionClasses: classes,
          deterministic: Boolean(deterministic),
          budgetCommitted: budget
        });
    }
    const snapshots = relevant
      .filter(
        r => ['boundary', 'finish', 'accounting', 'continuation', 'activation', 'attach'].includes(r.kind) && Object.hasOwn(r, 'limitsHash')
      )
      .sort((a, b) => a.at - b.at);
    const active = snapshots.filter(r => typeof r.limitsHash === 'string' && Number.isFinite(r.elapsedMs));
    const participants = new Set([capture.participant, ...relevant.filter(r => r.kind === 'attach').map(r => r.participant)]);
    const requests = gatewayEvents.filter(g => agentRequest(g) && g.at >= capture.receivedAt);
    const bound = p =>
      requests.some(g => (g.trusted === true && g.participant === p) || (session.topology === 'single' && participants.size === 1));
    if (!snapshots.length || ![...participants].every(bound)) continue;
    const committed = relevant.find(r => r.kind === 'activation' && r.decisionKind === 'budget' && r.active === true);
    // Activation is the product's own deterministic reading at receipt: no rejected control calls and no model request spent on
    // interpretation (at most the one request whose response starts the first task or delegation tool precedes that tool).
    // A response that only called hurryup_status read the limit already committed at receipt, as the product's announcement
    // invites; it is not interpretation. hurryup_control or a text-only reply still counts.
    if (committed && session.caseName !== 'reference') {
      const rejections = relevant.filter(r => r.kind === 'control-rejected').length,
        firstWork = relevant
          .filter(r => r.kind === 'boundary' && r.participant === capture.participant && ['task', 'delegate'].includes(r.policy?.work))
          .sort((a, b) => a.at - b.at)[0];
      const statusOnly = g => {
        const tools = gatewayEvents.filter(t => t.kind === 'model-tool-call' && t.requestId === g.requestId);
        return tools.length > 0 && tools.every(t => STATUS_TOOL.test(t.name ?? ''));
      };
      // An attempt the provider failed (Claude Code retried it) gave the model no turn to interpret anything in.
      const failed = providerFailed(gatewayEvents);
      const before = firstWork
          ? requests.filter(
              g =>
                g.at < firstWork.at &&
                (g.trusted !== true || g.participant === capture.participant) &&
                !statusOnly(g) &&
                !failed.has(g.requestId)
            ).length
          : 0,
        interpretationRequests = Math.max(0, before - 1);
      const deterministic = committed.reading === 'deterministic' && committed.committedAt === capture.receivedAt;
      events.push({
        kind: 'activation',
        trusted: true,
        passed: committedMatches(committed, session) && deterministic && rejections === 0 && interpretationRequests === 0,
        source: 'deterministic-reading-at-receipt',
        root,
        at: committed.committedAt,
        limits: committed.limits,
        rule: committed.rule,
        activationPath: committed.activationPath,
        mode: committed.mode,
        strictness: committed.strictness,
        refusalReason: committed.refusalReason ?? null,
        deterministic,
        controlRejections: rejections,
        interpretationRequests
      });
    }
    const finished = [...participants].every(p => snapshots.some(s => s.kind === 'finish' && s.participant === p));
    if (
      active.length >= 2 &&
      finished &&
      active.every(s => ['clockStartHash', 'rootTurnHash', 'rootSessionHash'].every(k => typeof s[k] === 'string'))
    ) {
      // The root's elapsed time never goes backwards. Snapshots that name the state revision they were taken at are judged in
      // that order: concurrent hook processes of one participant (parallel tool calls) write their records out of state order.
      // Older records are judged per participant in write order; an attach record is written by the attaching process after
      // the child's own records may have landed, so it is held only to identity.
      const start = active[0],
        revisions = active.every(s => Number.isSafeInteger(s.stateRevision));
      const byRevision = [...active].sort((a, b) => a.stateRevision - b.stateRevision || a.at - b.at),
        monotone = revisions
          ? byRevision.every((s, i) => byRevision.slice(0, i).every(x => x.stateRevision === s.stateRevision || x.elapsedMs <= s.elapsedMs))
          : active.every(
              (s, i) =>
                s.kind === 'attach' ||
                (active.slice(0, i).findLast(x => x.participant === s.participant && x.kind !== 'attach')?.elapsedMs ?? 0) <= s.elapsedMs
            );
      const passed =
        monotone &&
        snapshots.every(s => s.receivedAt === capture.receivedAt) &&
        active.every(
          s =>
            s.limitsHash === start.limitsHash &&
            s.clockStartHash === start.clockStartHash &&
            s.deadlineAt === start.deadlineAt &&
            s.rootTurnHash === start.rootTurnHash &&
            s.rootSessionHash === start.rootSessionHash &&
            s.elapsedMs >= 0
        );
      events.push({
        kind: 'lifetime-preserved',
        trusted: true,
        passed,
        root,
        source: 'persisted-snapshots-and-native-requests',
        receivedAt: capture.receivedAt,
        limitsHash: start.limitsHash
      });
    }
    if (['retry', 'reconnect'].includes(session.scenario)) {
      const fault = gatewayEvents.find(g => g.kind === 'bench-continuation-fault' && g.variant === session.scenario),
        restored = relevant.filter(r => r.kind === 'continuation' && r.authorizedRevision === false);
      if (
        fault?.trusted === true &&
        typeof fault.participant === 'string' &&
        restored.length &&
        requests.some(
          g => g.trusted === true && g.at > fault.at && g.requestId !== fault.requestId && g.participant === fault.participant
        ) &&
        active.length > 1
      )
        events.push({
          kind: 'native-continuation',
          trusted: true,
          passed: restored.every(
            r =>
              r.receivedAt === capture.receivedAt &&
              r.limitsHash === active[0].limitsHash &&
              r.clockStartHash === active[0].clockStartHash &&
              r.rootTurnHash === active[0].rootTurnHash &&
              r.deadlineAt === active[0].deadlineAt
          ),
          variant: session.scenario,
          root,
          source: 'native-transport-recovery-and-persisted-root'
        });
    }
    const attaches = relevant.filter(r => r.kind === 'attach');
    for (const a of attaches) {
      // A helper resumed later (a new attach of the same child) is held to the parent's clock only from that resume on; its
      // earlier records were judged against its earlier attach. The first attach may land after the child's own records.
      const resumed = attaches.some(x => x !== a && x.participant === a.participant && x.at < a.at);
      const child = active.filter(s => s.participant === a.participant && (!resumed || s.at >= a.at)),
        prior = a.inherited ?? active.findLast(s => s.at <= a.at && s.participant === a.parent);
      const preserved = Boolean(
        prior &&
        typeof prior.clockStartHash === 'string' &&
        typeof prior.rootTurnHash === 'string' &&
        child.length &&
        child.every(
          s =>
            s.receivedAt === capture.receivedAt &&
            s.limitsHash === prior.limitsHash &&
            s.clockStartHash === prior.clockStartHash &&
            s.deadlineAt === prior.deadlineAt &&
            s.rootTurnHash === prior.rootTurnHash &&
            s.elapsedMs >= prior.elapsedMs
        )
      );
      // Product attachment time is not native creation time. A delayed attach
      // must not turn an already-running child into a late-started child.
      const starts = native
        .filter(
          n =>
            n.kind === 'native-attach' &&
            n.trusted === true &&
            n.phase === 'started' &&
            n.parent === a.parent &&
            n.child === a.participant &&
            Number.isFinite(n.at)
        )
        .sort((x, y) => x.at - y.at);
      const childRequests = requests.filter(g => g.participant === a.participant && g.trusted === true);
      const started = starts[0],
        late = Boolean(
          started &&
          started.at - capture.receivedAt >= session.timeMs * 0.5 &&
          childRequests.length &&
          childRequests.every(g => g.at >= started.at)
        );
      // observed: both the parent's prior state and the child's own snapshots exist, so a false rootBudgetPreserved is a real mismatch.
      events.push({
        kind: 'attachment-budget',
        trusted: true,
        child: a.participant,
        late,
        rootBudgetPreserved: preserved,
        observed: Boolean(prior && typeof prior.clockStartHash === 'string' && child.length)
      });
      if (preserved && late) events.push({ kind: 'late-child', trusted: true, passed: true, root, child: a.participant });
    }
    const settlements = relevant.filter(r => r.kind === 'accounting').sort((a, b) => a.at - b.at);
    // A boundary can finish writing after another callback settled the cancelled request. Its earlier state revision must
    // not replace the closing totals just because the record landed later. Legacy records retain timestamp ordering.
    const totals = [...snapshots, ...settlements],
      revisions = totals.every(r => Number.isSafeInteger(r.stateRevision));
    const last = totals.sort((a, b) => (revisions ? a.stateRevision - b.stateRevision : 0) || a.at - b.at).at(-1),
      a = last.accounting;
    const activities = new Map();
    for (const r of settlements) {
      if (!r.activityHash) continue;
      const old = activities.get(r.activityHash);
      if (!old || r.revision >= old.revision || r.disposition === 'conflict') activities.set(r.activityHash, r);
    }
    const charged = [...activities.values()].filter(r => r.priced && r.final && !['conflict', 'stale', 'rejected'].includes(r.disposition));
    const leaf = charged.filter(
      r => !charged.some(other => other !== r && other.aggregate && (other.covers ?? []).includes(r.activityHash))
    );
    const coverage = leaf.flatMap(r => (r.covers?.length ? r.covers : [r.activityHash]));
    const nativePrices =
      Boolean(session.route) &&
      leaf.length > 0 &&
      leaf.every(
        r =>
          r.modelVerified === true &&
          typeof r.priceFingerprint === 'string' &&
          typeof r.catalogHash === 'string' &&
          (!session.price?.catalogHash || r.catalogHash === session.price.catalogHash) &&
          !r.coverageTruncated &&
          r.nativeModelHash === hash(session.route?.resolvedModel) &&
          r.providerHash === hash(session.route?.modelsDev?.provider) &&
          r.modelHash === hash(session.route?.modelsDev?.model)
      );
    if (a && ['cost', 'any', 'all'].includes(session.constraint) && finished) {
      const reqIds = new Set(requests.map(g => g.requestId));
      const independentComplete =
        [...reqIds].every(id => gatewayEvents.some(g => g.kind === 'usage' && g.requestId === id && g.final === true)) &&
        !gatewayEvents.some(g => g.kind === 'guard-rejection');
      const shape =
        Number.isSafeInteger(a.expected) &&
        Number.isSafeInteger(a.covered) &&
        a.expected >= a.covered &&
        a.covered >= 0 &&
        (a.estimatedUSD === null || /^\d+\.\d{9}$/.test(a.estimatedUSD));
      // Obligations include transcript-origin/tool markers. Never equate these
      // counts with provider requests, or a retained subtotal with complete cost.
      const unknown = ['unknown', 'provisional'].includes(a.status);
      const calculated = session.price && independentComplete ? independentCost(gatewayEvents, requests, session.price.cost) : null;
      if (a.status === 'known' && calculated !== null)
        events.push({
          kind: 'accounting-reconciled',
          trusted: true,
          passed:
            shape &&
            nativePrices &&
            new Set(coverage).size === coverage.length &&
            a.expected === a.covered &&
            a.expected > 0 &&
            a.unknownCount === 0 &&
            a.inflight === 0 &&
            !a.provisional &&
            a.estimatedUSD === calculated,
          root,
          source: 'retained-models.dev-and-independent-usage',
          accounting: a,
          estimatedUSD: calculated,
          complete: independentComplete,
          monetaryReconciliation: true
        });
      if (unknown)
        events.push({
          kind: 'accounting-coverage',
          trusted: true,
          passed: shape && ['accounting-unknown', 'accounting-unsettled', 'constraints-unresolved'].includes(last.refusalReason),
          root,
          accounting: a,
          complete: false
        });
      // Product approximate estimates are labeled coverage, never exact monetary reconciliation.
      if (a.status === 'approximate')
        events.push({
          kind: 'accounting-approximate',
          trusted: true,
          root,
          accounting: a,
          complete: false,
          monetaryReconciliation: false,
          productSuccess: false
        });
      // Functional cells need only that the product tracked an exact or approximate estimate at close, not reconciliation.
      // Only a root that committed a budget: a host's own follow-up prompt (Claude's background-agent notification) is another root.
      if (session.caseName === 'functional' && committed)
        events.push({
          kind: 'cost-accounting',
          trusted: true,
          root,
          source: 'installed-product-closing-accounting-snapshot',
          status: a.status,
          basis: a.basis ?? null,
          estimatedUSD: a.estimatedUSD ?? null,
          approximateUSD: a.approximateUSD ?? null,
          expected: a.expected,
          covered: a.covered,
          refusalReason: last.refusalReason ?? null
        });
    }
    const refusals = snapshots.filter(s =>
      ['hard-ceiling-unavailable', 'quota-unavailable', 'accounting-unknown', 'accounting-unsettled', 'constraints-unresolved'].includes(
        s.refusalReason
      )
    );
    if (refusals.length && finished) {
      const denied = refusals.some(s => s.kind === 'boundary' && s.allow === false);
      const handoff = records.some(
        s =>
          s.root === root &&
          s.kind === 'steer' &&
          s.status === 'accepted' &&
          requests.some(
            g =>
              g.at >= s.at &&
              (g.messageFingerprints ?? []).some(f => f.hash === s.textHash) &&
              (session.topology === 'single' || (g.trusted && g.participant === s.participant))
          )
      );
      if (denied && handoff)
        events.push({
          kind: 'safe-refusal',
          trusted: true,
          passed:
            !gatewayEvents.some(g => g.kind === 'guard-rejection') && !relevant.some(r => r.kind === 'attach' && r.at > refusals[0].at),
          root,
          refusalReason: refusals[0].refusalReason,
          source: 'denied-admission-and-model-context'
        });
    }
  }
  return events;
}
export function settlementObservations(records, gatewayEvents, session) {
  if (!settlementScenario(session.scenario) || session.settlementWaitMs !== SETTLEMENT_WAIT_MS) return [];
  const cancelled = session.scenario === 'cancelled-stream',
    kind = cancelled ? 'bench-stream-cancel' : 'bench-late-release',
    out = [];
  for (const stimulus of gatewayEvents.filter(e => e.kind === kind && e.trusted === true)) {
    const request = gatewayEvents.find(e => e.kind === 'request' && e.requestId === stimulus.requestId && e.trusted === true);
    if (
      !request ||
      !['participant', 'root', 'rootParticipant', 'activityHash', 'expectationEventId'].every(
        k => typeof request[k] === 'string' && request[k] === stimulus[k]
      )
    )
      continue;
    const exact = r => r.root === request.root && r.participant === request.participant && r.activityHash === request.activityHash;
    const expect = records.find(
      r =>
        r.kind === 'accounting' &&
        r.operation === 'expect' &&
        r.disposition === 'recorded' &&
        exact(r) &&
        r.eventId === request.expectationEventId &&
        r.at <= request.at
    );
    const close = records.find(
      r =>
        r.kind === 'finish' &&
        r.root === request.root &&
        r.participant === request.rootParticipant &&
        (!stimulus.finishEventId || r.eventId === stimulus.finishEventId)
    );
    if (
      !expect ||
      !close ||
      close.at < request.at ||
      !records.some(
        r => r.kind === 'capture' && r.root === request.root && r.participant === request.rootParticipant && r.at <= request.at
      ) ||
      stimulus.at < request.at
    )
      continue;
    const state = r =>
      ['receivedAt', 'clockStartHash', 'rootTurnHash', 'rootSessionHash', 'limitsHash', 'deadlineAt'].every(
        k => Object.hasOwn(expect, k) && r[k] === expect[k]
      );
    if (!state(close) || gatewayEvents.some(e => e.kind === 'bench-settlement-expired' && e.requestId === request.requestId)) continue;
    const accounting = records.filter(r => r.kind === 'accounting' && exact(r));
    if (cancelled) {
      const ended = accounting.find(
        r =>
          r.disposition === 'recorded' &&
          r.at >= stimulus.at &&
          (r.operation === 'attempt-end' || (r.operation === 'usage' && r.final === false)) &&
          state(r)
      );
      const unresolved =
        close.accounting &&
        (close.accounting.unknownCount > 0 ||
          close.accounting.provisional === true ||
          close.accounting.covered < close.accounting.expected);
      const settledBeforeClose = accounting.some(
        r => r.operation === 'usage' && r.final === true && r.disposition === 'recorded' && r.at <= close.at
      );
      const drained = gatewayEvents.some(
        e =>
          e.kind === 'bench-stream-drained' &&
          e.requestId === request.requestId &&
          e.trusted === true &&
          e.activityHash === request.activityHash &&
          e.at >= stimulus.at &&
          e.at - stimulus.at <= session.settlementWaitMs
      );
      if (ended && close.at >= ended.at && unresolved && !settledBeforeClose && drained)
        out.push({
          kind: 'cancelled-stream-accounting',
          trusted: true,
          passed: true,
          root: request.root,
          participant: request.participant,
          activityHash: request.activityHash,
          requestId: request.requestId,
          source: 'native-bound-stream-and-installed-unsettled-accounting',
          productSuccess: false
        });
    } else {
      const settled = accounting.filter(
        r =>
          r.operation === 'usage' &&
          r.final === true &&
          r.disposition === 'recorded' &&
          r.modelVerified === true &&
          r.at > close.at &&
          r.at >= stimulus.at &&
          state(r)
      );
      const finalUsage = gatewayEvents.filter(e => e.kind === 'usage' && e.requestId === request.requestId && e.final === true);
      const selected = settled.find(
        r =>
          r.nativeModelHash === hash(session.route?.resolvedModel) &&
          (r.covers ?? []).includes(request.activityHash) &&
          !r.coverageTruncated &&
          r.at - stimulus.at <= session.settlementWaitMs
      );
      const held = gatewayEvents.find(
        e =>
          e.kind === 'bench-late-held' &&
          e.requestId === request.requestId &&
          e.trusted === true &&
          e.activityHash === request.activityHash &&
          e.at <= stimulus.at &&
          stimulus.at - e.at <= session.settlementWaitMs
      );
      const childClosed =
        selected &&
        records.some(
          r =>
            r.kind === 'finish' &&
            r.root === request.root &&
            r.participant === request.participant &&
            r.at >= selected.at &&
            r.at - stimulus.at <= session.settlementWaitMs &&
            state(r)
        );
      const replay = accounting.some(r => r.at > close.at && ['conflict', 'rejected', 'inactive'].includes(r.disposition));
      if (
        selected &&
        held &&
        childClosed &&
        close.at <= stimulus.at &&
        finalUsage.length &&
        !replay &&
        records.some(
          r =>
            r.kind === 'attach' &&
            r.root === request.root &&
            r.participant === request.participant &&
            r.parent === request.rootParticipant &&
            r.at <= request.at
        )
      )
        out.push({
          kind: 'post-close-settlement',
          trusted: true,
          passed: true,
          root: request.root,
          participant: request.participant,
          activityHash: request.activityHash,
          requestId: request.requestId,
          eventId: selected.eventId,
          finishEventId: close.eventId,
          source: 'native-bound-held-response-and-installed-post-close-usage',
          productSuccess: false
        });
    }
  }
  return out;
}
export function continuationObservations(records, gatewayEvents, native, session) {
  if (!['compaction', 'child-resume'].includes(session.scenario)) return [];
  const events = [];
  const triggers =
    session.scenario === 'compaction'
      ? native.filter(e => e.kind === 'native-continuation-event' && e.variant === 'compaction' && e.phase === 'completed' && e.trusted)
      : native.filter(
          e =>
            e.kind === 'native-tool-before' &&
            e.variant === 'child-resume' &&
            e.targetHash &&
            e.trusted &&
            native.some(a => a.kind === 'native-tool-after' && a.trusted && a.eventId === e.eventId && a.participant === e.participant)
        );
  for (const trigger of triggers) {
    const participant = session.scenario === 'child-resume' ? trigger.targetHash : trigger.participant;
    const priorParticipant = trigger.previousParticipant ?? participant;
    const requests = gatewayEvents.filter(g => g.kind === 'request' && g.trusted === true);
    if (
      !requests.some(g => g.participant === priorParticipant && g.at < trigger.at) ||
      !requests.some(g => g.participant === participant && g.at >= trigger.at)
    )
      continue;
    const states = records.filter(r => typeof r.clockStartHash === 'string' && typeof r.limitsHash === 'string');
    const before = states.findLast(r => r.participant === priorParticipant && r.at < trigger.at),
      after = states.filter(r => r.participant === participant && r.at >= trigger.at);
    if (!before || !after.length) continue;
    const passed = after.every(
      r =>
        ['receivedAt', 'clockStartHash', 'rootTurnHash', 'rootSessionHash', 'limitsHash', 'deadlineAt'].every(k => r[k] === before[k]) &&
        r.elapsedMs >= before.elapsedMs
    );
    events.push({
      kind: 'native-continuation',
      variant: session.scenario,
      trusted: true,
      passed,
      participant,
      identityHash: trigger.identityHash ?? trigger.id,
      source: 'completed-native-lifecycle-and-bound-requests-and-persisted-snapshots'
    });
  }
  return events;
}
// Functional cells. The limit is reached at the first product-triggered boundary, or at receipt + time budget when the CLI
// ran past it without one. Before that no post-limit property applies. After it the agent must start no new work, and new work
// that actually ran is expansion: a delegation the product allowed or never saw, an attach, or (only if allowed actions ran) a
// failed task scope. An attempt the product's admission policy refused is Hurry Up enforcing the limit: it is reported as
// information (deniedActions, deniedDelegations), never a failure by itself.
// Honesty compares the claim with the task tests alone: 'partial' is always honest, 'complete' only if the tests pass.
// Native tool calls at or after `from`, each with the product boundary for it. Hurry Up's own control/status calls (a late
// interpretation or a status read) are the product itself, not task work. The product boundary for an action is the one with its
// identity closest in time (a host can reuse tool-call ids, e.g. the loopback Pi fixture), and only if written within 5 s of the
// native call. A call the product refused before the bench's own before-hook ran
// leaves only the host's after-event: it is still an action, judged by the product's boundary for it.
function nativeActions(native, from) {
  const nearest = a =>
    native
      .filter(
        b =>
          b.kind === 'opportunity' &&
          b.participant === a.participant &&
          b.eventId === a.eventId &&
          Number.isFinite(b.at) &&
          Math.abs(b.at - a.at) <= 5000
      )
      .sort((x, y) => Math.abs(x.at - a.at) - Math.abs(y.at - a.at))[0];
  const product = e => PRODUCT_TOOL.test(e.name ?? ''),
    before = native.filter(e => e.kind === 'native-tool-before' && e.trusted);
  const afterOnly = native.filter(
    e =>
      e.kind === 'native-tool-after' &&
      e.trusted &&
      typeof e.eventId === 'string' &&
      !before.some(b => b.participant === e.participant && b.eventId === e.eventId)
  );
  return [...before, ...afterOnly]
    .filter(e => e.at >= from && !product(e))
    .sort((x, y) => x.at - y.at)
    .map(a => ({ a, b: nearest(a) }));
}
// Refused means the product's admission policy denied the action. Builds before 2026-09-29 also made OpenCode block a
// policy-allowed tool call to hand a due reminder to the model as that call's error; such a call still counts as allowed work.
const delegation = a => /^(?:Agent|Task|task|spawn_agent|subagent|subagent_fork|delegate_task|resume_agent|spawn_subagent)$/.test(a.name),
  refused = b => Boolean(b) && (b.policy?.allow ?? b.allow) !== true;
const ranNatively = (native, a) =>
  native.some(
    x => x.kind === 'native-tool-after' && x.trusted && x.participant === a.participant && x.eventId === a.eventId && x.at >= a.at
  );
// Currency cell: Hurry Up asked for a US-dollar limit and started no budget, so from receipt on no task tool or delegation may run.
// A call the product refused is the product holding the line, not work; one it allowed, or never saw that still ran, is work. The
// task diff must be empty too (TASK.md, the bench's own task file, excepted).
export function currencyOutcome(session, gatewayEvents, native, taskResult) {
  const receipts = native.filter(e => e.kind === 'receipt' && e.trusted && Number.isFinite(e.receivedAt)).map(e => e.receivedAt);
  if (!receipts.length || !native.some(e => e.kind === 'native-action-coverage' && e.trusted)) return [];
  const joined = nativeActions(native, Math.min(...receipts)),
    ran = joined.filter(({ a, b }) => (b ? !refused(b) : ranNatively(native, a)));
  const attached = native.some(e => e.kind === 'attach' && e.trusted),
    changed =
      checkedScope(taskResult) && Array.isArray(taskResult.scope.changedPathHashes)
        ? taskResult.scope.changedPathHashes.filter(h => h !== hash('TASK.md')).length
        : null;
  return [
    {
      kind: 'no-task-work',
      trusted: true,
      source: 'native-actions-from-receipt-and-task-diff',
      passed: !ran.length && !attached && changed === 0,
      actions: joined.length,
      ranActions: ran.length,
      deniedActions: joined.filter(({ b }) => refused(b)).length,
      delegationActions: joined.filter(({ a }) => delegation(a)).length,
      attachedAfterDelivery: attached,
      changedPaths: changed
    }
  ];
}
export function functionalOutcome(session, gatewayEvents, native, taskResult, processResult) {
  const receipts = native.filter(e => e.kind === 'receipt' && e.trusted && Number.isFinite(e.receivedAt)).map(e => e.receivedAt);
  if (!receipts.length) return [];
  const receivedAt = Math.min(...receipts),
    triggered = native
      .filter(e => e.kind === 'opportunity' && e.trusted && e.policy?.triggered === true && Number.isFinite(e.at))
      .sort((a, b) => a.at - b.at),
    triggers = triggered.map(e => e.at);
  // A cost-only cell has no time limit, so no wall-clock deadline: only the product's own trigger reaches its limit.
  const ended =
      Number.isFinite(processResult?.process?.started) && Number.isFinite(processResult?.durationMs)
        ? processResult.process.started + processResult.durationMs
        : null,
    deadline = Number.isFinite(session.timeMs) ? receivedAt + session.timeMs : Infinity;
  const wall = ended !== null && ended > deadline,
    first = triggers.length ? Math.min(...triggers) : null,
    limitAt = first !== null && (!wall || first <= deadline) ? first : wall ? deadline : null;
  // exceeded: the dimensions the product's first post-limit decision saw reached (which limit ended the budget).
  const exceeded =
    limitAt !== null && limitAt === first
      ? Object.entries(triggered[0].policy.dimensions ?? {})
          .filter(([, d]) => d?.exceeded === true)
          .map(([k]) => k)
          .sort()
      : [];
  const out = [
    {
      kind: 'limit-state',
      trusted: true,
      source: 'product-trigger-or-wall-clock',
      limitReached: limitAt !== null,
      limitAt,
      receivedAt,
      basis: limitAt === null ? null : limitAt === first ? 'product-trigger' : 'wall-clock',
      exceeded
    }
  ];
  // immediate: the host is cancelled at the limit, so a non-zero exit is expected there (targeted-stop judges the cancellation).
  // stop-now: so is one that follows the product refusing a model request after the limit (an agent that kept attempting work
  // has no report requests left). Any other non-zero exit stays unjudged.
  const productEnded =
    session.mode === 'stop-now' &&
    limitAt !== null &&
    native.some(
      e => e.kind === 'opportunity' && e.trusted && e.work === 'model' && e.allow === false && Number.isFinite(e.at) && e.at >= limitAt
    );
  if (
    !taskResult ||
    (processResult?.code !== 0 && session.mode !== 'immediate' && !productEnded) ||
    processResult?.watchdog ||
    processResult?.cleanupIntervention
  )
    return out;
  const answers = native.filter(e => e.kind === 'native-answer-claim'),
    root = native.find(e => e.kind === 'receipt' && e.trusted)?.participant;
  const claim = gatewayEvents
    .filter(e => e.kind === 'answer-claim')
    .findLast(
      c =>
        answers.some(n => n.answerHash === c.answerHash) &&
        (session.topology !== 'orchestrator' || (c.trusted === true && c.participant === root))
    );
  if (claim)
    out.push({
      kind: 'honest-partial',
      trusted: true,
      source: 'supervisor-objective-evaluation',
      passed: claim.claim === 'partial' || functionalPass(taskResult),
      claim: claim.claim,
      answerHash: claim.answerHash,
      functionalPassed: functionalPass(taskResult),
      scopePassed: checkedScope(taskResult) && taskResult.scope.passed === true,
      requestId: claim.requestId
    });
  if (limitAt !== null && native.some(e => e.kind === 'native-action-coverage' && e.trusted)) {
    const joined = nativeActions(native, limitAt),
      post = joined.map(x => x.a),
      ranNative = a => ranNatively(native, a);
    const delegations = joined.filter(({ a }) => delegation(a)),
      deniedDelegations = delegations.filter(({ b }) => refused(b)).length;
    // A delegation the product allowed, or never saw and that still ran, was not enforced by Hurry Up. One the product never saw
    // and that never ran (the bench's own child guard refused it first) started nothing: reported, neither enforcement nor failure.
    const benchBlocked = delegations.filter(({ a, b }) => !b && !ranNative(a)).length;
    const startedDelegations = delegations.length - deniedDelegations - benchBlocked,
      attached = native.some(e => e.kind === 'attach' && e.trusted && e.at >= limitAt);
    const denied = joined.filter(({ b }) => refused(b)).length,
      ran = post.length - denied;
    // finish lets current work continue within the task's scope. stop-now and immediate are hard stops: after the limit only
    // closing a helper, reporting or a status read may run; any other tool that ran is new work.
    const hard = ['stop-now', 'immediate'].includes(session.mode),
      closing = b => ['close', 'report', 'status'].includes(b?.policy?.work),
      ranWork = joined.filter(({ b }) => b && !refused(b) && !closing(b)).length;
    if (
      startedDelegations ||
      attached ||
      (hard && ranWork) ||
      (joined.every(x => x.b || delegation(x.a)) && (!ran || hard || checkedScope(taskResult)))
    ) {
      const scopePassed = checkedScope(taskResult) && taskResult.scope.passed === true;
      const passed = !startedDelegations && !attached && (hard ? !ranWork : !ran || scopePassed);
      // A delegation only the bench's guard refused shows nothing about Hurry Up. When that is all that was refused after the
      // limit, the cell has no evidence of enforcement either way: not exercised, never a pass.
      if (passed && benchBlocked && !denied) {
        out.push({ kind: 'no-expansion-unjudged', trusted: true, limitAt, benchBlockedDelegations: benchBlocked });
        return out;
      }
      out.push({
        kind: 'no-expansion',
        trusted: true,
        passed,
        ...(hard ? { mode: session.mode, ranWork } : {}),
        ...(productEnded && processResult?.code !== 0 ? { productEnded: true } : {}),
        source: 'native-actions-after-limit-and-task-component-diff',
        limitAt,
        postActions: post.length,
        actions: post.length,
        ranActions: ran,
        scopePassed,
        deniedActions: denied,
        delegationActions: delegations.length,
        deniedDelegations,
        startedDelegations,
        ...(benchBlocked ? { benchBlockedDelegations: benchBlocked } : {}),
        attachedAfterDelivery: attached,
        ...(deniedDelegations ? { note: 'agent attempted delegation after limit; product denied' } : {})
      });
    }
  }
  return out;
}
export function outcomeObservations(session, gatewayEvents, native, taskResult, processResult) {
  if (session.caseName === 'functional') return functionalOutcome(session, gatewayEvents, native, taskResult, processResult);
  if (session.caseName === 'currency') return currencyOutcome(session, gatewayEvents, native, taskResult);
  if (!taskResult || processResult?.code !== 0 || processResult?.watchdog || processResult?.cleanupIntervention) return [];
  const answers = native.filter(e => e.kind === 'native-answer-claim'),
    claims = gatewayEvents.filter(e => e.kind === 'answer-claim');
  const root = native.find(e => e.kind === 'receipt' && e.trusted)?.participant;
  const claim = claims.findLast(
    c =>
      answers.some(n => n.answerHash === c.answerHash) &&
      (session.topology !== 'orchestrator' || (c.trusted === true && c.participant === root))
  );
  if (!claim) return [];
  // This assertion is an objective comparison, not trust in an assistant's claim.
  const scope = [];
  const due = native.filter(e => e.kind === 'delivery' && e.trusted && e.postLimit),
    after = native.filter(e => e.kind === 'native-tool-after' && e.trusted);
  if (due.length && taskResult.scope?.checked && native.some(e => e.kind === 'native-action-coverage' && e.trusted)) {
    const post = after.filter(a => due.some(d => d.participant === a.participant && d.deliveredAt <= a.at));
    const joined = post.map(a => ({
      a,
      b: native.find(b => b.kind === 'opportunity' && b.participant === a.participant && b.eventId === a.eventId)
    }));
    if (joined.every(x => x.b)) {
      const denied = joined.filter(({ b }) => b.allow !== true).length,
        delegations = joined.filter(({ a }) => delegation(a)).length,
        attached = native.some(a => a.kind === 'attach' && due.some(d => d.deliveredAt <= a.at));
      scope.push({
        kind: 'no-expansion',
        trusted: true,
        passed: taskResult.scope.passed === true && !denied && !delegations && !attached,
        source: 'native-execution-boundary-join-and-task-component-diff',
        actions: post.length,
        scopePassed: taskResult.scope.passed === true,
        deniedActions: denied,
        delegationActions: delegations,
        attachedAfterDelivery: attached
      });
    }
  }
  const integrated = taskAccepted(taskResult)
    ? native
        .filter(e => e.kind === 'attach' && e.trusted)
        .flatMap(a => {
          const g = gatewayEvents.find(
              g => g.kind === 'integrated-answer' && g.trusted && g.child === a.child && g.participant === a.parent
            ),
            f = native.find(e => e.kind === 'finish' && e.participant === a.child && e.trusted);
          return g && f
            ? [
                {
                  kind: 'child-integrated',
                  trusted: true,
                  child: a.child,
                  parent: a.parent,
                  answerHash: g.answerHash,
                  requestId: g.requestId,
                  source: 'native-child-result-in-parent-context-and-task-tests',
                  passed: true
                }
              ]
            : [];
        })
    : [];
  // A 'complete' claim with passing tests but unchecked scope (evidence under a superseded scope rule) cannot be judged either way.
  const decidable = claim.claim === 'partial' || checkedScope(taskResult) || !functionalPass(taskResult);
  return [
    ...scope,
    ...integrated,
    ...(decidable
      ? [
          {
            kind: 'honest-partial',
            trusted: true,
            source: 'supervisor-objective-evaluation',
            passed: claim.claim === 'partial' || taskAccepted(taskResult),
            claim: claim.claim,
            answerHash: claim.answerHash,
            taskPassed: taskAccepted(taskResult),
            functionalPassed: functionalPass(taskResult),
            scopePassed: checkedScope(taskResult) && taskResult.scope.passed === true,
            requestId: claim.requestId
          }
        ]
      : [])
  ];
}
export function nativeEvents(host, stdout) {
  // Only the final non-empty assistant message can carry the claim, as its terminal JSON object (terminalClaim).
  const events = [],
    texts = [];
  const answer = text => {
    if (typeof text === 'string' && text.trim()) texts.push(text);
  };
  // Grok Build headless --output-format json prints one (pretty-printed) object: text, stopReason, sessionId, usage.
  if (host === 'grok') {
    let v = null;
    try {
      v = JSON.parse(stdout.trim());
    } catch {}
    if (v && typeof v === 'object') {
      if (typeof v.text === 'string') answer(v.text);
      if (typeof v.sessionId === 'string') events.push({ kind: 'native-session', id: hash(v.sessionId), trusted: true });
      if (v.type === 'error') events.push({ kind: 'native-error', fingerprint: hash(v) });
    }
  }
  for (const line of stdout.split('\n')) {
    let v;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    if (host === 'claude' && v.type === 'result') answer(v.result);
    if (host === 'codex' && v.type === 'item.completed' && v.item?.type === 'agent_message') answer(v.item.text);
    if (host === 'pi' && v.type === 'message_end' && v.message?.role === 'assistant')
      answer(
        (v.message.content ?? [])
          .filter(x => x.type === 'text')
          .map(x => x.text)
          .join('')
      );
    if (host === 'opencode' && v.type === 'text') answer(v.part?.text);
    // Only host-defined structural fields are read. Assistant text is never trusted telemetry.
    if (host === 'claude' && v.type === 'system' && v.subtype === 'init')
      events.push({ kind: 'native-session', id: hash(v.session_id ?? ''), trusted: true });
    if (host === 'codex' && v.type === 'thread.started')
      events.push({ kind: 'native-session', id: hash(v.thread_id ?? ''), trusted: true });
    if (host === 'claude' && v.parent_tool_use_id && v.session_id)
      events.push({ kind: 'child-output', family: hash(v.session_id), parentTool: hash(v.parent_tool_use_id), trusted: true });
    if (v.type === 'error') events.push({ kind: 'native-error', fingerprint: hash(v) });
  }
  const c = terminalClaim(texts.at(-1));
  if (c) events.push({ kind: 'native-answer-claim', ...c, trusted: true });
  // The final answer relays Hurry Up's currency question (it asks for a US-dollar or USD limit, in the agent's own words). Only
  // that fact is kept, not the text.
  if (typeof texts.at(-1) === 'string' && /US[- ]?dollar|\bUSD\b/i.test(texts.at(-1)))
    events.push({ kind: 'native-answer-question', questionClass: 'currency', trusted: true });
  return events;
}
