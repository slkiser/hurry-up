import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync, writeFileSync, mkdirSync, existsSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { status, uninstall, recover, inspectRecords, hostProcessRunning, hostProcessIn } from '../installer/lifecycle.mjs';
import { installerHome, installWithPayload } from './product-install.mjs';
import { Controller } from '../integrations/common.mjs';
import { hook } from '../integrations/hooks.mjs';
import { handle as agy } from '../integrations/antigravity.mjs';
import { clock, windowsBoot } from '../src/store.mjs';
import { shiftedBoot, wallBoot } from './boots.mjs';
import { main } from '../installer/cli.mjs';
import { privateTemp } from './private-temp.mjs';

// A Claude Code root whose session never sent SessionEnd (the terminal was closed, the host crashed): its receipt stays active.
function fixture(t, host = 'claude') {
  const { dir, options, deps } = installerHome(t, host, 'hurryup-recovery ');
  const { env } = deps;
  const installed = installWithPayload(options, deps),
    directory = join(env.HURRYUP_HOME, 'installations', installed.installationId);
  const config = JSON.parse(readFileSync(join(directory, 'installation.json'), 'utf8'));
  return { dir, env, options, deps, directory, config };
}
async function strand(f, { wall = Date.now(), boot = clock().boot, mono = 1000, session = 'abandoned' } = {}) {
  const c = new Controller(f.config, {
    now: () => ({ wall, mono, boot }),
    fetcher: async () => {
      throw new Error('no network');
    }
  });
  await hook(c, {
    hook_event_name: 'UserPromptSubmit',
    session_id: session,
    prompt_id: 'turn',
    prompt: 'HURRY UP 5m\nFix it.'
  });
  return c;
}
const HOUR = 3600000;

test('an abandoned Claude root is shown by status and blocks uninstall only until recover proves its session is gone', async t => {
  const f = fixture(t);
  await strand(f, { wall: Date.now() - 2 * HOUR });
  // No SessionEnd and no host record: a recent record, or one while a claude process runs, may still be live.
  const live = status(f.options, { ...f.deps, records: { processes: () => true } });
  assert.equal(live.active, true);
  assert.deepEqual(
    live.stranded.map(r => r.verdict),
    ['running']
  );
  assert.ok(
    live.actions.some(a => /may still be running \(a claude process is running\)/.test(a)),
    JSON.stringify(live.actions)
  );
  const kept = recover(f.options, { ...f.deps, records: { processes: () => true } });
  assert.deepEqual(kept.recovered.records, []);
  assert.equal(kept.recovered.kept.length, 1);
  assert.throws(
    () => uninstall(f.options, f.deps),
    e => e.code === 'active' && /hurry-up recover/.test(e.message)
  );
  // Unknown process list (Windows, ps failed): never provable.
  assert.equal(status(f.options, { ...f.deps, records: { processes: () => null } }).stranded[0].verdict, 'running');
  // Old and no claude process running: idle, closed by recover (dry-run first changes nothing).
  const idle = status(f.options, { ...f.deps, records: { processes: () => false } });
  assert.deepEqual(
    idle.stranded.map(r => r.verdict),
    ['idle']
  );
  assert.ok(idle.actions.some(a => /hurry-up recover --host claude --scope global --yes/.test(a)));
  const preview = recover({ ...f.options, dryRun: true }, { ...f.deps, records: { processes: () => false } });
  assert.equal(preview.recovered.records.length, 1);
  assert.equal(status(f.options, { ...f.deps, records: { processes: () => false } }).stranded[0].verdict, 'idle');
  const done = recover(f.options, { ...f.deps, records: { processes: () => false } });
  assert.deepEqual(
    done.recovered.records.map(r => r.verdict),
    ['idle']
  );
  assert.equal(done.active, false);
  assert.deepEqual(done.stranded, []);
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

test('recover never closes a recent record, and a young record is never idle', async t => {
  const f = fixture(t);
  await strand(f, { wall: Date.now() - 5 * 60000 });
  const s = status(f.options, { ...f.deps, records: { processes: () => false } });
  assert.equal(s.stranded[0].verdict, 'running');
  assert.match(s.stranded[0].reason, /recent activity/);
  assert.equal(recover(f.options, { ...f.deps, records: { processes: () => false } }).recovered.records.length, 0);
  assert.equal(
    recover(f.options, { ...f.deps, records: { processes: () => false, olderThanMinutes: 1 } }).recovered.records.length,
    1,
    '--older-than lowers the threshold'
  );
});

test('a record from before a machine restart is provably gone: it does not block uninstall, and recover tidies it', async t => {
  // A day earlier, at a longer uptime than now: the uptime went backwards, so this is a restart on every platform.
  const f = fixture(t),
    now = clock();
  await strand(f, { boot: shiftedBoot(now.boot, -24 * HOUR), mono: now.mono + 10 * HOUR });
  const s = status(f.options, { ...f.deps, records: { processes: () => true } });
  assert.equal(s.active, false);
  assert.deepEqual(
    s.stranded.map(r => [r.verdict, r.reason]),
    [['gone', 'the machine restarted since']]
  );
  assert.equal(recover(f.options, { ...f.deps, records: { processes: () => true } }).recovered.records.length, 1);
  assert.deepEqual(status(f.options, f.deps).stranded, []);
});

test('an unreadable record is reported and never changed', async t => {
  const f = fixture(t);
  await strand(f, { wall: Date.now() - 2 * HOUR });
  const [record] = inspectRecords(f.directory, { host: 'claude', processes: () => false });
  const tampered = readFileSync(record.path, 'utf8').replace('"active":true', '"active":false');
  writeFileSync(record.path, tampered);
  const s = status(f.options, { ...f.deps, records: { processes: () => false } });
  assert.equal(s.active, true);
  assert.equal(s.stranded[0].verdict, 'unreadable');
  assert.equal(recover(f.options, { ...f.deps, records: { processes: () => false } }).recovered.records.length, 0);
  assert.equal(readFileSync(record.path, 'utf8'), tampered);
});

test("stale writer locks are reported and removed by recover; a live owner's lock is kept", async t => {
  const f = fixture(t);
  await strand(f, { session: 'fine' });
  const turns = join(f.directory, 'runtime', 'turns'),
    bindings = join(f.directory, 'runtime', 'bindings');
  const exited = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
  mkdirSync(join(turns, '.lock'));
  writeFileSync(join(turns, '.lock', 'owner.json'), JSON.stringify({ pid: Number(exited), boot: clock().boot }));
  mkdirSync(join(bindings, '.lock'));
  writeFileSync(join(bindings, '.lock', 'owner.json'), JSON.stringify({ pid: process.pid, boot: clock().boot }));
  const s = status(f.options, f.deps);
  assert.deepEqual(
    s.locks.map(l => [l.path, l.state]),
    [
      [turns, 'stale'],
      [bindings, 'busy']
    ]
  );
  assert.ok(s.actions.some(a => /writer lock was left by a process that exited/.test(a)));
  const done = recover(f.options, f.deps);
  assert.deepEqual(done.recovered.locks, [turns]);
  assert.equal(existsSync(join(turns, '.lock')), false);
  assert.equal(existsSync(join(bindings, '.lock')), true);
  rmSync(join(bindings, '.lock'), { recursive: true });
});

test('the host process check reads only the executable or launcher script, never other arguments', () => {
  const running = hostProcessRunning('claude');
  assert.ok(running === null || typeof running === 'boolean');
  const ps = lines => lines.map((l, i) => `${1000 + i} ${l}`).join('\n');
  assert.equal(hostProcessIn(ps(['/Users/me/.local/bin/claude --resume']), 'claude'), true);
  assert.equal(hostProcessIn(ps(['/usr/local/bin/node /opt/codex/bin/codex.js exec']), 'codex'), true);
  assert.equal(hostProcessIn(ps(['node --no-warnings /opt/codex/bin/codex.js']), 'codex'), true);
  assert.equal(
    hostProcessIn(ps(['node /opt/hurry-up/bin/hurry-up.mjs recover --host claude', 'vim claude.md', '/bin/zsh']), 'claude'),
    false
  );
  assert.equal(
    hostProcessIn(ps(['/opt/tools/my-claude-build']), 'claude', '/opt/tools/my-claude-build'),
    true,
    'the configured --executable counts'
  );
  assert.equal(hostProcessIn('1000 /usr/bin/claude', 'claude', undefined, [1000]), false, 'this process is never its own host');
  // Astra review: a path with spaces was split at its first space, so a live CLI was missed and its record judged idle.
  const both = list => [ps(list.map(([, args]) => args)), ps(list.map(([comm]) => comm))];
  const among = (list, host) => {
    const [args, comm] = both(list);
    return hostProcessIn(args, host, undefined, [], comm);
  };
  assert.equal(
    among([['/Applications/My Tools/codex', '/Applications/My Tools/codex exec --json']], 'codex'),
    true,
    'an executable path with spaces'
  );
  assert.equal(
    among([['/usr/local/bin/node', '/usr/local/bin/node /Users/me/Library/Application Support/npm/codex/bin/codex.js exec']], 'codex'),
    true,
    'a script path with spaces'
  );
  assert.equal(among([['/opt/My Node/bin/node', '/opt/My Node/bin/node --no-warnings /opt/pi tools/pi.js']], 'pi'), true, 'both');
  assert.equal(among([['/usr/local/bin/node', 'claude']], 'claude'), true, 'a process that renamed itself');
  assert.equal(
    among(
      [
        ['/usr/local/bin/node', '/usr/local/bin/node /opt/x.js --config /etc/claude'],
        ['/usr/bin/vim', 'vim my notes/claude']
      ],
      'claude'
    ),
    false,
    "never an option value or another program's argument"
  );
  assert.equal(
    hostProcessIn('1000 /Applications/My Tools/claude --resume', 'claude', undefined, [], '999 /usr/bin/zsh'),
    true,
    'a process ps listed only once is read conservatively'
  );
  assert.equal(hostProcessIn('1000 /usr/local/bin/node /opt/my tools/claude.js', 'claude', undefined, [], ''), true);
});

test('hurry-up recover requires --yes unless --dry-run and validates --older-than', async () => {
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = chunk => {
    out.push(String(chunk));
    return true;
  };
  try {
    assert.equal(await main(['recover', '--host', 'claude', '--scope', 'global', '--json']), 64);
    assert.equal(await main(['recover', '--host', 'claude', '--scope', 'global', '--older-than', 'soon', '--yes', '--json']), 64);
    assert.equal(await main(['install', '--host', 'claude', '--scope', 'global', '--older-than', '5', '--yes', '--json']), 64);
  } finally {
    process.stdout.write = write;
  }
  assert.ok(out.every(line => JSON.parse(line).ok === false));
});

test(
  'a record from this boot stays live after a wall-clock step moved the boot identity by milliseconds',
  { skip: !/^\{ sec = \d+, usec = \d+ \}/.test(clock().boot) && 'macOS boottime identity only' },
  async t => {
    const now = clock().boot,
      stepped = now.replace(/usec = (\d+)/, (_, u) => `usec = ${(Number(u) + 500000) % 1000000}`);
    const f = fixture(t);
    await strand(f, { boot: stepped });
    const s = status(f.options, { ...f.deps, records: { processes: () => true } });
    assert.equal(s.active, true);
    assert.deepEqual(
      s.stranded.map(r => r.verdict),
      ['running'],
      'not taken for a restart'
    );
  }
);

// External review: on Windows (and macOS) the boot identity is the wall clock minus uptime, so a clock correction moves it. A
// changed identity without an uptime that went backwards is uncertain: a live owner's lock is kept and uninstall still waits.
test('a large clock correction is not a restart: a live owner keeps its lock and its record blocks uninstall', async t => {
  const f = fixture(t),
    t0 = Date.now() - 5 * 60000,
    up = 7200;
  const before = { wall: t0, mono: up * 1000, boot: windowsBoot(t0, up) };
  // Five minutes later the clock was stepped forward 90 seconds: the estimated boot instant moved, the uptime did not.
  const corrected = () => ({ wall: t0 + 390000, mono: (up + 300) * 1000, boot: windowsBoot(t0 + 390000, up + 300) });
  const rebooted = () => ({ wall: t0 + 3600000, mono: 120000, boot: windowsBoot(t0 + 3600000, 120) });
  await strand(f, { wall: t0, boot: before.boot, mono: before.mono });
  const turns = join(f.directory, 'runtime', 'turns');
  mkdirSync(join(turns, '.lock'));
  writeFileSync(join(turns, '.lock', 'owner.json'), JSON.stringify({ pid: process.pid, boot: before.boot, mono: before.mono }));
  const s = status(f.options, { ...f.deps, records: { processes: () => true, machine: corrected } });
  assert.equal(s.active, true, 'still blocks uninstall');
  assert.deepEqual(
    s.stranded.map(r => r.verdict),
    ['running']
  );
  assert.deepEqual(
    s.locks.map(l => l.state),
    ['busy'],
    'the lock owner is alive'
  );
  const kept = recover(f.options, { ...f.deps, records: { processes: () => true, machine: corrected } });
  assert.deepEqual(kept.recovered.locks, []);
  assert.ok(existsSync(join(turns, '.lock', 'owner.json')), "the live owner's lock is not removed");
  // A real restart: the uptime went backwards as well, so the owner is provably gone.
  const after = status(f.options, { ...f.deps, records: { processes: () => true, machine: rebooted } });
  assert.equal(after.active, false);
  assert.deepEqual(
    after.locks.map(l => l.state),
    ['stale']
  );
  assert.deepEqual(recover(f.options, { ...f.deps, records: { processes: () => true, machine: rebooted } }).recovered.locks, [turns]);
  assert.equal(existsSync(join(turns, '.lock')), false);
});

test(
  'with the real clock, a record whose boot identity moved by a clock correction still blocks uninstall',
  { skip: !wallBoot(clock().boot) && 'macOS and Windows boot identities only (a Linux boot_id never moves)' },
  async t => {
    const f = fixture(t),
      now = clock();
    await strand(f, { boot: shiftedBoot(now.boot, 90000), mono: now.mono });
    assert.equal(status(f.options, { ...f.deps, records: { processes: () => true } }).active, true);
    assert.throws(
      () => uninstall(f.options, f.deps),
      e => e.code === 'active'
    );
  }
);

test("a command hook finds its CLI: the hook's parent, or above it through shells only; any other process ends the search", async () => {
  const { hostAncestor } = await import('../integrations/processes.mjs');
  const tree = rows => pid => rows[pid] ?? null;
  const darwin = { platform: 'darwin' };
  const viaShell = {
    20: { ppid: 21, comm: '/bin/sh', args: 'sh -c node entry.mjs' },
    21: { ppid: 22, comm: '/usr/local/bin/node', args: '/usr/local/bin/node /usr/local/bin/claude --resume' }
  };
  assert.equal(hostAncestor('claude', { ...darwin, start: 20, row: tree(viaShell) })?.pid, 21, 'claude runs its hooks through sh -c');
  // Codex started from a terminal inside Claude Code: the search stops at Codex's own process for claude, and finds codex.
  const nested = {
    30: { ppid: 31, comm: '/bin/zsh', args: 'zsh -c hook' },
    31: { ppid: 32, comm: '/opt/codex/codex', args: '/opt/codex/codex exec' },
    32: { ppid: 33, comm: '-zsh', args: '-zsh' },
    33: { ppid: 1, comm: 'claude', args: 'claude' }
  };
  assert.equal(hostAncestor('claude', { ...darwin, start: 30, row: tree(nested) }), null, 'never another CLI further up');
  assert.equal(hostAncestor('codex', { ...darwin, start: 30, row: tree(nested) })?.pid, 31);
  assert.equal(
    hostAncestor('claude', {
      ...darwin,
      start: 40,
      row: tree({ 40: { ppid: 41, comm: '/usr/local/bin/node', args: 'node --test' }, 41: { ppid: 1, comm: 'claude', args: 'claude' } })
    }),
    null,
    'a test runner (or any other process) in between'
  );
  assert.equal(hostAncestor('claude', { platform: 'win32', start: 21, row: tree(viaShell) }), null);
  // Grok's installer links ~/.grok/bin/grok (and agent) to its download grok-<platform>, the name Linux gives the process; a
  // copy kept by version is grok-<version>. Other grok-named programs are not Grok.
  for (const comm of ['/home/me/.grok/downloads/grok-linux-x86_64', '/opt/grok/grok-1.0.45', '/Users/me/.grok/bin/grok'])
    assert.equal(
      hostAncestor('grok', { ...darwin, start: 50, row: tree({ 50: { ppid: 1, comm, args: `${comm} -p hi` } }) })?.pid,
      50,
      comm
    );
  for (const comm of ['/usr/local/bin/grok-tools', '/usr/local/bin/grokker'])
    assert.equal(hostAncestor('grok', { ...darwin, start: 50, row: tree({ 50: { ppid: 1, comm, args: comm } }) }), null, comm);
});

test(
  'a CLI started through a link is found as the file the link names (macOS names the process by the link)',
  { skip: process.platform === 'win32' && 'no links' },
  t => {
    const dir = privateTemp('hurryup-grok-link-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'downloads'));
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'downloads', 'grok-macos-aarch64'), '');
    symlinkSync('../downloads/grok-macos-aarch64', join(dir, 'bin', 'agent'));
    const comm = join(dir, 'bin', 'agent');
    return import('../integrations/processes.mjs').then(({ hostAncestor }) => {
      assert.deepEqual(
        hostAncestor('grok', { platform: 'darwin', start: 60, row: pid => (pid === 60 ? { ppid: 1, comm, args: `${comm} -p hi` } : null) }),
        { pid: 60, executable: comm }
      );
    });
  }
);

test(
  'in a macOS sandbox, where the setuid ps cannot start, a hook still finds its CLI above a shell (pgrep and lsof)',
  { skip: process.platform !== 'darwin' && 'macOS sandbox-exec' },
  () => {
    const script = `import(${JSON.stringify(new URL('../integrations/processes.mjs', import.meta.url).href)}).then(m => console.log(JSON.stringify(m.processRow(process.ppid))))`;
    const r = spawnSync(
      '/usr/bin/sandbox-exec',
      ['-p', '(version 1) (allow default)', '/bin/sh', '-c', `"${process.execPath}" --input-type=module -e '${script}'; true`],
      { encoding: 'utf8', timeout: 20000 }
    );
    assert.equal(r.status, 0, r.stderr);
    const row = JSON.parse(r.stdout);
    assert.equal(row.ppid, process.pid, "the shell's parent, from lsof");
    assert.match(row.comm, /(?:^|\/)(?:ba)?sh$/, 'macOS /bin/sh is bash');
    assert.match(row.args, /^\/bin\/sh -c /);
  }
);

test('recover clears abandoned questions even after Stop, preserving live questions and dry runs', t => {
  const f = fixture(t);
  const c = new Controller(f.config, { now: () => ({ ...clock(), wall: Date.now() - 2 * HOUR }) });
  c.t3Found = null;
  const active = c.receive('active', 'one', 'HURRY UP 1m 2m\nHurry up!');
  const stopped = c.receive('stopped', 'one', 'HURRY UP 1m 2m\nHurry up!');
  c.finish(stopped, 'stop');
  const run = (running, dryRun = false) => recover({ ...f.options, dryRun }, { ...f.deps, records: { processes: () => running } });
  assert.equal(run(true).recovered.records.length, 0);
  assert.equal(run(false, true).recovered.records.length, 2);
  assert.ok(c.question(stopped));
  assert.equal(run(false).recovered.records.length, 2);
  for (const b of [active, stopped]) {
    assert.equal(c.question(b), null);
    assert.equal(c.guidance(b), '');
    assert.equal(c.limiting(b.session), false);
    assert.equal(c.runtime.receipt(c.receive(b.session, 'two', 'ordinary').root).state, null);
  }
  assert.equal(run(false).recovered.records.length, 0);
});

test('recover makes an active root terminal and clears stale shared routing and command locks', async t => {
  const f = fixture(t);
  const c = await strand(f, { wall: Date.now() - 2 * HOUR });
  const root = c.require('abandoned').root;
  const before = c.runtime.receipt(root);
  const shared = [join(f.env.HURRYUP_HOME, 'command-results'), join(f.env.HURRYUP_HOME, 't3', 'a'.repeat(64))];
  for (const directory of shared) {
    mkdirSync(join(directory, '.lock'), { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, '.lock', 'owner.json'), JSON.stringify({ ...clock(), pid: 2147483647, nonce: 'exited' }));
  }
  const result = recover(f.options, { ...f.deps, records: { processes: () => false } });
  assert.deepEqual(result.recovered.locks.sort(), shared.sort());
  const after = c.runtime.receipt(root);
  for (const field of ['recovered', 'closed', 'recoveredTerminal']) assert.equal(after[field], true, field);
  assert.deepEqual(after.state.intent, before.state.intent);
  assert.deepEqual(after.state.totals, before.state.totals);
  for (const field of ['ledger', 'expected', 'events', 'elapsed']) {
    assert.notEqual(before.state[field], undefined);
    assert.deepEqual(after.state[field], before.state[field], field);
  }
});

test('a recovered Claude turn denies a bound tool retry and permits a fresh user request', async t => {
  const f = fixture(t);
  const c = await strand(f, { wall: Date.now() - 2 * HOUR });
  const turn = { session_id: 'abandoned', prompt_id: 'turn' };
  const edit = { ...turn, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_use_id: 'edit' };
  assert.notEqual((await hook(c, edit)).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(recover(f.options, { ...f.deps, records: { processes: () => false } }).recovered.records.length, 1);
  const retry = (await hook(c, edit)).hookSpecificOutput;
  assert.equal(retry.permissionDecision, 'deny');
  assert.match(retry.permissionDecisionReason, /This request was recovered\. Send a new request to continue\./);
  assert.deepEqual(await hook(c, { ...turn, hook_event_name: 'Stop' }), {});
  await hook(c, { ...turn, prompt_id: 'fresh', hook_event_name: 'UserPromptSubmit', prompt: 'Start again.' });
  const fresh = await hook(c, { ...edit, prompt_id: 'fresh', tool_use_id: 'new-edit' });
  assert.notEqual(fresh.hookSpecificOutput.permissionDecision, 'deny');
});

test('Antigravity denies a tool retry on an inactive participant after recovery', async t => {
  const f = fixture(t, 'antigravity');
  const c = new Controller(f.config, { now: () => ({ ...clock(), wall: Date.now() - 2 * HOUR }) });
  c.t3Found = null;
  c.receive('abandoned', 'turn', 'HURRY UP 5m');
  const tool = { conversationId: 'abandoned', hook_event_name: 'PreToolUse', stepIdx: 2, toolCall: { name: 'run_command', args: {} } };
  assert.deepEqual(await agy(c, tool), {});
  assert.equal(recover(f.options, { ...f.deps, records: { processes: () => false } }).recovered.records.length, 1);
  const retry = await agy(c, tool);
  assert.equal(retry.decision, 'deny');
  assert.match(retry.reason, /This request was recovered\. Send a new request to continue\./);
});

test('repair and recovery commands quote custom profile and project paths and retain the chosen threshold', t => {
  const { options, deps, dir } = installerHome(t, 'claude', 'hurryup-repair-');
  const project = join(dir, "work 'one"),
    hostHome = join(project, ".custom 'profile");
  const selected = { ...options, scope: 'project', project, hostHome };
  installWithPayload(selected, deps);
  const s = status(selected, { ...deps, records: { olderThanMinutes: 12 } });
  const quote = path => "'" + path.replaceAll("'", "'\\''") + "'";
  const target = '--host claude --scope project --yes --host-home ' + quote(hostHome) + ' --project ' + quote(project);
  assert.equal(s.recoverCommand, 'hurry-up recover ' + target + ' --older-than 12');
  assert.equal(s.repairCommand, 'hurry-up update ' + target);
});

test('recovery identifies an abandoned per-run writer and respects dry runs', async t => {
  const f = fixture(t);
  const c = await strand(f);
  const path = c.runtime.store.path(c.lookup('abandoned').root).replace(/([a-f0-9]{64})\.json$/, '.lock-$1');
  mkdirSync(path);
  writeFileSync(join(path, 'owner.json'), JSON.stringify({ ...clock(), pid: 2147483647 }));
  const deps = { ...f.deps, records: { processes: () => true } };
  assert.deepEqual(recover({ ...f.options, dryRun: true }, deps).recovered.locks, [path]);
  assert.equal(existsSync(path), true);
  assert.deepEqual(recover(f.options, deps).recovered.locks, [path]);
  assert.equal(existsSync(path), false);
});
