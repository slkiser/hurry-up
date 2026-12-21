import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { install, status, uninstall } from '../installer/lifecycle.mjs';
import { t3States } from '../integrations/registry.mjs';
import { t3Server } from '../integrations/t3.mjs';
import { testDirectory } from './product-harness.mjs';
import { eventHome, installerHome } from './product-install.mjs';

// Unrelated tools can reformat shared configuration or install hooks before or after Hurry Up.
const fixture = (t, host) => installerHome(t, host, 'hurryup-coexist-');
const sorted = v =>
  Array.isArray(v)
    ? v.map(sorted)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map(k => [k, sorted(v[k])])
        )
      : v;
const otherHook = (script, action, matcher) => ({
  ...(matcher ? { matcher } : {}),
  hooks: [{ type: 'command', command: `bash '${script}' ${action}`, timeout: 10 }]
});
const readJson = path => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {});
const put = (path, text) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const own = command => entry => !entry.hooks?.some(h => h.command === command);
const OTHER = {
  claude: root => {
    const script = join(root, 'hooks', 'other-agent-state.sh'),
      path = join(root, 'settings.json'),
      data = readJson(path);
    data.hooks ??= {};
    put(script, '#!/bin/bash\n# OTHER_INTEGRATION_VERSION=10\n');
    (data.hooks.SessionStart ??= []).push(otherHook(script, 'session', '^(startup|resume|clear|compact|fork)$'));
    put(path, JSON.stringify(data, null, 2));
    return () => assert.match(readFileSync(path, 'utf8'), /other-agent-state\.sh' session/);
  },
  codex: root => {
    const script = join(root, 'other-agent-state.sh'),
      path = join(root, 'hooks.json'),
      data = readJson(path);
    data.hooks ??= {};
    put(script, '#!/bin/bash\n# OTHER_INTEGRATION_VERSION=9\n');
    for (const [event, action] of [
      ['SessionStart', 'session'],
      ['UserPromptSubmit', 'working'],
      ['Stop', 'idle'],
      ['Interrupt', 'idle']
    ]) {
      const hook = otherHook(script, action);
      data.hooks[event] = [...(data.hooks[event] ?? []).filter(own(hook.hooks[0].command)), hook];
    }
    put(path, JSON.stringify(sorted(data), null, 2));
    const config = join(root, 'config.toml'),
      before = existsSync(config) ? readFileSync(config, 'utf8') : '',
      lines = before.split('\n'),
      features = lines.indexOf('[features]');
    if (features >= 0) {
      lines.splice(features + 1, 0, 'hooks = true');
      put(config, lines.join('\n'));
    } else put(config, `${before.replace(/\n+$/, '')}${before.trim() ? '\n\n' : ''}[features]\nhooks = true\n`);
    return () => {
      assert.match(readFileSync(path, 'utf8'), /other-agent-state\.sh' working/);
      assert.match(readFileSync(config, 'utf8'), /hooks = true/);
    };
  },
  antigravity: root => {
    const script = join(root, 'hooks', 'other-agent-state.sh'),
      path = join(root, 'hooks.json'),
      data = readJson(path);
    put(script, '#!/bin/bash\n# OTHER_INTEGRATION_VERSION=3\n');
    data.other = { PreInvocation: [{ type: 'command', command: `bash '${script}' session`, timeout: 10 }] };
    put(path, JSON.stringify(sorted(data), null, 2));
    return () => assert.match(readFileSync(path, 'utf8'), /"other"[\s\S]*other-agent-state\.sh' session/);
  },
  grok: root => {
    const script = join(root, 'hooks', 'other-agent-state.sh'),
      path = join(root, 'hooks', 'other.json');
    put(script, '#!/bin/bash\n');
    put(path, JSON.stringify({ hooks: { SessionStart: [otherHook(script, 'session')] } }, null, 2));
    return () => assert.ok(existsSync(path));
  },
  copilot: root => {
    const script = join(root, 'hooks', 'other-copilot.sh'),
      path = join(root, 'hooks', 'other.json');
    put(script, '#!/bin/bash\n');
    put(
      path,
      JSON.stringify({ version: 1, hooks: { sessionStart: [{ type: 'command', bash: `bash '${script}'`, timeoutSec: 10 }] } }, null, 2)
    );
    return () => assert.ok(existsSync(path));
  },
  cursor: root => {
    const script = join(root, 'hooks', 'other-cursor.sh'),
      path = join(root, 'hooks.json'),
      data = readJson(path);
    data.version ??= 1;
    data.hooks ??= {};
    put(script, '#!/bin/bash\n');
    data.hooks.afterFileEdit = [...(data.hooks.afterFileEdit ?? []), { command: `bash '${script}' format`, timeout: 10 }];
    data.hooks.preToolUse = [...(data.hooks.preToolUse ?? []), { command: `bash '${script}' audit`, timeout: 10 }];
    put(path, JSON.stringify(sorted(data), null, 2));
    return () => {
      const kept = JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(kept.version, 1);
      assert.match(readFileSync(path, 'utf8'), /other-cursor\.sh' format/);
      assert.match(readFileSync(path, 'utf8'), /other-cursor\.sh' audit/);
    };
  },
  opencode: root => {
    const path = join(root, 'plugins', 'other-agent-state.js'),
      tui = join(root, 'tui.jsonc');
    put(path, 'export default async () => ({});\n');
    put(join(root, 'other-tui-session.js'), 'export default {};\n');
    put(join(root, 'other-opencode', 'tui.js'), 'export default {};\n');
    put(tui, JSON.stringify({ plugin: [...(readJson(tui).plugin ?? []), './other-tui-session.js'] }, null, 2));
    return () => {
      assert.ok(existsSync(path));
      assert.match(readFileSync(tui, 'utf8'), /other-tui-session/);
    };
  },
  pi: root => {
    const path = join(root, 'extensions', 'other-agent-state.ts');
    put(path, 'export default () => {};\n');
    return () => assert.ok(existsSync(path));
  }
};
// The config folder other edits: the one holding Hurry Up's registration for that CLI.
const configRoot = (host, paths) => {
  const marker = {
    claude: 'settings.json',
    codex: 'hooks.json',
    antigravity: 'hooks.json',
    grok: 'hurry-up.json',
    copilot: 'hurry-up.json',
    cursor: 'hooks.json',
    opencode: 'hurry-up.js',
    pi: 'hurry-up.js'
  }[host];
  const path = paths.find(p => basename(p) === marker && !p.includes('skills'));
  assert.ok(path, `${host}: ${marker} among ${paths.join(', ')}`);
  return ['grok', 'copilot', 'opencode', 'pi'].includes(host) ? dirname(dirname(path)) : dirname(path);
};

test('Grok coexistence writes both integrations only inside the disposable installer home', t => {
  const caller = testDirectory(t, 'hurryup-caller-');
  const previous = process.env.GROK_HOME;
  process.env.GROK_HOME = join(caller, '.grok');
  t.after(() => {
    if (previous === undefined) delete process.env.GROK_HOME;
    else process.env.GROK_HOME = previous;
  });
  const { dir, options, deps } = fixture(t, 'grok');
  const root = configRoot('grok', install(options, deps).paths);
  const otherKept = OTHER.grok(root);
  otherKept();
  assert.equal(existsSync(process.env.GROK_HOME), false);
  assert.equal(root, join(dir, '.grok'));
});

test('standalone CLI fixtures ignore inherited T3 Code markers and restore the caller', async t => {
  const caller = testDirectory(t, 'hurryup-caller-');
  const markers = { T3CODE_HOME: join(caller, '.t3'), t3CoDe_TEST: '1' };
  for (const [key, value] of Object.entries(markers)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  await t.test('Windows sees standalone hooks and installer discovery stays in the fixture home', t => {
    const event = eventHome(t, 'cursor');
    const { dir, deps } = fixture(t, 'claude');
    for (const env of [deps.env, event.env, process.env])
      assert.deepEqual(
        Object.keys(env).filter(key => /^T3CODE_/i.test(key)),
        []
      );
    assert.equal(t3Server('claude', 12345, { env: deps.env, platform: 'win32' }), null);
    assert.deepEqual(t3States(deps.env), [join(dir, '.t3', 'userdata'), join(dir, '.t3', 'dev')]);
  });
  for (const [key, value] of Object.entries(markers)) assert.equal(process.env[key], value);
});

for (const host of Object.keys(OTHER))
  for (const order of ['other first', 'Hurry Up first'])
    test(`${host}: other's integration and Hurry Up install side by side (${order})`, t => {
      const { dir, options, deps } = fixture(t, host),
        root = configRoot(host, install({ ...options, dryRun: true }, deps).paths);
      let otherKept;
      if (order === 'other first') otherKept = OTHER[host](root);
      const installed = install(options, deps);
      assert.equal(installed.registered, true);
      if (order === 'Hurry Up first') otherKept = OTHER[host](root);
      const found = status(options, deps);
      assert.equal(found.registered, true);
      assert.deepEqual(found.conflicts, []);
      assert.equal(install(options, deps).registered, true, 'a repeated install is still a no-op');
      assert.equal(uninstall(options, deps).registered, false);
      otherKept();
      for (const path of installed.paths)
        if (!['settings.json', 'hooks.json', 'config.toml'].includes(basename(path))) assert.equal(existsSync(path), false, path);
      const left = ['settings.json', 'hooks.json']
        .map(name => join(root, name))
        .filter(existsSync)
        .map(p => readFileSync(p, 'utf8'))
        .join('\n');
      // other's retained entries name its scripts inside the temporary folder, whose path may contain hurry-up (TMPDIR in a
      // checkout's folder): that path is masked as written raw, JSON-escaped or with forward slashes.
      const masked = [...new Set([dir, JSON.stringify(dir).slice(1, -1), dir.replaceAll('\\', '/')])]
        .sort((a, b) => b.length - a.length)
        .reduce((text, path) => text.replaceAll(path, '<fixture>'), left);
      assert.doesNotMatch(masked, /entry\.mjs|hurry-up(?!-)/, "none of Hurry Up's entries remain");
    });
