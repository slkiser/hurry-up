import { check, id, whole, plain, nano, hash, money, duration, safeError, sameBoot } from './value.mjs';
import { dollars, validateIntent, MODES, modeOf, modeName } from './intent.mjs';
import { observe, total, quotaStart, quotaUpdate, validatePrice } from './pricing.mjs';
import { USER_DEFAULTS, validateLoopGuard } from './config.mjs';

export const REPORT_REFUSALS = 5,
  REPORT_REQUESTS = 3;
export const DEFAULTS = Object.freeze({
  mode: 'stop-now',
  cadence: 'exponential',
  intervalMs: 60000,
  thresholds: [0.5, 0.75, 0.875, 0.9375, 0.96875, 0.984375, 0.9921875],
  wording: 'HURRYUP: {limits}. {action}',
  delegationCutoffFraction: 0.875,
  wrapUpReserveFraction: USER_DEFAULTS.wrapUpReservePct / 100,
  maxStopBounces: 12,
  scaleStopBounces: true,
  loopGuard: USER_DEFAULTS.loopGuard
});
// Some hosts (Claude Code, Codex) record the served model only in a transcript written after the response that
// commits the budget. The root's first priced usage then supplies the missing root price and clears this issue.
// An issue with this prefix (a receipt written when an untested CLI version was refused) blocks task work and delegation like
// any other, but the model may still reply, so it can tell the user why nothing is done.
export const UNCHECKED_HOST = 'Unchecked CLI version:';
// The same for a setup Hurry Up cannot enforce a limit in (another CLI inside T3 Code, T3 records it cannot read, a T3
// message it cannot match to T3's record).
export const UNSUPPORTED_SETUP = 'Unsupported setup:';
export const PRICE_UNAVAILABLE =
  'Estimated-cost control is unavailable: usable model pricing or attributable usage is missing. Stop before additional work.';
const PRICE_REMEDIES = {
  catalog: 'Pricing download failed. Check access to models.dev or use a time limit.',
  missing: 'Model price missing. Check --price-as for a gateway or --pricing-map for a model alias, or use a time limit.',
  invalid: 'Model price unusable. Check --pricing-map or use a time limit.',
  zero: 'Model listed at $0. Verify the model with --pricing-map or use a time limit.'
};
export const pricingRemedy = reason => PRICE_REMEDIES[reason] ?? 'Model price unavailable. Check pricing or use a time limit.';
const issueText = (s, problem) => (problem === PRICE_UNAVAILABLE ? pricingRemedy(s.pricingFailure) : problem);
const LOOP_STOP = 'Loop guard: stop repeating the failing step and report the blocker.';
const LOOP_PIVOT = 'Loop guard: change approach or report the blocker.';
const UNSETTLED = 'Some covered cost is unknown or unsettled. Do not start more billable work. Wait for usage or choose a time limit.';
const SETTLING = 'A covered request is still settling. Wait for usage before starting another request.';
// A host that reports no per-request usage (Grok Build) cannot enforce an estimated-cost limit at all; a time limit still works.
export const COST_UNSUPPORTED =
  'This CLI reports no per-request usage, so an estimated-cost limit cannot be enforced here. Tell the user; a time limit works.';
export const PRIOR_SPEND_UNVERIFIED =
  'Hurry Up cannot verify prior spend from another installation. Use a time limit or start a new request.';
const FREE_TARGET = 'Estimated API spend cannot advance on this free model. Use a time target instead.';
function checkTarget(s, price) {
  if (
    s.intent.persistent &&
    s.intent.limits.cost !== undefined &&
    price?.prices &&
    Number(price.prices.input) === 0 &&
    Number(price.prices.output) === 0 &&
    !s.issues.includes(FREE_TARGET)
  )
    s.issues.push(FREE_TARGET);
}
export function config(input = {}) {
  check(
    input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).every(k => Object.hasOwn(DEFAULTS, k)),
    'config',
    'The Hurry Up configuration contains an unknown setting.'
  );
  const c = structuredClone({ ...DEFAULTS, ...input });
  // Installations and receipts store normalized settings. Preserve an explicit cap, even 12, across normalization.
  if (Object.hasOwn(input, 'maxStopBounces') && !Object.hasOwn(input, 'scaleStopBounces')) c.scaleStopBounces = false;
  check(typeof c.scaleStopBounces === 'boolean', 'config', 'Invalid stop cap scaling setting.');
  c.loopGuard = validateLoopGuard(c.loopGuard);
  check(
    Number.isFinite(c.wrapUpReserveFraction) && c.wrapUpReserveFraction >= 0 && c.wrapUpReserveFraction <= 0.5,
    'config',
    'The wrap-up reserve must be between zero and one half.'
  );
  check(
    Number.isSafeInteger(c.maxStopBounces) && c.maxStopBounces >= 0 && c.maxStopBounces <= 100000,
    'config',
    'The stop attempt cap must be a nonnegative integer within event capacity.'
  );
  // Configured modes may use the user-facing names (nudge, stop-and-report, kill); state keeps the stored identifiers.
  if (modeOf(c.mode)) c.mode = modeOf(c.mode);
  check(
    MODES.includes(c.mode) && ['exponential', 'fixed', 'custom'].includes(c.cadence),
    'config',
    'The reminder cadence or post-limit behavior is invalid.'
  );
  check(
    Number.isFinite(c.delegationCutoffFraction) && c.delegationCutoffFraction > 0 && c.delegationCutoffFraction <= 1,
    'config',
    'The delegation cutoff must be between zero and one.'
  );
  whole(c.intervalMs, 'reminder interval');
  check(c.intervalMs >= 100, 'config', 'The reminder interval must be at least 100 milliseconds.');
  check(
    Array.isArray(c.thresholds) &&
      c.thresholds.length > 0 &&
      c.thresholds.length <= 64 &&
      c.thresholds.every((n, i, a) => Number.isFinite(n) && n > 0 && n < 1 && (!i || n > a[i - 1])),
    'config',
    'Reminder thresholds must increase between zero and one.'
  );
  check(
    plain(c.wording) && c.wording.includes('{limits}') && c.wording.includes('{action}') && !/\{(?!limits\}|action\})/.test(c.wording),
    'config',
    'Reminder wording must include {limits} and {action}, and no other placeholders.'
  );
  return c;
}
function validClock(c) {
  check(c && typeof c === 'object', 'clock', 'The host clock is unavailable.');
  whole(c.wall, 'wall clock');
  whole(c.mono, 'monotonic clock');
  id(c.boot);
}
function participant(state, key) {
  id(key);
  check(
    Object.hasOwn(state.people, key),
    'unattached',
    'This agent has no trusted attachment to the Hurry Up root turn. Stop additional work.'
  );
  return state.people[key];
}
export function start({ root, intent, options = {}, clock, capabilities, price = null, quota = null }) {
  id(root.host);
  id(root.turn);
  id(root.agent);
  validateIntent(intent);
  validClock(clock);
  check(capabilities?.steer === true, 'no-steering', 'This harness cannot deliver direct Hurry Up instructions during active work.');
  const caps = Object.fromEntries(['steer', 'usage', 'children', 'stop', 'hard'].map(k => [k, capabilities[k] === true]));
  // A host that clips its only model-visible channel (Grok Build clips a hook's denial reason at 256 characters) gets reminders
  // that fit it: whole sentences, most important first.
  if (Number.isSafeInteger(capabilities.reminderChars) && capabilities.reminderChars >= 80) caps.reminderChars = capabilities.reminderChars;
  if (intent.limits.cost !== undefined) {
    try {
      validatePrice(price);
    } catch {
      price = null;
    }
  }
  const s = {
    version: 1,
    root: structuredClone(root),
    intent: structuredClone(intent),
    config: config(options),
    start: { ...clock },
    clock: { ...clock },
    elapsed: 0,
    triggered: false,
    controlGeneration: 0,
    people: { [root.agent]: { role: 'root', parent: null, active: true, stages: {}, stop: null, epoch: 0 } },
    ledger: {},
    expected: [],
    inflight: {},
    activities: {},
    prices: { [root.agent]: price },
    events: {},
    issues: [...intent.questions],
    capabilities: caps,
    price,
    quota: null
  };
  if (intent.mode === 'immediate' && !caps.stop)
    s.issues.push('Kill mode (targeted cancellation) is unavailable here. Choose nudge or stop-and-report.');
  if (intent.limits.cost !== undefined && !caps.usage)
    s.issues.push(intent.persistent ? COST_UNSUPPORTED + ' Use a time target instead.' : COST_UNSUPPORTED);
  else if (intent.limits.cost !== undefined && !price) s.issues.push(PRICE_UNAVAILABLE);
  checkTarget(s, price);
  if (intent.hard && !caps.hard)
    s.issues.push(
      'This harness cannot guarantee the strict ceiling requested. Do not continue without the user explicitly relaxing that requirement.'
    );
  if (intent.delegation === 'requested' && !caps.children)
    s.issues.push('This harness cannot directly steer and account for attached children. Agree on single-agent work before continuing.');
  if (intent.limits.quota) {
    try {
      s.quota = quotaStart(intent.limits.quota, quota);
    } catch (e) {
      s.issues.push(safeError(e));
    }
  }
  return s;
}
export function validate(s) {
  check(
    s?.version === 1 && s.root && s.people && s.events && s.ledger && s.inflight && Array.isArray(s.expected) && Array.isArray(s.issues),
    'state',
    'Hurry Up state is incomplete. Stop additional work and check status.'
  );
  id(s.root.host);
  id(s.root.turn);
  id(s.root.agent);
  participant(s, s.root.agent);
  validateIntent(s.intent);
  config(s.config);
  validClock(s.start);
  validClock(s.clock);
  whole(s.elapsed, 'time used');
  check(
    typeof s.triggered === 'boolean' && s.capabilities?.steer === true && s.issues.every(v => plain(v, 512)),
    'state',
    'Hurry Up state could not be validated.'
  );
  for (const [key, p] of Object.entries(s.people)) {
    id(key);
    check(
      p &&
        ['root', 'orchestrator', 'child'].includes(p.role) &&
        typeof p.active === 'boolean' &&
        (p.workedSinceBounce === undefined || typeof p.workedSinceBounce === 'boolean') &&
        p.stages &&
        typeof p.stages === 'object' &&
        [null, 'requested', 'unconfirmed', 'confirmed'].includes(p.stop),
      'state',
      'Hurry Up participant state is invalid.'
    );
    check(
      Object.values(p.stages).every(n => Number.isSafeInteger(n) && n >= 0),
      'state',
      'Hurry Up reminder stages are invalid.'
    );
    whole(p.epoch ?? 0, 'participant epoch');
    whole(p.refused ?? 0, 'refused calls');
    whole(p.reports ?? 0, 'report requests');
    whole(p.stopBounces ?? 0, 'stop bounces');
    if (p.emptyBounces !== undefined) whole(p.emptyBounces, 'empty bounces');
    whole(p.loopStreak ?? 0, 'loop streak');
    if (p.outcomes !== undefined)
      check(
        Array.isArray(p.outcomes) &&
          p.outcomes.length <= 6 &&
          p.outcomes.every(
            o =>
              o &&
              plain(o.tool) &&
              (o.errorSignature === null || /^[a-f0-9]{64}$/.test(o.errorSignature)) &&
              typeof o.progressed === 'boolean'
          ),
        'state',
        'Invalid tool outcome history.'
      );
    if (p.parent !== null) participant(s, p.parent);
  }
  check(
    Object.keys(s.people).length <= 256 && s.expected.length <= 10000 && Object.keys(s.events).length <= 100000,
    'capacity',
    'Hurry Up state exceeded its safe capacity.'
  );
  for (const [key, entry] of Object.entries(s.events)) {
    id(key);
    check(/^[a-f0-9]{64}$/.test(entry.fingerprint) && typeof entry.allow === 'boolean', 'state', 'Hurry Up event history is invalid.');
  }
  s.expected.forEach(id);
  Object.values(s.inflight).forEach(p => {
    participant(s, p);
  });
  if (s.price !== null) validatePrice(s.price);
  for (const entry of Object.values(s.ledger)) {
    check(
      entry && entry.observation && Array.isArray(entry.covers) && entry.covers.length > 0 && typeof entry.conflict === 'boolean',
      'state',
      'Hurry Up accounting state is invalid.'
    );
    id(entry.observation.id);
    participant(s, entry.observation.participant);
    whole(entry.observation.revision, 'usage revision');
    entry.covers.forEach(id);
    if (entry.priced) nano(entry.priced.amount);
  }
  return s;
}
export function tick(s, c) {
  validClock(c);
  check(
    sameBoot(c.boot, s.clock.boot) && c.mono >= s.clock.mono,
    'clock-changed',
    'The monotonic clock changed or this machine restarted. Hurry Up cannot safely extend this task; stop and check status.'
  );
  s.elapsed = Math.max(s.elapsed + c.mono - s.clock.mono, c.wall - s.start.wall, s.elapsed);
  whole(s.elapsed, 'elapsed time');
  s.clock = { ...c };
}
// A human control changes only the totals. Keep the shared ledger, in-flight
// work, participant ownership and loop guard, including a non-budget stop.
export function reviseLimits(s, intent, clock) {
  tick(s, clock);
  s.intent = validateIntent(intent);
  if (intent.limits.cost === undefined) {
    s.issues = s.issues.filter(
      issue =>
        ![
          PRICE_UNAVAILABLE,
          COST_UNSUPPORTED,
          COST_UNSUPPORTED + ' Use a time target instead.',
          PRIOR_SPEND_UNVERIFIED,
          FREE_TARGET
        ].includes(issue)
    );
  } else {
    if (!s.price && !s.issues.includes(PRICE_UNAVAILABLE)) s.issues.push(PRICE_UNAVAILABLE);
    checkTarget(s, s.price);
  }
  s.triggered = Boolean(s.loopStopped) || reached(intent.rule, values(s));
  const root = s.people[s.root.agent];
  if (!root.active) {
    root.active = true;
    root.epoch = (root.epoch ?? 0) + 1;
  }
  for (const person of Object.values(s.people)) {
    person.stages = {};
    if (!s.triggered) {
      person.reports = person.refused = 0;
      if (person.active) person.stop = null;
    }
  }
}
export function values(s, cost = total(s.ledger, s.expected)) {
  const v = {},
    l = s.intent.limits;
  if (l.timeMs !== undefined)
    v.time = {
      used: s.elapsed,
      limit: l.timeMs,
      fraction: l.timeMs ? s.elapsed / l.timeMs : 1,
      exceeded: s.elapsed >= l.timeMs,
      // Keep reminder text stable within a second unless the entire deadline is shorter.
      label: `${l.timeMs < 1000 ? exactDuration(s.elapsed) : duration(s.elapsed)} of the ${exactDuration(l.timeMs)} time limit`
    };
  if (l.cost !== undefined) {
    const used = nano(cost.amount),
      limit = nano(l.cost);
    v.cost = {
      used: cost.amount,
      limit: l.cost,
      fraction: limit ? Number((used * 1000000000n) / limit) / 1e9 : 1,
      exceeded: used >= limit,
      unknown: !cost.known || !s.price || !s.capabilities.usage,
      approximate: cost.approximate === true,
      label:
        !s.price || !s.capabilities.usage
          ? `estimated API cost unknown against the ${dollars(l.cost)} limit`
          : `${cost.approximate ? 'approximately ' : ''}${spendText(cost.amount, cost.approximate)} of the estimated ${dollars(l.cost)} cost limit${cost.approximate ? ' (includes approximate estimates, not a bill)' : ''}${!cost.known ? (Object.keys(s.inflight).length ? ' (current request still settling)' : ' (additional cost unknown)') : cost.provisional ? ' (still settling)' : ''}`
    };
  }
  if (l.quota) {
    const q = s.quota;
    v.quota = {
      used: q?.used,
      limit: q?.allowance,
      fraction: q?.allowance ? q.used / q.allowance : 1,
      exceeded: Boolean(q?.known && q.used >= q.allowance),
      unknown: !q?.known,
      label: q?.known ? `${q.used} of the ${q.allowance} ${q.unit} quota allowance` : 'requested provider quota is unknown'
    };
  }
  return v;
}
export function reached(rule, v) {
  if (typeof rule === 'string') return v[rule]?.exceeded === true;
  return rule.any ? rule.any.some(r => reached(r, v)) : rule.all.every(r => reached(r, v));
}
const reserve = s => s.config.wrapUpReserveFraction ?? DEFAULTS.wrapUpReserveFraction;
// Subtract in percentage points so, e.g., an 18% reserve opens at 82%, not 82.00000000000001%.
const reserveThreshold = s => (100 - reserve(s) * 100) / 100;
const reserving = (s, value) => Boolean(value && !value.exceeded && reserve(s) > 0 && value.fraction >= reserveThreshold(s));
function reserveReached(rule, s, v) {
  if (typeof rule === 'string') return rule === 'quota' ? v.quota?.exceeded === true : Boolean(v[rule]?.exceeded || reserving(s, v[rule]));
  return rule.any ? rule.any.some(r => reserveReached(r, s, v)) : rule.all.every(r => reserveReached(r, s, v));
}
export function inWrapUpReserve(s, v = values(s)) {
  if (s.triggered || reserve(s) <= 0 || reached(s.intent.rule, v)) return false;
  return reserveReached(s.intent.rule, s, v);
}
function stage(s, key, value) {
  if (value.exceeded) return 1000000;
  const regular =
    s.config.cadence === 'fixed'
      ? Math.floor(s.elapsed / s.config.intervalMs)
      : s.config.thresholds.filter(n => value.fraction >= n).length;
  return regular + Number(key !== 'quota' && reserving(s, value));
}
export function reminder(s, who, v, problems = []) {
  const limits = Object.values(v)
    .map(x => `${x.exceeded ? 'reached or exceeded: ' : ''}${x.label}`)
    .join('; ');
  const asking = problems.filter(p => s.intent.questions.includes(p)),
    other = problems.filter(p => !asking.includes(p));
  let action = asking.length
    ? `Waiting for the user. Do not start task work or delegation. Ask exactly: "${asking[0]}"${other.length ? ` ${other.join(' ')}` : ''}`
    : problems.length
      ? `${problems.map(p => issueText(s, p)).join(' ')} Stop additional work and return the available result.`
      : s.loopStopped
        ? LOOP_STOP
        : s.triggered
          ? s.intent.mode === 'finish'
            ? 'Stop expanding scope. Finish your current useful work and return your best available result now.'
            : s.intent.mode === 'stop-now'
              ? 'Stop now. Start no task work: close your helpers and reply with a short report of what you did and what remains.'
              : 'Stop now. Do only the minimum needed to close and return immediately.'
          : inWrapUpReserve(s, v)
            ? 'Wrap-up reserve: start no new edits. Run a quick verification check. Prepare a handover covering what finished, what remains and how to resume.'
            : 'The limit is close. Narrow the work, verify the useful result, and prepare to finish.';
  if (s.triggered && s.intent.mode === 'immediate')
    action += ' Targeted cancellation is requested; stopping is not confirmed until the harness reports it.';
  const base = action;
  if (who.role === 'orchestrator')
    action += ' Stop new delegation, collect results, and close remaining children. Children receive their own reminders.';
  if (who.role === 'child') action += ' Return your result to the orchestrator.';
  const wording =
    s.config.wording === DEFAULTS.wording && (problems.length || s.loopStopped) ? 'HURRYUP: {action} {limits}.' : s.config.wording;
  const render = a => wording.replaceAll('{limits}', limits || 'No limit is set yet').replaceAll('{action}', a);
  const max = s.capabilities?.reminderChars,
    full = render(action);
  if (!max || full.length <= max) return full;
  // Too long for the host's channel: the role suffix goes first, then trailing sentences; never a cut sentence.
  return fitSentences(render(base), max);
}
// Text for a channel that holds at most max characters: whole leading sentences, or (with no sentence end that fits) a marked cut.
export function fitSentences(text, max) {
  if (!max || text.length <= max) return text;
  while (text.length > max) {
    const cut = text.slice(0, max).match(/^[\s\S]*[.!?"](?=\s|$)/);
    if (!cut) break;
    text = cut[0];
  }
  return text.length <= max ? text : text.slice(0, max - 1) + '\u2026';
}
// Model-visible refusal text names a refused delegation by its recorded admission reason. Near the limit, or for a
// root that has not delegated yet, the reminder alone says only that the limit is close or reached.
const NO_DELEGATION = 'Do not start delegation: direct shared child control is unavailable or the user requested a single agent.';
const REFUSED_DELEGATION = {
  'delegation-unavailable': NO_DELEGATION,
  'delegation-user-disallowed': NO_DELEGATION,
  'delegation-unresolved': 'Delegation is refused until the constraints are resolved; do not start new delegation.',
  'delegation-post-limit': 'Delegation is refused after the limit; do not start new delegation.',
  'delegation-cutoff': 'Delegation is refused this close to the limit; do not start new delegation.',
  'delegation-unjoinable': 'This would start work outside the shared limit. Use a verified helper on the same request.'
};
export const delegationRefusal = policy =>
  Object.hasOwn(REFUSED_DELEGATION, policy?.admissionReason ?? '') ? REFUSED_DELEGATION[policy.admissionReason] : null;

/** Pure host-event reducer. All identities must originate from trusted host metadata. */
// How many parents a participant has (bounded); helpers are stopped and settled deepest first.
export const participantDepth = (people, agent) => {
  let n = 0,
    p = people[agent];
  while (p?.parent && n < 256) {
    n++;
    p = people[p.parent];
  }
  return n;
};
function reserveStart(s, limit) {
  const threshold = reserveThreshold(s),
    ms = Math.floor(limit * threshold);
  return ms < limit && ms / limit < threshold ? ms + 1 : ms;
}
// The spend ledger uses integer nanodollars. Match the precision of values().cost.fraction.
const costReserve = (s, limit) => (nano(limit) * BigInt(Math.round(reserve(s) * 1e9))) / 1000000000n;
const settledUsage = s =>
  total(
    s.ledger,
    s.expected.filter(a => !Object.hasOwn(s.inflight, a))
  );
// Only an in-flight step can still run tools while its usage settles. Earlier
// gaps block additional billable work. Policy and status share this distinction.
function coverage(s, cost = total(s.ledger, s.expected), event = undefined) {
  let settling = null;
  const problems = [...s.issues];
  if (s.intent.limits.cost !== undefined && (!cost.known || cost.provisional)) {
    const settled = settledUsage(s);
    if (!settled.known || settled.provisional) problems.push(UNSETTLED);
    else {
      settling = values(s, settled);
      if (event?.work === 'model' && Object.values(s.inflight).includes(event.agent)) problems.push(SETTLING);
    }
  }
  if (s.intent.limits.quota && !s.quota?.known) problems.push('The requested quota observation is unavailable or inconsistent.');
  return { problems, settling };
}
function stopCap(s, v) {
  const { maxStopBounces, scaleStopBounces } = s.config;
  if (maxStopBounces !== undefined && (!scaleStopBounces || maxStopBounces !== DEFAULTS.maxStopBounces)) return maxStopBounces;
  return Math.min(60, Math.max(DEFAULTS.maxStopBounces, Math.ceil((v.time?.limit ?? 0) / 600000) * 2));
}
const emptyAfterStop = who => (who.workedSinceBounce ? 0 : (who.emptyBounces ?? 0) + 1);
function checkStop(s, who, v, problems = coverage(s).problems) {
  if (
    !who.active ||
    s.intent.persistent !== true ||
    s.triggered ||
    problems.length ||
    (!v.time && !v.cost) ||
    inWrapUpReserve(s, v) ||
    v.time?.exceeded ||
    reached(s.intent.rule, v) ||
    (who.emptyBounces ?? 0) >= 2 ||
    (who.stopBounces ?? 0) >= stopCap(s, v)
  )
    return false;
  return true;
}
export function canStop(s, agent = s.root.agent) {
  const cost = total(s.ledger, s.expected),
    who = participant(s, agent);
  return !checkStop(s, { ...who, emptyBounces: emptyAfterStop(who) }, values(s, cost), coverage(s, cost).problems);
}
export const exactDuration = ms => (ms > 0 && ms < 1000 ? `${ms}ms` : ms < 60000 && ms % 1000 ? `${ms / 1000}s` : duration(ms));
export const spendText = (amount, approximate = false) => (nano(amount) < 10000000n ? dollars(amount) : money(amount, { up: approximate }));

function recordOutcome(s, who, event) {
  const { tool, errorSignature, progressed } = event;
  check(
    plain(tool) &&
      tool.trim() &&
      (errorSignature == null || typeof errorSignature === 'string') &&
      (progressed === undefined || typeof progressed === 'boolean'),
    'event',
    'Invalid tool outcome.'
  );
  // Retain only a fixed-size digest, never tool error text. The streak can outlive the six samples.
  const signature = errorSignature?.trim() ? hash(errorSignature) : null;
  if (progressed === true) who.workedSinceBounce = true;
  const history = (who.outcomes ??= []);
  who.loopStreak = progressed || !signature ? 0 : history.at(-1)?.errorSignature === signature ? (who.loopStreak ?? 0) + 1 : 1;
  history.push({ tool, errorSignature: signature, progressed: progressed === true });
  if (history.length > 6) history.shift();
  const guard = s.config.loopGuard ?? DEFAULTS.loopGuard;
  return guard.enabled && who.loopStreak === guard.sameErrorLimit;
}
function evaluateBoundary(s, who, event, v, problems, settling) {
  const closing = ['report', 'close', 'status'].includes(event.work),
    localClosure = closing && event.billable === false;
  const cutoff = reserve(s) > 0 ? Math.min(s.config.delegationCutoffFraction, reserveThreshold(s)) : s.config.delegationCutoffFraction;
  const near = Object.values(settling ?? v).some(x => x.unknown || x.fraction >= cutoff);
  // An outstanding question to the user blocks task work and delegation; the model may still ask it, report, close or check status.
  const asking = problems.filter(p => s.intent.questions.includes(p) || p.startsWith(UNCHECKED_HOST) || p.startsWith(UNSUPPORTED_SETUP)),
    blocking = problems.length - asking.length;
  let allow = true,
    counted = false,
    reports = who.reports ?? 0,
    crossed = false;
  if (who.active) {
    // stop-now: after the limit a participant may still make the model requests that write its report: at most REPORT_REQUESTS
    // (3), and none once it has had REPORT_REFUSALS (5) task or delegation attempts refused (then it is not reporting). A
    // secondary boundary (secondary:true) re-checks something already counted: pi-subagents' child prompt and child admission
    // after the parent's tool call.
    // A secondary model admission with no report request counted yet belongs to a step admitted before the limit (a refused
    // step makes no request): the limit fell between the two, and that request is the participant's first report request.
    counted = event.secondary !== true;
    crossed = !counted && s.triggered && reports === 0;
    const reporting =
      s.intent.mode === 'stop-now' &&
      event.work === 'model' &&
      (who.refused ?? 0) < REPORT_REFUSALS &&
      (counted ? reports < REPORT_REQUESTS : crossed || (reports > 0 && reports <= REPORT_REQUESTS));
    if (
      (!localClosure && (blocking || (asking.length && !['model', 'report', 'close', 'status', 'tick'].includes(event.work)))) ||
      (event.work === 'delegate' && (near || event.unjoinable === true)) ||
      (s.triggered && (event.work === 'delegate' || (s.intent.mode !== 'finish' && !closing && event.work !== 'tick' && !reporting)))
    )
      allow = false;
  } else allow = false;
  return { allow, closing, localClosure, near, counted, reports, crossed };
}
function requestImmediateStops(s) {
  const stops = [];
  if (s.triggered && s.intent.mode === 'immediate') {
    for (const [agent, p] of Object.entries(s.people).sort(([a], [b]) => participantDepth(s.people, b) - participantDepth(s.people, a)))
      if (p.active) {
        p.stop = 'requested';
        stops.push(agent);
      }
  }
  return stops;
}
function buildBoundaryPolicy(s, who, event, v, problems, messages, previousStages, { allow, localClosure, near }) {
  const work = ['task', 'model', 'delegate', 'report', 'close', 'status', 'tick'].includes(event.work) ? event.work : 'unspecified';
  const delegationPhase =
    event.unjoinable === true
      ? 'unjoinable'
      : !s.capabilities.children
        ? 'unavailable'
        : s.intent.delegation === 'avoid'
          ? 'user-disallowed'
          : problems.length
            ? 'unresolved'
            : s.triggered
              ? 'post-limit'
              : near
                ? 'cutoff'
                : 'open';
  const admissionReason = !who.active
    ? 'participant-inactive'
    : allow
      ? localClosure
        ? 'local-closure'
        : s.triggered && s.intent.mode === 'finish'
          ? 'finish-current-work'
          : 'within-policy'
      : event.work === 'delegate' && delegationPhase !== 'open'
        ? `delegation-${delegationPhase}`
        : problems.length
          ? 'constraints-unresolved'
          : s.triggered
            ? 'limit-reached'
            : 'admission-denied';
  return {
    at: s.clock.wall,
    elapsedMs: s.elapsed,
    limitsHash: hash({ limits: s.intent.limits, rule: s.intent.rule, mode: s.intent.mode, strictness: s.intent.strictness }),
    work,
    billable: typeof event.billable === 'boolean' ? event.billable : null,
    expansion: work === 'delegate' ? 'delegation' : ['task', 'model', 'unspecified'].includes(work) ? 'unknown' : 'none',
    phase: problems.length ? 'unresolved' : s.triggered ? 'post-limit' : near ? 'near-limit' : 'within-limit',
    delegationPhase,
    admissionReason,
    allow,
    triggered: s.triggered,
    reminderDue: messages.length > 0,
    dimensions: Object.fromEntries(
      Object.entries(v).map(([key, value]) => {
        const next = stage(s, key, value),
          previous = previousStages[key] ?? 0;
        return [
          key,
          {
            used: value.used ?? null,
            limit: value.limit ?? null,
            fraction: value.unknown ? null : value.fraction,
            unknown: value.unknown === true,
            ...(key === 'cost' ? { approximate: value.approximate === true } : {}),
            exceeded: value.exceeded,
            stage: next,
            previousStage: previous,
            due: messages.length > 0 && (value.unknown === true || next > previous || (s.triggered && value.exceeded))
          }
        ];
      })
    )
  };
}
export function reduce(original, event) {
  const s = structuredClone(validate(original));
  id(event.id);
  const who = participant(s, event.agent);
  check(
    [
      'boundary',
      'attach',
      'expect',
      'usage',
      'attempt-end',
      'quota',
      'finish',
      'stop-result',
      'model',
      'resume',
      'stop-attempt',
      'tool-outcome',
      'pricing-failure'
    ].includes(event.type),
    'event',
    'The host sent an unrecognized Hurry Up event.'
  );
  check(
    event.remind === undefined || (event.remind === false && event.type === 'boundary'),
    'event',
    'Only a boundary may opt out of reminders, and only with remind:false.'
  );
  // unjoinable:true marks delegation whose work could not share this root's limits (it would run outside them): refused
  // whenever a limit is set.
  check(
    event.unjoinable === undefined || (event.unjoinable === true && event.type === 'boundary' && event.work === 'delegate'),
    'event',
    'Only a delegation boundary may be marked unjoinable, and only with unjoinable:true.'
  );
  const terminal = event.type === 'finish' || event.type === 'stop-result';
  const generation = s.controlGeneration ?? 0;
  whole(generation, 'control generation');
  const staleEpoch = event.epoch !== (who.epoch ?? 0);
  const staleControl = event.controlGeneration !== generation;
  // Reject before ticking the clock or replaying an event. In particular an old
  // host acknowledgment has no authority over a replacement execution.
  const settles =
    event.type === 'attempt-end' ? [event.activity] : event.type === 'usage' ? (event.observation?.covers ?? [event.observation?.id]) : [];
  const newer =
    event.epoch !== undefined &&
    settles.some(key => {
      const owner = s.activities?.[key];
      return owner?.agent === event.agent && (owner.epoch ?? 0) > event.epoch;
    });
  if (
    newer ||
    (terminal && (staleEpoch || staleControl)) ||
    (event.type === 'stop-attempt' && event.controlGeneration !== undefined && staleControl) ||
    (['boundary', 'stop-attempt', 'tool-outcome', 'attach'].includes(event.type) && event.epoch !== undefined && staleEpoch) ||
    (event.type === 'resume' &&
      ((event.controlGeneration !== undefined && staleControl) ||
        (event.expectedEpoch !== undefined && event.expectedEpoch !== (who.epoch ?? 0))))
  ) {
    const allow = event.type === 'stop-attempt';
    return { state: s, allow, ...(allow ? { allowStop: true } : {}), messages: [], stops: [], stale: true };
  }
  const contents = { ...event, clock: undefined, runId: undefined, controlGeneration: undefined },
    fingerprint = hash(contents),
    prior = s.events[event.id];
  if (prior) {
    // Older v3 controllers omitted the initial execution epoch. Try that
    // exact envelope only for epoch zero, after checking terminal authority.
    const initial = (who.epoch ?? 0) === 0 && (event.epoch === 0 || event.epoch === undefined);
    check(
      prior.fingerprint === fingerprint ||
        (initial && prior.fingerprint === hash({ ...contents, epoch: event.epoch === 0 ? undefined : 0 })),
      'event-conflict',
      'The host reused an event identity with different contents. Stop additional work.'
    );
    // Revalidate an earlier boundary approval against current clock and limits so a
    // retried hook after a lost reply can never replay allow:true past the deadline.
    // Evaluate on a probe clone so a still-allowed duplicate never ticks a new opportunity,
    // and retain prior.policy only when the replay remains allowed.
    if (event.type === 'boundary' && prior.allow) {
      const probe = structuredClone(s),
        probeWho = participant(probe, event.agent);
      tick(probe, event.clock);
      const cost = total(probe.ledger, probe.expected),
        v = values(probe, cost),
        { problems, settling } = coverage(probe, cost, event);
      probe.triggered ||= reached(probe.intent.rule, v);
      if (event.work === 'delegate' && (!probe.capabilities.children || probe.intent.delegation === 'avoid')) problems.push(NO_DELEGATION);
      const decision = evaluateBoundary(probe, probeWho, event, v, problems, settling);
      if (!decision.allow) {
        const stops = requestImmediateStops(probe);
        const advanced = !original.triggered && probe.triggered;
        if (advanced) probe.controlGeneration = generation + 1;
        const policy = buildBoundaryPolicy(probe, probeWho, event, v, problems, [], probeWho.stages, decision);
        return {
          state: probe,
          allow: false,
          messages: [],
          stops,
          duplicate: true,
          ...(advanced && !staleEpoch && !staleControl ? { advancedControl: probe.controlGeneration } : {}),
          cost,
          values: v,
          policy,
          problems
        };
      }
    }
    return {
      state: s,
      allow: prior.allow,
      ...(event.type === 'stop-attempt' ? { allowStop: prior.allow } : {}),
      messages: [],
      stops: [],
      duplicate: true,
      policy: prior.policy ?? null
    };
  }
  check(
    Object.keys(s.events).length < 100000,
    'capacity',
    'Hurry Up reached its safe event capacity. Stop and return the available result.'
  );
  tick(s, event.clock);
  if (event.type === 'resume') {
    check(
      event.trusted === true && Number.isSafeInteger(event.epoch) && event.epoch > (who.epoch ?? 0),
      'resume',
      'Resume needs a new trusted participant epoch, not a tool boundary.'
    );
    who.epoch = event.epoch;
    who.active = true;
    who.stop = null;
  }
  s.triggered ||= reached(s.intent.rule, values(s));
  if (event.type === 'attach') {
    id(event.child);
    check(
      s.capabilities.children && event.parent === event.agent,
      'parentage',
      'The harness cannot establish a directly steerable child attachment.'
    );
    if (!Object.hasOwn(s.people, event.child)) {
      check(Object.keys(s.people).length < 256, 'capacity', 'Hurry Up reached its participant capacity.');
      check(
        event.observed === true || (!s.triggered && !s.issues.length && !inWrapUpReserve(s) && total(s.ledger, s.expected).known),
        'delegation',
        'Do not start new delegation in the wrap-up reserve or while shared limits are exceeded or unknown.'
      );
      s.people[event.child] = { role: 'child', parent: event.agent, active: true, stages: {}, stop: null, epoch: 0 };
      if (who.role === 'root') who.role = 'orchestrator';
    } else check(s.people[event.child].parent === event.agent, 'parentage', 'The child already belongs to a different parent.');
  }
  if (event.type === 'pricing-failure') {
    check(Object.hasOwn(PRICE_REMEDIES, event.reason), 'pricing', 'Unknown price failure.');
    if (!s.price && event.agent === s.root.agent) s.pricingFailure = event.reason;
  }
  if (event.type === 'model') {
    check(event.price && s.capabilities.usage, 'model', 'The newly selected model cannot be priced reliably.');
    validatePrice(event.price);
    s.prices ??= {};
    s.prices[event.agent] = structuredClone(event.price);
    // The root's selected model, priced before its first request, supplies a missing root price exactly as its first priced usage would.
    if (s.intent.limits.cost !== undefined && s.price === null && event.agent === s.root.agent) {
      s.price = structuredClone(event.price);
      s.issues = s.issues.filter(issue => issue !== PRICE_UNAVAILABLE);
    }
  }
  if (event.type === 'expect') {
    id(event.activity);
    s.activities ??= {};
    if (!s.expected.includes(event.activity)) {
      check(s.expected.length < 10000, 'capacity', 'Hurry Up reached its accounting capacity.');
      s.expected.push(event.activity);
    }
    const activity = {
      agent: event.agent,
      epoch: event.epoch ?? who.epoch ?? 0,
      ...(event.side ? { side: true } : {}),
      price: Object.hasOwn(event, 'price') ? event.price : (s.prices?.[event.agent] ?? null),
      provider: event.provider ?? null,
      model: event.model ?? null
    };
    if (s.activities[event.activity])
      check(
        hash(s.activities[event.activity]) === hash(activity),
        'activity-conflict',
        'A request identity was reused for different activity.'
      );
    s.activities[event.activity] = activity;
    if (event.pending === true) s.inflight[event.activity] = event.agent;
  }
  if (event.type === 'usage') {
    check(event.observation.participant === event.agent, 'usage-attribution', 'Usage cannot be attributed to its attached participant.');
    for (const key of event.observation.covers ?? [event.observation.id]) {
      const activity = s.activities?.[key];
      if (activity) {
        check(
          activity.agent === event.agent || event.observation.aggregate === true,
          'usage-attribution',
          'A usage observation covers another participant without aggregate provenance.'
        );
        if (event.observation.aggregate && activity.price && event.observation.price)
          check(
            activity.price.provider === event.observation.provider && activity.price.model === event.observation.model,
            'usage-model',
            'An aggregate spans different models without priced components.'
          );
      }
    }
    observe(s.ledger, event.observation);
    if (
      s.intent.limits.cost !== undefined &&
      s.price === null &&
      s.capabilities.usage &&
      event.observation.price &&
      !event.observation.side &&
      event.agent === s.root.agent
    ) {
      let usable = true;
      try {
        validatePrice(event.observation.price);
      } catch {
        usable = false;
      }
      if (usable) {
        s.price = structuredClone(event.observation.price);
        s.prices ??= {};
        s.prices[event.agent] ??= structuredClone(event.observation.price);
        s.issues = s.issues.filter(issue => issue !== PRICE_UNAVAILABLE);
      }
    }
    if (event.observation.final) for (const activity of event.observation.covers ?? [event.observation.id]) delete s.inflight[activity];
  }
  if (event.type === 'attempt-end') {
    id(event.activity);
    check(s.inflight[event.activity] === event.agent, 'usage-attribution', 'The ended request does not belong to this participant.');
    delete s.inflight[event.activity];
  }
  // Side requests count toward spend, but only the conversation model determines whether it can advance.
  if (event.agent === s.root.agent && !event.side && !event.observation?.side && ['model', 'usage', 'expect'].includes(event.type))
    checkTarget(s, event.price ?? event.observation?.price);
  if (event.type === 'quota' && s.quota) quotaUpdate(s.quota, event.observation);
  if (event.type === 'finish') who.active = false;
  if (event.type === 'stop-result') {
    check(
      s.intent.mode === 'immediate' && typeof event.confirmed === 'boolean',
      'stop-result',
      'The harness reported an unexpected cancellation result.'
    );
    who.stop = event.confirmed ? 'confirmed' : 'unconfirmed';
    if (event.confirmed) who.active = false;
  }
  const cost = total(s.ledger, s.expected),
    v = values(s, cost),
    { problems, settling } = coverage(s, cost, event);
  s.triggered ||= reached(s.intent.rule, v);
  if (event.work === 'delegate' && (!s.capabilities.children || s.intent.delegation === 'avoid')) problems.push(NO_DELEGATION);
  let allow = true;
  const messages = [],
    stops = [],
    previousStages = { ...who.stages };
  if (event.type === 'stop-attempt') {
    who.emptyBounces = emptyAfterStop(who);
    if (checkStop(s, who, v, problems)) {
      allow = false;
      who.stopBounces = (who.stopBounces ?? 0) + 1;
      who.workedSinceBounce = false;
      const left = [];
      if (v.time) left.push(exactDuration(reserveStart(s, v.time.limit) - s.elapsed));
      if (v.cost)
        left.push(
          v.cost.unknown
            ? 'estimated spend settling'
            : dollars(String(nano(v.cost.limit) - costReserve(s, v.cost.limit) - nano(v.cost.used))) + ' estimated API spend'
        );
      const prefix = `PERSIST: ${left.join(' or ')} until ${reserve(s) ? 'wrap-up' : 'the limit'} (check ${who.stopBounces}/${stopCap(s, v)}). `;
      const guidance =
        who.emptyBounces === 1
          ? 'If nothing useful remains, report any gaps and finish without another tool call. Otherwise, use a tool to check one remaining risk or verify a fix within the original request.'
          : 'Stay strictly inside the original request. Test the least-proven behavior or edge case, make one small targeted improvement, and retest. Revert unless it clearly improves quality or simplicity. No bloat, scope creep, or busywork.';
      messages.push({ agent: event.agent, text: fitSentences(prefix + guidance, s.capabilities.reminderChars) });
    }
  }
  if (event.type === 'tool-outcome' && who.active && recordOutcome(s, who, event)) {
    const strict = s.intent.mode !== 'finish';
    if (strict) {
      s.triggered = true;
      s.loopStopped = true;
    }
    const text = `HURRYUP: Stop repeating the failing step. ${strict ? 'Stop work and report the blocker to the user.' : 'Pivot to another approach or report the blocker to the user.'}`;
    messages.push({ agent: event.agent, type: 'loop-break', text: fitSentences(text, s.capabilities.reminderChars) });
  }
  let boundaryDecision = null;
  if (event.type === 'boundary') {
    boundaryDecision = evaluateBoundary(s, who, event, v, problems, settling);
    allow = boundaryDecision.allow;
    if (who.active) {
      const { closing, counted, reports, crossed } = boundaryDecision;
      if (
        !allow &&
        s.triggered &&
        s.intent.mode === 'stop-now' &&
        !['model', 'tick'].includes(event.work) &&
        !closing &&
        event.secondary !== true
      )
        who.refused = (who.refused ?? 0) + 1;
      if (allow && s.triggered && s.intent.mode === 'stop-now' && event.work === 'model' && (counted || crossed)) who.reports = reports + 1;
      if (allow && (event.work === 'task' || event.work === 'delegate')) who.workedSinceBounce = true;
      const stages = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, stage(s, k, x)]));
      // remind:false is a policy-only admission: identical allow and policy, but it neither emits
      // a reminder nor consumes a reminder stage; the next reminding boundary delivers it.
      if (event.remind !== false && (problems.length || s.triggered || Object.entries(stages).some(([k, n]) => n > (who.stages[k] ?? 0)))) {
        messages.push({ agent: event.agent, text: reminder(s, who, v, problems) });
        who.stages = stages;
      }
    }
  }
  if (!['stop-result', 'finish'].includes(event.type)) stops.push(...requestImmediateStops(s));
  if (!original.triggered && s.triggered) s.controlGeneration = generation + 1;
  const policy = boundaryDecision ? buildBoundaryPolicy(s, who, event, v, problems, messages, previousStages, boundaryDecision) : null;
  s.events[event.id] = { fingerprint, allow, ...(policy ? { policy } : {}) };
  return {
    state: s,
    allow,
    ...(event.type === 'stop-attempt' ? { allowStop: allow } : {}),
    messages,
    stops,
    duplicate: false,
    // Only the event that crossed the limit can carry its new control
    // generation into the rest of the same execution's finalization.
    ...(!original.triggered && s.triggered && !staleEpoch && !staleControl ? { advancedControl: s.controlGeneration } : {}),
    cost,
    values: v,
    policy,
    problems
  };
}
const remainingCost = cost => String(cost.exceeded ? 0n : nano(cost.limit) - nano(cost.used));
// Display only. An open step can still run tools; a gap in settled usage blocks
// additional billable work. A loop stop is not evidence of an exhausted limit.
export function stateStatus(s, v = values(s)) {
  const people = Object.values(s.people).filter(p => p.active);
  if (s.intent.questions.length) return { status: 'waiting', reason: 'Waiting for your answer. ' + s.intent.questions[0] };
  if (!people.length) return { status: 'finished' };
  const { problems, settling } = coverage(s);
  const problem = problems[0];
  if (problem) return { status: 'blocked', reason: issueText(s, problem) };
  if (s.loopStopped) return { status: 'blocked', reason: LOOP_STOP };
  if (s.triggered || reached(s.intent.rule, v))
    return {
      status: 'triggered',
      reason: s.intent.mode === 'finish' ? 'Limit reached. Finish the current work and report.' : 'Limit reached. Stop now and report.'
    };
  if (inWrapUpReserve(s, v)) return { status: 'wrap-up', reason: 'Wrap-up reserve. Verify and report.' };
  if (s.config.loopGuard?.enabled && people.some(p => p.loopStreak >= s.config.loopGuard.sameErrorLimit))
    return { status: 'active', reason: LOOP_PIVOT };
  if (settling) return { status: 'settling', reason: SETTLING };
  return { status: 'active' };
}
// Monetary fields use the ledger's integer nanodollar strings. A missing limit or unknown usage is null.
export function clockSnapshot(s) {
  validate(s);
  const v = values(s),
    timeLimitMs = v.time?.limit ?? null,
    active = Object.values(s.people).filter(p => p.active),
    triggered = s.triggered || reached(s.intent.rule, v),
    inWrapUp = inWrapUpReserve(s, v);
  return {
    elapsedMs: s.elapsed,
    timeLimitMs,
    timeLeftMs: timeLimitMs === null ? null : Math.max(0, timeLimitMs - s.elapsed),
    wrapUpReserveMs: timeLimitMs === null ? 0 : timeLimitMs - reserveStart(s, timeLimitMs),
    inWrapUp,
    persistent: s.intent.persistent === true,
    costUsed: v.cost && !v.cost.unknown ? v.cost.used : null,
    costLimit: v.cost?.limit ?? null,
    costLeft: v.cost && !v.cost.unknown ? remainingCost(v.cost) : null,
    wrapUpReserveCost: v.cost ? String(costReserve(s, v.cost.limit)) : null,
    mode: s.intent.mode,
    triggered,
    activeParticipants: active.length,
    loopStreak: Math.max(0, ...active.map(p => p.loopStreak ?? 0)),
    status: stateStatus(s, v).status
  };
}
export function formatClock(s) {
  const v = values(s),
    c = clockSnapshot(s),
    { reason } = stateStatus(s, v);
  const lines = [
    `HURRYUP: ${reason ? reason + ' ' : ''}${c.status} · ${modeName(c.mode)}${c.persistent ? ' · persistent' : ''} · ${c.activeParticipants} active${c.loopStreak ? ' · error streak ' + c.loopStreak : ''}`,
    `${exactDuration(c.elapsedMs)} elapsed` +
      (c.timeLimitMs === null
        ? ''
        : ` of ${exactDuration(c.timeLimitMs)} · ${exactDuration(c.timeLeftMs)} left · ${exactDuration(c.wrapUpReserveMs)} reserve`)
  ];
  if (c.costLimit !== null) {
    // OpenCode reports a step after its tools run. Show the settled subtotal while a step
    // is open, without treating missing reports from earlier steps as zero or editing the ledger.
    const pending = c.costUsed === null && s.price && s.capabilities.usage && Object.keys(s.inflight).length && settledUsage(s).known;
    const used = pending ? v.cost.used : c.costUsed;
    const amount = used === null ? 'unknown' : (v.cost.approximate ? 'approximately ' : '') + spendText(used, v.cost.approximate);
    const left = pending ? 'at most ' + dollars(remainingCost(v.cost)) : c.costLeft === null ? 'unknown' : dollars(c.costLeft);
    lines.push(
      `Estimated cost: ${amount} of ${dollars(c.costLimit)} · ${left} left · ${dollars(c.wrapUpReserveCost)} reserve${pending ? ' · current request still settling' : ''}`
    );
  }
  return lines.join('\n');
}
export function report(s, result = 'best available result') {
  validate(s);
  check(plain(result, 240), 'report', 'The result label must be a short single line.');
  const lines = [`Result: ${result}`],
    l = s.intent.limits,
    cost = total(s.ledger, s.expected),
    active = Object.values(s.people).some(p => p.active);
  if (l.timeMs !== undefined) {
    lines.push(`Elapsed: ${exactDuration(s.elapsed)} of ${exactDuration(l.timeMs)}`);
    if (s.elapsed > l.timeMs) lines.push(`Over time: ${exactDuration(s.elapsed - l.timeMs)}`);
  }
  if (l.cost !== undefined) {
    lines.push(
      !s.price || !s.capabilities.usage
        ? `Estimated API cost: unknown of ${dollars(l.cost)}`
        : `Estimated API cost: ${cost.approximate ? 'approximately ' : ''}${spendText(cost.amount, cost.approximate)} of ${dollars(l.cost)}${cost.approximate ? ` (approximate estimates ${money(cost.approximateAmount, { up: true })}; not a bill)` : ''}${!cost.known ? ' (additional cost unknown)' : cost.provisional || active ? ' (still settling)' : ''}`
    );
    if (nano(cost.amount) > nano(l.cost)) lines.push(`Over budget: ${dollars(String(nano(cost.amount) - nano(l.cost)))}`);
  }
  if (l.quota) {
    const q = s.quota;
    lines.push(q?.known ? `Quota used: ${q.used} of ${q.allowance} ${q.unit}${active ? ' (still settling)' : ''}` : 'Quota used: unknown');
    if (q?.known && q.used > q.allowance) lines.push(`Over quota: ${q.used - q.allowance} ${q.unit}`);
  }
  return lines.join('\n');
}
