import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { main } from '../bench/native.mjs';
import { copyDependencyTree, hydrateDependencies, unpackArchive } from '../bench/package.mjs';
import { fingerprint, hash } from '../bench/util.mjs';
import { temporary, profile, fakeExecutable, fakeAllHosts, tar, REPO } from './bench-helpers.mjs';

const identity = s => [s.dev, s.ino, s.birthtimeMs, s.mode];
function fixtureArchive(root, file) {
  const dep = path.join(root, 'dependency.tgz'),
    sentinel = path.join(root, 'must-not-run');
  fs.writeFileSync(
    dep,
    tar([
      [
        'package/package.json',
        JSON.stringify({
          name: 'fixture-dependency',
          version: '1.0.0',
          main: 'index.cjs',
          bin: { 'fixture-bin': 'cli.cjs' },
          scripts: { postinstall: `node -e ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(sentinel)},'bad')`)}` }
        })
      ],
      ['package/index.cjs', 'module.exports = 42;'],
      ['package/cli.cjs', '#!/usr/bin/env node\nconsole.log("fixture");']
    ])
  );
  fs.writeFileSync(
    file,
    tar([
      [
        'package/package.json',
        JSON.stringify({
          name: '@fixture/product',
          version: '0.0.0',
          type: 'module',
          dependencies: { 'fixture-dependency': 'file:' + dep }
        })
      ],
      ['package/bin/hurry-up.mjs', 'export {};'],
      ['package/installer/cli.mjs', 'export {};'],
      ['package/bench/native.mjs', 'export {};']
    ])
  );
  return sentinel;
}

test('public tasks prepare uses real offline pnpm installation, preserves incomplete links and produces usable receipt and plan', async t => {
  const root = temporary(t),
    p = fakeAllHosts(root, profile(root, fakeExecutable(root))),
    sentinel = fixtureArchive(root, p.archive);
  let requests = 0;
  const upstream = http.createServer((req, res) => {
    requests++;
    res.writeHead(500);
    res.end();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(r => upstream.close(r)));
  p.routes.approved.baseURL = `http://127.0.0.1:${upstream.address().port}/v1`;
  const store = path.join(p.taskStore, 'packages', hash(fs.readFileSync(p.archive))),
    incomplete = path.join(store, 'dependencies');
  fs.mkdirSync(incomplete, { recursive: true });
  const outside = path.join(root, 'unrelated');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'preserve'), 'unchanged');
  const oldLink = path.join(incomplete, 'old-pnpm-link');
  fs.symlinkSync(outside, oldLink, process.platform === 'win32' ? 'junction' : 'dir');
  const oldIdentity = identity(fs.lstatSync(oldLink)),
    oldText = fs.readlinkSync(oldLink),
    oldDirectory = identity(fs.lstatSync(incomplete));
  const file = path.join(root, 'profile.json'),
    planFile = path.join(root, 'plan.json');
  fs.writeFileSync(file, JSON.stringify(p));
  const output = [],
    io = { repo: REPO, stdout: s => output.push(s), stderr: () => {} };
  const savedAgent = process.env.npm_config_user_agent,
    savedKey = process.env.BENCH_TEST_UPSTREAM_KEY;
  process.env.npm_config_user_agent = 'pnpm/11.18.0';
  process.env.BENCH_TEST_UPSTREAM_KEY = 'fixture-only';
  t.after(() => {
    for (const [key, value] of [
      ['npm_config_user_agent', savedAgent],
      ['BENCH_TEST_UPSTREAM_KEY', savedKey]
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  assert.equal(await main(['tasks', 'prepare', '--profile', file, '--tasks', 'lightweight', '--json'], io), 0);
  const receipt = JSON.parse(fs.readFileSync(path.join(store, 'prepared.json')));
  assert.equal(receipt.dependencyHash, fingerprint(store, ['dependencies']));
  const preserved = path.join(store, receipt.preservedIncomplete);
  assert.deepEqual(identity(fs.lstatSync(preserved)), oldDirectory);
  assert.deepEqual(identity(fs.lstatSync(path.join(preserved, 'old-pnpm-link'))), oldIdentity);
  assert.equal(fs.readlinkSync(path.join(preserved, 'old-pnpm-link')), oldText);
  assert.equal(fs.readFileSync(path.join(outside, 'preserve'), 'utf8'), 'unchanged');
  assert.equal(fs.existsSync(sentinel), false);
  assert.ok(fs.readdirSync(path.join(p.taskStore, 'package-store')).length > 0);
  const lightweight = JSON.parse(fs.readFileSync(path.join(p.taskStore, 'lightweight', 'prepared.json')));
  assert.equal(lightweight.validated, true);
  assert.equal(lightweight.reference.passed, true);
  assert.equal(lightweight.baseline.passed, false);
  const unpacked = path.join(root, 'hydrate');
  unpackArchive(p.archive, unpacked);
  hydrateDependencies(p, unpacked);
  assert.equal(createRequire(path.join(unpacked, 'package.json'))('fixture-dependency'), 42);
  assert.equal(await main(['doctor', '--profile', file, '--json'], io), 0);
  assert.equal(JSON.parse(output.at(-1)).profileReady, true);
  assert.equal(
    await main(['plan', '--profile', file, '--hosts', 'codex', '--topologies', 'single', '--output', planFile, '--fixture', '--json'], io),
    0
  );
  const plan = JSON.parse(fs.readFileSync(planFile));
  assert.ok(plan.sessions.length > 0);
  assert.ok(plan.sessions.every(s => s.blockers.length === 0));
  assert.deepEqual(plan.dependencies, receipt);
  assert.equal(await main(['tasks', 'prepare', '--profile', file, '--tasks', 'lightweight', '--json'], io), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(store, 'prepared.json'))), receipt);
  assert.equal(requests, 0);
  const installedFile = path.join(store, 'dependencies', 'fixture-dependency', 'index.cjs');
  fs.unlinkSync(installedFile);
  fs.symlinkSync(path.join(outside, 'preserve'), installedFile);
  await assert.rejects(main(['tasks', 'prepare', '--profile', file, '--tasks', 'lightweight', '--json'], io), { code: 'BUILD_LINK' });
  assert.equal(fs.readFileSync(path.join(outside, 'preserve'), 'utf8'), 'unchanged');
});

test('dependency copy refuses existing and substituted links rather than dereferencing them', t => {
  const root = temporary(t),
    outside = path.join(root, 'outside'),
    source = path.join(root, 'source'),
    destination = path.join(root, 'copy');
  fs.writeFileSync(outside, 'must not copy');
  fs.symlinkSync(outside, source);
  assert.throws(() => copyDependencyTree(source, destination), { code: 'LINK_PATH' });
  assert.equal(fs.existsSync(destination), false);
  fs.unlinkSync(source);
  fs.writeFileSync(source, 'original');
  const open = fs.openSync;
  fs.openSync = function (file, ...args) {
    if (file === source) {
      fs.unlinkSync(source);
      fs.symlinkSync(outside, source);
    }
    return open.call(this, file, ...args);
  };
  try {
    assert.throws(() => copyDependencyTree(source, destination));
  } finally {
    fs.openSync = open;
  }
  assert.equal(fs.existsSync(destination), false);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'must not copy');
});
