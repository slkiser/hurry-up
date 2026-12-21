import { hash } from '../src/value.mjs';
import { total, TOKEN_FIELDS } from '../src/pricing.mjs';

const digest = value => (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : null);
const nonnegative = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
const choice = (value, allowed) => (allowed.includes(value) ? value : null);

export const usd = amount => {
  const n = BigInt(amount);
  return `${n / 1000000000n}.${(n % 1000000000n).toString().padStart(9, '0')}`;
};
export const limitsHash = state =>
  state
    ? hash({ limits: state.intent.limits, rule: state.intent.rule, mode: state.intent.mode, strictness: state.intent.strictness })
    : null;
export function constraintFacts(state) {
  if (!state) return { limits: null, rule: null, mode: null, strictness: null };
  const l = state.intent.limits,
    limits = {};
  if (l.timeMs !== undefined) limits.timeMs = l.timeMs;
  if (l.cost !== undefined) limits.cost = l.cost;
  if (l.quota)
    limits.quota = {
      kind: l.quota.kind,
      value: l.quota.value,
      ...(l.quota.kind === 'fraction' ? { basis: choice(l.quota.basis, ['remaining', 'total']) } : { unitHash: hash(l.quota.unit) })
    };
  const rule = (value, depth = 0) => {
    if (typeof value === 'string') return choice(value, ['time', 'cost', 'quota']);
    if (!value || depth > 8) return null;
    const key = Array.isArray(value.any) ? 'any' : 'all';
    return { [key]: (value[key] ?? []).map(child => rule(child, depth + 1)) };
  };
  const strictness = state.intent.strictness
    ? Object.fromEntries(
        ['time', 'cost', 'quota']
          .filter(key => Object.hasOwn(state.intent.strictness, key))
          .map(key => [key, choice(state.intent.strictness[key], ['nominal', 'approximate', 'hard'])])
      )
    : null;
  return { limits, rule: rule(state.intent.rule), mode: choice(state.intent.mode, ['finish', 'stop-now', 'immediate']), strictness };
}
export function accountingFacts(state) {
  const expected = state?.expected ?? [],
    cost = state ? total(state.ledger, expected) : null;
  const covered = new Set(Object.values(state?.ledger ?? {}).flatMap(entry => (entry.conflict ? [] : entry.covers)));
  const requested = state?.intent.limits.cost !== undefined;
  return {
    // `approximate` is complete but includes labeled estimates; it is never exact reconciliation.
    status: !requested
      ? 'not-requested'
      : !state.price || !state.capabilities.usage || !cost.known
        ? 'unknown'
        : cost.provisional || Object.keys(state.inflight).length
          ? 'provisional'
          : cost.approximate
            ? 'approximate'
            : 'known',
    basis: cost?.approximate ? 'approximate' : 'exact',
    approximateUSD: requested && cost?.approximate ? usd(cost.approximateAmount) : null,
    expected: expected.length,
    covered: expected.filter(key => covered.has(key)).length,
    estimatedUSD: requested && state.price && state.capabilities.usage ? usd(cost.amount) : null,
    knownSubtotalUSD: requested ? usd(cost.amount) : null,
    unknownCount: cost?.unknown.length ?? 0,
    unknownHash: cost?.unknown.length ? hash([...cost.unknown].sort()) : null,
    provisional: cost?.provisional ?? false,
    inflight: Object.keys(state?.inflight ?? {}).length
  };
}
export function snapshotFacts(receipt, binding, result = {}) {
  // A reducer result is the state at that event. A replay returns current state;
  // its separately retained policy describes the original admission decision.
  const state = result.state !== undefined ? result.state : receipt.state;
  const accounting = accountingFacts(state);
  const costRequested = state?.intent.limits.cost !== undefined;
  let refusalReason = result.error
    ? 'control-error'
    : receipt.closed
      ? null
      : receipt.awaiting
        ? 'awaiting-user'
        : state?.intent.hard && !state.capabilities.hard
          ? 'hard-ceiling-unavailable'
          : state?.intent.limits.quota && !state.quota?.known
            ? 'quota-unavailable'
            : costRequested && accounting.status === 'unknown'
              ? 'accounting-unknown'
              : costRequested && accounting.status === 'provisional'
                ? 'accounting-unsettled'
                : state?.issues.length
                  ? 'constraints-unresolved'
                  : null;
  if (!refusalReason && result.allow === false)
    refusalReason = result.deliveryUnconfirmed
      ? 'delivery-unconfirmed'
      : !state?.people[binding.agent]?.active
        ? 'participant-inactive'
        : state.triggered
          ? 'limit-reached'
          : 'admission-denied';
  const deadline = state?.intent.limits.timeMs === undefined ? null : receipt.received.wall + state.intent.limits.timeMs;
  return {
    receivedAt: receipt.received.wall,
    limitsHash: limitsHash(state),
    elapsedMs: state?.elapsed ?? null,
    accounting,
    refusalReason,
    rootTurnHash: hash(binding.root.turn),
    rootSessionHash: hash(binding.root.session),
    clockStartHash: hash(receipt.received),
    deadlineAt: Number.isSafeInteger(deadline) ? deadline : null,
    participantEpoch: state?.people[binding.agent]?.epoch ?? null,
    triggered: state?.triggered ?? false,
    // Events applied to the root state when this snapshot was taken: orders snapshots that concurrent processes write out of order.
    stateRevision: state ? Object.keys(state.events).length : null
  };
}
export function activityFacts(receipt, binding, event, result) {
  const state = result.state ?? receipt.state,
    key = event.activity ?? event.observation?.id;
  const entry = state?.ledger[key],
    saved = entry?.observation;
  const activity = state?.activities?.[key];
  const observation = result.inactive ? null : (saved ?? (result.error ? null : event.observation));
  const price = observation ? (observation.price ?? null) : (activity?.price ?? null);
  const covers = [...(entry?.covers ?? observation?.covers ?? (observation ? [key] : []))].sort();
  return {
    eventId: `accounting:${hash(event.id)}`,
    operation: event.type,
    activityHash: key ? hash(key) : null,
    revision: nonnegative(observation?.revision),
    observedRevision: nonnegative(event.observation?.revision),
    disposition: result.error
      ? 'rejected'
      : result.inactive
        ? 'inactive'
        : result.duplicate
          ? 'duplicate'
          : entry?.conflict
            ? 'conflict'
            : event.observation && saved && event.observation.revision < saved.revision
              ? 'stale'
              : 'recorded',
    final: observation?.final ?? false,
    aggregate: observation?.aggregate === true,
    providerHash: observation?.provider ? hash(observation.provider) : null,
    modelHash: observation?.model ? hash(observation.model) : null,
    nativeProviderHash: digest(observation?.nativeProviderHash) ?? (observation?.provider ? hash(observation.provider) : null),
    nativeModelHash: digest(observation?.nativeModelHash) ?? (observation?.model ? hash(observation.model) : null),
    selectedProviderHash: activity?.provider ? hash(activity.provider) : null,
    selectedModelHash: activity?.model ? hash(activity.model) : null,
    modelVerified: Boolean(observation?.provider && observation?.model && observation.modelVerified !== false),
    priceFingerprint: price ? hash(price) : null,
    catalogHash: digest(price?.catalogHash),
    categoryKeys: TOKEN_FIELDS.filter(k => Number.isSafeInteger(observation?.tokens?.[k])),
    missingCategories: observation ? TOKEN_FIELDS.filter(k => !Number.isSafeInteger(observation.tokens?.[k])) : [],
    semanticsHash: observation?.semantics ? hash(observation.semantics) : null,
    covers: covers.slice(0, 256).map(hash),
    coverageCount: covers.length,
    coverageHash: covers.length ? hash(covers) : null,
    coverageTruncated: covers.length > 256,
    priced: Boolean(entry?.priced && !entry.conflict),
    estimatedUSD: entry?.priced && !entry.conflict ? usd(entry.priced.amount) : null,
    basis: observation?.basis ?? (observation ? 'exact' : null),
    approximationSource: observation?.basis === 'approximate' ? observation.source : null,
    ...snapshotFacts(receipt, binding, result)
  };
}

// Only bounded policy facts can cross the public observer boundary, including
// when an event was restored from an older receipt. No labels or model prose.
export function policyFacts(policy) {
  if (!policy) return null;
  const dimensions = {};
  for (const key of ['time', 'cost', 'quota']) {
    const value = policy.dimensions?.[key];
    if (!value) continue;
    const quantity = v => (key === 'cost' ? (typeof v === 'string' && /^(0|[1-9]\d{0,29})$/.test(v) ? v : null) : nonnegative(v));
    dimensions[key] = {
      used: quantity(value.used),
      limit: quantity(value.limit),
      fraction: nonnegative(value.fraction),
      unknown: value.unknown === true,
      ...(key === 'cost' ? { approximate: value.approximate === true } : {}),
      exceeded: value.exceeded === true,
      stage: nonnegative(value.stage),
      previousStage: nonnegative(value.previousStage),
      due: value.due === true
    };
  }
  return {
    at: nonnegative(policy.at),
    elapsedMs: nonnegative(policy.elapsedMs),
    limitsHash: digest(policy.limitsHash),
    work: choice(policy.work, ['task', 'model', 'delegate', 'report', 'close', 'status', 'tick', 'unspecified']),
    billable: typeof policy.billable === 'boolean' ? policy.billable : null,
    expansion: choice(policy.expansion, ['delegation', 'unknown', 'none']),
    phase: choice(policy.phase, ['unresolved', 'post-limit', 'near-limit', 'within-limit']),
    delegationPhase: choice(policy.delegationPhase, [
      'unjoinable',
      'unavailable',
      'user-disallowed',
      'unresolved',
      'post-limit',
      'cutoff',
      'open'
    ]),
    admissionReason: choice(policy.admissionReason, [
      'participant-inactive',
      'local-closure',
      'finish-current-work',
      'within-policy',
      'delegation-unjoinable',
      'delegation-unavailable',
      'delegation-user-disallowed',
      'delegation-unresolved',
      'delegation-post-limit',
      'delegation-cutoff',
      'constraints-unresolved',
      'limit-reached',
      'admission-denied'
    ]),
    allow: policy.allow === true,
    triggered: policy.triggered === true,
    reminderDue: policy.reminderDue === true,
    dimensions
  };
}
