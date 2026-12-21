import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Controller } from '../integrations/common.mjs';
import { contract } from '../integrations/registry.mjs';
import { install, status, uninstall } from '../installer/lifecycle.mjs';
import { Runtime } from '../src/runtime.mjs';
import { Store } from '../src/store.mjs';
import { hash } from '../src/value.mjs';
import { privateTemp } from './private-temp.mjs';

const SECRET = 'PRIVATE-PROMPT-TEXT refactor the billing module';
const files = dir =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile())
    .map(e => join(e.parentPath ?? e.path, e.name));
const everything = dir =>
  files(dir)
    .map(p => readFileSync(p, 'utf8'))
    .join('\n');

test('an inactive prompt is stored only as its hash; redelivery and root conflicts still validate', t => {
  const dir = privateTemp('hurryup-retention ');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = new Runtime({ store: new Store(join(dir, 'store')), now: () => ({ wall: 1, mono: 1, boot: 'b' }) }),
    root = { host: 'x', turn: 't', agent: 'root' };
  const receipt = runtime.prepare(root, SECRET, { capabilities: { steer: true } });
  assert.equal(receipt.state, null);
  assert.equal(receipt.request, null);
  assert.equal(receipt.promptHash, hash(SECRET));
  assert.equal(everything(dir).includes('PRIVATE-PROMPT-TEXT'), false, 'no inactive prompt text on disk');
  assert.equal(runtime.prepare(root, SECRET, { capabilities: { steer: true } }).promptHash, hash(SECRET), 'redelivery validates by hash');
  assert.throws(
    () => runtime.prepare(root, 'something else', { capabilities: { steer: true } }),
    e => e.code === 'root-conflict'
  );
  assert.equal(
    runtime.event(root, { id: 'e', type: 'boundary', agent: 'root', work: 'task' }).allow,
    true,
    'an inactive receipt still admits work'
  );
  // An active request keeps its text: its limit is grounded in it.
  const active = { host: 'x', turn: 't2', agent: 'root' },
    text = `HURRY UP 5m`;
  assert.equal(runtime.prepare(active, text, { capabilities: { steer: true } }).request, text);
  assert.equal(runtime.prepare(active, text, { capabilities: { steer: true } }).request, text, 'an active redelivery still validates');
});

test('Controller capture never stores an inactive prompt', t => {
  const dir = privateTemp('hurryup-retention-adapter ');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const c = new Controller({
    version: 1,
    installationId: 'r',
    host: 'pi',
    payloadHash: 'b',
    directory: dir,
    runtimeDirectory: join(dir, 'runtime'),
    activation: 'both',
    config: {},
    capabilities: contract('pi').capabilities
  });
  const binding = c.receive('root', '1', SECRET);
  assert.ok(c.lookup('root', '1'), 'the prompt was captured');
  assert.equal(c.runtime.receipt(binding.root).state, null);
  assert.equal(everything(dir).includes('PRIVATE-PROMPT-TEXT'), false);
});

test("uninstall --purge removes the installation's local records; without it they are kept and said so", t => {
  const dir = privateTemp('hurryup-purge ');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: dir, PI_CODING_AGENT_DIR: join(dir, 'pi'), HURRYUP_HOME: join(dir, 'state') };
  const options = { host: 'pi', scope: 'global', project: dir, activation: 'both', mode: 'finish', runtimeConfig: { mode: 'finish' } };
  const deps = { env, discovery: () => ({ host: 'pi', version: '0.84.4', available: true, checked: true, contract: contract('pi') }) };
  const directory = join(env.HURRYUP_HOME, 'installations', install(options, deps).installationId);
  const c = new Controller(JSON.parse(readFileSync(join(directory, 'installation.json'), 'utf8')));
  const b = c.receive('session', 'turn', `HURRY UP 5m`);
  c.finish(b, 'done');
  const kept = uninstall(options, deps);
  assert.equal(kept.purged, false);
  assert.match(kept.actions[0], /add --purge to remove them/);
  assert.ok(existsSync(join(directory, 'runtime', 'turns')));
  // Purge after an earlier plain uninstall.
  const purged = uninstall({ ...options, purge: true }, deps);
  assert.equal(purged.purged, true);
  assert.equal(existsSync(directory), false);
  assert.ok(existsSync(join(env.HURRYUP_HOME, 'payloads')), 'shared payloads stay');
  // Purge in the same uninstall; refused while a request may still be running.
  install(options, deps);
  const again = new Controller(JSON.parse(readFileSync(join(directory, 'installation.json'), 'utf8')));
  const running = again.receive('session', 'turn-2', 'HURRY UP 5m\nKeep going.');
  assert.throws(
    () => uninstall({ ...options, purge: true }, deps),
    e => e.code === 'active'
  );
  again.finish(running, 'done');
  assert.equal(uninstall({ ...options, purge: true }, deps).purged, true);
  assert.equal(existsSync(directory), false);
  assert.equal(status(options, deps).registered, false);
});
