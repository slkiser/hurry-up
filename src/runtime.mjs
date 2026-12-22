import { randomBytes, randomUUID } from 'node:crypto';
import { check, hash, safeError, id } from './value.mjs';
import {
  armIntent,
  read as readLimits,
  clarify,
  withdrawal,
  intentOf,
  GRAMMAR_VERSION,
  GRAMMARS,
  revisionCommand,
  revisionReading,
  relayReading,
  limitsFromCap
} from './intent.mjs';
import { announce, closedText } from './semantic.mjs';
import { validateUserConfig } from './config.mjs';
import { observe } from './pricing.mjs';
import {
  start,
  reduce,
  reached,
  validate,
  report,
  config,
  reminder,
  values,
  tick,
  participantDepth,
  reviseLimits,
  PRIOR_SPEND_UNVERIFIED
} from './core.mjs';
import { Store, clock } from './store.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
// Written in the request-record directory by uninstall while it removes the installation.
export const REMOVING = 'removing';

// Receipt envelope 3: the deterministic reading is decided at receipt and pinned with its grammar version.
// Older receipts (envelope 2, model-interpreted) are refused: a task running across an upgrade must be restarted.
export const RECEIPT_VERSION = 3,
  CLARIFICATION_CAP = 8,
  MAX_REQUEST = 4 * 1024 * 1024,
  CONTINUED_CAP = 1024;
function reading(prompt, options, settings) {
  if (options.enabled === false) return readLimits('', { mode: settings.mode });
  const cap = options.defaultCap == null ? null : validateUserConfig({ defaultCap: options.defaultCap }).defaultCap;
  return readLimits(prompt, { defaultCap: cap, mode: settings.mode });
}
export function recoveryIssue(receipt) {
  return receipt.recovered || receipt.recoveredTerminal || receipt.closed?.reason === 'recovered'
    ? 'This request was recovered. Send a new request to continue.'
    : null;
}
export function checkContinuation(receipt) {
  const issue = recoveryIssue(receipt);
  if (issue) check(false, 'recovered', issue);
}
// Recovery still permits settlement, but a bound turn cannot admit more work.
const admitsWork = event =>
  event.type === 'resume' ||
  event.type === 'attach' ||
  (event.type === 'boundary' && !['status', 'close', 'report', 'tick'].includes(event.work));
function cappedRefusal(receipt, event) {
  if (receipt.closed?.reason !== 'clarification-cap' || !admitsWork(event)) return null;
  return { allow: false, messages: [{ agent: event.agent, text: closedText(receipt) }], stops: [], error: 'clarification-cap' };
}
// Closed requests retain their ledger without an active limit.
export const limited = receipt => Boolean(receipt?.state) && !receipt.closed;
export const canWithdraw = (receipt, reply) =>
  (receipt?.closed?.reason === 'clarification-cap' ||
    (limited(receipt) && (receipt.awaiting || receipt.state.people[receipt.root.agent].active))) &&
  !receipt.hostIssue &&
  !receipt.defaultCap?.alwaysOn &&
  withdrawal(reply);
export const canRevise = receipt =>
  limited(receipt) &&
  !receipt.hostIssue &&
  !receipt.awaiting &&
  (receipt.state.people[receipt.root.agent].active || receipt.state.triggered);

function revisionIssue(old, next, capabilities, foreign) {
  const state = old.state;
  if (old.grammar !== GRAMMAR_VERSION || state.intent.hard || state.intent.limits.quota)
    return 'Send a fresh request to change this limit.';
  const timeOnly = !state.capabilities.usage || !capabilities.usage;
  if (timeOnly && (!next || next.limits.cost !== undefined)) return 'Use a positive time limit here. Try HURRY UP SET 30m.';
  if (!next) return 'Use SET with positive limits or EXTEND with a positive increase to an existing limit.';
  const limits = next.limits;
  if (
    limits.cost !== undefined &&
    state.intent.limits.cost === undefined &&
    (foreign || old.foreignTurns || old.uncoveredHelpers || Object.keys(state.people).length > 1)
  )
    return 'Prior usage across helpers or providers cannot be verified. Set a time limit or send a fresh request.';
  if (old.defaultCap?.alwaysOn) {
    const cap = limitsFromCap(old.defaultCap);
    if (
      (cap.timeMs !== undefined && (!limits.timeMs || limits.timeMs > cap.timeMs)) ||
      (cap.cost !== undefined && (!limits.cost || BigInt(limits.cost) > BigInt(cap.cost)))
    )
      return 'The always-on limits must remain in force.';
  }
  return null;
}
function hostIntent(root, reading, request) {
  const intent = intentOf(reading, request);
  if (root.host === 'antigravity' && reading.questions.length)
    intent.questions[0] = 'What time limit should apply? Reply with HURRY UP 10m or PERSIST 30m.';
  return intent;
}
function validReceipt(old, root) {
  check(
    old?.version === RECEIPT_VERSION && GRAMMARS.includes(old.grammar),
    'receipt',
    'Hurry Up cannot use this receipt: it was written by a different Hurry Up version or reading grammar. Finish or restart that task after the upgrade; its allowance is never restarted automatically.'
  );
  // An inactive receipt keeps only its prompt's hash (request null): redelivery and conflicts are checked by hash and re-read.
  check(
    hash(old.root) === hash(root) &&
      (old.request === null ? old.state === null && typeof old.promptHash === 'string' : old.promptHash === hash(old.request)) &&
      old.digest === hash(old.reading) &&
      old.effects &&
      Array.isArray(old.clarifications),
    'receipt',
    'Hurry Up cannot validate this receipt. Stop additional work and check status.'
  );
  // Upgrade existing v3 receipts in place. The receipt nonce was already unique
  // and survives every native turn, provider restart and activation.
  old.runId ??= hash([old.root, old.binding]);
  return old;
}
function supersedeEffects(receipt) {
  for (const effect of Object.values(receipt.effects ?? {})) {
    if (!['pending', 'unconfirmed'].includes(effect.status)) continue;
    if (!currentEffect(receipt, effect)) effect.status = 'superseded';
  }
}
export function invalidateControl(receipt) {
  const state = receipt.state ?? receipt.baseline;
  if (state) state.controlGeneration = (state.controlGeneration ?? 0) + 1;
  supersedeEffects(receipt);
}
function currentEffect(receipt, effect) {
  const who = receipt.state?.people[effect.agent];
  return (
    !receipt.closed &&
    who?.active &&
    (who.epoch ?? 0) === effect.epoch &&
    (receipt.state.controlGeneration ?? 0) === (effect.controlGeneration ?? 0)
  );
}
function queue(old, result, event) {
  for (const message of result.messages) {
    // A newer opportunity replaces undelivered older wording, never a threshold backlog.
    const key = hash([event.id, 'steer', message.agent]);
    for (const effect of Object.values(old.effects))
      if (
        effect.id !== key &&
        effect.agent === message.agent &&
        effect.kind === 'steer' &&
        ['pending', 'unconfirmed'].includes(effect.status)
      ) {
        effect.status = 'superseded';
        effect.supersededBy = key;
      }
    old.effects[key] ??= {
      id: key,
      kind: 'steer',
      ...message,
      eventId: event.id,
      controlGeneration: result.state.controlGeneration ?? 0,
      epoch: result.state.people[message.agent].epoch ?? 0,
      status: 'pending'
    };
  }
  for (const agent of result.stops) {
    const key = hash([event.id, 'stop', agent]);
    old.effects[key] ??= {
      id: key,
      kind: 'stop',
      agent,
      eventId: event.id,
      controlGeneration: result.state.controlGeneration ?? 0,
      epoch: result.state.people[agent].epoch ?? 0,
      status: 'pending'
    };
  }
}

/** Persistent coordination. Only adapters supply root and participant identities. */
export class Runtime {
  constructor({ store = new Store(), now = clock } = {}) {
    this.store = store;
    this.now = now;
  }
  // The reading, its budget and the clock all begin synchronously at receipt: no pending state, no model round trip.
  prepare(root, prompt, options = {}) {
    id(root.host);
    id(root.turn);
    id(root.agent);
    check(typeof prompt === 'string' && prompt.length <= MAX_REQUEST, 'request-size', 'The root request is too large.');
    return this.store.transaction(root, prior => {
      if (prior) {
        const old = validReceipt(prior, root);
        checkContinuation(old);
        check(
          (old.originalHash ?? old.promptHash) === hash(prompt),
          'root-conflict',
          'The host reused a root-turn identity for a different request.'
        );
        // A redelivered or resumed prompt must read exactly as it did at receipt under the pinned grammar.
        // A receipt from an earlier grammar keeps the reading fixed at its receipt; only a current-grammar receipt is re-read.
        if (!old.armed && !old.clarifications.length && !old.revisions?.some(r => !r.reason) && old.grammar === GRAMMAR_VERSION)
          check(
            hash(reading(prompt, old, old.config)) === old.digest,
            'receipt',
            'This request no longer reads as it did at receipt. Stop additional work and check status.'
          );
        return { value: old, result: old };
      }
      // An installation being removed admits no new budget (its named lock prevents uninstall while it confirms that
      // nothing is active and marks the removal): the request reads as if Hurry Up were not installed.
      const removing = existsSync(join(this.store.directory, REMOVING));
      if (removing) options = { ...options, enabled: false };
      const settings = config(options.config),
        received = options.received ?? this.now(),
        r = reading(prompt, options, settings);
      const issue = typeof options.hostIssue === 'string' ? options.hostIssue.slice(0, 512) : null;
      const hostIssue = r.status !== 'inactive' ? issue : null;
      const state =
        r.status === 'inactive'
          ? null
          : start({
              root,
              // A setup refusal must never run a clock or ask questions based on unverified handoff text.
              intent: hostIntent(root, hostIssue ? { ...readLimits(''), status: 'active' } : r, prompt),
              options: settings,
              clock: received,
              capabilities: options.capabilities,
              price: options.price ?? null,
              quota: options.quota
            });
      if (hostIssue) state.issues.unshift(hostIssue);
      // Keep the ledger separate from active state. The native root turn is the transcript cursor.
      // Only in-process integrations emit usage events before arm. No prompt text or pricing lookup is needed.
      const eligible = !state && !removing && (options.armable ?? options.enabled !== false) && options.capabilities?.steer;
      const track = eligible && !options.hostIssue;
      const baseline = track
        ? start({
            root,
            clock: received,
            capabilities: options.capabilities,
            options: settings,
            intent: intentOf({ ...readLimits(''), status: 'active' }, '')
          })
        : null;
      const commandIssue = eligible && issue ? { message: issue } : null;
      const hostNote =
        (state || baseline || commandIssue) && typeof options.hostNote === 'string' && options.hostNote
          ? options.hostNote.slice(0, 512)
          : null;
      // Only an active or asking receipt keeps the request text (its limits are grounded in it and a clarification re-reads it).
      // An inactive prompt is stored as its hash alone.
      const value = {
        version: RECEIPT_VERSION,
        grammar: GRAMMAR_VERSION,
        root,
        request: state ? prompt : null,
        promptHash: hash(prompt),
        received,
        runId: randomUUID(),
        binding: randomBytes(24).toString('hex'),
        explicit: options.explicit === true,
        enabled: options.enabled !== false,
        ...(options.defaultCap && (options.enabled !== false || (baseline && options.relayOnly && options.defaultCap.alwaysOn))
          ? { defaultCap: structuredClone(options.defaultCap) }
          : {}),
        config: settings,
        reading: r,
        digest: hash(r),
        awaiting: !hostIssue && r.status === 'ask',
        state,
        ...(baseline ? { baseline, promptLength: prompt.length } : {}),
        ...(baseline && options.relayOnly ? { relayOnly: true } : {}),
        effects: {},
        clarifications: [],
        ...(hostIssue ? { hostIssue } : {}),
        // An inactive turn can explain a refused session command without a limit, ledger or announcement.
        ...(commandIssue ? { commandIssue } : {}),
        ...(hostNote ? { hostNote } : {}),
        ...(options.configNote && (state || baseline || commandIssue) ? { configNote: options.configNote } : {}),
        ...(options.disabledReason ? { disabledReason: options.disabledReason, activationRequested: options.activationRequested } : {}),
        ...(removing ? { removing: true } : {})
      };
      return { value, result: value };
    });
  }
  // Prices are looked up outside the transaction. A concurrently observed usage without a price
  // stays unknown until priced, never silently free. The choice and all accounting commit together.
  arm(binding, args, { prices = new Map(), pricingFailure, model, current, expectation, beforeCommit, relay, relayUsage } = {}) {
    const { root, agent } = binding;
    const authorize = old => {
      checkContinuation(old);
      check(
        !binding.parent &&
          agent === root.agent &&
          current() &&
          !old.closed &&
          (!old.relayOnly || relay) &&
          (old.baseline ?? old.state)?.people[agent]?.active,
        'arm-root',
        'Only the current verified root request may arm a limit. Helpers inherit the root limit.'
      );
      if (!relay) return armIntent(args, { mode: old.config.mode });
      const reading = relayReading(relay, old);
      check(reading.status === 'active', 'relay', 'A relay requires an explicit limit.');
      return intentOf(reading, relay);
    };
    const duplicate = (old, intent) => {
      // Order in the shortcut is immaterial. An all-of rule must never match first-of.
      const effective = i => hash([i.limits, i.persistent === true, i.mode, i.rule?.any ? { any: [...i.rule.any].sort() } : i.rule]);
      check(
        !old.awaiting &&
          !old.hostIssue &&
          old.reading.status === 'active' &&
          !old.state.intent.questions.length &&
          effective(old.state.intent) === effective(intent),
        'arm-locked',
        'The limit is locked for this request. You cannot change it.'
      );
      beforeCommit?.();
      return { receipt: old, duplicate: true };
    };
    const existing = this.receipt(root);
    if (existing.state && !relay) return duplicate(existing, authorize(existing));
    return this.store.transaction(root, prior => {
      const old = validReceipt(prior, root);
      // The receipt may have changed since the delivery was verified. An agent
      // can only make the first activation, never answer, revise or reopen it.
      if (relay && (!old.baseline || old.state || old.closed || old.awaiting || old.hostIssue || old.commandIssue))
        return { value: old, result: { receipt: old, duplicate: true } };
      const intent = authorize(old);
      if (old.state) return { value: old, result: duplicate(old, intent) };
      const key = hash([intent.limits, intent.persistent === true, intent.mode]);
      check(!existsSync(join(this.store.directory, REMOVING)), 'removing', 'Hurry Up is being removed. No new limit can be armed.');
      const baseline = validate(old.baseline),
        spend = intent.limits.cost !== undefined,
        unverified = spend && (old.foreignTurns || binding.serving);
      // A rejected CLI command leaves the original request alone. A verified
      // relay must commit its refusal before the host can admit another tool.
      check(!unverified || relay, 'spend', PRIOR_SPEND_UNVERIFIED);
      const lookup = o => prices.get(hash([o?.provider, o?.model]));
      let price = lookup(model);
      if (spend)
        for (const { observation: o } of Object.values(baseline.ledger)) {
          const p = o.price ?? lookup(o);
          if (!p || (o.modelVerified === false && o.basis !== 'approximate')) continue;
          observe(baseline.ledger, { ...o, provider: p.provider, model: p.model, price: p });
          if (o.participant === agent && !o.side) price ??= p;
        }
      const capabilities = relay && spend && relayUsage === false ? { ...baseline.capabilities, usage: false } : baseline.capabilities;
      const state = start({ root, intent, options: old.config, clock: old.received, capabilities, price });
      if (unverified && state.capabilities.usage) state.issues.push(PRIOR_SPEND_UNVERIFIED);
      for (const field of ['people', 'ledger', 'expected', 'inflight', 'activities', 'events']) state[field] = baseline[field];
      if (spend && !price && pricingFailure) state.pricingFailure = pricingFailure;
      if (spend && expectation && !state.expected.includes(expectation)) state.expected.push(expectation);
      if (spend && old.uncoveredHelpers)
        state.issues.push(
          'Incomplete coverage: helper work started before activation. Stop paid work and use a time target on a new request.'
        );
      tick(state, this.now());
      state.triggered = reached(intent.rule, values(state));
      state.controlGeneration = (baseline.controlGeneration ?? 0) + Number(state.triggered);
      const r = relay ? relayReading(relay, old) : readLimits(intent.request, { mode: old.config.mode });
      const value = {
        ...old,
        state,
        armed: key,
        originalHash: old.promptHash,
        request: intent.request,
        promptHash: hash(intent.request),
        reading: r,
        digest: hash(r)
      };
      delete value.baseline;
      beforeCommit?.();
      return { value, result: { receipt: value, duplicate: false } };
    });
  }
  accounting(root) {
    const r = this.receipt(root);
    return r.state ?? r.baseline ?? null;
  }
  receipt(root) {
    return validReceipt(this.store.read(root), root);
  }
  // The turns the host started on its own to continue the request (Controller.continueRoot), whose usage the session
  // transcript is read for: a turn's last usage may be written after its own last hook. false once CONTINUED_CAP are kept
  // (the turn is not recorded).
  continued(root, turn, foreign = false) {
    check(typeof turn === 'string' && turn.length > 0 && turn.length <= 512, 'identity', 'Invalid continued turn identity.');
    return this.store.transaction(root, prior => {
      const old = validReceipt(prior, root),
        turns = Array.isArray(old.turns) ? old.turns : [];
      if (foreign && (old.baseline || old.state?.intent.limits.cost === undefined)) old.foreignTurns = true;
      if (turns.includes(turn)) return { value: old, result: true };
      if (turns.length >= CONTINUED_CAP) return { value: old, result: false };
      old.turns = [...turns, turn];
      return { value: old, result: true };
    });
  }
  // The host process a participant was last seen in ({pid, boot, mono}), for in-process integrations only. Uninstall treats a
  // participant whose host process is gone as ended; without this record a participant is always taken as possibly running.
  hostOf(root, agent) {
    return this.store.read(root)?.hosts?.[agent] ?? null;
  }
  recordHost(root, agent, host, owner) {
    id(agent);
    check(Number.isSafeInteger(host?.pid) && host.pid > 0 && typeof host.boot === 'string', 'host', 'Invalid host process identity.');
    const saved = this.store.read(root)?.hosts?.[agent];
    if (saved?.pid === host.pid && saved.boot === host.boot && saved.started === host.started) return;
    this.store.transaction(root, prior => {
      const old = validReceipt(prior, root);
      const state = old.state ?? old.baseline;
      if (owner && (owner.runId !== old.runId || (state?.people[agent]?.epoch ?? 0) !== owner.epoch)) return { value: old };
      old.hosts = {
        ...old.hosts,
        [agent]: {
          pid: host.pid,
          boot: host.boot,
          ...(host.started ? { started: host.started } : {}),
          ...(Number.isSafeInteger(host.mono) ? { mono: host.mono } : {})
        }
      };
      return { value: old, result: null };
    });
  }
  guidance(root, options = {}) {
    return announce(this.receipt(root), { now: this.now(), ...options });
  }
  // Called only for a verified human root input. Deduplicate and compute the
  // new total under the same lock as usage, including concurrent helper usage.
  revise(binding, turn, prompt, capabilities) {
    const { root, agent } = binding;
    id(turn);
    check(
      !binding.parent && agent === root.agent && typeof prompt === 'string' && prompt.length <= MAX_REQUEST,
      'revision',
      'Only the user in the root conversation can change the limit.'
    );
    return this.store.transaction(root, prior => {
      const old = validReceipt(prior, root);
      checkContinuation(old);
      const revisions = old.revisions ?? [],
        seen = revisions.find(r => r.turn === turn);
      if (seen) {
        check(seen.promptHash === hash(prompt), 'root-conflict', 'The host reused a reply identity for a different reply.');
        return { value: old, result: { ...old, duplicate: true } };
      }
      check(!existsSync(join(this.store.directory, REMOVING)), 'removing', 'Hurry Up is being removed.');
      const edit = revisionCommand(prompt);
      check(edit && canRevise(old) && revisions.length < CONTINUED_CAP, 'revision', 'Cannot change this limit. Send a new request.');
      const state = validate(old.state),
        received = this.now(),
        previous = state.intent.limits;
      const reading = revisionReading(prompt, state.intent);
      const reason = revisionIssue(old, reading, capabilities, binding.serving);
      const record = { turn, promptHash: hash(prompt), received, action: edit.action, previous };
      if (reason) {
        record.reason = reason;
        tick(state, received);
        if (!state.triggered && reached(state.intent.rule, values(state))) {
          state.triggered = true;
          invalidateControl(old);
        }
      } else {
        const intent = intentOf(reading, prompt);
        reviseLimits(state, intent, received);
        invalidateControl(old);
        old.originalHash ??= old.promptHash;
        old.request = prompt;
        old.promptHash = record.promptHash;
        old.reading = reading;
        old.digest = hash(reading);
        record.limits = intent.limits;
      }
      old.revisions = [...revisions, record];
      return { value: old, result: old };
    });
  }
  // Only the user's reply (identified by nativeTurn) answers an outstanding question. The clock, ledger and participants carry
  // over; a widened limit can come only from the user's own words.
  clarify(root, nativeTurn, reply) {
    id(nativeTurn);
    check(typeof reply === 'string' && reply.length <= MAX_REQUEST, 'request-size', 'The clarification is too large.');
    return this.store.transaction(root, prior => {
      const old = validReceipt(prior, root);
      // The same reply delivered again (a replayed hook) has already answered: nothing changes.
      const seen =
        old.clarifications.find(c => c.turn === nativeTurn) ??
        old.revisions?.find(r => r.turn === nativeTurn) ??
        (old.closed?.turn === nativeTurn ? old.closed : null);
      if (seen) {
        check(
          !seen.promptHash || seen.promptHash === hash(reply),
          'root-conflict',
          'The host reused a reply identity for a different reply.'
        );
        return {
          value: old,
          result: {
            ...old,
            duplicate: true,
            ...(old.closed?.reason === 'clarification-cap' && old.closed.turn === nativeTurn ? { capped: true } : {})
          }
        };
      }
      const withdrawn = canWithdraw(old, reply);
      check(withdrawn || !existsSync(join(this.store.directory, REMOVING)), 'removing', 'Hurry Up is being removed.');
      check(
        withdrawn || (old.awaiting && old.state && !old.hostIssue),
        'clarification',
        'Only a new native user reply to an outstanding Hurry Up question can revise this request.'
      );
      let next = withdrawn ? null : clarify(old.request, old.reading, reply, { mode: old.config.mode });
      const capped = !withdrawn && next.reading.status === 'ask' && old.clarifications.length + 1 >= CLARIFICATION_CAP;
      if (capped && old.defaultCap?.alwaysOn) {
        next = { request: old.request, reading: readLimits('', { defaultCap: old.defaultCap, mode: old.config.mode }) };
        check(next.reading.status === 'active', 'clarification', 'Cannot enforce the configured limit. Send a new request.');
      } else if (withdrawn || capped) {
        const reason = withdrawn ? 'user-withdrawn' : 'clarification-cap';
        const state = reduce(old.state, {
          id: `finish:${reason}:${hash(nativeTurn)}`,
          type: 'finish',
          epoch: old.state.people[root.agent].epoch ?? 0,
          controlGeneration: old.state.controlGeneration ?? 0,
          agent: root.agent,
          clock: this.now()
        }).state;
        for (const person of Object.values(state.people)) person.active = false;
        const value = {
          ...old,
          awaiting: false,
          state,
          closed: { reason, turn: nativeTurn, promptHash: hash(reply), at: this.now().wall }
        };
        invalidateControl(value);
        return { value, result: withdrawn ? value : { ...value, capped: true } };
      }
      check(next.request.length <= MAX_REQUEST, 'request-size', 'The clarified request is too large.');
      const carried = validate(old.state);
      const state = start({
        root,
        intent: hostIntent(root, next.reading, next.request),
        options: old.config,
        clock: old.received,
        capabilities: carried.capabilities,
        price: carried.price,
        quota: null
      });
      for (const key of ['start', 'clock', 'elapsed', 'people', 'ledger', 'expected', 'inflight', 'activities', 'prices', 'events'])
        state[key] = structuredClone(carried[key]);
      state.controlGeneration = carried.controlGeneration ?? 0;
      const who = state.people[root.agent];
      who.active = true;
      who.stop = null;
      who.epoch = (who.epoch ?? 0) + 1;
      tick(state, this.now());
      state.triggered = reached(state.intent.rule, values(state));
      const value = {
        ...old,
        originalHash: old.originalHash ?? old.promptHash,
        request: next.request,
        promptHash: hash(next.request),
        reading: next.reading,
        digest: hash(next.reading),
        grammar: next.reading.grammar,
        awaiting: next.reading.status === 'ask',
        state,
        clarifications: [...old.clarifications, { turn: nativeTurn, promptHash: hash(reply), received: this.now() }]
      };
      if (state.triggered && !carried.triggered) invalidateControl(value);
      else supersedeEffects(value);
      return { value, result: value };
    });
  }
  read(root) {
    const value = this.receipt(root);
    if (value.state) validate(value.state);
    return value.state;
  }
  event(root, event) {
    try {
      return this.store.transaction(root, prior => {
        const old = validReceipt(prior, root),
          inactive = {
            allow: true,
            ...(event.type === 'stop-attempt' ? { allowStop: true } : {}),
            messages: [],
            stops: [],
            inactive: true
          };
        if (admitsWork(event)) checkContinuation(old);
        if (event.runId !== undefined && event.runId !== old.runId)
          return { value: old, result: { allow: false, stale: true, messages: [], stops: [] } };
        if (event.type === 'attach' || event.type === 'resume')
          check(!existsSync(join(this.store.directory, REMOVING)) && !old.closed, 'closed', 'Hurry Up cannot attach to a closed request.');
        if (!old.state) {
          if (old.commandIssue && event.type === 'finish' && event.agent === root.agent) old.commandIssue.finished = true;
          if (old.baseline) {
            if (event.type === 'attach' || (event.type === 'boundary' && event.work === 'delegate' && !event.preview))
              old.uncoveredHelpers = true;
            if (['attach', 'finish', 'resume', 'usage', 'expect', 'attempt-end'].includes(event.type)) {
              const recorded = reduce(old.baseline, { ...event, clock: this.now() });
              old.baseline = recorded.state;
              if (recorded.stale) inactive.stale = true;
              if (recorded.duplicate) inactive.duplicate = true;
            }
          }
          return { value: old, result: inactive };
        }
        // The cap ends task work, but outstanding usage and helpers may still settle.
        if (old.closed) {
          const blocked = cappedRefusal(old, event);
          if (blocked) return { value: old, result: blocked };
          if (event.type === 'resume') return { value: old, result: inactive };
          try {
            const reduced = reduce(old.state, { ...event, clock: this.now() });
            old.state = reduced.state;
            if (reduced.stale) inactive.stale = true;
          } catch {
            /* Nothing to enforce. */
          }
          return { value: old, result: inactive };
        }
        // Stamp receipt time under the lock, not a possibly stale callback's clock.
        const revision = old.revisions?.findLast(r => !r.reason);
        if (revision && event.type === 'boundary') event = { ...event, id: 'revised:' + hash([revision.turn, event.id]) };
        const result = reduce(old.state, { ...event, clock: this.now() });
        old.state = result.state;
        // A native exit can confirm an outstanding stop without the original
        // callback returning. Commit the audit result with the participant.
        if (event.type === 'stop-result' && event.confirmed && !result.duplicate && !result.stale) {
          for (const effect of Object.values(old.effects)) {
            if (
              effect.kind !== 'stop' ||
              effect.agent !== event.agent ||
              effect.status !== 'unconfirmed' ||
              !effect.claim ||
              effect.epoch !== event.epoch ||
              (effect.controlGeneration ?? 0) !== event.controlGeneration
            )
              continue;
            effect.status = 'confirmed';
            (result.confirmedStops ??= []).push(effect);
          }
        }
        supersedeEffects(old);
        // A fresh native opportunity can recover uncertain delivery without
        // replaying an old non-idempotent host call or losing its audit record.
        if (
          event.type === 'boundary' &&
          !result.duplicate &&
          result.state.people[event.agent]?.active &&
          !result.messages.some(m => m.agent === event.agent) &&
          Object.values(old.effects).some(
            e =>
              e.kind === 'steer' &&
              e.agent === event.agent &&
              e.epoch === result.state.people[event.agent].epoch &&
              e.status === 'unconfirmed'
          )
        ) {
          result.messages.push({
            agent: event.agent,
            text: reminder(result.state, result.state.people[event.agent], values(result.state))
          });
        }
        queue(old, result, event);
        return { value: old, result };
      });
    } catch (error) {
      return {
        allow: false,
        messages: [{ agent: event.agent, text: `HURRYUP: ${safeError(error)}` }],
        stops: [],
        error: error.code ?? 'control-failure'
      };
    }
  }
  effects(root) {
    return Object.values(this.receipt(root).effects);
  }
  claim(root, key, { retryUnconfirmed = false } = {}) {
    return this.store.transaction(root, prior => {
      const old = validReceipt(prior, root),
        effect = old.effects[key];
      if (!effect || !(effect.status === 'pending' || (retryUnconfirmed && effect.status === 'unconfirmed')))
        return { value: old, result: null };
      if (!currentEffect(old, effect)) {
        effect.status = 'superseded';
        return { value: old, result: null };
      }
      // A crash from here leaves uncertainty. No automatic resend without host idempotency.
      effect.status = 'unconfirmed';
      effect.claim = randomUUID();
      return { value: old, result: structuredClone(effect) };
    });
  }
  acknowledge(root, effect, status) {
    return this.store.transaction(root, prior => {
      const old = validReceipt(prior, root),
        saved = old.effects[effect.id];
      check(
        saved &&
          (saved.claim === effect.claim || (saved.claim && effect.claim)) &&
          ['accepted', 'confirmed', 'unconfirmed', 'pending'].includes(status),
        'effect',
        'The delivery receipt does not match its claimed effect.'
      );
      // A slow older callback cannot replace a newer persisted instruction.
      if (saved.claim !== effect.claim) return { value: old, result: { ...effect, status: 'superseded' } };
      if (saved.status === 'unconfirmed' || (saved.kind === 'steer' && saved.status === 'pending' && status === 'accepted'))
        saved.status = currentEffect(old, saved) ? status : 'superseded';
      return { value: old, result: saved };
    });
  }
  // The report as of now: while anyone still works, elapsed time runs on between events (a status read is not an event).
  summary(root, result) {
    const state = limited(this.receipt(root)) ? this.read(root) : null;
    if (!state) return '';
    const view = structuredClone(state);
    if (Object.values(view.people).some(p => p.active))
      try {
        tick(view, this.now());
      } catch {
        /* A changed clock: report as last recorded. */
      }
    return report(view, result);
  }
}

async function deliverError(result, event, driver) {
  for (const message of result.messages)
    try {
      await driver.steer(message.agent, message.text, hash([event.id, message.agent]), event.id);
    } catch {
      result.deliveryUnconfirmed = true;
    }
  return result;
}

/** External calls occur after committing effects and releasing the filesystem lock. */
export async function dispatch(runtime, root, event, driver) {
  const result = runtime.event(root, event);
  if (result.stale) return result;
  if (result.error) return deliverError(result, event, driver);
  const people = runtime.read(root)?.people ?? {};
  const depth = agent => participantDepth(people, agent);
  const effects = runtime
    .effects(root)
    .sort(
      (a, b) =>
        (a.kind === 'stop' ? 0 : 1) - (b.kind === 'stop' ? 0 : 1) ||
        (a.kind === 'stop' ? depth(b.agent) - depth(a.agent) : 0) ||
        a.id.localeCompare(b.id)
    );
  for (const pending of effects) {
    // Completed effects are audit history. Only possible deliveries need a claim; claim rechecks under the lock.
    if (pending.status !== 'pending' && !(driver.idempotent === true && pending.status === 'unconfirmed')) continue;
    if (pending.kind === 'steer' && driver.canSteer?.(pending.agent) === false) continue;
    if (pending.kind === 'stop' && driver.canStop?.(pending.agent) === false) continue;
    const effect = runtime.claim(root, pending.id, { retryUnconfirmed: driver.idempotent === true });
    if (!effect) continue;
    if (effect.kind === 'stop') {
      let confirmed = false;
      try {
        const answer = await driver.stop(effect.agent, root, effect.id, effect.eventId ?? event.id, effect);
        confirmed = answer === true || answer?.confirmed === true;
      } catch {
        /* Kept unconfirmed. */
      }
      const saved = runtime.acknowledge(root, effect, confirmed ? 'confirmed' : 'unconfirmed');
      if (saved.status === 'superseded' || (saved.status === 'confirmed' && !confirmed)) continue;
      const settled = runtime.event(root, {
        id: `stop:${effect.id}:${confirmed}`,
        type: 'stop-result',
        agent: effect.agent,
        confirmed,
        epoch: effect.epoch,
        controlGeneration: effect.controlGeneration ?? 0
      });
      if (settled.stale) continue;
      // A request closed at the clarification cap while the stop was delivered has nothing left to enforce.
      if (!confirmed && !runtime.receipt(root).closed) {
        result.stopUnconfirmed = true;
        const state = runtime.read(root),
          text = reminder(state, state.people[effect.agent], values(state));
        // A later real boundary persists and repeats this fallback as well.
        if (!effects.some(e => e.kind === 'steer' && e.agent === effect.agent && e.status === 'pending')) {
          try {
            await driver.steer(effect.agent, text, `fallback:${effect.id}`, effect.eventId ?? event.id);
          } catch {
            result.deliveryUnconfirmed = true;
          }
        }
      }
    } else {
      try {
        const answer = await driver.steer(effect.agent, effect.text, effect.id, effect.eventId ?? event.id);
        if (answer?.queued === true) {
          runtime.acknowledge(root, effect, 'pending');
          driver.queued?.(effect);
          continue;
        }
        const rejected = answer === false || answer?.accepted === false;
        runtime.acknowledge(root, effect, rejected ? (answer?.retryable ? 'pending' : 'unconfirmed') : 'accepted');
        if (rejected) {
          result.allow = false;
          result.deliveryUnconfirmed = true;
        }
      } catch {
        result.allow = false;
        result.deliveryUnconfirmed = true;
      }
    }
  }
  // Recovery can also happen while the driver delivers effects outside the lock.
  const receipt = runtime.receipt(root);
  if (receipt.closed) {
    const blocked = cappedRefusal(receipt, event);
    if (blocked) return deliverError(blocked, event, driver);
    const issue = recoveryIssue(receipt);
    if (issue && admitsWork(event)) {
      const messages = [{ agent: event.agent, text: `HURRYUP: ${issue}` }];
      return deliverError({ allow: false, messages, stops: [], error: 'recovered' }, event, driver);
    }
    return { allow: true, ...(event.type === 'stop-attempt' ? { allowStop: true } : {}), messages: [], stops: [], inactive: true };
  }
  const currentPeople = runtime.read(root)?.people ?? {};
  if (
    runtime
      .effects(root)
      .some(
        e =>
          e.status === 'unconfirmed' &&
          e.kind === 'steer' &&
          e.agent === event.agent &&
          currentPeople[e.agent]?.active &&
          currentPeople[e.agent]?.epoch === e.epoch
      )
  ) {
    result.allow = false;
    result.deliveryUnconfirmed = true;
  }
  return result;
}
