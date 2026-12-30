import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { install } from '../installer/lifecycle.mjs';
import { Controller } from '../integrations/common.mjs';
import { contract } from '../integrations/registry.mjs';
import { clock, privateDirectory } from '../src/store.mjs';
import { privateTemp } from './private-temp.mjs';
import { controllerConfig, isolateConfig, testClock, testDirectory } from './product-harness.mjs';
import { RUNTIME_SUBDIRS } from './private-temp.mjs';
import { stripT3Markers } from './standalone-env.mjs';

function homeEnv(dir) {
  return stripT3Markers({
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    HURRYUP_HOME: join(dir, 'state'),
    HURRY_UP_CONFIG_HOME: join(dir, '.hurry-up'),
    CODEX_HOME: join(dir, 'codex'),
    CLAUDE_CONFIG_DIR: join(dir, 'claude'),
    OPENCODE_CONFIG_DIR: join(dir, 'opencode'),
    PI_CODING_AGENT_DIR: join(dir, 'pi'),
    GROK_HOME: join(dir, '.grok'),
    GEMINI_HOME: join(dir, 'gemini'),
    COPILOT_HOME: join(dir, 'copilot'),
    CURSOR_HOME: join(dir, 'cursor'),
    XDG_CONFIG_HOME: join(dir, '.config')
  });
}

function discovery(host, version = contract(host).versions[0]) {
  return { host, version, available: true, checked: true, contract: contract(host) };
}

export function installerHome(t, host, prefix) {
  const dir = testDirectory(t, prefix);
  isolateConfig(t, dir);
  return {
    dir,
    options: { host, scope: 'global', project: dir, activation: 'both', mode: 'finish', runtimeConfig: { mode: 'finish' } },
    deps: { env: homeEnv(dir), discovery: name => discovery(name) }
  };
}

// Each test file has its own Node worker. Let the installer compute the content address once
// in a separate private home. Copy only that payload, never the installation or its launcher.
let seed;
export function installWithPayload(options, deps) {
  if (!seed) {
    const project = privateTemp('hurryup-payload-');
    const env = homeEnv(project);
    const { payloadHash } = install(
      { host: 'claude', scope: 'global', project, activation: 'both', mode: 'finish', runtimeConfig: {} },
      { env, discovery: name => discovery(name) }
    );
    seed = { payloadHash, path: join(env.HURRYUP_HOME, 'payloads', payloadHash) };
  }
  const target = join(deps.env.HURRYUP_HOME, 'payloads', seed.payloadHash);
  if (!existsSync(target)) {
    privateDirectory(target);
    cpSync(seed.path, target, { recursive: true, force: false });
  }
  return install(options, deps);
}

export function installedHook(options, deps, { cwd, strict = false, warm = true } = {}) {
  const installed = warm ? installWithPayload(options, deps) : install(options, deps);
  const directory = join(deps.env.HURRYUP_HOME, 'installations', installed.installationId);
  const receipt = JSON.parse(readFileSync(join(directory, 'receipt.json'), 'utf8'));
  const config = join(directory, 'installation.json');
  const entry = join(receipt.payload, 'integrations', 'entry.mjs');
  function send(input, { event, env = deps.env, timeout = 15000 } = {}) {
    const result = spawnSync(process.execPath, [entry, config, ...(event ? [event] : [])], {
      input: JSON.stringify(input),
      encoding: 'utf8',
      env,
      cwd,
      timeout
    });
    assert.equal(result.status, 0, result.stderr);
    if (strict) assert.equal(result.stderr, '');
    return JSON.parse(strict ? result.stdout : result.stdout || '{}');
  }
  return { options, deps, installed, directory, config, entry, send };
}

export function lifecycleHook(t, host, version) {
  const { dir, options, deps } = installerHome(t, host, `hurryup-${host}-lifecycle-`);
  options.runtimeConfig = {};
  deps.discovery = () => discovery(host, version);
  return { dir, env: deps.env, ...installedHook(options, deps) };
}

export function eventHome(t, host) {
  const dir = testDirectory(t, `hurryup-${host}-`);
  const work = join(dir, 'work');
  mkdirSync(work);
  const env = homeEnv(dir);
  if (host === 'copilot') env.COPILOT_HOME = join(dir, '.copilot');
  if (host === 'cursor') env.CURSOR_HOME = join(dir, '.cursor');
  return { dir, work, env };
}

export function eventHook(
  f,
  host,
  { scope = 'global', mode = 'finish', version = contract(host).versions[0] ?? '2026.10.01-e373342' } = {}
) {
  const options = { mcp: true, host, scope, project: f.work, activation: 'both', mode, runtimeConfig: { mode } };
  const deps = {
    env: f.env,
    discovery: () => ({ ...discovery(host, version), checked: contract(host).versions.includes(version) })
  };
  const g = installedHook(options, deps, { cwd: f.work, strict: true, warm: false });
  return { ...g, send: (payload, event) => g.send(payload, { event }) };
}

export function eventController(t, host, hostVersion, session, { mode = 'finish', config = {}, projectDir } = {}) {
  const dir = testDirectory(t, `hurryup-${host}-ctrl-`, RUNTIME_SUBDIRS);
  const cfgHome = isolateConfig(t, dir);
  const { now, advance } = testClock(clock());
  const installConfig = controllerConfig(dir, host, {
    installationId: `${host}-test`,
    hostVersion,
    config: { mode, ...config },
    projectDir
  });
  const c = new Controller(installConfig, { now });
  const state = (id = session) => c.runtime.read(c.require(id).root);
  return { dir, cfgHome, c, state, advance };
}
