import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { read, intentOf, withdrawal, armIntent } from '../src/intent.mjs';
import { Controller, emptyTokens, exclusiveTokens, toolWork } from '../integrations/common.mjs';
import { HOSTS, contract } from '../integrations/registry.mjs';
import { syncTranscript } from '../integrations/transcript.mjs';
import { hook } from '../integrations/hooks.mjs';
import { launcherIdentity, sessionCommand } from '../integrations/shell.mjs';
import { privateTemp } from './private-temp.mjs';
import { clockSnapshot, formatClock, report, config, start, reduce, canStop } from '../src/core.mjs';
import { snapshot } from '../src/pricing.mjs';
import { limitLabel } from '../integrations/limits.mjs';
import { respond } from '../integrations/control.mjs';
import { usd } from '../src/value.mjs';

const cliPath = fileURLToPath(new URL('../bin/hurry-up.mjs', import.meta.url));
const clock = n => ({ wall: 1000 + n, mono: 1000 + n, boot: 'boot' });
const catalog = {
  fixture: {
    models: {
      paid: { cost: { input: 2, output: 1 } },
      unpriced: { cost: { input: 0, output: 0 } },
      free: { cost: { input: 0, output: 0 } }
    }
  }
};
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
    return spawnSync(process.execPath, [cliPath, ...passed], { encoding: 'utf8' });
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
    let bin = path.dirname(cliPath);
    if (/\P{ASCII}/u.test(bin)) {
      let base = dir;
      if (process.platform !== 'win32' && /\P{ASCII}/u.test(dir)) {
        base = mkdtempSync('/tmp/hurry-up-launcher-');
        t.after(() => rmSync(base, { recursive: true, force: true }));
      }
      bin = join(base, 'linked bin');
      assert.doesNotMatch(bin, /\P{ASCII}/u);
      symlinkSync(path.dirname(cliPath), bin, process.platform === 'win32' ? 'junction' : 'dir');
      assert.equal(realpathSync.native(join(bin, 'hurry-up.mjs')), realpathSync.native(cliPath));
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
  const launcher = cliPath;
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
  const launcher = cliPath;
  const aliases = [String.raw`c:\TRUSTED BIN\HURRY-UP.MJS`, 'C:/TRUSTE~1/hurry-up.mjs'];
  const fake = 'C:/FAKEBI~1/hurry-up.mjs';
  if (process.platform !== 'win32') t.mock.method(path, 'isAbsolute', path.win32.isAbsolute);
  const native = realpathSync.native;
  t.mock.method(realpathSync, 'native', file => {
    if (aliases.includes(file)) return native(launcher);
    if (file === fake) return native(fileURLToPath(new URL('../package.json', import.meta.url)));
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
  const trusted = linked('trusted-bin', path.dirname(cliPath));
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
    spawnSync(process.execPath, [cliPath, 'clock'], {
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

test('a matching shortcut arm is read-only across spellings, order and equivalent units', async t => {
  const { c, command, advance, run } = fixture(t);
  for (const name of ['HURRY UP', '/skill:hurry-up', '$hurry-up', '/persist', 'PERSIST']) {
    const persistent = name.toLowerCase().endsWith('persist'),
      flag = persistent ? '--persist' : '--cap';
    const b = c.receive(name, 'turn', name + ' $2 10m nudge');
    const before = c.runtime.receipt(b.root);
    advance(1234);
    const result = await command(b, 'hurry-up arm ' + flag + ' 600s --spend 2.00 --mode nudge');
    assert.match(result.text, /Active limit/);
    assert.equal(run('arm', flag, '600s', '--spend', '2.00', '--mode', 'nudge').stdout.trim(), result.text);
    assert.deepEqual(c.runtime.receipt(b.root), before);
    await assert.rejects(command(b, 'hurry-up arm ' + flag + ' 10m --spend 2'), /locked/);
    await assert.rejects(command(b, 'hurry-up arm ' + flag + ' 10m --mode nudge'), /locked/);
  }
  const waiting = c.receive('question', 'turn', 'HURRY UP 1m 2m');
  await assert.rejects(command(waiting, 'hurry-up arm --cap 1m'), /locked/);
});
test('alwaysOn survives eight unresolved answers with its original time, ledger and mode', async t => {
  const { dir, c, advance } = fixture(t);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ defaultCap: { timeMs: 5000, alwaysOn: true, mode: 'stop-now' } }));
  const b = c.receive('root', 'turn', 'HURRY UP 1m 2m');
  await c.expect(b, 'first', model);
  await c.usage(b, usage(100));
  const before = c.runtime.read(b.root);
  assert.ok(Object.keys(before.ledger).length);
  advance(6000);
  for (let i = 0; i < 8; i++) c.runtime.clarify(b.root, 'reply' + i, 'not sure');
  const receipt = c.runtime.receipt(b.root);
  assert.equal(receipt.closed, undefined);
  assert.equal(receipt.awaiting, false);
  assert.deepEqual(receipt.state.ledger, before.ledger);
  assert.equal(receipt.state.elapsed, 6000);
  assert.equal(receipt.state.intent.limits.timeMs, 5000);
  assert.equal(receipt.state.triggered, true);
  assert.equal((await c.boundary(b, { id: 'late', work: 'task' }, { steer: async () => true })).allow, false);
});
test('recovered roots cannot resume or bind new native turns and retain historical accounting', t => {
  const { c } = fixture(t);
  for (const flag of ['recovered', 'recoveredTerminal']) {
    const b = c.receive(flag, 'turn', 'HURRY UP 5m');
    c.finish(b, 'done');
    c.runtime.store.transaction(b.root, r => ({ value: { ...r, [flag]: true } }));
    const snapshot = c.runtime.receipt(b.root);
    for (const fn of [() => c.resumeRoot(b, 'late'), () => c.continueRoot(flag, 'later')])
      assert.throws(fn, /This request was recovered. Send a new request to continue./);
    assert.deepEqual(c.runtime.receipt(b.root), snapshot);
    assert.equal(c.lookup(flag, 'later'), null);
    assert.ok(c.receive(flag, 'fresh', 'HURRY UP 1m'));
  }
});
test('disabled paths explain requested activation only and config warnings are separate from host versions', async t => {
  const { c, dir, command } = fixture(t);
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ disabledPaths: [dir] }));
  const plain = c.receive('plain', 'turn', 'ordinary work', { cwd: dir });
  assert.equal(c.guidance(plain), '');
  const explicit = c.receive('explicit', 'turn', 'HURRY UP 1m', { cwd: dir });
  assert.match(c.guidance(explicit), /disabledPaths/);
  assert.ok(!c.guidance(explicit).includes(dir));
  await assert.rejects(command(plain, 'hurry-up arm --cap 1m'), /disabledPaths/);
  writeFileSync(config, '{bad');
  const invalid = c.receive('invalid', 'turn', 'HURRY UP 1m', { cwd: dir });
  assert.match(c.guidance(invalid), /ignored invalid user config.*HURRY_UP_CONFIG_HOME/);
  assert.doesNotMatch(c.guidance(invalid), /not been tested with ignored/);
});
test('collecting an unavailable activation answer reports unconfirmed activation', t => {
  const { run } = fixture(t);
  const result = run('arm', '--cap', '1m');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unconfirmed.*clock.*status --current/i);
  assert.doesNotMatch(result.stderr, /No limit changed/);
});
test('clock and status stay read-only across shell post hooks even without the original input', async t => {
  const { c, dir } = fixture(t, 'claude');
  const b = c.receive('root', 'turn', 'PERSIST 5m');
  assert.equal((await c.stopAttempt(b)).allowStop, false);
  for (const [i, command] of ['hurry-up clock', 'hurry-up status --current'].entries()) {
    const event = { session_id: 'root', prompt_id: 'turn', tool_name: 'Bash', tool_use_id: 'read' + i, cwd: dir, tool_input: { command } };
    await hook(c, { ...event, hook_event_name: 'PreToolUse' });
    await hook(c, {
      ...event,
      hook_event_name: 'PostToolUse',
      tool_input: i ? undefined : event.tool_input,
      tool_response: { stdout: 'ok' }
    });
  }
  const who = c.runtime.read(b.root).people.root;
  assert.equal(who.workedSinceBounce, false);
  assert.equal(who.outcomes?.length ?? 0, 0);
  assert.equal((await c.stopAttempt(b)).allowStop, true);
});
test('MCP answers expire after a minute', t => {
  const { c } = fixture(t, 'claude'),
    b = c.receive('root', 'turn', 'HURRY UP 1m');
  const args = { binding: c.runtime.receipt(b.root).binding },
    name = 'hurryup_clock';
  c.authorizeStatus(b, name, args);
  const read = () => respond({ id: 1, method: 'tools/call', params: { name, arguments: args } }, c.install).result;
  assert.match(read().content[0].text, /elapsed/);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 61000);
  assert.equal(read().isError, true);
  assert.match(read().content[0].text, /expired.*clock/i);
});

test('clock, limits and refusals report the actual blocker without mutating accounting', async t => {
  const { c } = fixture(t);
  for (const [name, prompt, model, pattern] of [
    ['waiting', 'HURRY UP 1m 2m', null, /waiting/i],
    ['missing', 'HURRY UP $1', { provider: 'private', model: 'missing' }, /--price-as/],
    ['zero', 'HURRY UP $1', { provider: 'fixture', model: 'unpriced' }, /--pricing-map/],
    ['unsettled', 'HURRY UP $1', { provider: 'fixture', model: 'paid' }, /unsettled/i]
  ]) {
    const b = c.receive(name, 'turn', prompt);
    if (model) await c.select(b, model);
    if (name === 'unsettled') c.event(b, { type: 'expect', id: 'missing', activity: 'gone', pending: false });
    const before = c.runtime.receipt(b.root);
    assert.match(c.status(b), pattern);
    assert.match(limitLabel(before), pattern);
    assert.deepEqual(c.runtime.receipt(b.root), before);
    const decision = await c.boundary(b, { id: 'attempt', work: 'task' }, { steer: async () => true });
    assert.equal(decision.allow, false);
    assert.match(c.refusal(b, decision), pattern);
    if (name === 'missing') assert.match(c.refusal(b, decision), /^HURRYUP: Model price missing/);
  }
});
test('small amounts and fractional seconds stay visible in status and summaries', t => {
  const { c, advance } = fixture(t);
  const b = c.receive('root', 'turn', 'HURRY UP 1.5s $0.001');
  const before = c.runtime.receipt(b.root);
  for (const text of [c.guidance(b), c.status(b), limitLabel(before), report(before.state)]) {
    assert.match(text, /1\.5s/);
    assert.match(text, /\$0\.001/);
  }
  advance(1);
  assert.match(c.status(b), /1\.499s left/);
});
test('loop guard and wrap-up have distinct explanations on clock and limits', t => {
  const { c, advance } = fixture(t);
  const b = c.receive('root', 'turn', 'PERSIST 10s');
  advance(9200);
  assert.match(c.status(b), /wrap-up/);
  for (let i = 0; i < 4; i++) c.toolOutcome(b, { id: String(i), tool: 'Bash', errorSignature: 'repeat', progressed: false });
  const receipt = c.runtime.receipt(b.root);
  assert.match(limitLabel(receipt), /loop guard/i);
  assert.match(c.status(b), /loop guard/i);
});

test('a shell echo of an issued clock grant is still a read, and a different command is work', async t => {
  const { c } = fixture(t),
    b = c.receive('root', 'turn', 'PERSIST 5m');
  assert.equal((await c.stopAttempt(b)).allowStop, false);
  const input = { command: 'hurry-up clock' };
  await c.command(b, 'bash', input);
  assert.match(input.command, /--hurry-up-command=/);
  const post = (id, command) => c.afterTool(b, { id, work: 'tick' }, { steer: async () => true }, 'bash', 'ok', false, { command });
  await post('issued', input.command);
  assert.equal(c.runtime.read(b.root).people.root.workedSinceBounce, false);
  assert.deepEqual(c.runtime.read(b.root).people.root.outcomes ?? [], []);
  await post('different', input.command + ' && echo work');
  assert.equal(c.runtime.read(b.root).people.root.outcomes.length, 1);
});
test('an explicit spend activation explains a missing price immediately', async t => {
  const { c } = fixture(t),
    b = c.receive('root', 'turn', 'Ordinary work');
  const reply = await c.command(b, 'bash', { command: 'hurry-up arm --spend 1' }, { model: { provider: 'missing', model: 'custom' } });
  assert.match(reply.text, /--pricing-map/);
  assert.match(c.guidance(b), /--price-as/);
});

for (const host of ['claude', 'codex']) {
  test(
    host + ' SET and EXTEND keep the human request clock and helpers, enforce smaller totals and revive exhausted work once',
    async t => {
      const { c, advance } = fixture(t, host);
      const at = turn => ({ session_id: 'root', [host === 'claude' ? 'prompt_id' : 'turn_id']: turn });
      const send = (prompt, turn = 'first') => hook(c, { ...at(turn), hook_event_name: 'UserPromptSubmit', prompt });
      const work = async (id, turn = 'first') =>
        (await hook(c, { ...at(turn), hook_event_name: 'PreToolUse', tool_use_id: id, tool_name: 'Read', tool_input: {} }))
          .hookSpecificOutput.permissionDecision;
      await send('Use persist for 2 minutes.');
      const b = c.lookup('root'),
        receipt = () => c.runtime.receipt(b.root);
      const before = receipt();
      const helper = c.attach(b, 'child');
      advance(90000);
      const smaller = await send('/persist SeT 1m.\nKeep testing.');
      assert.match(smaller.systemMessage, /reached/i);
      assert.equal(receipt().state.triggered, true);
      assert.equal(await work('exceeded'), 'deny');
      const extend = '$hurry-up eXtEnD 90s.';
      const out = await send(extend);
      for (const text of [out.systemMessage, out.hookSpecificOutput.additionalContext]) {
        assert.match(text, /2m 30s/);
        assert.match(text, /1m left/);
      }
      await send(extend);
      assert.equal(receipt().state.intent.limits.timeMs, 150000);
      assert.equal(receipt().revisions.length, 2);
      assert.equal(receipt().state.triggered, false);
      assert.equal(await work('after'), undefined);
      await send('HURRY-UP EXTEND 1m', 'another');
      await send('HURRY-UP EXTEND 1m', 'another');
      const r = receipt();
      assert.equal(r.revisions.length, 3);
      assert.equal(r.state.intent.limits.timeMs, 210000);
      assert.equal(r.state.intent.persistent, true);
      assert.deepEqual(c.lookup('root').root, b.root);
      assert.equal(r.binding, before.binding);
      assert.deepEqual(r.state.start, before.received);
      assert.equal(r.state.elapsed, 90000);
      assert.equal(r.state.people[helper.agent].parent, b.agent);
      assert.equal(c.active(helper), true);
      assert.equal(c.runtime.prepare(b.root, 'Use persist for 2 minutes.', { capabilities }).binding, before.binding);
      assert.equal(await work('reopened', 'another'), undefined);
      for (const bad of [
        'SET 0s',
        'EXTEND -2m',
        'SET 0c',
        'EXTEND $0',
        'SET 1m kill',
        'SET 3h?',
        'SET 1m 2m',
        'EXTEND 9007199254740991ms'
      ]) {
        const badOut = await send('PERSIST ' + bad, 'another');
        assert.match(badOut.hookSpecificOutput.additionalContext, /unchanged/i);
        assert.deepEqual(receipt().state.intent, r.state.intent);
      }
      await send('cancel', 'another');
      assert.equal(receipt().closed, undefined);
      await send('PERSIST OFF', 'another');
      assert.equal(receipt().closed.reason, 'user-withdrawn');
      assert.equal(await work('normal', 'another'), undefined);
    }
  );
  test(host + ' spend revisions preserve exact usage across the root and its helper', async t => {
    const { c, advance } = fixture(t, host);
    const b = c.receive('root', 'first', 'HURRY UP 10m $5'),
      helper = c.attach(b, 'helper');
    await c.select(b, model);
    for (const participant of [b, helper]) await c.usage(participant, { ...usage(500000), activity: participant.agent });
    const before = c.runtime.read(b.root);
    assert.equal(clockSnapshot(before).costUsed, usd(2));
    advance(60000);
    const revise = prompt => c.receive('root', 'first', prompt, { steer: true, userInput: true });
    revise('HURRY UP SET $1.50');
    assert.equal(c.runtime.read(b.root).triggered, true);
    revise('PERSIST EXTEND $1.25');
    const after = c.runtime.read(b.root);
    assert.equal(after.triggered, false);
    assert.equal(clockSnapshot(after).costLeft, usd('0.75'));
    assert.deepEqual(after.intent.limits, { cost: usd('2.75') });
    assert.deepEqual(after.intent.extendedFrom, { cost: usd('1.50') });
    assert.equal(after.intent.evidence[0].text, '$1.25');
    assert.throws(() => clockSnapshot({ ...after, intent: { ...after.intent, limits: { cost: usd('3') } } }), { code: 'intent-evidence' });
    assert.deepEqual(after.ledger, before.ledger);
    assert.deepEqual(after.expected, before.expected);
    assert.deepEqual(after.start, before.start);
    assert.equal(after.elapsed, 60000);
    assert.equal(after.people.helper.parent, 'root');
    assert.match(c.guidance(b), /\$2\.75.*\$0\.75 left/s);
    revise('HURRY UP SET 2m $3');
    revise('HURRY UP EXTEND 30s $0.000000001');
    assert.deepEqual(c.runtime.read(b.root).intent.limits, { timeMs: 150000, cost: usd('3.000000001') });
  });
}

test('mandatory defaults reject controls that remove or expand a configured ceiling', t => {
  const { c, dir } = fixture(t, 'claude');
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ defaultCap: { timeMs: 60000, alwaysOn: true } }));
  const b = c.receive('root', 't', 'Begin.');
  for (const prompt of ['PERSIST SET $1', 'HURRY UP EXTEND 1m', 'HURRY UP SET 2m', 'HURRY UP SET 0m', 'HURRY UP OFF']) {
    c.receive('root', 't', prompt, { steer: true });
    assert.deepEqual(c.runtime.read(b.root).intent.limits, { timeMs: 60000 });
    assert.equal(c.runtime.receipt(b.root).closed, undefined);
  }
  c.receive('root', 't', 'HURRY UP SET 30s', { steer: true });
  assert.deepEqual(c.runtime.read(b.root).intent.limits, { timeMs: 30000 });
});

test('a retried tool must use the revised total and an exhausted Stop can resume without resetting the clock', async t => {
  const { c, advance } = fixture(t, 'claude');
  const base = { session_id: 'root', prompt_id: 'first' };
  const submit = (prompt, extra) => hook(c, { ...base, hook_event_name: 'UserPromptSubmit', prompt, ...extra });
  const work = () => hook(c, { ...base, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {}, tool_use_id: 'retry' });
  await submit('HURRY UP 5m');
  const b = c.lookup('root');
  advance(120000);
  assert.equal((await work()).hookSpecificOutput.permissionDecision, undefined);
  await submit('HURRY UP SET 1m');
  assert.equal((await work()).hookSpecificOutput.permissionDecision, 'deny');
  await hook(c, { ...base, hook_event_name: 'Stop' });
  assert.equal(c.active(b), false);
  advance(30000);
  const out = await submit('PERSIST EXTEND 2m', { prompt_id: 'next' });
  assert.match(out.systemMessage, /3m.*30s left/s);
  assert.equal(c.active(b), true);
  assert.deepEqual(c.lookup('root').root, b.root);
});

test('Codex SET adds a spend limit against the original time-only transcript', async t => {
  const { c, dir } = fixture(t, 'codex');
  const transcript = rollout(dir);
  const send = (prompt, count) => hook(c, { ...transcript('root', 'first', count), session_id: 'root', prompt, model: 'paid' });
  await send('HURRY UP 5m', 0);
  const b = c.lookup('root');
  const out = await send('HURRY UP SET $1', 750000);
  assert.equal(c.runtime.read(b.root).triggered, true);
  assert.match(out.systemMessage, /\$1\.50 of \$1\.00.*\$0\.00 left/);
  const next = await send('PERSIST EXTEND $1', 750000);
  assert.match(next.systemMessage, /\$1\.50 of \$2\.00.*\$0\.50 left/);
  assert.equal(c.runtime.read(b.root).triggered, false);
});

test('native notifications, agent input and scheduled tasks keep their original limit across turns', async t => {
  const { c } = fixture(t, 'claude');
  const b = c.receive('root', 'first', 'HURRY UP 10m');
  for (const [i, fields] of [
    { source: 'system' },
    { scheduledTaskId: 'scheduled' },
    { notification: {} },
    { linkedSender: {} }
  ].entries()) {
    await hook(c, {
      session_id: 'root',
      prompt_id: 'notice' + i,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'HURRY UP EXTEND 1h',
      ...fields
    });
    assert.deepEqual(c.lookup('root').root, b.root);
    assert.equal(c.runtime.read(b.root).intent.limits.timeMs, 600000);
  }
  c.receive('root', 'agent', 'HURRY UP SET 4h', { userInput: false });
  assert.deepEqual(c.lookup('root').root, b.root);
  assert.equal(c.runtime.read(b.root).intent.limits.timeMs, 600000);
});

test('explicit activation still requires a host invocation, and malformed phrases cannot change the always-on mode', t => {
  const { c } = fixture(t, 'codex');
  c.install.activation = 'explicit';
  const b = c.receive('root', 'first', 'Use hurry up for 4 hours.');
  assert.equal(c.runtime.read(b.root), null);
  const explicit = c.receive('root', 'second', '$hurry-up 4h.');
  assert.equal(c.runtime.read(explicit.root).intent.limits.timeMs, 14400000);
  const r = read('Use persist for 30 minutes as an example', { defaultCap: { timeMs: 60000, alwaysOn: true } });
  assert.deepEqual(r.limits, { timeMs: 60000 });
  assert.equal(r.persistent, false);
});

test('a Claude scheduled prompt cannot deliver a control as a later user message', async t => {
  const { c } = fixture(t, 'claude');
  c.receive('root', 'first', 'HURRY UP 5m');
  const out = await hook(c, {
    session_id: 'root',
    prompt_id: 'first',
    hook_event_name: 'PreToolUse',
    tool_name: 'CronCreate',
    tool_use_id: 'cron',
    tool_input: { prompt: 'HURRY UP EXTEND 1h' }
  });
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /user/i);
});

test('Claude refuses scheduled withdrawals but allows ordinary cron prompts', async t => {
  const { c } = fixture(t, 'claude');
  c.receive('root', 'first', 'HURRY UP 5m');
  const schedule = async prompt =>
    (
      await hook(c, {
        session_id: 'root',
        prompt_id: 'first',
        hook_event_name: 'PreToolUse',
        tool_name: 'CronCreate',
        tool_use_id: 'cron-' + prompt,
        tool_input: { prompt }
      })
    ).hookSpecificOutput.permissionDecision;
  for (const prompt of ['HURRY UP OFF', 'PERSIST OFF', 'no limit', 'cancel hurry up']) assert.equal(await schedule(prompt), 'deny', prompt);
  assert.equal(await schedule('Check the build.'), undefined);
});

test('Codex confirms a revision only for the input that changes the limit', async t => {
  const { c } = fixture(t, 'codex');
  const send = (prompt, fields) =>
    hook(c, { hook_event_name: 'UserPromptSubmit', session_id: 'root', turn_id: 'first', prompt, ...fields });
  await send('HURRY UP 5m');
  const edit = 'PERSIST EXTEND 1m';
  assert.match((await send(edit)).systemMessage, /EXTEND applied/);
  for (const fields of [{ source: 'agent' }, { scheduledTaskId: 'job', turn_id: 'second' }]) {
    const ignored = await send('HURRY UP SET 1h', fields);
    assert.equal(ignored.systemMessage, undefined);
    assert.equal(c.runtime.read(c.lookup('root').root).intent.limits.timeMs, 360000);
  }
});
