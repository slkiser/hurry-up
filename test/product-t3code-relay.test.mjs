import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hook } from '../integrations/hooks.mjs';
import { handle } from '../integrations/antigravity.mjs';
import { T3_DRIVERS } from '../integrations/t3.mjs';
import { emptyTokens, exclusiveTokens } from '../integrations/common.mjs';
import { snapshot } from '../src/pricing.mjs';
import { hash, usd } from '../src/value.mjs';
import { authorizeRelay, consumeRelay, shortcut } from '../integrations/t3-relay.mjs';
import { controller, nextCall, SCHEMA, t3, temp, turn } from './t3-test-helpers.mjs';

const top = { lineage: { parentThreadId: null, relationshipToParent: null } };
const local = { createdBy: 'agent', creationSource: 'mcp', senderThreadId: 'lead' };
const peer = { environmentId: 'other', threadId: 'there', title: 'Lead' };
const remote = { createdBy: 'agent', creationSource: 'mcp', linkedSender: peer };
const task = 'HURRY UP 5m\nCheck the changes.';
const wrapped = (text, sender = 'lead') => `[T3 Code: the agent in T3 thread "${sender}" sent this message, not the user.]\n\n${text}`;
const launch = 't3_thread_launch',
  send = 't3_thread_send';

function fixture(t, host = 'claude', { environment = true, sender = top, receiver = top } = {}) {
  const dir = temp(t),
    store = t3(dir),
    c = controller(dir, store, host, host);
  const driver = T3_DRIVERS[host];
  c.hostLookup = null;
  if (environment) writeFileSync(join(store.stateDir, 'environment-id'), 'here\n');
  if (sender) store.thread('lead', sender);
  if (receiver) store.thread('target', receiver);
  let now = 1000;
  c.runtime.now = () => ({ wall: now, mono: now, boot: 'boot' });
  const receipt = (session = 'target') => c.runtimeFor(c.lookup(session)).receipt(c.lookup(session).root);
  const prompt = (session, text, step = 0) => {
    if (host !== 'antigravity')
      return hook(c, {
        hook_event_name: 'UserPromptSubmit',
        session_id: session,
        turn_id: String(step),
        prompt_id: String(step),
        prompt: text,
        cwd: dir
      });
    const transcriptPath = join(dir, session);
    writeFileSync(
      transcriptPath,
      JSON.stringify({ step_index: step, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` })
    );
    return handle(c, {
      hook_event_name: 'PreInvocation',
      conversationId: session,
      workspacePaths: [dir],
      transcriptPath,
      invocationNum: 0,
      initialNumSteps: step + 1
    });
  };
  const start = (thread, text, fields = {}, delivered = text, ordinal = 1) => {
    turn(store, { thread, native: thread, run: thread + ordinal, driver, ordinal, text, ...fields });
    return prompt(thread, delivered, ordinal - 1);
  };
  const steer = (text, fields = local, delivered = text, step = 1) => {
    store.message({ thread: 'target', run: 'target1', id: 'steer-' + step, text, ...fields });
    return prompt('target', delivered, step);
  };
  const call = async (name, args, { proxy = false, session = 'lead', id = nextCall(), preview = false, step = 0 } = {}) => {
    if (proxy) {
      args = { name, arguments: args };
      name = 'tool_call';
    }
    if (host === 'antigravity') {
      const toolCall = proxy
        ? { name: 'call_mcp_tool', args: { ServerName: 't3-code', ToolName: name, Arguments: args } }
        : { name: 'mcp_t3-code_' + name, args };
      return (await handle(c, { hook_event_name: 'PreToolUse', conversationId: session, stepIdx: id, workspacePaths: [dir], toolCall }))
        .decision;
    }
    const out = await hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: session,
      prompt_id: String(step),
      turn_id: String(step),
      cwd: dir,
      tool_name: 'mcp__t3_code__' + name,
      tool_input: args,
      tool_use_id: 'call-' + id,
      review_only: preview
    });
    return out.hookSpecificOutput?.permissionDecision;
  };
  return {
    c,
    dir,
    store,
    receipt,
    prompt,
    start,
    steer,
    call,
    advance: ms => {
      now += ms;
    }
  };
}

for (const host of ['claude', 'codex', 'antigravity']) {
  for (const proxy of [false, true]) {
    test(`${host}: ${proxy ? 'proxied' : 'direct'} local launch arms once across hook re-entry`, async t => {
      const f = fixture(t, host);
      await f.start('lead', 'Launch the review.');
      const options = { proxy, id: nextCall() };
      for (let n = 0; n < 2; n++) assert.equal(await f.call(launch, { message: task, environmentId: ' here ' }, options), undefined);
      await f.start('target', task, local, wrapped(task));
      const original = f.receipt();
      assert.deepEqual(original.state?.intent.limits, { timeMs: 300000 });
      f.advance(5000);
      await f.prompt('target', wrapped(task));
      assert.equal(f.receipt().binding, original.binding);
      assert.deepEqual(f.receipt().state.start, original.received);
      f.store.thread('replay', top);
      await f.start('replay', task, local);
      assert.equal(f.receipt('replay').state, null);
    });
    test(`${host}: ${proxy ? 'proxied' : 'direct'} local send arms a steer from the original start`, async t => {
      const f = fixture(t, host);
      await f.start('target', 'Begin.');
      const before = f.receipt();
      await f.start('lead', 'Send a time limit.');
      f.advance(45000);
      assert.equal(await f.call(send, { message: task, threadId: ' target ' }, { proxy }), undefined);
      await f.steer(wrapped(task));
      const r = f.receipt();
      assert.equal(r.binding, before.binding);
      assert.equal(r.state?.intent.limits.timeMs, 300000);
      assert.deepEqual(r.state.start, before.received);
      assert.equal(r.state.elapsed, 45000);
    });
  }
  test(`${host}: linked launch with linkOrigin and no local sender`, async t => {
    const f = fixture(t, host, { receiver: { ...top, linkOrigin: peer } });
    await f.start('target', task, remote, wrapped(task, 'there'));
    assert.equal(f.receipt().state?.intent.limits.timeMs, 300000);
  });
  test(`${host}: linked steer counts elapsed time including an already passed deadline`, async t => {
    const f = fixture(t, host);
    await f.start('target', 'Check it.');
    const before = f.receipt();
    f.advance(301000);
    await f.steer(wrapped(task, 'there'), remote);
    const r = f.receipt();
    assert.equal(r.binding, before.binding);
    assert.equal(r.state?.elapsed, 301000);
    assert.ok(r.state.triggered);
  });
}

test('A targeted grant survives a different sender, thread or body, then accepts only the intended message', async t => {
  const f = fixture(t);
  await f.start('lead', 'Tell the target.');
  await f.call(send, { threadId: 'target', message: task.replace('\n', '\r\n') });
  f.store.thread('other', top);
  await f.start('other', task, local);
  assert.equal(f.receipt('other').state, null);
  await f.start('target', task, { ...local, senderThreadId: 'other' });
  assert.equal(f.receipt().state, null);
  await f.steer(task + ' More work.');
  assert.equal(f.receipt().state, null);
  await f.steer(wrapped(task, 'other'), local, wrapped(task, 'other'), 2);
  assert.equal(f.receipt().state, null);
  await f.steer(task, local, task, 3);
  assert.equal(f.receipt().state?.intent.limits.timeMs, 300000);
});

test('A fresh targeted send consumes a grant even if the sender has already finished', async t => {
  const f = fixture(t);
  await f.start('lead', 'Pass it on.');
  await f.call(send, { threadId: 'target', message: task });
  f.store.finish('lead1');
  await f.start('target', wrapped(task), local, task);
  assert.equal(f.receipt().state?.intent.limits.timeMs, 300000);
  f.store.finish('target1');
  await hook(f.c, { hook_event_name: 'Stop', session_id: 'target', prompt_id: '0' });
  await f.start('target', task, local, task, 2);
  assert.equal(f.receipt().state, null);
});

for (const reason of ['missing', 'expired', 'ambiguous', 'remote', 'unknown environment', 'preview', 'late', 'launch into steer']) {
  test('No local activation for a grant that is ' + reason, async t => {
    const f = fixture(t, 'codex', { environment: reason !== 'unknown environment' });
    await f.start('lead', 'Send it.');
    const args = { threadId: 'target', message: task };
    if (reason === 'remote' || reason === 'unknown environment') args.environmentId = reason === 'remote' ? 'other' : 'here';
    if (reason === 'late') await f.start('target', task, local);
    if (reason === 'ambiguous') await f.call(send, args);
    if (reason === 'launch into steer') {
      await f.start('target', 'Begin.');
      await f.call(launch, { message: task });
    } else if (reason !== 'missing') await f.call(send, args, { preview: reason === 'preview', proxy: true });
    if (reason === 'expired') f.advance(3600000);
    const result =
      reason === 'late'
        ? await f.prompt('target', task)
        : reason === 'launch into steer'
          ? await f.steer(task)
          : await f.start('target', task, local);
    const outcome = ['expired', 'ambiguous'].includes(reason) ? reason : 'unverifiable';
    const { hookSpecificOutput, ...rest } = result;
    assert.deepEqual(rest, {});
    assert.deepEqual(hookSpecificOutput, {
      hookEventName: 'UserPromptSubmit',
      additionalContext: 'HURRYUP: T3 relay ' + outcome + '. No limit was forwarded.'
    });
    assert.equal(f.receipt().state, null);
  });
}

for (const [name, fields] of [
  ['agent', { ...local, senderThreadId: 'other' }],
  ['linked agent', remote],
  ['scheduled human', { scheduledTaskId: 'schedule' }],
  ['scheduled agent', { ...local, senderThreadId: 'other', scheduledTaskId: 'schedule' }],
  ['notification', { createdBy: 'agent', creationSource: 'server', notification: {} }],
  ['completion', { createdBy: 'agent', creationSource: 'server', delegatedCompletion: {} }]
]) {
  test('A sender started by a ' + name + ' cannot authorize a relay', async t => {
    const f = fixture(t);
    f.store.thread('other', top);
    await f.start('lead', 'Forward it.', fields);
    await f.call(launch, { message: task });
    await f.start('target', task, local);
    assert.equal(f.receipt().state, null);
  });
}

for (const [name, receiver] of [
  ['missing evidence', null],
  ['incomplete lineage', { lineage: {} }],
  ['parent', { lineage: { parentThreadId: 'parent', relationshipToParent: 'fork' } }],
  ['relationship', { lineage: { parentThreadId: null, relationshipToParent: 'fork' } }],
  ['remote helper', { ...top, delegatedFrom: peer, linkOrigin: peer }]
]) {
  test('Independent thread evidence is required on both ends: ' + name, async t => {
    const f = fixture(t, 'claude', { receiver });
    await f.start('lead', 'Send.');
    await f.call(send, { threadId: 'target', message: task });
    await f.start('target', task, local);
    assert.equal(f.receipt().state, null);
    await f.steer(task, remote);
    assert.equal(f.receipt().state, null);
    f.store.thread('next', top);
    f.store.finish('target1');
    await f.start('target', 'Forward this.', {}, 'Forward this.', 2);
    await f.call(send, { threadId: 'next', message: task }, { session: 'target', step: 1 });
    await f.start('next', task, { ...local, senderThreadId: 'target' });
    assert.equal(f.receipt('next').state, null);
  });
}

test('A sender losing independent status after dispatch disqualifies a local grant', async t => {
  const f = fixture(t);
  await f.start('lead', 'Launch.');
  await f.call(launch, { message: task });
  f.store.subagent({ id: 'sub', parent: 'elsewhere', run: 'prior', child: 'lead' });
  await f.start('target', task, local);
  assert.equal(f.receipt().state, null);
});

test('A sender in a stale native run cannot authorize a matching message', async t => {
  const f = fixture(t);
  await f.start('lead', 'Launch.');
  f.store.finish('lead1');
  turn(f.store, { thread: 'lead', native: 'lead', run: 'lead2', ordinal: 2, text: 'Launch.' });
  await f.call(launch, { message: task });
  await f.start('target', task, local);
  assert.equal(f.receipt().state, null);
});

for (const [name, changes] of [
  ['local machine', { linkedSender: { ...peer, environmentId: 'here' } }],
  ['padded local machine', { linkedSender: { ...peer, environmentId: ' here ' } }],
  ['missing environment', { linkedSender: { threadId: 'there' } }],
  ['missing thread', { linkedSender: { environmentId: 'other' } }],
  ['blank thread', { linkedSender: { ...peer, threadId: ' ' } }],
  ['conflicting senders', { senderThreadId: 'lead' }],
  ['scheduled', { scheduledTaskId: 'scheduled' }],
  ['notification', { notification: {} }],
  ['completion', { delegatedCompletion: {} }],
  ['wrong creator', { createdBy: 'user' }],
  ['wrong source', { creationSource: 'web' }]
]) {
  test('Linked message cannot arm with ' + name, async t => {
    const f = fixture(t);
    await f.start('target', 'Start.');
    await f.steer(task, { ...remote, ...changes });
    assert.equal(f.receipt().state, null);
  });
}

for (const saved of [true, false]) {
  test('Linked provenance checks the environment in the ' + (saved ? 'saved message' : 'provider prompt'), async t => {
    const f = fixture(t);
    await f.start('target', 'Start.');
    const deliver = (environment, step) => {
      const sent = wrapped(task, 'there').replace(' sent this', ' on linked environment "' + environment + '" sent this');
      return f.steer(saved ? sent : task, remote, sent, step);
    };
    await deliver('wrong', 1);
    assert.equal(f.receipt().state, null);
    await deliver('other', 2);
    assert.equal(f.receipt().state?.intent.limits.timeMs, 300000);
  });
}

test('Saved tool provenance preserves a structured remote sender', async t => {
  const f = fixture(t);
  await f.start(
    'target',
    "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n" + task,
    remote
  );
  assert.equal(f.receipt().state?.intent.limits.timeMs, 300000);
});

test('Unknown local environment and forged linked wrappers cannot establish a remote sender', async t => {
  const f = fixture(t, 'claude', { environment: false });
  await f.start('target', task, remote);
  assert.equal(f.receipt().state, null);
  writeFileSync(join(f.store.stateDir, 'environment-id'), 'here');
  await f.steer(wrapped(task, 'wrong'), remote);
  assert.equal(f.receipt().state, null);
  await f.steer(task, remote, wrapped(task, 'wrong'), 2);
  assert.equal(f.receipt().state, null);
});

test('A non-human local delivery cannot substitute for a matching direct message', async t => {
  const f = fixture(t);
  await f.start('lead', 'Send.');
  await f.start('target', 'Start.');
  await f.call(send, { threadId: 'target', message: task });
  let step = 0;
  for (const fields of [
    { scheduledTaskId: 'task' },
    { notification: {} },
    { delegatedCompletion: {} },
    { linkedSender: {} },
    { senderThreadId: 'target' },
    { senderThreadId: '' },
    { creationSource: 'server' }
  ]) {
    await f.steer(task, { ...local, ...fields }, task, ++step);
    assert.equal(f.receipt().state, null);
  }
  await f.steer(task, local, task, ++step);
  assert.equal(f.receipt().state?.intent.limits.timeMs, 300000);
});

const unarmed = [
  'Work for 10m',
  'HURRY UP',
  'HURRY UP 0m',
  'HURRY UP $0',
  'HURRY UP 1m 2m',
  'HURRY UP 1m 0c',
  'HURRY UP OFF',
  'no limit',
  'PERSIST OFF',
  'HURRY UP SET 1m',
  'PERSIST EXTEND $2',
  'Use hurry up for 1m?',
  'Use hurry up for 4 hours to refactor the parser',
  'Text\nHURRY UP 1m'
];
for (const [route, sender] of [
  ['local', local],
  ['linked', remote]
]) {
  test(route + ' messages require a complete positive first-line shortcut', async t => {
    const f = fixture(t);
    await f.start('lead', 'Send.');
    await f.start('target', 'Begin.');
    for (const [n, text] of unarmed.entries()) {
      if (sender === local) await f.call(send, { threadId: 'target', message: text });
      assert.deepEqual(await f.steer(text, sender, text, n + 1), {});
      assert.equal(f.receipt().state, null, text);
      assert.equal(f.receipt().awaiting, false);
    }
    assert.equal(f.c.t3Store.read({ t3Relays: hash(realpathSync.native(f.store.stateDir)) }), null);
  });
  for (const [label, initial] of [
    ['active limit', 'HURRY UP 10m'],
    ['pending clarification', 'HURRY UP 1m 2m']
  ]) {
    test(route + ' relays cannot change a live ' + label + ' in the same or another run', async t => {
      const f = fixture(t);
      await f.start('lead', 'Send.');
      await f.start('target', initial);
      const before = f.receipt();
      const unchanged = () => {
        const r = f.receipt();
        assert.equal(r.binding, before.binding);
        assert.equal(r.awaiting, before.awaiting);
        assert.equal(r.digest, before.digest);
        assert.deepEqual(r.state.start, before.received);
        assert.deepEqual(r.state.intent, before.state.intent);
        assert.deepEqual(r.clarifications, []);
        assert.equal(r.closed, undefined);
      };
      let step = 0;
      for (const text of [
        'HURRY UP 30m',
        'HURRY UP 1m',
        initial,
        'PERSIST $2 nudge',
        'HURRY UP OFF',
        'no limit',
        'PERSIST SET 1s',
        '/hurry-up EXTEND 20m.'
      ]) {
        f.advance(5000);
        if (sender === local) await f.call(send, { threadId: 'target', message: text });
        await f.steer(text, sender, text, ++step);
        unchanged();
      }
      f.store.finish('target1');
      if (sender === local) await f.call(send, { threadId: 'target', message: task });
      await f.start('target', task, sender, task, 2);
      unchanged();
    });
  }
}

for (const host of ['claude', 'codex', 'antigravity']) {
  for (const [state, text] of [
    ['limited', 'HURRY UP 5m'],
    ['waiting', 'HURRY UP 1m 2m']
  ]) {
    test(host + ': a ' + state + ' lead cannot launch, send outside the request or delegate remotely', async t => {
      const f = fixture(t, host);
      await f.start('lead', text);
      for (const proxy of [false, true]) {
        assert.equal(await f.call(launch, { message: task }, { proxy }), 'deny');
        assert.equal(await f.call(send, { threadId: 'target', message: task }, { proxy }), 'deny');
        assert.equal(await f.call('delegate_task', { task, target: { environmentId: 'other' } }, { proxy }), 'deny');
      }
      await f.start('target', task, local);
      assert.equal(f.receipt().state, null);
    });
  }
  test(host + ': a delegated participant inherits its parent and cannot relay a new limit', async t => {
    const f = fixture(t, host);
    await f.start('lead', 'HURRY UP 10m');
    f.store.subagent({ id: 'child', parent: 'lead', run: 'lead1', child: 'target', instance: T3_DRIVERS[host] });
    await f.start('target', task, local);
    assert.deepEqual(f.c.lookup('target').root, f.c.lookup('lead').root);
    await f.steer('HURRY UP 30m', remote);
    assert.equal(f.receipt().state.intent.limits.timeMs, 600000);
    assert.equal(await f.call(launch, { message: task }, { session: 'target', step: 1 }), 'deny');
    assert.equal(await f.call(send, { threadId: 'other', message: task }, { session: 'target', step: 1, proxy: true }), 'deny');
    assert.equal(await f.call(launch, { message: 'Check the tests.' }, { session: 'target', step: 1 }), 'deny');
    assert.equal(await f.call(send, { threadId: 'other', message: 'Review.' }, { session: 'target', step: 1 }), 'deny');
  });
}

test('A verified steer into agent-started work retains the first clock without granting command or forwarding authority', async t => {
  const f = fixture(t);
  await f.start('target', 'Begin.', remote);
  const b = f.c.lookup('target');
  assert.throws(() => f.c.runtime.arm(b, ['--time', '1h'], { current: () => true }), { code: 'arm-root' });
  f.advance(10000);
  await f.start('lead', 'Add a limit.');
  await f.call(send, { threadId: 'target', message: task });
  await f.steer(task);
  assert.equal(f.receipt().state?.elapsed, 10000);
  assert.equal(f.receipt().state.intent.persistent, undefined);
});

test('A relay into Antigravity cannot make an unsupported spend target enforceable', async t => {
  const f = fixture(t, 'antigravity');
  await f.start('target', 'Start.');
  const result = await f.steer('HURRY UP $1', remote);
  assert.equal(f.receipt().state.capabilities.usage, false);
  assert.match(result.injectSteps[0].ephemeralMessage, /cost|spend/i);
  assert.equal(await f.call('run_command', { CommandLine: 'echo work' }, { session: 'target', step: 1 }), 'deny');
});

test('Returning to the owner still blocks a spend relay until the user selects time only', async t => {
  const f = fixture(t);
  await f.start('target', 'Start.');
  const original = f.c.lookup('target');
  f.c.runtime.continued(original.root, 'away', true);
  await f.steer('HURRY UP $1', remote);
  assert.match(f.receipt().state.issues.join(' '), /prior spend/);
  assert.equal(await f.call('read', {}, { session: 'target', step: 1 }), 'deny');
  const change = 'HURRY UP SET 5m';
  await f.steer(change, {}, change, 2);
  assert.deepEqual(f.receipt().state.intent.limits, { timeMs: 300000 });
  assert.equal(await f.call('read', {}, { session: 'target', step: 2 }), undefined);
});

test('A spend steer prices accrued usage, preserves the ledger and trips an already exhausted limit', async t => {
  const f = fixture(t);
  await f.start('target', 'Start.');
  const b = f.c.lookup('target');
  f.c.price = async (provider, model) => snapshot({ fixture: { models: { paid: { cost: { input: 2, output: 1 } } } } }, provider, model);
  await f.c.usage(b, {
    activity: 'first',
    provider: 'fixture',
    model: 'paid',
    tokens: { ...emptyTokens(), input: 1000000 },
    semantics: exclusiveTokens
  });
  await f.steer('HURRY UP $1', remote);
  assert.equal(f.receipt().state.ledger.first.priced.amount, usd(2));
  assert.ok(f.receipt().state.triggered);
});

test('A recovered request cannot authorize or accept a relay', async t => {
  const f = fixture(t);
  for (const session of ['lead', 'target']) {
    await f.start(session, 'Begin.');
    f.c.runtime.store.transaction(f.c.lookup(session).root, r => ({ value: { ...r, recovered: true } }));
  }
  assert.equal(await f.call(send, { threadId: 'target', message: task }), 'deny');
  await assert.rejects(f.steer(task, remote), { code: 'recovered' });
  assert.equal(f.receipt().state, null);
});

test('A grant is server-scoped, holds no prompt, and accepts one delivery identity across retries', async t => {
  const f = fixture(t);
  await f.start('lead', 'Begin.');
  await f.call(launch, { message: task });
  const grants = f.c.t3Store.read({ t3Relays: hash(realpathSync.native(f.store.stateDir)) });
  assert.equal(grants.length, 1);
  const [grant] = grants;
  assert.equal(grant.senderThreadId, 'lead');
  assert.equal(grant.senderRunId, 'lead1');
  assert.equal(grant.targetThreadId, null);
  assert.deepEqual(grant.limits, { timeMs: 300000 });
  assert.ok(grant.expiresAt > grant.issuedAt);
  assert.ok(!JSON.stringify(grant).includes('Check the changes.'));
  const consume = (threadId, id) =>
    consumeRelay(f.c, shortcut(task), { ...local, threadId, id }, grant.after + 1, { senderRunId: grant.senderRunId, launch: true });
  const server = f.c.t3Found;
  f.c.t3Found = { ...server, stateDir: join(f.dir, 'elsewhere') };
  assert.equal(consume('target', 'delivery'), false);
  const alias = join(f.dir, 'linked-state');
  symlinkSync(server.stateDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  f.c.t3Found = { ...server, stateDir: alias };
  assert.equal(consume('target', 'delivery'), true);
  f.c.t3Found = server;
  assert.equal(consume('target', 'delivery'), true);
  assert.equal(consume('target', 'different'), false);
  assert.equal(consume('different', 'delivery'), false);
});

test('Relay storage stops accepting new grants at capacity and prunes expired entries', t => {
  const f = fixture(t);
  const key = { t3Relays: hash(realpathSync.native(f.store.stateDir)) };
  const add = i =>
    authorizeRelay(f.c, String(i), shortcut(task), { senderThreadId: 'lead', senderRunId: 'lead1', targetThreadId: String(i), after: 0 });
  for (let i = 0; i < 65; i++) add(i);
  const grants = f.c.t3Store.read(key);
  assert.equal(grants.length, 64);
  assert.equal(grants[0].call, '0');
  f.advance(grants[0].expiresAt - grants[0].issuedAt);
  add('new');
  assert.deepEqual(
    f.c.t3Store.read(key).map(g => g.call),
    ['new']
  );
});

test('Remote helpers without a local parent cannot relay or start unrelated work', async t => {
  const f = fixture(t, 'antigravity', { sender: { ...top, delegatedFrom: peer, linkOrigin: peer } });
  await f.start('lead', task, remote);
  assert.equal(f.receipt('lead').state, null);
  assert.equal(await f.call(launch, { message: task }), 'deny');
  assert.equal(await f.call(send, { threadId: 'target', message: task, environmentId: 'other' }, { proxy: true }), 'deny');
});

test('Linked delivery accepts opaque T3 entity ids with punctuation', async t => {
  const f = fixture(t);
  const threadId = 'work@home:project#topic';
  await f.start('target', task, { ...remote, id: 'send@work:1', linkedSender: { ...peer, threadId } }, wrapped(task, threadId));
  assert.equal(f.receipt().state?.intent.limits.timeMs, 300000);
});

test('An agent-started run cannot reuse an undelivered grant from an earlier human run of the same sender', async t => {
  const f = fixture(t);
  await f.start('lead', 'Send.');
  await f.call(send, { threadId: 'target', message: task });
  f.store.finish('lead1');
  await f.start('lead', 'Send.', remote, 'Send.', 2);
  await f.call(send, { threadId: 'target', message: task }, { step: 1 });
  await f.start('target', task, local);
  assert.equal(f.receipt().state, null);
});

test('A steering restart cannot claim a launch grant by replacing the first run’s userMessageId', async t => {
  const f = fixture(t);
  await f.start('target', 'Start.');
  await f.start('lead', 'Launch.');
  await f.call(launch, { message: task });
  f.store.message({ thread: 'target', run: 'target1', id: 'restart', text: task, ...local });
  f.store.restart({ run: 'target1', providerThread: 'pt-target', message: 'restart' });
  await f.prompt('target', task, 1);
  assert.equal(f.receipt().state, null);
});

test('A matching send within one native turn preserves an explicit persistent mode and the original start', async t => {
  const f = fixture(t, 'codex');
  const text = 'PERSIST 2m nudge\nFinish the review.';
  await f.start('lead', 'Send a limit.');
  await f.start('target', 'Start.');
  await f.call(send, { message: text, threadId: 'target' });
  f.advance(20000);
  await f.steer(text, local, wrapped(text), 0);
  const { state } = f.receipt();
  assert.equal(state.elapsed, 20000);
  assert.equal(state.intent.persistent, true);
  assert.equal(state.intent.mode, 'finish');
});

test('An agent cannot borrow identical older human text to answer a clarification or withdraw a limit', async t => {
  for (const [initial, text] of [
    ['HURRY UP 1m 2m', task],
    ['HURRY UP 5m', 'HURRY UP OFF']
  ]) {
    const f = fixture(t);
    await f.start('target', initial);
    f.store.message({ id: 'older', thread: 'target', run: 'target1', text });
    await f.steer(text, remote);
    const r = f.receipt();
    assert.equal(r.closed, undefined);
    assert.equal(r.clarifications.length, 0);
    assert.equal(r.request, initial);
  }
});

test('Without message ordering, ordinary human limits still work and relays stay inactive', async t => {
  const f = fixture(t);
  const ddl = SCHEMA.ddl.find(s => s.startsWith('CREATE TABLE orchestration_v2_projection_messages '));
  f.store.db.exec('ALTER TABLE orchestration_v2_projection_messages RENAME TO old_messages; ' + ddl + ' WITHOUT ROWID');
  await f.start('lead', 'HURRY UP 1m');
  assert.equal(f.receipt('lead').state?.intent.limits.timeMs, 60000);
  await f.start('target', task, remote);
  assert.equal(f.receipt().state, null);
});

for (const host of ['claude', 'codex', 'antigravity']) {
  test(host + ': only direct human messages can revise a verified relay and each distinct message counts once', async t => {
    for (const sender of [local, remote]) {
      const f = fixture(t, host);
      const text = 'Please use HURRY-UP 5 hours.\nCheck the changes.';
      if (sender === local) {
        await f.start('lead', 'Launch a review.');
        await f.call(launch, { message: text });
      }
      await f.start('target', text, sender);
      assert.deepEqual(f.receipt().state?.intent.limits, { timeMs: 18000000 });
      const extend = 'PERSIST EXTEND 30m.';
      await f.steer(extend, {}, extend, 1);
      await f.prompt('target', extend, 1);
      assert.equal(f.receipt().state.intent.limits.timeMs, 19800000);
      await f.steer(extend, {}, extend, 2);
      assert.equal(f.receipt().state.intent.limits.timeMs, 21600000);
      for (const [i, fields] of [
        sender,
        { scheduledTaskId: 'job' },
        { createdBy: 'agent', creationSource: 'server', notification: {} },
        { createdBy: 'system', creationSource: 'server' }
      ].entries()) {
        await f.steer(extend, fields, extend, 3 + i);
        assert.equal(f.receipt().state.intent.limits.timeMs, 21600000);
        assert.equal(f.receipt().revisions.length, 2);
      }
    }
  });
}

for (const [kind, host] of [
  ['native', 'claude'],
  ['local', 'codex'],
  ['remote', 'antigravity']
]) {
  test(kind + ' unlimited helpers can launch and send ordinary messages but cannot forward controls', async t => {
    const f = fixture(t, host, { receiver: kind === 'remote' ? { ...top, delegatedFrom: peer, linkOrigin: peer } : top });
    await f.start('lead', 'Review.');
    if (kind === 'native') f.c.attach(f.c.lookup('lead'), 'target', '0');
    else if (kind === 'local') {
      f.store.subagent({ id: 'child', parent: 'lead', run: 'lead1', child: 'target', instance: T3_DRIVERS[host] });
      await f.start('target', 'Review.', local);
    } else await f.start('target', 'Review.', remote);
    assert.equal(f.receipt().state, null);
    if (kind !== 'remote') assert.ok(f.c.lookup('target').parent);
    const outgoing = (name, args) => f.call(name, args, { session: 'target', proxy: name === send });
    assert.equal(await outgoing(launch, { prompt: 'Review the parser.' }), undefined);
    assert.equal(await outgoing(send, { threadId: 'other', message: 'Check the tests.' }), undefined);
    assert.equal(await outgoing(launch, { prompt: task }), 'deny');
    for (const message of ['PERSIST 5m', 'Use hurry up for 10 minutes.', 'HURRY UP SET 2m', 'PERSIST OFF', 'no limit'])
      assert.equal(await outgoing(send, { threadId: 'other', message, environmentId: 'other' }), 'deny', message);
  });
}

for (const previous of ['finished', 'untracked']) {
  test('A scheduled T3 edit cannot revive a limit when the previous request is ' + previous, async t => {
    const f = fixture(t);
    await f.start('target', task);
    const old = f.c.lookup('target');
    f.store.finish('target1');
    f.c.finish(old, 'done');
    if (previous === 'untracked') {
      turn(f.store, { thread: 'target', run: 'target2', ordinal: 2, text: 'Work on another CLI.' });
      f.store.finish('target2');
    }
    const edit = 'HURRY UP SET 1h';
    const out = await f.start('target', edit, { scheduledTaskId: 'job' }, edit, previous === 'finished' ? 2 : 3);
    assert.equal(f.c.active(old), false);
    assert.notDeepEqual(f.c.lookup('target').root, old.root);
    assert.equal(f.receipt().state, null);
    assert.equal(out.systemMessage, undefined);
  });
}

test('A verified relay keeps the target always-on ceiling through OFF, SET and EXTEND', async t => {
  const f = fixture(t);
  const defaultCap = { timeMs: 60000, alwaysOn: true };
  writeFileSync(join(f.dir, '.hurry-up.json'), JSON.stringify({ defaultCap }));
  await f.start('target', 'HURRY UP 30s', remote);
  assert.deepEqual(f.receipt().defaultCap, defaultCap);
  for (const [i, control] of ['HURRY UP OFF', 'PERSIST SET 2m', 'HURRY UP EXTEND 1m'].entries()) {
    await f.steer(control, {}, control, i + 1);
    assert.equal(f.receipt().closed, undefined);
    assert.equal(f.receipt().state.intent.limits.timeMs, 30000);
  }
  await f.steer('HURRY UP EXTEND 30s', {}, 'HURRY UP EXTEND 30s', 4);
  assert.equal(f.receipt().state.intent.limits.timeMs, 60000);
});

test('A loose relay cannot omit or exceed an always-on limit or drop a tighter explicit limit', async t => {
  const f = fixture(t);
  const defaultCap = { timeMs: 60000, cost: 2, alwaysOn: true };
  writeFileSync(join(f.dir, '.hurry-up.json'), JSON.stringify({ defaultCap }));
  await f.start('target', 'Begin.', remote);
  assert.equal(f.receipt().state, null);
  f.advance(5000);
  await f.steer('HURRY UP 2m', remote);
  assert.deepEqual(f.receipt().state.intent.limits, { timeMs: 60000, cost: usd(2) });
  assert.equal(f.receipt().state.elapsed, 5000);
  await f.start('lead', 'PERSIST 15s $5', remote);
  assert.deepEqual(f.receipt('lead').state.intent.limits, { timeMs: 15000, cost: usd(2) });
});

async function capClarifications(f) {
  await f.start('target', 'HURRY UP 1m 2m');
  let out;
  for (let i = 1; i <= 8; i++) {
    const text = 'Not sure ' + i;
    out = await f.steer(text, {}, text, i);
  }
  assert.equal(f.receipt().closed.reason, 'clarification-cap');
  return out;
}

test('Antigravity terminates the first and subsequent model calls at the clarification cap', async t => {
  const f = fixture(t, 'antigravity');
  const first = await capClarifications(f);
  const later = await handle(f.c, { hook_event_name: 'PreInvocation', conversationId: 'target', invocationNum: 1, initialNumSteps: 9 });
  for (const out of [first, later]) {
    assert.equal(out.terminationBehavior, 'terminate');
    const text = out.injectSteps[0].ephemeralMessage;
    assert.match(text, /^HURRYUP: Hurry Up stopped.*blocked.*HURRY UP 30m.*HURRY UP OFF/);
    assert.doesNotMatch(text, /\$/);
    assert.equal(out.injectSteps[1]?.errorMessage?.userMessage, text);
  }
});

test('Only a direct human steer can withdraw a clarification block in the same T3 run', async t => {
  const f = fixture(t, 'codex');
  await capClarifications(f);
  const before = f.receipt(),
    off = 'HURRY UP OFF';
  await f.steer(off, remote, off, 9);
  await f.steer(off, { scheduledTaskId: 'job' }, off, 10);
  assert.equal(f.receipt().closed.reason, 'clarification-cap');
  assert.equal(await f.call('read', {}, { session: 'target', step: 10 }), 'deny');
  await f.steer(off, {}, off, 11);
  assert.equal(f.receipt().closed.reason, 'user-withdrawn');
  assert.equal(f.receipt().closed.turn, 't3:steer-11');
  assert.equal(f.receipt().binding, before.binding);
  assert.equal(await f.call('read', {}, { session: 'target', step: 11 }), undefined);
});

test('the sending hook reports saturated relay storage before delivery', async t => {
  const f = fixture(t);
  await f.start('lead', 'Forward a shortcut.');
  for (let n = 0; n < 64; n++)
    assert.equal(
      authorizeRelay(f.c, String(n), shortcut(task), {
        senderThreadId: 'lead',
        senderRunId: 'lead1',
        targetThreadId: String(n),
        after: 0
      }),
      'authorized'
    );
  const out = await hook(f.c, {
    hook_event_name: 'PreToolUse',
    session_id: 'lead',
    prompt_id: '0',
    cwd: f.dir,
    tool_name: 'mcp__t3_code__t3_thread_send',
    tool_input: { threadId: 'target', message: task },
    tool_use_id: 'send'
  });
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /relay registration failed.*capacity/i);
});
