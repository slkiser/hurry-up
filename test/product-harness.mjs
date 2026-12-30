import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Controller } from '../integrations/common.mjs';
import { hook, hookFailure } from '../integrations/hooks.mjs';
import { extension } from '../integrations/pi.mjs';
import { contract } from '../integrations/registry.mjs';
import { piToolApi } from './pi-tools.mjs';
import { privateTemp, RUNTIME_SUBDIRS } from './private-temp.mjs';
import { stripT3Markers } from './standalone-env.mjs';

// A test may open several independent fixtures. Restore the original environment once, even then.
const environments = new WeakMap();
export function isolateConfig(t, dir, home = false) {
  if (!environments.has(t)) {
    const original = new Map();
    environments.set(t, original);
    t.after(() => {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
  }
  const original = environments.get(t);
  stripT3Markers(process.env, original);
  const config = join(dir, '.hurry-up');
  for (const [key, value] of Object.entries({
    HURRY_UP_CONFIG_HOME: config,
    ...(home ? { HOME: dir, USERPROFILE: dir, HURRYUP_HOME: dir } : {})
  })) {
    if (!original.has(key)) original.set(key, process.env[key]);
    process.env[key] = value;
  }
  return config;
}

export function testDirectory(t, prefix, subdirs = []) {
  const dir = privateTemp(prefix, subdirs);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export const observations = directory => kind =>
  readFileSync(join(directory, 'runtime', 'observations.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse)
    .filter(r => !kind || r.kind === kind);

export function testClock(start = { wall: 1000, mono: 1000, boot: 'boot' }) {
  const clock = { ...start };
  return {
    clock,
    now: () => ({ ...clock }),
    advance(ms) {
      clock.wall += ms;
      clock.mono += ms;
    }
  };
}

export function controllerConfig(dir, host, { installationId, hostVersion = contract(host).versions[0], config = {}, projectDir } = {}) {
  return {
    version: 1,
    installationId,
    host,
    hostVersion,
    payloadHash: 'build',
    directory: dir,
    runtimeDirectory: join(dir, 'runtime'),
    activation: 'both',
    config,
    ...(projectDir ? { projectDir } : {}),
    capabilities: contract(host).capabilities
  };
}

export function deterministicFixture(t, host, installationId, { mode, cost = { input: 1, output: 2 }, hostVersion, home } = {}) {
  const dir = testDirectory(t, `hurryup-${installationId} `, RUNTIME_SUBDIRS);
  isolateConfig(t, dir, home);
  if (cost)
    writeFileSync(join(dir, 'pricing.json'), JSON.stringify({ at: Date.now(), data: { fixture: { models: { model: { cost } } } } }));
  const config = controllerConfig(dir, host, { installationId, hostVersion, config: mode ? { mode } : {} });
  const { now, advance, clock } = testClock();
  const options = {
    now,
    fetcher: async () => {
      throw new Error('no network');
    }
  };
  return { dir, config, options, clock, advance, rows: observations(dir) };
}

// Mirror the JSON boundary of entry.mjs. Only persisted state crosses events. A failed hook
// returns its native refusal, whereas a failed handoff must fail the test like a nonzero exit.
export function inProcessHook(config, { now, handle = hook, failure = hookFailure } = {}) {
  return async input => {
    const event = JSON.parse(JSON.stringify(input));
    const c = new Controller(config, { now });
    c.commandPid = process.pid;
    c.t3Found = null;
    c.hostLookup = null;
    let result;
    try {
      result = await handle(c, event);
    } catch (error) {
      return failure(event, error);
    }
    const output = JSON.parse(JSON.stringify(result));
    c.handoff();
    return output;
  };
}

export function fakeTool() {
  const schema = new Proxy(() => schema, { get: () => schema, apply: () => schema });
  const tool = value => value;
  tool.schema = schema;
  return tool;
}

export function capturePi(t, { config, options }) {
  const handlers = {},
    tools = {},
    entries = [];
  const pi = {
    on: (name, fn) => {
      handlers[name] = fn;
    },
    registerTool: tool => {
      tools[tool.name] = tool;
    },
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    sendMessage() {},
    ...piToolApi(tools)
  };
  const context = {
    sessionManager: { getSessionId: () => 'root', getEntries: () => entries },
    model: { provider: 'fixture', id: 'model' },
    abort() {},
    isIdle: () => false
  };
  const { controller: c } = extension(pi, config, options);
  t.after(() => handlers.session_shutdown());
  return { c, handlers, tools, context, pi };
}
