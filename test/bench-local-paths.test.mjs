import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { command } from '../bench/process.mjs';
import path from 'node:path';
import { external, fingerprint, ignoredLocal } from '../bench/util.mjs';
import { executableIdentity } from '../bench/profile.mjs';
import { codeFingerprint } from './acceptance/fingerprint.mjs';
import zlib from 'node:zlib';
import { temporary, REPO, profile, fakeExecutable, FAKE_VERSIONS } from './bench-helpers.mjs';
import { BENCH_LOCAL_CLIS, benchLocalExecutable, insideBenchLocal, inspectHost } from '../bench/hosts.mjs';
import { createPlan } from '../bench/plan.mjs';
import { pinnedPackage } from './pinned-cli.mjs';
import { EXPECTED } from './acceptance/plan-run-fixture.mjs';
import { contract } from '../integrations/registry.mjs';
import { NPM_CLIS, BINARY_CLIS, CURRENT_CLI_PINS } from './acceptance/install-bench-clis.mjs';

function fakeRepo(root, ignore = '.bench-local/\nreferences/\n') {
  const repo = path.join(root, 'repo');
  for (const d of ['src', 'bench', 'test', 'docs', 'bin', 'integrations', 'installer', 'skills'])
    fs.mkdirSync(path.join(repo, d), { recursive: true });
  fs.writeFileSync(path.join(repo, '.gitignore'), ignore);
  fs.writeFileSync(path.join(repo, 'src', 'a.mjs'), 'export {};');
  fs.writeFileSync(path.join(repo, 'bin', 'cli.mjs'), 'export {};');
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({
      name: 'fixture-local-paths',
      version: '0.0.0',
      files: JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).files
    })
  );
  return repo;
}

test('bench paths may live under the ignored in-repo .bench-local folder only', t => {
  const repo = fakeRepo(temporary(t));
  assert.equal(external(path.join(repo, '.bench-local', 'state'), repo), path.join(repo, '.bench-local', 'state'));
  for (const refused of [
    repo,
    path.join(repo, '.bench-local'),
    path.join(repo, 'bench', 'x'),
    path.join(repo, 'references', 'x'),
    path.join(repo, '.bench-local', '..', 'src')
  ])
    assert.throws(() => external(refused, repo), { code: 'EXTERNAL_REQUIRED' });
  // Without an ignore rule, or with a later negation, the folder is part of the checkout and refused.
  for (const ignore of ['node_modules/\n', '.bench-local/\n!.bench-local/keep\n']) {
    const other = fakeRepo(path.join(repo, '..', 'v' + ignore.length), ignore);
    assert.equal(ignoredLocal(other, '.bench-local'), false);
    assert.throws(() => external(path.join(other, '.bench-local', 'x'), other), { code: 'EXTERNAL_REQUIRED' });
  }
  // Linked components are refused even inside the ignored folder.
  const outside = path.join(repo, '..', 'outside');
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(repo, '.bench-local'));
  fs.symlinkSync(outside, path.join(repo, '.bench-local', 'linked'));
  assert.throws(() => external(path.join(repo, '.bench-local', 'linked', 'x'), repo), { code: 'LINK_PATH' });
  const linkedRepo = fakeRepo(path.join(repo, '..', 'lr'));
  fs.symlinkSync(outside, path.join(linkedRepo, '.bench-local'));
  assert.throws(() => external(path.join(linkedRepo, '.bench-local', 'x'), linkedRepo), { code: 'LINK_PATH' });
});

test('acceptance fingerprints include the CLI wrapper and exclude its generated workspace link', t => {
  const repo = fakeRepo(temporary(t)),
    wrapper = path.join(repo, 'packages/hurry-up'),
    before = codeFingerprint(repo);
  fs.mkdirSync(wrapper, { recursive: true });
  fs.writeFileSync(path.join(wrapper, 'package.json'), '{"name":"hurry-up"}');
  const withWrapper = codeFingerprint(repo);
  assert.notEqual(withWrapper, before);
  fs.mkdirSync(path.join(wrapper, 'node_modules'));
  fs.symlinkSync(repo, path.join(wrapper, 'node_modules', 'product'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(codeFingerprint(repo), withWrapper);
});

test('files under .bench-local and references never change build fingerprints or package contents', async t => {
  const root = temporary(t),
    repo = fakeRepo(root),
    before = [fingerprint(repo), codeFingerprint(repo)];
  for (const dir of ['.bench-local', 'references']) {
    fs.mkdirSync(path.join(repo, dir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(repo, dir, 'nested', 'private.txt'), 'local-only material');
  }
  assert.deepEqual([fingerprint(repo), codeFingerprint(repo)], before);
  const out = path.join(root, 'pack');
  fs.mkdirSync(out);
  // Through the bench launcher, which runs the PATH pnpm itself, including the Windows pnpm.cmd shim.
  const r = await command('pnpm', ['pack', '--config.ignore-scripts=true', '--pack-destination', out], {
    cwd: repo,
    env: { ...process.env, COREPACK_ENABLE_NETWORK: '0', COREPACK_DEFAULT_TO_LATEST: '0' },
    wallMs: 60000
  });
  assert.equal(r.code, 0, `pnpm pack failed: ${r.stderr}`);
  const archive = fs.readdirSync(out).find(n => n.endsWith('.tgz'));
  const files = listTar(path.join(out, archive));
  assert.ok(files.includes('package/src/a.mjs'));
  assert.ok(!files.some(f => /(?:^|\/)(?:\.bench-local|references)(?:\/|$)/.test(f)), files.join(','));
  // The real package allowlist and acceptance fingerprint lists name neither folder.
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  assert.ok(!pkg.files.some(f => /bench-local|references/.test(f)));
});
function listTar(file) {
  const tar = zlib.gunzipSync(fs.readFileSync(file)),
    names = [];
  for (let o = 0; o + 512 <= tar.length;) {
    const h = tar.subarray(o, o + 512);
    if (h.every(b => b === 0)) break;
    const s = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const name = (s(345, 500) ? s(345, 500) + '/' : '') + s(0, 100),
      size = parseInt(s(124, 136).trim() || '0', 8);
    names.push(name);
    o += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

test('a relocated pnpm shim with a stale absolute target comment still has a stable identity', t => {
  const root = temporary(t),
    entry = path.join(root, 'cli.js'),
    shim = path.join(root, 'pi');
  fs.writeFileSync(entry, 'console.log(1)');
  fs.writeFileSync(shim, `#!/bin/sh\nexec node "$basedir/cli.js" "$@"\n# cmd-shim-target=${path.join(root, 'moved-away', 'cli.js')}\n`, {
    mode: 0o700
  });
  const a = executableIdentity(shim);
  assert.deepEqual(a.implementation, []);
  fs.writeFileSync(shim, `#!/bin/sh\nexec node "$basedir/cli.js" "$@"\n# cmd-shim-target=${entry}\n`, { mode: 0o700 });
  assert.equal(executableIdentity(shim).implementation[0].path, fs.realpathSync(entry));
});

test("bench CLIs come from the checkout's .bench-local copies, never from PATH", async t => {
  // The default copies are exactly where the installer script puts them.
  for (const host of ['codex', 'claude', 'opencode', 'pi']) assert.equal(BENCH_LOCAL_CLIS[host], `${host}/${NPM_CLIS[host].executable}`);
  assert.ok(Object.hasOwn(BINARY_CLIS.grok.versions, BENCH_LOCAL_CLIS.grok.replace('grok/grok-', '')));
  const root = temporary(t),
    repo = fakeRepo(root),
    cli = path.join(repo, '.bench-local', 'cli', 'codex', 'node_modules', '@openai', 'codex', 'bin');
  assert.equal(benchLocalExecutable('codex', repo), null);
  fs.mkdirSync(cli, { recursive: true });
  fs.copyFileSync(fakeExecutable(root), path.join(cli, 'codex.js'));
  assert.equal(benchLocalExecutable('codex', repo), path.join(cli, 'codex.js'));
  assert.equal(insideBenchLocal(path.join(cli, 'codex.js'), repo), true);
  // A copy elsewhere, or a link inside .bench-local to one, is not a .bench-local copy.
  fs.mkdirSync(path.join(root, 'global'));
  const outside = fakeExecutable(path.join(root, 'global'));
  fs.symlinkSync(outside, path.join(repo, '.bench-local', 'cli', 'linked'));
  for (const file of [outside, path.join(repo, '.bench-local', 'cli', 'linked'), path.join(repo, '.bench-local', 'missing')])
    assert.equal(insideBenchLocal(file, repo), false);
  // A codex on PATH is never picked up: without a configured executable the CLI is reported missing (this checkout's
  // .bench-local copy aside), with the path it is expected at.
  const original = process.env.PATH;
  process.env.PATH = path.dirname(outside) + path.delimiter + original;
  fs.copyFileSync(outside, path.join(path.dirname(outside), 'codex'));
  try {
    const r = await inspectHost('codex');
    assert.notEqual(r.executable?.path, path.join(path.dirname(outside), 'codex'));
    if (r.status === 'missing-executable')
      assert.equal(r.expected, path.join('.bench-local', 'cli', 'codex', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
  } finally {
    process.env.PATH = original;
  }
  // A live plan is blocked for a CLI outside .bench-local; a loopback fixture plan is not.
  const p = profile(root, outside),
    inventory = [await inspectHost('codex', p.hosts.codex)];
  const blockers = fixture =>
    createPlan({
      profile: p,
      profilePath: path.join(root, 'profile.json'),
      repo: REPO,
      inventory,
      hosts: 'codex',
      topologies: 'single',
      fixture
    }).sessions.flatMap(s => s.blockers);
  assert.ok(blockers(false).includes('cli-outside-bench-local'));
  assert.ok(!blockers(true).includes('cli-outside-bench-local'));
});

test('plan fixtures, fake launchers and the example profile agree with the checked bench pins', () => {
  const example = JSON.parse(fs.readFileSync(path.join(REPO, 'bench/profile.example.json'), 'utf8'));
  assert.deepEqual(EXPECTED, FAKE_VERSIONS);
  assert.deepEqual(Object.fromEntries(Object.entries(example.hosts).map(([host, spec]) => [host, spec.expectedVersion])), EXPECTED);
  for (const [copy, version] of Object.entries(CURRENT_CLI_PINS)) {
    const host = copy === 'opencode2' ? 'opencode' : copy;
    const versions = contract(host).versions;
    if (copy === 'grok') {
      assert.ok(versions.includes(version));
      assert.equal(BENCH_LOCAL_CLIS.grok, 'grok/grok-' + version);
      assert.ok(Object.values(BINARY_CLIS.grok.versions[version]).every(hash => /^[0-9a-f]{64}$/.test(hash)));
    } else {
      assert.equal(version, copy === 'opencode' ? versions.findLast(v => v.startsWith('1.')) : versions.at(-1));
      assert.equal(NPM_CLIS[copy].version, version);
      assert.deepEqual(Object.values(NPM_CLIS[copy].dependencies), [version]);
    }
  }
  for (const name of ['codex-0.147.0', 'codex-0.166.0', 'claude-2.1.316', 'opencode-1.19.4', 'opencode2-2.2.5', 'pi-0.84.4'])
    assert.equal(NPM_CLIS[name].version, name.split('-')[1]);
});

test('native loops find the exact package even when the default copy predates a pin change', t => {
  const base = temporary(t),
    name = '@earendil-works/pi-coding-agent';
  const install = (copy, version) => {
    const dir = path.join(base, copy, 'node_modules', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
    return dir;
  };
  const old = install('pi', '0.84.4');
  assert.equal(pinnedPackage('pi', '0.84.4', name, base), old);
  assert.equal(pinnedPackage('pi', '1.10.0', name, base), null);
  const current = install('pi-1.10.0', '1.10.0');
  assert.equal(pinnedPackage('pi', '1.10.0', name, base), current);
  install('pi-1.10.0', '1.5.0');
  assert.equal(pinnedPackage('pi', '1.10.0', name, base), null);
});
