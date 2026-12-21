import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path, { join, resolve } from 'node:path';
import { read, intentOf, withdrawal, armIntent } from '../src/intent.mjs';
import { Controller, emptyTokens, exclusiveTokens, toolWork } from '../integrations/common.mjs';
import { HOSTS, contract } from '../integrations/registry.mjs';
import { syncTranscript } from '../integrations/transcript.mjs';
import { hook } from '../integrations/hooks.mjs';
import { launcherIdentity, sessionCommand } from '../integrations/shell.mjs';
import { privateTemp } from './private-temp.mjs';
import { clockSnapshot, formatClock, report, config, start, reduce, canStop } from '../src/core.mjs';
import { snapshot } from '../src/pricing.mjs';
import { usd } from '../src/value.mjs';

const clock = n => ({ wall: 1000 + n, mono: 1000 + n, boot: 'boot' });
const catalog = { fixture: { models: { paid: { cost: { input: 2, output: 1 } }, free: { cost: { input: 0, output: 0 } } } } };
const price = model => snapshot(catalog, 'fixture', model);
const capabilities = { steer: true, usage: true, children: true, stop: true };
const root = { host: 'fixture', turn: 'turn', agent: 'root' };
const model = { provider: 'fixture', model: 'paid' };
const usage = input => ({ activity: 'first', ...model, tokens: { ...emptyTokens(), input }, semantics: exclusiveTokens });

test('only the trimmed first line sets a limit, regardless of the task text', () => {
  for (const tail of ['PERSIST $2 kill', '"HURRY UP 3m nudge"', 'HURRY UP OFF', 'Stop in 1m.', '`kill`', 'a'.repeat(300000)]) {
    const prompt = '  HURRY UP 10m  \r\n' + tail;
    const r = read(prompt);
    assert.deepEqual(r.limits, { timeMs: 600000 });
    assert.equal(r.mode, 'stop-now');
    assert.equal(r.persistent, false);
    assert.equal(intentOf(r, prompt).mode, 'stop-now');
    assert.equal(read('\n' + tail).status, 'inactive');
  }
  for (const cmd of ['/hurry-up', '$hurry-up', '/persist', '$persist', '/skill:hurry-up', '/skill:persist'])
    assert.equal(read(cmd + ' fix this in 10m', { explicit: true }).status, 'inactive');
  for (const cmd of ['HURRY UP', 'PERSIST']) {
    assert.equal(read(cmd).status, 'inactive');
    assert.equal(read(cmd, { defaultCap: { timeMs: 123 } }).persistent, cmd === 'PERSIST');
    assert.ok(withdrawal(cmd + ' OFF'));
    assert.equal(withdrawal(cmd + ' OFF\nmore'), false);
  }
});

test('arm validates structured flags and gives the same result for flag aliases', () => {
  for (const args of [
    ['--cap', '10m'],
    ['--time', '10m']
  ])
    assert.equal(armIntent(args).limits.timeMs, 600000);
  for (const args of [
    ['--persist', '30m', '--spend', '2'],
    ['--persist', '--time', '30m', '--spend', '2']
  ]) {
    const i = armIntent(args);
    assert.equal(i.persistent, true);
    assert.deepEqual(i.limits, read('PERSIST 30m $2').limits);
  }
  assert.equal(armIntent(['--persist', '--spend', '2']).limits.cost, usd(2));
  for (const args of [
    [],
    ['--time'],
    ['--cap', '-2s'],
    ['--spend', '0'],
    ['--time', '10m', '--cap', '1m'],
    ['--persist', '--cap', '10m'],
    ['--persist'],
    ['--spend', '2', '--mode', 'unknown']
  ])
    assert.throws(() => armIntent(args));
});
test('stop-and-report is the engine and wizard default on every host', () => {
  assert.equal(config().mode, 'stop-now');
  for (const host of HOSTS) assert.equal(contract(host).modes[0], 'stop-now');
});

function fixture(t, host = 'opencode') {
  const dir = privateTemp('arm-');
  for (const key of ['HOME', 'USERPROFILE', 'HURRY_UP_CONFIG_HOME', 'HURRYUP_HOME']) {
    const previous = process.env[key];
    process.env[key] = dir;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  let elapsed = 0;
  const c = new Controller(
    {
      version: 1,
      installationId: 'fixture',
      host,
      directory: dir,
      runtimeDirectory: join(dir, 'runtime'),
      capabilities: contract(host).capabilities,
      config: {},
      activation: 'both',
      payloadHash: 'fixture'
    },
    { now: () => clock(elapsed), fetcher: async () => Response.json(catalog) }
  );
  c.t3Found = null;
  c.hostLookup = null;
  // Execute the actual arguments handed to the shell by an in-process extension.
  const authorized = new Map();
  const run = (...args) => {
    const key = 'hurry-up ' + args.join(' ');
    const passed = authorized.get(key) ?? args;
    authorized.delete(key);
    return spawnSync(process.execPath, [resolve('bin/hurry-up.mjs'), ...passed], { encoding: 'utf8' });
  };
  const command = async (binding, command) => {
    const input = { command };
    const result = await c.command(binding, 'bash', input, { model });
    if (input.command !== command) authorized.set(command, input.command.split(' ').slice(1));
    return result;
  };
  return {
    dir,
    c,
    run,
    command,
    advance: ms => {
      elapsed += ms;
    }
  };
}
test('unarmed receipt includes the first response, locks once and preserves start time through retries', async t => {
  const { c, advance, run, command } = fixture(t);
  const b = c.receive('root', 'turn', '/hurry-up fix this in 10m');
  const original = c.runtime.receipt(b.root);
  assert.equal(original.state, null);
  assert.equal(original.request, null);
  assert.equal(original.baseline.root.turn, 'turn');
  await c.expect(b, 'first', model);
  await c.usage(b, usage(1000000));
  advance(61000);
  const cmd = 'hurry-up arm --time 1m --spend 1';
  const out = await command(b, cmd);
  assert.match(out.text, /triggered/);
  assert.match(out.text, /Stop now/);
  assert.match(out.text, /\$2\.00 of \$1\.00/);
  const cli = run(...cmd.split(' ').slice(1));
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout.trim(), out.text);
  assert.notEqual(run(...cmd.split(' ').slice(1)).status, 0);
  assert.equal((await c.boundary(b, { id: 'work', work: 'task' }, { steer: async () => true })).allow, false);
  const receipt = c.runtime.prepare(b.root, '/hurry-up fix this in 10m');
  assert.deepEqual(receipt.state.start, original.received);
  assert.equal(receipt.binding, original.binding);
  assert.equal(receipt.state.elapsed, 61000);
  assert.equal(clockSnapshot(receipt.state).costUsed, usd(2));
  assert.match((await command(b, cmd)).text, /Active limit/);
  for (const flags of ['--cap 2m --spend 1', '--time 1m --spend 2', '--persist 1m --spend 1', '--time 1m --spend 1 --mode nudge'])
    await assert.rejects(command(b, 'hurry-up arm ' + flags), /locked/);
  assert.equal(c.runtime.read(b.root).elapsed, 61000);
});
test('only the current root can arm and pre-arm helper gaps block paid work', async t => {
  const { c, command } = fixture(t);
  const b = c.receive('root', 'turn', 'fix it');
  const child = c.attach(b, 'child');
  await assert.rejects(command(child, 'hurry-up arm --cap 10m'), /Helpers inherit/);
  const out = await command(b, 'hurry-up arm --persist --spend 2');
  assert.match(out.text, /Incomplete coverage/);
  assert.equal((await c.boundary(child, { id: 'child-work', work: 'model' }, { steer: async () => true })).allow, false);
  assert.equal((await c.boundary(b, { id: 'root-work', work: 'task' }, { steer: async () => true })).allow, false);
  c.receive('root', 'next', 'new work');
  await assert.rejects(command(b, 'hurry-up arm --cap 10m'), /current/);
});
test('unverified, disabled and helper requests have no independent arm authority', async t => {
  const { c, command } = fixture(t, 'codex');
  for (const opts of [{ userInput: false }, { issue: 'Unverified' }]) {
    const b = c.receive('root', opts.issue ?? 'agent', 'unarmed', opts);
    assert.equal(c.runtime.receipt(b.root).baseline, undefined);
    await assert.rejects(command(b, 'hurry-up arm --cap 10m'), /verified/);
  }
  const b = c.receive('root', 'verified', 'HURRY UP 5m');
  await assert.rejects(command(b, 'hurry-up arm --cap 10m'), /locked/);
  assert.equal(c.runtime.read(b.root).intent.limits.timeMs, 300000);
});
test('CLI refuses detached commands without authorizing, arming or guessing a session', t => {
  const { c, run } = fixture(t);
  const b = c.receive('root', 'turn', 'ordinary');
  for (const args of [['clock'], ['arm', '--cap', '10m'], ['status', '--current']]) {
    const result = run(...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /verified Hurry Up host hook/);
  }
  assert.equal(c.runtime.read(b.root), null);
});
for (const host of ['claude', 'codex'])
  test(host + ' shell reads are one-use before and after stop, compound commands remain work', async t => {
    const { c, dir, run, advance } = fixture(t, host);
    const base = { session_id: 'root', [host === 'claude' ? 'prompt_id' : 'turn_id']: 'turn', cwd: process.cwd() };
    await hook(c, { ...base, hook_event_name: 'UserPromptSubmit', prompt: '/hurry-up fix this in 10m' });
    const b = c.lookup('root');
    let n = 0;
    const pre = async (command, extra = {}) =>
      (
        await hook(c, {
          ...base,
          hook_event_name: 'PreToolUse',
          tool_use_id: 'tool' + ++n,
          tool_name: 'Bash',
          tool_input: { command },
          ...extra
        })
      ).hookSpecificOutput;
    if (host === 'codex') {
      await pre('hurry-up arm --cap 10m', { review_only: true });
      assert.equal(c.runtime.read(b.root), null);
    }
    // Shell commands accept ASCII literals. Give the same launcher an ASCII alias in a Unicode checkout.
    let bin = resolve('bin');
    if (/\P{ASCII}/u.test(bin)) {
      let base = dir;
      if (process.platform !== 'win32' && /\P{ASCII}/u.test(dir)) {
        base = mkdtempSync('/tmp/hurry-up-launcher-');
        t.after(() => rmSync(base, { recursive: true, force: true }));
      }
      bin = join(base, 'linked bin');
      assert.doesNotMatch(bin, /\P{ASCII}/u);
      symlinkSync(resolve('bin'), bin, process.platform === 'win32' ? 'junction' : 'dir');
      assert.equal(realpathSync.native(join(bin, 'hurry-up.mjs')), realpathSync.native(resolve('bin/hurry-up.mjs')));
    }
    const launcher = join(bin, 'hurry-up.mjs').replaceAll('\\', '/');
    const execute = (out, ...args) => {
      if (host === 'claude') {
        assert.ok(out.updatedInput);
        return run(...args, out.updatedInput.command.split(' ').at(-1));
      }
      return run(...args);
    };
    const arm = await pre('node "' + launcher + '" arm --cap 5s');
    assert.match(execute(arm, 'arm', '--cap', '5s').stdout, /Active limit/);
    for (const triggered of [false, true]) {
      if (triggered) advance(7000);
      for (const args of [['clock'], ['status', '--current']]) {
        const out = await pre((triggered ? '"' + launcher + '"' : 'hurry-up') + ' ' + args.join(' '));
        assert.notEqual(out.permissionDecision, 'deny');
        const result = execute(out, ...args);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, triggered ? /triggered/ : /active · stop-and-report/);
        if (triggered && args[0] === 'status') assert.match(result.stdout, /Over time: 2s/);
        assert.notEqual(run(...args).status, 0);
      }
    }
    for (const command of [
      'ls',
      'hurry-up clock && ls',
      'hurry-up clock; ls',
      'hurry-up clock | ls',
      '(hurry-up clock)',
      'hurry-up clock $(ls)',
      'hurry-up clock > out',
      'hurry-up clock\nls',
      'hurry-up arm --cap 5s; ls'
    ])
      assert.equal((await pre(command)).permissionDecision, 'deny', command);
  });
function persistent(prompt, opts = {}) {
  return start({ root, clock: clock(0), intent: intentOf(read(prompt), prompt), capabilities, price: price('paid'), ...opts });
}
const step = (s, id, time, data) => reduce(s, { agent: 'root', id, clock: clock(time), type: 'boundary', work: 'task', ...data });
for (const cmd of ['PERSIST $2', 'PERSIST 30m $2'])
  test(cmd + ' stops bouncing at the spend reserve and refuses work at the limit', () => {
    const s = persistent(cmd);
    assert.equal(canStop(s), false);
    assert.equal(clockSnapshot(s).wrapUpReserveCost, usd('0.2'));
    const bill = (state, input) =>
      step(state, 'bill' + input, 1, {
        type: 'usage',
        observation: { ...usage(input), id: 'u' + input, participant: 'root', revision: 1, price: price('paid'), final: true }
      }).state;
    const early = bill(s, 899999);
    assert.equal(canStop(early), false);
    const wrap = bill(early, 1);
    assert.equal(canStop(wrap), true);
    assert.equal(clockSnapshot(wrap).inWrapUp, true);
    assert.equal(clockSnapshot(wrap).costLeft, usd('0.2'));
    const stop = bill(wrap, 100000);
    assert.equal(step(stop, 'late', 2).allow, false);
    if (cmd.includes('30m')) {
      assert.equal(clockSnapshot(step(s, 'time', 1620000).state).inWrapUp, true);
      assert.equal(step(s, 'end', 1800000).allow, false);
    }
  });
test('spend persistence retains two empty stops and twelve productive bounces', () => {
  let s = persistent('PERSIST $2');
  const one = step(s, 'one', 1, { type: 'stop-attempt' });
  assert.equal(one.allowStop, false);
  assert.match(one.messages[0].text, /\$1.80 estimated API spend.*1\/12/);
  assert.equal(step(one.state, 'two', 2, { type: 'stop-attempt' }).allowStop, true);
  for (let n = 0; n < 12; n++) {
    s = step(s, 'task' + n, n).state;
    const bounce = step(s, 'stop' + n, n, { type: 'stop-attempt' });
    assert.equal(bounce.allowStop, false);
    s = bounce.state;
  }
  assert.equal(canStop(s), true);
});
test('cost-blind hosts and known zero-price models reject spend targets with a time alternative', () => {
  for (const host of ['antigravity', 'cursor', 'copilot', 'grok']) {
    const s = persistent('PERSIST $2', { capabilities: contract(host).capabilities });
    assert.match(s.issues.join(' '), /time target/);
    assert.equal(step(s, 'work', 1).allow, false);
    assert.equal(canStop(s), true);
  }
  for (const s of [
    persistent('PERSIST $2', { price: price('free') }),
    step(persistent('PERSIST $2', { price: null }), 'model', 0, { type: 'model', price: price('free') }).state
  ]) {
    assert.match(s.issues.join(' '), /free model.*time target/);
    assert.equal(step(s, 'work', 1).allow, false);
    assert.equal(canStop(s), true);
  }
});

test('competing arms have exactly one winner and the same request survives a continuation', async t => {
  const { c, command, advance } = fixture(t);
  const first = c.receive('root', 'start', 'fix it');
  const b = c.continueRoot('root', 'resumed');
  assert.deepEqual(b.root, first.root);
  advance(2500);
  const attempts = await Promise.allSettled(['1m', '2m'].map(d => command(b, 'hurry-up arm --cap ' + d)));
  assert.deepEqual(attempts.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  assert.match(attempts.find(r => r.status === 'rejected').reason.message, /locked/);
  assert.equal(c.runtime.read(b.root).elapsed, 2500);
  assert.equal(c.runtime.read(b.root).intent.limits.timeMs, attempts[0].status === 'fulfilled' ? 60000 : 120000);
});

test('Codex arm replays only its own rollout, including the response that called arm', async t => {
  const { c, dir, run } = fixture(t, 'codex');
  const path = join(dir, 'rollout.jsonl');
  const base = { session_id: 'root', turn_id: 'new', model: 'paid', cwd: process.cwd(), transcript_path: path };
  const context = turn_id => ({ type: 'turn_context', payload: { turn_id, model: 'paid' } });
  const response = (turn_id, response_id, input_tokens) => ({
    type: 'token_usage_record',
    payload: {
      thread_id: 'root',
      turn_id,
      response_id,
      usage: { input_tokens, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }
    }
  });
  const rows = [
    {
      type: 'session_meta',
      payload: { id: 'root', session_id: 'root', cli_version: contract('codex').versions.at(-1), model_provider: 'fixture' }
    },
    context('older'),
    response('older', 'earlier', 5000000),
    context('new')
  ];
  const save = () => writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  save();
  await hook(c, { ...base, hook_event_name: 'UserPromptSubmit', prompt: 'Please track the budget' });
  const call = (id, command) =>
    hook(c, { ...base, hook_event_name: 'PreToolUse', tool_name: 'exec_command', tool_use_id: id, tool_input: { cmd: command } });
  for (const [id, count] of [
    ['read', 400000],
    ['arm', 600000]
  ]) {
    rows.push({ type: 'response_item', payload: { type: 'function_call', call_id: id } }, response('new', id, count));
    save();
    await call(id, id === 'arm' ? 'hurry-up arm --persist --spend 1' : 'pwd');
  }
  const result = run('arm', '--persist', '--spend', '1');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /triggered/);
  const state = c.runtime.read(c.lookup('root').root);
  assert.equal(clockSnapshot(state).costUsed, usd(2));
  assert.equal(state.triggered, true);
  assert.equal((await call('late', 'pwd')).hookSpecificOutput.permissionDecision, 'deny');
});

test('a second session cannot claim a pending answer, and a new turn invalidates the old one', async t => {
  const { c, command, run } = fixture(t);
  const a = c.receive('a', 'begin', 'first'),
    b = c.receive('b', 'begin', 'second');
  const cmd = 'hurry-up arm --cap 1m';
  await command(a, cmd);
  await assert.rejects(command(b, cmd), /Another session/);
  assert.equal(c.runtime.read(b.root), null);
  c.receive('a', 'next', 'new request');
  assert.notEqual(run('arm', '--cap', '1m').status, 0);
  await command(b, cmd);
  assert.match(run('arm', '--cap', '1m').stdout, /Active limit/);
});

function rollout(dir) {
  return (session, turn, count, call) => {
    const file = join(dir, session + '.jsonl');
    const rows = [
      {
        type: 'session_meta',
        payload: { id: session, session_id: session, cli_version: contract('codex').versions.at(-1), model_provider: 'fixture' }
      },
      { type: 'turn_context', payload: { turn_id: turn, model: 'paid' } }
    ];
    if (call) rows.push({ type: 'response_item', payload: { type: 'function_call', call_id: call } });
    if (count)
      rows.push({
        type: 'token_usage_record',
        payload: {
          thread_id: session,
          turn_id: turn,
          response_id: turn,
          usage: { input_tokens: count, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }
        }
      });
    writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    return { hook_event_name: call ? 'PreToolUse' : 'UserPromptSubmit', turn_id: turn, tool_use_id: call, transcript_path: file };
  };
}
test('arming after a verified T3 continuation includes earlier native sessions and their late usage', async t => {
  const { c, dir } = fixture(t, 'codex');
  const t3 = { thread: 'thread', request: 'request', run: 'run' };
  const first = c.receive('initial', 'first', 'Please check this', { t3 });
  const transcript = rollout(dir);
  await syncTranscript(c, first, transcript('initial', 'first', 0));
  const b = c.continueRoot('next', 'second', first, { ...t3, run: 'continued' });
  transcript('initial', 'first', 600000);
  const input = transcript('next', 'second', 400000, 'activate');
  await syncTranscript(c, b, input);
  const answer = await c.command(
    b,
    'exec_command',
    { cmd: 'hurry-up arm --spend 1' },
    { model, afterArm: () => syncTranscript(c, b, input) }
  );
  assert.match(answer.text, /triggered/);
  assert.equal(clockSnapshot(c.runtime.read(b.root)).costUsed, usd(2));
  await syncTranscript(c, b, input);
  assert.equal(clockSnapshot(c.runtime.read(b.root)).costUsed, usd(2));
});

test('a command while the model is still reporting usage shows the settled subtotal and the most that can remain', async t => {
  const { c, command, run } = fixture(t);
  const b = c.receive('root', 'turn', 'Please check the budget');
  await c.usage(b, usage(500000));
  await command(b, 'hurry-up arm --persist --spend 2');
  await c.expect(b, 'open', model);
  const before = c.runtime.read(b.root);
  for (const args of [['clock'], ['status', '--current']]) {
    await command(b, 'hurry-up ' + args.join(' '));
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\$1.00 of \$2.00 .*at most \$1.00 left .*\$0.20 reserve.*settling/);
  }
  assert.deepEqual(c.runtime.read(b.root), before);
  c.event(b, { id: 'missing', type: 'attempt-end', activity: 'open' });
  assert.match(formatClock(c.runtime.read(b.root)), /unknown of \$2.00 .*unknown left/);
});
test('subsecond deadlines and overages retain their units in the report', () => {
  const s = persistent('PERSIST 1ms');
  const result = step(s, 'work', 100);
  assert.match(report(result.state), /Elapsed: 100ms of 1ms\nOver time: 99ms/);
  assert.match(result.messages[0].text, /100ms of the 1ms time limit/);
});

test('quoted Windows launcher paths use the canonical junction target, including its casing', t => {
  const launcher = resolve('bin/hurry-up.mjs');
  const canonical = String.raw`D:\Work\bin\hurry-up.mjs`;
  const alias = String.raw`d:\Users\RUNNER~1\Trusted Bin\HURRY-UP.MJS`;
  // Model Windows path resolution on every host. Only the real launcher and its junction agree.
  if (process.platform !== 'win32') t.mock.method(path, 'isAbsolute', path.win32.isAbsolute);
  t.mock.method(realpathSync, 'native', file => {
    if (file === launcher || file === alias || file === alias.replaceAll('\\', '/')) return canonical;
    return file;
  });
  const work = command => toolWork('claude', 'Bash', { command }).work;
  assert.equal(work('node "' + alias + '" clock'), 'status');
  assert.equal(work('"' + alias.replaceAll('\\', '/') + '" status --current'), 'status');
  assert.equal(work('node "' + alias.replace('Trusted', 'Fake') + '" clock'), 'task');
  assert.equal(work('node "' + alias + '" cl\\ock'), 'task');
});

test('installed hooks accept pinned Windows launcher aliases and reject a different file', t => {
  const launcher = resolve('bin/hurry-up.mjs');
  const aliases = [String.raw`c:\TRUSTED BIN\HURRY-UP.MJS`, 'C:/TRUSTE~1/hurry-up.mjs'];
  const fake = 'C:/FAKEBI~1/hurry-up.mjs';
  if (process.platform !== 'win32') t.mock.method(path, 'isAbsolute', path.win32.isAbsolute);
  const native = realpathSync.native;
  t.mock.method(realpathSync, 'native', file => {
    if (aliases.includes(file)) return native(launcher);
    if (file === fake) return native(resolve('package.json'));
    return native(file);
  });
  const pinned = [launcherIdentity(launcher)];
  const read = file => sessionCommand('Bash', { command: 'node "' + file + '" clock' }, pinned);
  for (const alias of aliases) {
    assert.deepEqual(read(alias), ['clock']);
    assert.equal(launcherIdentity(alias), pinned[0]);
  }
  assert.equal(read(fake), null);
});

test('a namesake launcher is task work after stop, including through an absolute symlink', async t => {
  const { c, dir, advance } = fixture(t, 'claude');
  const root = join(dir, 'fake'),
    file = join(root, 'bin', 'hurry-up.mjs');
  mkdirSync(join(root, 'bin'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@slkiser/hurry-up' }));
  writeFileSync(file, '// unrelated package');
  const linked = (name, target) => {
    const path = join(dir, name);
    symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
    return join(path, 'hurry-up.mjs').replaceAll('\\', '/');
  };
  const link = linked('fake-bin', join(root, 'bin'));
  const base = { session_id: 'root', prompt_id: 'turn', cwd: process.cwd() };
  await hook(c, { ...base, hook_event_name: 'UserPromptSubmit', prompt: 'HURRY UP 1s' });
  advance(2000);
  for (const command of ['node "' + file.replaceAll('\\', '/') + '" clock', '"' + link + '" status --current']) {
    const result = await hook(c, {
      ...base,
      hook_event_name: 'PreToolUse',
      tool_use_id: command,
      tool_name: 'Bash',
      tool_input: { command }
    });
    assert.equal(result.hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual(toolWork('claude', 'Bash', { command }), { work: 'task' });
  }
  const trusted = linked('trusted-bin', resolve('bin'));
  assert.equal(toolWork('claude', 'Bash', { command: '"' + trusted + '" clock' }).work, 'status');
});

test('T3 late usage appended after activation is charged exactly once on the next native session hook', async t => {
  const { c, dir } = fixture(t, 'codex'),
    transcript = rollout(dir);
  const t3 = { thread: 'thread', request: 'request', run: 'run' };
  const first = c.receive('initial', 'first', 'Check the budget', { t3 });
  const earlier = transcript('initial', 'first', 100000);
  await syncTranscript(c, first, earlier);
  const b = c.continueRoot('next', 'second', first, { ...t3, run: 'continued' });
  const current = transcript('next', 'second', 100000, 'activate');
  await syncTranscript(c, b, current);
  await c.command(b, 'exec_command', { cmd: 'hurry-up arm --spend 1' }, { model, afterArm: () => syncTranscript(c, b, current) });
  const spent = () => clockSnapshot(c.runtime.read(b.root)).costUsed;
  assert.equal(spent(), usd('0.40'));
  appendFileSync(
    earlier.transcript_path,
    JSON.stringify({
      type: 'token_usage_record',
      payload: {
        thread_id: 'initial',
        turn_id: 'first',
        response_id: 'late',
        usage: { input_tokens: 900000, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }
      }
    }) + '\n'
  );
  for (let i = 0; i < 2; i++) {
    await syncTranscript(c, b, current);
    assert.equal(spent(), usd('2.20'));
  }
  assert.equal((await c.boundary(b, { id: 'work', work: 'task' }, { steer: async () => true })).allow, false);
});

for (const host of ['opencode', 'pi', 'claude'])
  test(host + ': a shared host wrapper cannot consume another session command answer', async t => {
    const { c, run } = fixture(t, host);
    const a = c.receive('owner', 'first', 'HURRY UP 10m'),
      b = c.receive('other', 'second', 'ordinary task');
    const input = { command: 'hurry-up clock' };
    await c.command(a, 'bash', input);
    const wrapped = process.platform === 'win32' ? 'cmd /c node bin/hurry-up.mjs clock' : "sh -c 'node bin/hurry-up.mjs clock'";
    assert.equal(await c.command(b, 'bash', { command: wrapped }), null);
    const other = spawnSync(wrapped, { shell: true, encoding: 'utf8' });
    assert.notEqual(other.status, 0, other.stdout);
    assert.doesNotMatch(other.stdout, /10m/);
    assert.notEqual(run('clock').status, 0);
    const args = input.command.split(' ').slice(1);
    const wrong = args.at(-1).replace(/.$/, x => (x === '0' ? '1' : '0'));
    assert.notEqual(run('clock', wrong).status, 0);
    const owner = run(...args);
    assert.equal(owner.status, 0, owner.stderr);
    assert.match(owner.stdout, /10m/);
    assert.notEqual(run(...args).status, 0);
  });

for (const host of ['grok', 'cursor', 'copilot', 'antigravity'])
  test(host + ': a competing shell cannot run while another session has a pending answer', async t => {
    const { c, run } = fixture(t, host);
    const a = c.receive('owner', 'first', 'HURRY UP 10m'),
      b = c.receive('other', 'second', 'ordinary task');
    const input = { command: 'hurry-up clock' };
    await c.command(a, 'bash', input);
    const wrapper = () => c.command(b, 'bash', { command: "sh -c 'hurry-up clock'" });
    // A shell can exec its last child, erasing the wrapper from the process tree.
    await assert.rejects(wrapper(), /Another session/);
    assert.match(run('clock').stdout, /10m/);
    assert.equal(await wrapper(), null);
  });

test('a Codex thread cannot take another thread’s pending clock answer', async t => {
  const { c } = fixture(t, 'codex');
  c.found = { pid: process.pid };
  const owner = c.receive('owner', 'first', 'HURRY UP 10m');
  await c.command(owner, 'exec_command', { cmd: 'hurry-up clock' });
  const read = thread =>
    spawnSync(process.execPath, [resolve('bin/hurry-up.mjs'), 'clock'], {
      encoding: 'utf8',
      env: { ...process.env, CODEX_THREAD_ID: thread }
    });
  const other = read('other');
  assert.notEqual(other.status, 0);
  assert.doesNotMatch(other.stdout, /10m/);
  const expected = read(owner.session);
  assert.equal(expected.status, 0, expected.stderr);
  assert.match(expected.stdout, /10m/);
});

test('free side requests keep a paid spend target active before and after arming', async t => {
  const { c } = fixture(t);
  for (const arm of [false, true]) {
    const b = c.receive(String(arm), 'turn', arm ? 'ordinary' : 'PERSIST $2');
    const side = activity => c.sideUsage(b, { ...usage(100000), activity, model: 'free' });
    if (arm) {
      assert.equal(await side('title'), 'counted');
      await c.command(b, 'bash', { command: 'hurry-up arm --persist --spend 2' });
      assert.equal(c.runtime.read(b.root).price, null, 'only a conversation request can supply the missing root model');
    }
    await c.select(b, model);
    assert.equal(await side('summary'), 'counted');
    await c.expect(b, 'compaction', { ...model, model: 'free' }, { side: true });
    await c.approximate(b, { activity: 'compaction', inputChars: 1000 });
    await c.usage(b, usage(100000));
    const state = c.runtime.read(b.root);
    assert.deepEqual(state.issues, []);
    assert.equal(clockSnapshot(state).costUsed, usd('0.20'));
    assert.equal(canStop(state), false);
    assert.equal((await c.boundary(b, { id: 'paid', work: 'model' }, { steer: async () => true })).allow, true);
    await c.usage(b, { ...usage(100000), activity: 'conversation', model: 'free' });
    assert.match(c.runtime.read(b.root).issues.join(' '), /free model.*time target/);
  }
});
