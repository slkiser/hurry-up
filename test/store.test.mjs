import test from 'node:test';
import assert from 'node:assert/strict';
import fs, {
  mkdtempSync,
  realpathSync,
  rmSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
  linkSync,
  chmodSync,
  existsSync,
  statSync,
  cpSync,
  readdirSync,
  renameSync,
  lstatSync
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { copyProduct } from './copy-product.mjs';
import {
  Store,
  locked,
  recoverLock,
  write,
  read,
  safePath,
  home,
  clock,
  privateDirectory,
  privateDirectories,
  createPrivate,
  createPrivateMany,
  verifyPrivateDirectories,
  windowsACL,
  windowsBoot,
  windowsAclFailure,
  windowsAclEnvironment,
  WINDOWS_ACL_SCRIPT,
  WINDOWS_ACL_TTL_MS as ttl,
  setDeadline,
  timeLeft,
  DEADLINE_RESERVE_MS
} from '../src/store.mjs';
import { sameBoot } from '../src/value.mjs';
import { productBuildHash } from '../installer/identity.mjs';
import { Runtime, dispatch } from '../src/runtime.mjs';

const temp = t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'hurry-up-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const now = n => ({ wall: 1000000 + n, mono: 10000 + n, boot: 'fixture' });
const root = { host: 'fixture', turn: 'root-turn', agent: 'root' };
test('persisted original receipt survives pricing latency, redelivery and a fresh runtime instance', t => {
  const dir = temp(t);
  let time = 0;
  const store = new Store(join(dir, 'state')),
    r = new Runtime({ store, now: () => now(time) }),
    prompt = 'HURRYUP 1m';
  r.prepare(root, prompt, { capabilities: { steer: true } });
  time = 20000;
  r.prepare(root, prompt, { capabilities: { steer: true } });
  assert.equal(r.event(root, { id: 'first', agent: 'root', type: 'boundary' }).allow, true);
  assert.equal(r.read(root).start.wall, now(0).wall);
  const again = new Runtime({ store: new Store(store.directory), now: () => now(40000) });
  assert.equal(again.event(root, { id: 'ready', agent: 'root', type: 'boundary' }).state.elapsed, 40000);
  assert.throws(() => again.prepare(root, 'different request', { capabilities: { steer: true } }), /different request/);
});
test('corrupt state causes a model-safe denial and never restarts the budget', t => {
  const dir = temp(t),
    store = new Store(join(dir, 'state')),
    runtime = new Runtime({ store, now: () => now(0) });
  runtime.prepare(root, 'HURRYUP 1m', { capabilities: { steer: true } });
  const data = JSON.parse(readFileSync(store.path(root), 'utf8'));
  data.value.state.elapsed = 0;
  data.value.state.start.wall += 60000;
  writeFileSync(store.path(root), JSON.stringify(data));
  const r = runtime.event(root, { id: 'a', type: 'boundary', agent: 'root' });
  assert.equal(r.allow, false);
  assert.match(r.messages[0].text, /integrity/);
  assert.doesNotMatch(r.messages[0].text, /stack|password|\/tmp/);
});
test('a transaction reads the receipt once and leaves identical bytes in place', t => {
  const store = new Store(join(temp(t), 'state')),
    path = store.path(root);
  store.transaction(root, () => ({ value: { n: 1 } }));
  const open = t.mock.method(fs, 'openSync'),
    sync = t.mock.method(fs, 'fsyncSync');
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const result = store.transaction(root, previous => {
    assert.equal(open.mock.calls.filter(call => call.arguments[0] === path).length, 1);
    return { value: { ...previous }, result: 'unchanged' };
  });
  assert.equal(result, 'unchanged');
  assert.equal(
    open.mock.calls.some(call => String(call.arguments[0]).startsWith(path + '.')),
    false
  );
  assert.equal(sync.mock.callCount(), 0);
});
test('a changed transaction atomically replaces the receipt and refuses a conflicting edit', t => {
  const store = new Store(join(temp(t), 'state')),
    path = store.path(root);
  store.transaction(root, () => ({ value: 1 }));
  const before = statSync(path);
  store.transaction(root, n => ({ value: n + 1 }));
  assert.notEqual(statSync(path).ino, before.ino);
  assert.equal(store.read(root), 2);
  assert.throws(
    () =>
      store.transaction(root, n => {
        writeFileSync(path, 'external edit');
        return { value: n + 1 };
      }),
    { code: 'conflict' }
  );
  assert.equal(read(path), 'external edit');
});
test('atomic writes detect a changed file without replacing it', t => {
  const path = join(temp(t), 'config');
  writeFileSync(path, 'new');
  assert.throws(() => write(path, 'replacement', 'old'), /changed/);
  assert.equal(readFileSync(path, 'utf8'), 'new');
  write(path, 'replacement', 'new');
  assert.equal(read(path), 'replacement');
});
test('bounded reads reject special, oversized and linked paths', t => {
  const dir = temp(t),
    file = join(dir, 'plain');
  writeFileSync(file, '1234');
  assert.throws(() => read(file, 2), /size/);
  linkSync(file, join(dir, 'hard'));
  assert.throws(() => safePath(join(dir, 'hard')), /linked/);
  const real = join(dir, 'real');
  mkdirSync(real);
  symlinkSync(real, join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir'); // A directory link the user owns on the way is followed on POSIX (dotfile managers); on Windows every link is refused.
  if (process.platform === 'win32') assert.throws(() => safePath(join(dir, 'link', 'new')), /linked/);
  else assert.equal(safePath(join(dir, 'link', 'new')), join(dir, 'link', 'new'));
  assert.throws(() => safePath(join(dir, 'link')), /linked/, 'the link itself is never the path');
});
test('native platform private permissions are checked', t => {
  const dir = temp(t);
  if (process.platform === 'win32') {
    const s = new Store(join(dir, 'private'));
    s.transaction('x', () => ({ value: 1, result: null }));
    assert.equal(s.read('x'), 1);
  } else {
    chmodSync(dir, 0o755);
    assert.throws(() => locked(dir, () => {}), /private/);
    chmodSync(dir, 0o700);
  }
});
test(
  'POSIX backslashes are filename characters and cannot bypass private-state or leaf-link checks',
  { skip: process.platform === 'win32' },
  t => {
    const dir = temp(t),
      state = join(dir, 'state\\folder');
    mkdirSync(state);
    chmodSync(state, 0o777);
    assert.throws(() => privateDirectory(state), /private/, 'checks the actual folder, including its backslash');
    chmodSync(state, 0o700);
    assert.doesNotThrow(() => privateDirectory(state));
    const file = join(dir, 'plain');
    writeFileSync(file, 'secret');
    const link = join(dir, 'linked\\file');
    symlinkSync(file, link);
    assert.throws(() => safePath(link), /is a link/, 'a backslash does not hide a linked leaf');
  }
);
test('a live or unverifiable lock owner is never removed or killed', t => {
  const dir = join(temp(t), 'private');
  privateDirectory(dir);
  mkdirSync(join(dir, '.lock'));
  writeFileSync(join(dir, '.lock', 'owner.json'), JSON.stringify({ pid: process.pid }));
  assert.throws(() => recoverLock(dir), /alive/);
  assert.ok(existsSync(join(dir, '.lock')));
  assert.throws(() => locked(dir, () => {}, 1), /busy/);
});
test('concurrent real Node writers serialize without losing increments', async t => {
  const dir = join(temp(t), 'state');
  privateDirectory(dir);
  const url = new URL('../src/store.mjs', import.meta.url).href;
  const code = `import {Store} from ${JSON.stringify(url)};const s=new Store(${JSON.stringify(join(dir, 'counter'))});for(let i=0;i<12;i++)s.transaction('n',n=>({value:(n??0)+1,result:null}));`;
  const run = () =>
    new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'ignore', 'pipe'] });
      let errors = '';
      p.stderr.on('data', b => {
        errors += b;
      });
      p.on('error', reject);
      p.on('close', c => (c === 0 ? resolve() : reject(new Error(errors))));
    });
  await Promise.all([run(), run(), run()]);
  assert.equal(new Store(join(dir, 'counter')).read('n'), 36);
});
test('explicit dead-writer recovery proves its actual process exited', t => {
  const dir = temp(t);
  const code = `const fs=require('fs');fs.mkdirSync(${JSON.stringify(join(dir, '.lock'))});fs.writeFileSync(${JSON.stringify(join(dir, '.lock', 'owner.json'))},JSON.stringify({pid:process.pid}));`;
  assert.equal(spawnSync(process.execPath, ['-e', code]).status, 0);
  assert.equal(recoverLock(dir), true);
  assert.equal(existsSync(join(dir, '.lock')), false);
});
test('state locations are platform-aware; the actual boot clock is stable', () => {
  assert.match(home({}, '/home/user', 'linux'), /hurry-up$/);
  assert.match(home({ LOCALAPPDATA: '/local' }, '/home/user', 'win32'), /HurryUp$/);
  assert.match(home({}, '/home/user', 'darwin'), /Application Support/);
  const a = clock(),
    b = clock();
  assert.equal(a.boot, b.boot);
  assert.ok(b.mono >= a.mono);
});
test('failed cancellation is visible and each attached participant receives fallback steering', async t => {
  const dir = temp(t),
    r = new Runtime({ store: new Store(join(dir, 'state')), now: () => now(0) });
  r.prepare(root, 'HURRYUP 1m kill', { capabilities: { steer: true, stop: true, children: true } });
  r.event(root, { id: 'attach', agent: 'root', type: 'attach', parent: 'root', child: 'child' });
  r.now = () => now(60001);
  const stopped = [],
    steered = [];
  await dispatch(
    r,
    root,
    { id: 'limit', agent: 'root', type: 'boundary', clock: now(60000) },
    {
      stop: async a => {
        stopped.push(a);
        return false;
      },
      steer: async a => steered.push(a)
    }
  );
  assert.deepEqual(stopped.sort(), ['child', 'root']);
  assert.deepEqual(steered.sort(), ['child', 'root']);
  assert.equal(r.read(root).people.child.stop, 'unconfirmed');
});

// Windows CI: the ACL check ran Windows PowerShell with almost no environment and used New-Object, whose module autoload took
// longer than the timeout, so every private-state check failed closed. The check now uses .NET types only and passes the
// variables PowerShell needs to start; nothing else (no credentials) crosses.
test('the Windows private-state check uses no cmdlets and passes PowerShell only what it needs to start', () => {
  assert.doesNotMatch(WINDOWS_ACL_SCRIPT, /New-Object|Get-Acl|Set-Acl|Import-Module|-Command\b/i);
  assert.match(WINDOWS_ACL_SCRIPT, /\[System\.Security\.AccessControl\.DirectorySecurity\]::new\(\)/);
  assert.match(WINDOWS_ACL_SCRIPT, /\[System\.Security\.AccessControl\.FileSystemAccessRule\]::new\(/);
  const env = windowsAclEnvironment(
    {
      Path: 'C:\\bin',
      PSModulePath: 'm',
      LOCALAPPDATA: 'l',
      APPDATA: 'a',
      windir: 'C:\\Windows',
      ComSpec: 'cmd',
      PATHEXT: '.EXE',
      USERNAME: 'u',
      HOMEDRIVE: 'C:',
      HOMEPATH: '\\u',
      ProgramData: 'p',
      OPENAI_API_KEY: 'secret',
      ANTHROPIC_API_KEY: 'secret'
    },
    ['C:\\state', 'C:\\state\\runtime'],
    ['C:\\state\\runtime']
  );
  for (const name of [
    'PATH',
    'PSModulePath',
    'LOCALAPPDATA',
    'APPDATA',
    'windir',
    'ComSpec',
    'PATHEXT',
    'USERNAME',
    'HOMEDRIVE',
    'HOMEPATH',
    'ProgramData',
    'SystemRoot',
    'USERPROFILE',
    'TEMP',
    'TMP'
  ])
    assert.ok(typeof env[name] === 'string', name);
  assert.equal(env.PATH, 'C:\\bin', 'matched case-insensitively, as Windows does');
  assert.ok(!Object.values(env).includes('secret'), 'no credentials');
  // Every directory of one call in one PowerShell; only the ones Hurry Up just created get the private ACL set first.
  assert.deepEqual([env.HURRYUP_ACL_PATHS, env.HURRYUP_ACL_CREATE], ['C:\\state|C:\\state\\runtime', '0|1']);
  assert.match(WINDOWS_ACL_SCRIPT, /for \(\$i=0; \$i -lt \$paths\.Length/);
});

// Windows: a parent that mkdir created on the way inherited its parent's rules (not "protected"), so a later check of that
// parent failed closed. privateDirectory now hands every directory it created to the ACL step, outermost first.
test('privateDirectory names every directory it creates, outermost first, for the Windows ACL step', t => {
  const dir = temp(t),
    deep = join(dir, 'a', 'b', 'c');
  assert.equal(privateDirectory(deep), deep);
  for (const p of [join(dir, 'a'), join(dir, 'a', 'b'), deep]) assert.ok(existsSync(p));
  // On Windows this failed before: 'a' and 'b' were created unprotected. Checking them later must pass.
  for (const p of [join(dir, 'a'), join(dir, 'a', 'b')]) assert.doesNotThrow(() => privateDirectory(p), p);
  if (process.platform !== 'win32')
    for (const p of [join(dir, 'a'), join(dir, 'a', 'b'), deep]) assert.equal(statSync(p).mode & 0o077, 0, `${p} is private`);
});

// Dotfile managers (GNU stow, chezmoi, home-manager) make ~/.config, ~/.claude or ~/.codex a link to a directory the user owns.
// Such a directory link on the way is followed; the path itself is never a link or a hard link, and the error names it.
test(
  'a user-owned directory link on the way is followed; a linked or hard-linked leaf is refused and named',
  { skip: process.platform === 'win32' && 'links are refused on Windows' },
  t => {
    const dir = temp(t),
      dotfiles = join(dir, 'dotfiles', 'claude'),
      home = join(dir, 'home');
    mkdirSync(dotfiles, { recursive: true });
    mkdirSync(home);
    symlinkSync(dotfiles, join(home, '.claude'));
    writeFileSync(join(dotfiles, 'settings.json'), '{}');
    assert.equal(safePath(join(home, '.claude', 'settings.json')), join(home, '.claude', 'settings.json'), 'through the linked directory');
    assert.equal(
      safePath(join(home, '.claude', 'new', 'file.json')),
      join(home, '.claude', 'new', 'file.json'),
      'not yet existing below it'
    );
    write(join(home, '.claude', 'settings.json'), '{"a":1}');
    assert.equal(read(join(dotfiles, 'settings.json')), '{"a":1}', 'written through it, into the linked directory');
    assert.throws(
      () => safePath(join(home, '.claude')),
      /linked configuration or state paths \(.*\.claude is a link\)/,
      'the link itself as the path'
    );
    symlinkSync(join(dotfiles, 'settings.json'), join(home, 'settings.json'));
    assert.throws(() => safePath(join(home, 'settings.json')), /settings\.json is a link/, 'a linked file');
    symlinkSync(join(dir, 'missing'), join(home, 'dangling'));
    assert.throws(() => safePath(join(home, 'dangling', 'x.json')), /dangling is a link/, 'a dangling directory link');
    linkSync(join(dotfiles, 'settings.json'), join(dir, 'second-name.json'));
    assert.throws(() => safePath(join(dotfiles, 'settings.json')), /has other hard links/, 'a hard-linked file');
  }
);

// pnpm installs a package's files as hard links into its store (Linux), so the product's own files may have other hard links.
test(
  "the product's own package files may be hard links into a package manager store, never symbolic links",
  { skip: process.platform === 'win32' && 'POSIX links' },
  t => {
    const dir = temp(t),
      plain = join(dir, 'plain'),
      linked = join(dir, 'linked'),
      store = join(dir, 'store');
    copyProduct(plain);
    cpSync(plain, linked, { recursive: true });
    mkdirSync(store);
    for (const file of ['src/store.mjs', 'skills/hurry-up/SKILL.md', 'package.json']) {
      linkSync(join(linked, file), join(store, file.replaceAll('/', '_')));
    }
    assert.equal(productBuildHash(linked), productBuildHash(plain), 'hard links read like copies');
    rmSync(join(linked, 'src', 'core.mjs'));
    symlinkSync(join(plain, 'src', 'core.mjs'), join(linked, 'src', 'core.mjs'));
    assert.throws(() => productBuildHash(linked), /link/, 'a symbolic link is refused');
  }
);

// Windows CI: three writer processes created the same state directory at once; one saw another's new directory before its ACL
// was set and failed closed. A directory now appears under its real name only after it is private.
test('Windows private directories are secured under a staging name and only then renamed into place', t => {
  const dir = temp(t),
    target = join(dir, 'state', 'installations', 'x'),
    secured = [];
  const made = createPrivate(target, {
    secure: paths => {
      for (const p of paths) {
        assert.ok(existsSync(p), p);
        secured.push(p);
      }
      assert.equal(existsSync(join(dir, 'state')), false, 'nothing under its real name yet');
    }
  });
  assert.deepEqual(made, [join(dir, 'state'), join(dir, 'state', 'installations'), target]);
  assert.equal(secured.length, 3);
  assert.ok(
    secured.every(p => p.startsWith(join(dir, '.hurryup-'))),
    'all secured under one staging name'
  );
  assert.ok(existsSync(target));
  assert.deepEqual(readdirSync(dir), ['state'], 'no staging directory is left');
  assert.deepEqual(createPrivate(target, { secure: () => assert.fail('an existing directory is not created again') }), []);
});

test('a concurrent creator that wins the rename is used; a failed ACL step leaves nothing behind', t => {
  // Windows rename never replaces an existing directory (POSIX replaces an empty one): emulate that.
  const rename = (from, to) => {
    if (existsSync(to)) throw Object.assign(new Error('exists'), { code: 'EPERM' });
    renameSync(from, to);
  };
  const dir = temp(t),
    top = join(dir, 'state'),
    target = join(top, 'runtime');
  let calls = 0;
  const made = createPrivate(target, {
    rename,
    secure: () => {
      if (++calls === 1) mkdirSync(top);
    }
  });
  assert.equal(calls, 2, 'the other process made the outer directory; this one makes only what is still missing');
  assert.deepEqual(made, [target]);
  assert.ok(existsSync(target));
  assert.deepEqual(readdirSync(dir), ['state']);
  assert.deepEqual(readdirSync(top), ['runtime']);
  const other = join(dir, 'other', 'deep');
  assert.throws(
    () =>
      createPrivate(other, {
        rename,
        secure: () => {
          throw new Error('acl refused');
        }
      }),
    /acl refused/
  );
  assert.equal(existsSync(join(dir, 'other')), false);
  assert.deepEqual(readdirSync(dir), ['state'], 'the staging directory was removed');
});

test('createPrivateMany stages shared and disjoint missing trees for one ACL call and cleans up on failure', t => {
  const dir = temp(t);
  const secured = [];
  const made = createPrivateMany(
    [
      join(dir, 'h'),
      join(dir, 'h', 'load-lock'),
      join(dir, 'h', 'runtime', 'turns'),
      join(dir, 'h', 'runtime', 'bindings'),
      join(dir, 'other', 'sub')
    ],
    {
      secure: paths => {
        secured.push(paths);
        assert.equal(existsSync(join(dir, 'h')), false);
        assert.equal(existsSync(join(dir, 'other')), false);
      }
    }
  );
  assert.equal(secured.length, 1, 'all missing trees secured in a single ACL call');
  assert.equal(secured[0].length, 7);
  assert.equal(made.length, 7);
  assert.deepEqual(readdirSync(dir).sort(), ['h', 'other']);
  for (const p of made) assert.ok(existsSync(p), p);

  // Concurrent race on one of two disjoint roots retries only what is still missing.
  const rename = (from, to) => {
    if (existsSync(to)) throw Object.assign(new Error('exists'), { code: 'EPERM' });
    renameSync(from, to);
  };
  let calls = 0;
  const raced = createPrivateMany([join(dir, 'r1', 'leaf'), join(dir, 'r2', 'leaf')], {
    rename,
    secure: () => {
      if (++calls === 1) mkdirSync(join(dir, 'r2'));
    }
  });
  assert.equal(calls, 2);
  assert.deepEqual(raced.sort(), [join(dir, 'r1'), join(dir, 'r1', 'leaf'), join(dir, 'r2', 'leaf')].sort());
  assert.deepEqual(readdirSync(dir).sort(), ['h', 'other', 'r1', 'r2']);

  // A failing ACL call cleans up every staging directory.
  assert.throws(
    () =>
      createPrivateMany([join(dir, 'fail-a', 'x'), join(dir, 'fail-b', 'y')], {
        rename,
        secure: () => {
          throw new Error('acl refused');
        }
      }),
    /acl refused/
  );
  assert.deepEqual(readdirSync(dir).sort(), ['h', 'other', 'r1', 'r2']);
  assert.deepEqual(privateDirectories([join(dir, 'pd', 'a'), join(dir, 'pd', 'b')]).length, 2);
});

test('Windows privateDirectories verifies existing parents fail-closed before creating subdirectories', t => {
  const dir = temp(t),
    parent = join(dir, 'parent'),
    child = join(parent, 'child'),
    child2 = join(parent, 'child2'),
    t0 = Math.ceil(performance.now()) + 1;
  mkdirSync(parent, { mode: 0o700 });

  let createCalls = 0;
  const deniedCalls = [];
  assert.throws(
    () =>
      privateDirectories([parent, child], {
        platform: 'win32',
        now: t0,
        run(pending, created) {
          deniedCalls.push({ pending, created });
          return 'a directory allows other users';
        },
        create(...args) {
          createCalls++;
          return createPrivateMany(...args);
        }
      }),
    e => e.code === 'permissions' && /allows other users/.test(e.message)
  );
  assert.equal(createCalls, 0, 'createPrivateMany is never called when an existing parent fails ACL verification');
  assert.equal(deniedCalls.length, 1);
  assert.ok(deniedCalls[0].pending.includes(parent));
  assert.deepEqual(deniedCalls[0].created, []);
  assert.equal(existsSync(child), false, 'child is never created inside an unverified parent');
  assert.deepEqual(readdirSync(parent), [], 'no staging directories are created inside an unverified parent');

  // Once the existing parent passes, it is verified before staging child, and cached for later calls.
  const calls = [];
  const run = (pending, created) => {
    if (!created.length && pending.includes(parent)) assert.deepEqual(readdirSync(parent), [], 'parent verified before staging');
    calls.push({ pending, created });
    return null;
  };
  privateDirectories([parent, child], { platform: 'win32', now: t0, run });
  assert.equal(existsSync(child), true);
  assert.equal(calls.length, 2, '1 check for existing parent + 1 check to secure staged child; trailing check is cached');
  assert.deepEqual(calls[0].created, []);
  assert.ok(calls[0].pending.includes(parent));
  assert.equal(calls[1].created.length, 1);

  // Already-verified existing parent pays 0 PowerShell calls; only the new missing child is staged and secured.
  const beforeCached = calls.length;
  privateDirectories([parent, child2], { platform: 'win32', now: t0 + 1, run });
  assert.equal(existsSync(child2), true);
  assert.equal(calls.length - beforeCached, 1);
  assert.equal(calls.at(-1).created.length, 1);

  // Empty existing set pays 0 pre-check PowerShell calls and stages the whole new tree in 1 call.
  const beforeFresh = calls.length;
  privateDirectories([join(dir, 'fresh', 'a'), join(dir, 'fresh', 'b')], { platform: 'win32', now: t0 + 2, run });
  assert.equal(calls.length - beforeFresh, 1);
  assert.equal(calls.at(-1).created.length, 3);
});

test('the Windows boot identity is computed without PowerShell, in the LastBootUpTime tick form', () => {
  // .NET: new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc).Ticks
  assert.equal(windowsBoot(Date.UTC(2026, 0, 1, 1), 3600), '639028224000000000');
  const now = Date.UTC(2026, 9, 2, 12),
    a = windowsBoot(now, 5000.25),
    b = windowsBoot(now + 7 * 3600 * 1000 + 3, 5000.25 + 7 * 3600);
  assert.match(a, /^\d{18}$/);
  assert.ok(sameBoot(a, b), 'the same boot read hours apart (a few ms of jitter)');
  assert.ok(!sameBoot(a, windowsBoot(now + 10 * 60 * 1000, 30)), 'a restart moves the boot instant');
});

test('a failed Windows permission check says why in fixed words, never PowerShell output', () => {
  assert.equal(windowsAclFailure({ code: 'ETIMEDOUT', signal: 'SIGTERM' }), 'the permission check timed out');
  assert.equal(windowsAclFailure({ code: 'ENOENT' }), 'PowerShell could not start');
  assert.match(windowsAclFailure({ status: 1, stderr: 'owner\nAt line:1 C:\\Users\\secret-name\\x' }), /^a directory is not owned by you/);
  assert.equal(windowsAclFailure({ status: 1, stderr: 'access' }), 'a directory allows other users');
  assert.equal(windowsAclFailure({ status: 5, stderr: 'C:\\Users\\secret-name token=abc' }), 'the permission check failed (exit 5)');
  assert.equal(verifyPrivateDirectories([tmpdir()], 'linux'), false, 'POSIX permissions are checked by mode, not here');
});

// External review: Claude Code drops a hook's answer after its time limit and lets the tool call through. Every wait inside a
// hook is cut to the hook's deadline, so the refusal is still delivered.
test('waits inside a hook are cut to its deadline: a busy lock fails as out of time, not after its own wait', t => {
  t.after(() => setDeadline());
  assert.equal(timeLeft(30000), 30000, 'no deadline outside a hook');
  // Created before the deadline is set: on Windows the folder's permission check is itself one of the waits that get cut.
  const dir = join(temp(t), 'private');
  privateDirectory(dir);
  mkdirSync(join(dir, '.lock'));
  writeFileSync(join(dir, '.lock', 'owner.json'), JSON.stringify({ pid: process.pid }));
  setDeadline(performance.now() + DEADLINE_RESERVE_MS + 300);
  assert.ok(timeLeft(30000) <= 300 && timeLeft(30000) > 0, 'PowerShell, the boot clock and the price download get only what is left');
  const begun = performance.now();
  assert.throws(
    () => locked(dir, () => {}, 5000),
    e => e.code === 'deadline' && /hook time limit/.test(e.message)
  );
  assert.ok(performance.now() - begun < 2000, 'cut to the deadline, not the 5 s lock wait');
  setDeadline(performance.now() - 1);
  assert.ok(timeLeft(30000) <= 0);
  assert.throws(
    () => locked(dir, () => {}, 5000),
    e => e.code === 'deadline',
    'no time left at all'
  );
  setDeadline();
  assert.throws(
    () => locked(dir, () => {}, 50),
    e => e.code === 'locked',
    'outside a hook the lock wait is its own'
  );
});

// Review: the lock was created before the boot clock was read, so a clock that threw (macOS reads it with sysctl, cut to the
// deadline) left a lock with no owner. Recovery refuses that, and every later hook failed until the folder was deleted by hand.
test('a boot clock that throws leaves no lock behind', t => {
  const dir = join(temp(t), 'private'),
    url = new URL('../src/store.mjs', import.meta.url).href;
  const code = `import {locked,setDeadline,privateDirectory} from ${JSON.stringify(url)};privateDirectory(${JSON.stringify(dir)});setDeadline(performance.now()-1);
try{locked(${JSON.stringify(dir)},()=>{});console.log('ran');}catch(e){console.log(e.code);}`;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  // Only macOS reads the clock with a timed command; Linux and Windows read it without one, so there the lock is taken and released.
  assert.equal(out.stdout.trim(), process.platform === 'darwin' ? 'deadline' : 'ran');
  assert.equal(existsSync(join(dir, '.lock')), false);
});

// External review: only the visible link and the final directory were checked, and the filesystem followed every link between
// them. Each hop is now resolved and checked: links inside a link's target, links in the target's own folders, relative links.
test(
  'a chain of directory links is checked one hop at a time: a foreign, dangling or looping hop is refused and named',
  { skip: process.platform === 'win32' && 'links are refused on Windows' },
  t => {
    const dir = temp(t),
      home = join(dir, 'home'),
      store = join(dir, 'store'),
      real = join(store, 'dotfiles', 'claude');
    mkdirSync(home);
    mkdirSync(real, { recursive: true });
    mkdirSync(join(dir, 'links'));
    // ~/.claude -> links/claude (relative) -> dotfiles/claude, where dotfiles is itself a link to store/dotfiles.
    symlinkSync(join(store, 'dotfiles'), join(dir, 'dotfiles'));
    symlinkSync('../dotfiles/claude', join(dir, 'links', 'claude'));
    symlinkSync(join(dir, 'links', 'claude'), join(home, '.claude'));
    const settings = join(home, '.claude', 'settings.json');
    assert.equal(safePath(settings), settings, 'every hop belongs to the user');
    write(settings, '{}');
    assert.equal(read(join(real, 'settings.json')), '{}', 'written at the end of the chain');
    // Another user's ownership, simulated on one hop at a time.
    const foreign = (...paths) => ({
      lstat: p => {
        const s = lstatSync(p);
        return paths.includes(p) ? Object.assign(Object.create(Object.getPrototypeOf(s)), s, { uid: 4242 }) : s;
      }
    });
    assert.throws(
      () => safePath(settings, false, foreign(join(dir, 'links', 'claude'))),
      new RegExp(`\\(${join(dir, 'links', 'claude')} is a link owned by another user\\)`),
      'a foreign middle link'
    );
    assert.throws(
      () => safePath(settings, false, foreign(join(dir, 'dotfiles'))),
      /dotfiles is a link owned by another user/,
      "a foreign link in the target's own folders"
    );
    assert.throws(
      () => safePath(settings, false, foreign(store)),
      new RegExp(`${store} on its way belongs to another user`),
      'a foreign folder on the way to the target'
    );
    assert.throws(
      () => safePath(settings, false, foreign(real)),
      new RegExp(`${real} on its way belongs to another user`),
      'a foreign final directory'
    );
    assert.doesNotThrow(() => safePath(settings, false, foreign(join(dir, 'unrelated'))));
    // A dangling hop, a hop to a file, and loops.
    symlinkSync(join(dir, 'missing'), join(dir, 'gone'));
    symlinkSync(join(dir, 'gone'), join(home, 'via-gone'));
    assert.throws(() => safePath(join(home, 'via-gone', 'x.json')), new RegExp(`${join(dir, 'gone')} is a link to a missing directory`));
    writeFileSync(join(dir, 'plain'), '');
    symlinkSync('../plain', join(home, 'to-file'));
    assert.throws(() => safePath(join(home, 'to-file', 'x.json')), /to-file is a link to something other than a directory/);
    symlinkSync(join(dir, 'loop-b'), join(dir, 'loop-a'));
    symlinkSync('loop-a', join(dir, 'loop-b'));
    assert.throws(() => safePath(join(dir, 'loop-a', 'x.json')), /loop-[ab] is a link in a loop or too long a chain/);
    symlinkSync('.', join(dir, 'self'));
    assert.doesNotThrow(() => safePath(join(dir, 'self', 'x.json')), 'a link to its own folder is one hop, not a loop');
    symlinkSync('self/self/self', join(dir, 'deep'));
    assert.doesNotThrow(() => safePath(join(dir, 'deep', 'x.json')));
    symlinkSync('ring/x', join(dir, 'ring'));
    assert.throws(() => safePath(join(dir, 'ring', 'y.json')), /ring is a link in a loop/);
  }
);

// External review: a verified folder stayed trusted for the whole life of a long-running Pi or OpenCode process, although its
// rules can change without its identity changing. It is trusted for a short time, then checked again.
test('a verified Windows folder is trusted only for a short time; a later check sees changed rules', t => {
  // Simulated times run ahead of the real clock; a folder remembered at a time still to come is checked again for real.
  // Whole milliseconds: with a fractional start, (t0 + 2 * ttl) - (t0 + ttl) can round to just under ttl.
  const t0 = Math.ceil(performance.now()) + 1;
  const dir = temp(t),
    [a, b, c] = ['a', 'b', 'c'].map(name => join(dir, name));
  for (const p of [a, b, c]) mkdirSync(p);
  let answer = null;
  const calls = [],
    run = paths => {
      calls.push(paths);
      return answer;
    };
  windowsACL([a], [], { run, now: t0 });
  assert.equal(calls.at(-1)[0], a);
  windowsACL([a], [], { run, now: t0 + ttl - 1 });
  assert.equal(calls.length, 1, 'trusted within the time');
  windowsACL([a], [], { run, now: t0 + ttl });
  assert.equal(calls.length, 2, 'checked again after it');
  // The folder was opened to other users after it was verified: the next due check refuses, and it is no longer trusted.
  answer = 'a directory allows other users';
  assert.throws(
    () => windowsACL([a], [], { run, now: t0 + 2 * ttl }),
    e => e.code === 'permissions' && /allows other users/.test(e.message)
  );
  assert.throws(() => windowsACL([a], [], { run, now: t0 + 2 * ttl + 1 }), /allows other users/, 'not remembered after a failure');
  answer = null;
  windowsACL([a], [], { run, now: t0 + 3 * ttl });
  // A check that is due refreshes other folders past half their time in the same PowerShell.
  const t1 = t0 + 3 * ttl;
  windowsACL([b], [], { run, now: t1 });
  windowsACL([c], [], { run, now: t1 + ttl / 2 + 1 });
  assert.equal(calls.at(-1)[0], c);
  assert.ok(calls.at(-1).includes(a) && calls.at(-1).includes(b), 'a and b are refreshed with c');
  const count = calls.length;
  windowsACL([a, c], [], { run, now: t1 + ttl + 2 });
  assert.equal(calls.length, count, 'a was refreshed, so still trusted');
  // The batch check of a hook's directories counts as a verification, and expires the same way.
  const d = join(dir, 'd');
  mkdirSync(d);
  assert.equal(verifyPrivateDirectories([d], 'win32', { run, now: t0 }), true);
  const before = calls.length;
  assert.equal(verifyPrivateDirectories([d], 'win32', { run, now: t0 + 1 }), false, 'nothing due');
  assert.equal(calls.length, before);
  answer = 'a directory allows other users';
  assert.equal(verifyPrivateDirectories([d], 'win32', { run, now: t0 + ttl }), false);
  assert.throws(() => windowsACL([d], [], { run, now: t0 + ttl + 1 }), /allows other users/);
});

test('required POSIX hook directories fail closed on public mode without chmodding', t => {
  if (process.platform === 'win32') return t.skip('POSIX permission check');
  const dir = temp(t),
    state = join(dir, 'state');
  mkdirSync(state, { mode: 0o755 });
  chmodSync(state, 0o755);
  const before = statSync(state).mode & 0o777;
  assert.throws(() => verifyPrivateDirectories([state], 'linux', { required: true }), { code: 'permissions' });
  assert.equal(statSync(state).mode & 0o777, before);
  assert.equal(before, 0o755);
});

test('required hook directories share one read-only Windows permission check, including T3 routing', t => {
  const dir = temp(t);
  const paths = ['installation', 'runtime', 'bindings', 'turns', 'server', 'routes'].map(name => join(dir, name));
  for (const path of paths) mkdirSync(path, { mode: 0o700 });
  const calls = [];
  const options = {
    required: true,
    now: Math.ceil(performance.now()) + 1,
    run(pending, created) {
      assert.deepEqual(created, []);
      calls.push(pending);
      return null;
    }
  };
  verifyPrivateDirectories(paths, 'win32', options);
  verifyPrivateDirectories([paths[3]], 'win32', options);
  assert.equal(calls.length, 1);
  for (const path of paths) assert.ok(calls[0].includes(path));
  const denied = { ...options, now: options.now + ttl, run: () => 'a directory allows other users' };
  assert.throws(() => verifyPrivateDirectories(paths, 'win32', denied), { code: 'permissions' });
  const store = new Store(join(dir, 'missing'));
  assert.throws(() => store.withLock(root, () => assert.fail(), { create: false }), { code: 'path' });
  assert.equal(existsSync(store.directory), false);
});
