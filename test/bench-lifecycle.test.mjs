import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { launch, alive, terminate } from '../bench/process.mjs';
import { createWorkspace, cleanupWorkspace, environment } from '../bench/workspace.mjs';
import { unpackArchive } from '../bench/package.mjs';
import { redact, assess, correlateProduct } from '../bench/evidence.mjs';
import { prepareLightweight, evaluateLightweight } from '../bench/tasks.mjs';
import { temporary, tar } from './bench-helpers.mjs';

test('bench isolated environment does not inherit secrets, proxies or global config', t => {
  const root = temporary(t),
    env = environment(root, {
      PATH: process.env.PATH,
      HOME: '/everyday',
      SECRET: 'secret',
      HTTPS_PROXY: 'secret',
      ANTHROPIC_API_KEY: 'secret',
      OPENAI_API_KEY: 'secret',
      NODE_OPTIONS: '--require secret'
    });
  assert.equal(env.SECRET, undefined);
  assert.equal(env.HTTPS_PROXY, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  for (const key of [
    'HOME',
    'USERPROFILE',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_CACHE_HOME',
    'APPDATA',
    'LOCALAPPDATA',
    'TMP',
    'TEMP',
    'TMPDIR',
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    'PI_CODING_AGENT_DIR',
    'HURRYUP_HOME'
  ])
    assert.ok(env[key].startsWith(root));
});
test('bench cleanup proves ownership and removes only its workspace', async t => {
  const root = temporary(t),
    cell = createWorkspace(root, 'owned-test');
  t.after(() => fs.rmSync(cell.root, { recursive: true, force: true }));
  const unrelated = path.join(root, 'unrelated');
  fs.writeFileSync(unrelated, 'preserve');
  await assert.rejects(cleanupWorkspace(cell.recordPath), { code: 'RUN_ACTIVE' });
  const result = await cleanupWorkspace(cell.recordPath, { forceCurrent: true });
  assert.equal(result.removed, true);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'preserve');
  assert.equal((await cleanupWorkspace(cell.recordPath)).removed, true);
});
test('bench cleanup rejects substituted links and ownership markers', async t => {
  const root = temporary(t),
    cell = createWorkspace(root, 'link-test');
  t.after(() => fs.rmSync(cell.root, { recursive: true, force: true }));
  fs.symlinkSync(root, path.join(cell.root, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(cleanupWorkspace(cell.recordPath, { forceCurrent: true }), { code: 'WORKSPACE_LINK' });
  fs.unlinkSync(path.join(cell.root, 'outside'));
  fs.writeFileSync(path.join(cell.root, '.owner'), 'not-owned');
  await assert.rejects(cleanupWorkspace(cell.recordPath, { forceCurrent: true }), { code: 'OWNER_CHANGED' });
});
test('bench independent watchdog terminates only its owned process, sentinel survives', async t => {
  const root = temporary(t),
    env = environment(root);
  const sentinel = launch(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd: root, env, wallMs: 10000 });
  const stopped = launch(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd: root, env, wallMs: 200 });
  const r = await stopped.result;
  assert.equal(r.watchdog, true);
  assert.equal(alive(sentinel.record), true);
  await sentinel.stop();
  await sentinel.result;
  const e = assess({ arm: 'product', topology: 'single', mode: 'immediate', timeMs: 100 }, { processResult: r });
  assert.equal(e.enforcement, 'failed');
});
test('bench recovery refuses a reused live PID identity', async _t => {
  await assert.rejects(terminate({ pid: process.pid, identity: 'not-the-owner', group: false }), { code: 'PROCESS_REUSED' });
});
test('bench archive extraction rejects traversal, links, duplicate paths and missing entries', t => {
  const root = temporary(t);
  for (const [i, files] of [
    [['package/../escape', 'bad']],
    [['package/link', 'outside', '2']],
    [
      ['package/a', 'x'],
      ['package/a', 'x']
    ],
    [['package/a', 'x']]
  ].entries()) {
    const archive = path.join(root, `${i}.tgz`);
    fs.writeFileSync(archive, tar(files));
    assert.throws(() => unpackArchive(archive, path.join(root, String(i))));
  }
});
test('bench smoke baseline/reference checks and objective partial outcomes run before timing', async t => {
  const root = temporary(t),
    env = environment(path.join(root, 'env'));
  const prepared = await prepareLightweight(path.join(root, 'trusted'), env);
  assert.equal(prepared.baseline.passed, false);
  assert.equal(prepared.reference.passed, true);
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'ranges.mjs'), 'export function mergeRanges(x){return x;}');
  const result = await evaluateLightweight(work, path.join(root, 'trusted'), env);
  assert.equal(result.passed, false);
  assert.ok(result.pass > 0);
  assert.equal(result.total, 6);
});
test('bench redaction removes values, private paths, endpoints and raw transcripts', () => {
  const value = redact(
    {
      stdout: 'raw secret',
      path: '/Users/alice/private/config',
      note: 'Bearer abc123 https://private.invalid/v1',
      token: 'never',
      hash: 'safe'
    },
    { secrets: ['abc123'] }
  );
  assert.ok(!JSON.stringify(value).includes('alice'));
  assert.ok(!JSON.stringify(value).includes('private.invalid'));
  assert.equal(value.stdout, undefined);
  assert.equal(value.token, undefined);
});
test('bench product handoff alone is not model-visible delivery', () => {
  const session = { host: 'pi', constraint: 'time', timeMs: 1000 };
  const common = {
    version: 1,
    source: 'product',
    installationId: 'i',
    payloadHash: 'p',
    host: 'pi',
    hostVersion: 'v',
    root: 'r',
    participant: 'root'
  };
  const records = [
    { ...common, kind: 'capture', at: 0, receivedAt: 0 },
    { ...common, kind: 'boundary', at: 1001, eventId: 'one' },
    { ...common, kind: 'steer', at: 1002, effectId: 'e', status: 'accepted', textHash: 'text' }
  ];
  assert.equal(
    correlateProduct(records, [], session, { installationId: 'i', payloadHash: 'p', hostVersion: 'v' }).filter(e => e.kind === 'delivery')
      .length,
    0
  );
  const request = { kind: 'request', at: 1003, requestId: 1, messageFingerprints: [{ hash: 'text' }] },
    deliveries = traffic =>
      correlateProduct(records, traffic, session, { installationId: 'i', payloadHash: 'p', hostVersion: 'v' }).filter(
        e => e.kind === 'delivery'
      ).length;
  assert.equal(deliveries([request]), 0, 'a request without a 200 response (a failed attempt) delivers nothing');
  assert.equal(deliveries([request, { kind: 'response', at: 1004, requestId: 1, status: 200 }]), 1);
});

test('a failed packaged lifecycle step keeps its step and the installer bounded code, never its message', async t => {
  // Live: Codex single reported only INSTALLER_FAILED; the failing step was the post-run uninstall refusing an active root.
  const { lifecycle } = await import('../bench/package.mjs'),
    root = temporary(t),
    bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const reply = code =>
    fs.writeFileSync(
      path.join(bin, 'hurry-up.mjs'),
      `console.log(JSON.stringify({ok:false,error:{code:${JSON.stringify(code)},message:'private /path detail'}}));process.exitCode=4;`
    );
  const session = { host: 'codex', activation: 'automatic', mode: 'finish' },
    env = { PATH: process.env.PATH, HOME: root };
  reply('active');
  await assert.rejects(
    () => lifecycle(root, 'uninstall', session, env, root),
    e =>
      e.code === 'INSTALLER_FAILED' &&
      e.detail.step === 'uninstall' &&
      e.detail.code === 'active' &&
      !JSON.stringify(e.detail).includes('private')
  );
  reply('Not a code /secret');
  await assert.rejects(
    () => lifecycle(root, 'install', session, env, root),
    e => e.code === 'INSTALLER_FAILED' && e.detail.step === 'install' && e.detail.code === 'UNKNOWN'
  );
});
