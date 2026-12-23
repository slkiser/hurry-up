import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readFileSync,
  realpathSync,
  writeFileSync,
  truncateSync,
  existsSync,
  unlinkSync,
  mkdirSync,
  symlinkSync,
  copyFileSync
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { install, uninstall, recover, status, liveStatus } from '../installer/lifecycle.mjs';
import { contract, t3Profile } from '../integrations/registry.mjs';
import { Controller, emptyTokens, exclusiveTokens } from '../integrations/common.mjs';
import { syncTranscript } from '../integrations/transcript.mjs';
import { hook } from '../integrations/hooks.mjs';
import { indexedStarts, pendingKey } from '../integrations/ownership.mjs';
import { handle } from '../integrations/antigravity.mjs';
import { T3_DRIVERS, t3Turn, t3Work, t3Delegating, t3Reconcile } from '../integrations/t3.mjs';
import { snapshot, total } from '../src/pricing.mjs';
import { Store } from '../src/store.mjs';
import { hash, usd } from '../src/value.mjs';
import { REMOVING } from '../src/runtime.mjs';
import { trustCodexHooks as trust } from './fixtures/codex-approval.mjs';
import { isolateConfig, testClock } from './product-harness.mjs';
import { temp, t3, turn, app, nextCall } from './t3-test-helpers.mjs';

const delegate = 'mcp__t3-code__delegate_task';
const task = 'Check the parser.';
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, data) => writeFileSync(file, JSON.stringify(data));

function server(t) {
  const cwd = temp(t),
    db = t3(cwd),
    clock = testClock(),
    serverArgs = app(cwd);
  isolateConfig(t, cwd, true);
  const env = { ...process.env, T3CODE_HOME: join(cwd, 't3'), CODEX_HOME: join(cwd, 'codex'), CLAUDE_CONFIG_DIR: join(cwd, 'claude') };
  const deps = {
    env,
    discovery: host => ({ host, version: contract(host).versions.at(-1), available: true, checked: true, contract: contract(host) })
  };
  const instances = {
    ag: { driver: 'antigravity' },
    second: { driver: 'antigravity' },
    codex: { driver: 'codex', config: { homePath: env.CODEX_HOME } },
    claude: { driverKind: 'claudeAgent', environment: [{ name: 'CLAUDE_CONFIG_DIR', value: env.CLAUDE_CONFIG_DIR }] },
    other: { driver: 'codex', enabled: false },
    unsupported: { driver: 'opencode' }
  };
  const settings = join(db.stateDir, 'settings.json');
  write(settings, { providerInstances: instances });
  writeFileSync(join(db.stateDir, 'environment-id'), 'local');
  function add(instance, { approve = true, scope = 'global', mode = 'finish', project = cwd, stateDir = db.stateDir } = {}) {
    const profile = t3Profile(stateDir, instance, instances[instance], env),
      host = profile.host;
    const options = {
      host,
      scope,
      ...(scope === 'global' ? { hostHome: profile.hostHome } : { project }),
      activation: 'both',
      mode,
      runtimeConfig: {}
    };
    const result = install(options, deps);
    assert.equal(result.registered, true);
    const dir = join(cwd, 'installations', result.installationId);
    if (host === 'codex' && approve) trust(profile.hostHome, join(result.root, 'hooks.json'));
    const c = new Controller(join(dir, 'installation.json'), { now: clock.now });
    c.t3Found = { pid: 4242, stateDir: db.stateDir, args: host === 'codex' ? 'codex app-server' : host, serverArgs };
    c.hostLookup = null;
    c.commandPid = process.pid;
    c.price = async (provider, model) =>
      snapshot({ [provider]: { models: { [model]: { cost: { input: 1, output: 2 } } } } }, provider, model, '2026-09-22T00:00:00.000Z');
    return { c, instance, driver: T3_DRIVERS[host], dir, options, home: result.root };
  }
  function start(p, text = 'HURRY UP 4h stop\nFix the parser.') {
    turn(db, { text, instance: p.instance, driver: p.driver });
    return p.c.receive('session-a', 'p1', text, { cwd, t3: { thread: 'thread-a', request: 'run-1', run: 'run-1', instance: p.instance } });
  }
  function record(child, session = 'session-b', text = task) {
    db.subagent({ id: 'sub', parent: 'thread-a', run: 'run-1', child: 'thread-b', instance: child.instance });
    turn(db, {
      thread: 'thread-b',
      native: session,
      run: 'run-b',
      text,
      driver: child.driver,
      instance: child.instance,
      createdBy: 'agent',
      creationSource: 'mcp',
      senderThreadId: 'thread-a'
    });
  }
  const classify = (p, session = 'session-b', prompt = task) => t3Turn(p.c, { session_id: session, prompt, cwd }, session, { wake: true });
  async function restart(p, session) {
    db.providerThread({ id: session, thread: 'thread-a', native: session, instance: p.instance, driver: p.driver });
    db.restart({ run: 'run-1', providerThread: session, message: 'm-run-1' });
    const found = await classify(p, session);
    assert.equal(found.kind, 'continue', found.block);
    return p.c.continueRoot(session, session + '-turn', found.from, found.t3);
  }
  const call = (p, b, name, args) => t3Work(p.c, b, 'mcp__t3-code__' + name, args, { cwd });
  const admit = (p, b, target) => call(p, b, 'delegate_task', { task, target });
  const note = (p, b, child) => t3Delegating(p.c, b, delegate, { task, target: { providerInstanceId: child.instance } }, cwd);
  const pending = p => p.c.t3Store.read(pendingKey(cwd)) ?? [];
  return { cwd, db, clock, add, start, record, classify, restart, admit, note, pending, call, deps, instances, settings };
}

test('Antigravity delegates to a trusted Codex installation, sharing a single live clock, wrap-up and stop', async t => {
  const f = server(t),
    p = f.add('ag'),
    child = f.add('codex'),
    b = f.start(p);
  const work = (tool, args) =>
    handle(p.c, {
      hook_event_name: 'PreToolUse',
      conversationId: b.session,
      workspacePaths: [f.cwd],
      stepIdx: nextCall(),
      toolCall: { name: tool, args }
    });
  const send = () => work('mcp_t3-code_delegate_task', { task, target: { providerInstanceId: 'codex', environmentId: 'local' } });
  assert.deepEqual(await send(), {});
  assert.equal(f.pending(child)[0].targetInstallationId, child.c.install.installationId);
  f.record(child);
  f.clock.advance(60000);
  const run = (name, more = {}) => hook(child.c, { hook_event_name: name, session_id: 'session-b', turn_id: 'q1', cwd: f.cwd, ...more });
  const tool = (name, args = {}) => run('PreToolUse', { tool_name: name, tool_use_id: String(nextCall()), tool_input: args });
  const joined = await run('UserPromptSubmit', { prompt: task });
  assert.match(joined.hookSpecificOutput.additionalContext, /helper sharing/);
  const helper = child.c.lookup('session-b');
  assert.equal(helper.owner, p.c.install.installationId);
  assert.equal(helper.agent, child.c.install.installationId + ':session-b');
  assert.deepEqual(f.pending(p), []);
  assert.equal(child.c.runtime.store.read(b.root), null);
  assert.equal(p.c.runtime.read(b.root).elapsed, 60000);
  assert.deepEqual(
    liveStatus({ env: f.deps.env, now: f.clock.now() }).map(r => r.snapshot.activeParticipants),
    [2]
  );
  const clock = await child.c.command(helper, 'exec_command', { cmd: 'hurry-up clock' });
  assert.match(clock.text, /2 active/);
  const answer = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/hurry-up.mjs', import.meta.url)), 'clock'], {
    env: f.deps.env,
    encoding: 'utf8'
  });
  assert.equal(answer.status, 0, answer.stderr);
  assert.equal(answer.stdout.trim(), clock.text);
  assert.equal((await tool(delegate, { task })).hookSpecificOutput.permissionDecision, 'deny');
  f.clock.advance(14280000);
  assert.equal((await send()).decision, 'deny');
  assert.equal(liveStatus({ env: f.deps.env, now: f.clock.now() })[0].snapshot.inWrapUp, true);
  f.clock.advance(61000);
  assert.equal((await tool('Bash', { command: 'ls' })).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal((await work('read_file', {})).decision, 'deny');
  assert.equal(p.c.runtime.read(b.root).triggered, true);
});

test('A three-hour cap stays with persistent Astra after Antigravity stops and receives unrelated work', async t => {
  const f = server(t),
    p = f.add('ag', { mode: 'stop-now' }),
    child = f.add('codex');
  const transcriptPath = join(f.cwd, 'agy.jsonl');
  const send = event => handle(p.c, { conversationId: 'session-a', workspacePaths: [f.cwd], transcriptPath, ...event });
  const ask = async (ordinal, text) => {
    turn(f.db, { text, driver: p.driver, instance: p.instance, ordinal, run: `run-${ordinal}` });
    writeFileSync(
      transcriptPath,
      JSON.stringify({ step_index: ordinal, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: text }) + '\n',
      { flag: 'a' }
    );
    assert.deepEqual(await send({ hook_event_name: 'PreInvocation', invocationNum: 0, initialNumSteps: ordinal + 1 }), {});
    return p.c.lookup('session-a');
  };
  const work = (name, args) => send({ hook_event_name: 'PreToolUse', stepIdx: nextCall(), toolCall: { name, args } });
  const root = await ask(1, 'Have Astra check the parser.');
  assert.deepEqual(await work('run_command', { CommandLine: 'hurry-up arm --cap 3h' }), {});
  const target = { providerInstanceId: 'codex', model: 'gpt-6.3-astra', options: { reasoningEffort: 'persistent' } };
  assert.deepEqual(await work('mcp_t3-code_delegate_task', { task, target }), {});
  f.record(child);
  const run = (hook_event_name, more = {}) =>
    hook(child.c, { hook_event_name, session_id: 'session-b', turn_id: 'q1', cwd: f.cwd, model: target.model, ...more });
  assert.match((await run('UserPromptSubmit', { prompt: task })).hookSpecificOutput.additionalContext, /helper sharing/);
  const helper = child.c.lookup('session-b');
  assert.deepEqual(helper.root, root.root);
  assert.deepEqual(await send({ hook_event_name: 'Stop', fullyIdle: true }), {});
  f.db.finish('run-1');
  const receipt = () => p.c.runtime.receipt(root.root);
  assert.ok(!receipt().closed && child.c.active(helper));
  const next = await ask(2, 'What is the project name?');
  assert.notDeepEqual(next.root, root.root);
  assert.ok(!receipt().closed && child.c.active(helper));

  const transcript_path = join(f.cwd, 'rollout.jsonl');
  writeFileSync(
    transcript_path,
    JSON.stringify({ type: 'session_meta', payload: { id: 'session-b', cli_version: child.c.install.hostVersion } }) + '\n'
  );
  truncateSync(transcript_path, 50 * 1024 * 1024);
  const step = async minutes => {
    f.clock.advance(minutes * 60000);
    const result = await run('PreToolUse', {
      transcript_path,
      tool_use_id: String(nextCall()),
      tool_name: 'exec_command',
      tool_input: { cmd: 'ls' }
    });
    return result.hookSpecificOutput;
  };
  assert.equal((await step(130)).permissionDecision, undefined);
  assert.equal(receipt().state.elapsed, 130 * 60000);
  const wrap = await step(32);
  assert.equal(wrap.permissionDecision, undefined);
  assert.match(wrap.additionalContext, /wrap.up/i);
  assert.equal((await step(18)).permissionDecision, 'deny');
  assert.equal(receipt().state.triggered, true);
  await run('Stop', { transcript_path });
  assert.equal(child.c.active(helper), false);
});

// Model an expanded state root without making the physical settings directory a Windows junction.
function expandedState(t, f) {
  const state = f.db.stateDir,
    expanded = join(f.cwd, 'expanded-state'),
    native = realpathSync.native,
    legacy = realpathSync(state);
  mkdirSync(expanded);
  copyFileSync(f.settings, join(expanded, 'settings.json'));
  if (existsSync(join(state, 'providers'))) symlinkSync(join(state, 'providers'), join(expanded, 'providers'), 'junction');
  t.mock.method(realpathSync, 'native', path => (path === state || path === legacy ? native(expanded) : native(path)));
  return native(expanded);
}

test('T3 unknown server verifies the registered Antigravity home when native realpath expands the state path', async t => {
  const f = server(t),
    parent = f.add('claude'),
    child = f.add('ag');
  expandedState(t, f);
  const b = f.start(parent);
  assert.equal(f.note(parent, b, child), null);
  const serverInfo = child.c.t3Found;
  child.c.t3Found = { unknown: true };
  assert.ok((await f.classify(child)).block);
  child.c.t3Found = serverInfo;
  f.record(child);
  const found = await f.classify(child);
  assert.equal(found.kind, 'helper', found.block);
  assert.deepEqual(found.parent.root, b.root);
});

test('T3 unknown server verifies the registered project across checkout aliases', async t => {
  const f = server(t),
    parent = f.add('claude'),
    child = f.add('ag', { scope: 'project' }),
    b = f.start(parent),
    alias = join(temp(t), 'linked-project');
  symlinkSync(f.cwd, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(f.note(parent, b, child), null);
  const serverInfo = child.c.t3Found;
  child.c.t3Found = { unknown: true };
  assert.ok((await t3Turn(child.c, { session_id: 'session-b', prompt: task, cwd: alias }, 'session-b', { wake: true })).block);
  child.c.t3Found = serverInfo;
  f.record(child);
  const found = await t3Turn(child.c, { session_id: 'session-b', prompt: task, cwd: alias }, 'session-b', { wake: true });
  assert.equal(found.kind, 'helper', found.block);
  assert.deepEqual(found.parent.root, b.root);
});

test('T3 rejects a relative server pointer even if its resolved hash matches', t => {
  const f = server(t),
    p = f.add('claude'),
    key = pendingKey(f.cwd);
  p.c.bindings.transaction({ t3Starts: hash(key) }, () => ({
    value: [{ server: hash(realpathSync.native('.')), stateDir: '.', at: f.clock.now().wall }]
  }));
  assert.throws(() => indexedStarts(p.c, key, f.clock.now().wall), /Invalid Hurry Up server pointer/);
});

test('T3 keeps legacy routes and the original limit when native realpath expands the server name', async t => {
  const f = server(t),
    parent = f.add('claude'),
    child = f.add('codex'),
    legacy = new Store(join(f.cwd, 't3', hash(realpathSync(f.db.stateDir))));
  parent.c.t3Found = null;
  const b = f.start(parent, 'HURRY UP $5 stop\nShip it.');
  const request = { t3: 'thread-a', request: 'run-1' },
    run = { t3: 'thread-a', run: 'run-1' };
  for (const key of [request, run, { ...run, instance: parent.instance }]) legacy.transaction(key, () => ({ value: b }));
  const canonical = new Store(join(f.cwd, 't3', hash(expandedState(t, f))));
  const other = { t3: 'another', request: 'held' };
  legacy.transaction(other, () => ({ value: b }));
  canonical.transaction(other, () => ({ value: { ...b, session: 'newer' } }));
  assert.deepEqual(child.c.t3Root('thread-a', 'run-1'), b);
  assert.deepEqual(canonical.read(request), b);
  assert.equal(child.c.t3Root('another', 'held').session, 'newer');
  assert.deepEqual(child.c.t3Run('thread-a', 'run-1'), b);
  assert.deepEqual(child.c.route({ ...run, instance: parent.instance }), b);
  assert.deepEqual(child.c.t3Claim('thread-a', 'run-1', { ...b, session: 'other' }), b);
  const moved = await f.restart(child, 'continued');
  assert.deepEqual(moved.root, b.root);
  assert.equal(child.c.runtimeFor(moved).receipt(b.root).state.intent.limits.cost, usd(5));
  assert.equal(child.c.t3Root('thread-a', 'run-1').session, 'continued');
  child.c.t3Found.stateDir = join(f.cwd, 'other-server');
  assert.equal(child.c.t3Root('thread-a', 'run-1'), null);
});

for (const scope of ['global', 'project'])
  test('T3 ' + scope + ' parent delegates and follows up through a linked checkout with project hooks', async t => {
    const f = server(t),
      parent = f.add('ag', { scope }),
      child = f.add('claude', { scope: 'project' }),
      b = f.start(parent),
      cwd = join(temp(t), 'checkout'),
      args = { task, target: { providerInstanceId: child.instance } };
    symlinkSync(f.cwd, cwd, 'junction');
    assert.deepEqual(t3Work(parent.c, b, delegate, args, { cwd }), { work: 'delegate' });
    assert.equal(t3Delegating(parent.c, b, delegate, args, cwd), null);
    f.record(child);
    const found = await t3Turn(child.c, { session_id: 'session-b', prompt: task, cwd }, 'session-b', { wake: true });
    assert.equal(found.kind, 'helper', found.block);
    assert.deepEqual(found.parent.root, b.root);
    const send = () => t3Work(parent.c, b, 'mcp__t3-code__t3_thread_send', { threadId: 'thread-b', message: 'again' }, { cwd });
    assert.deepEqual(send(), { work: 'delegate' });
    write(join(f.cwd, '.claude', 'settings.local.json'), { disableAllHooks: true });
    assert.equal(send().unjoinable, true);
  });

test('T3 Antigravity targets match the installed state through a runtime directory alias', async t => {
  const f = server(t),
    parent = f.add('claude'),
    child = f.add('ag'),
    alias = join(f.cwd, 'state-alias');
  symlinkSync(f.db.stateDir, alias, 'junction');
  parent.c.t3Found.stateDir = alias;
  const b = f.start(parent);
  assert.equal(f.note(parent, b, child), null);
  const serverInfo = child.c.t3Found;
  child.c.t3Found = { unknown: true };
  assert.ok((await f.classify(child)).block);
  child.c.t3Found = serverInfo;
  f.record(child);
  const found = await f.classify(child);
  assert.equal(found.kind, 'helper', found.block);
  assert.deepEqual(found.parent.root, b.root);
  write(join(child.home, 'hooks.json'), {});
  assert.ok((await f.classify(child)).block);
});

for (const scope of ['global', 'project'])
  test('T3 finds a ' + scope + ' Antigravity receipt installed under a different path spelling', async t => {
    const f = server(t),
      parent = f.add('claude'),
      alias = process.platform === 'win32' ? join(dirname(f.cwd), 'H') : join(temp(t), 'install-link');
    if (process.platform !== 'win32') symlinkSync(f.cwd, alias, 'dir');
    const child = f.add('ag', { scope, project: alias, stateDir: join(alias, 't3', 'userdata') });
    const b = f.start(parent);
    assert.equal(f.note(parent, b, child), null);
    const serverInfo = child.c.t3Found;
    child.c.t3Found = { unknown: true };
    assert.ok((await f.classify(child)).block);
    child.c.t3Found = serverInfo;
    f.record(child);
    const found = await f.classify(child);
    assert.equal(found.kind, 'helper', found.block);
    assert.deepEqual(found.parent.root, b.root);
    write(join(child.dir, 'receipt.json'), { ...json(join(child.dir, 'receipt.json')), root: f.cwd });
    assert.ok((await f.classify(child)).block);
  });

test('T3 notes are scoped to target installation, reconcile once across profiles, and protect uninstall', async t => {
  const f = server(t),
    p = f.add('ag'),
    child = f.add('second'),
    b = f.start(p);
  assert.equal(f.admit(p, b, { providerInstanceId: 'second' }).unjoinable, undefined);
  assert.equal(f.note(p, b, child), null);
  assert.equal((await f.classify(p)).kind, undefined);
  assert.match((await f.classify(child, 'session-b', 'Other task')).block, /whether it is a helper/);
  assert.ok((await f.classify(child)).block);
  f.record(child);
  const found = await f.classify(child);
  assert.equal(found.kind, 'helper');
  const h = child.c.attach(found.parent, 'session-b', 'q1', { t3: found.t3 });
  assert.equal(f.pending(child).length, 1);
  t3Reconcile(child.c, h);
  assert.deepEqual(f.pending(p), []);
  const helper = status(child.options, f.deps);
  assert.equal(helper.active, true);
  assert.equal(helper.foreignClaims, true);
  assert.ok(helper.actions.some(a => /helper request/.test(a)));
  assert.throws(() => uninstall(child.options, f.deps), { code: 'active' });
  p.c.finish(b, 'finished');
  assert.throws(() => uninstall(child.options, f.deps), { code: 'active' });
  child.c.finish(h, 'finished');
  assert.equal(uninstall(child.options, f.deps).registered, false);
  assert.deepEqual(json(join(child.dir, 'runtime', 'foreign-claims.json')), {});
});

for (const [from, to] of [
  ['codex', 'claude'],
  ['claude', 'codex']
])
  test(from + ' and ' + to + ' count priced usage against one spend cap', async t => {
    const f = server(t),
      p = f.add(from),
      child = f.add(to),
      b = f.start(p, 'HURRY UP $5 stop\nShip it.');
    const bill = async (c, binding) => {
      const model = { provider: c.install.host === 'codex' ? 'openai' : 'anthropic', model: 'test' };
      await c.expect(binding, 'same', model);
      const result = await c.usage(binding, {
        activity: 'same',
        ...model,
        tokens: { ...emptyTokens(), input: 1300000 },
        semantics: exclusiveTokens
      });
      assert.equal(result.error, undefined);
      // Re-reading a transcript must settle the native expectation only once, even
      // with the same response, session and turn names on both installations.
      const transcript_path = join(f.cwd, c.install.host + '.jsonl');
      const { session, turn } = binding;
      const usage = { input_tokens: 1300000, output_tokens: 0 };
      const rows =
        c.install.host === 'codex'
          ? [
              { type: 'session_meta', payload: { id: session, model_provider: model.provider } },
              { type: 'turn_context', payload: { turn_id: turn, model: model.model } },
              {
                type: 'token_usage_record',
                payload: {
                  thread_id: session,
                  turn_id: turn,
                  response_id: 'same',
                  usage: { ...usage, cached_input_tokens: 0, cache_write_input_tokens: 0, reasoning_output_tokens: 0 }
                }
              }
            ]
          : [
              { type: 'user', sessionId: session, promptId: turn },
              {
                type: 'assistant',
                sessionId: session,
                message: {
                  id: 'same',
                  model: model.model,
                  stop_reason: 'end_turn',
                  usage: { ...usage, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
                }
              }
            ];
      writeFileSync(transcript_path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
      for (let i = 0; i < 2; i++)
        await syncTranscript(
          c,
          binding,
          { hook_event_name: 'UserPromptSubmit', turn_id: turn, prompt_id: turn, transcript_path },
          { env: {} }
        );
    };
    await bill(p.c, b);
    assert.equal(f.admit(p, b, { driverKind: child.driver }).unjoinable, undefined);
    assert.equal(f.note(p, b, child), null);
    f.record(child, 'session-a');
    const found = await f.classify(child, 'session-a');
    assert.equal(found.kind, 'helper');
    const h = child.c.attach(found.parent, 'session-a', 'p1', { t3: found.t3 });
    await bill(child.c, h);
    const state = p.c.runtime.read(b.root);
    assert.equal(total(state.ledger, state.expected).amount, '5200000000');
    assert.equal(state.triggered, true);
    assert.equal(Object.keys(state.ledger).length, 4);
    for (const [c, subject] of [
      [p.c, b],
      [child.c, h]
    ])
      assert.equal((await c.boundary(subject, { id: 'tool:same', work: 'task' }, {})).allow, false);
  });

test('T3 refuses ambiguous, remote, disabled, mismatched and unsupported targets, missing hooks, untrusted Codex and modified payloads', t => {
  const f = server(t),
    p = f.add('ag'),
    b = f.start(p);
  const target = { providerInstanceId: 'codex' };
  const denied = (to = target) => assert.equal(f.admit(p, b, to).unjoinable, true);
  denied();
  const child = f.add('codex', { approve: false });
  denied();
  assert.equal(f.call(p, b, 'delegate_task', { task, target, isolation: 'worktree' }).unjoinable, true);
  const config = trust(child.home),
    clean = readFileSync(config, 'utf8');
  assert.equal(f.admit(p, b, target).unjoinable, undefined);
  for (const to of [
    { driverKind: 'antigravity' },
    { ...target, environmentId: 'remote' },
    { providerInstanceId: 'unsupported' },
    { driverKind: 'opencode' },
    { ...target, driverKind: 'claudeAgent' },
    { providerInstanceId: 'other' }
  ])
    denied(to);
  // A trusted global account still cannot delegate into a checkout that disables hooks.
  mkdirSync(join(f.cwd, '.codex'), { recursive: true });
  const checkout = join(f.cwd, '.codex', 'config.toml');
  writeFileSync(checkout, '[features]\ncodex_hooks = false\n');
  assert.equal(f.call(p, b, 'delegate_task', { task, target, isolation: 'worktree' }).unjoinable, true);
  unlinkSync(checkout);
  for (const bad of [
    clean.replace('true', 'false'),
    clean.replace('sha256:', 'sha256:bad'),
    clean.replace('trusted_hash', 'enabled = false\ntrusted_hash')
  ]) {
    writeFileSync(config, bad);
    denied();
  }
  writeFileSync(config, clean);
  const hooks = join(child.home, 'hooks.json'),
    original = json(hooks);
  unlinkSync(hooks);
  denied();
  write(hooks, { ...original, hooks: { ...original.hooks, PreToolUse: [] } });
  denied();
  write(hooks, original);
  const marker = join(child.dir, 'runtime', 'turns', REMOVING);
  mkdirSync(join(child.dir, 'runtime', 'turns'), { recursive: true, mode: 0o700 });
  writeFileSync(marker, 'removing');
  denied();
  assert.ok(f.note(p, b, child));
  unlinkSync(marker);
  assert.equal(f.admit(p, b, target).unjoinable, undefined);
  writeFileSync(join(json(join(child.dir, 'receipt.json')).payload, 'integrations', 'entry.mjs'), 'changed');
  denied();
  assert.deepEqual(f.pending(child), []);
});

test('T3 refuses spend-limited delegation and provider restart onto Antigravity, including at helper join', async t => {
  const f = server(t),
    p = f.add('codex'),
    child = f.add('ag'),
    b = f.start(p, 'PERSIST $5\nShip it.');
  assert.match(f.admit(p, b, { providerInstanceId: 'ag' }).issue, /track spend/);
  f.record(child);
  assert.match((await f.classify(child)).block, /track spend/);
  f.db.providerThread({ id: 'switch', thread: 'thread-a', native: 'moved', instance: 'ag', driver: 'antigravity' });
  f.db.restart({ run: 'run-1', providerThread: 'switch', message: 'm-run-1' });
  assert.match((await f.classify(child, 'moved')).block, /track spend/);
  assert.equal(child.c.lookup('moved'), null);
});

test('T3 cross-provider continuations keep the owner and invalidate the earlier session, even with identical native ids', async t => {
  const f = server(t),
    p = f.add('codex'),
    child = f.add('ag'),
    b = f.start(p);
  f.db.providerThread({ id: 'switch', thread: 'thread-a', native: b.session, instance: 'ag', driver: 'antigravity' });
  f.db.restart({ run: 'run-1', providerThread: 'switch', message: 'm-run-1' });
  const found = await f.classify(child, b.session);
  assert.equal(found.kind, 'continue');
  const next = child.c.continueRoot(b.session, b.turn, found.from, found.t3);
  assert.equal(next.owner, p.c.install.installationId);
  assert.equal(p.c.replaced(b), true);
  assert.equal(child.c.replaced(next), false);
  assert.equal(child.c.runtime.store.read(b.root), null);
  assert.throws(() => uninstall(child.options, f.deps), { code: 'active' });
  child.c.finish(next, 'done');
  recover(child.options, f.deps);
  assert.deepEqual(json(join(child.dir, 'runtime', 'foreign-claims.json')), {});
  assert.throws(() => child.c.runtimeFor({ ...next, owner: '../invalid' }), { code: 'owner' });
});

test('T3 verifies follow-up targets and restricts closing tools to helpers owned by this request', t => {
  const f = server(t),
    p = f.add('ag'),
    child = f.add('claude', { scope: 'project' }),
    b = f.start(p);
  assert.equal(f.note(p, b, child), null);
  f.record(child);
  const send = ['t3_thread_send', 't3_thread_send_attachments', 't3_pending_request_respond'];
  const end = ['t3_thread_interrupt', 't3_thread_organize', 't3_queue_cancel'];
  const check = (subject, tools, blocked) => {
    for (const name of tools)
      for (const action of ['archive', 'settle']) {
        const queuedRunId = 'queue-' + nextCall();
        if (name === 't3_queue_cancel')
          f.db.run({
            id: queuedRunId,
            thread: 'thread-b',
            ordinal: nextCall() + 10,
            providerThread: 'pt-thread-b',
            status: 'queued',
            message: 'm-' + queuedRunId
          });
        const result = f.call(p, subject, name, { threadId: 'thread-b', action, queuedRunId });
        assert.equal(Boolean(result.unjoinable), blocked, name);
        if (name === 't3_queue_cancel') f.db.finish(queuedRunId);
      }
  };
  check(b, [...send, ...end], false);
  const file = join(child.home, 'settings.json');
  assert.ok(existsSync(file));
  unlinkSync(file);
  check(b, send, true);
  check(b, end, false);
  f.db.finish('run-1');
  turn(f.db, { run: 'run-2', ordinal: 2, driver: p.driver, instance: p.instance, text: 'HURRY UP 1h' });
  const next = p.c.receive('session-a', 'p2', 'HURRY UP 1h', {
    t3: { thread: 'thread-a', run: 'run-2', request: 'run-2', instance: p.instance }
  });
  check(next, [...send, ...end], true);
});

test('A delegation between the uninstall preflight and the locked check protects the target before its helper boots', t => {
  const f = server(t),
    p = f.add('ag'),
    child = f.add('codex'),
    b = f.start(p);
  t.mock.method(Date, 'now', () => f.clock.now().wall);
  let admitted = false;
  assert.throws(
    () =>
      uninstall(child.options, {
        ...f.deps,
        checkpoint(stage) {
          if (stage === 'checked') {
            assert.equal(f.note(p, b, child), null);
            admitted = true;
          }
        }
      }),
    { code: 'active' }
  );
  assert.equal(admitted, true);
  p.c.finish(b, 'done');
  assert.throws(() => uninstall(child.options, f.deps), { code: 'active' });
  f.clock.advance(3600000);
  assert.equal(uninstall(child.options, f.deps).registered, false);
});

for (const [delay, instruction] of [
  [14340000, /Wrap-up reserve/],
  [14401000, /Stop now/]
])
  test('A Codex helper checks the live Antigravity limit after booting for ' + delay + ' ms', async t => {
    const f = server(t),
      p = f.add('ag'),
      child = f.add('codex'),
      b = f.start(p);
    assert.equal(f.note(p, b, child), null);
    f.record(child);
    f.clock.advance(delay);
    const result = await hook(child.c, {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'session-b',
      turn_id: 'q1',
      cwd: f.cwd,
      prompt: task
    });
    assert.match(result.hookSpecificOutput.additionalContext, instruction);
  });

test('A reused Codex helper accepts a follow-up on the same request and blocks a follow-up on a different request', async t => {
  const f = server(t),
    p = f.add('ag'),
    child = f.add('codex'),
    b = f.start(p);
  assert.equal(f.note(p, b, child), null);
  f.record(child);
  const submit = turn_id =>
    hook(child.c, { hook_event_name: 'UserPromptSubmit', session_id: 'session-b', turn_id, cwd: f.cwd, prompt: task });
  const follow = (run, ordinal) => {
    const delegatedTaskId = 'send-' + ordinal;
    f.db.subagent({ id: delegatedTaskId, parent: 'thread-a', run, child: 'thread-b', instance: child.instance });
    turn(f.db, {
      thread: 'thread-b',
      run: 'follow-' + ordinal,
      ordinal,
      text: task,
      createdBy: 'agent',
      creationSource: 'mcp',
      senderThreadId: 'thread-a',
      delegatedTaskId
    });
  };
  await submit('q1');
  f.db.finish('run-b');
  follow('run-1', 2);
  assert.match((await submit('q2')).hookSpecificOutput.additionalContext, /helper sharing/);
  f.db.finish('follow-2');
  f.db.finish('run-1');
  turn(f.db, { run: 'run-2', ordinal: 2, driver: p.driver, instance: p.instance, text: 'HURRY UP 1h' });
  p.c.receive('session-a', 'p2', 'HURRY UP 1h', { t3: { thread: 'thread-a', run: 'run-2', request: 'run-2', instance: p.instance } });
  follow('run-2', 3);
  assert.equal((await submit('q3')).decision, 'block');
  assert.deepEqual(child.c.lookup('session-b').root, b.root);
});

test('A local pre-upgrade route can delegate on its own server without leaking to another T3 state directory', async t => {
  const f = server(t),
    p = f.add('ag'),
    child = f.add('codex'),
    local = p.c.t3Found;
  p.c.t3Found = null;
  const { owner: _owner, ...legacy } = f.start(p);
  for (const key of [
    { t3: 'thread-a', request: 'run-1' },
    { t3: 'thread-a', run: 'run-1' }
  ])
    p.c.bindings.transaction(key, () => ({ value: legacy }));
  p.c.t3Found = local;
  assert.deepEqual(p.c.t3Run('thread-a', 'run-1'), legacy);
  assert.deepEqual(p.c.t3Root('thread-a', 'run-1'), legacy);
  assert.equal(f.note(p, legacy, child), null);
  assert.equal(f.pending(child)[0].parent.owner, p.c.install.installationId);
  f.record(child);
  assert.equal((await f.classify(child)).kind, 'helper');
  child.c.t3Found = { ...child.c.t3Found, stateDir: join(f.cwd, 'other-server') };
  assert.equal(child.c.t3Root('thread-a', 'run-1'), null);
  assert.deepEqual(f.pending(child), []);
});

for (const [host, variable] of [
  ['codex', 'CODEX_HOME'],
  ['claude', 'CLAUDE_CONFIG_DIR']
])
  test('A default T3 profile cannot borrow the calling ' + host + ' profile’s hooks', t => {
    const f = server(t),
      p = f.add(host),
      b = f.start(p),
      previous = process.env[variable];
    t.after(() => {
      if (previous === undefined) delete process.env[variable];
      else process.env[variable] = previous;
    });
    process.env[variable] = p.home;
    f.instances.default = { driver: p.driver };
    write(f.settings, { providerInstances: f.instances });
    const target = { providerInstanceId: 'default' };
    assert.equal(f.admit(p, b, target).unjoinable, true);
    f.instances.default.environment = { [variable]: p.home };
    write(f.settings, { providerInstances: f.instances });
    assert.equal(f.admit(p, b, target).unjoinable, undefined);
  });

test('An async helper keeps its target installed after the parent finishes until it joins and settles', async t => {
  const f = server(t),
    p = f.add('ag'),
    child = f.add('codex'),
    b = f.start(p);
  t.mock.method(Date, 'now', () => f.clock.now().wall);
  assert.equal(f.note(p, b, child), null);
  p.c.finish(b, 'done');
  assert.throws(() => uninstall(child.options, f.deps), { code: 'active' });
  f.record(child);
  await hook(child.c, { hook_event_name: 'UserPromptSubmit', session_id: 'session-b', turn_id: 'q1', cwd: f.cwd, prompt: task });
  assert.deepEqual(f.pending(child), []);
  assert.throws(() => uninstall(child.options, f.deps), { code: 'active' });
  child.c.finish(child.c.lookup('session-b'), 'done');
  assert.equal(uninstall(child.options, f.deps).registered, false);
});

for (const host of ['claude', 'ag'])
  test('Spend activation refuses missing prior ' + host + ' coverage after a return to Codex', async t => {
    const f = server(t),
      p = f.add('codex'),
      other = f.add(host),
      b = f.start(p, 'Fix the parser.');
    const away = await f.restart(other, 'away');
    if (host === 'claude') {
      const transcript_path = join(f.cwd, 'away.jsonl');
      const rows = [
        { type: 'user', sessionId: away.session, promptId: away.turn },
        {
          type: 'assistant',
          sessionId: away.session,
          message: { id: 'prior', model: 'test', usage: { input_tokens: 1000, output_tokens: 1 } }
        }
      ];
      writeFileSync(transcript_path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
      await syncTranscript(other.c, away, { hook_event_name: 'UserPromptSubmit', prompt_id: away.turn, transcript_path });
    }
    const back = await f.restart(p, 'back');
    assert.deepEqual(back.root, b.root);
    await assert.rejects(
      p.c.command(back, 'exec_command', { cmd: 'hurry-up arm --spend 5' }, { model: { provider: 'openai', model: 'test' } }),
      /prior spend/i
    );
    assert.equal(p.c.runtime.receipt(b.root).state, null);
    await p.c.command(back, 'exec_command', { cmd: 'hurry-up arm --time 10m' });
    assert.ok(p.c.runtime.read(b.root));
  });

test('An active unarmed root on another installation blocks uninstall until finished', async t => {
  const f = server(t),
    p = f.add('codex'),
    other = f.add('claude'),
    b = f.start(p, 'Fix the parser.');
  const moved = await f.restart(other, 'away');
  assert.equal(p.c.runtime.receipt(b.root).state, null);
  assert.equal(other.c.tracking(moved), true);
  assert.throws(() => uninstall(other.options, f.deps), { code: 'active' });
  other.c.finish(moved, 'done');
  assert.equal(uninstall(other.options, f.deps).registered, false);
});

test('Global and project target hooks both protect, recognize and verify the same T3 delegation', async t => {
  const f = server(t),
    p = f.add('ag'),
    global = f.add('claude'),
    project = f.add('claude', { scope: 'project' }),
    b = f.start(p);
  assert.equal(f.note(p, b, project), null);
  for (const child of [project, global]) assert.ok((await f.classify(child)).block);
  f.record(project);
  for (const child of [project, global]) {
    assert.throws(() => uninstall(child.options, f.deps), { code: 'active' });
    assert.equal((await f.classify(child)).kind, 'helper');
  }
  for (const child of [project, global]) assert.equal((await f.classify(child)).kind, 'helper');
  await hook(project.c, { hook_event_name: 'UserPromptSubmit', session_id: 'session-b', prompt_id: 'q1', cwd: f.cwd, prompt: task });
  assert.deepEqual(f.pending(project), []);
  const moved = await f.restart(project, 'away');
  assert.deepEqual(moved.root, b.root);
  assert.equal((await f.classify(global, 'away')).kind, 'continue');
  assert.equal(f.note(project, moved, global), null);
  assert.ok((await f.classify(global, 'another-helper')).block);
  f.db.subagent({ id: 'sub-c', parent: 'thread-a', run: 'run-1', child: 'thread-c', instance: global.instance });
  turn(f.db, {
    thread: 'thread-c',
    native: 'another-helper',
    run: 'run-c',
    text: task,
    instance: global.instance,
    driver: global.driver,
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  assert.equal((await f.classify(global, 'another-helper')).kind, 'helper');
});

test('A switched T3 parent can follow up and close its original helper while still checking the target', async t => {
  const f = server(t),
    p = f.add('ag'),
    other = f.add('codex'),
    child = f.add('claude'),
    b = f.start(p);
  assert.equal(f.note(p, b, child), null);
  f.record(child);
  const moved = await f.restart(other, 'away');
  const args = { threadId: 'thread-b', action: 'settle', queuedRunId: 'queue' };
  for (const name of ['t3_thread_send', 't3_pending_request_respond', 't3_thread_interrupt', 't3_thread_organize', 't3_queue_cancel']) {
    if (name === 't3_queue_cancel')
      f.db.run({
        id: args.queuedRunId,
        thread: 'thread-b',
        ordinal: 2,
        providerThread: 'pt-thread-b',
        status: 'queued',
        message: 'm-queue'
      });
    assert.equal(f.call(other, moved, name, args).unjoinable, undefined, name);
  }
  assert.equal(t3Delegating(other.c, moved, 'mcp__t3-code__t3_thread_send', args, f.cwd), null);
  unlinkSync(join(child.home, 'settings.json'));
  assert.equal(f.call(other, moved, 't3_thread_send', args).unjoinable, true);
});

if (process.platform !== 'win32')
  test('T3 accepts a symlinked Codex home only with approved hooks', t => {
    const f = server(t),
      p = f.add('ag'),
      b = f.start(p);
    const real = join(f.cwd, 'real-home');
    mkdirSync(real);
    symlinkSync(real, f.deps.env.CODEX_HOME, 'dir');
    const child = f.add('codex');
    const target = { providerInstanceId: child.instance };
    assert.equal(f.admit(p, b, target).unjoinable, undefined);
    unlinkSync(join(real, 'config.toml'));
    assert.equal(f.admit(p, b, target).unjoinable, true);
  });

test('T3 verifies the installed target Node executable and every recorded hook independently of the caller', t => {
  const f = server(t),
    p = f.add('ag'),
    b = f.start(p),
    node = join(f.cwd, process.platform === 'win32' ? 'other node.exe' : "other node's binary"),
    original = process.execPath;
  copyFileSync(original, node);
  try {
    process.execPath = node;
    f.add('claude');
  } finally {
    process.execPath = original;
  }
  const target = { providerInstanceId: 'claude' };
  assert.equal(f.admit(p, b, target).unjoinable, undefined);
  unlinkSync(node);
  assert.equal(f.admit(p, b, target).unjoinable, true);
  copyFileSync(original, node);
  assert.equal(f.admit(p, b, target).unjoinable, undefined);
  const file = join(f.deps.env.CLAUDE_CONFIG_DIR, 'settings.json');
  const settings = json(file);
  settings.hooks.Stop = [];
  write(file, settings);
  assert.equal(f.admit(p, b, target).unjoinable, true);
});

test('a bogus bootstrap hash cannot hide a missing Claude target payload', async t => {
  const { targetFor } = await import('../integrations/t3-target.mjs');
  const f = server(t),
    p = f.add('ag'),
    b = f.start(p),
    child = f.add('claude'),
    file = join(child.dir, 'receipt.json'),
    receipt = json(file);
  const find = () => targetFor(p.c, b, { providerInstanceId: 'claude' }, f.cwd, T3_DRIVERS, { requireGlobal: true });
  assert.equal(find().installations.length, 1);
  write(file, { ...receipt, bootstrapHash: 'bogus' });
  unlinkSync(join(receipt.payload, 'integrations', 'entry.mjs'));
  assert.match(find().issue, /missing or changed Hurry Up payload/);
});

test('worktree targets require a verified global profile and respect checkout overrides even for the caller', async t => {
  const { targetFor } = await import('../integrations/t3-target.mjs');
  const f = server(t),
    p = f.add('ag'),
    b = f.start(p);
  const alias = join(temp(t), 'checkout-alias');
  symlinkSync(f.cwd, alias, 'junction');
  const find = (instance, caller = p, binding = b) => {
    const lookup = cwd => targetFor(caller.c, binding, { providerInstanceId: instance }, cwd, T3_DRIVERS, { requireGlobal: true });
    const direct = lookup(f.cwd);
    assert.deepEqual(lookup(alias), direct);
    return direct;
  };
  f.add('claude', { scope: 'project' });
  assert.match(find('claude').issue, /global/);
  f.add('claude');
  assert.equal(find('claude').installations.length, 1);
  write(join(f.cwd, '.claude', 'settings.local.json'), { disableAllHooks: true });
  assert.match(find('claude').issue, /disabled/);
  const codex = f.add('codex', { approve: false });
  assert.ok(find('codex').issue.includes('CODEX_HOME='));
  assert.ok(find('codex').issue.includes(codex.home));
  trust(codex.home);
  assert.equal(find('codex').installations[0].scope, 'global');
  mkdirSync(join(f.cwd, '.codex'), { recursive: true });
  writeFileSync(join(f.cwd, '.codex', 'config.toml'), '[features]\nhooks = false\n');
  assert.match(find('codex').issue, /disabled/);
  writeFileSync(join(codex.dir, 'codex-hook.mjs'), 'changed');
  assert.match(find('codex').issue, /bootstrap/);
  writeFileSync(join(p.dir, 'journal.json'), '{}');
  assert.match(find('ag').issue, /journal/);
});

test(
  'Codex sharing one hooks file checks the shadow home approval and binary independently',
  { skip: process.platform === 'win32' },
  async t => {
    const { targetFor } = await import('../integrations/t3-target.mjs');
    const f = server(t),
      p = f.add('ag'),
      b = f.start(p);
    const child = f.add('codex');
    const shadow = join(f.cwd, "shadow 'home"),
      executable = join(f.cwd, 'custom codex');
    mkdirSync(shadow);
    symlinkSync(join(child.home, 'hooks.json'), join(shadow, 'hooks.json'));
    f.instances.codex.config.shadowHomePath = shadow;
    f.instances.codex.config.binaryPath = executable;
    write(f.settings, { providerInstances: f.instances });
    const check = () => targetFor(p.c, b, { providerInstanceId: 'codex' }, f.cwd, T3_DRIVERS, { requireGlobal: true });
    assert.ok(check().issue.includes(executable));
    assert.match(check().issue, /shadow .*home/);
    const options = { ...child.options, shadowHomePath: shadow, executable };
    install(options, f.deps);
    const states = () => status(child.options, f.deps).approvals.map(a => a.state);
    assert.deepEqual(states(), ['approved (awaiting first use)', 'approval required (0/7)']);
    const config = trust(shadow);
    assert.equal(check().installations.length, 1);
    assert.deepEqual(states(), ['approved (awaiting first use)', 'approved (awaiting first use)']);
    const original = readFileSync(config, 'utf8');
    writeFileSync(config, original.replace('trusted_hash', 'enabled = false\ntrusted_hash'));
    assert.equal(states()[1], 'disabled');
    assert.match(check().issue, /disabled/);
    writeFileSync(config, '[broken');
    assert.equal(states()[1], 'cannot verify');
    assert.match(check().issue, /cannot verify/);
  }
);

test('legacy direct Codex hooks verify before migrating in place with unrelated hooks on both sides', async t => {
  const { hookEdits } = await import('../integrations/registration.mjs');
  const { targetFor } = await import('../integrations/t3-target.mjs');
  const f = server(t),
    p = f.add('ag'),
    b = f.start(p);
  const child = f.add('codex');
  const receiptPath = join(child.dir, 'receipt.json'),
    receipt = json(receiptPath);
  const direct = hookEdits('codex', child.home, receipt.payload, join(child.dir, 'installation.json'));
  const file = join(child.home, 'hooks.json'),
    hooks = json(file).hooks;
  for (const edit of direct) hooks[edit.path[1]] = [edit.value];
  write(file, { hooks });
  receipt.edits = [...direct, ...receipt.edits.filter(e => e.kind !== 'json-array')];
  delete receipt.bootstrapHash;
  write(receiptPath, receipt);
  for (const name of ['current.json', 'codex-hook.mjs']) unlinkSync(join(child.dir, name));
  trust(child.home);
  const find = () => targetFor(p.c, b, { providerInstanceId: 'codex' }, f.cwd, T3_DRIVERS, { requireGlobal: true });
  assert.equal(find().installations.length, 1);
  for (const group of Object.values(hooks)) {
    group.unshift({ hooks: [{ command: 'before' }] });
    group.push({ hooks: [{ command: 'after' }] });
  }
  write(file, { hooks });
  const before = readFileSync(join(child.home, 'config.toml'), 'utf8');
  assert.equal(install({ ...child.options, dryRun: true }, f.deps).approvalImpact, 'approval required');
  install(child.options, f.deps);
  for (const group of Object.values(json(file).hooks)) {
    assert.equal(group.length, 3);
    assert.equal(group[0].hooks[0].command, 'before');
    assert.match(group[1].hooks[0].command, /codex-hook\.mjs/);
    assert.equal(group[2].hooks[0].command, 'after');
  }
  assert.equal(readFileSync(join(child.home, 'config.toml'), 'utf8'), before);
  assert.match(find().issue, /approval required/);
});

test('A verified local relay crosses installed Claude and Codex profiles on one T3 server', t => crossProfileRelay(t, false));
test('A verified local relay crosses installed profiles via a symlink', t => crossProfileRelay(t, true));

async function crossProfileRelay(t, alias) {
  const f = server(t),
    lead = f.add('claude'),
    target = f.add('codex');
  if (alias) {
    const path = join(f.cwd, 'linked-state');
    symlinkSync(f.db.stateDir, path, process.platform === 'win32' ? 'junction' : 'dir');
    target.c.t3Found.stateDir = path;
  }
  const top = { lineage: { parentThreadId: null, relationshipToParent: null } };
  f.db.thread('thread-a', top);
  f.db.thread('thread-b', top);
  f.start(lead, 'Start a review.');
  const text = 'HURRY UP 5m\nCheck the changes.';
  await hook(lead.c, {
    hook_event_name: 'PreToolUse',
    session_id: 'session-a',
    prompt_id: 'p1',
    cwd: f.cwd,
    tool_name: 'mcp__t3-code__t3_thread_launch',
    tool_use_id: 'launch',
    tool_input: { message: text }
  });
  turn(f.db, {
    thread: 'thread-b',
    native: 'session-b',
    run: 'run-b',
    instance: target.instance,
    driver: target.driver,
    text,
    createdBy: 'agent',
    creationSource: 'mcp',
    senderThreadId: 'thread-a'
  });
  const input = { hook_event_name: 'UserPromptSubmit', session_id: 'session-b', turn_id: 'b', cwd: f.cwd, prompt: text };
  const result = await hook(target.c, input);
  assert.match(result.systemMessage, /5m/);
  assert.equal(target.c.runtime.read(target.c.lookup('session-b').root).intent.limits.timeMs, 300000);
  assert.equal(lead.c.runtime.read(lead.c.lookup('session-a').root), null);
}

for (const host of ['ag', 'claude', 'codex']) {
  test(host + ' refuses a verified spend relay after a provider switch and keeps refusing later tools', async t => {
    const f = server(t),
      owner = f.add(host === 'codex' ? 'claude' : 'codex'),
      other = f.add(host);
    f.db.thread('thread-a', { lineage: { parentThreadId: null, relationshipToParent: null } });
    const original = f.start(owner, 'Review.');
    const moved = await f.restart(other, 'away');
    const prompt = 'HURRY UP $2';
    f.db.message({
      thread: 'thread-a',
      run: 'run-1',
      id: 'relay',
      text: prompt,
      createdBy: 'agent',
      creationSource: 'mcp',
      linkedSender: { environmentId: 'remote', threadId: 'lead', title: 'Lead' }
    });
    const event = { conversationId: moved.session, workspacePaths: [f.cwd], transcriptPath: join(f.cwd, 'transcript') };
    const input = { session_id: moved.session, cwd: f.cwd, turn_id: '1', prompt_id: '1' };
    let message;
    if (host === 'ag') {
      write(event.transcriptPath, { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: prompt });
      const result = await handle(other.c, { ...event, hook_event_name: 'PreInvocation', invocationNum: 0, initialNumSteps: 2 });
      message = result.injectSteps[0].ephemeralMessage;
    } else {
      const result = await hook(other.c, { ...input, hook_event_name: 'UserPromptSubmit', prompt });
      message = result.hookSpecificOutput.additionalContext;
    }
    assert.match(message, /blocked.*(?:cost|spend)/i);
    const receipt = owner.c.runtime.receipt(original.root);
    assert.match(receipt.state.issues.join(' '), host === 'ag' ? /per-request usage/i : /prior spend/i);
    assert.equal(receipt.baseline, undefined);
    for (let i = 1; i <= 2; i++) {
      const decision =
        host === 'ag'
          ? (await handle(other.c, { ...event, hook_event_name: 'PreToolUse', stepIdx: i, toolCall: { name: 'read_file', args: {} } }))
              .decision
          : (await hook(other.c, { ...input, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {}, tool_use_id: 'tool-' + i }))
              .hookSpecificOutput.permissionDecision;
      assert.equal(decision, 'deny');
    }
  });
}

test('Antigravity tool launch without a limit records the root for a delegated Codex helper', async t => {
  const f = server(t),
    p = f.add('ag'),
    child = f.add('codex');
  const event = {
    conversationId: 'session-a',
    workspacePaths: [f.cwd],
    transcriptPath: join(f.cwd, 'transcript'),
    artifactDirectoryPath: '/home/.gemini/antigravity-acp/brain/session'
  };
  const text = 'Check the results.';
  turn(f.db, { text, driver: p.driver, instance: p.instance, createdBy: 'agent', creationSource: 'mcp' });
  write(event.transcriptPath, {
    step_index: 0,
    type: 'USER_INPUT',
    source: 'USER_EXPLICIT',
    content: "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n" + text
  });
  assert.deepEqual(await handle(p.c, { ...event, hook_event_name: 'PreInvocation', invocationNum: 0, initialNumSteps: 1 }), {});
  assert.equal(p.c.t3Root('thread-a', 'run-1')?.session, 'session-a');
  const args = { task, target: { providerInstanceId: 'codex' } };
  assert.deepEqual(
    await handle(p.c, { ...event, hook_event_name: 'PreToolUse', stepIdx: 2, toolCall: { name: 'mcp_t3-code_delegate_task', args } }),
    {}
  );
  f.record(child);
  assert.deepEqual(
    await hook(child.c, { hook_event_name: 'UserPromptSubmit', session_id: 'session-b', turn_id: 'first', cwd: f.cwd, prompt: task }),
    {}
  );
  assert.equal(child.c.runtime.read(child.c.require('session-b').root), null);
});

for (const linked of [false, true]) {
  test(`Antigravity ACP routes a ${linked ? 'linked' : 'local'} agent wake before transcript delivery to a delegated Codex child`, async t => {
    const f = server(t),
      p = f.add('ag'),
      child = f.add('codex');
    f.db.thread('thread-a', { lineage: { parentThreadId: null, relationshipToParent: null } });
    const event = {
      conversationId: 'session-a',
      workspacePaths: [f.cwd],
      transcriptPath: join(f.cwd, 'transcript'),
      artifactDirectoryPath: '/home/.gemini/antigravity-acp/brain/session'
    };
    const invoke = () => handle(p.c, { ...event, hook_event_name: 'PreInvocation', invocationNum: 0, initialNumSteps: 1 });
    const text = 'Check the results.';
    turn(f.db, { text, driver: p.driver, instance: p.instance });
    write(event.transcriptPath, { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: text });
    assert.deepEqual(await invoke(), {});
    const original = p.c.require('session-a');
    await handle(p.c, { ...event, hook_event_name: 'Stop', fullyIdle: true });
    f.db.finish('run-1');
    turn(f.db, {
      run: 'wake',
      ordinal: 2,
      text: 'Review the result.',
      createdBy: 'agent',
      creationSource: 'mcp',
      ...(linked ? { linkedSender: { threadId: 'sender', environmentId: 'remote' } } : { senderThreadId: 'sender' })
    });
    assert.deepEqual(await invoke(), {});
    const args = { task, target: { providerInstanceId: 'codex' } };
    assert.deepEqual(
      await handle(p.c, { ...event, hook_event_name: 'PreToolUse', stepIdx: 2, toolCall: { name: 'mcp_t3-code_delegate_task', args } }),
      {}
    );
    f.db.subagent({ id: 'sub', parent: 'thread-a', run: 'wake', child: 'thread-b', instance: child.instance });
    turn(f.db, {
      thread: 'thread-b',
      native: 'session-b',
      run: 'child',
      text: task,
      instance: child.instance,
      driver: child.driver,
      createdBy: 'agent',
      creationSource: 'mcp',
      senderThreadId: 'thread-a'
    });
    const accepted = await hook(child.c, {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'session-b',
      turn_id: 'first',
      cwd: f.cwd,
      prompt: task
    });
    assert.deepEqual(accepted, {});
    assert.deepEqual(p.c.t3Run('thread-a', 'wake').root, original.root);
    assert.equal(p.c.runtime.read(original.root), null);
    assert.equal(child.c.runtime.read(child.c.require('session-b').root), null);
  });
}

test('Antigravity ACP cannot assign an inter-thread wake to a superseded request', async t => {
  const f = server(t),
    p = f.add('ag');
  f.start(p, 'Ordinary work.');
  f.db.finish('run-1');
  turn(f.db, { run: 'replacement', ordinal: 2, text: 'HURRY UP 5m' });
  f.db.finish('replacement');
  turn(f.db, { run: 'wake', ordinal: 3, text: 'Review the result.', createdBy: 'agent', creationSource: 'mcp', senderThreadId: 'sender' });
  const wake = await t3Turn(p.c, { session_id: 'session-a', cwd: f.cwd }, 'session-a', { wake: true });
  assert.equal(wake.from, undefined);
  assert.equal(wake.issue != null || wake.block != null, true);
  assert.equal(p.c.t3Run('thread-a', 'wake'), null);
});

for (const [condition, prompt, extra] of [
  ['limited request', 'HURRY UP 1m', {}],
  ['self-sent message', 'Ordinary work.', { senderThreadId: 'thread-a' }],
  ['scheduled message', 'Ordinary work.', { scheduledTaskId: 'scheduled' }],
  ['unidentified sender', 'Ordinary work.', { senderThreadId: undefined }]
])
  test('Antigravity ACP grants no promptless inter-thread route · ' + condition, async t => {
    const f = server(t),
      p = f.add('ag');
    const b = f.start(p, prompt);
    const before = p.c.runtime.receipt(b.root);
    f.db.finish('run-1');
    turn(f.db, {
      run: 'wake',
      ordinal: 2,
      text: 'HURRY UP OFF',
      createdBy: 'agent',
      creationSource: 'mcp',
      senderThreadId: 'sender',
      ...extra
    });
    const wake = await t3Turn(p.c, { session_id: 'session-a', cwd: f.cwd }, 'session-a', { wake: true });
    assert.equal(wake.from, undefined);
    assert.ok(wake.issue || wake.block);
    assert.equal(p.c.t3Run('thread-a', 'wake'), null);
    assert.deepEqual(p.c.runtime.receipt(b.root), before);
  });
