// Isolated crash and concurrency worker for test/product-chaos-reliability.test.mjs.
// All filesystem work stays strictly inside the parent-created temporary directory.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { locked, read, recoverLock } from '../src/store.mjs';
import { hash } from '../src/value.mjs';
import { canonicalPath, gitCommonDirectory } from '../src/config.mjs';
import { Controller } from '../integrations/common.mjs';
import { hook } from '../integrations/hooks.mjs';
import { t3Delegating, T3_ISSUES } from '../integrations/t3.mjs';
import { configFor } from './t3-test-helpers.mjs';

const [role, dir, extra] = process.argv.slice(2);
const offline = () => {
  throw new Error('offline chaos test, connection attempted');
};
const sample = (ms = 0) => ({ wall: 1000 + ms, mono: 1000 + ms, boot: 'fixture' });
const make = (d, host = 'claude', elapsed = 0) => {
  const c = new Controller(configFor(d, host), { now: () => sample(elapsed), fetcher: offline });
  c.t3Found = null;
  c.hostLookup = null;
  c.commandPid = process.pid;
  return c;
};
const pre = (host, id = 'attempt', turn = 'first') => ({
  session_id: 'session',
  [host === 'claude' ? 'prompt_id' : 'turn_id']: turn,
  hook_event_name: 'PreToolUse',
  tool_name: host === 'claude' ? 'Read' : 'exec_command',
  tool_input: host === 'claude' ? { file_path: join(dir, 'sample') } : { cmd: 'pwd' },
  tool_use_id: id
});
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
const kill = () => process.kill(process.pid, 'SIGKILL');

if (role === 'approved') {
  const c = make(dir, extra),
    root = c.require('session', 'first').root;
  const receipt = c.runtime.store.path(root);
  await intercept(
    'renameSync',
    real => (temp, path) => {
      const result = real(temp, path);
      if (path === receipt && JSON.parse(read(receipt)).value.state.events['PreToolUse:attempt']?.allow) kill();
      return result;
    },
    () => hook(c, pre(extra))
  );
  throw new Error('unreached approved crash point');
} else if (role === 'torn') {
  const c = make(dir, extra),
    root = c.require('session', 'first').root;
  const receipt = c.runtime.store.path(root);
  let targetFd = null;
  await intercept(
    'openSync',
    real =>
      (file, ...opts) => {
        const fd = real(file, ...opts);
        if (typeof file === 'string' && file.startsWith(receipt + '.')) targetFd = fd;
        return fd;
      },
    () =>
      intercept(
        'writeFileSync',
        real =>
          (file, bytes, ...opts) => {
            if (targetFd !== null && file === targetFd) {
              real(file, bytes.slice(0, 11), ...opts);
              kill();
            }
            return real(file, bytes, ...opts);
          },
        () => hook(c, pre(extra))
      )
  );
  throw new Error('unreached torn crash point');
} else if (role === 'owner' || role === 'owner-publish') {
  const c = make(dir, extra),
    root = c.require('session', 'first').root;
  const receipt = c.runtime.store.path(root),
    storeDir = dirname(receipt),
    lockPath = join(storeDir, '.lock-' + hash(root));
  if (role === 'owner') {
    await intercept(
      'writeFileSync',
      real =>
        (file, bytes, ...opts) => {
          if (typeof file === 'string' && dirname(dirname(file)) === storeDir && basename(file) === 'owner.json') {
            real(file, bytes.slice(0, 11), ...opts);
            kill();
          }
          return real(file, bytes, ...opts);
        },
      () => hook(c, pre(extra))
    );
  } else {
    await intercept(
      'renameSync',
      real => (from, to) => {
        if (to === lockPath) kill();
        return real(from, to);
      },
      () => hook(c, pre(extra))
    );
  }
  throw new Error('unreached owner crash point');
} else if (role === 'stale') {
  locked(dir, kill);
  throw new Error('unreached stale crash point');
} else if (role === 'holder') {
  assert.equal(recoverLock(dir), true);
  try {
    locked(dir, () => {
      signal(join(dir, 'held'));
      wait(join(dir, 'release'));
    });
  } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'lock-changed') throw e;
    signal(join(dir, 'owner-lost'));
  }
} else if (role === 'racer') {
  signal(join(dir, extra + '.ready'));
  wait(join(dir, 'go'));
  let outcome = 'false';
  try {
    outcome = recoverLock(dir) ? 'recovered' : 'false';
  } catch (e) {
    outcome = e.code ?? 'error';
  }
  fs.writeFileSync(join(dir, extra + '.result'), outcome);
} else if (role === 'checkout') {
  const c = make(dir),
    b = c.require('session', 'first'),
    cwd = join(dir, extra);
  const common = gitCommonDirectory(cwd);
  assert(common);
  const launch = { common, attempt: 'one', run: 'source', cwd: canonicalPath(cwd) };
  const target = { installations: [c.install], instance: 'claudeAgent', launch };
  signal(join(dir, extra + '.ready'));
  wait(join(dir, 'go'));
  const issue = t3Delegating(c, b, 'mcp__t3_code__delegate_task', { task: 'Review', isolation: 'worktree' }, cwd, {
    callId: extra,
    target
  });
  assert(!issue || issue === T3_ISSUES.ambiguous, issue);
  signal(join(dir, extra + (issue ? '.denied' : '.allowed')));
} else {
  throw new Error(`Unknown chaos worker role: ${role}`);
}
