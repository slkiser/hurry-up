import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHmac } from 'node:crypto';
import { configureSafety } from '../bench/safety.mjs';
import { gateway } from '../bench/gateway.mjs';
import { hash } from '../bench/util.mjs';
import { probePassed, probeReminderParticipants } from '../bench/probe.mjs';

test('bench native child probe requires attachment-bound root and child requests plus cleanup', () => {
  const valid = {
    topology: 'orchestrator',
    responses: 4,
    exitCode: 0,
    loaded: true,
    driverBuildUnchanged: true,
    nativeAttachments: 1,
    boundParticipants: 2,
    nativeParticipantBindingsMatched: true,
    committedBudgetRoots: 1,
    sharedLifetimeSnapshotMatched: true,
    cleanup: { removed: true, processesStopped: true, listenersClosed: true }
  };
  assert.equal(probePassed(valid), true);
  for (const change of [
    { boundParticipants: 1 },
    { nativeAttachments: 0 },
    { nativeParticipantBindingsMatched: false },
    { committedBudgetRoots: 0 },
    { sharedLifetimeSnapshotMatched: false },
    { driverBuildUnchanged: false },
    { watchdog: true },
    { error: 'UNINSTALL_FAILURE' },
    { cleanup: { removed: true } }
  ]) {
    assert.ok(!probePassed({ ...valid, ...change }));
  }
});
test('Pi reminder probe requires a reminder in a model request', () => {
  const result = {
    topology: 'single',
    scenario: 'reminder',
    responses: 2,
    exitCode: 0,
    loaded: true,
    driverBuildUnchanged: true,
    cleanup: { removed: true, processesStopped: true, listenersClosed: true }
  };
  assert.equal(probePassed({ ...result, rootReminderInRequest: true }), true);
  assert.equal(probePassed({ ...result, rootReminderInRequest: false }), false);
});
test('Pi reminder probe joins a transient copy acknowledged after its response, with participant and response proof', () => {
  const identity = { installationId: 'fixture-install', payloadHash: hash('fixture-payload'), hostVersion: '1.5.0' },
    session = { host: 'pi', topology: 'single', mode: 'finish', constraint: 'time' },
    common = { version: 1, source: 'product', ...identity, host: 'pi', root: 'root', participant: 'root' },
    records = [
      { ...common, kind: 'boundary', eventId: 'context:copy', at: 10, policy: { at: 10 } },
      {
        ...common,
        kind: 'steer',
        status: 'unconfirmed',
        eventId: 'context:copy',
        deliveryEventId: 'context:copy',
        effectId: 'effect',
        textHash: hash('reminder'),
        at: 11
      },
      {
        ...common,
        kind: 'steer',
        status: 'accepted',
        eventId: 'context:copy',
        deliveryEventId: 'context:copy',
        effectId: 'effect',
        textHash: hash('reminder'),
        at: 30
      }
    ],
    request = {
      kind: 'request',
      requestId: 1,
      at: 20,
      trusted: true,
      participant: 'root',
      messageFingerprints: [{ hash: hash('reminder'), count: 1 }]
    },
    response = { kind: 'response', requestId: 1, at: 25, status: 200 },
    delivered = (rs, traffic) => [...probeReminderParticipants(rs, traffic, session, identity)];
  assert.deepEqual(delivered(records, [request, response]), ['root']);
  assert.deepEqual(delivered(records.slice(0, 2), [request, response]), [], 'a queued copy without acknowledgement is not delivered');
  assert.deepEqual(
    delivered(records, [{ ...request, participant: 'other' }, response]),
    [],
    'another participant cannot carry this reminder'
  );
  assert.deepEqual(delivered(records, [{ ...request, trusted: false }, response]), [], 'an unbound request proves no delivery');
  assert.deepEqual(delivered(records, [request, { ...response, status: 503 }]), [], 'a refused request proves no delivery');
});

import { environment, profile, temporary } from './bench-helpers.mjs';

const openCodePlugin = async env => {
  fs.writeFileSync(path.join(env.OPENCODE_CONFIG_DIR, 'package.json'), JSON.stringify({ type: 'module' }));
  return (await import(pathToFileURL(path.join(env.OPENCODE_CONFIG_DIR, 'plugins/bench-safety.js')))).default;
};

// The OpenCode plugin file exports OpenCode 1's server() and OpenCode 2's setup(ctx), as Hurry Up's does. OpenCode 2 names a
// tool call by its message and call id (Hurry Up's boundary id), delegates with subagent (sessionID continues a child) and
// binds each model request's headers in its model.request hook.
test('bench OpenCode safety plugin: OpenCode 2 setup binds requests, bounds subagent calls and joins product boundary IDs', async t => {
  const root = temporary(t),
    env = environment(root),
    key = process.env.HURRYUP_BENCH_BINDING_KEY;
  process.env.HURRYUP_BENCH_BINDING_KEY = 'bench-key';
  t.after(() => {
    if (key === undefined) delete process.env.HURRYUP_BENCH_BINDING_KEY;
    else process.env.HURRYUP_BENCH_BINDING_KEY = key;
  });
  const safety = configureSafety('opencode', { env, ceiling: 1 });
  const plugin = await openCodePlugin(env);
  assert.equal(plugin.id, 'bench-safety');
  assert.equal(typeof plugin.server, 'function');
  // OpenCode 1 calls setup too, with catalog domains only: nothing is registered and the file is not marked loaded.
  await plugin.setup({ provider: {}, model: {} });
  assert.equal(JSON.parse(fs.readFileSync(safety.file)).ready, false);
  const hooks = new Map(),
    events = [
      { type: 'session.created', id: 'evt_root', data: { sessionID: 'ses_root' } },
      { type: 'session.created', id: 'evt_child', data: { sessionID: 'ses_child', parentID: 'ses_root' } },
      { type: 'session.compaction.ended', id: 'evt_compacted', data: { sessionID: 'ses_root', reason: 'auto' } }
    ];
  await plugin.setup({
    session: { hook: async (name, fn) => hooks.set(name, fn) },
    tool: { hook: async (name, fn) => hooks.set(name, fn) },
    event: { subscribe: () => events.values() }
  });
  await new Promise(resolve => setImmediate(resolve));
  safety.verify();
  const request = { sessionID: 'ses_root', kind: 'primary', headers: {} };
  await hooks.get('model.request')(request);
  assert.equal(request.headers['x-hurryup-bench-participant'], hash('ses_root'));
  assert.equal(request.headers['x-hurryup-bench-signature'], createHmac('sha256', 'bench-key').update(hash('ses_root')).digest('hex'));
  const call = (id, input, tool = 'subagent') => ({ sessionID: 'ses_root', messageID: 'msg_1', id, tool, input });
  await hooks.get('execute.before')(call('call_1', { agent: 'general', description: 'd', prompt: 'p' }));
  await hooks.get('execute.after')(call('call_1', { agent: 'general', description: 'd', prompt: 'p' }));
  await assert.rejects(
    hooks.get('execute.before')(call('call_2', { agent: 'general', description: 'd', prompt: 'p', sessionID: 'ses_child' })),
    /BENCH SAFETY: CHILD_CEILING/
  );
  await hooks.get('execute.before')(call('call_3', { path: 'TASK.md' }, 'read'));
  const state = JSON.parse(fs.readFileSync(safety.file));
  assert.equal(state.used, 1, 'one subagent call was admitted');
  const action = (kind, id) => state.actions.find(a => a.kind === kind && a.id === hash(`msg_1:${id}`));
  for (const kind of ['native-tool-before', 'native-tool-after'])
    assert.deepEqual([action(kind, 'call_1').eventId, action(kind, 'call_1').participant], ['pre:msg_1:call_1', hash('ses_root')]);
  assert.equal(action('native-tool-before', 'call_2').targetHash, hash('ses_child'), 'continuing a child by sessionID is a child resume');
  assert.ok(action('native-tool-before', 'call_3'), 'ordinary work is observed and allowed');
  const attach = state.actions.filter(a => a.kind === 'native-attach');
  assert.deepEqual(
    attach.map(a => [a.parent, a.child]),
    [[hash('ses_root'), hash('ses_child')]]
  );
  assert.deepEqual(
    state.actions.filter(a => a.kind === 'native-continuation-event').map(a => [a.participant, a.identityHash]),
    [[hash('ses_root'), hash('evt_compacted')]]
  );
});

test('bench OpenCode safety plugin: OpenCode 2 call ids reused in another message are new calls, bounded by the child ceiling', async t => {
  const root = temporary(t),
    env = environment(root);
  const safety = configureSafety('opencode', { env, ceiling: 1 });
  const hooks = new Map(),
    plugin = await openCodePlugin(env);
  await plugin.setup({
    session: { hook: async (name, fn) => hooks.set(name, fn) },
    tool: { hook: async (name, fn) => hooks.set(name, fn) },
    event: { subscribe: () => [].values() }
  });
  const call = messageID => ({
    sessionID: 'ses_root',
    messageID,
    id: 'call_0',
    tool: 'subagent',
    input: { agent: 'general', description: 'd', prompt: 'p' }
  });
  await hooks.get('execute.before')(call('msg_1'));
  await hooks.get('execute.before')(call('msg_1'));
  await assert.rejects(hooks.get('execute.before')(call('msg_2')), /BENCH SAFETY: CHILD_CEILING/);
  const state = JSON.parse(fs.readFileSync(safety.file));
  assert.equal(state.used, 1, 'the same call offered again is a replay; the reused id in another message is another child');
  assert.deepEqual(
    state.actions.filter(a => a.kind === 'native-tool-before').map(a => a.eventId),
    ['pre:msg_1:call_0', 'pre:msg_2:call_0']
  );
});

test('bench OpenCode safety plugin: OpenCode 1 server hooks are unchanged', async t => {
  const root = temporary(t),
    env = environment(root);
  const safety = configureSafety('opencode', { env, ceiling: 1 });
  const hooks = await (await openCodePlugin(env)).server({});
  safety.verify();
  const input = callID => ({ sessionID: 'ses_root', callID, tool: 'task' });
  await hooks['tool.execute.before'](input('call_1'), { args: { description: 'd', prompt: 'p', subagent_type: 'general' } });
  await assert.rejects(
    hooks['tool.execute.before'](input('call_2'), {
      args: { description: 'd', prompt: 'p', subagent_type: 'general', task_id: 'ses_child' }
    }),
    /BENCH SAFETY: CHILD_CEILING/
  );
  await hooks.event({ event: { type: 'session.created', properties: { info: { id: 'ses_child', parentID: 'ses_root' } } } });
  const state = JSON.parse(fs.readFileSync(safety.file));
  assert.equal(state.used, 1);
  assert.equal(state.actions.find(a => a.id === hash('call_1')).eventId, 'pre:call_1');
  assert.equal(state.actions.find(a => a.id === hash('call_2')).targetHash, hash('ses_child'));
  assert.deepEqual(
    state.actions.filter(a => a.kind === 'native-attach').map(a => [a.parent, a.child]),
    [[hash('ses_root'), hash('ses_child')]]
  );
});

test('bench Claude startup HEAD remains local and unavailable without inference admission', async t => {
  const p = profile(temporary(t));
  let upstream = 0;
  const g = await gateway({
    nativeHost: 'claude',
    route: { ...p.routes.approved, protocol: 'messages' },
    secret: 'dummy',
    limits: p.limits,
    fetchImpl: async () => {
      upstream++;
      throw Error('unexpected forwarding');
    }
  });
  t.after(() => g.close());
  const base = new URL(g.baseURL).origin;
  assert.equal((await fetch(base + '/api/hello', { method: 'HEAD' })).status, 404);
  assert.equal(g.attempts, 0);
  assert.equal(upstream, 0);
  assert.equal(g.observed.at(-1).kind, 'local-connectivity-check');
  for (const method of ['GET', 'POST']) {
    assert.equal((await fetch(base + '/api/hello', { method })).status, 401);
    assert.equal(g.observed.at(-1).kind, 'guard-rejection');
  }
  assert.equal(upstream, 0);
});
