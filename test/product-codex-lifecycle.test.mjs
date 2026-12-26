import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { writeFileSync, truncateSync, statSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { uninstall, status } from '../installer/lifecycle.mjs';
import { hash } from '../src/value.mjs';
import { codexParticipant, nativeTurn } from '../integrations/codex-lifecycle.mjs';
import { hook } from '../integrations/hooks.mjs';
import { setDeadline, timeLeft } from '../src/store.mjs';
import { fixture as direct, installedFixture as fixture } from './codex-test-helpers.mjs';

// Synthetic shapes from tagged Codex 0.147.0 hook_runtime.rs and protocol.rs.
// These installed-entry tests are deterministic regressions, not native evidence.
test('Codex 0.177: review_only leaves no terminal or spawn waiting for a result, even with nested tool fields', t => {
  const f = fixture(t, false);
  const review = {
    ...f.root,
    hook_event_name: 'PreToolUse',
    review_only: true,
    parent_tool_use_id: 'outer',
    workspace_cwd: f.dir,
    tool_target_is_remote: true
  };
  const terminal = { ...review, tool_name: 'Bash', tool_use_id: 'shell', tool_input: { command: 'bash' } };
  const spawn = { ...review, tool_name: 'collaborationspawn_agent', tool_use_id: 'spawn', tool_input: { message: 'work' } };
  for (const call of [terminal, spawn]) assert.notEqual(f.send(call).hookSpecificOutput?.permissionDecision, 'deny');
  assert.deepEqual(f.c.bindings.read({ codexTerminals: 'family' }) ?? {}, {});
  assert.deepEqual(f.c.bindings.read({ codexSpawns: 'family' }) ?? {}, {});
  const next = { ...f.root, turn_id: 'next' };
  const out = f.send({ ...next, hook_event_name: 'UserPromptSubmit', prompt: 'HURRYUP 5m' });
  assert.match(out.hookSpecificOutput.additionalContext, /Active limit: 5m/);
  assert.equal(f.send({ ...terminal, ...next, tool_use_id: 'checked' }).hookSpecificOutput.permissionDecision, 'deny');
  // An actual call with the same outer id still joins by the native thread, turn and inner call.
  f.send({ ...spawn, ...next, review_only: false });
  const child = f.nativeChild('child', 'family', 'child-turn', { cli_version: '0.177.3' }, { parentTurn: 'next' });
  f.send({ ...child, hook_event_name: 'SubagentStart' });
  f.send({ ...spawn, ...next, review_only: false, hook_event_name: 'PostToolUse', tool_response: { agent_id: 'child' } });
  assert.deepEqual(f.c.require('child').root, f.c.require('family', 'next').root);
  assert.equal(f.c.bindings.read({ codexSpawns: 'family' })[hash('spawn')].child, 'child');
});

test('Codex 0.177: a review_only hook adds no transcript cost expectation for the reviewed tool', t => {
  const f = fixture(t, false),
    next = { ...f.root, turn_id: 'cost' };
  f.send({ ...next, hook_event_name: 'UserPromptSubmit', prompt: 'HURRYUP $5' });
  const { root } = f.c.require('family', 'cost'),
    before = f.c.runtime.read(root);
  f.send({
    ...next,
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'true' },
    tool_use_id: 'review',
    review_only: true
  });
  const after = f.c.runtime.read(root);
  assert.deepEqual(after.expected, before.expected);
  assert.deepEqual(after.inflight, before.inflight);
});

test('installed Codex child start binds its own turn to admitted parent before native spawn response', t => {
  const f = fixture(t);
  f.spawn();
  const child = f.nativeChild();
  const output = f.send({ ...child, hook_event_name: 'SubagentStart' });
  assert.match(output.hookSpecificOutput.additionalContext, /share the original root/);
  const b = f.c.require('child', 'child-turn');
  assert.deepEqual(b.root, f.binding.root);
  assert.equal(b.parent, f.binding.agent);
  const childPrompt = f.send({ ...child, hook_event_name: 'UserPromptSubmit', prompt: 'HURRYUP 2h' });
  assert.equal(childPrompt.systemMessage, undefined);
  assert.match(childPrompt.hookSpecificOutput.additionalContext, /helper sharing/);
  f.spawned();
  f.send({ ...child, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'child-tool', tool_input: { command: 'true' } });
  f.send({ ...child, transcript_path: null, agent_transcript_path: child.transcript_path, hook_event_name: 'SubagentStop' });
  assert.equal(f.c.active(b), false);
  assert.equal(f.c.active(f.binding), true);
  assert.equal(f.records().filter(r => r.kind === 'capture').length, 1);
  const attached = f.records().filter(r => r.kind === 'attach');
  assert.equal(attached.length, 1);
  assert.equal(attached[0].parent, hash('family'));
  assert.equal(attached[0].participant, hash('child'));
  assert.equal(f.records().find(r => r.eventId === 'PreToolUse:child-tool').participant, hash('child'));
  assert.equal(f.c.runtime.read(b.root).intent.limits.timeMs, 300000);
  f.send({ ...f.root, hook_event_name: 'Stop' });
  assert.equal(status(f.options, f.deps).active, false);
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

test('installed Codex binds a child spawned through the collaboration tool namespace', t => {
  // Live Codex 0.147.0 (functional run, orchestrator) advertised spawn_agent under the 'collaboration' namespace and its hooks
  // named it 'collaborationspawn_agent'. The spawn was then classed as task work and the child never joined the root's limit.
  for (const tool of ['collaborationspawn_agent', 'collaboration.spawn_agent']) {
    const f = fixture(t);
    f.spawn(f.root, 'spawn', tool);
    const pre = f.records().find(r => r.kind === 'boundary' && r.eventId === 'PreToolUse:spawn');
    assert.equal(pre.policy.work, 'delegate', tool);
    const child = f.nativeChild();
    f.send({ ...child, hook_event_name: 'SubagentStart' });
    f.spawned('child', f.root, 'spawn', tool);
    const b = f.c.require('child', 'child-turn');
    assert.deepEqual(b.root, f.binding.root, tool);
    assert.equal(f.records().filter(r => r.kind === 'attach').length, 1, tool);
  }
});

test('installed Codex SessionEnd finishes the root and a helper the exiting process left running', t => {
  // Live Codex 0.147.0 exec orchestrator: the root answered while its helper was mid-request; exec exited, the helper never
  // sent SubagentStop, and uninstall refused with 'active'. Codex 0.147.0 does send SessionEnd (hook_runtime session_end).
  const f = fixture(t);
  f.spawn();
  const child = f.nativeChild();
  f.send({ ...child, hook_event_name: 'SubagentStart' });
  f.spawned();
  const b = f.c.require('child', 'child-turn');
  f.send({ ...f.root, hook_event_name: 'Stop' });
  assert.equal(f.c.active(f.binding), false);
  assert.equal(f.c.active(b), true);
  assert.throws(() => uninstall(f.options, f.deps), /active or unsettled/);
  f.send({ session_id: 'family', hook_event_name: 'SessionEnd', reason: 'other' });
  assert.equal(f.c.active(b), false);
  assert.equal(status(f.options, f.deps).active, false);
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

test('installed Codex SessionEnd without a prior Stop still finishes the root (no TDZ crash from the terminal-record cleanup)', t => {
  // A limit is set, the turn never gets a Stop (Codex exec exited), then SessionEnd arrives: the hook must finish the root, not
  // throw. It regressed when the SessionEnd cleanup read `session` (a const declared below the block) before it was defined.
  const f = fixture(t);
  const end = f.send({ session_id: 'family', hook_event_name: 'SessionEnd', reason: 'other' });
  assert.deepEqual(end, {}, 'SessionEnd returns cleanly, not a hook failure');
  assert.equal(f.c.active(f.binding), false, 'the root with no Stop is finished at SessionEnd');
  assert.equal(status(f.options, f.deps).active, false);
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

test('installed Codex native post-spawn fallback attaches an inactive child without new budget or steering', t => {
  const f = fixture(t, false);
  f.spawn();
  f.spawned();
  const child = f.nativeChild();
  assert.deepEqual(f.send({ ...child, hook_event_name: 'SubagentStart' }), {});
  assert.deepEqual(f.send({ ...child, hook_event_name: 'UserPromptSubmit', prompt: 'HURRYUP 2h' }), {});
  f.send({ ...child, hook_event_name: 'SubagentStop', agent_transcript_path: child.transcript_path });
  f.send({ ...f.root, hook_event_name: 'Stop' });
  assert.equal(f.records().filter(r => r.kind === 'attach').length, 1);
  assert.equal(f.records().filter(r => r.kind === 'capture').length, 1);
  assert.equal(f.records().filter(r => r.kind === 'steer').length, 0);
  assert.equal(f.c.runtime.read(f.binding.root), null);
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

test('Codex native close result settles an attached child if its stop hook was missed, never a foreign root', t => {
  const f = fixture(t);
  f.spawn();
  f.spawned();
  const child = f.c.require('child');
  assert.equal(f.c.active(child), true);
  const close = {
    ...f.root,
    hook_event_name: 'PostToolUse',
    tool_name: 'multi_agent_v1close_agent',
    tool_use_id: 'close',
    tool_input: { target: 'child' }
  };
  f.send({ ...close, tool_response: { error: 'failed' } });
  assert.equal(f.c.active(child), true);
  f.send({ ...close, tool_use_id: 'close-ok', tool_response: { previous_status: { completed: 'synthetic result' } } });
  assert.equal(f.c.active(child), false);
  assert.equal(f.c.active(f.binding), true);
  const foreign = f.c.receive('foreign-root', 'turn', 'HURRYUP 5m');
  const foreignChild = f.c.attach(foreign, 'foreign-child');
  f.send({
    ...close,
    tool_use_id: 'close-foreign',
    tool_input: { target: 'foreign-child' },
    tool_response: { previous_status: 'running' }
  });
  assert.equal(f.c.active(foreignChild), true);
});

test('Codex v2: a child starting after the native task-name result still joins its admitted root', t => {
  const f = fixture(t),
    tool = 'collaborationspawn_agent';
  f.spawn(f.root, 'spawn', tool);
  f.send({
    ...f.root,
    hook_event_name: 'PostToolUse',
    tool_name: tool,
    tool_use_id: 'spawn',
    tool_response: { task_name: '/root/review' }
  });
  const child = f.nativeChild('child', 'family', 'child-turn', { cli_version: '0.166.0', agent_path: '/root/review' });
  const output = f.send({ ...child, hook_event_name: 'SubagentStart' });
  assert.match(output.hookSpecificOutput?.additionalContext ?? '', /share the original root/);
  assert.deepEqual(f.c.require('child').root, f.binding.root);
  assert.equal(f.records().filter(r => r.kind === 'capture').length, 1);
  const foreign = f.nativeChild('foreign', 'family', 'foreign-turn', { agent_path: '/root/other' });
  assert.equal(f.send({ ...foreign, hook_event_name: 'SubagentStart' }).continue, false);
  assert.equal(f.c.lookup('foreign'), null);
  const reused = f.nativeChild('reused', 'family', 'reused-turn', { agent_path: '/root/review' });
  assert.equal(f.send({ ...reused, hook_event_name: 'SubagentStart' }).continue, false);
  assert.equal(f.c.lookup('reused'), null);
});

for (const firstStart of ['early', 'late'])
  for (const nextStart of ['early', 'late']) {
    test(`Codex v2: a reused task name joins the new limit (${firstStart} first start, ${nextStart} next start)`, t => {
      const f = fixture(t),
        tool = 'collaborationspawn_agent',
        path = '/root/review';
      const result = (parent, call) =>
        f.send({ ...parent, hook_event_name: 'PostToolUse', tool_name: tool, tool_use_id: call, tool_response: { task_name: path } });
      const start = (child, turn) => {
        const input = f.nativeChild(child, 'family', turn, { cli_version: '0.166.0', agent_path: path });
        const output = f.send({ ...input, hook_event_name: 'SubagentStart' });
        assert.notEqual(output.continue, false);
        assert.match(output.hookSpecificOutput?.additionalContext ?? '', /share the original root/);
      };
      const spawn = (parent, call, child, turn, order) => {
        f.spawn(parent, call, tool);
        if (order === 'early') start(child, turn);
        result(parent, call);
        if (order === 'late') start(child, turn);
        const row = f.c.bindings.read({ codexSpawns: 'family' })[hash(call)];
        assert.equal(row.child, child, 'each spawn consumes its child path regardless of callback order');
        assert.deepEqual(f.c.bindings.read({ codexSpawns: 'family' }).starts ?? {}, {}, 'the early start is consumed');
      };
      spawn(f.root, 'spawn', 'child', 'child-turn', firstStart);
      const oldChild = f.c.require('child');
      assert.deepEqual(oldChild.root, f.binding.root);
      f.send({
        ...f.root,
        hook_event_name: 'PostToolUse',
        tool_name: 'collaborationclose_agent',
        tool_use_id: 'close',
        tool_input: { target: path },
        tool_response: { previous_status: 'running' }
      });
      assert.equal(f.c.active(oldChild), false, 'native close by task path settles the first child');
      f.send({ ...f.root, hook_event_name: 'Stop' });
      const newer = { ...f.root, turn_id: 'new-turn' };
      f.send({ ...newer, hook_event_name: 'UserPromptSubmit', prompt: 'HURRYUP 2m' });
      const newRoot = f.c.require('family');
      assert.notDeepEqual(newRoot.root, f.binding.root);
      spawn(newer, 'new-spawn', 'new-child', 'new-child-turn', nextStart);
      const newChild = f.c.require('new-child');
      assert.deepEqual(newChild.root, newRoot.root);
      assert.equal(f.c.runtime.read(newChild.root).intent.limits.timeMs, 120000);
      f.send({
        session_id: 'family',
        agent_id: 'new-child',
        turn_id: 'new-child-turn',
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_use_id: 'new-child-tool',
        tool_input: { command: 'true' }
      });
      const boundary = f.records().find(r => r.eventId === 'PreToolUse:new-child-tool');
      assert.equal(boundary.root, hash(newRoot.root), 'the reused helper spends the new request');
      assert.equal(boundary.participant, hash('new-child'));
    });
  }

test('Codex child input recovers a missing start callback and nested children use direct native parentage', t => {
  const f = fixture(t);
  f.spawn();
  const child = f.nativeChild();
  f.send({ ...child, hook_event_name: 'UserPromptSubmit', prompt: 'work' });
  f.spawned();
  f.spawn(child, 'nested-spawn');
  const grandchild = f.nativeChild('grandchild', 'child', 'grandchild-turn');
  f.send({ ...grandchild, hook_event_name: 'SubagentStart' });
  f.spawned('grandchild', child, 'nested-spawn');
  const b = f.c.require('grandchild');
  assert.equal(b.parent, 'child');
  assert.deepEqual(b.root, f.binding.root);
  assert.equal(f.records().filter(r => r.kind === 'attach').length, 2);
});

test('Codex child attachment uses recorded spawn root, not a newer user turn in the parent session', t => {
  const f = fixture(t);
  f.spawn();
  f.send({ ...f.root, turn_id: 'new-turn', hook_event_name: 'UserPromptSubmit', prompt: 'New ordinary work' });
  f.send({ ...f.nativeChild(), hook_event_name: 'SubagentStart' });
  assert.deepEqual(f.c.require('child').root, f.binding.root);
  assert.notDeepEqual(f.c.require('family').root, f.binding.root);
});

test('Codex fails closed on unadmitted, foreign or ambiguous child parentage and never captures child input as root', t => {
  const f = fixture(t),
    child = f.nativeChild();
  const rejected = f.send({
    ...child,
    hook_event_name: 'UserPromptSubmit',
    prompt: 'HURRYUP 2h',
    tool_input: { parent_thread_id: 'family' }
  });
  assert.equal(rejected.decision, 'block');
  assert.equal(f.c.lookup('child'), null);
  f.spawn();
  const wrong = f.nativeChild('foreign', 'family', 'child-turn', { session_id: 'another-family' });
  assert.equal(f.send({ ...wrong, hook_event_name: 'SubagentStart' }).continue, false);
  assert.equal(f.c.lookup('foreign'), null);
  f.send({ ...f.root, turn_id: 'new-turn', hook_event_name: 'UserPromptSubmit', prompt: 'New ordinary work' });
  f.spawn({ ...f.root, turn_id: 'new-turn' }, 'second-spawn');
  assert.equal(f.send({ ...child, hook_event_name: 'SubagentStart' }).continue, false);
  assert.equal(f.c.lookup('child'), null);
  assert.equal(f.records().filter(r => r.kind === 'capture').length, 2);
});

test('Codex Stop/Stop/Stop never blocks and never loops: an active root finishes, an ask root returns its question', t => {
  // Live regression: Codex 0.147.0 re-runs the model on every Stop block. A pending interpretation once looped 40 requests
  // past its limit, and the pending root then blocked uninstall ('active'). The reading is decided at receipt; Stop never blocks.
  const f = fixture(t, false),
    next = { session_id: 'family', turn_id: 'hurry-turn' };
  const announced = f.send({
    ...next,
    hook_event_name: 'UserPromptSubmit',
    prompt: 'HURRY UP 60s $0.05\nFinish within 60 seconds or $0.05 estimated API cost.'
  });
  assert.match(announced.hookSpecificOutput.additionalContext, /^HURRYUP: Active limit: 1m or \$0\.05 estimated API cost, whichever first/);
  assert.equal(
    announced.systemMessage,
    'HURRYUP: 1m or $0.05 estimated API cost limit active · 6s or $0.005 estimated API cost reserved for wrap-up.'
  );
  const b = f.c.require('family', 'hurry-turn');
  assert.deepEqual(f.c.runtime.read(b.root).intent.limits, { timeMs: 60000, cost: '50000000' });
  for (const stop_hook_active of [false, true, true]) {
    const out = f.send({ ...next, hook_event_name: 'Stop', stop_hook_active, last_assistant_message: 'partial' });
    assert.equal(out.decision, undefined);
    assert.match(out.systemMessage, /^Result: best available result/);
  }
  assert.equal(
    new Set(
      f
        .records()
        .filter(r => r.kind === 'finish' && r.participant === hash('family'))
        .map(r => r.eventId)
    ).size,
    1,
    'one finish event; repeated Stops replay it'
  );
  const ask = { session_id: 'family', turn_id: 'ask-turn' };
  f.send({ ...ask, hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 1m 2m\nHURRY UP and spend $3 or $5 on this.' });
  for (const stop_hook_active of [false, true, true]) {
    const out = f.send({ ...ask, hook_event_name: 'Stop', stop_hook_active, last_assistant_message: 'Which limit?' });
    assert.equal(out.decision, undefined);
    assert.match(out.systemMessage, /Waiting for the user's answer: Which limits should apply\?/);
  }
  assert.equal(status(f.options, f.deps).active, false);
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

test('an untested Codex version (after an auto-update) enforces a limit and names the version; other prompts are untouched', t => {
  const f = fixture(t, false),
    dir = join(f.deps.env.HOME);
  const rollout = (turn, version) => {
    const path = join(dir, `rollout-${turn}.jsonl`);
    writeFileSync(
      path,
      JSON.stringify({ type: 'session_meta', payload: { id: 'family', session_id: 'family', cli_version: version } }) + '\n'
    );
    return path;
  };
  const plain = f.send({
    session_id: 'family',
    turn_id: 'plain',
    transcript_path: rollout('plain', '0.161.0'),
    hook_event_name: 'UserPromptSubmit',
    prompt: 'Fix the parser.'
  });
  assert.deepEqual(plain, {}, 'no limit: nothing added, nothing blocked');
  const limited = f.send({
    session_id: 'family',
    turn_id: 'limited',
    transcript_path: rollout('limited', '0.161.0'),
    hook_event_name: 'UserPromptSubmit',
    prompt: 'HURRY UP 5m\nFix the parser.'
  });
  assert.equal(limited.decision, undefined, 'the prompt is not blocked with an error');
  assert.match(
    limited.hookSpecificOutput.additionalContext,
    /^HURRYUP: Active limit: 5m\b.*Hurry Up has not been tested with codex 0\.161\.0 .* and enforces this limit anyway\./
  );
  assert.doesNotMatch(limited.hookSpecificOutput.additionalContext, /Blocked until resolved/);
  const tested = f.send({
    session_id: 'family',
    turn_id: 'tested',
    transcript_path: rollout('tested', '0.157.0'),
    hook_event_name: 'UserPromptSubmit',
    prompt: 'HURRY UP 5m\nFix the parser.'
  });
  assert.match(tested.hookSpecificOutput.additionalContext, /^HURRYUP: Active limit: 5m/);
  assert.doesNotMatch(tested.hookSpecificOutput.additionalContext, /has not been tested/);
});

test("Codex: the user's answer in request_user_input answers Hurry Up's question within the turn", t => {
  const f = fixture(t, false),
    ask = { session_id: 'family', turn_id: 'ask-turn' };
  f.send({ ...ask, hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 1m 2m\nHURRY UP and spend $3 or $5 on this.' });
  const b = f.c.require('family', 'ask-turn'),
    input = {
      questions: [
        {
          id: 'limit',
          header: 'Limit',
          question: 'Which spending limit, $1 or $3?',
          options: [
            { label: '$3', description: '' },
            { label: 'HURRY UP $5', description: '' }
          ]
        }
      ]
    };
  assert.equal(
    f.send({ ...ask, hook_event_name: 'PreToolUse', tool_name: 'request_user_input', tool_use_id: 'form', tool_input: input })
      .hookSpecificOutput?.permissionDecision,
    undefined
  );
  const answered = f.send({
    ...ask,
    hook_event_name: 'PostToolUse',
    tool_name: 'request_user_input',
    tool_use_id: 'form',
    tool_input: input,
    tool_response: JSON.stringify({ answers: { limit: { answers: ['HURRY UP $5'] } } })
  });
  assert.match(answered.hookSpecificOutput.additionalContext, /^HURRYUP: Active limit: \$5\.00 estimated API cost/);
  assert.equal(answered.systemMessage, undefined, 'Codex shows no systemMessage');
  assert.equal(f.c.runtime.receipt(b.root).awaiting, false);
  assert.equal(f.c.runtime.read(b.root).intent.limits.cost, '5000000000');
  f.send({ ...ask, hook_event_name: 'Stop', stop_hook_active: false });
});

test('Codex: a steer keeps the turn (never refused); a turn Codex starts on its own continues the request; a new prompt ends an interrupted one', t => {
  // Codex 0.157.0+: Enter during a turn steers it, and its UserPromptSubmit carries the active turn's id. A /goal continuation
  // or a message waking an agent starts a turn with no UserPromptSubmit. An interrupted turn gets no Stop.
  const f = fixture(t),
    root = f.root;
  const steer = f.send({ ...root, hook_event_name: 'UserPromptSubmit', prompt: 'Also run the tests.' });
  assert.equal(steer.systemMessage, undefined, 'a steer does not activate a second limit');
  assert.equal(steer.decision, undefined, "a refused steer would end Codex's turn without Stop");
  assert.equal(f.records().filter(r => r.kind === 'continuation' && r.reason === 'root-steer').length, 1);
  f.send({ ...root, hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(f.c.active(f.binding), false);
  const goal = { session_id: 'family', turn_id: 'goal-turn' };
  const tool = f.send({
    ...goal,
    hook_event_name: 'PreToolUse',
    tool_name: 'shell',
    tool_use_id: 'goal-call',
    tool_input: { command: ['ls'] }
  });
  assert.notEqual(tool.hookSpecificOutput?.permissionDecision, 'deny', 'not refused as an unseen request');
  const continued = f.c.require('family', 'goal-turn');
  assert.deepEqual(continued.root, f.binding.root);
  assert.equal(f.c.active(continued), true);
  f.send({ ...root, hook_event_name: 'Stop', stop_hook_active: false });
  assert.equal(f.c.active(continued), true, 'a late Stop of the earlier turn does not end the continued one');
  f.send({ session_id: 'family', turn_id: 'next', hook_event_name: 'UserPromptSubmit', prompt: 'Ordinary work' });
  assert.equal(f.c.active(continued), false, 'the next prompt ended the turn that got no Stop');
  assert.equal(status(f.options, f.deps).active, false);
});

test('Codex reads the first complete session metadata before large or malformed usage, and still blocks unknown cost', async t => {
  const f = await direct(t, false),
    path = join(f.dir, 'large.jsonl');
  const input = { hook_event_name: 'UserPromptSubmit', turn_id: 'large-turn', session_id: 'family', transcript_path: path };
  writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { session_id: 'family', id: 'native' } }) + '\ninvalid usage\n');
  truncateSync(path, 33 * 1024 * 1024);
  assert.equal(codexParticipant(input), 'native');
  assert.throws(() => codexParticipant({ ...input, session_id: 'wrong' }), /session does not match/);
  await hook(f.c, { ...input, prompt: 'HURRY UP $5' });
  const b = f.c.lookup('native');
  assert.ok(f.c.runtime.read(b.root).expected.length);
  assert.equal((await f.c.boundary(b, { id: 'task', work: 'task' }, { steer: async () => true })).allow, false);
});
test('Codex waits briefly for a delayed rollout, then uses the verified participant', async t => {
  const f = await direct(t, false),
    path = join(f.dir, 'delayed.jsonl');
  const input = {
    hook_event_name: 'UserPromptSubmit',
    turn_id: 'late',
    session_id: 'family',
    transcript_path: path,
    prompt: 'HURRY UP 2m'
  };
  const timer = setTimeout(
    () => writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { session_id: 'family', id: 'late-thread' } }) + '\n'),
    30
  );
  t.after(() => clearTimeout(timer));
  await hook(f.c, input);
  assert.equal(f.c.require('late-thread').agent, 'late-thread');
});

const turnTranscript = (turn, id = 'child') =>
  [
    { type: 'session_meta', payload: { session_id: 'family', id } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: turn } }
  ]
    .map(row => JSON.stringify(row) + '\n')
    .join('');

test('nativeTurn skips unchanged transcript reads and sees a delayed append', async t => {
  const f = await direct(t, false),
    path = join(f.dir, 'native-turn-delayed.jsonl'),
    appended = JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-new' } }) + '\n';
  writeFileSync(path, turnTranscript('turn-old'));
  const writer = new Worker(
    `
      const { parentPort, workerData } = require('node:worker_threads');
      const { appendFileSync } = require('node:fs');
      parentPort.postMessage('ready');
      setTimeout(() => appendFileSync(workerData.path, workerData.row), 120);
    `,
    { eval: true, workerData: { path, row: appended } }
  );
  t.after(async () => {
    const exited = new Promise(resolve => writer.once('exit', resolve));
    await writer.terminate();
    await exited;
  });
  await new Promise((resolve, reject) => {
    writer.once('message', resolve);
    writer.once('error', reject);
  });

  const originalReadSync = fs.readSync;
  let fullReads = 0;
  fs.readSync = (...args) => {
    fullReads++;
    return originalReadSync(...args);
  };
  syncBuiltinESMExports();
  let found;
  try {
    found = nativeTurn(path, 'child', 'turn-new');
  } finally {
    fs.readSync = originalReadSync;
    syncBuiltinESMExports();
  }

  assert.equal(found?.turn, 'turn-new');
  assert.ok(fullReads >= 1 && fullReads <= 3, `expected stat caching to keep full reads between 1 and 3, got ${fullReads}`);
});

test('nativeTurn detects a same-size transcript replacement', async t => {
  const f = await direct(t, false),
    path = join(f.dir, 'native-turn-replaced.jsonl'),
    before = turnTranscript('turn-old'),
    after = turnTranscript('turn-new');
  assert.equal(Buffer.byteLength(before), Buffer.byteLength(after));
  writeFileSync(path, before);
  const oldInode = fs.lstatSync(path, { bigint: true }).ino;
  const oldSize = statSync(path).size;
  const writer = new Worker(
    `
      const { parentPort, workerData } = require('node:worker_threads');
      const { writeFileSync, renameSync } = require('node:fs');
      parentPort.postMessage('ready');
      setTimeout(() => {
        const next = workerData.path + '.next';
        writeFileSync(next, workerData.data);
        renameSync(next, workerData.path);
      }, 120);
    `,
    { eval: true, workerData: { path, data: after } }
  );
  t.after(async () => {
    const exited = new Promise(resolve => writer.once('exit', resolve));
    await writer.terminate();
    await exited;
  });
  await new Promise((resolve, reject) => {
    writer.once('message', resolve);
    writer.once('error', reject);
  });
  const found = nativeTurn(path, 'child', 'turn-new');
  assert.equal(found?.turn, 'turn-new');
  assert.equal(statSync(path).size, oldSize, 'replacement stays the same size');
  assert.notEqual(fs.lstatSync(path, { bigint: true }).ino, oldInode, 'replacement changes the file identity');
});

test('nativeTurn stops polling when the hook deadline arrives', async t => {
  const f = await direct(t, false),
    path = join(f.dir, 'native-turn-deadline.jsonl');
  writeFileSync(path, turnTranscript('turn-old'));
  const started = performance.now();
  setDeadline(started + 1200);
  try {
    assert.equal(nativeTurn(path, 'child', 'turn-missing'), null);
  } finally {
    setDeadline();
  }
  assert.ok(performance.now() - started < 1000, 'nativeTurn leaves time for the hook response');
});

test('Codex SessionEnd shortens its deadline before lookup and restores the caller budget', async t => {
  const f = await direct(t),
    c = f.c;
  const lookup = c.lookup.bind(c),
    before = timeLeft(7000);
  let first;
  t.mock.method(c, 'lookup', (...args) => {
    first ??= timeLeft(7000);
    return lookup(...args);
  });
  await hook(c, { hook_event_name: 'SessionEnd', session_id: 'family', reason: 'other' });
  assert.ok(first <= 2400);
  assert.equal(timeLeft(7000), before);
  assert.equal(c.active(f.binding), false);
});
