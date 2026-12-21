import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, mkdirSync, rmSync, lstatSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function checkPiDiscovery(packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')) {
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'hurry-up pi discovery ü ')),
    identity = lstatSync(root);
  const home = path.join(root, 'home'),
    project = path.join(root, 'project');
  for (const dir of [home, project, path.join(root, 'tmp')]) mkdirSync(dir, { mode: 0o700 });
  const env = Object.fromEntries(
    ['PATH', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT'].filter(k => process.env[k]).map(k => [k, process.env[k]])
  );
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_DATA_HOME: path.join(home, 'data'),
    XDG_CACHE_HOME: path.join(home, 'cache'),
    APPDATA: path.join(home, 'appdata'),
    LOCALAPPDATA: path.join(home, 'local'),
    TMPDIR: path.join(root, 'tmp'),
    TMP: path.join(root, 'tmp'),
    TEMP: path.join(root, 'tmp'),
    PI_CODING_AGENT_DIR: path.join(home, '.pi', 'agent'),
    HURRYUP_HOME: path.join(home, 'state'),
    NO_COLOR: '1',
    DISABLE_AUTOUPDATER: '1'
  });
  function cli(verb) {
    const r = spawnSync(
      process.execPath,
      [
        path.join(packageRoot, 'bin/hurry-up.mjs'),
        verb,
        '--host',
        'pi',
        '--scope',
        'global',
        '--activation',
        'both',
        '--mode',
        'finish',
        '--yes',
        '--json'
      ],
      { cwd: project, env, encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 }
    );
    assert.equal(r.status, 0, `Pi lifecycle ${verb} failed`);
    const value = JSON.parse(r.stdout);
    assert.equal(value.ok, true);
    return value.results[0];
  }
  try {
    const installed = cli('install');
    assert.equal(installed.registered, true);
    assert.equal(installed.loaded, false);
    // get_state is a local RPC inspection command. No prompt, inference command,
    // provider credential or model endpoint is supplied to this fresh process.
    const inspected = spawnSync('pi', ['--mode', 'rpc', '--no-session'], {
      cwd: project,
      env,
      input: JSON.stringify({ id: 'acceptance-state', type: 'get_state' }) + '\n',
      encoding: 'utf8',
      timeout: 15_000,
      killSignal: 'SIGTERM',
      maxBuffer: 1024 * 1024
    });
    const records = String(inspected.stdout ?? '')
      .split('\n')
      .flatMap(line => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      });
    const state = records.find(r => r.id === 'acceptance-state');
    assert.equal(state?.success, true, 'Pi did not answer traffic-free get_state');
    if (inspected.pid)
      assert.throws(() => process.kill(inspected.pid, 0), { code: 'ESRCH' }, 'The inspection CLI must be gone before cleanup.');
    const status = cli('status');
    assert.equal(status.loaded, true, 'Real Pi did not load the normal installed extension');
    assert.equal(status.nativeVerified, false);
    assert.equal(cli('uninstall').registered, false);
    return {
      version: 1,
      host: 'pi',
      hostVersion: status.hostVersion,
      cliOS: process.platform,
      cliArch: process.arch,
      level: 'real-discovery',
      loaded: true,
      nativeVerified: false,
      inferenceRequests: 0,
      normalInstall: true,
      localRPC: 'get_state',
      inspectionEndedByTimeout: inspected.error?.code === 'ETIMEDOUT',
      productStopClaim: false,
      uninstalled: true
    };
  } finally {
    const current = lstatSync(root);
    assert.equal(current.dev, identity.dev);
    assert.equal(current.ino, identity.ino);
    assert.equal(current.isSymbolicLink(), false);
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false);
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(checkPiDiscovery(process.argv[2] ? path.resolve(process.argv[2]) : undefined), null, 2));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message, inferenceRequests: 0 }));
    process.exitCode = 1;
  }
}
