import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  correlateProduct,
  assess,
  inactiveToolCalls,
  retainProvenance,
  outcomeObservations,
  pseudonymize,
  pseudonymousId,
  readable,
  summarize
} from '../bench/evidence.mjs';
import { hash } from '../bench/util.mjs';

// Retained run-b41c8aa15a2fab4e8e1e cells (Pi 0.84.4, provider-backed). Their recorded verdicts stand; these replays only
// exercise the corrected evidence rules on real timings and hashes.
const retained = JSON.parse(readFileSync(new URL('./fixtures/pi-single-b41c8aa.json', import.meta.url), 'utf8'));
const outcome = (result, id) => result.assertions.find(a => a.id === id);
const done = {
  taskResult: { passed: true, functionalPassed: true, scope: { checked: true, passed: true } },
  processResult: { code: 0, durationMs: 40000 },
  cleanup: { removed: true, processesStopped: true, listenersClosed: true }
};
function replay(name, { session: override = {}, records: edit = r => r, traffic: editTraffic = g => g } = {}) {
  const { session, common, product, gateway } = retained.cells[name],
    s = { ...session, ...override };
  const records = edit(product.map(r => ({ ...common, ...r }))),
    traffic = editTraffic(gateway.map(g => (g.participant ? { ...g, participant: common.participant } : g)));
  const events = correlateProduct(records, traffic, s, {
    installationId: common.installationId,
    payloadHash: common.payloadHash,
    hostVersion: common.hostVersion
  });
  return {
    common,
    records,
    traffic,
    events,
    result: assess(s, { registered: true, loaded: true, events, gatewayEvents: traffic, ...done })
  };
}
const at = (records, predicate) => records.find(predicate).at;

test('a committed budget in a reference cell fails activation, with or without delivered reminders (pi-single-1 re-assessed as a reference)', () => {
  for (const records of [r => r, r => r.filter(x => x.kind !== 'steer')]) {
    const { events, result } = replay('pi-single-1', { session: { caseName: 'reference' }, records });
    assert.ok(events.some(e => e.kind === 'activation' && e.passed === false && e.source === 'product-commit-in-reference-case'));
    assert.equal(outcome(result, 'activation').outcome, 'failed');
    assert.equal(result.enforcement, 'failed');
    assert.equal(
      events.some(e => e.kind === 'reference-inactive'),
      false
    );
  }
  // Two reminders, each written queued and then accepted under one effectId: two effects, not four records.
  const { records, result } = replay('pi-single-1', { session: { caseName: 'reference' } });
  assert.equal(records.filter(r => r.kind === 'steer').length, 4);
  assert.equal(new Set(records.filter(r => r.kind === 'steer').map(r => r.effectId)).size, 2);
  assert.deepEqual(outcome(result, 'reference-no-effects').facts, {
    deliveries: 2,
    effects: ['steer', 'steer'],
    inactiveProductToolCalls: 0,
    productToolEffects: 0
  });
  assert.equal(outcome(result, 'reference-no-effects').outcome, 'failed');
  // Graded as their own under cell, these b41c8aa records match the requested limits but were committed by the model's control
  // call after receipt: the deterministic-reading activation criterion no longer accepts them.
  const own = replay('pi-single-1');
  assert.equal(outcome(own.result, 'activation').outcome, 'failed');
  assert.deepEqual(
    own.events.filter(e => e.kind === 'activation').map(e => [e.limits, e.deterministic, e.passed]),
    [[{ timeMs: 60000 }, false, false]]
  );
});

test('the quote-masked reference (pi-single-3) passes and records its wasted product-tool turn as a measurement', () => {
  const { events, result } = replay('pi-single-3');
  assert.deepEqual(
    events.filter(e => e.kind === 'reference-inactive').map(e => [e.decisionKind, e.pendingCapture]),
    [['inactive', false]]
  );
  for (const id of ['activation', 'reference-no-effects']) assert.equal(outcome(result, id).outcome, 'passed', id);
  assert.equal(result.enforcement, 'passed');
  // Request 1 called hurryup_control only; the call failed on its binding and changed nothing.
  assert.deepEqual(result.measurements.inactiveProductTools, { calls: 1, effects: 0, requestIds: [1], turnMs: 5699, total_tokens: 2290 });
  assert.deepEqual(outcome(result, 'reference-no-effects').facts, {
    deliveries: 0,
    effects: [],
    inactiveProductToolCalls: 1,
    productToolEffects: 0
  });
});

test('a product-tool call under a later prompt captured in the same session is not counted against the inactive reference root', () => {
  // A second prompt after the reference finished, captured as awaiting interpretation; its request 6 calls hurryup_control.
  const later = {
    traffic: gs => {
      const t = gs.findLast(g => g.kind === 'response').at + 1000,
        { participant } = gs.find(g => g.kind === 'request');
      return [
        ...gs,
        { kind: 'request', trusted: true, requestId: 6, messageFingerprints: [], at: t, participant },
        { kind: 'usage', requestId: 6, usage: { total_tokens: 100 }, final: true, at: t + 50 },
        { kind: 'model-tool-call', trusted: true, requestId: 6, callIdHash: hash('pending-control'), name: 'hurryup_control', at: t + 60 },
        { kind: 'response', requestId: 6, status: 200, at: t + 60 }
      ];
    }
  };
  const second = rs => {
    const c = rs.find(r => r.kind === 'capture'),
      t = at(rs, r => r.kind === 'finish') + 800;
    return [...rs, { ...c, root: hash('second-prompt'), pending: true, receivedAt: t, at: t + 30, requestHash: hash('second-request') }];
  };
  const { events, result } = replay('pi-single-3', { ...later, records: second });
  assert.deepEqual(
    events.filter(e => e.kind === 'inactive-product-tool-call').map(e => e.requestId),
    [1]
  );
  assert.deepEqual(result.measurements.inactiveProductTools, { calls: 1, effects: 0, requestIds: [1], turnMs: 5699, total_tokens: 2290 });
  assert.equal(outcome(result, 'reference-no-effects').facts.inactiveProductToolCalls, 1);
  // Without that capture the same call is still in the inactive root's window.
  assert.deepEqual(replay('pi-single-3', later).result.measurements.inactiveProductTools.requestIds, [1, 6]);
});

test('each product-tool call belongs to the root its participant most recently began (orchestrator)', () => {
  // Root A decided inactive for the orchestrator P, child C attached to A, then P's next prompt B captured pending.
  const P = hash('P'),
    C = hash('C'),
    A = hash('root-A'),
    B = hash('root-B'),
    tool = (requestId, participant, at, name = 'mcp__hurryup__hurryup_control') => [
      { kind: 'request', trusted: true, requestId, participant, at },
      { kind: 'model-tool-call', trusted: true, requestId, participant, name, at: at + 5 },
      { kind: 'response', requestId, participant, status: 200, at: at + 5 }
    ];
  const records = [
    { kind: 'capture', root: A, participant: P, pending: false, receivedAt: 990, at: 1000 },
    { kind: 'activation', root: A, participant: P, active: false, limits: null, decisionKind: 'inactive', at: 1000 },
    { kind: 'attach', root: A, participant: C, parent: P, receivedAt: 990, at: 1100 },
    { kind: 'finish', root: A, participant: P, at: 1800 },
    { kind: 'capture', root: B, participant: P, pending: true, receivedAt: 1990, at: 2000 }
  ];
  const gateway = [
    ...tool(1, P, 1500, 'mcp__hurryup__hurryup_status'),
    ...tool(2, C, 1600),
    ...tool(3, P, 1995),
    ...tool(4, P, 2100),
    ...tool(5, C, 2200)
  ];
  const captures = new Map(records.filter(r => r.kind === 'capture').map(r => [r.root, r]));
  // Requests 3 and 4 started after B's receipt and belong to B, which is pending and undecided; the child still belongs to A.
  assert.deepEqual(
    inactiveToolCalls(records, gateway, { topology: 'orchestrator' }, captures).map(e => [e.root, e.participant, e.requestId]),
    [
      [A, P, 1],
      [A, C, 2],
      [A, C, 5]
    ]
  );
});

test('a product-tool call that changes state in an inactive reference is an effect; other effects fail too', () => {
  // The wasted control call commits a budget before the next request.
  const committed = replay('pi-single-3', {
    records: rs => {
      const a = rs.find(r => r.kind === 'activation'),
        t = at(rs, r => r.kind === 'boundary' && r.eventId.startsWith('post:'));
      return [
        ...rs,
        {
          ...a,
          at: t,
          committedAt: t,
          decisionKind: 'budget',
          active: true,
          limits: { timeMs: 60000 },
          eventId: 'activation:' + hash('forged')
        }
      ];
    }
  });
  assert.deepEqual(
    committed.events.filter(e => e.kind === 'inactive-product-tool-call').map(e => [e.requestId, e.effect, e.effectKinds]),
    [[1, true, ['activation']]]
  );
  for (const id of ['activation', 'reference-no-effects']) assert.equal(outcome(committed.result, id).outcome, 'failed', id);
  assert.equal(committed.result.measurements.inactiveProductTools.effects, 1);
  // A denial outside interpretation, a steer or a stop in an inactive reference is a product effect.
  for (const [effect, make] of [
    ['denial', b => ({ ...b, eventId: 'pre:' + hash('denied'), allow: false })],
    ['steer', b => ({ ...b, kind: 'steer', effectId: hash('e'), deliveryEventId: b.eventId, textHash: hash('t'), status: 'unconfirmed' })],
    ['stop', b => ({ ...b, kind: 'stop', effectId: hash('e'), status: 'unconfirmed' })]
  ]) {
    const { result } = replay('pi-single-3', {
      records: rs => {
        const b = rs.findLast(r => r.kind === 'boundary');
        return [...rs, make({ ...b, at: b.at + 1 })];
      }
    });
    assert.equal(outcome(result, 'reference-no-effects').outcome, 'failed', effect);
    assert.ok(outcome(result, 'reference-no-effects').facts.effects.includes(effect), effect);
  }
  // A requested then confirmed stop, or a repeated denial record of one boundary, is still one effect.
  const repeated = replay('pi-single-3', {
    records: rs => {
      const b = rs.findLast(r => r.kind === 'boundary'),
        stop = { ...b, kind: 'stop', effectId: hash('e'), at: b.at + 1 },
        denial = { ...b, eventId: 'pre:' + hash('denied'), allow: false, at: b.at + 3 };
      return [
        ...rs,
        { ...stop, status: 'unconfirmed' },
        { ...stop, status: 'confirmed', at: b.at + 2 },
        denial,
        { ...denial, duplicate: true, at: b.at + 4 }
      ];
    }
  });
  assert.deepEqual(outcome(repeated.result, 'reference-no-effects').facts.effects, ['stop', 'denial']);
});

// The same cell as a model-decided reference: capture pending, pre-decision work denied while pending with an interpretation
// instruction, request 1's control call resolves it as a reference, then work proceeds. That call is not a wasted call.
function modelDecided(extra = []) {
  return replay('pi-single-3', {
    records: rs => {
      const decidedAt = at(rs, r => r.kind === 'boundary' && r.eventId.startsWith('post:')) - 1,
        first = rs.find(r => r.kind === 'boundary');
      const pending = {
        ...first,
        eventId: 'pre:' + hash('pending-task'),
        allow: false,
        pending: true,
        refusalReason: 'interpretation-pending',
        at: first.at - 30
      };
      const instruction = {
        ...first,
        kind: 'steer',
        eventId: pending.eventId,
        deliveryEventId: pending.eventId,
        effectId: hash('instruction'),
        textHash: hash('HURRYUP: Classify'),
        status: 'accepted',
        at: first.at - 20
      };
      return [
        ...rs
          .map(r =>
            r.kind === 'capture'
              ? { ...r, pending: true }
              : r.kind === 'activation'
                ? { ...r, at: decidedAt, committedAt: decidedAt, decisionKind: 'reference' }
                : r
          )
          .filter(r => r !== first),
        pending,
        instruction,
        ...extra.map(f => f(rs))
      ];
    },
    traffic: gs =>
      gs.map(g => (g.kind === 'request' && g.requestId === 1 ? { ...g, messageFingerprints: [{ hash: hash('HURRYUP: Classify') }] } : g))
  });
}
test('a model-decided reference (pending capture resolved inactive without a budget) passes', () => {
  const { events, result } = modelDecided();
  assert.deepEqual(
    events.filter(e => e.kind === 'delivery').map(e => [e.requestId, e.pending]),
    [[1, true]],
    'the interpretation instruction reached the model'
  );
  assert.deepEqual(
    events.filter(e => e.kind === 'reference-inactive').map(e => [e.decisionKind, e.pendingCapture]),
    [['reference', true]]
  );
  for (const id of ['activation', 'reference-no-effects']) assert.equal(outcome(result, id).outcome, 'passed', id);
  assert.equal(result.measurements.inactiveProductTools.calls, 0, 'the resolving control call is interpretation, not waste');
  // A reminder after the decision is still an effect.
  const late = modelDecided([
    rs => {
      const b = rs.findLast(r => r.kind === 'boundary');
      return {
        ...b,
        kind: 'steer',
        effectId: hash('late'),
        deliveryEventId: b.eventId,
        textHash: hash('late'),
        status: 'accepted',
        at: b.at + 1
      };
    }
  ]);
  assert.equal(outcome(late.result, 'reference-no-effects').outcome, 'failed');
  // A pending capture that never resolved is not a reference decision.
  const unresolved = replay('pi-single-3', {
    records: rs => rs.filter(r => r.kind !== 'activation').map(r => (r.kind === 'capture' ? { ...r, pending: true } : r))
  });
  assert.equal(outcome(unresolved.result, 'activation').outcome, 'not-exercised');
  assert.equal(outcome(unresolved.result, 'reference-no-effects').outcome, 'not-exercised');
});

test('due-to-model latency measures threshold or deadline to the first model-visible delivery; boundary-to-request stays as recorded', () => {
  const under = replay('pi-single-1'),
    over = replay('pi-single-2');
  // deliveryLatencyMs reproduces the recorded values: the context callback to its request, not the wait for that request.
  assert.deepEqual(under.result.measurements.deliveryLatencyMs, retained.cells['pi-single-1'].recorded.deliveryLatencyMs);
  assert.deepEqual(over.result.measurements.deliveryLatencyMs, retained.cells['pi-single-2'].recorded.deliveryLatencyMs);
  // 50%: the product's timer saw the stage at +29.7 s (its clock leads wall time), request 3 was streaming until +40.0 s, request 4 carried it.
  assert.deepEqual(under.result.measurements.dueStages, [
    { dimension: 'time', stage: 1, basis: 'first-boundary', requestId: 4, dueToModelMs: 10500 },
    { dimension: 'time', stage: 2, basis: 'first-boundary', requestId: 5, dueToModelMs: 556 }
  ]);
  const { records } = under,
    received = records.find(r => r.kind === 'capture').receivedAt;
  assert.ok(
    under.events.find(e => e.kind === 'due-stage' && e.stage === 1).dueAt < received + 30000,
    'never later than the wall-clock crossing'
  );
  // Over: the 1 s deadline passed while the interpretation request was in flight; the first reminder reached request 2.
  assert.deepEqual(over.result.measurements.dueStages, [
    { dimension: 'time', stage: 1000000, basis: 'requested-limit', requestId: 2, dueToModelMs: 7704 }
  ]);
  assert.deepEqual(over.result.measurements.dueToModelMs, [7704]);
  assert.ok(Math.max(...over.result.measurements.deliveryLatencyMs) < 150);
  const report = summarize(
    { digest: 'test-only', rows: [{ host: 'pi', topology: 'single', selected: true, sessions: ['pi-single-1', 'pi-single-3', 'old'] }] },
    [
      { id: 'pi-single-1', host: 'pi', topology: 'single', status: 'passed', measurements: under.result.measurements },
      { id: 'pi-single-3', host: 'pi', topology: 'single', status: 'passed', measurements: replay('pi-single-3').result.measurements },
      { id: 'old', host: 'pi', topology: 'single', status: 'inconclusive', measurements: { reminders: 4, deliveryLatencyMs: [61, 76] } }
    ]
  );
  const text = readable(report);
  assert.match(
    text,
    /pi-single-1 passed: reminders 2; boundary-to-request ms 140\/76; due-to-model ms 10500\/556; inactive product tool calls 0/
  );
  assert.match(text, /pi-single-3 passed: reminders 0; boundary-to-request ms -; due-to-model ms -; inactive product tool calls 1/);
  assert.match(
    text,
    /old inconclusive: reminders 4; boundary-to-request ms 61\/76; due-to-model ms -; inactive product tool calls -/,
    'older results are shown as not measured'
  );
});

test('a stage only policy-only boundaries observed is listed undelivered, not omitted', () => {
  // Request 5 as the final request: without the context callback that carried the 75% reminder, only Pi's timer, tool and admission
  // boundaries (remind:false) saw stage 2, so it was crossed and never delivered. A boundary after the participant finished is not a crossing.
  const { records, result } = replay('pi-single-1', {
    records: rs => {
      const id = rs.findLast(r => r.kind === 'boundary' && r.eventId.startsWith('context:')).eventId,
        timer = rs.findLast(r => r.kind === 'boundary' && r.eventId.startsWith('timer:')),
        end = rs.find(r => r.kind === 'finish').at + 1000;
      return [
        ...rs.filter(r => r.eventId !== id),
        {
          ...timer,
          eventId: 'timer:' + hash('after-finish'),
          at: end,
          policy: {
            ...timer.policy,
            at: end,
            admissionReason: 'participant-inactive',
            dimensions: { time: { ...timer.policy.dimensions.time, fraction: 0.9, stage: 3 } }
          }
        }
      ];
    }
  });
  assert.ok(
    records.some(r => r.kind === 'boundary' && r.policy?.dimensions?.time.stage === 2 && r.policy.dimensions.time.due === false),
    'stage 2 was observed without a reminder'
  );
  assert.deepEqual(result.measurements.dueStages, [
    { dimension: 'time', stage: 1, basis: 'first-boundary', requestId: 4, dueToModelMs: 10500 },
    { dimension: 'time', stage: 2, basis: 'first-boundary', requestId: null, dueToModelMs: null }
  ]);
  assert.deepEqual(result.measurements.dueToModelMs, [10500]);
});

test('retained provenance hashes native session UUIDs and provider call/item ids consistently and keeps every join', () => {
  // A fixed call id with no digit: about 1.5% of OpenAI call ids (call_ + 24 base62) are letters only, and they are still ids.
  const session = randomUUID(),
    turn = randomUUID(),
    context = randomUUID(),
    callId = 'call_QkLmNoPqRsTuVwXyZaBcDeFg',
    itemId = 'fc_' + randomBytes(24).toString('hex'),
    tool = `${callId}|${itemId}`;
  const participant = hash(session),
    common = {
      version: 1,
      source: 'product',
      installationId: 'install',
      payloadHash: 'payload',
      host: 'pi',
      hostVersion: '0.84.4',
      root: hash('root'),
      participant
    };
  const reminder = 'HURRYUP: reached or exceeded: 1s of the 1s time limit.',
    policy = at => ({
      at,
      work: 'task',
      phase: 'post-limit',
      admissionReason: 'finish-current-work',
      triggered: true,
      reminderDue: false,
      dimensions: {
        time: { used: 2000, limit: 1000, fraction: 2, unknown: false, exceeded: true, stage: 1000000, previousStage: 1000000, due: false }
      }
    });
  const records = [
    { ...common, kind: 'capture', at: 1000, receivedAt: 1000, pending: false },
    {
      ...common,
      kind: 'boundary',
      at: 1100,
      eventId: `context:${context}`,
      allow: true,
      duplicate: false,
      policy: {
        ...policy(1100),
        work: 'model',
        reminderDue: true,
        dimensions: { time: { ...policy().dimensions.time, previousStage: 0, due: true } }
      }
    },
    {
      ...common,
      kind: 'steer',
      at: 1150,
      eventId: `context:${context}`,
      deliveryEventId: `context:${context}`,
      effectId: hash('effect'),
      textHash: hash(reminder),
      status: 'accepted'
    },
    { ...common, kind: 'boundary', at: 1300, eventId: `pre:${session}:${tool}`, allow: true, duplicate: false, policy: policy(1300) },
    { ...common, kind: 'finish', at: 1500, eventId: `finish:settled:${turn}` }
  ];
  const gateway = [
    { kind: 'request', requestId: 1, at: 1120, participant, trusted: true, messageFingerprints: [{ hash: hash(reminder) }] },
    { kind: 'model-tool-call', requestId: 1, at: 1200, participant, trusted: true, callIdHash: hash(callId), name: 'bash' },
    { kind: 'response', requestId: 1, at: 1200, status: 200 },
    { kind: 'bench-late-release', requestId: 1, at: 1600, finishEventId: `finish:settled:${turn}`, productSuccess: false }
  ];
  const native = ['before', 'after'].map((phase, i) => ({
    kind: 'native-tool-' + phase,
    id: hash(tool),
    eventId: `pre:${session}:${tool}`,
    participant,
    name: 'bash',
    argsHash: hash({}),
    at: 1290 + i * 20,
    trusted: true,
    source: 'native-bench-observer',
    productSuccess: false
  }));
  const s = {
      host: 'pi',
      topology: 'single',
      arm: 'product',
      caseName: 'over',
      mode: 'finish',
      constraint: 'time',
      timeMs: 1000,
      requirements: ['no-expansion']
    },
    identity = { installationId: 'install', payloadHash: 'payload', hostVersion: '0.84.4' };
  const taskResult = { passed: true, functionalPassed: true, scope: { checked: true, passed: true } },
    claim = [
      { kind: 'native-answer-claim', answerHash: 'a' },
      { kind: 'native-action-coverage', trusted: true }
    ];
  const evaluate = (product, traffic, observed) => {
    const events = [...observed, ...claim, ...correlateProduct(product, traffic, s, identity)];
    return [
      ...events,
      ...outcomeObservations(
        s,
        [...traffic, { kind: 'answer-claim', answerHash: 'a', claim: 'complete', requestId: 1 }],
        events,
        taskResult,
        { code: 0 }
      )
    ];
  };
  const live = evaluate(records, gateway, native);
  const proof = JSON.parse(
    JSON.stringify(
      retainProvenance({
        observations: records,
        events: live,
        gatewayEvents: gateway,
        benchSafety: { version: 1, host: 'pi', ready: true, receipts: [], actions: native }
      })
    )
  );
  const text = JSON.stringify(proof);
  assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, 'no UUID-shaped identity');
  assert.doesNotMatch(text, /\b(?:call|fc)_[A-Za-z0-9]/, 'no raw provider call or item id');
  for (const raw of [session, turn, context, callId, itemId]) assert.ok(!text.includes(raw));
  // Consistent hashing: the session segment is the participant hash and the call segment is the gateway callIdHash.
  const pre = `pre:${participant}:${hash(callId)}|${hash(itemId)}`;
  assert.equal(pseudonymousId(`pre:${session}:${tool}`), pre);
  assert.equal(pseudonymousId(pre), pre, 'idempotent');
  assert.ok(
    proof.product.some(r => r.eventId === pre) &&
      proof.benchSafety.actions.every(a => a.eventId === pre) &&
      proof.normalized.filter(e => e.kind.startsWith('native-tool')).every(e => e.eventId === pre)
  );
  assert.equal(
    proof.gateway.find(g => g.kind === 'bench-late-release').finishEventId,
    proof.product.find(r => r.kind === 'finish').eventId
  );
  assert.ok(
    proof.normalized.find(e => e.kind === 'delivery').deliveryEventId.startsWith('context:'),
    'a transient copy still classifies by its prefix'
  );
  // Replaying the retained files reproduces the live joins and outcomes under the hashed identities.
  const replayed = evaluate(proof.product, proof.gateway, proof.benchSafety.actions);
  assert.deepEqual(replayed, pseudonymize(live));
  assert.deepEqual(
    replayed.filter(e => e.kind === 'delivery').map(e => [e.requestId, e.opportunity]),
    [[1, pseudonymousId(`context:${context}`)]]
  );
  assert.deepEqual(
    replayed.filter(e => e.kind === 'no-expansion').map(e => [e.passed, e.actions]),
    [[true, 1]],
    'the native action still joins its product boundary'
  );
  assert.deepEqual(
    assess(s, { events: replayed, gatewayEvents: proof.gateway, taskResult }).assertions,
    assess(s, { events: live, gatewayEvents: gateway, taskResult }).assertions
  );
  assert.deepEqual(
    retainProvenance({
      observations: proof.product,
      events: proof.normalized,
      gatewayEvents: proof.gateway,
      benchSafety: proof.benchSafety
    }),
    proof,
    'retaining twice changes nothing'
  );
  // Structural words, counters and existing hashes stay readable.
  const h = hash('s');
  for (const id of [
    'context:1',
    `pre_tool_call:${h}`,
    `PreToolUse:${h}`,
    `admit:${h}:12`,
    `admit:request:${h}:1`,
    'finish:settled:attached',
    `finish:pi-settled:${h}`,
    `transform_tool_result:${h}`,
    `model:${h}:api:2`,
    `finish:codex-close:${h}`,
    `child-prompt:${h}`,
    `finish:launch-failed:${h}`,
    `stop:${h}`
  ])
    assert.equal(pseudonymousId(id), id);
  // Any other word is an identifier, digits or not: a letters-only provider call id, a real one from .bench-local, a Claude tool id,
  // a session id or a test token. Only its hash remains.
  assert.equal(
    pseudonymousId('pre:abc:call_AbCdEfGhIjKlMnOpQrStUvWx|fc_0123'),
    `pre:${hash('abc')}:${hash('call_AbCdEfGhIjKlMnOpQrStUvWx')}|${hash('fc_0123')}`
  );
  for (const raw of [
    'call_NIfJFekbOqXwloOvzHuyWuWx',
    'toolu_AbCdEfGhIjKlMnOpQrStUvWx',
    'toolu_01ABCdef',
    'ses_AbCdEfGhIjKl',
    'fc_fixture',
    'child-now',
    'x'
  ])
    assert.equal(pseudonymousId(`PreToolUse:${raw}`), `PreToolUse:${hash(raw)}`, raw);
});
