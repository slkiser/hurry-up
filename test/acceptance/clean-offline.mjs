import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { codeFingerprint } from './fingerprint.mjs';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'hurry-up clean offline ü '));
const identity = fs.lstatSync(root),
  before = codeFingerprint(source);
const env = { ...process.env, CI: 'true', COREPACK_ENABLE_NETWORK: '0', COREPACK_DEFAULT_TO_LATEST: '0' };
function run(args, cwd) {
  const r = spawnSync('pnpm', args, { cwd, env, encoding: 'utf8', timeout: 300000, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(r.error, undefined, 'permitted package manager failed to execute');
  assert.equal(r.status, 0, `clean offline command failed: pnpm ${args.join(' ')}`);
  return (r.stdout ?? '') + '\n' + (r.stderr ?? '');
}
try {
  for (const name of [
    'src',
    'integrations',
    'installer',
    'bin',
    'packages/hurry-up',
    'skills',
    'bench',
    'test',
    '.github',
    'docs',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'vite.config.mjs',
    'tsconfig.json',
    'README.md',
    'LICENSE',
    '.gitignore',
    '.gitattributes'
  ]) {
    const from = path.join(source, name);
    if (fs.existsSync(from))
      fs.cpSync(from, path.join(root, name), {
        recursive: true,
        errorOnExist: true,
        force: false,
        // pnpm recreates the wrapper's link to the workspace root on install.
        filter: file => file !== path.join(source, 'packages/hurry-up/node_modules')
      });
  }
  assert.equal(codeFingerprint(root), before, 'snapshot changed during copy');
  assert.equal(fs.existsSync(path.join(root, 'node_modules')), false);
  const installed = run(['install', '--offline', '--frozen-lockfile', '--ignore-scripts'], root);
  const tests = run(['test'], root);
  const count = Number(tests.match(/(?:#|ℹ) tests (\d+)/)?.[1] ?? 0);
  assert.ok(count > 0, 'full script did not report executed tests');
  assert.equal(codeFingerprint(root), before, 'verification changed the copied acceptance inputs');
  console.log(
    JSON.stringify(
      {
        version: 1,
        passed: true,
        dependencyInstall: 'pnpm install --offline --frozen-lockfile --ignore-scripts',
        testCommand: 'pnpm test',
        tests: count,
        codeHash: before,
        outputHash: createHash('sha256')
          .update(installed + '\n' + tests)
          .digest('hex'),
        node: process.versions.node,
        cliOS: process.platform,
        cliArch: process.arch,
        inferenceRequests: 0,
        canonicalNpmVerified: false
      },
      null,
      2
    )
  );
} catch (error) {
  console.error(JSON.stringify({ passed: false, error: error.message, inferenceRequests: 0 }));
  process.exitCode = 1;
} finally {
  const now = fs.lstatSync(root);
  assert.equal(now.dev, identity.dev);
  assert.equal(now.ino, identity.ino);
  assert.equal(now.isSymbolicLink(), false);
  fs.rmSync(root, { recursive: true, force: true });
}
