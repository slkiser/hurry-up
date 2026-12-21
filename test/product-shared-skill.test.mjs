import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { install, uninstall, status } from '../installer/lifecycle.mjs';
import { contract } from '../integrations/registry.mjs';
import { privateTemp } from './private-temp.mjs';

// Codex and Antigravity project installs share .agents/skills in the project.
function home(t) {
  const dir = privateTemp('hurryup-shared-skill-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, 'work');
  mkdirSync(work);
  const env = { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, HURRYUP_HOME: join(dir, 'state') };
  const deps = {
    env,
    discovery: host => ({
      host,
      version: contract(host).versions[0],
      available: true,
      checked: true,
      contract: contract(host)
    })
  };
  const installation = host => ({
    host,
    scope: 'project',
    project: work,
    activation: 'both',
    mode: 'finish',
    runtimeConfig: { mode: 'finish' }
  });
  return { skill: join(work, '.agents', 'skills', 'hurry-up', 'SKILL.md'), deps, a: installation('codex'), b: installation('antigravity') };
}
const missing = s => s.actions.some(a => /hurry-up skill .* missing/.test(a));

test('removing the installation that created a shared skill hands it to the installation still using it; the last one removes it', t => {
  const h = home(t);
  install(h.a, h.deps);
  install(h.b, h.deps);
  const content = readFileSync(h.skill, 'utf8');
  assert.equal(uninstall(h.a, h.deps).registered, false);
  assert.equal(existsSync(h.skill), true, 'the other installation still uses it');
  assert.equal(readFileSync(h.skill, 'utf8'), content);
  const b = status(h.b, h.deps);
  assert.equal(b.registered, true);
  assert.equal(missing(b), false);
  assert.deepEqual(b.conflicts, []);
  assert.equal(uninstall(h.b, h.deps).registered, false);
  assert.equal(existsSync(h.skill), false, 'the last installation using it removed it');
  assert.equal(existsSync(join(h.skill, '..')), false, 'and the folder created for it');
});

test('removing the installation that only shared the skill leaves it for its owner', t => {
  const h = home(t);
  install(h.a, h.deps);
  install(h.b, h.deps);
  uninstall(h.b, h.deps);
  assert.equal(existsSync(h.skill), true);
  assert.deepEqual(status(h.a, h.deps).conflicts, []);
  uninstall(h.a, h.deps);
  assert.equal(existsSync(h.skill), false);
});

test('an interrupted removal that already handed the skill over finishes without losing it', t => {
  const h = home(t);
  install(h.a, h.deps);
  install(h.b, h.deps);
  for (const stop of ['journal', 'handed']) {
    assert.throws(
      () =>
        uninstall(h.a, {
          ...h.deps,
          checkpoint: name => {
            if (name === stop) throw Object.assign(new Error('interrupted'), { code: 'interrupted' });
          }
        }),
      /interrupted/
    );
    assert.equal(existsSync(h.skill), true);
  }
  assert.equal(uninstall(h.a, h.deps).registered, false);
  assert.equal(existsSync(h.skill), true);
  assert.deepEqual(status(h.b, h.deps).conflicts, []);
  uninstall(h.b, h.deps);
  assert.equal(existsSync(h.skill), false);
});
