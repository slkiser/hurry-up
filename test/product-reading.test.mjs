import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Controller, emptyTokens, exclusiveTokens } from '../integrations/common.mjs';
import { hook } from '../integrations/hooks.mjs';
import { createPlugin } from '../integrations/opencode.mjs';
import { CONTROL_DEPRECATED, CLOSED_TEXT } from '../src/semantic.mjs';
import { Runtime, CLARIFICATION_CAP } from '../src/runtime.mjs';
import { reduce, PRICE_UNAVAILABLE } from '../src/core.mjs';
import { read, intentOf, GRAMMAR_VERSION } from '../src/intent.mjs';
import { Store } from '../src/store.mjs';
import { total } from '../src/pricing.mjs';
import { syncTranscript } from '../integrations/transcript.mjs';
import { hash } from '../src/value.mjs';
import { capturePi, deterministicFixture, fakeTool } from './product-harness.mjs';

// Kernel and adapter behaviour of the deterministic reading: synthetic host callbacks only, no model and no network.
const ACTIVE = 'HURRY UP 1m $2\nFix the parser.',
  ASK = 'HURRY UP 1m 2m\nHURRY UP and spend $3 or $5 on the parser.';
const setup = (t, host, mode = 'finish') => deterministicFixture(t, host, 'reading', { mode });

// One driver per host: submit the user's prompt the way the host does, return the model-visible announcement, then try one
// task tool and one delegation. Every driver goes through the installed adapter's own callbacks.
const HOSTS = {
  async codex(t, prompt, turn = 'turn') {
    return commandHook(t, 'codex', prompt, turn);
  },
  async claude(t, prompt, turn = 'turn') {
    return commandHook(t, 'claude', prompt, turn);
  },
  async opencode(t, prompt) {
    const f = (t.f ??= setup(t, 'opencode')),
      client = {
        session: {
          get: async ({ path }) => ({ data: { id: path.id } }),
          messages: async () => ({
            data: [
              {
                info: { role: 'assistant', id: 'a', parentID: 'turn' },
                parts: ['work', 'delegate'].map(callID => ({ type: 'tool', callID }))
              }
            ]
          }),
          abort: async () => ({}),
          status: async () => ({ data: {} })
        }
      };
    const hooks = await createPlugin({ client }, f.config, fakeTool(), f.options);
    t.after(() => hooks.dispose());
    const output = { message: { id: 'turn' }, parts: [{ type: 'text', text: prompt }] };
    await hooks['chat.message']({ sessionID: 'root', model: { providerID: 'fixture', modelID: 'model' } }, output);
    const c = new Controller(f.config, f.options),
      tryTool = async (callID, tool) => {
        try {
          await hooks['tool.execute.before']({ sessionID: 'root', callID, tool }, { args: {} });
          return true;
        } catch {
          return false;
        }
      };
    return {
      f,
      c,
      binding: c.require('root'),
      announced: output.parts.length > 1 ? output.parts.at(-1).text : '',
      work: () => tryTool('work', 'bash'),
      delegate: () => tryTool('delegate', 'task')
    };
  },
  async pi(t, prompt) {
    const f = (t.f ??= setup(t, 'pi')),
      { c, pi, tools, handlers, context } = capturePi(t, f);
    handlers.input({ text: prompt, source: 'interactive' }, context);
    const started = await handlers.before_agent_start({ prompt }, context),
      tryTool = async (id, name) => !(await handlers.tool_call({ toolName: name, toolCallId: id }, context))?.block;
    return {
      f,
      c,
      binding: c.require('root'),
      announced: started?.message.content ?? '',
      work: () => tryTool('work', 'bash'),
      delegate: () => tryTool('delegate', 'subagent'),
      tools,
      pi
    };
  }
};
async function commandHook(t, host, prompt, turn) {
  const f = (t.f ??= setup(t, host)),
    c = (t.c ??= new Controller(f.config, f.options)),
    base = { session_id: 'root', ...(host === 'codex' ? { turn_id: turn } : { prompt_id: turn }) };
  const out = await hook(c, { ...base, hook_event_name: 'UserPromptSubmit', prompt });
  const tryTool = async (id, name) =>
    (await hook(c, { ...base, hook_event_name: 'PreToolUse', tool_name: name, tool_use_id: id })).hookSpecificOutput?.permissionDecision !==
    'deny';
  return {
    f,
    c,
    binding: c.require('root', turn),
    announced: out.hookSpecificOutput?.additionalContext ?? '',
    shown: out.systemMessage,
    work: () => tryTool(`work-${turn}`, 'Bash'),
    delegate: () => tryTool(`delegate-${turn}`, host === 'codex' ? 'spawn_agent' : 'Agent'),
    stop: extra => hook(c, { ...base, hook_event_name: 'Stop', ...extra }),
    base
  };
}

for (const host of Object.keys(HOSTS)) {
  test(`${host}: a receipt is active immediately with no tool call; the announcement is delivered where guidance goes`, async t => {
    const h = await HOSTS[host](t, ACTIVE),
      receipt = h.c.runtime.receipt(h.binding.root);
    assert.equal(receipt.version, 3);
    assert.equal(receipt.grammar, GRAMMAR_VERSION);
    assert.equal(receipt.awaiting, false);
    assert.deepEqual(receipt.state.intent.limits, { timeMs: 60000, cost: '2000000000' });
    assert.deepEqual(receipt.state.start, receipt.received, 'the clock starts at receipt');
    assert.match(
      h.announced,
      /^HURRYUP: Active limit: 1m or \$2\.00 estimated API cost, whichever first \(clock started at receipt, 0s ago\)\. .*Helpers share it\. If this is not what the user meant, ask the user before starting; you cannot change the limit yourself\. Call hurryup_status/
    );
    if (host === 'claude') assert.equal(h.shown, h.announced, 'Claude also shows the announcement to the user');
    const activation = h.f.rows('activation')[0];
    assert.deepEqual(
      [activation.reading, activation.decisionKind, activation.committedAt],
      ['deterministic', 'budget', receipt.received.wall]
    );
    assert.equal(
      h.f.rows().some(r => r.kind === 'control-rejected'),
      false
    );
    // Priced where the host reports its selected model before the first request; Claude/Codex price from the transcript.
    if (['codex', 'claude'].includes(host)) assert.deepEqual(receipt.state.issues, [PRICE_UNAVAILABLE]);
    else {
      assert.deepEqual(h.c.runtime.read(h.binding.root).issues, []);
      assert.equal(await h.work(), true, 'task work starts at once');
    }
  });
  test(`${host}: an ask root announces its question and blocks task work and delegation`, async t => {
    const h = await HOSTS[host](t, ASK),
      receipt = h.c.runtime.receipt(h.binding.root);
    assert.equal(receipt.awaiting, true);
    assert.deepEqual(receipt.state.intent.limits, {});
    assert.equal(
      h.announced,
      'HURRYUP: Waiting for the user. Do not start task work or delegation. Ask exactly: "Which limits should apply? Reply with one shortcut such as HURRY UP 10m or PERSIST 30m $2." The clock is already running (started at receipt, 0s ago).'
    );
    assert.equal(await h.work(), false);
    assert.equal(await h.delegate(), false);
    assert.equal(h.f.rows('activation')[0].refusalReason, 'awaiting-user');
  });
}

test('kernel: an ask state denies task and delegation but allows model, report, close, status and tick', () => {
  const text = 'HURRY UP 1m 2m\nHURRY UP, keep it cheap',
    state = new Runtime({
      store: new Store(join(mkdtempSync(join(realpathSync(tmpdir()), 'hurryup-ask ')), 'store')),
      now: () => ({ wall: 1, mono: 1, boot: 'b' })
    }).prepare({ host: 'x', turn: 't', agent: 'root' }, text, { capabilities: { steer: true, children: true } }).state;
  for (const [work, allow] of [
    ['task', false],
    ['delegate', false],
    ['model', true],
    ['report', true],
    ['close', true],
    ['status', true],
    ['tick', true]
  ]) {
    const r = reduce(state, { id: work, type: 'boundary', agent: 'root', work, clock: { wall: 2, mono: 2, boot: 'b' } });
    assert.equal(r.allow, allow, work);
    assert.match(r.messages[0].text, /Ask exactly: "Which limits should apply\?/);
    if (!allow) assert.equal(r.policy.admissionReason, work === 'delegate' ? 'delegation-unresolved' : 'constraints-unresolved');
  }
  assert.throws(
    () =>
      reduce(state, { id: 'attach', type: 'attach', agent: 'root', parent: 'root', child: 'c', clock: { wall: 2, mono: 2, boot: 'b' } }),
    /delegation/,
    'no new delegation while asking'
  );
});

for (const host of ['codex', 'claude'])
  test(`${host}: the next user turn clarifies: a complete replacement shortcut; the clock and usage carry over`, async t => {
    const h = await HOSTS[host](t, 'HURRY UP 10m $3 $5');
    h.c.event(h.binding, { id: 'covered', type: 'expect', activity: 'covered', pending: false, price: null });
    t.f.advance(4000);
    assert.match((await h.stop()).systemMessage, /Waiting for the user's answer: Which limits/);
    const vague = await HOSTS[host](t, 'just do it', 'reply-1');
    assert.deepEqual(vague.binding.root, h.binding.root, 'a reply is the same root, not a new budget');
    assert.match(vague.announced, /^HURRYUP: Waiting for the user\. .*Which limits should apply\?/, 're-asked');
    await vague.stop();
    const answer = await HOSTS[host](t, 'HURRY UP 10m $3', 'reply-2'),
      receipt = answer.c.runtime.receipt(h.binding.root);
    assert.equal(receipt.awaiting, false);
    assert.deepEqual(receipt.state.intent.limits, { timeMs: 600000, cost: '3000000000' });
    assert.equal(receipt.state.start.wall, 1000);
    assert.equal(receipt.state.elapsed, 4000);
    assert.ok(receipt.state.expected.includes('covered'));
    assert.equal(receipt.clarifications.length, 2);
    assert.equal(receipt.request, 'HURRY UP 10m $3');
    assert.match(
      answer.announced,
      /^HURRYUP: Active limit: 10m or \$3\.00 estimated API cost, whichever first \(clock started at receipt, 4s ago\)/
    );
    const e = receipt.state.intent.evidence.find(x => x.dimension === 'cost');
    assert.equal(receipt.request.slice(e.start, e.end), '$3');
    assert.equal(e.start, 'HURRY UP 10m '.length, 'the chosen amount is grounded in the reply');
  });

test('reading the original with the reply resolves a reply that only makes sense in context; the re-ask cap closes the question', t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'hurryup-clarify '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let ms = 0;
  const runtime = new Runtime({ store: new Store(join(dir, 'store')), now: () => ({ wall: ms, mono: ms, boot: 'b' }) }),
    root = { host: 'x', turn: 't', agent: 'root' };
  runtime.prepare(root, 'HURRY UP 1m 2m\nHURRY UP, fix the parser within 10 minutes and 20 minutes', { capabilities: { steer: true } });
  const both = runtime.clarify(root, 'r0', 'whichever comes first');
  assert.equal(both.awaiting, true, 'no single time limit is stated, so it asks again');
  for (let n = 1; n < CLARIFICATION_CAP - 1; n++) assert.equal(runtime.clarify(root, `r${n}`, 'hmm').awaiting, true);
  ms = 5000;
  const capped = runtime.clarify(root, 'r-cap', 'still not sure');
  assert.equal(capped.capped, true);
  assert.equal(capped.awaiting, false);
  assert.equal(capped.closed.reason, 'clarification-cap');
  assert.equal(capped.state.people.root.active, false);
  assert.throws(() => runtime.clarify(root, 'late', 'HURRY UP 5m'), /outstanding Hurry Up question/);
  // A Controller then treats that turn as new work under a fresh root.
  // The last reply before the cap is still read: one that names a limit settles the question.
  const other = { host: 'x', turn: 't2', agent: 'root' };
  runtime.prepare(other, 'HURRY UP 1m 2m\nHURRY UP, fix the parser within 10 minutes and 20 minutes', { capabilities: { steer: true } });
  for (let n = 0; n < CLARIFICATION_CAP - 1; n++) assert.equal(runtime.clarify(other, `r${n}`, 'hmm').awaiting, true);
  const settled = runtime.clarify(other, 'r-last', 'HURRY UP 20m');
  assert.equal(settled.awaiting, false);
  assert.equal(settled.closed, undefined);
  assert.deepEqual(settled.state.intent.limits, { timeMs: 1200000 });
});

test('a clarified hard ceiling stays hard: work stays blocked on a host that cannot guarantee one', t => {
  // Reviewer repro: "guarantee a hard ceiling of 5 minutes unless the tests pass" asks; the reply "5 minutes" used to become a
  // nominal limit and task work was admitted on a host without hard-ceiling support.
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'hurryup-hard '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = new Runtime({ store: new Store(join(dir, 'store')), now: () => ({ wall: 1, mono: 1, boot: 'b' }) }),
    root = { host: 'x', turn: 't', agent: 'root' };
  const capabilities = { steer: true, children: true, hard: false };
  assert.equal(
    runtime.prepare(root, 'HURRY UP 5m 10m', {
      capabilities,
      config: { mode: 'stop-now' }
    }).awaiting,
    true
  );
  // A legacy pending question retains its original hard requirement.
  runtime.store.transaction(root, old => {
    old.grammar = old.reading.grammar = 'hurry-up-reading/7';
    old.reading.hard = true;
    old.digest = hash(old.reading);
    return { value: old };
  });
  const answer = runtime.clarify(root, 'r0', 'HURRY UP 5m');
  assert.equal(answer.awaiting, false);
  assert.deepEqual(answer.state.intent.strictness, { time: 'hard' });
  assert.equal(answer.state.intent.hard, true);
  assert.equal(answer.state.intent.mode, 'stop-now', 'the configured mode carries over');
  const work = runtime.event(root, { id: 'work', type: 'boundary', agent: 'root', work: 'task' });
  assert.equal(work.allow, false);
  assert.match(work.messages[0].text, /cannot guarantee the strict ceiling/);
});

test('conflicting modes ask until the user supplies a replacement shortcut', t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'hurryup-mode '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = new Runtime({ store: new Store(join(dir, 'store')), now: () => ({ wall: 1, mono: 1, boot: 'b' }) }),
    root = { host: 'x', turn: 't', agent: 'root' };
  const asked = runtime.prepare(root, 'HURRY UP 5m kill stop', {
    capabilities: { steer: true, stop: true },
    config: { mode: 'kill' }
  });
  assert.equal(asked.awaiting, true);
  assert.match(asked.reading.questions[0].text, /Which limits should apply/);
  assert.equal(
    runtime.event(root, { id: 'work', type: 'boundary', agent: 'root', work: 'task' }).allow,
    false,
    'no task work until answered'
  );
  const answer = runtime.clarify(root, 'r0', 'HURRY UP 5m stop');
  assert.equal(answer.awaiting, false);
  assert.equal(answer.state.intent.mode, 'stop-now');
  assert.deepEqual(answer.state.intent.limits, { timeMs: 300000 });
});

test('Codex-shaped Stop, Stop, Stop on an ask root never blocks and never loops', async t => {
  const h = await HOSTS.codex(t, ASK);
  for (const stop_hook_active of [false, true, true, true]) {
    const out = await h.stop({ stop_hook_active, last_assistant_message: 'Which limit?' });
    assert.deepEqual(Object.keys(out), ['systemMessage']);
    assert.match(out.systemMessage, /^HURRYUP: Waiting for the user's answer: Which limits/);
  }
  assert.equal(h.c.active(h.binding), false);
  assert.equal(new Set(h.f.rows('finish').map(r => r.eventId)).size, 1);
});

for (const host of ['codex', 'claude'])
  test(`${host}: children inherit the root limit from their first moment, even while the root is asking`, async t => {
    for (const [prompt, turn] of [
      ['HURRY UP 1m\nFix the parser.', 'active'],
      [ASK, 'ask']
    ]) {
      const h = await HOSTS[host](t, prompt, turn);
      if (host === 'codex') {
        const spawn = await hook(h.c, { ...h.base, hook_event_name: 'PreToolUse', tool_name: 'spawn_agent', tool_use_id: `spawn-${turn}` });
        // An asking root cannot delegate, so Codex never spawns (and never starts) the child.
        if (turn === 'ask') {
          assert.equal(spawn.hookSpecificOutput.permissionDecision, 'deny');
          await h.stop();
          continue;
        }
        await hook(h.c, {
          ...h.base,
          hook_event_name: 'PostToolUse',
          tool_name: 'spawn_agent',
          tool_use_id: `spawn-${turn}`,
          tool_response: { agent_id: `child-${turn}` }
        });
      }
      const started = await hook(h.c, {
        ...h.base,
        ...(host === 'codex' ? { turn_id: `child-turn-${turn}` } : {}),
        hook_event_name: 'SubagentStart',
        agent_id: `child-${turn}`
      });
      const child = h.c.require(`child-${turn}`),
        state = h.c.runtime.read(h.binding.root);
      assert.deepEqual(child.root, h.binding.root);
      assert.equal(state.people[`child-${turn}`].parent, 'root');
      assert.match(
        started.hookSpecificOutput.additionalContext,
        turn === 'ask' ? /Waiting for the user|Ask exactly/ : /share the original root limits|estimated API cost/
      );
      assert.equal(h.c.observationSnapshot(child).limitsHash, h.c.observationSnapshot(h.binding).limitsHash);
      await hook(h.c, { ...h.base, hook_event_name: 'SubagentStop', agent_id: `child-${turn}` });
      await h.stop();
    }
  });

test('hurryup_control returns the deprecation text and changes nothing on every host that registers it', async t => {
  for (const host of ['pi']) {
    const sub = { after: fn => t.after(fn) },
      h = await HOSTS[host](sub, ACTIVE),
      before = hash(h.c.runtime.receipt(h.binding.root)),
      rows = h.f.rows().length;
    const forged = { binding: h.c.runtime.receipt(h.binding.root).binding, decision: { kind: 'budget', limits: { timeMs: 999999999 } } };
    const text = (await h.tools.hurryup_control.execute('x', forged, null, null, {})).content[0].text;
    assert.equal(text, CONTROL_DEPRECATED);
    assert.equal(hash(h.c.runtime.receipt(h.binding.root)), before);
    assert.equal(h.f.rows().length, rows);
    if (host === 'pi')
      assert.deepEqual(
        h.pi.getActiveTools().filter(n => n.startsWith('hurryup_')),
        ['hurryup_status', 'hurryup_clock'],
        'the control tool is never offered'
      );
  }
  assert.match(CONTROL_DEPRECATED, /^Hurry Up reads limits itself; ask the user if the announced limit is wrong\./);
});

test('a cost limit without a price is still fail-closed and clears on the first priced usage', async t => {
  const f = setup(t, 'codex'),
    c = new Controller(f.config, f.options),
    b = c.receive('root', 'turn', 'HURRY UP $2');
  assert.deepEqual(c.runtime.read(b.root).issues, [PRICE_UNAVAILABLE]);
  assert.equal(
    (await c.boundary(b, { id: 'early', work: 'task', billable: true }, { steer: async () => true })).allow,
    false,
    'unpriced cost blocks work'
  );
  await c.usage(b, {
    activity: 'origin',
    provider: 'fixture',
    model: 'unknown-model',
    tokens: { ...emptyTokens(), input: 1000 },
    semantics: exclusiveTokens
  });
  assert.deepEqual(c.runtime.read(b.root).issues, [PRICE_UNAVAILABLE], 'an unpriced observation does not establish a price');
  await c.usage(b, {
    activity: 'origin-2',
    provider: 'fixture',
    model: 'model',
    tokens: { ...emptyTokens(), input: 1000 },
    semantics: exclusiveTokens
  });
  assert.deepEqual(c.runtime.read(b.root).issues, []);
  assert.equal(c.runtime.read(b.root).price.model, 'model');
});

test('redelivered or resumed prompts keep the digest; a changed request under the same identity is refused', async t => {
  const f = setup(t, 'claude'),
    c = new Controller(f.config, f.options),
    b = c.receive('root', 'turn', ACTIVE),
    receipt = c.runtime.receipt(b.root);
  f.advance(3000);
  assert.deepEqual(c.receive('root', 'turn', ACTIVE), b);
  assert.equal(f.rows('continuation').at(-1).reason, 'root-redelivery');
  const fresh = new Controller(f.config, f.options),
    again = fresh.runtime.prepare(b.root, ACTIVE);
  assert.equal(again.digest, receipt.digest);
  assert.deepEqual(again.received, receipt.received);
  assert.equal(f.rows('activation').length, 1);
  assert.equal(again.digest, hash(read(ACTIVE, { mode: 'finish' })), 'the digest is the pure reading of the prompt');
  assert.throws(() => c.receive('root', 'turn', ACTIVE + ' And under $1.'), /reused/);
  assert.throws(() => fresh.runtime.prepare(b.root, ACTIVE + ' And under $1.'), /different request/);
});

test('receipt v3 refuses foreign versions and a changed grammar instead of restarting an allowance', t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'hurryup-v3 '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'store')),
    runtime = new Runtime({ store, now: () => ({ wall: 1, mono: 1, boot: 'b' }) }),
    root = { host: 'x', turn: 't', agent: 'root' };
  runtime.prepare(root, 'HURRY UP 5m', { capabilities: { steer: true } });
  const saved = store.read(root);
  for (const change of [
    { version: 2 },
    { version: 4 },
    { grammar: 'hurry-up-reading/0' },
    { pending: true, version: 2, pendingEvents: [] },
    { digest: 'f'.repeat(64) }
  ]) {
    store.transaction(root, () => ({ value: { ...saved, ...change }, result: null }));
    assert.throws(() => runtime.receipt(root), { code: 'receipt' }, JSON.stringify(change));
    const r = runtime.event(root, { id: 'x', type: 'boundary', agent: 'root', work: 'task' });
    assert.equal(r.allow, false);
    assert.match(r.messages[0].text, /different Hurry Up version|cannot validate/);
    assert.throws(() => runtime.prepare(root, 'HURRY UP 5m', { capabilities: { steer: true } }), { code: 'receipt' });
  }
  store.transaction(root, () => ({ value: saved, result: null }));
  assert.equal(runtime.receipt(root).version, 3);
  // A receipt from grammar 1 (before the mode rename) keeps working across the upgrade: its reading was fixed at receipt, a
  // redelivery is accepted without re-reading, and its stored mode keeps its meaning.
  const v1 = { ...saved, grammar: 'hurry-up-reading/1', reading: { ...saved.reading, grammar: 'hurry-up-reading/1' } };
  v1.digest = hash(v1.reading);
  store.transaction(root, () => ({ value: v1, result: null }));
  assert.equal(runtime.receipt(root).grammar, 'hurry-up-reading/1');
  assert.equal(runtime.prepare(root, 'HURRY UP 5m', { capabilities: { steer: true } }).grammar, 'hurry-up-reading/1');
  assert.equal(runtime.event(root, { id: 'y', type: 'boundary', agent: 'root', work: 'task' }).allow, true);
  assert.equal(runtime.read(root).intent.mode, 'stop-now');
});

test('a foreign-currency sentence passes through; a grammar-3 receipt that read it as dollars keeps its fixed reading', t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'hurryup-v4 '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'store')),
    runtime = new Runtime({ store, now: () => ({ wall: 1, mono: 1, boot: 'b' }) }),
    root = { host: 'x', turn: 't', agent: 'root' };
  const prompt = 'HURRY UP under 50 cents EUR. Fix the parser.',
    receipt = runtime.prepare(root, prompt, { capabilities: { steer: true } });
  assert.equal(receipt.grammar, GRAMMAR_VERSION);
  assert.equal(receipt.awaiting, false);
  assert.deepEqual(receipt.reading.limits, {});
  assert.equal(receipt.reading.status, 'inactive');
  assert.deepEqual(receipt.reading.questions, []);
  // Grammar 3 read this prompt as $0.50. Its receipt stays valid and its redelivery is not re-read; the same reading under the
  // current grammar label would no longer match, which is why the grammar version changed.
  const saved = store.read(root),
    old = { ...saved.reading, status: 'active', limits: { cost: '500000000' }, questions: [], grammar: 'hurry-up-reading/3' };
  store.transaction(root, () => ({ value: { ...saved, grammar: 'hurry-up-reading/3', reading: old, digest: hash(old) }, result: null }));
  assert.equal(runtime.prepare(root, prompt, { capabilities: { steer: true } }).grammar, 'hurry-up-reading/3');
  const relabelled = { ...old, grammar: GRAMMAR_VERSION };
  store.transaction(root, () => ({ value: { ...saved, reading: relabelled, digest: hash(relabelled) }, result: null }));
  assert.throws(() => runtime.prepare(root, prompt, { capabilities: { steer: true } }), { code: 'receipt' });
});

test('only read() over user-authored text writes limits: an intent without grounded evidence cannot start', () => {
  const text = 'HURRY UP 5m',
    reading = read(text),
    intent = intentOf(reading, text);
  assert.throws(() => intentOf({ ...reading, grammar: 'model' }, text), /reading is invalid/);
  assert.throws(() => intentOf({ ...reading, limits: { timeMs: 900000 } }, text.replace('5', '9')), /not grounded/);
  assert.deepEqual(intent.evidence, [{ dimension: 'time', start: 9, end: 11, text: '5m' }]);
});

test('Codex and Claude price a cost budget from the host-selected model at receipt, so the first task tool is not refused', async t => {
  const f = setup(t, 'codex'),
    c = new Controller(f.config, f.options),
    path = join(f.config.directory, 'rollout.jsonl');
  writeFileSync(
    path,
    JSON.stringify({
      type: 'session_meta',
      payload: { id: 'root', session_id: 'root', cli_version: '0.147.0', model_provider: 'fixture' }
    }) + '\n'
  );
  const base = { session_id: 'root', turn_id: 'turn', transcript_path: path, model: 'model' };
  assert.match(
    (await hook(c, { ...base, hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP $2\nFix it.' })).hookSpecificOutput.additionalContext,
    /^HURRYUP: Active limit: \$2\.00 estimated API cost/
  );
  const b = c.require('root');
  assert.deepEqual(c.runtime.read(b.root).issues, []);
  assert.equal(c.runtime.read(b.root).price.model, 'model');
  const g = setup(t, 'claude'),
    d = new Controller(g.config, g.options),
    saved = { model: process.env.ANTHROPIC_MODEL, base: process.env.ANTHROPIC_BASE_URL };
  t.after(() => {
    for (const [k, v] of [
      ['ANTHROPIC_MODEL', saved.model],
      ['ANTHROPIC_BASE_URL', saved.base]
    ])
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });
  process.env.ANTHROPIC_MODEL = 'model';
  delete process.env.ANTHROPIC_BASE_URL;
  d.install.pricingMap = { 'anthropic/model': { provider: 'fixture', model: 'model' } };
  await hook(d, {
    session_id: 'root',
    prompt_id: 'turn',
    hook_event_name: 'UserPromptSubmit',
    prompt: 'HURRY UP $2\nFix it.'
  });
  assert.deepEqual(d.runtime.read(d.require('root').root).issues, []);
});

test('the reply that reaches the re-ask cap closes the root and stays with it, announced closed; the next user turn is new work', async t => {
  for (const capped of ['List the files.', 'HURRY UP 1m 2m\nHURRY UP fix this soon']) {
    const f = setup(t, 'claude'),
      c = new Controller(f.config, f.options),
      b = c.receive('root', 'turn', 'HURRY UP 1m 2m\nHURRY UP, keep it cheap');
    for (let n = 0; n < CLARIFICATION_CAP - 1; n++) assert.deepEqual(c.receive('root', `reply-${n}`, 'not sure').root, b.root);
    assert.equal(c.runtime.receipt(b.root).awaiting, true);
    const last = c.receive('root', 'last', capped);
    assert.deepEqual(last.root, b.root, capped);
    assert.equal(c.guidance(last), CLOSED_TEXT, capped);
    assert.equal(c.status(last), CLOSED_TEXT);
    assert.equal(c.inactiveTool(last, 'hurryup_clock'), CLOSED_TEXT);
    const closed = c.runtime.receipt(b.root);
    assert.equal(closed.closed.reason, 'clarification-cap');
    assert.equal(closed.state.people.root.active, false);
    assert.ok(f.rows('finish').some(r => r.eventId.startsWith('finish:clarification-cap:')));
    assert.equal(c.event(last, { id: `work:${capped}`, type: 'boundary', work: 'task' }).allow, false, capped);
    assert.equal(c.event(last, { id: 'delegate', type: 'boundary', work: 'delegate' }).allow, false);
    assert.match(c.guidance(last), /blocked.*fresh request.*HURRY UP 30m.*\$2/i);
    const next = c.receive('root', 'new-work', 'List the files.');
    assert.notDeepEqual(next.root, b.root);
    assert.equal(c.runtime.read(next.root), null, 'the new turn has no Hurry Up budget');
  }
});

test('a T3 user message the request already took, delivered again in another run and turn, stays with it (review)', async t => {
  for (const host of ['claude', 'codex']) {
    const f = setup(t, host),
      c = new Controller(f.config, f.options),
      run = n => ({ t3: { thread: 'thread', run: `run${n}`, request: `run${n}`, instance: host } });
    const b = c.receive('root', 'turn', 'HURRY UP 1m 2m\nHURRY UP fix this soon', run(0));
    for (let n = 1; n < CLARIFICATION_CAP; n++) c.receive('root', `reply-${n}`, 'not sure', { reply: `t3:m${n}`, ...run(n) });
    const capped = c.receive('root', 'cap', 'HURRY UP 1m 2m\nHURRY UP fix this soon', { reply: 't3:m8', ...run(8) });
    assert.deepEqual(capped.root, b.root, host);
    assert.equal(c.runtime.receipt(b.root).closed.turn, 't3:m8', host);
    const again = c.receive('root', 'replay', 'HURRY UP 1m 2m\nHURRY UP fix this soon', { reply: 't3:m8', ...run(9) });
    assert.deepEqual([again.root, c.question(again), c.guidance(again)], [b.root, null, CLOSED_TEXT], host);
    assert.deepEqual(c.t3Root('thread', 'run9').root, b.root, host);
    // An answer that set the limit, delivered again, is the same request, not a new one.
    const a = c.receive('other', 'turn', 'HURRY UP 1m 2m\nHURRY UP fix this soon', { t3: { ...run(10).t3, thread: 'other' } });
    c.receive('other', 'answer', 'HURRY UP 5m', { reply: 't3:a1', t3: { ...run(11).t3, thread: 'other' } });
    const replayed = c.receive('other', 'replay', 'HURRY UP 5m', { reply: 't3:a1', t3: { ...run(12).t3, thread: 'other' } });
    assert.deepEqual([replayed.root, c.runtime.receipt(a.root).clarifications.length], [a.root, 1], host);
    // An earlier answer delivered again: its turn carries that answer's text.
    const q = c.receive('third', 'turn', 'HURRY UP 1m 2m\nHURRY UP fix this soon', { t3: { ...run(20).t3, thread: 'third' } });
    c.receive('third', 'unsure', 'not sure', { reply: 't3:u1', t3: { ...run(21).t3, thread: 'third' } });
    c.receive('third', 'answer', 'HURRY UP 5m', { reply: 't3:u2', t3: { ...run(22).t3, thread: 'third' } });
    const earlier = c.receive('third', 'replay', 'not sure', { reply: 't3:u1', t3: { ...run(23).t3, thread: 'third' } });
    assert.deepEqual(
      [earlier.root, earlier.captureHash, c.runtime.receipt(q.root).clarifications.length],
      [q.root, hash('not sure'), 2],
      host
    );
    // The same message id with different text is refused.
    assert.throws(
      () => c.receive('other', 'forged', 'HURRY UP 50m', { reply: 't3:a1', t3: { ...run(13).t3, thread: 'other' } }),
      /reused a reply identity/
    );
  }
});

test("a T3 answer's own turn is read for usage, also once T3 delivers the answer again in another turn (review)", async t => {
  const f = setup(t, 'codex'),
    c = new Controller(f.config, f.options),
    run = n => ({ t3: { thread: 'thread', run: `run${n}`, request: `run${n}`, instance: 'codex' } });
  const b = c.receive('root', 'initial', 'HURRY UP 1m 2m\nHURRY UP spend $1 or $2, then stop and report', run(0));
  c.receive('root', 'answer', 'HURRY UP $1', { reply: 't3:m1', ...run(1) });
  await c.select(c.lookup('root'), { provider: 'fixture', model: 'model' });
  await c.supersede('root', 'replay', 't3:m1');
  const replay = c.receive('root', 'replay', 'HURRY UP $1', { reply: 't3:m1', ...run(2) });
  // The answer's turn writes its usage after the answer is delivered again.
  const tokens = n => ({
    input_tokens: n,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0
  });
  const count = (all, last) => ({
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: tokens(all), last_token_usage: tokens(last) } }
  });
  const path = join(f.config.directory, 'rollout.jsonl');
  writeFileSync(
    path,
    [
      { type: 'session_meta', payload: { id: 'root', cli_version: '0.157.0', model_provider: 'fixture' } },
      { type: 'turn_context', payload: { turn_id: 'answer', model: 'model' } },
      { type: 'token_usage_record', payload: { thread_id: 'root', turn_id: 'answer', response_id: 'late', usage: tokens(2000000) } },
      count(2000000, 2000000),
      { type: 'turn_context', payload: { turn_id: 'replay', model: 'model' } },
      { type: 'response_item', payload: { type: 'function_call', call_id: 'work' } },
      { type: 'token_usage_record', payload: { thread_id: 'root', turn_id: 'replay', response_id: 'current', usage: tokens(50) } },
      count(2000050, 50)
    ]
      .map(r => JSON.stringify(r) + '\n')
      .join('')
  );
  await syncTranscript(
    c,
    replay,
    { hook_event_name: 'PreToolUse', turn_id: 'replay', tool_use_id: 'work', transcript_path: path },
    { env: {} }
  );
  const state = c.runtime.read(b.root),
    spent = total(state.ledger, state.expected);
  assert.deepEqual([spent.amount, spent.known], ['2000050000', true]);
});
test('status reports elapsed time as of now while work is active, and as recorded once it finished (Astra review)', t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'hurryup-status-now '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let ms = 1000;
  const runtime = new Runtime({ store: new Store(join(dir, 'store')), now: () => ({ wall: ms, mono: ms, boot: 'b' }) }),
    root = { host: 'x', turn: 't', agent: 'root' };
  runtime.prepare(root, 'HURRY UP 5m\nfix the parser.', { capabilities: { steer: true } });
  assert.match(runtime.summary(root, 'status'), /Elapsed: 0s of 5m/);
  ms += 120000;
  assert.match(runtime.summary(root, 'status'), /Elapsed: 2m of 5m/, 'two minutes later, with no event in between');
  runtime.event(root, { id: 'done', type: 'finish', agent: 'root', epoch: 0, controlGeneration: 0 });
  ms += 600000;
  assert.match(runtime.summary(root, 'status'), /Elapsed: 2m of 5m/, 'a finished request keeps its recorded time');
});
