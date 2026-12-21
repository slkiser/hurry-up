import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { Controller, outcomeOf, toolWork } from '../integrations/common.mjs';
import { hook } from '../integrations/hooks.mjs';
import { handle as grok } from '../integrations/grok.mjs';
import { handle as agy } from '../integrations/antigravity.mjs';
import { createPlugin, setupPlugin } from '../integrations/opencode.mjs';
import { extension } from '../integrations/pi.mjs';
import { install } from '../installer/lifecycle.mjs';
import { respond } from '../integrations/control.mjs';
import { contract } from '../integrations/registry.mjs';
import { formatClock, tick } from '../src/core.mjs';
import { CLOCK_DESCRIPTION } from '../src/semantic.mjs';
import { clock, privateDirectory } from '../src/store.mjs';
import { piToolApi } from './pi-tools.mjs';
import { privateTemp } from './private-temp.mjs';

const home = privateTemp('v2-');
process.env.HURRY_UP_CONFIG_HOME = join(home, '.hurry-up');
const floor = 'PERSIST 30m nudge';
const reserve = 27 * 60000;
function fixture(host, { directory = privateTemp('wire-'), config = {}, projectDir } = {}) {
  const install = {
    version: 1,
    installationId: host,
    host,
    directory,
    runtimeDirectory: join(directory, 'runtime'),
    hostVersion: contract(host).versions.at(-1),
    payloadHash: 'build',
    activation: 'both',
    config,
    projectDir,
    capabilities: contract(host).capabilities
  };
  const start = clock();
  let ms = 0;
  const options = { now: () => ({ ...start, wall: start.wall + ms, mono: start.mono + ms }), hostVersion: install.hostVersion };
  const c = new Controller(install, options);
  const state = (session = 'root') => c.runtime.read(c.require(session).root);
  return {
    install,
    options,
    c,
    state,
    advance: n => {
      ms += n;
    }
  };
}
const native = { session_id: 'root', prompt_id: 'turn', turn_id: 'turn' };

function disableProject(t, projectDir) {
  const before = process.env.HURRY_UP_CONFIG_HOME;
  const user = privateTemp('disabled-');
  process.env.HURRY_UP_CONFIG_HOME = user;
  t.after(() => {
    process.env.HURRY_UP_CONFIG_HOME = before;
  });
  writeFileSync(join(user, 'config.json'), JSON.stringify({ disabledPaths: [projectDir], defaultCap: { timeMs: 5000, alwaysOn: true } }));
}

test('disabled paths override automatic, always-on and explicit activation for new requests', async t => {
  const projectDir = privateTemp('project-'),
    cwd = join(projectDir, 'sub');
  disableProject(t, projectDir);
  mkdirSync(cwd);
  writeFileSync(join(projectDir, '.hurry-up.json'), '{"defaultCap":{"alwaysOn":true,"timeMs":6000}}');
  const { c } = fixture('claude');
  for (const prompt of [
    'HURRY UP 5m',
    'ordinary work',
    '/hurry-up',
    '$hurry-up 5m',
    '/skill:hurry-up 5m',
    '/persist 5m',
    'PERSIST 5m',
    '$persist 5m'
  ]) {
    const binding = c.receive(prompt, 'turn', prompt, { cwd });
    const receipt = c.runtime.receipt(binding.root);
    assert.equal(receipt.enabled, false);
    assert.equal(receipt.baseline, undefined);
    await assert.rejects(c.command(binding, 'Bash', { command: 'hurry-up arm --cap 10m' }), /verified/);
    assert.equal(receipt.awaiting, false);
    assert.equal(receipt.state, null);
  }
  const sibling = c.receive('other', 'turn', 'ordinary work', { cwd: projectDir + '-other' });
  assert.equal(c.runtime.read(sibling.root).intent.limits.timeMs, 5000);
});

test('invalid project overrides cannot undo exclusions for either the pinned project or the working directory', t => {
  const projectDir = privateTemp('project-'),
    other = privateTemp('other-');
  disableProject(t, projectDir);
  writeFileSync(join(projectDir, '.hurry-up.json'), '{"disabledPaths":[]}');
  for (const [pinned, cwd] of [
    [projectDir, other],
    [other, projectDir]
  ]) {
    const { c, install } = fixture('codex', { projectDir: pinned });
    install.activation = 'explicit';
    const binding = c.receive('root', 'turn', '5m', { cwd, explicit: true });
    assert.equal(c.runtime.receipt(binding.root).enabled, false);
  }
});

test('disabling a project preserves existing limits on redelivery and attached helpers', t => {
  const cwd = privateTemp('project-'),
    { c } = fixture('claude'),
    parent = c.receive('root', 'turn', 'HURRY UP 5m', { cwd });
  disableProject(t, cwd);
  assert.ok(c.active(c.receive('root', 'turn', 'HURRY UP 5m', { cwd })));
  c.attach(parent, 'helper');
  const helper = c.receive('helper', 'attached', 'ordinary work', { cwd });
  assert.deepEqual(helper.root, parent.root);
  assert.ok(c.active(helper));
  assert.equal(c.active(c.receive('next', 'turn', 'HURRY UP 5m', { cwd })), false);
});

test('user caps and project overrides apply only at receipt, with explicit limits taking precedence', async t => {
  const projectDir = privateTemp('project-'),
    user = process.env.HURRY_UP_CONFIG_HOME;
  mkdirSync(user);
  t.after(() => {
    process.env.HURRY_UP_CONFIG_HOME = join(home, 'empty');
  });
  writeFileSync(
    join(user, 'config.json'),
    JSON.stringify({
      defaultCap: { timeMs: 1200000, cost: 5, mode: 'stop-and-report' },
      loopGuard: { sameErrorLimit: 3 }
    })
  );
  writeFileSync(join(projectDir, '.hurry-up.json'), JSON.stringify({ wrapUpReservePct: 15, loopGuard: { enabled: false } }));
  const { c, state } = fixture('claude', { projectDir, config: { mode: 'nudge', maxStopBounces: 2 } });
  for (const prompt of ['/hurry-up', 'HURRY UP']) {
    c.receive(prompt, 'turn', prompt);
    const s = state(prompt);
    assert.deepEqual(s.intent.limits, { timeMs: 1200000, cost: '5000000000' });
    assert.equal(s.intent.mode, 'stop-now');
    assert.equal(s.config.maxStopBounces, 2);
    assert.equal(s.config.wrapUpReserveFraction, 0.15);
    assert.deepEqual(s.config.loopGuard, { enabled: false, sameErrorLimit: 3 });
  }
  c.receive('plain', 'turn', 'fix it');
  assert.equal(state('plain'), null);
  c.receive('specific', 'turn', 'HURRY UP 3m');
  assert.deepEqual(state('specific').intent.limits, { timeMs: 180000 });
  writeFileSync(join(projectDir, '.hurry-up.json'), JSON.stringify({ defaultCap: { alwaysOn: true, timeMs: 5000 } }));
  const f = fixture('claude');
  await hook(f.c, { ...native, hook_event_name: 'UserPromptSubmit', cwd: projectDir, prompt: 'fix it' });
  assert.deepEqual(f.state().intent.limits, { timeMs: 5000, cost: '5000000000' });
  c.receive('later', 'turn', 'HURRY UP 2m');
  assert.deepEqual(state('later').intent.limits, { timeMs: 120000 });
  assert.equal(state('HURRY UP').intent.limits.timeMs, 1200000);
});

for (const host of ['claude', 'codex'])
  test(host + ' authorizes a clock read only for its own binding and tool', async () => {
    const { c, install, advance, state, options } = fixture(host);
    const b = c.receive('root', 'turn', floor),
      args = { binding: c.runtime.receipt(b.root).binding };
    const rpc = (method, params) => respond({ jsonrpc: '2.0', id: 1, method, params }, install).result;
    const tools = rpc('tools/list').tools;
    const clockTool = tools.find(t => t.name === 'hurryup_clock');
    assert.equal(clockTool.description, CLOCK_DESCRIPTION);
    assert.deepEqual(clockTool.inputSchema, tools.find(t => t.name === 'hurryup_status').inputSchema);
    assert.deepEqual(clockTool.annotations, { readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    const call = (name, parameters = args) => rpc('tools/call', { name, arguments: parameters });
    assert.equal(call('hurryup_clock').isError, true);
    const input = {
      ...native,
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__hurryup__hurryup_clock',
      tool_use_id: 'clock',
      tool_input: args
    };
    await assert.rejects(hook(c, { ...input, tool_input: { binding: 'wrong' } }), { code: 'control-binding' });
    advance(20000);
    const reply = await hook(c, input);
    assert.equal(reply.hookSpecificOutput.permissionDecision, 'allow');
    const view = state();
    tick(view, options.now());
    assert.equal(call('hurryup_clock').content[0].text, formatClock(view));
    assert.equal(call('hurryup_status').isError, true);
    assert.equal(call('hurryup_clock', { ...args, extra: 1 }).isError, true);
    assert.equal(state().elapsed, 0);
    for (const name of ['hurryup_clock', 'hurryup_status']) assert.deepEqual(toolWork(host, name, {}), { work: 'status', billable: false });
  });

for (const host of ['claude', 'codex', 'grok', 'antigravity'])
  test(host + ' blocks early voluntary Stop and settles in the reserve', async () => {
    const { c, advance } = fixture(host);
    const b = c.receive('root', 'turn', floor);
    const stop = () =>
      host === 'antigravity'
        ? agy(c, { hook_event_name: 'Stop', conversationId: 'root', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' })
        : host === 'grok'
          ? grok(c, { hook_event_name: 'Stop', reason: 'end_turn', sessionId: 'root', promptId: 'turn' })
          : hook(c, { ...native, hook_event_name: 'Stop' });
    const result = await stop();
    assert.equal(result.decision, host === 'antigravity' ? 'continue' : 'block');
    assert.match(result.reason, /27m until wrap-up/);
    assert.ok(result.reason.length <= 256);
    assert.equal(c.active(b), true);
    c.handoff();
    advance(reserve);
    assert.equal((await stop()).decision, undefined);
    assert.equal(c.active(b), false);
  });

test('Antigravity USER_CANCELED Stop is never bounced even with empty error', async () => {
  const { c } = fixture('antigravity');
  const b = c.receive('root', 'turn', floor);
  const canceled = await agy(c, {
    hook_event_name: 'Stop',
    conversationId: 'root',
    fullyIdle: true,
    error: '',
    terminationReason: 'USER_CANCELED'
  });
  assert.equal(canceled.decision, undefined);
  assert.equal(c.active(b), false);
});

test('Grok and Antigravity return the clock in the local denial channel', async () => {
  for (const host of ['grok', 'antigravity']) {
    const { c, state } = fixture(host);
    c.receive('root', 'turn', floor);
    const text =
      host === 'grok'
        ? (await grok(c, { hook_event_name: 'PreToolUse', sessionId: 'root', toolUseId: 'clock', toolName: 'hurryup-grok__hurryup_clock' }))
            .hookSpecificOutput.permissionDecisionReason
        : (
            await agy(c, {
              hook_event_name: 'PreToolUse',
              conversationId: 'root',
              stepIdx: 1,
              toolCall: { name: 'call_mcp_tool', args: { ServerName: 'hurryup-antigravity', ToolName: 'hurryup_clock' } }
            })
          ).reason;
    assert.equal(text, formatClock(state()));
  }
});

test('Pi restarts only the same persistent request, with a bounded follow-up, and returns loop breaks in tool results', async t => {
  const f = fixture('pi'),
    handlers = {},
    tools = {},
    sent = [];
  const pi = {
    ...piToolApi(tools),
    on: (name, fn) => {
      handlers[name] = fn;
    },
    registerTool: tool => {
      tools[tool.name] = tool;
    },
    appendEntry() {},
    sendMessage: (message, options) => sent.push({ message, options })
  };
  const ctx = { sessionManager: { getSessionId: () => 'root', getEntries: () => [] }, isIdle: () => true };
  const { current } = extension(pi, f.install, f.options);
  t.after(() => handlers.session_shutdown());
  handlers.input({ text: floor }, ctx);
  const binding = current();
  assert.equal((await tools.hurryup_clock.execute()).content[0].text, formatClock(f.state()));
  let reply;
  for (let i = 0; i < 4; i++)
    reply = await handlers.tool_result(
      { toolCallId: String(i), toolName: 'bash', isError: true, content: [{ type: 'text', text: 'failed' }] },
      ctx
    );
  assert.match(reply.content.at(-1).text, /Stop repeating/);
  await handlers.agent_settled({}, ctx);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].options.triggerTurn, true);
  assert.match(sent[0].message.content, /until wrap-up/);
  assert.equal(f.c.active(binding), true);
  f.advance(reserve);
  await handlers.agent_settled({}, ctx);
  assert.equal(sent.length, 1);
  assert.equal(f.c.active(binding), false);
  // Early Pi versions report Escape/cancellation on the last assistant message rather than agent_settled.
  for (const message of [
    { role: 'assistant', stopReason: 'aborted' },
    { role: 'assistant', stopReason: 'cancelled' },
    { role: 'assistant', aborted: true },
    { role: 'assistant', stopReason: 'error' }
  ]) {
    handlers.input({ text: floor }, ctx);
    await handlers.message_end({ message }, ctx);
    await handlers.agent_settled({}, ctx);
    assert.equal(sent.length, 1, 'an interrupted or errored run must stay stopped');
    assert.equal(f.c.active(current()), false);
  }
  // A retried error that later succeeds clears the interrupted flag and still bounces before wrap-up.
  handlers.input({ text: floor }, ctx);
  await handlers.message_end({ message: { role: 'assistant', stopReason: 'error' } }, ctx);
  await handlers.message_end({ message: { role: 'assistant', stopReason: 'stop' } }, ctx);
  await handlers.agent_settled({}, ctx);
  assert.equal(sent.length, 2, 'a recovered retry still respects the persistent floor');
  assert.equal(f.c.active(current()), true);
  await handlers.agent_settled({ aborted: true }, ctx);
  assert.equal(sent.length, 2, 'an aborted settlement ends the bounced run');
  assert.equal(f.c.active(current()), false);
});

test('OpenCode 2 resumes a successful execution by synthetic message and keeps its clock through wrap-up', async t => {
  const f = fixture('opencode'),
    hooks = {},
    sent = [],
    events = new PassThrough({ objectMode: true });
  const register = async (name, fn) => {
    hooks[name] = fn;
  };
  const ctx = {
    session: {
      hook: register,
      get: async () => ({ id: 'root' }),
      synthetic: async e => {
        sent.push(e);
      }
    },
    tool: { hook: register, transform: async fn => fn({ add() {} }) },
    event: { subscribe: () => events }
  };
  const cleanup = await setupPlugin(ctx, f.install, f.options);
  t.after(async () => {
    events.end();
    await cleanup();
  });
  await hooks.prompt({ sessionID: 'root', messageID: 'turn', prompt: { text: floor } });
  const end = async id => {
    await hooks.context({ sessionID: 'root', messages: [{ id, role: 'user', content: [] }] });
    const read = once(events, 'data');
    events.write({ type: 'session.execution.succeeded', id, created: Date.now() + 1, data: { sessionID: 'root' } });
    await read;
    await new Promise(resolve => setImmediate(resolve));
  };
  const b = f.c.require('root');
  for (let i = 1; i <= 4; i++) {
    const error = { type: 'unknown', message: 'failed' };
    await hooks['execute.after']({ sessionID: 'root', messageID: 'assistant', tool: 'shell', id: String(i), status: 'error', error });
    if (i === 4) assert.match(error.message, /Stop repeating/);
  }
  await end('turn');
  assert.equal(sent[0].resume, true);
  assert.match(sent[0].text, /until wrap-up/);
  assert.equal(f.c.active(b), true);
  f.advance(reserve);
  await end('next');
  assert.deepEqual(f.c.require('root').root, b.root);
  assert.equal(sent.length, 1);
  assert.equal(f.c.active(b), false);
});

test('OpenCode 1 idle steering re-enters chat.message under the original root', async () => {
  const f = fixture('opencode'),
    sent = [];
  const hooks = await createPlugin(
    { client: { session: { get: async () => ({ data: { id: 'root' } }), promptAsync: async ({ body }) => sent.push(body) } } },
    f.install,
    t => t,
    f.options
  );
  const prompt = (id, parts) => hooks['chat.message']({ sessionID: 'root' }, { message: { id }, parts });
  const idle = () => hooks.event({ event: { type: 'session.idle', properties: { sessionID: 'root' } } });
  await prompt('turn', [{ type: 'text', text: floor }]);
  const binding = f.c.require('root');
  await idle();
  assert.match(sent[0].parts[0].text, /until wrap-up/);
  await prompt(sent[0].messageID, sent[0].parts);
  assert.deepEqual(f.c.require('root').root, binding.root);
  assert.equal(f.c.active(binding), true);
  f.advance(reserve);
  await idle();
  assert.equal(sent.length, 1);
  assert.equal(f.c.active(binding), false);
});

test('outcomes normalize path, time and line noise, preserve distinct failures and identify editing progress', () => {
  for (const name of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'write_file', 'edit_file']) {
    assert.deepEqual(outcomeOf(name, {}), { progressed: true, errorSignature: null });
    assert.equal(outcomeOf(name, { is_error: true }).progressed, false);
  }
  const error = outcomeOf('Bash', { exitCode: 1, stderr: '2026-12-10T12:34:56Z /home/user/file.js:2:1 failed line 42' });
  assert.deepEqual(outcomeOf('Bash', { stderr: '2026-12-12T15:10:10Z /src/other.js:100:5 failed line 33' }), error);
  assert.notEqual(error.errorSignature, outcomeOf('Bash', { error: 'bad input' }).errorSignature);
  assert.equal(outcomeOf('Bash', { exit_code: 0, stderr: 'warning' }).errorSignature, null);
});

for (const host of ['claude', 'codex', 'grok'])
  test(host + ' repeated failures break a loop after resets and strict mode refuses new work', async () => {
    const { c, state } = fixture(host, { config: { mode: 'stop-now' } });
    c.receive('root', 'turn', 'HURRY UP 5m');
    let n = 0;
    async function send(result, tool = 'Bash', name = 'PostToolUse') {
      const id = String(++n);
      const r =
        host === 'grok'
          ? await grok(c, { sessionId: 'root', hook_event_name: name, toolName: tool, toolUseId: id, toolResult: result })
          : await hook(c, { ...native, hook_event_name: name, tool_name: tool, tool_use_id: id, tool_response: result });
      c.handoff();
      return r.hookSpecificOutput;
    }
    const fail = () => send({ exit_code: 1, stderr: `/src/test.js:${n} failed private detail` });
    await fail();
    await fail();
    await send({}, 'Edit');
    assert.equal(state().people.root.loopStreak, 0);
    assert.equal(state().people.root.outcomes.at(-1).progressed, true);
    await send({ error: 'different' });
    for (let i = 1; i <= 3; i++) {
      await fail();
      assert.equal(state().people.root.loopStreak, i);
      assert.equal(state().triggered, false);
    }
    assert.match((await fail()).additionalContext, /Stop repeating.*report the blocker/);
    assert.equal(state().triggered, true);
    assert.equal((await send(null, 'Bash', 'PreToolUse')).permissionDecision, 'deny');
    assert.doesNotMatch(JSON.stringify(state()), /private detail/);
  });

test('installed Claude failure hooks use the project override from a nested working directory', () => {
  const dir = privateTemp('installed-');
  const project = join(dir, 'project'),
    cwd = join(project, 'nested');
  mkdirSync(cwd, { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    USERPROFILE: dir,
    HURRYUP_HOME: join(dir, 'state'),
    HURRY_UP_CONFIG_HOME: join(dir, '.hurry-up')
  };
  mkdirSync(env.HURRY_UP_CONFIG_HOME);
  writeFileSync(join(env.HURRY_UP_CONFIG_HOME, 'config.json'), JSON.stringify({ defaultCap: { timeMs: 120000 } }));
  writeFileSync(join(project, '.hurry-up.json'), JSON.stringify({ loopGuard: { sameErrorLimit: 2 } }));
  const host = 'claude',
    version = contract(host).versions.at(-1);
  const installed = install(
    { host, scope: 'project', project, activation: 'both', mode: 'finish', runtimeConfig: { mode: 'finish' } },
    { env, discovery: () => ({ host, version, available: true, checked: true, contract: contract(host) }) }
  );
  const config = join(env.HURRYUP_HOME, 'installations', installed.installationId, 'installation.json');
  const settings = JSON.parse(readFileSync(join(project, '.claude', 'settings.json'), 'utf8'));
  assert.ok(settings.hooks.PostToolUseFailure[0].hooks[0].command.includes('entry.mjs'));
  const { payload } = JSON.parse(readFileSync(join(env.HURRYUP_HOME, 'installations', installed.installationId, 'receipt.json'), 'utf8'));
  const send = event =>
    JSON.parse(
      execFileSync(process.execPath, [join(payload, 'integrations', 'entry.mjs'), config], {
        env,
        cwd,
        input: JSON.stringify({ ...native, cwd, ...event }),
        encoding: 'utf8'
      })
    );
  assert.match(send({ hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP' }).systemMessage, /Active limit: 2m/);
  const fail = id => send({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_use_id: id, error: 'failed' });
  assert.deepEqual(fail('first'), {});
  assert.deepEqual(fail('first'), {});
  assert.match(fail('second').hookSpecificOutput.additionalContext, /Stop repeating.*Pivot/);
  assert.equal(
    send({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'pivot' }).hookSpecificOutput.permissionDecision,
    undefined
  );
});

test('status --live scans only active receipts, ticks read-only and reports host and scope without prompts', () => {
  const base = privateTemp('live-');
  const cli = (...args) =>
    execFileSync(process.execPath, [fileURLToPath(new URL('../bin/hurry-up.mjs', import.meta.url)), 'status', '--live', ...args], {
      encoding: 'utf8',
      env: { ...process.env, HURRYUP_HOME: base }
    });
  assert.equal(cli(), 'No active Hurry Up sessions.\n');
  assert.deepEqual(JSON.parse(cli('--json')), { active: [] });
  const sessions = [];
  for (const [host, scope] of [
    ['claude', 'project'],
    ['codex', 'global']
  ]) {
    const directory = join(base, 'installations', host);
    privateDirectory(directory);
    const { c, install } = fixture(host, { directory });
    writeFileSync(join(directory, 'installation.json'), JSON.stringify({ ...install, scope }));
    c.receive('plain', 'turn', 'ordinary');
    const damaged = c.receive('damaged', 'turn', 'HURRY UP 1m');
    const corrupt = c.runtime.store.path(damaged.root);
    writeFileSync(corrupt, JSON.stringify({ checksum: 'invalid', value: c.runtime.receipt(damaged.root) }));
    const b = c.receive('root', 'turn', 'HURRY UP 30m\nPRIVATE');
    const path = c.runtime.store.path(b.root);
    sessions.push({ c, b, path, before: readFileSync(path, 'utf8') });
  }
  const text = cli();
  assert.match(text, /claude · active.*left.*reserve/);
  assert.match(text, /codex · active/);
  assert.equal(text.trim().split('\n').length, 2);
  const raw = cli('--json');
  assert.doesNotMatch(raw, /PRIVATE/);
  const { active } = JSON.parse(raw);
  assert.deepEqual(
    active.map(a => [a.host, a.scope]),
    [
      ['claude', 'project'],
      ['codex', 'global']
    ]
  );
  assert.ok(active.every(a => a.snapshot.activeParticipants === 1 && a.snapshot.timeLeftMs < 1800000));
  for (const { c, b, path, before } of sessions) {
    assert.equal(readFileSync(path, 'utf8'), before);
    c.finish(b, 'end');
  }
  assert.deepEqual(JSON.parse(cli('--json')), { active: [] });
});

test('Stage 2A: invalid project config leaves ordinary prompts alone and active limits usable', () => {
  const badRepo = privateTemp('bad-cfg-');
  const target = join(badRepo, 'target.json');
  writeFileSync(target, '{"wrapUpReservePct": 15}');
  symlinkSync(target, join(badRepo, '.hurry-up.json'));
  const { c: cBad } = fixture('claude');
  const ordinary = cBad.receive('s1', 't1', 'Just list the files', { cwd: badRepo });
  assert.equal(cBad.active(ordinary), false);
  const limited = cBad.receive('s2', 't2', 'HURRY UP 5m', { cwd: badRepo });
  assert.equal(cBad.active(limited), true);
  assert.match(cBad.runtime.receipt(limited.root).hostNote ?? '', /ignored invalid project config/);
});

function configuredRepo() {
  const gitRepo = privateTemp('global-sub-');
  mkdirSync(join(gitRepo, '.git'));
  writeFileSync(join(gitRepo, '.hurry-up.json'), JSON.stringify({ wrapUpReservePct: 25 }));
  return gitRepo;
}

test('Stage 2A: a global install in a subfolder finds config at the repository root', () => {
  const sub = join(configuredRepo(), 'packages', 'app');
  mkdirSync(sub, { recursive: true });
  const { c: cSub } = fixture('claude');
  const bSub = cSub.receive('s3', 't3', 'HURRY UP 10m', { cwd: sub });
  assert.equal(cSub.runtime.read(bSub.root).config.wrapUpReserveFraction, 0.25);
});

test('Stage 2A: OpenCode 1 follow-up message IDs sort after both turn and assistant IDs', async t => {
  const gitRepo = configuredRepo();
  const sent = [];
  const f1 = fixture('opencode');
  const hooks1 = await createPlugin(
    {
      directory: gitRepo,
      client: {
        session: {
          get: async ({ path }) => ({ data: { id: path.id } }),
          prompt: async req => sent.push(req.body.messageID),
          promptAsync: async req => sent.push(req.body.messageID)
        }
      }
    },
    f1.install,
    t => t,
    f1.options
  );
  t.after(() => hooks1.dispose());
  const turnId = `msg_${(Date.now() + 60000).toString(16).padStart(12, '0')}aaaaaaaaaaaaaa`;
  const asstId = `msg_${(Date.now() + 60001).toString(16).padStart(12, '0')}bbbbbbbbbbbbbb`;
  await hooks1['chat.message']({ sessionID: 'oc1' }, { message: { id: turnId }, parts: [{ type: 'text', text: floor }] });
  await hooks1.event({
    event: {
      type: 'message.updated',
      properties: { info: { id: asstId, sessionID: 'oc1', role: 'assistant', time: { completed: Date.now() } } }
    }
  });
  await hooks1.event({ event: { type: 'session.idle', properties: { sessionID: 'oc1' } } });
  assert.equal(sent.length, 1);
  assert.ok(sent[0] > turnId && sent[0] > asstId, `expected ${sent[0]} > ${asstId}`);
});

test('Stage 2A: a Codex review_only preview neither leaks a terminal nor conflicts with the real call ID', async () => {
  const { c: cCodex } = fixture('codex');
  await hook(cCodex, { hook_event_name: 'UserPromptSubmit', session_id: 'cx', turn_id: 't1', prompt: 'Ordinary chat.' });
  const prevOut = await hook(cCodex, {
    hook_event_name: 'PreToolUse',
    session_id: 'cx',
    turn_id: 't1',
    tool_name: 'exec_command',
    tool_use_id: 'same-id',
    review_only: true,
    tool_input: { cmd: 'bash' }
  });
  assert.equal(prevOut.hookSpecificOutput.permissionDecision, undefined);
  // No terminal record leaked: a new limit in this session still activates cleanly.
  await hook(cCodex, { hook_event_name: 'UserPromptSubmit', session_id: 'cx', turn_id: 't2', prompt: 'HURRY UP 5m' });
  const realOut = await hook(cCodex, {
    hook_event_name: 'PreToolUse',
    session_id: 'cx',
    turn_id: 't2',
    tool_name: 'exec_command',
    tool_use_id: 'same-id',
    tool_input: { cmd: 'bash' }
  });
  assert.equal(realOut.hookSpecificOutput.permissionDecision, 'deny');
  assert.doesNotMatch(realOut.hookSpecificOutput.permissionDecisionReason ?? '', /conflict/i);
});

test('Stage 2A: the loop guard distinguishes different failed commands and ignores Claude interrupts', async () => {
  const { c: cLoop, state: loopState } = fixture('claude', { config: { mode: 'stop-now' } });
  cLoop.receive('root', 'turn', 'HURRY UP 5m');
  for (let i = 1; i <= 4; i++) {
    await hook(cLoop, {
      ...native,
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_use_id: `diff-${i}`,
      tool_input: { command: `rg pattern_${i}` },
      tool_response: { exit_code: 1, stderr: 'Error: Exit code 1' }
    });
    cLoop.handoff();
  }
  assert.equal(loopState().triggered, false);
  assert.equal(loopState().people.root.loopStreak, 1);
  for (let i = 1; i <= 4; i++) {
    await hook(cLoop, {
      ...native,
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_use_id: `int-${i}`,
      tool_input: { command: 'pnpm test' },
      is_interrupt: true,
      error: 'Interrupted'
    });
    cLoop.handoff();
  }
  assert.equal(loopState().triggered, false);
});
