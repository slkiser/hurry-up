import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { environment, packageManagerEnv } from '../bench/workspace.mjs';
import { installArchive } from '../bench/package.mjs';
import { temporary, fakeArchive } from './bench-helpers.mjs';

test('supervisor package-manager env reuses the local Corepack cache and fails closed without changing the redirected env', t => {
  const env = { HOME: '/redirected/home', PATH: '/bin' },
    closed = { COREPACK_ENABLE_NETWORK: '0', COREPACK_ENABLE_DOWNLOAD_PROMPT: '0', COREPACK_ENABLE_AUTO_PIN: '0' };
  assert.deepEqual(packageManagerEnv(env, { COREPACK_HOME: '/explicit', HOME: '/real' }, 'darwin'), {
    ...env,
    COREPACK_HOME: '/explicit',
    ...closed
  });
  assert.equal(
    packageManagerEnv(env, { XDG_CACHE_HOME: '/xdg', HOME: '/real' }, 'linux').COREPACK_HOME,
    path.join('/xdg', 'node', 'corepack')
  );
  assert.equal(packageManagerEnv(env, { HOME: '/real' }, 'darwin').COREPACK_HOME, path.join('/real', '.cache', 'node', 'corepack'));
  assert.equal(
    packageManagerEnv(env, { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'win32').COREPACK_HOME,
    path.join('C:\\Users\\u\\AppData\\Local', 'node', 'corepack')
  );
  assert.deepEqual(env, { HOME: '/redirected/home', PATH: '/bin' }, 'the redirected env is not mutated');
  assert.ok(
    !Object.keys(environment(temporary(t))).some(k => k.startsWith('COREPACK_') || k.startsWith('VP_')),
    'CLI-under-test environments carry no Corepack or Vite+ settings'
  );
  assert.equal(packageManagerEnv(env, { VP_HOME: '/host/vp', HOME: '/real' }, 'linux', () => false).VP_HOME, '/host/vp');
  const winVp = packageManagerEnv(
    env,
    { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', USERPROFILE: 'C:\\Users\\u' },
    'win32',
    p => p === path.join('C:\\Users\\u\\AppData\\Local', 'vite-plus', 'data')
  );
  assert.equal(winVp.VP_BIN_DIR, path.join('C:\\Users\\u\\AppData\\Local', 'vite-plus', 'bin'));
  assert.equal(winVp.VP_DATA_DIR, path.join('C:\\Users\\u\\AppData\\Local', 'vite-plus', 'data'));
  assert.equal(winVp.VP_CACHE_DIR, path.join('C:\\Users\\u\\AppData\\Local', 'vite-plus', 'cache'));
  const unixVp = packageManagerEnv(env, { HOME: '/real' }, 'linux', p => p === path.join('/real', '.local', 'share', 'vite-plus'));
  assert.equal(unixVp.VP_BIN_DIR, path.join('/real', '.local', 'share', 'vite-plus', 'bin'));
  assert.equal(unixVp.VP_DATA_DIR, path.join('/real', '.local', 'share', 'vite-plus'));
  assert.equal(unixVp.VP_CACHE_DIR, path.join('/real', '.cache', 'vite-plus'));
});

test(
  'installArchive runs PATH pnpm with Corepack network disabled and the redirected HOME',
  { skip: process.platform === 'win32' && 'POSIX shell fixture' },
  async t => {
    const root = temporary(t),
      bin = path.join(root, 'bin'),
      record = path.join(root, 'pnpm-env.json');
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'pnpm'),
      `#!/bin/sh\n"${process.execPath}" -e 'require("fs").writeFileSync(process.argv[1],JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k])=>k.startsWith("COREPACK_")||k==="HOME"))))' "${record}"\n`,
      { mode: 0o700 }
    );
    const archive = path.join(root, 'product.tgz');
    fakeArchive(archive);
    const env = environment(path.join(root, 'env'), { ...process.env, PATH: bin + path.delimiter + process.env.PATH });
    const before = structuredClone(env),
      old = process.env.npm_config_user_agent;
    delete process.env.npm_config_user_agent;
    t.after(() => {
      if (old !== undefined) process.env.npm_config_user_agent = old;
    });
    await installArchive(archive, path.join(root, 'prefix'), env);
    const seen = JSON.parse(fs.readFileSync(record, 'utf8'));
    assert.equal(seen.HOME, env.HOME);
    assert.equal(seen.COREPACK_ENABLE_NETWORK, '0');
    assert.equal(seen.COREPACK_ENABLE_DOWNLOAD_PROMPT, '0');
    assert.equal(seen.COREPACK_ENABLE_AUTO_PIN, '0');
    assert.equal(seen.COREPACK_HOME, packageManagerEnv({}).COREPACK_HOME);
    assert.deepEqual(env, before);
  }
);
