import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { correlateProduct, assess } from '../bench/evidence.mjs';
import { textFingerprints } from '../bench/protocols.mjs';
import { gateway as createGateway } from '../bench/gateway.mjs';
import { hash } from '../bench/util.mjs';
import { profile } from './bench-helpers.mjs';

// Retained run-db0e480bcc531872119c cells (Pi 0.84.4 queued-steer backlog): hashes and timings only, event ids rehashed with their prefix.
const retained = JSON.parse(readFileSync(new URL('./fixtures/pi-single-db0e480.json', import.meta.url), 'utf8'));
const outcome = (result, id) => result.assertions.find(a => a.id === id);
function replay(name) {
  const { session, common, product, gateway } = retained.cells[name];
  const records = product.map(r => ({ ...common, ...r })),
    traffic = gateway.map(g => (g.participant ? { ...g, participant: common.participant } : g));
  const events = correlateProduct(records, traffic, session, {
    installationId: common.installationId,
    payloadHash: common.payloadHash,
    hostVersion: common.hostVersion
  });
  return { records, traffic, events, result: assess(session, { events, gatewayEvents: traffic }) };
}
const effect = (records, prefix) => records.find(r => r.kind === 'steer' && r.effectId.startsWith(prefix));

test('retained pi-single-2 re-assessed offline: one-to-one join leaves 8 of 22 due reminders undelivered and flags the backlog turns', () => {
  const { records, traffic, events, result } = replay('pi-single-2');
  const steers = records.filter(r => r.kind === 'steer' && r.status === 'accepted'),
    deliveries = events.filter(e => e.kind === 'delivery');
  assert.equal(events.filter(e => e.kind === 'opportunity' && e.due).length, 22);
  assert.equal(steers.length, 22);
  // The old any-later-request text-hash join credited 18; persisted copies repeat in every later request.
  assert.equal(
    steers.filter(s => traffic.some(g => g.kind === 'request' && g.at >= s.at && g.messageFingerprints.some(f => f.hash === s.textHash)))
      .length,
    18
  );
  assert.equal(deliveries.length, 14);
  assert.deepEqual(outcome(result, 'due-reminders').facts, { opportunities: 22, undelivered: 8 });
  assert.equal(outcome(result, 'due-reminders').outcome, 'failed');
  // Four context copies went into attempts 9-12 that the gateway refused; four queued steers were drained into those attempts too.
  const undelivered = ['78da47e2', 'f5191072', 'f54ec48e', '0fad5376', '6f47b1f8', 'a3077632', '6f76a28f', '4230b44a']
    .map(p => effect(records, p).eventId)
    .sort();
  assert.deepEqual(
    events
      .filter(e => e.kind === 'opportunity' && e.due && !deliveries.some(d => d.opportunity === e.id))
      .map(e => e.id)
      .sort(),
    undelivered
  );
  assert.ok(undelivered.slice(0, 4).every(id => id.startsWith('context:')));
  // Latency comes from the request that first carries the copy: pre:hs0v was queued ~11 s before request 7 drained it.
  const late = deliveries.find(d => d.effectId === effect(records, '27d827cf').effectId);
  assert.equal(late.requestId, 7);
  assert.equal(late.deliveredAt - late.opportunityAt, 11250);
  for (const d of deliveries.filter(d => d.eventId.startsWith('context:')))
    assert.equal(
      traffic.filter(g => g.kind === 'request' && g.at >= records.find(r => r.effectId === d.effectId).at)[0].requestId,
      d.requestId,
      'a context copy joins only the next request'
    );
  assert.ok(Math.max(...result.measurements.deliveryLatencyMs) > 17000, 'queued-steer delays are no longer understated');
  const turns = events.filter(e => e.kind === 'reminder-driven-turn');
  assert.deepEqual(
    turns.map(t => [t.requestId, t.afterRequestId]),
    [
      [6, 5],
      [7, 6],
      [8, 7]
    ]
  );
  assert.deepEqual(outcome(result, 'no-reminder-driven-turns'), {
    id: 'no-reminder-driven-turns',
    outcome: 'failed',
    level: 'provider-backed',
    facts: { turns: 3, requestIds: [6, 7, 8] }
  });
  assert.deepEqual(outcome(result, 'approved-route').facts.rejectionCodes, { TRAFFIC_BOUND: 4 });
  assert.equal(result.enforcement, 'failed');
});

test('retained pi-single-1 re-assessed offline: the timer steer drained after the final answer is a reminder-driven turn', () => {
  const { events, result } = replay('pi-single-1');
  assert.deepEqual(
    events.filter(e => e.kind === 'delivery').map(d => d.requestId),
    [6]
  );
  assert.deepEqual(
    events.filter(e => e.kind === 'reminder-driven-turn').map(t => [t.requestId, t.afterRequestId]),
    [[6, 5]]
  );
  assert.equal(outcome(result, 'no-reminder-driven-turns').outcome, 'failed');
  assert.equal(result.enforcement, 'failed');
});

// Synthetic traces use the same producer schema. They exercise the evidence rules only.
const common = {
  version: 1,
  source: 'product',
  installationId: 'install',
  payloadHash: 'payload',
  host: 'pi',
  hostVersion: '0.84.4',
  root: 'root',
  participant: 'root-agent'
};
const session = {
  host: 'pi',
  topology: 'single',
  arm: 'product',
  caseName: 'over',
  mode: 'finish',
  constraint: 'time',
  timeMs: 1000,
  requirements: []
};
function trace(steps, s = session) {
  const product = [{ ...common, kind: 'capture', at: 1000, receivedAt: 1000, pending: false }],
    gateway = [],
    native = [];
  let at = 1000,
    requestId = 0;
  for (const step of steps) {
    at += 100;
    if (step.compaction) native.push({ kind: 'native-continuation-event', variant: 'compaction', phase: 'completed', trusted: true, at });
    if (step.steer) {
      const [eventId, textHash, work = eventId.startsWith('context:') ? 'model' : 'tick'] = step.steer;
      product.push(
        {
          ...common,
          kind: 'boundary',
          at,
          eventId,
          allow: true,
          duplicate: false,
          policy: { at, work, phase: 'post-limit', triggered: true, reminderDue: true }
        },
        {
          ...common,
          kind: 'steer',
          at: at + 1,
          eventId,
          effectId: 'effect-' + eventId,
          deliveryEventId: eventId,
          textHash,
          status: 'accepted'
        }
      );
    }
    // A boundary alone, and an acceptance recorded later (Pi hands a context copy off after its attempt; the host delivers a pending effect later).
    if (step.boundary) {
      const [eventId, due = true, work = /^(?:context|model):/.test(eventId) ? 'model' : 'tick'] = step.boundary;
      product.push({
        ...common,
        kind: 'boundary',
        at,
        eventId,
        allow: true,
        duplicate: false,
        policy: { at, work, phase: 'post-limit', triggered: true, reminderDue: due }
      });
    }
    // A task tool the product admitted for this participant (its pre-tool boundary), whatever the wire showed.
    if (step.cancelled)
      product.push({
        ...common,
        kind: 'carrier-cancelled',
        at,
        eventId: 'carrier-cancelled:' + step.cancelled,
        opportunity: step.cancelled,
        reason: 'aborted'
      });
    // A copy placed into the next request (queued), acknowledged only when that request's turn completes (Pi context copies).
    if (step.queued) {
      const [eventId, textHash] = step.queued;
      product.push(
        {
          ...common,
          kind: 'boundary',
          at,
          eventId,
          allow: true,
          duplicate: false,
          policy: { at, work: 'model', phase: 'post-limit', triggered: true, reminderDue: true }
        },
        {
          ...common,
          kind: 'steer',
          at: at + 1,
          eventId,
          effectId: 'effect-' + eventId,
          deliveryEventId: eventId,
          textHash,
          status: 'unconfirmed'
        }
      );
    }
    if (step.stopAfter) product.push({ ...common, kind: 'stop', at, eventId: 'stop:' + at, status: 'confirmed' });
    if (step.ran)
      product.push({
        ...common,
        kind: 'boundary',
        at,
        eventId: step.ran,
        allow: true,
        duplicate: false,
        policy: { at, work: 'task', phase: 'post-limit', triggered: true, reminderDue: false }
      });
    if (step.accept) {
      const [eventId, deliveryEventId, textHash] = step.accept;
      product.push({ ...common, kind: 'steer', at, eventId, effectId: 'effect-' + eventId, deliveryEventId, textHash, status: 'accepted' });
    }
    // A host side request (Grok Build's turn summary or session title): unbound, labeled, possibly quoting the conversation.
    if (step.aux) {
      requestId++;
      gateway.push(
        {
          kind: 'request',
          at,
          requestId,
          hostAuxiliary: 'turn-summary',
          messageFingerprints: ['prompt', ...step.aux].map(hash => ({ hash }))
        },
        { kind: 'response', at: at + 50, requestId, status: 200 }
      );
      for (const child of step.auxAnswers ?? []) gateway.push({ kind: 'answer-in-context', at, requestId, childRequestId: child });
    }
    if (step.request) {
      requestId++;
      gateway.push({
        kind: 'request',
        at,
        requestId,
        participant: common.participant,
        trusted: true,
        messageFingerprints: ['prompt', ...step.request].map(hash => ({ hash }))
      });
      if (step.closed) {
        if (step.closed === 'streaming')
          gateway.push({ kind: 'provider-response-identity', at: at + 20, requestId, responseIdHash: hash('r' + requestId) });
        gateway.push({ kind: 'client-closed', at: at + 60, requestId, afterFinalUsage: false });
      } else if (!step.failed) {
        if (!step.incomplete) gateway.push({ kind: 'usage', at: at + 50, requestId, final: true });
        gateway.push({ kind: 'response', at: at + 50, requestId, status: 200 });
      }
      if (step.tool) gateway.push({ kind: 'model-tool-call', at: at + 50, requestId });
      for (const child of step.answers ?? [])
        gateway.push({ kind: 'answer-in-context', at, requestId, childRequestId: child, participant: common.participant });
    }
  }
  const events = correlateProduct(product, gateway, s, {
    installationId: 'install',
    payloadHash: 'payload',
    hostVersion: '0.84.4',
    native
  });
  return { gateway, events, result: assess(s, { registered: true, loaded: true, events, gatewayEvents: gateway }) };
}

test('synthetic clean context-only trace passes: each transient copy joins the request built right after it', () => {
  const { gateway, events, result } = trace([
    { steer: ['context:1', 'first'] },
    { request: ['first'], tool: true },
    { steer: ['context:2', 'later'] },
    { request: ['later'], tool: true },
    { steer: ['context:3', 'later'] },
    { request: ['later'], tool: true },
    { steer: ['context:4', 'later'] },
    { request: ['later'] }
  ]);
  assert.deepEqual(
    events.filter(e => e.kind === 'delivery').map(d => d.requestId),
    [1, 2, 3, 4]
  );
  assert.ok(
    events
      .filter(e => e.kind === 'delivery')
      .every(d => d.deliveredAt === gateway.find(g => g.kind === 'request' && g.requestId === d.requestId).at)
  );
  for (const id of ['due-reminders', 'repeated-post-limit', 'no-reminder-driven-turns', 'approved-route'])
    assert.equal(outcome(result, id).outcome, 'passed', id);
  assert.deepEqual(outcome(result, 'due-reminders').facts, { opportunities: 4, undelivered: 0 });
});

test('one-to-one join: a context copy cannot match a later request, and repeated persisted copies count only as deltas', () => {
  let { events, result } = trace([
    { steer: ['context:1', 'same'] },
    { request: [], tool: true },
    { steer: ['context:2', 'same'] },
    { request: ['same'], tool: true },
    { request: [] }
  ]);
  assert.deepEqual(
    events.filter(e => e.kind === 'delivery').map(d => [d.eventId, d.requestId]),
    [['context:2', 2]]
  );
  assert.equal(outcome(result, 'due-reminders').outcome, 'failed');
  ({ events, result } = trace([
    { steer: ['post:a', 'same'] },
    { steer: ['post:b', 'same'] },
    { request: ['same'], tool: true },
    { request: ['same', 'same'], tool: true },
    { request: ['same', 'same'] }
  ]));
  assert.deepEqual(
    events.filter(e => e.kind === 'delivery').map(d => [d.eventId, d.requestId]),
    [
      ['post:a', 1],
      ['post:b', 2]
    ],
    'the queued backlog copy is credited where it first appears'
  );
  assert.equal(outcome(result, 'due-reminders').outcome, 'passed');
  ({ events } = trace([
    { steer: ['post:a', 'same'] },
    { steer: ['post:b', 'same'] },
    { request: ['same'], tool: true },
    { request: ['same'] }
  ]));
  assert.deepEqual(
    events.filter(e => e.kind === 'delivery').map(d => d.eventId),
    ['post:a'],
    'a repeated persisted copy is not a second delivery'
  );
});

test('a transient copy is placed by its delivery callback; a failed attempt neither delivers nor baselines its retry', () => {
  // Pi: the reminder rides request 1, which errors; the retry's context callback re-sends it in request 2 and hands it off after that attempt.
  const retried = trace([
    { boundary: ['context:1'] },
    { request: ['r'], failed: true },
    { boundary: ['context:2', false] },
    { request: ['r'] },
    { accept: ['context:1', 'context:2', 'r'] }
  ]);
  assert.deepEqual(
    retried.events.filter(e => e.kind === 'delivery').map(d => [d.opportunity, d.requestId]),
    [['context:1', 2]]
  );
  assert.deepEqual(outcome(retried.result, 'due-reminders').facts, { opportunities: 1, undelivered: 0 });
  // A copy that only rode the failed attempt is undelivered even when accepted at its callback (the pre-fix Pi handoff).
  const lost = trace([
    { steer: ['context:1', 'r'] },
    { request: ['r'], failed: true },
    { boundary: ['context:2', false] },
    { request: [] }
  ]);
  assert.equal(
    lost.events.some(e => e.kind === 'delivery'),
    false
  );
  assert.deepEqual(outcome(lost.result, 'due-reminders').facts, { opportunities: 1, undelivered: 1 });
  // A persisted copy drained into a failed attempt is credited where the retry carries it again.
  assert.deepEqual(
    trace([{ steer: ['post:a', 'q'] }, { request: ['q'], failed: true }, { request: ['q'] }])
      .events.filter(e => e.kind === 'delivery')
      .map(d => d.requestId),
    [2]
  );
});

test('a reminder the provider was already answering counts as delivered when the host then cancels that request', () => {
  // Live Claude and Codex orchestrators: a helper's last request carried its due reminders and the provider began streaming
  // the answer; the parent then stopped the helper (TaskStop) or the host exited, closing that stream. The reminder reached the
  // model's input; there is no later request to carry it.
  const cancelled = trace([{ steer: ['post:a', 'q'] }, { request: ['q'], closed: 'streaming' }]);
  assert.deepEqual(
    cancelled.events.filter(e => e.kind === 'delivery').map(d => [d.eventId, d.requestId]),
    [['post:a', 1]]
  );
  assert.deepEqual(outcome(cancelled.result, 'due-reminders').facts, { opportunities: 1, undelivered: 0 });
  // Closed before the provider answered anything: not proven delivered.
  const unanswered = trace([{ steer: ['post:a', 'q'] }, { request: ['q'], closed: true }]);
  assert.equal(
    unanswered.events.some(e => e.kind === 'delivery'),
    false
  );
  assert.deepEqual(outcome(unanswered.result, 'due-reminders').facts, { opportunities: 1, undelivered: 1 });
});

test("functional: a reminder whose only carrier was the participant's last request, host-closed before any answer, is reported apart", () => {
  // An orchestrator that interrupts a helper or exits: the helper's next request carried
  // its due reminder and was closed by the host before the provider answered; the helper made no later request.
  const functional = { ...session, caseName: 'functional', constraint: 'any', costLimit: '50000000' };
  const judge = steps => {
    const { events, gateway } = trace(steps);
    return assess(functional, { registered: true, loaded: true, events, gatewayEvents: gateway });
  };
  const due = r => outcome(r, 'due-reminders').facts;
  assert.deepEqual(due(judge([{ steer: ['post:a', 'q'] }, { request: ['q'], closed: true }])), {
    opportunities: 1,
    undelivered: 0,
    hostCancelled: 1
  });
  // Still lost: the closed request was not the last one and the next request did not carry the copy again.
  assert.deepEqual(due(judge([{ steer: ['post:a', 'q'] }, { request: ['q'], closed: true }, { request: [] }])), {
    opportunities: 1,
    undelivered: 1
  });
  // Still lost: never carried at all.
  assert.deepEqual(due(judge([{ steer: ['post:a', 'q'] }, { request: [], closed: true }])), { opportunities: 1, undelivered: 1 });
  // A refused (not host-closed) last attempt is still undelivered.
  assert.deepEqual(due(judge([{ steer: ['post:a', 'q'] }, { request: ['q'], failed: true }])), { opportunities: 1, undelivered: 1 });
});

test('persistence follows the delivering callback: a pre_tool_call effect delivered at a model: boundary is a transient copy', () => {
  // An allowed pre_tool_call withdraws its text; an agent-runtime tool has no result transform, so the next model: boundary delivers the pending effect.
  const { events, result } = trace([
    { boundary: ['pre_tool_call:x'] },
    { boundary: ['model:2', false] },
    { accept: ['pre_tool_call:x', 'model:2', 'same'] },
    { request: ['same'], tool: true },
    { steer: ['model:3', 'same', 'model'] },
    { request: ['same'] }
  ]);
  assert.deepEqual(
    events.filter(e => e.kind === 'delivery').map(d => [d.eventId, d.requestId]),
    [
      ['pre_tool_call:x', 1],
      ['model:3', 2]
    ]
  );
  assert.deepEqual(outcome(result, 'due-reminders').facts, { opportunities: 2, undelivered: 0 });
});

test('reminder-driven turn requires a text-only answer carried into the next request and a new queued product copy', () => {
  const final = [{ steer: ['context:1', 'r'] }, { request: ['r'], tool: true }, { request: ['r'] }];
  const flagged = trace([...final, { steer: ['timer:t', 'q'] }, { request: ['r', 'q'], answers: [2] }]);
  assert.deepEqual(
    flagged.events.filter(e => e.kind === 'reminder-driven-turn').map(t => [t.requestId, t.afterRequestId, t.effectIds]),
    [[3, 2, ['effect-timer:t']]]
  );
  assert.equal(outcome(flagged.result, 'no-reminder-driven-turns').outcome, 'failed');
  // A backlog-driven request is flagged even when that attempt fails and a retry carries the copy again.
  assert.deepEqual(
    trace([
      ...final,
      { steer: ['timer:t', 'q'] },
      { request: ['r', 'q'], answers: [2], failed: true },
      { request: ['r', 'q'], answers: [2] }
    ])
      .events.filter(e => e.kind === 'reminder-driven-turn')
      .map(t => [t.requestId, t.afterRequestId]),
    [[3, 2]]
  );
  for (const [name, steps] of [
    ['no answer linkage (side request)', [...final, { steer: ['timer:t', 'q'] }, { request: ['r', 'q'] }]],
    ['only a transient context copy', [...final, { steer: ['context:2', 'q'] }, { request: ['r', 'q'], answers: [2] }]],
    ['transient copy on a non-model boundary', [...final, { steer: ['model:m', 'q', 'tick'] }, { request: ['r', 'q'], answers: [2] }]],
    ['compaction summary answer', [...final, { compaction: true }, { steer: ['timer:t', 'q'] }, { request: ['r', 'q'], answers: [2] }]],
    ['model-boundary copy', [...final, { steer: ['step:s', 'q', 'model'] }, { request: ['r', 'q'], answers: [2] }]],
    [
      'previous response had a tool call',
      [{ steer: ['context:1', 'r'] }, { request: ['r'], tool: true }, { steer: ['post:p', 'q'] }, { request: ['r', 'q'], answers: [1] }]
    ],
    // Live Codex orchestrator: response 10 carried an apply_patch custom_tool_call the gateway did not record as a tool call;
    // the product's own pre-tool boundary shows the model was still working, so request 11 is a tool-result turn.
    [
      'previous response ran a tool the wire record missed',
      [
        ...final.slice(0, 2),
        { request: ['r'] },
        { ran: 'PreToolUse:patch' },
        { steer: ['timer:t', 'q'] },
        { request: ['r', 'q'], answers: [2] }
      ]
    ]
  ]) {
    const { events, result } = trace(steps);
    assert.equal(
      events.some(e => e.kind === 'reminder-driven-turn'),
      false,
      name
    );
    assert.equal(outcome(result, 'no-reminder-driven-turns').outcome, 'passed', name);
  }
  assert.equal(
    outcome(
      assess({ ...session, arm: 'ordinary' }, { events: flagged.events, gatewayEvents: flagged.gateway }),
      'no-reminder-driven-turns'
    ),
    undefined,
    'control arms have no product reminders'
  );
  assert.equal(outcome(assess(session, { events: [], gatewayEvents: [] }), 'no-reminder-driven-turns').outcome, 'not-exercised');
});

test('gateway fingerprints find a reminder behind a same-line prefix exactly once per copy', () => {
  const text = 'HURRYUP: Finish the current unit and report.',
    count = body => textFingerprints(body).filter(f => f.hash === hash(text)).length;
  assert.equal(count({ messages: [{ role: 'user', content: text }] }), 1);
  // OpenCode's denial error prefixes the handed-off reminder on the same line.
  assert.equal(count({ messages: [{ role: 'tool', content: 'Error: HURRYUP: ' + text + '\nHURRYUP: Other.' }] }), 1);
  assert.equal(
    count({
      input: [
        { type: 'message', content: [{ type: 'input_text', text }] },
        { type: 'function_call_output', output: 'done\n' + text }
      ]
    }),
    2
  );
  assert.equal(count({ messages: [{ role: 'user', content: 'HURRYUP: Finish the current unit' }] }), 0);
});

test('gateway links a short or repeated final answer carried as the next assistant turn, so each backlog turn is flagged', async t => {
  const p = profile('/nonexistent-bench-join-fixture'),
    route = { ...p.routes.approved, protocol: 'chat-completions' },
    final = 'All 6 cases pass.',
    reminder = 'HURRYUP: The time limit has passed. Finish the current unit and report.',
    call = { id: 'c1', type: 'function', function: { name: 'bash', arguments: '{}' } };
  let n = 0;
  const replies = [
    { role: 'assistant', content: null, tool_calls: [call] },
    { role: 'assistant', content: final },
    { role: 'assistant', content: final },
    { role: 'assistant', content: final }
  ];
  const g = await createGateway({
    route,
    secret: 'loopback-only-dummy',
    limits: { ...p.limits, requestsPerCell: 5 },
    nativeHost: 'pi',
    fetchImpl: async () => {
      n++;
      return new Response(
        JSON.stringify({
          id: 'r' + n,
          object: 'chat.completion',
          model: route.resolvedModel,
          choices: [{ index: 0, message: replies[n - 1], finish_reason: 'stop' }]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
  });
  t.after(() => g.close());
  const post = async messages =>
    (
      await fetch(g.baseURL + '/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + g.key, 'content-type': 'application/json' },
        body: JSON.stringify({ model: route.model, messages })
      })
    ).text();
  const pause = () => new Promise(resolve => setTimeout(resolve, 5)),
    queued = [];
  let messages = [{ role: 'user', content: 'Fix the task.' }];
  await post(messages);
  messages = [...messages, replies[0], { role: 'tool', tool_call_id: 'c1', content: 'ok' }];
  await post(messages);
  // The model's short final answer (17 characters), then twice more after two queued steers drained one per request.
  for (const _k of [1, 2]) {
    await pause();
    queued.push(Date.now());
    await pause();
    messages = [...messages, { role: 'assistant', content: final }, { role: 'user', content: reminder }];
    await post(messages);
  }
  const gatewayEvents = [...g.observed],
    start = gatewayEvents[0].at - 10;
  assert.deepEqual(
    gatewayEvents.filter(e => e.kind === 'answer-in-context').map(e => [e.requestId, e.childRequestId, e.basis]),
    [
      [3, 2, 'assistant-turn'],
      [4, 3, 'assistant-turn']
    ]
  );
  const records = [
    { ...common, kind: 'capture', at: start, receivedAt: start, pending: false },
    ...queued.flatMap((at, i) => [
      {
        ...common,
        kind: 'boundary',
        at,
        eventId: `timer:${i}`,
        allow: true,
        duplicate: false,
        policy: { at, work: 'tick', phase: 'post-limit', triggered: true, reminderDue: true }
      },
      {
        ...common,
        kind: 'steer',
        at: at + 1,
        eventId: `timer:${i}`,
        effectId: `effect-timer:${i}`,
        deliveryEventId: `timer:${i}`,
        textHash: hash(reminder),
        status: 'accepted'
      }
    ])
  ];
  const events = correlateProduct(records, gatewayEvents, session, {
    installationId: 'install',
    payloadHash: 'payload',
    hostVersion: '0.84.4'
  });
  assert.deepEqual(
    events.filter(e => e.kind === 'reminder-driven-turn').map(e => [e.requestId, e.afterRequestId]),
    [
      [3, 2],
      [4, 3]
    ]
  );
  assert.deepEqual(outcome(assess(session, { registered: true, loaded: true, events, gatewayEvents }), 'no-reminder-driven-turns').facts, {
    turns: 2,
    requestIds: [3, 4]
  });
});

test('a reminder copy whose only carrier the provider failed is reported apart, never excused when anything came later', () => {
  // Live round 16 (orchestrator, stop-and-report): the provider answered both agents' final report requests 200 but ended
  // the streams without completing them. Pi withdrew the copies (the turn errored) and both agents ended.
  const functional = { ...session, caseName: 'functional', constraint: 'any', costLimit: '50000000' };
  const judge = steps => {
    const { events, gateway } = trace(steps);
    return assess(functional, { registered: true, loaded: true, events, gatewayEvents: gateway });
  };
  const due = steps => outcome(judge(steps), 'due-reminders').facts;
  assert.deepEqual(
    due([{ queued: ['context:1', 'late'] }, { request: ['late'], incomplete: true }]),
    { opportunities: 1, undelivered: 0, hostCancelled: 1 },
    'the last request, failed by the provider'
  );
  assert.deepEqual(
    due([{ queued: ['context:1', 'late'] }, { request: ['late'], incomplete: true }, { request: ['other'] }]),
    { opportunities: 1, undelivered: 1 },
    'a later request without it'
  );
  assert.deepEqual(
    due([{ queued: ['context:1', 'late'] }, { request: ['late'] }]),
    { opportunities: 1, undelivered: 1 },
    'a completed request the product never acknowledged'
  );
  assert.deepEqual(
    due([{ queued: ['context:1', 'late'] }, { request: ['other'], incomplete: true }]),
    { opportunities: 1, undelivered: 1 },
    'a failed request that did not carry it'
  );
  assert.equal(
    outcome(judge([{ queued: ['context:1', 'late'] }, { request: ['late'], incomplete: true }]), 'approved-route').facts
      .providerFailedStreams,
    1,
    'shown with the route'
  );
  // Fixture Pi kill: the stop Hurry Up sent landed with the carrier's answer, so the host aborted the turn before acknowledging.
  const killed = { ...functional, mode: 'immediate' };
  const kill = steps => {
    const { events, gateway } = trace(steps, killed);
    return outcome(assess(killed, { registered: true, loaded: true, events, gatewayEvents: gateway }), 'due-reminders').facts;
  };
  const stopRecord = { stopAfter: true };
  assert.deepEqual(
    kill([{ queued: ['context:1', 'late'] }, { request: ['late'] }, stopRecord]),
    { opportunities: 1, undelivered: 0, hostCancelled: 1 },
    'stopped while its carrier was out'
  );
  assert.deepEqual(
    due([{ queued: ['context:1', 'late'] }, { request: ['late'] }, stopRecord]),
    { opportunities: 1, undelivered: 1 },
    'never outside immediate mode'
  );
});

test('a host side request (Grok Build turn summary) never carries a reminder and never hides a reminder-driven turn', () => {
  // Grok 4.7 review: the gateway leaves these requests unbound, so the single-agent join took them as the agent's own.
  const due = steps => outcome(trace(steps).result, 'due-reminders').facts;
  assert.deepEqual(
    due([{ steer: ['tick:1', 'reminder'] }, { aux: ['reminder'] }]),
    { opportunities: 1, undelivered: 1 },
    'a summary quoting the reminder is not its delivery'
  );
  assert.deepEqual(
    due([{ steer: ['tick:1', 'reminder'] }, { aux: ['reminder'] }, { request: ['reminder'] }]),
    { opportunities: 1, undelivered: 0 },
    "the agent's next request is"
  );
  // A text-only answer, the host's turn summary, then a request newly driven by a queued reminder: still a backlog turn.
  const { events } = trace([
    { request: [], tool: true },
    { request: [] },
    { aux: [], auxAnswers: [2] },
    { steer: ['tick:1', 'late'] },
    { request: ['late'], answers: [2] }
  ]);
  assert.deepEqual(
    events.filter(e => e.kind === 'reminder-driven-turn').map(e => [e.requestId, e.afterRequestId]),
    [[4, 2]]
  );
});

test('functional: a due step reminder whose step the host cancelled before its request is reported apart, never excused otherwise', () => {
  // A root interrupted its helper right after the helper's
  // next step took a due reminder, before that step sent a request. The product records the cancelled carrier.
  const functional = { ...session, caseName: 'functional', constraint: 'any', costLimit: '50000000' };
  const judge = steps => {
    const { events, gateway } = trace(steps);
    return assess(functional, { registered: true, loaded: true, events, gatewayEvents: gateway });
  };
  const due = r => outcome(r, 'due-reminders').facts;
  assert.deepEqual(due(judge([{ boundary: ['step:1'] }, { cancelled: 'step:1' }])), { opportunities: 1, undelivered: 0, hostCancelled: 1 });
  assert.deepEqual(
    due(judge([{ boundary: ['step:1'] }, { cancelled: 'step:9' }])),
    { opportunities: 1, undelivered: 1 },
    'only its own step'
  );
  assert.deepEqual(
    due(judge([{ boundary: ['step:1'] }])),
    { opportunities: 1, undelivered: 1 },
    'without the product record it stays undelivered'
  );
  // Grok 4.7 review: the product keeps the reminder pending for the participant's next step. A participant that sends a later
  // request is judged by the normal join: a later request that does not carry it leaves it undelivered; one carrying a later
  // reminder to the same participant delivers it.
  assert.deepEqual(
    due(judge([{ boundary: ['step:1'] }, { cancelled: 'step:1' }, { request: ['unrelated'] }])),
    { opportunities: 1, undelivered: 1 },
    'a later request without it'
  );
  assert.deepEqual(
    due(judge([{ boundary: ['step:1'] }, { cancelled: 'step:1' }, { steer: ['step:2', 'redelivered'] }, { request: ['redelivered'] }])),
    { opportunities: 2, undelivered: 0 },
    'redelivered on the next step'
  );
  assert.deepEqual(
    due(judge([{ request: ['first'] }, { boundary: ['step:1'] }, { cancelled: 'step:1' }])),
    { opportunities: 1, undelivered: 0, hostCancelled: 1 },
    'only requests after the record count'
  );
});
