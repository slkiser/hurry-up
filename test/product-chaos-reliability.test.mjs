import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Store, locked, lockState, recoverLock, read, safePath, withinHook, timeLeft, windowsBoot } from '../src/store.mjs';
import { start as startCore, reduce } from '../src/core.mjs';
import { read as readIntent, intentOf } from '../src/intent.mjs';
import { Runtime, dispatch } from '../src/runtime.mjs';
import { hash, restarted, sameBoot } from '../src/value.mjs';
import { canonicalPath, gitCommonDirectory, loadUserConfig, isPathDisabled } from '../src/config.mjs';
import { Controller } from '../integrations/common.mjs';
import { hook, hookFailure } from '../integrations/hooks.mjs';
import { handle as handleCopilot } from '../integrations/copilot.mjs';
import { handle as handleGrok } from '../integrations/grok.mjs';
import { readTranscript, codexHeader, transcriptVersion } from '../integrations/transcript.mjs';
import { decodeRollout } from '../integrations/codex-rollout.mjs';
import { catalog } from '../src/pricing.mjs';
import { settleLaunch, t3Work, T3_ISSUES } from '../integrations/t3.mjs';
import { worktreeKey, pendingKey } from '../integrations/ownership.mjs';
import { configFor, t3, controller, prompt, turn } from './t3-test-helpers.mjs';
import { privateTemp } from './private-temp.mjs';

const WORKER = fileURLToPath(new URL('./chaos-reliability-worker.mjs', import.meta.url));
const offline = () => {
  throw new Error('offline chaos test, connection attempted');
};
const sample = ms => ({ wall: 1000 + ms, mono: 1000 + ms, boot: 'fixture' });

function makeDir(t, prefix) {
  const dir = privateTemp(`hurryup-chaos-${prefix}-`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function make(d, host = 'claude', elapsed = 0) {
  const c = new Controller(configFor(d, host), { now: () => sample(elapsed), fetcher: offline });
  c.t3Found = null;
  c.hostLookup = null;
  c.commandPid = process.pid;
  return c;
}
const base = (host, id = 'first') => ({ session_id: 'session', [host === 'claude' ? 'prompt_id' : 'turn_id']: id });
const submit = (host, id = 'first', text = 'HURRY UP 1m\nReview files.') => ({
  ...base(host, id),
  hook_event_name: 'UserPromptSubmit',
  prompt: text
});
const pre = (host, d, id = 'attempt', turnId = 'first') => ({
  ...base(host, turnId),
  hook_event_name: 'PreToolUse',
  tool_name: host === 'claude' ? 'Read' : 'exec_command',
  tool_input: host === 'claude' ? { file_path: join(d, 'sample') } : { cmd: 'pwd' },
  tool_use_id: id
});
const ending = host => ({ ...base(host), hook_event_name: 'SessionEnd', reason: 'other' });
const send = async (c, input) => {
  try {
    return await hook(c, input);
  } catch (error) {
    return hookFailure(input, error);
  }
};
const decision = result => {
  assert.equal(result.hookSpecificOutput?.hookEventName, 'PreToolUse', JSON.stringify(result));
  return result.hookSpecificOutput.permissionDecision ?? 'no-deny';
};
async function start(d, host = 'claude', text) {
  const c = make(d, host);
  const out = await hook(c, submit(host, 'first', text));
  assert.match(out.hookSpecificOutput.additionalContext, /Active limit/);
  const b = c.require('session', 'first'),
    store = c.runtime.store;
  assert.equal(c.active(b), true);
  return { c, b, store, path: store.path(b.root), digest: hash(b.root) };
}
async function intercept(name, replace, fn) {
  const original = fs[name];
  fs[name] = replace(original);
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    fs[name] = original;
    syncBuiltinESMExports();
  }
}
function wait(path) {
  const end = performance.now() + 15000;
  const flag = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(path)) {
    if (performance.now() > end) throw new Error('barrier timeout: ' + basename(path));
    Atomics.wait(flag, 0, 0, 3);
  }
}
function signal(path) {
  fs.writeFileSync(path, 'ok', { flag: 'wx' });
}
function killed(type, d, host = 'claude') {
  const p = spawnSync(process.execPath, [WORKER, type, d, host], {
    timeout: 15000,
    encoding: 'utf8',
    env: { ...process.env, HURRY_UP_CONFIG_HOME: join(d, 'config') }
  });
  const terminated = p.signal === 'SIGKILL' || (process.platform === 'win32' && p.status !== 0);
  assert.equal(terminated, true, p.stderr || 'crash point did not fire');
  assert.equal(p.stdout, '');
}
function worker(type, d, key) {
  const child = spawn(process.execPath, [WORKER, type, d, key], {
    timeout: 20000,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, HURRY_UP_CONFIG_HOME: join(d, 'config') }
  });
  let errors = '';
  child.stderr.on('data', b => {
    errors += b;
  });
  return once(child, 'close').then(([code]) => {
    assert.equal(code, 0, errors);
  });
}

for (const host of ['claude', 'codex']) {
  test(`${host}: approval replay after lost response denies past deadline`, async t => {
    const d = makeDir(t, `${host}-replay`),
      { b, store, digest } = await start(d, host);
    killed('approved', d, host);
    assert.equal(lockState(store.directory, null, digest).state, 'stale');
    assert.equal(recoverLock(store.directory, null, digest), true);
    assert.equal(store.read(b.root).state.events['PreToolUse:attempt'].allow, true);
    const c = make(d, host, 61000);
    const fresh = decision(await hook(c, pre(host, d, 'fresh')));
    assert.equal(fresh, 'deny');
    assert.equal(c.runtime.read(b.root).triggered, true);
    for (let i = 0; i < 3; i++) assert.equal(decision(await hook(make(d, host, 61000 + i), pre(host, d))), 'deny');
    // Also verify a replay past deadline without any intervening fresh event ticks the clock and denies.
    const d2 = makeDir(t, `${host}-replay-direct`),
      direct = await start(d2, host);
    killed('approved', d2, host);
    assert.equal(recoverLock(direct.store.directory, null, direct.digest), true);
    assert.equal(decision(await hook(make(d2, host, 61000), pre(host, d2))), 'deny');
    assert.equal(make(d2, host, 61000).runtime.read(direct.b.root).triggered, true);
  });

  test(`${host}: older prompt redelivery preserves active newer request`, async t => {
    const d = makeDir(t, `${host}-redeliver`),
      { c, b } = await start(d, host);
    await hook(c, submit(host, 'second', 'HURRY UP 5m\nCheck status.'));
    const second = c.require('session', 'second');
    assert.equal(c.active(second), true);
    assert.equal(c.active(b), false);
    await hook(c, ending(host));
    assert.equal(c.active(second), true, 'stale SessionEnd closed newer request');
    await hook(c, submit(host));
    assert.equal(c.active(second), true, 'redelivered older prompt must not kill newer request');
    assert.equal(decision(await hook(c, pre(host, d, 'new', 'second'))), 'no-deny');
  });

  test(`${host}: failed SessionEnd rename reports failure instead of empty ack and clean retry closes`, async t => {
    const d = makeDir(t, `${host}-end-eio`),
      { c, b, path } = await start(d, host);
    const before = read(path);
    let faults = 0;
    const out = await intercept(
      'renameSync',
      real => (from, to) => {
        if (to === path) {
          faults++;
          throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
        }
        return real(from, to);
      },
      () => send(c, ending(host))
    );
    assert.ok(faults > 0);
    assert.equal(c.active(b), true);
    assert.equal(read(path), before);
    assert.equal(out.continue, false);
    assert.match(out.stopReason, /HURRYUP:/);
    await hook(c, ending(host));
    await hook(c, ending(host));
    assert.equal(c.active(b), false, 'clean retry must finish once');
  });

  test(`${host}: parallel prompt admission leaves no orphaned active roots after SessionEnd`, async t => {
    const d = makeDir(t, `${host}-admit`),
      first = make(d, host),
      second = make(d, host);
    const results = await Promise.all([hook(first, submit(host)), hook(second, submit(host, 'second'))]);
    assert.equal(
      results.some(r => r.decision === 'block'),
      false
    );
    const current = first.lookup('session');
    assert.ok(current);
    await hook(make(d, host), { session_id: 'session', hook_event_name: 'SessionEnd', reason: 'other' });
    assert.equal(first.active(current), false);
    const active = ['first', 'second'].filter(turnId => first.active(first.require('session', turnId)));
    assert.deepEqual(active, []);
  });
}

test('mid-write SIGKILL leaves receipt intact, isolates other runs, and allows clean retry', async t => {
  const d = makeDir(t, 'torn'),
    { c, b, path, store, digest } = await start(d);
  const before = read(path);
  killed('torn', d);
  assert.equal(read(path), before);
  const tmp = fs.readdirSync(store.directory).filter(name => name.startsWith(digest + '.') && name.endsWith('.tmp'));
  assert.equal(tmp.length, 1);
  assert.equal(fs.statSync(join(store.directory, tmp[0])).size, 11);
  assert.equal(lockState(store.directory, null, digest).state, 'stale');
  const other = c.receive('other', 'second', 'HURRY UP 1m');
  assert.equal(c.active(other), true);
  assert.equal(recoverLock(store.directory, null, digest), true);
  assert.equal(decision(await hook(c, pre('claude', d))), 'no-deny');
  assert.equal(store.read(b.root).state.events['PreToolUse:attempt'].allow, true);
});

test('SIGKILL during owner staging or before publish leaves lock free and immediately acquirable', async t => {
  for (const role of ['owner', 'owner-publish']) {
    const d = makeDir(t, role),
      { c, store, digest } = await start(d);
    killed(role, d);
    const state = lockState(store.directory, null, digest);
    assert.equal(state.state, 'free');
    let entered = false;
    locked(
      store.directory,
      () => {
        entered = true;
      },
      0,
      digest
    );
    assert.equal(entered, true);
    assert.equal(decision(await hook(c, pre('claude', d))), 'no-deny');
  }
});

test('denied boundary replay in immediate (kill) mode requests stop and returns fresh denial policy', async t => {
  const root = { host: 'fixture', turn: 'first', agent: 'root' };
  const killPrompt = 'HURRY UP 1m kill\nReview.';
  const s0 = startCore({
    root,
    intent: intentOf(readIntent(killPrompt), killPrompt),
    clock: sample(0),
    capabilities: { steer: true, stop: true, children: true }
  });
  const s1 = reduce(s0, { id: 'attach-child', type: 'attach', agent: 'root', parent: 'root', child: 'child', clock: sample(100) }).state;
  const first = reduce(s1, {
    id: 'boundary:1',
    type: 'boundary',
    agent: 'root',
    work: 'task',
    epoch: 0,
    controlGeneration: 0,
    clock: sample(1000)
  });
  assert.equal(first.allow, true);
  assert.equal(first.state.triggered, false);
  assert.deepEqual(first.stops, []);
  const replayed = reduce(first.state, {
    id: 'boundary:1',
    type: 'boundary',
    agent: 'root',
    work: 'task',
    epoch: 0,
    controlGeneration: 0,
    clock: sample(61000)
  });
  assert.equal(replayed.allow, false);
  assert.equal(replayed.duplicate, true);
  assert.equal(replayed.state.triggered, true);
  assert.equal(replayed.state.controlGeneration, 1);
  assert.equal(replayed.advancedControl, 1);
  assert.deepEqual(replayed.stops, ['child', 'root']);
  assert.equal(replayed.state.people.child.stop, 'requested');
  assert.equal(replayed.state.people.root.stop, 'requested');
  assert.equal(replayed.policy.allow, false);
  assert.equal(replayed.policy.triggered, true);
  assert.equal(replayed.policy.admissionReason, 'limit-reached');

  // Verify end-to-end through Runtime + dispatch that driver.stop actually runs on the denied replay.
  const d = makeDir(t, 'kill-replay');
  let elapsed = 0;
  const runtime = new Runtime({ store: new Store(join(d, 'state')), now: () => sample(elapsed) });
  runtime.prepare(root, 'HURRY UP 1m kill', { capabilities: { steer: true, stop: true, children: true } });
  runtime.event(root, { id: 'attach', agent: 'root', type: 'attach', parent: 'root', child: 'child' });
  const stopped = [];
  const driver = {
    stop: async agent => {
      stopped.push(agent);
      return true;
    },
    steer: async () => true
  };
  const initial = await dispatch(runtime, root, { id: 'call:1', agent: 'root', type: 'boundary', work: 'task' }, driver);
  assert.equal(initial.allow, true);
  assert.deepEqual(stopped, []);
  elapsed = 61000;
  const denied = await dispatch(runtime, root, { id: 'call:1', agent: 'root', type: 'boundary', work: 'task' }, driver);
  assert.equal(denied.allow, false);
  assert.equal(denied.duplicate, true);
  assert.equal(denied.policy.allow, false);
  assert.equal(denied.policy.admissionReason, 'limit-reached');
  assert.deepEqual(stopped, ['child', 'root']);
});

test('Copilot, Cursor, and Grok preserve newer active requests on older prompt redelivery and fail visibly on SessionEnd EIO', async t => {
  const hosts = [
    {
      host: 'copilot',
      run: handleCopilot,
      submit: (id, promptText) => ({ hookEventName: 'userPromptSubmitted', sessionId: 'session', promptId: id, prompt: promptText }),
      end: () => ({ hookEventName: 'sessionEnd', sessionId: 'session' })
    },
    {
      host: 'cursor',
      run: handleGrok,
      submit: (id, promptText) => ({
        hook_event_name: 'beforeSubmitPrompt',
        conversation_id: 'session',
        generation_id: id,
        prompt: promptText
      }),
      end: () => ({ hook_event_name: 'sessionEnd', conversation_id: 'session' })
    },
    {
      host: 'grok',
      run: handleGrok,
      submit: (id, promptText) => ({ hookEventName: 'UserPromptSubmit', sessionId: 'session', promptId: id, prompt: promptText }),
      end: () => ({ hookEventName: 'SessionEnd', sessionId: 'session' })
    }
  ];
  for (const h of hosts) {
    const d = makeDir(t, `${h.host}-compat`),
      c = make(d, h.host);
    await h.run(c, h.submit('first', 'HURRY UP 1m\nFirst.'));
    const first = c.require('session', 'first');
    await h.run(c, h.submit('second', 'HURRY UP 5m\nSecond.'));
    const second = c.require('session', 'second');
    assert.equal(c.active(first), false);
    assert.equal(c.active(second), true);
    // Redelivering the older turn must never supersede the active newer request.
    await h.run(c, h.submit('first', 'HURRY UP 1m\nFirst.'));
    assert.equal(c.active(second), true, `${h.host}: older redelivery must keep newer request active`);
    // SessionEnd must throw instead of silently acknowledging a failed finish rename.
    const path = c.runtime.store.path(second.root);
    let faults = 0;
    await assert.rejects(
      () =>
        intercept(
          'renameSync',
          real => (from, to) => {
            if (to === path) {
              faults++;
              throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
            }
            return real(from, to);
          },
          () => h.run(c, h.end())
        ),
      /could not record the session end/
    );
    assert.ok(faults > 0);
    assert.equal(c.active(second), true);
    await h.run(c, h.end());
    assert.equal(c.active(second), false);
  }
});

test('racing recoveries and synthetic reboot clocks never remove a live replacement lock', async t => {
  // 1. Recovery A paused just before its atomic nonce claim while B recovers and holds a new live lock.
  for (const [label, synthetic] of [
    ['real-clock', null],
    ['synthetic-reboot', { boot: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', mono: 100 }]
  ]) {
    const d = makeDir(t, `recover-race-${label}`);
    killed('stale', d);
    assert.equal(lockState(d).state, 'stale');
    const lockDir = join(d, '.lock');
    let holder;
    let entered = false;
    try {
      await assert.rejects(
        () =>
          intercept(
            'renameSync',
            real => (from, to) => {
              if (dirname(from) === lockDir && basename(from).startsWith('nonce-') && !holder) {
                holder = worker('holder', d, 'next');
                wait(join(d, 'held'));
                assert.equal(lockState(d).state, 'busy');
              }
              return real(from, to);
            },
            () => Promise.resolve(recoverLock(d, synthetic))
          ),
        { code: 'lock-changed' }
      );
      assert.throws(
        () =>
          locked(
            d,
            () => {
              entered = true;
            },
            0
          ),
        { code: 'locked' }
      );
    } finally {
      signal(join(d, 'release'));
      if (holder) await holder;
    }
    assert.equal(entered, false);
    assert.equal(fs.existsSync(join(d, 'owner-lost')), false);
  }

  // 2. Two concurrent recovery processes racing on the same stale lock serialize cleanly.
  const d2 = makeDir(t, 'recover-parallel');
  killed('stale', d2);
  assert.equal(lockState(d2).state, 'stale');
  const names = ['a', 'b'];
  const jobs = names.map(name => worker('racer', d2, name));
  for (const name of names) wait(join(d2, name + '.ready'));
  signal(join(d2, 'go'));
  await Promise.all(jobs);
  const outcomes = names.map(name => fs.readFileSync(join(d2, name + '.result'), 'utf8')).sort();
  assert.deepEqual(outcomes, ['false', 'recovered']);
  assert.equal(lockState(d2).state, 'free');

  // 3. Previously interrupted recovery marker (dead claimant) inside a stale lock is reclaimed cleanly.
  const d3 = makeDir(t, 'recover-interrupted');
  killed('stale', d3);
  const lock3 = join(d3, '.lock');
  const nonceFile = fs.readdirSync(lock3).find(name => name.startsWith('nonce-'));
  assert.ok(nonceFile);
  fs.renameSync(join(lock3, nonceFile), join(lock3, 'reclaimed-2147483647-prior'));
  assert.equal(recoverLock(d3), true);
  assert.equal(lockState(d3).state, 'free');
});

test('recoverLock refuses symlinks before mutating disk and releaseLock requires exact nonce match', t => {
  const d = makeDir(t, 'lock-invariants');
  // releaseLock must refuse an un-nonced or corrupt owner.json without retiring .lock.
  for (const tampered of [JSON.stringify({ pid: process.pid }), '{bad-json']) {
    const sub = join(d, `release-${hash(tampered).slice(0, 8)}`);
    fs.mkdirSync(sub, { mode: 0o700 });
    assert.throws(
      () =>
        locked(sub, () => {
          fs.writeFileSync(join(sub, '.lock', 'owner.json'), tampered);
        }),
      { code: 'lock-changed' }
    );
    assert.equal(fs.existsSync(join(sub, '.lock')), true, 'mismatched releaser must not retire .lock');
    fs.rmSync(join(sub, '.lock'), { recursive: true, force: true });
  }
  if (process.platform !== 'win32') {
    const realDir = join(d, 'real');
    fs.mkdirSync(realDir, { mode: 0o700 });
    killed('stale', realDir);
    const linkDir = join(d, 'link-dir');
    fs.symlinkSync(realDir, linkDir, 'dir');
    assert.throws(() => recoverLock(linkDir), { code: 'path' });
    assert.equal(fs.existsSync(join(realDir, '.lock')), true, 'refused symlink must not mutate target');
    const linkLockHost = join(d, 'link-lock-host');
    fs.mkdirSync(linkLockHost, { mode: 0o700 });
    fs.symlinkSync(join(realDir, '.lock'), join(linkLockHost, '.lock'), 'dir');
    assert.throws(() => recoverLock(linkLockHost), { code: 'path' });
    assert.equal(fs.existsSync(join(realDir, '.lock')), true);
  }
});

test('malformed or mixed boot identities never mark a live lock owner stale', t => {
  const d = makeDir(t, 'badboot');
  const path = join(d, '.lock', 'owner.json');
  locked(d, () => {
    const original = JSON.parse(read(path));
    assert.equal(lockState(d).state, 'busy');
    for (const badBoot of ['', '   ', 'garbage', '12345', '{ sec = bad }', null]) {
      fs.writeFileSync(path, JSON.stringify({ ...original, boot: badBoot }));
      assert.equal(lockState(d).state, 'busy', `boot=${JSON.stringify(badBoot)} must stay busy`);
      assert.throws(() => recoverLock(d), { code: 'locked' });
    }
    fs.writeFileSync(path, JSON.stringify(original));
  });
  const win = '638950000000000000';
  const mac = '{ sec = 1788226993, usec = 280729 } Tue Sep  1 03:43:13 2026';
  const linux = '550e8400-e29b-41d4-a716-446655440000';
  assert.equal(restarted({ boot: '', mono: 7200000 }, { boot: linux, mono: 1000 }), false);
  assert.equal(restarted({ boot: 'garbage', mono: 7200000 }, { boot: linux, mono: 1000 }), false);
  assert.equal(restarted({ boot: '12345', mono: 7200000 }, { boot: win, mono: 1000 }), false);
  assert.equal(restarted({ boot: '{ sec = bad }', mono: 7200000 }, { boot: mac, mono: 1000 }), false);
  assert.equal(restarted({ boot: linux, mono: 7200000 }, { boot: win, mono: 1000 }), false);
  assert.equal(restarted({ boot: mac, mono: 7200000 }, { boot: win, mono: 1000 }), false);
});

test('malformed receipt, checksum mismatch, corrupt config, and retry timeout fail closed', async t => {
  const d = makeDir(t, 'corrupt'),
    { store, b, path, c } = await start(d);
  const original = read(path);
  for (const bad of [original.slice(0, 33), '[]', 'null', JSON.stringify({ ...JSON.parse(original), checksum: 'bad' })]) {
    fs.writeFileSync(path, bad);
    assert.throws(() => store.read(b.root));
    assert.equal(decision(await send(c, pre('claude', d))), 'deny');
    assert.equal(read(path), bad);
  }
  fs.writeFileSync(path, original);
  const config = join(d, 'config.json');
  fs.writeFileSync(config, '{"defaultCap":');
  assert.throws(() => loadUserConfig({ env: { HURRY_UP_CONFIG_HOME: d } }), { code: 'config' });
  const initial = timeLeft(60000);
  locked(store.directory, () => {
    for (let i = 0; i < 5; i++) {
      withinHook(() => assert.throws(() => locked(store.directory, () => {}), { code: 'deadline' }), 1);
    }
  });
  assert.equal(initial, timeLeft(60000));
  assert.equal(decision(await hook(c, pre('claude', d))), 'no-deny');
});

test('Claude and Codex split UTF-8, invalid JSONL, and delayed headers are handled safely', async t => {
  const d = makeDir(t, 'transcripts'),
    path = join(d, 'rollout.jsonl');
  const row = x => JSON.stringify(x) + '\n';
  const meta = { type: 'session_meta', payload: { id: 'session' } };
  const startRow = { type: 'event_msg', payload: { type: 'task_started', turn_id: 'first' } };
  const abort = { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'first' } };
  fs.writeFileSync(path, row(meta).slice(0, -2));
  assert.equal(codexHeader(path), null);
  assert.equal(readTranscript(path).records.length, 0);
  fs.appendFileSync(path, row(meta).slice(-2) + row(startRow) + row(abort).slice(0, -1));
  assert.equal(codexHeader(path).id, 'session');
  assert.equal(decodeRollout(readTranscript(path).records, 'session').turn('first').ended, false);
  fs.appendFileSync(path, '\n');
  assert.equal(decodeRollout(readTranscript(path).records, 'session').turn('first').ended, true);
  const claude = join(d, 'claude.jsonl');
  const prefix = '{"version":"old","content":"';
  const partial = Buffer.from(prefix + 'a'.repeat(262143 - prefix.length) + '📖"}\n');
  fs.writeFileSync(claude, partial.subarray(0, 262144));
  assert.equal(readTranscript(claude).records.length, 0);
  fs.appendFileSync(claude, partial.subarray(262144));
  fs.appendFileSync(claude, '{"version":"new"');
  assert.ok(readTranscript(claude).records[0].content.endsWith('📖'));
  assert.equal(transcriptVersion(claude), 'old');
  fs.appendFileSync(claude, '}\n');
  assert.equal(transcriptVersion(claude), 'new');
  fs.appendFileSync(claude, '{glitch}\n');
  assert.throws(() => readTranscript(claude), SyntaxError);
  const costDir = makeDir(t, 'cost'),
    { c } = await start(costDir, 'claude', 'HURRY UP $5\nReview.');
  assert.equal(decision(await send(c, { ...pre('claude', costDir), transcript_path: claude })), 'deny');
});

test('price catalog truncation, size cap, and timeout burst fail closed and recover', async () => {
  await assert.rejects(catalog({ fetcher: async () => new Response('{"provider":') }), SyntaxError);
  await assert.rejects(catalog({ fetcher: async () => new Response('{"provider":{}}'), maxBytes: 4 }), { code: 'pricing-size' });
  const pin = setTimeout(() => {}, 1000);
  try {
    const fetcher = (_, { signal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    await Promise.all(Array.from({ length: 4 }, () => assert.rejects(catalog({ fetcher, timeoutMs: 2 }), { name: 'TimeoutError' })));
    assert.deepEqual(await catalog({ fetcher: async () => new Response('{"provider":{}}') }), { provider: {} });
  } finally {
    clearTimeout(pin);
  }
});

test('read-only and missing paths, symlinks, and simulated Windows short names are enforced', t => {
  const d = makeDir(t, 'paths'),
    store = new Store(join(d, 'new', 'state'));
  assert.equal(store.read('missing'), null);
  store.transaction('key', () => ({ value: 1 }));
  if (process.platform !== 'win32') {
    fs.chmodSync(store.directory, 0o500);
    try {
      assert.throws(() => store.transaction('key', () => ({ value: 2 })), { code: 'EACCES' });
      assert.equal(store.read('key'), 1);
    } finally {
      fs.chmodSync(store.directory, 0o700);
    }
    const alias = join(d, 'linked'),
      short = join(d, 'CHECKO~1');
    fs.symlinkSync(store.directory, alias, 'dir');
    fs.symlinkSync(store.path('key'), store.path('linked'));
    assert.throws(() => store.read('linked'), { code: 'path' });
    assert.throws(() => safePath(alias), { code: 'path' });
    assert.equal(canonicalPath(join(alias, 'missing')), join(store.directory, 'missing'));
    assert.equal(isPathDisabled([alias], [store.directory]), true);
    const native = fs.realpathSync.native;
    fs.realpathSync.native = path => native(path === short ? store.directory : path);
    try {
      assert.deepEqual(pendingKey(alias), pendingKey(short));
      assert.equal(canonicalPath(join(short, 'future')), join(store.directory, 'future'));
    } finally {
      fs.realpathSync.native = native;
    }
  }
  assert.equal(sameBoot(windowsBoot(1800000000000, 60), windowsBoot(1800000000001, 60)), true);
});

test('two worktrees compete for one T3 reservation and reconcile out-of-order results', async t => {
  const d = makeDir(t, 'worktree'),
    c = make(d);
  const b = c.receive('session', 'first', 'HURRY UP 1m', {
    t3: { thread: 'parent', run: 'source', request: 'source', instance: 'claudeAgent' }
  });
  const common = join(d, 'main', '.git');
  fs.mkdirSync(join(common, 'objects'), { recursive: true });
  fs.writeFileSync(join(common, 'HEAD'), 'ref: refs/heads/main\n');
  const names = ['alpha', 'beta'];
  for (const name of names) {
    const index = join(common, 'worktrees', name);
    fs.mkdirSync(index, { recursive: true });
    fs.writeFileSync(join(index, 'commondir'), '../..\n');
    fs.mkdirSync(join(d, name));
    fs.writeFileSync(join(d, name, '.git'), 'gitdir: ' + index + '\n');
    assert.equal(gitCommonDirectory(join(d, name)), common);
    assert.equal(isPathDisabled([join(d, name)], [join(d, 'main')]), true);
  }
  const jobs = names.map(name => worker('checkout', d, name));
  for (const name of names) wait(join(d, name + '.ready'));
  signal(join(d, 'go'));
  await Promise.all(jobs);
  const admitted = names.filter(name => fs.existsSync(join(d, name + '.allowed')));
  assert.equal(admitted.length, 1);
  const notes = () => c.t3Store.read(worktreeKey(common));
  assert.equal(notes().length, 1);
  const event = {
    tool_name: 'mcp__t3_code__delegate_task',
    tool_input: { isolation: 'worktree', task: 'Review' },
    cwd: join(d, admitted[0]),
    tool_use_id: admitted[0]
  };
  const timeout = { ...event, hook_event_name: 'PostToolUseFailure', error: 'timed out' };
  settleLaunch(c, b, timeout);
  assert.equal(notes()[0].status, 'uncertain');
  settleLaunch(c, b, { ...event, hook_event_name: 'PostToolUse', tool_response: { taskId: 'confirmed-task' } });
  settleLaunch(c, b, timeout);
  assert.equal(notes()[0].status, 'confirmed');
});

test('T3 settle during concurrent commits, rollback, interruption, and pending ownership', async t => {
  const d = makeDir(t, 'synthetic-t3'),
    db = t3(d);
  try {
    db.db.exec('PRAGMA journal_mode=WAL');
    const c = controller(d, db);
    c.hostLookup = null;
    const text = 'HURRY UP 10m\nReview.';
    turn(db, { text });
    await prompt(c, 'session-a', 'first', text);
    const thread = 'idle',
      b = c.require('session-a');
    const settle = () => t3Work(c, b, 'mcp__t3_code__t3_thread_organize', { threadId: thread, action: 'settle' });
    db.thread(thread, { lineage: { parentThreadId: null, relationshipToParent: null } });
    assert.deepEqual(settle(), { work: 'task' });
    db.run({ id: 'old', thread, ordinal: 1, providerThread: 'pt-idle', status: 'rolled_back', message: 'old-msg' });
    db.run({ id: 'current', thread, ordinal: 2, providerThread: 'pt-idle', status: 'interrupted', message: 'new-msg' });
    assert.equal(settle().issue, T3_ISSUES.ownership);
    db.db.exec('BEGIN IMMEDIATE');
    db.finish('current');
    assert.equal(settle().issue, T3_ISSUES.ownership);
    db.db.exec('ROLLBACK');
    assert.equal(settle().issue, T3_ISSUES.ownership);
    db.finish('current');
    assert.deepEqual(settle(), { work: 'task' });
    const key = { ownership: thread };
    c.t3Store.transaction(key, () => ({ value: { version: 1, owners: {}, aliases: {}, intent: b } }));
    assert.equal(settle().issue, T3_ISSUES.ownership);
    fs.writeFileSync(c.t3Store.path(key), '{"checksum":');
    assert.equal(settle().issue, T3_ISSUES.ownership);
  } finally {
    db.db.close();
  }
});
