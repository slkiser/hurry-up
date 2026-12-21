import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, unlinkSync, existsSync } from 'node:fs';
import path from 'node:path';
import { profile as benchProfile, temporary } from './bench-helpers.mjs';
import net from 'node:net';
import { validateProfile } from '../bench/profile.mjs';
import { environment, createWorkspace, cleanupWorkspace, recordPreparedLinks } from '../bench/workspace.mjs';

function setup(t) {
  const dir = temporary(t),
    repo = path.join(dir, 'repo'),
    profile = benchProfile(dir);
  mkdirSync(repo);
  profile.taskStore = path.join(dir, 'tasks');
  profile.hosts.codex.expectedVersion = 'fixture-only';
  Object.assign(profile.routes.approved, {
    baseURL: 'https://provider.example/v1',
    model: 'model',
    resolvedModel: 'model',
    modelsDev: { provider: 'example', model: 'model' },
    credential: { env: 'TEST_ACCESS_KEY' }
  });
  Object.assign(profile.limits, {
    requestsPerCell: 2,
    maxOutputTokens: 20,
    cellWallMs: 1000,
    matrixWallMs: 5000,
    streamWallMs: 1000,
    maxResponseBytes: 1024,
    maxRequestBytes: 1024
  });
  assert.equal(validateProfile(profile, repo), profile);
  return { dir, repo, profile };
}

test('ACC-safety: disposable environment does not inherit credentials, proxies or unrelated host config', t => {
  const { dir } = setup(t),
    env = environment(path.join(dir, 'workspace'), {
      PATH: process.env.PATH,
      UNRELATED_API_KEY: 'fixture-only',
      HTTPS_PROXY: 'https://proxy.example',
      CODEX_HOME: '/not-the-owned-home',
      NODE_OPTIONS: '--require=unrelated'
    });
  for (const key of ['UNRELATED_API_KEY', 'HTTPS_PROXY', 'NODE_OPTIONS']) assert.equal(env[key], undefined);
  for (const key of [
    'HOME',
    'USERPROFILE',
    'XDG_CONFIG_HOME',
    'XDG_CACHE_HOME',
    'APPDATA',
    'LOCALAPPDATA',
    'TMP',
    'TEMP',
    'TMPDIR',
    'CODEX_HOME',
    'HURRYUP_HOME'
  ])
    assert.ok(env[key].startsWith(path.join(dir, 'workspace') + path.sep), key);
});
for (const mutation of [
  'literal-credential',
  'resolver-command',
  'url-credential',
  'url-query',
  'remote-http',
  'unexpected-protocol',
  'unknown-route',
  'inside-repository',
  'unacknowledged-isolation'
])
  test(`ACC-safety: profile refuses ${mutation}`, t => {
    const { profile, repo } = setup(t),
      route = profile.routes.approved;
    if (mutation === 'literal-credential') route.credential = { value: 'fixture-only' };
    if (mutation === 'resolver-command') route.credential = { command: 'echo fixture-only' };
    if (mutation === 'url-credential') route.baseURL = 'https://user:fixture-only@provider.example';
    if (mutation === 'url-query') route.baseURL = 'https://provider.example?key=fixture-only';
    if (mutation === 'remote-http') route.baseURL = 'http://provider.example';
    if (mutation === 'unexpected-protocol') route.protocol = 'guess-any-dialect';
    if (mutation === 'unknown-route') profile.hosts.codex.route = 'unapproved';
    if (mutation === 'inside-repository') profile.stateDirectory = path.join(repo, 'state');
    if (mutation === 'unacknowledged-isolation') delete profile.isolation.acknowledgeUnconfined;
    assert.throws(() => validateProfile(profile, repo));
  });
for (const mapping of [{}, { provider: 'example' }, { model: 'model' }])
  test(`ACC-safety: explicit models.dev mapping requires provider and model: ${Object.keys(mapping).join(',') || 'empty'}`, t => {
    const { profile, repo } = setup(t);
    profile.routes.approved.modelsDev = mapping;
    assert.throws(() => validateProfile(profile, repo));
  });
test('ACC-safety: cleanup refuses a substituted link and preserves its external target', async t => {
  const { dir, profile } = setup(t),
    workspace = createWorkspace(profile.stateDirectory, 'acceptance-link');
  t.after(() => rmSync(workspace.root, { recursive: true, force: true }));
  const outside = path.join(dir, 'outside');
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'keep'), 'unchanged');
  const link = path.join(workspace.root, 'substituted');
  symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(cleanupWorkspace(workspace.recordPath, { forceCurrent: true }));
  assert.equal(readFileSync(path.join(outside, 'keep'), 'utf8'), 'unchanged');
  assert.equal(existsSync(workspace.root), true);
  unlinkSync(link);
  const result = await cleanupWorkspace(workspace.recordPath, { forceCurrent: true });
  assert.equal(result.removed, true);
});
test('ACC-safety: recorded native scratch links are unlinked without traversing external targets', async t => {
  const { dir, profile } = setup(t),
    workspace = createWorkspace(profile.stateDirectory, 'acceptance-native-links');
  t.after(() => rmSync(workspace.root, { recursive: true, force: true }));
  const outside = path.join(dir, 'native-tool-target');
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'keep'), 'untouched');
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(outside, path.join(workspace.root, 'prepared-tool'), kind);
  recordPreparedLinks(workspace);
  for (const folder of ['arg0', 'arg0-macos']) {
    const scratch = path.join(workspace.env.CODEX_HOME, 'tmp', folder, 'codex-arg0owned');
    mkdirSync(scratch, { recursive: true });
    symlinkSync(outside, path.join(scratch, 'apply_patch'), kind);
    recordPreparedLinks(workspace, { codexScratchOnly: true });
  }
  const result = await cleanupWorkspace(workspace.recordPath, { forceCurrent: true });
  assert.equal(result.removed, true);
  assert.equal(readFileSync(path.join(outside, 'keep'), 'utf8'), 'untouched');
});
for (const scenario of ['changed-target', 'unapproved-native-target'])
  test(`ACC-safety: native link cleanup rejects ${scenario} without touching either target`, async t => {
    const { dir, profile } = setup(t),
      workspace = createWorkspace(profile.stateDirectory, 'acceptance-link-' + scenario);
    t.after(() => rmSync(workspace.root, { recursive: true, force: true }));
    const first = path.join(dir, 'first'),
      second = path.join(dir, 'second');
    for (const target of [first, second]) {
      mkdirSync(target);
      writeFileSync(path.join(target, 'keep'), 'untouched');
    }
    const kind = process.platform === 'win32' ? 'junction' : 'dir',
      prepared = path.join(workspace.root, 'prepared-tool');
    symlinkSync(first, prepared, kind);
    recordPreparedLinks(workspace);
    if (scenario === 'changed-target') {
      unlinkSync(prepared);
      symlinkSync(second, prepared, kind);
    } else {
      const scratch = path.join(workspace.env.CODEX_HOME, 'tmp', 'arg0', 'codex-arg0owned');
      mkdirSync(scratch, { recursive: true });
      symlinkSync(second, path.join(scratch, 'apply_patch'), kind);
      recordPreparedLinks(workspace, { codexScratchOnly: true });
    }
    await assert.rejects(cleanupWorkspace(workspace.recordPath, { forceCurrent: true }), { code: 'WORKSPACE_LINK' });
    for (const target of [first, second]) assert.equal(readFileSync(path.join(target, 'keep'), 'utf8'), 'untouched');
    assert.equal(existsSync(workspace.root), true);
  });

test('ACC-safety: cleanup leaves an unrelated listener alive and verifies owned root removal', async t => {
  const { profile } = setup(t),
    workspace = createWorkspace(profile.stateDirectory, 'acceptance-listener');
  t.after(() => rmSync(workspace.root, { recursive: true, force: true }));
  const server = net.createServer(socket => socket.end('alive'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const result = await cleanupWorkspace(workspace.recordPath, { forceCurrent: true });
  assert.equal(result.removed, true);
  assert.equal(existsSync(workspace.root), false);
  const response = await new Promise((resolve, reject) => {
    const socket = net.connect(server.address().port, '127.0.0.1');
    socket.setTimeout(1000, () => {
      socket.destroy();
      reject(new Error('Unrelated listener stopped'));
    });
    socket.on('data', data => resolve(data.toString()));
    socket.on('error', reject);
  });
  assert.equal(response, 'alive');
});
