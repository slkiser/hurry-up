import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { install, uninstall, status, inspectRecords } from '../installer/lifecycle.mjs';
import { contract } from '../integrations/registry.mjs';
import { Controller } from '../integrations/common.mjs';
import { privateTemp } from './private-temp.mjs';

// Astra review: uninstall checked for active requests, then removed the hooks; a request that started in between stayed active
// with no hooks left to finish it.
function setup(t) {
  const dir = privateTemp('hurryup-uninstall-race-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, 'work');
  mkdirSync(work);
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    USERPROFILE: dir,
    HURRYUP_HOME: join(dir, 'state'),
    CLAUDE_CONFIG_DIR: join(dir, '.claude')
  };
  const options = { host: 'claude', scope: 'global', project: work, activation: 'both', mode: 'finish', runtimeConfig: { mode: 'finish' } };
  const deps = {
    env,
    discovery: () => ({
      host: 'claude',
      version: contract('claude').versions.at(-1),
      available: true,
      checked: true,
      contract: contract('claude')
    })
  };
  const installed = install(options, deps),
    config = join(env.HURRYUP_HOME, 'installations', installed.installationId, 'installation.json');
  const controller = () => new Controller(JSON.parse(readFileSync(config, 'utf8')));
  return {
    options,
    deps,
    controller,
    settings: join(dir, '.claude', 'settings.json'),
    directory: join(env.HURRYUP_HOME, 'installations', installed.installationId)
  };
}
const PROMPT = 'HURRY UP 5m\nread TASK.md and summarize it.';

test('a request that starts while uninstall removes the hooks is not enforced, and does not outlive the removal', t => {
  const f = setup(t);
  let started;
  const result = uninstall(f.options, {
    ...f.deps,
    checkpoint: name => {
      if (name === 'journal') {
        const c = controller(f);
        const b = c.receive('late-session', 'late-turn', PROMPT);
        started = c.runtime.receipt(b.root);
      }
    }
  });
  function controller(x) {
    return x.controller();
  }
  assert.equal(result.registered, false);
  assert.equal(started.state, null, 'admitted as if Hurry Up were not installed');
  assert.equal(started.removing, true);
  assert.deepEqual(
    inspectRecords(f.directory, { host: 'claude', processes: () => false }).filter(r => r.verdict !== 'gone'),
    [],
    'nothing is left active without hooks'
  );
  const loaded = f.controller(),
    after = loaded.receive('still-loaded', 'turn', PROMPT);
  assert.equal(loaded.runtime.receipt(after.root).state, null, 'a host that still has it loaded admits no new budget after the removal');
});

test('a request that starts after the first check but before removal begins makes uninstall refuse, keeping everything', t => {
  const f = setup(t),
    before = readFileSync(f.settings, 'utf8');
  assert.throws(
    () =>
      uninstall(f.options, {
        ...f.deps,
        checkpoint: name => {
          if (name === 'checked') f.controller().receive('racing-session', 'racing-turn', PROMPT);
        }
      }),
    e => e.code === 'active'
  );
  assert.equal(readFileSync(f.settings, 'utf8'), before, 'the hooks stay');
  assert.equal(status(f.options, f.deps).registered, true);
  const c = f.controller(),
    b = c.receive('next-session', 'next-turn', PROMPT);
  assert.notEqual(c.runtime.receipt(b.root).state, null, 'and requests are still enforced');
});

test('a removal refused for a conflict withdraws its mark; installing again after a removal enforces again', t => {
  const f = setup(t);
  assert.equal(uninstall(f.options, f.deps).registered, false);
  install(f.options, f.deps);
  const c = f.controller(),
    b = c.receive('again', 'again-turn', PROMPT);
  assert.notEqual(c.runtime.receipt(b.root).state, null);
  c.finish(b, 'done');
  assert.throws(
    () =>
      uninstall(f.options, {
        ...f.deps,
        checkpoint: name => {
          if (name === 'marked') throw Object.assign(new Error('conflict'), { code: 'conflict' });
        }
      }),
    /conflict/
  );
  const d = f.controller(),
    e = d.receive('after-refusal', 'turn', PROMPT);
  assert.notEqual(d.runtime.receipt(e.root).state, null, 'not left unenforced');
});

test('an unarmed receipt cannot create a budget once uninstall starts removing hooks', t => {
  const f = setup(t);
  const c = f.controller();
  const binding = c.receive('session', 'turn', 'please check the tests');
  assert.ok(c.runtime.receipt(binding.root).baseline);
  const result = uninstall(f.options, {
    ...f.deps,
    checkpoint: name => {
      if (name === 'journal') assert.throws(() => c.runtime.arm(binding, ['--cap', '1m'], { current: () => true }), /remov/);
    }
  });
  assert.equal(result.registered, false);
  assert.equal(c.runtime.read(binding.root), null);
});

test('a dry-run reports the same active request blocker as replacement and preserves settings', t => {
  const f = setup(t);
  const c = f.controller();
  c.receive('active', 'turn', PROMPT);
  const before = readFileSync(f.settings, 'utf8');
  for (const dryRun of [true, false]) {
    assert.throws(() => install({ ...f.options, activation: 'automatic', dryRun }, f.deps), { code: 'active' });
    assert.equal(readFileSync(f.settings, 'utf8'), before);
  }
});
