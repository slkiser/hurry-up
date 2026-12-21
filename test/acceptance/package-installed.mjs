import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { unpackArchive } from '../../bench/package.mjs';
import { checkInstalled } from './installed.mjs';

// Use the permitted PATH package manager, with an explicit offline install.
// Never call alternate npm entry points or resolve product imports in the source.
export function checkPackage({ archive, repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..') } = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'hurry-up archive acceptance ü '));
  const identity = fs.lstatSync(root);
  function run(args, cwd) {
    const r = spawnSync('pnpm', args, {
      cwd,
      env: { ...process.env, CI: 'true', COREPACK_ENABLE_NETWORK: '0', COREPACK_DEFAULT_TO_LATEST: '0' },
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 4 * 1024 * 1024
    });
    assert.equal(r.error, undefined, 'permitted package manager failed to execute');
    assert.equal(r.status, 0, `permitted offline package command failed: ${args[0]}`);
    return r.stdout.trim();
  }
  try {
    if (!archive) {
      run(['pack', '--config.ignore-scripts=true', '--pack-destination', root], repo);
      const archives = fs.readdirSync(root).filter(name => name.endsWith('.tgz'));
      assert.equal(archives.length, 1);
      archive = path.join(root, archives[0]);
    }
    const contents = unpackArchive(archive, path.join(root, 'inspection'));
    for (const name of contents.files)
      assert.doesNotMatch(name, /(?:^|\/)(?:prompt-exports|node_modules|\.env|auth\.json|record\.json|prepared\.json|test)(?:\/|$)/i);
    const prefix = path.join(root, 'consumer');
    fs.mkdirSync(prefix);
    fs.writeFileSync(
      path.join(prefix, 'package.json'),
      JSON.stringify({
        name: 'disposable-acceptance-consumer',
        private: true,
        packageManager: JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).packageManager
      })
    );
    run(['add', '--offline', '--ignore-scripts', path.resolve(archive)], prefix);
    const packageRoot = fs.realpathSync(path.join(prefix, 'node_modules', '@slkiser', 'hurry-up'));
    assert.ok(packageRoot.startsWith(root + path.sep), 'installed package escaped the disposable prefix');
    const result = checkInstalled({ packageRoot });
    return {
      version: 1,
      passed: true,
      archiveHash: contents.sha256,
      files: contents.files.length,
      dependencyInstall: 'pnpm add --offline --ignore-scripts <archive>',
      sourceResolution: false,
      inferenceRequests: 0,
      nativeVerified: false,
      installed: result
    };
  } finally {
    const current = fs.lstatSync(root);
    assert.equal(current.dev, identity.dev);
    assert.equal(current.ino, identity.ino);
    assert.equal(current.isSymbolicLink(), false);
    fs.rmSync(root, { recursive: true, force: true });
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(checkPackage({ archive: process.argv[2] }), null, 2));
  } catch (error) {
    console.error(JSON.stringify({ passed: false, error: error.message, inferenceRequests: 0 }));
    process.exitCode = 1;
  }
}
