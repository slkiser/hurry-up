import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync, writeFileSync, truncateSync, mkdirSync, existsSync, statSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Controller, OBSERVATION_LIMIT, OBSERVATION_ROTATIONS } from '../integrations/common.mjs';
import { install, status } from '../installer/lifecycle.mjs';
import { contract } from '../integrations/registry.mjs';
import { privateTemp } from './private-temp.mjs';
import { privateDirectory } from '../src/store.mjs';

function controllerFixture(t, options = {}) {
  const directory = privateTemp('hurryup-diagnostics ');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let ms = 1000;
  const config = {
    version: 1,
    installationId: 'diag',
    host: 'pi',
    hostVersion: '0.84.4',
    payloadHash: 'build',
    directory,
    runtimeDirectory: join(directory, 'runtime'),
    activation: 'both',
    config: {},
    capabilities: contract('pi').capabilities
  };
  const make = () =>
    new Controller(config, {
      now: () => ({ wall: ms, mono: ms, boot: 'boot' }),
      fetcher: async () => {
        throw new Error('no network');
      },
      ...options
    });
  return { config, make, runtime: config.runtimeDirectory };
}

test('a full diagnostic log rotates instead of breaking capture; rotation keeps a bounded number of files', t => {
  const f = controllerFixture(t),
    log = join(f.runtime, 'observations.jsonl');
  // The runtime directory as Hurry Up makes it (private; on Windows a plain folder is rightly refused).
  privateDirectory(f.runtime);
  writeFileSync(log, '', { mode: 0o600 });
  truncateSync(log, OBSERVATION_LIMIT);
  // Reviewer repro: at 32 MiB every capture failed, even for an ordinary prompt.
  const c = f.make(),
    b = c.receive('session', 'turn', 'List the files.');
  assert.equal(c.runtime.receipt(b.root).state, null, 'an ordinary prompt is captured (inactive)');
  assert.equal(statSync(join(f.runtime, 'observations.1.jsonl')).size, OBSERVATION_LIMIT, 'the full log became the newest rotated file');
  assert.ok(statSync(log).size < 4096, 'a fresh log holds the new rows');
  // Many small rotations: never more than the current file and OBSERVATION_ROTATIONS older ones, each within the limit.
  const small = f.make();
  small.observationLimit = 2048;
  for (let i = 0; i < 40; i++) small.receive(`s${i}`, `t${i}`, 'HURRY UP 5m\nFix it.');
  const logs = readdirSync(f.runtime)
    .filter(n => /^observations(?:\.\d+)?\.jsonl$/.test(n))
    .sort();
  assert.deepEqual(logs, ['observations.1.jsonl', 'observations.2.jsonl', 'observations.jsonl'].slice(0, OBSERVATION_ROTATIONS + 1).sort());
  for (const name of logs) assert.ok(statSync(join(f.runtime, name)).size <= 2048, name);
  assert.equal(existsSync(join(f.runtime, 'diagnostics.json')), false, 'rotation is not a failure');
});

test('a diagnostic write failure never breaks enforcement and is recorded for status', t => {
  const f = controllerFixture(t);
  privateDirectory(f.runtime);
  mkdirSync(join(f.runtime, 'observations.jsonl'), { mode: 0o700 }); // Unwritable: a directory in its place.
  const c = f.make(),
    b = c.receive('session', 'turn', 'HURRY UP 1m\nFix it.');
  assert.deepEqual(c.runtime.read(b.root).intent.limits, { timeMs: 60000 }, 'the limit is enforced');
  assert.equal(c.runtime.event(b.root, { id: 'work', type: 'boundary', agent: b.agent, work: 'task' }).allow, true);
  const failure = JSON.parse(readFileSync(join(f.runtime, 'diagnostics.json'), 'utf8'));
  assert.equal(failure.version, 1);
  assert.ok(failure.count >= 2);
  assert.equal(typeof failure.code, 'string');
});

test('status reports failing diagnostics separately from a healthy registration', t => {
  const dir = privateTemp('hurryup-diagnostics-status ');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: dir, PI_CODING_AGENT_DIR: join(dir, 'pi'), HURRYUP_HOME: join(dir, 'state') };
  const options = { host: 'pi', scope: 'global', project: dir, activation: 'both', mode: 'finish', runtimeConfig: { mode: 'finish' } };
  const deps = { env, discovery: () => ({ host: 'pi', version: '0.84.4', available: true, checked: true, contract: contract('pi') }) };
  const installed = install(options, deps),
    runtime = join(env.HURRYUP_HOME, 'installations', installed.installationId, 'runtime');
  assert.equal(status(options, deps).diagnostics.observations, 'ok');
  const c = new Controller(JSON.parse(readFileSync(join(runtime, '..', 'installation.json'), 'utf8')));
  privateDirectory(runtime);
  mkdirSync(join(runtime, 'observations.jsonl'), { mode: 0o700 });
  c.receive('session', 'turn', 'List the files.');
  const s = status(options, deps);
  assert.equal(s.registered, true, 'the registration itself is healthy');
  assert.equal(s.diagnostics.observations, 'failing');
  assert.ok(
    s.actions.some(a => /Diagnostic observations could not be written .*Limits are still enforced/.test(a)),
    JSON.stringify(s.actions)
  );
  // A later successful write clears the failing state.
  rmSync(join(runtime, 'observations.jsonl'), { recursive: true });
  c.receive('session', 'turn-2', 'List the files again.');
  assert.equal(status(options, deps).diagnostics.observations, 'ok');
});
