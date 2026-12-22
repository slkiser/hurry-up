import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { install, status, uninstall } from '../installer/lifecycle.mjs';
import { installerHome } from './product-install.mjs';

const names = ['hurry-up', 'persist'];
const source = name => readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), 'utf8');
const fixture = (t, host = 'claude') => installerHome(t, host, 'hurryup-skills-');

test('both skills require explicit intent and exclude incidental mentions', () => {
  const skills = readdirSync(new URL('../skills/', import.meta.url)).filter(name =>
    existsSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url))
  );
  assert.deepEqual(skills.sort(), names);
  for (const name of names) {
    const [, yaml] = source(name).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
    const { name: declared, description, metadata } = parse(yaml);
    assert.equal(declared, name);
    assert.equal(typeof description, 'string');
    assert.notEqual(metadata?.internal, true);
    assert.match(description, /explicit/i);
    for (const shortcut of ['/', '$', '/skill:']) assert.ok(description.includes(shortcut + name));
    assert.match(description, name === 'persist' ? /after.*goal.*met/i : /deadline.*cap/i);
    assert.match(description, name === 'persist' ? /ignore.*persist data to disk/i : /ignore.*casual.*hurry up/i);
    for (const phrase of ['unnamed limits', 'quotes', 'examples', 'explanations', 'negations', 'pasted text'])
      assert.ok(description.includes(phrase), phrase);
  }
});

test('each skill explains how to arm time, spend or both and check the current request', () => {
  for (const name of names) {
    const raw = source(name);
    const timed = name === 'persist' ? '--persist 10m' : '--cap 10m';
    const spend = name === 'persist' ? '--persist --spend 2' : '--spend 2';
    for (const command of [`arm ${timed}`, `arm ${spend}`, `arm ${timed} --spend 2`, 'clock', 'status --current'])
      assert.ok(raw.includes(`\`hurry-up ${command}\``), command);
    assert.ok(raw.includes('node ~/.hurry-up/bin/hurry-up.mjs'));
    assert.match(raw, /before .*work or delegation/i);
    assert.match(raw, /never arm twice/i);
    assert.match(raw, /unconfirmed.*stop/i);
  }
});

test('clock targets measure the entire interval from message receipt even when arming later', () => {
  for (const name of names) {
    const raw = source(name);
    assert.match(raw, /message receipt/i);
    assert.match(raw, /15:50.*16:00.*15:51.*10m/);
    assert.match(raw, /ask.*receipt time/i);
    assert.doesNotMatch(raw, /remaining duration using the current local time/);
  }
});

test('install writes both bundled skills and uninstall removes them with the hooks', t => {
  const { options, deps } = fixture(t);
  const root = deps.env.CLAUDE_CONFIG_DIR;
  const files = names.map(name => join(root, 'skills', name, 'SKILL.md'));
  assert.equal(install({ ...options, dryRun: true }, deps).registered, false);
  const installed = install(options, deps);
  assert.equal(installed.registered, true);
  assert.deepEqual(installed.conflicts, []);
  for (const [index, path] of files.entries()) {
    assert.ok(installed.paths.includes(path));
    assert.equal(readFileSync(path, 'utf8'), source(names[index]));
  }
  assert.equal(install(options, deps).outcome, 'unchanged');
  assert.equal(status(options, deps).skillsVerified, true);
  assert.equal(uninstall(options, deps).registered, false);
  for (const path of files) assert.equal(existsSync(path), false);
  const settings = join(root, 'settings.json');
  assert.equal(existsSync(settings) && /entry\.mjs/.test(readFileSync(settings, 'utf8')), false);
});

for (const content of ['mine', source('hurry-up')])
  test(`a ${content === 'mine' ? 'different' : 'matching'} user skill is refused before writing hooks`, t => {
    const { options, deps } = fixture(t);
    const root = deps.env.CLAUDE_CONFIG_DIR;
    const path = join(root, 'skills', 'hurry-up', 'SKILL.md');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    for (const dryRun of [true, false])
      assert.throws(
        () => install({ ...options, dryRun }, deps),
        e => e.code === 'conflict' && e.message.includes(path) && /already exists/.test(e.message)
      );
    assert.equal(existsSync(join(root, 'settings.json')), false);
    assert.equal(readFileSync(path, 'utf8'), content);
  });

test('a replacement file with identical bytes is never removed as an owned skill', t => {
  const { options, deps } = fixture(t);
  install(options, deps);
  const path = join(deps.env.CLAUDE_CONFIG_DIR, 'skills', 'persist', 'SKILL.md');
  renameSync(path, path + '.original');
  writeFileSync(path, source('persist'));
  assert.equal(status(options, deps).skillsVerified, false);
  assert.equal(uninstall(options, deps).registered, false);
  assert.equal(readFileSync(path, 'utf8'), source('persist'));
});

test('a shared skill that changes or disappears is reported and does not block removing the sharing profile', t => {
  const { options, deps } = fixture(t, 'codex');
  const peer = { ...options, hostHome: join(options.project, 'peer') };
  install(options, deps);
  assert.equal(install(peer, deps).registered, true);
  const path = join(options.project, '.agents', 'skills', 'hurry-up', 'SKILL.md');
  writeFileSync(path, 'edited');
  const changed = status(peer, deps);
  assert.deepEqual(changed.conflicts, []);
  assert.equal(changed.skillsVerified, false);
  assert.ok(changed.actions.some(a => a.includes(path) && /changed/.test(a)));
  rmSync(path);
  assert.ok(status(peer, deps).actions.some(a => a.includes(path) && /missing/.test(a)));
  assert.equal(uninstall(peer, deps).registered, false);
});

test('an owned file other than the skill keeps the strict protection', t => {
  const f = fixture(t, 'pi');
  const plugin = join(f.deps.env.PI_CODING_AGENT_DIR, 'extensions', 'hurry-up.js');
  const preview = install({ ...f.options, dryRun: true }, f.deps);
  assert.ok(preview.paths.includes(plugin));
  mkdirSync(dirname(plugin), { recursive: true });
  writeFileSync(plugin, 'placeholder');
  assert.throws(() => install(f.options, f.deps), /already exists/);
  assert.equal(readFileSync(plugin, 'utf8'), 'placeholder');
});
