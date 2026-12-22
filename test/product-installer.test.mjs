import { hash } from '../src/value.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync, symlinkSync, realpathSync, unlinkSync } from 'node:fs';
import { cpSync, linkSync, lstatSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { copyProduct } from './copy-product.mjs';
import { locations, recipe, pluginEnabled } from '../installer/recipes.mjs';
import { clock, MAX_LINKS, safePath } from '../src/store.mjs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { install, status, uninstall, prune } from '../installer/lifecycle.mjs';
import { HOSTS, contract, versionCommand, discover } from '../integrations/registry.mjs';
import { change, matches } from '../installer/settings.mjs';
import { installerHome } from './product-install.mjs';

const fixture = (t, host) => installerHome(t, host, 'hurryup-product ü ');
for (const host of HOSTS)
  test(`${host}: disposable install/status/idempotent install/uninstall`, t => {
    const { options, deps } = fixture(t, host);
    const preview = install({ ...options, dryRun: true }, deps);
    assert.equal(preview.registered, false);
    assert.equal(existsSync(deps.env.HURRYUP_HOME), false);
    const first = install(options, deps);
    assert.equal(first.registered, true);
    assert.equal(first.loaded, false);
    assert.equal(first.nativeVerified, false);
    assert.equal(install(options, deps).registered, true);
    assert.equal(status(options, deps).registered, true);
    assert.equal(uninstall(options, deps).registered, false);
    for (const file of first.paths) assert.equal(existsSync(file), false, file);
    assert.equal(uninstall(options, deps).registered, false);
  });
for (const host of HOSTS.filter(h => contract(h).scopes.includes('project')))
  test(`${host}: project registration is reversible`, t => {
    const { options, deps, dir } = fixture(t, host);
    options.scope = 'project';
    const installed = install(options, deps);
    assert.equal(installed.registered, true);
    const folder = {
      claude: '.claude',
      opencode: '.opencode',
      codex: '.codex',
      pi: '.pi',
      grok: '.grok',
      antigravity: '.agents',
      copilot: '.github',
      cursor: '.cursor'
    }[host];
    assert.ok(installed.paths.some(p => p.startsWith(join(dir, folder))));
    assert.equal(uninstall(options, deps).registered, false);
    for (const path of installed.paths) assert.equal(existsSync(path), false);
  });
test('global reinstall is idempotent across working directories', t => {
  const { options, deps, dir } = fixture(t, 'pi');
  install(options, deps);
  assert.equal(
    install(
      { ...options, project: join(dir, 'another-project') },
      {
        ...deps,
        checkpoint: () => {
          throw new Error('should not rewrite');
        }
      }
    ).registered,
    true
  );
});
test('Windows command shim discovery quotes one safe absolute executable and rejects metacharacters', () => {
  const selected = versionCommand('C:\\Program Files\\CLI\\pi.cmd', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }, 'win32');
  assert.deepEqual(selected.args, ['/d', '/s', '/c', '""C:\\Program Files\\CLI\\pi.cmd" --version"']);
  assert.equal(selected.verbatim, true, 'cmd.exe gets the /c line as written (Node would escape its quotes with backslashes)');
  assert.throws(() => versionCommand('C:\\tools\\bad%NAME%.cmd', {}, 'win32'), /metacharacters/);
  assert.deepEqual(versionCommand('/usr/bin/pi', {}, 'linux'), { command: '/usr/bin/pi', args: ['--version'] });
});
test('Windows PATH discovery prefers runnable shims over npm Unix shell companions', () => {
  const bin = 'C:\\Program Files\\CLI',
    cmd = `${bin}\\pi.cmd`,
    unix = `${bin}\\pi`;
  const available = new Set([cmd, unix]),
    env = { Path: bin, ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
  const selected = versionCommand('pi', env, 'win32', path => available.has(path));
  assert.equal(selected.command, env.ComSpec);
  assert.deepEqual(selected.args, ['/d', '/s', '/c', `""${cmd}" --version"`]);
  available.add(`${bin}\\pi.exe`);
  assert.deepEqual(
    versionCommand('pi', env, 'win32', path => available.has(path)),
    { command: `${bin}\\pi.exe`, args: ['--version'] }
  );
});
test(
  'Windows discovery runs the .cmd shim when npm also installed an extensionless shell script',
  { skip: process.platform !== 'win32' },
  t => {
    const { dir, deps } = fixture(t, 'pi');
    writeFileSync(join(dir, 'pi'), '#!/bin/sh\necho 1.0.0\n');
    writeFileSync(join(dir, 'pi.cmd'), '@echo 1.0.0\r\n');
    const env = Object.fromEntries(Object.entries(deps.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
    env.PATH = dir;
    const found = discover('pi', 'pi', env);
    assert.equal(found.available, true);
    assert.equal(found.version, '1.0.0');
    assert.equal(found.checked, true);
  }
);
test('JSONC and TOML keep unrelated content on removal', () => {
  for (const [before, edit] of [
    [
      '{\n // keep me\n "hooks": {"PreToolUse": [{"matcher":"existing"}]}, "theme": "dark"\n}\n',
      { kind: 'json-array', path: ['hooks', 'PreToolUse'], value: { hooks: [{ command: 'ours' }] } }
    ],
    [
      '# keep me\ntheme = "dark"\n',
      { kind: 'toml', path: ['mcp_servers', 'hurryup'], value: { command: 'node' }, block: '\n[mcp_servers.hurryup]\ncommand = "node"\n' }
    ]
  ]) {
    const added = change(before, edit);
    assert.equal(matches(added, edit), true);
    assert.throws(() => change(added, edit), /already exists/);
    const removed = change(added, edit, true);
    assert.match(removed, /keep me/);
    assert.match(removed, /dark/);
    assert.equal(matches(removed, edit), false);
  }
});
test('changed owned loader is preserved and conflicts stop uninstall', t => {
  const { options, deps } = fixture(t, 'pi');
  const result = install(options, deps);
  const loader = result.paths.find(p => p.endsWith('.js'));
  writeFileSync(loader, '// user change\n');
  assert.equal(status(options, deps).registered, false);
  assert.throws(() => uninstall(options, deps), /changed/);
  assert.equal(readFileSync(loader, 'utf8'), '// user change\n');
});
for (const stage of ['journal', 'payload', 'registration:0', 'receipt'])
  test(`install recovers interruption at ${stage}`, t => {
    const { options, deps } = fixture(t, 'codex');
    assert.throws(
      () =>
        install(options, {
          ...deps,
          checkpoint: value => {
            if (value === stage) throw new Error('interrupted');
          }
        }),
      /interrupted/
    );
    assert.equal(status(options, deps).recoveryRequired, true);
    assert.equal(install(options, deps).registered, true);
    assert.equal(status(options, deps).recoveryRequired, false);
    assert.equal(uninstall(options, deps).registered, false);
  });
test('uninstall recovers interrupted removal and preserves newly added settings', t => {
  const { options, deps } = fixture(t, 'codex');
  const result = install(options, deps);
  const settings = result.paths.find(p => p.endsWith('hooks.json'));
  const data = JSON.parse(readFileSync(settings, 'utf8'));
  data.theme = 'dark';
  writeFileSync(settings, JSON.stringify(data));
  assert.throws(
    () =>
      uninstall(options, {
        ...deps,
        checkpoint: value => {
          if (value === 'registration:1') throw new Error('interrupted');
        }
      }),
    /interrupted/
  );
  assert.equal(uninstall(options, deps).registered, false);
  assert.equal(JSON.parse(readFileSync(settings, 'utf8')).theme, 'dark');
});
for (const stage of ['journal', 'write:0', 'receipt-removed'])
  test(`uninstall recovers at ${stage}`, t => {
    const { options, deps } = fixture(t, 'pi');
    install(options, deps);
    assert.throws(
      () =>
        uninstall(options, {
          ...deps,
          checkpoint: value => {
            if (value === stage) throw new Error('interrupted');
          }
        }),
      /interrupted/
    );
    assert.equal(uninstall(options, deps).registered, false);
    assert.equal(status(options, deps).recoveryRequired, false);
  });
test('uninstall recovery preserves settings added after its deletion journal', t => {
  const { options, deps } = fixture(t, 'codex');
  const result = install(options, deps);
  assert.throws(
    () =>
      uninstall(options, {
        ...deps,
        checkpoint: value => {
          if (value === 'journal') throw new Error('interrupted');
        }
      }),
    /interrupted/
  );
  const settings = result.paths.find(p => p.endsWith('hooks.json'));
  const data = JSON.parse(readFileSync(settings, 'utf8'));
  data.unrelated = 'keep';
  writeFileSync(settings, JSON.stringify(data));
  assert.throws(() => uninstall(options, deps), /changed during removal/);
  assert.equal(JSON.parse(readFileSync(settings, 'utf8')).unrelated, 'keep');
});
test('preexisting matching registration is not adopted', t => {
  const { options, deps } = fixture(t, 'pi');
  const preview = install({ ...options, dryRun: true }, deps);
  const skill = preview.paths.find(p => p.endsWith('SKILL.md'));
  mkdirSync(dirname(skill), { recursive: true });
  writeFileSync(skill, 'unrelated');
  assert.throws(() => install(options, deps), /already exists/);
  assert.equal(readFileSync(skill, 'utf8'), 'unrelated');
});
test('installer retains explicit pricing mappings and refuses removal with unsettled requests', async t => {
  const { options, deps } = fixture(t, 'claude');
  options.pricingMap = { 'native-route/native-model': { provider: 'anthropic', model: 'claude-sonnet-4-6' } };
  const installed = install(options, deps),
    directory = join(deps.env.HURRYUP_HOME, 'installations', installed.installationId);
  const configuration = JSON.parse(readFileSync(join(directory, 'installation.json'), 'utf8'));
  assert.deepEqual(configuration.pricingMap, options.pricingMap);
  const { Controller, finalAccounting } = await import('../integrations/common.mjs');
  const time = clock();
  const c = new Controller(configuration, { now: () => ({ ...time }) });
  const b = finalAccounting(c.receive('session', 'turn', 'HURRYUP 1s'));
  // macOS can report a whole second of uptime across a single millisecond of wall time.
  time.wall += 1;
  time.mono += 1000;
  const expected = c.event(b, { id: 'request', type: 'expect', activity: 'request', pending: true, price: null });
  assert.equal(expected.advancedControl, b.controlGeneration + 1);
  c.finish(b, 'done');
  assert.equal(c.active(b), false);
  assert.equal(status(options, deps).active, true);
  assert.throws(() => uninstall(options, deps), /active|settled/i);
  c.event(b, { id: 'ended', type: 'attempt-end', activity: 'request' });
  assert.equal(uninstall(options, deps).registered, false);
});
// A config folder that is a link to a directory the user owns is followed (dotfile managers); a dangling link, or a link where
// Hurry Up writes a file, is refused and named.
test(
  'installer follows a user-owned linked config folder and refuses dangling or linked owned files',
  { skip: process.platform === 'win32' && 'links are refused on Windows' },
  t => {
    const { dir, options, deps } = fixture(t, 'pi');
    mkdirSync(join(dir, 'elsewhere'));
    symlinkSync(join(dir, 'elsewhere'), deps.env.PI_CODING_AGENT_DIR);
    assert.equal(install(options, deps).registered, true);
    assert.ok(existsSync(join(dir, 'elsewhere', 'extensions', 'hurry-up.js')), 'written in the linked folder');
    assert.equal(uninstall(options, deps).registered, false);
    unlinkSync(deps.env.PI_CODING_AGENT_DIR);
    symlinkSync(join(dir, 'missing'), deps.env.PI_CODING_AGENT_DIR);
    assert.throws(() => install(options, deps), /is a link/, 'a dangling link');
    unlinkSync(deps.env.PI_CODING_AGENT_DIR);
    mkdirSync(join(deps.env.PI_CODING_AGENT_DIR, 'extensions'), { recursive: true });
    writeFileSync(join(dir, 'decoy.js'), '');
    symlinkSync(join(dir, 'decoy.js'), join(deps.env.PI_CODING_AGENT_DIR, 'extensions', 'hurry-up.js'));
    assert.throws(() => install(options, deps), /hurry-up\.js is a link/, 'a linked file Hurry Up would write');
  }
);

test('installer --price-as is saved with the installation and shown by status; it takes a provider id and only at install', async t => {
  const { options, deps } = fixture(t, 'claude');
  const installed = install({ ...options, priceAs: 'anthropic' }, deps),
    directory = join(deps.env.HURRYUP_HOME, 'installations', installed.installationId);
  assert.equal(JSON.parse(readFileSync(join(directory, 'installation.json'), 'utf8')).priceAs, 'anthropic');
  const s = status(options, deps);
  assert.equal(s.priceAs, 'anthropic');
  assert.ok(s.actions.some(a => /priced as anthropic \(--price-as\)/.test(a)));
  const { main } = await import('../installer/cli.mjs');
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = chunk => {
    out.push(String(chunk));
    return true;
  };
  try {
    assert.equal(await main(['status', '--host', 'pi', '--scope', 'global', '--price-as', 'anthropic', '--json']), 64);
    assert.equal(await main(['install', '--host', 'pi', '--scope', 'global', '--price-as', 'Anthropic API', '--yes', '--json']), 64);
  } finally {
    process.stdout.write = write;
  }
  for (const line of out) assert.match(JSON.parse(line).error.message, /--price-as takes a models\.dev provider id/);
});

test('installer --mode takes nudge, stop-and-report and kill, keeps the earlier names, and refuses others', async () => {
  const { main } = await import('../installer/cli.mjs');
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = chunk => {
    out.push(String(chunk));
    return true;
  };
  try {
    assert.equal(await main(['--help']), 0);
    assert.equal(await main(['install', '--host', 'pi', '--scope', 'global', '--mode', 'fast', '--yes', '--json']), 64);
  } finally {
    process.stdout.write = write;
  }
  assert.match(out[0], /--mode nudge\|stop-and-report\|kill/);
  assert.match(out[0], /finish, stop-now and immediate still work/);
  assert.match(JSON.parse(out[1]).error.message, /Unknown mode\. Use nudge, stop-and-report or kill\./);
  const { config } = await import('../src/core.mjs');
  for (const [mode, stored] of [
    ['nudge', 'finish'],
    ['stop-and-report', 'stop-now'],
    ['kill', 'immediate'],
    ['immediate', 'immediate']
  ])
    assert.equal(config({ mode }).mode, stored, mode);
});
test('an update is preflighted: a conflict in the replacement leaves the working install intact', t => {
  // Reviewer repro: Pi automatic -> both, with a user-owned skill where the new skill would go. The old install used to be
  // removed before the conflict was found, leaving nothing installed.
  const { options, deps } = fixture(t, 'pi');
  const automatic = { ...options, activation: 'automatic' };
  const first = install(automatic, deps);
  assert.equal(first.registered, true);
  const skill = join(deps.env.PI_CODING_AGENT_DIR, 'skills', 'hurry-up', 'SKILL.md');
  mkdirSync(dirname(skill), { recursive: true });
  writeFileSync(skill, 'user-owned skill\n');
  const before = Object.fromEntries(first.paths.map(p => [p, readFileSync(p, 'utf8')]));
  assert.throws(
    () => install({ ...options, activation: 'both' }, deps),
    e => e.code === 'conflict' && /left unchanged/.test(e.message)
  );
  const after = status(automatic, deps);
  assert.equal(after.registered, true, 'the automatic install still works');
  assert.deepEqual(after.conflicts, []);
  for (const [path, content] of Object.entries(before)) assert.equal(readFileSync(path, 'utf8'), content, path);
  assert.equal(readFileSync(skill, 'utf8'), 'user-owned skill\n', 'the user skill is untouched');
  // Without the conflict the same update succeeds.
  rmSync(skill);
  assert.equal(install({ ...options, activation: 'both' }, deps).registered, true);
  assert.equal(status(automatic, deps).config.activation, 'both');
});

// Users who manage dotfiles with GNU stow, chezmoi or home-manager have ~/.claude (or ~/.config) as a link to a directory they
// own. Install, status and uninstall work through it; the files Hurry Up writes land in that directory.
test(
  'install, status and uninstall work when the CLI config folder is a link the user owns (dotfile managers)',
  { skip: process.platform === 'win32' && 'links are refused on Windows' },
  t => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hurryup-dotfiles-')));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const home = join(dir, 'home'),
      dotfiles = join(dir, 'dotfiles', 'claude');
    mkdirSync(home);
    mkdirSync(dotfiles, { recursive: true });
    symlinkSync(dotfiles, join(home, '.claude'));
    const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, HURRYUP_HOME: join(dir, 'state') };
    const options = {
      host: 'claude',
      scope: 'global',
      project: home,
      activation: 'both',
      mode: 'finish',
      runtimeConfig: { mode: 'finish' }
    };
    const deps = {
      env,
      discovery: () => ({
        host: 'claude',
        version: contract('claude').versions.at(-1),
        available: true,
        checked: true,
        contract: contract('claude')
      })
    };
    assert.equal(install(options, deps).registered, true);
    assert.ok(existsSync(join(dotfiles, 'settings.json')), 'written in the linked directory');
    assert.deepEqual(status(options, deps).conflicts, []);
    assert.equal(uninstall(options, deps).registered, false);
  }
);

test('Antigravity discovers the account config and the static status server fails closed without a hook', t => {
  const { dir, deps, options } = fixture(t, 'antigravity');
  options.mcp = true;
  deps.env.GEMINI_HOME = join(dir, 'profile');
  const root = join(dir, 'profile', 'config');
  assert.equal(locations(options, deps.env).root, root);
  assert.equal(locations({ ...options, hostHome: dir }, deps.env).root, dir);
  install(options, deps);
  const file = join(root, 'mcp_config.json');
  const { command, args } = JSON.parse(readFileSync(file)).mcpServers['hurryup-antigravity'];
  assert.equal(args[1], '--static');
  const requests = [
    { id: 1, method: 'tools/list' },
    { id: 2, method: 'tools/call', params: { name: 'hurryup_clock', arguments: { binding: 'bogus' } } },
    { id: 3, method: 'tools/call', params: { name: 'hurryup_control' } }
  ];
  const result = spawnSync(command, args, {
    env: deps.env,
    encoding: 'utf8',
    input: requests.map(r => JSON.stringify(r)).join('\n') + '\n'
  });
  assert.equal(result.status, 0, result.stderr);
  const [list, ...calls] = result.stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(list.result.tools.map(tool => tool.name).sort(), ['hurryup_clock', 'hurryup_status']);
  for (const call of calls) assert.equal(call.result.isError, true);
  uninstall(options, deps);
});

if (process.platform !== 'win32') {
  test('Antigravity discovers agy, antigravity, then the active T3 runtime with a safe release name', t => {
    const { dir } = fixture(t, 'antigravity');
    const env = { HOME: dir, T3CODE_HOME: join(dir, 't3'), PATH: dir };
    const runtime = join(env.T3CODE_HOME, 'tools', 'antigravity-acp', process.platform + '-' + process.arch);
    const bin = join(runtime, 'versions', '1.5.30-mac_1', 'antigravity');
    const executable = path => writeFileSync(path, '#!/bin/sh\necho 1.5.30\n', { mode: 0o700 });
    mkdirSync(dirname(bin), { recursive: true });
    executable(bin);
    executable(join(runtime, 'antigravity'));
    const active = releaseId => writeFileSync(join(runtime, 'active.json'), JSON.stringify({ releaseId }));
    const find = executable => discover('antigravity', executable, env);
    for (const invalid of ['..', '../versions/1.5.30-mac_1', ['1.5.30-mac_1'], null]) {
      active(invalid);
      assert.equal(find().available, false);
    }
    active('1.5.30-mac_1');
    assert.equal(find().executable, bin);
    assert.equal(find().checked, true);
    executable(join(dir, 'antigravity'));
    assert.equal(find().executable, 'antigravity');
    executable(join(dir, 'agy'));
    assert.equal(find().executable, 'agy');
    assert.equal(find('missing').available, false);
  });

  test('Antigravity only follows safe regular MCP file links, within the total link limit', t => {
    const { dir, deps, options } = fixture(t, 'antigravity');
    options.mcp = true;
    options.hostHome = dir;
    const mcp = join(dir, 'mcp_config.json'),
      target = join(dir, 'target');
    const resolveMcp = () => recipe(options, dir, dir, deps.env).find(edit => edit.sharedMcp).file;
    const refused = () => assert.throws(resolveMcp, { code: 'path' });
    symlinkSync('target', mcp);
    refused();
    symlinkSync('mcp_config.json', target);
    refused();
    unlinkSync(target);
    symlinkSync(dir, target);
    refused();
    unlinkSync(target);
    writeFileSync(target, '{}');
    linkSync(target, join(dir, 'other'));
    refused();
    unlinkSync(join(dir, 'other'));
    assert.equal(resolveMcp(), target);
    assert.throws(() => safePath(mcp), { code: 'path' });
    unlinkSync(mcp);
    let next = target;
    for (let i = 0; i < MAX_LINKS; i++) {
      const link = join(dir, 'link-' + i);
      symlinkSync(next, link);
      next = link;
    }
    symlinkSync(next, mcp);
    refused();
  });

  test('Antigravity shares the registered status server across distinct installed builds', t => {
    const { dir, deps, options } = fixture(t, 'antigravity');
    options.mcp = true;
    const owner = { ...options, activation: 'automatic', hostHome: join(dir, 'global') };
    const profile = { ...owner, hostHome: join(dir, 'profile') };
    const file = join(owner.hostHome, 'mcp_config.json'),
      source = join(dir, 'build');
    const first = install(owner, deps);
    const initial = readFileSync(file, 'utf8');
    mkdirSync(profile.hostHome);
    symlinkSync(file, join(profile.hostHome, 'mcp_config.json'));
    install(profile, deps);
    copyProduct(source);
    writeFileSync(join(source, 'integrations', 'build.txt'), 'next build');
    for (const o of [owner, profile]) {
      const updated = install(o, { ...deps, source });
      assert.ok(updated.registered);
      assert.notEqual(updated.payloadHash, first.payloadHash);
      assert.equal(readFileSync(file, 'utf8'), initial);
    }
    assert.deepEqual(prune({ yes: true }, deps).removed, []);
    assert.ok(existsSync(first.payload), 'the shared MCP command still uses the first build');
    uninstall(owner, deps);
    assert.ok(status(profile, deps).registered);
    uninstall(profile, deps);
    assert.deepEqual(JSON.parse(readFileSync(file)).mcpServers, {});
  });

  test('Antigravity standalone and T3 accounts share one MCP entry through updates and ownership transfers', t => {
    const { dir, deps, options } = fixture(t, 'antigravity');
    options.mcp = true;
    const global = { ...options, hostHome: join(dir, '.gemini', 'config') };
    const file = join(global.hostHome, 'mcp_config.json'),
      skills = join(global.hostHome, 'skills');
    mkdirSync(skills, { recursive: true });
    writeFileSync(file, JSON.stringify({ mcpServers: { other: {} } }));
    const account = name => {
      const hostHome = join(dir, 'providers', 'antigravity', name, 'config');
      mkdirSync(hostHome, { recursive: true });
      symlinkSync(file, join(hostHome, 'mcp_config.json'));
      symlinkSync(skills, join(hostHome, 'skills'));
      return { ...options, hostHome };
    };
    const a = account('a'),
      b = account('b');
    const servers = () => JSON.parse(readFileSync(file)).mcpServers;
    for (const o of [global, a, b]) {
      install({ ...o, dryRun: true }, deps);
      assert.ok(install(o, deps).registered);
    }
    const original = readFileSync(file, 'utf8');
    for (const change of [{ other: {} }, { other: {}, 'hurryup-antigravity': { command: 'other' } }]) {
      writeFileSync(file, JSON.stringify({ mcpServers: change }));
      assert.ok(status(a, deps).actions.some(action => /shared.*MCP/i.test(action)));
    }
    writeFileSync(file, original);
    for (const o of [a, global]) {
      const updated = { ...o, mode: 'stop-now', runtimeConfig: { mode: 'stop-now' } };
      assert.ok(install(updated, deps).registered);
      assert.equal(readFileSync(file, 'utf8'), original);
    }
    for (const o of [global, a]) {
      uninstall(o, deps);
      assert.ok(lstatSync(join(o === global ? b.hostHome : o.hostHome, 'mcp_config.json')).isSymbolicLink());
      assert.equal(readFileSync(file, 'utf8'), original);
      assert.ok(status(b, deps).registered);
      assert.ok(existsSync(join(skills, 'hurry-up', 'SKILL.md')));
    }
    uninstall(b, deps);
    assert.deepEqual(servers(), { other: {} });
    assert.ok(lstatSync(join(b.hostHome, 'mcp_config.json')).isSymbolicLink());
  });

  test('Antigravity flags a retargeted owner MCP symlink and recovers interrupted legacy MCP handoff', t => {
    const { dir, deps, options } = fixture(t, 'antigravity');
    options.mcp = true;
    const target = join(dir, 'shared-mcp.json'),
      otherTarget = join(dir, 'other-mcp.json');
    writeFileSync(target, '{}\n');
    writeFileSync(otherTarget, '{}\n');
    const a = { ...options, activation: 'automatic', hostHome: join(dir, 'profile-a') };
    const b = { ...options, activation: 'automatic', hostHome: join(dir, 'profile-b') };
    mkdirSync(a.hostHome, { recursive: true });
    mkdirSync(b.hostHome, { recursive: true });
    symlinkSync(target, join(a.hostHome, 'mcp_config.json'));
    symlinkSync(target, join(b.hostHome, 'mcp_config.json'));
    const rA = install(a, deps);
    install(b, deps);
    // Retargeting the owner's symlink must be reported as a conflict.
    unlinkSync(join(a.hostHome, 'mcp_config.json'));
    symlinkSync(otherTarget, join(a.hostHome, 'mcp_config.json'));
    assert.equal(status(a, deps).registered, false);
    assert.ok(status(a, deps).conflicts.some(c => /link changed/i.test(c.reason)));
    unlinkSync(join(a.hostHome, 'mcp_config.json'));
    symlinkSync(target, join(a.hostHome, 'mcp_config.json'));
    assert.equal(status(a, deps).registered, true);
    // Simulate a legacy owner receipt without sharedMcp, interrupted after uninstall journal write.
    const receiptPath = join(deps.env.HURRYUP_HOME, 'installations', rA.installationId, 'receipt.json');
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    for (const edit of receipt.edits) delete edit.sharedMcp;
    writeFileSync(receiptPath, JSON.stringify(receipt));
    assert.throws(
      () =>
        uninstall(a, {
          ...deps,
          checkpoint: step => {
            if (step === 'journal') throw new Error('stop after journal');
          }
        }),
      /stop after journal/
    );
    uninstall(a, deps);
    assert.equal(status(b, deps).registered, true);
    uninstall(b, deps);
    assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')).mcpServers, {});
  });
}

for (const [host, filename] of Object.entries({
  codex: 'config.toml',
  claude: '.claude.json',
  grok: 'config.toml',
  antigravity: 'mcp_config.json',
  cursor: 'mcp.json',
  copilot: 'mcp-config.json'
}))
  test(host + ': CLI default, opt-in MCP verification and migration from an implicit managed server', t => {
    const { options, deps, dir } = fixture(t, host);
    options.hostHome = join(dir, 'profile');
    const file = join(options.hostHome, filename);
    const first = install(options, deps);
    assert.equal(existsSync(file), false);
    assert.equal(first.mcp, false);
    assert.equal(first.paths.filter(p => p.endsWith('SKILL.md')).length, 2);
    const other = filename.endsWith('toml')
      ? '[mcp_servers.other]\ncommand = "keep"\n'
      : JSON.stringify({ mcpServers: { other: { command: 'keep' } } });
    writeFileSync(file, other);
    const enabled = install({ ...options, mcp: true }, deps);
    assert.equal(enabled.config.mcp, true);
    assert.equal(enabled.mcp, true);
    const saved = readFileSync(file, 'utf8');
    assert.match(saved, /control\.mjs/);
    writeFileSync(file, other);
    assert.equal(status(options, deps).registered, false);
    writeFileSync(file, saved);
    const receipt = join(deps.env.HURRYUP_HOME, 'installations', first.installationId, 'receipt.json');
    const legacy = JSON.parse(readFileSync(receipt));
    delete legacy.options.mcp;
    writeFileSync(receipt, JSON.stringify(legacy));
    const upgraded = install(options, deps);
    assert.equal(upgraded.registered, true);
    assert.equal(upgraded.mcp, false);
    assert.doesNotMatch(readFileSync(file, 'utf8'), /hurryup|control\.mjs/);
    assert.match(readFileSync(file, 'utf8'), /keep/);
    uninstall(options, deps);
    for (const path of first.paths) assert.equal(existsSync(path), false);
  });

test('the installer warns before installing Hurry Up for Claude Code where the plugin is enabled in the same settings', t => {
  const f = fixture(t, 'claude'),
    discovery = () => ({
      host: 'claude',
      version: contract('claude').versions[0],
      available: true,
      checked: true,
      contract: contract('claude')
    });
  const options = { host: 'claude', scope: 'global', project: f.dir, activation: 'both', mode: 'finish', runtimeConfig: {} };
  mkdirSync(f.deps.env.CLAUDE_CONFIG_DIR, { recursive: true });
  writeFileSync(
    join(f.deps.env.CLAUDE_CONFIG_DIR, 'settings.json'),
    JSON.stringify({ enabledPlugins: { 'hurry-up@hurry-up': true, 'other@market': true } })
  );
  assert.equal(install(options, { env: f.deps.env, discovery }).skipped, 'plugin');
  assert.equal(install({ ...options, dryRun: true }, { env: f.deps.env, discovery }).skipped, 'plugin');
  // Turned off, or enabled only for another project: installed.
  writeFileSync(join(f.deps.env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ enabledPlugins: { 'hurry-up@hurry-up': false } }));
  mkdirSync(join(f.dir, 'project', '.claude'), { recursive: true });
  writeFileSync(
    join(f.dir, 'project', '.claude', 'settings.local.json'),
    JSON.stringify({ enabledPlugins: { 'hurry-up@somewhere': true } })
  );
  assert.equal(install(options, { env: f.deps.env, discovery }).registered, true);
  assert.equal(
    install({ ...options, scope: 'project', project: join(f.dir, 'project') }, { env: f.deps.env, discovery }).skipped,
    'plugin'
  );
});

test("a project installation warns where the user's settings enable the plugin, unless the project turns it off", t => {
  const f = fixture(t, 'claude'),
    project = join(f.dir, 'project'),
    options = { host: 'claude', scope: 'project', project, activation: 'both', mode: 'finish', runtimeConfig: {} };
  const discovery = host => () => ({ host, version: contract(host).versions[0], available: true, checked: true, contract: contract(host) });
  mkdirSync(f.deps.env.CLAUDE_CONFIG_DIR, { recursive: true });
  mkdirSync(join(project, '.claude'), { recursive: true });
  writeFileSync(join(f.deps.env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ enabledPlugins: { 'hurry-up@hurry-up': true } }));
  assert.equal(install(options, { env: f.deps.env, discovery: discovery('claude') }).skipped, 'plugin');
  // Turning off the plugin from another marketplace leaves this one on.
  writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'hurry-up@company': false } }));
  assert.equal(install(options, { env: f.deps.env, discovery: discovery('claude') }).skipped, 'plugin');
  writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'hurry-up@hurry-up': false } }));
  assert.equal(install(options, { env: f.deps.env, discovery: discovery('claude') }).registered, true);
  const codex = { ...f.deps.env, CODEX_HOME: join(f.dir, 'codex') };
  mkdirSync(codex.CODEX_HOME);
  writeFileSync(join(codex.CODEX_HOME, 'config.toml'), '[plugins."hurry-up@hurry-up"]\nenabled = true\n');
  assert.equal(install({ ...options, host: 'codex' }, { env: codex, discovery: discovery('codex') }).skipped, 'plugin');
});

test("the installer warns before installing Hurry Up for Codex where the plugin is enabled in the user's config.toml", t => {
  const f = fixture(t, 'claude'),
    home = join(f.dir, 'codex'),
    env = { ...f.deps.env, CODEX_HOME: home };
  const discovery = () => ({
    host: 'codex',
    version: contract('codex').versions[0],
    available: true,
    checked: true,
    contract: contract('codex')
  });
  const options = { host: 'codex', scope: 'global', project: f.dir, activation: 'both', mode: 'finish', runtimeConfig: {} };
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'config.toml'), '[plugins."hurry-up@hurry-up"]\nenabled = true\n');
  assert.equal(install(options, { env, discovery }).skipped, 'plugin');
  writeFileSync(join(home, 'config.toml'), '[plugins."hurry-up@hurry-up"]\nenabled = false\n');
  assert.equal(install(options, { env, discovery }).registered, true);
  // Codex 0.163.0 (config/src/types.rs): a plugin that sets no enabled of its own follows [plugins._default] enabled.
  const enabled = config => {
    writeFileSync(join(home, 'config.toml'), config);
    return Boolean(pluginEnabled(options, env));
  };
  const plugin = '[plugins."hurry-up@hurry-up"]\n';
  assert.deepEqual(
    [
      plugin,
      `[plugins._default]\n${plugin}`,
      `[plugins._default]\nenabled = true\n${plugin}`,
      `[plugins._default]\nenabled = false\n${plugin}`,
      `[plugins._default]\nenabled = false\n${plugin}enabled = true\n`
    ].map(enabled),
    [true, true, true, false, true]
  );
});

test(
  'upgrading shared Antigravity profiles refreshes only owned skills and keeps MCP until the last opt-out',
  {
    skip: process.platform === 'win32' && 'symlinks'
  },
  t => {
    const { dir, deps, options } = fixture(t, 'antigravity');
    const owner = { ...options, hostHome: join(dir, 'owner') },
      profile = { ...options, hostHome: join(dir, 'profile') };
    const file = join(owner.hostHome, 'mcp_config.json'),
      skill = join(owner.hostHome, 'skills', 'hurry-up', 'SKILL.md');
    mkdirSync(owner.hostHome);
    writeFileSync(file, JSON.stringify({ mcpServers: { other: {} } }));
    const original = install({ ...owner, mcp: true }, deps);
    mkdirSync(profile.hostHome);
    for (const name of ['skills', 'mcp_config.json']) symlinkSync(join(owner.hostHome, name), join(profile.hostHome, name));
    const linked = install({ ...profile, mcp: true }, deps);
    const content = readFileSync(skill, 'utf8');
    const older = 'Earlier managed skill\n';
    writeFileSync(skill, older);
    for (const installed of [original, linked]) {
      const file = join(deps.env.HURRYUP_HOME, 'installations', installed.installationId, 'receipt.json');
      const legacy = JSON.parse(readFileSync(file));
      delete legacy.options.mcp;
      for (const edit of legacy.edits) if (edit.file === skill) edit.content = older;
      for (const entry of [...legacy.createdFiles, ...legacy.shared]) if (entry.path === skill) entry.hash = hash(older);
      writeFileSync(file, JSON.stringify(legacy));
    }
    assert.ok(install(owner, deps).registered);
    assert.equal(readFileSync(skill, 'utf8'), content);
    assert.equal(status(profile, deps).mcpVerified, true);
    assert.ok(install(profile, deps).registered);
    assert.deepEqual(JSON.parse(readFileSync(file)).mcpServers, { other: {} });
    assert.ok(lstatSync(join(profile.hostHome, 'mcp_config.json')).isSymbolicLink());
    uninstall(owner, deps);
    assert.equal(status(profile, deps).skillsVerified, true);
    uninstall(profile, deps);
    assert.equal(existsSync(skill), false);
  }
);

test('Codex approval survives a real payload change, preserves the interpreter, command and every hook index', t => {
  const { dir, options, deps } = fixture(t, 'codex');
  const node = join(dir, process.platform === 'win32' ? 'my node.exe' : "my node's path");
  cpSync(process.execPath, node);
  const originalNode = process.execPath;
  let first;
  try {
    process.execPath = node;
    first = install(options, deps);
  } finally {
    process.execPath = originalNode;
  }
  const directory = join(deps.env.HURRYUP_HOME, 'installations', first.installationId);
  const hooks = join(first.root, 'hooks.json');
  const settings = JSON.parse(readFileSync(hooks));
  const approval = [];
  for (const [event, groups] of Object.entries(settings.hooks)) {
    const handler = groups[0].hooks[0];
    assert.match(handler.command, /codex-hook\.mjs/);
    assert.doesNotMatch(handler.command, /payloads/);
    assert.ok(handler.commandWindows.startsWith('"' + node + '" '));
    groups.unshift({ hooks: [{ command: 'earlier' }] });
    groups.push({ hooks: [{ command: 'later' }] });
    const event_name = event.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
    const command = process.platform === 'win32' ? handler.commandWindows : handler.command;
    const digest = hash({ event_name, hooks: [{ async: false, type: 'command', command, timeout: event === 'SessionEnd' ? 3 : 10 }] });
    approval.push('[hooks.state.' + JSON.stringify(hooks + ':' + event_name + ':1:0') + ']\ntrusted_hash = "sha256:' + digest + '"\n');
  }
  assert.equal(approval.length, 7);
  const text = JSON.stringify(settings, null, 4);
  writeFileSync(hooks, text);
  const inode = lstatSync(hooks).ino;
  const config = join(first.root, 'config.toml');
  writeFileSync(config, approval.join(''));
  const source = join(dir, 'second-build');
  copyProduct(source);
  writeFileSync(join(source, 'integrations', 'build.txt'), 'new build');
  const preview = install({ ...options, dryRun: true }, { ...deps, source });
  assert.equal(preview.approvalImpact, 'preserved');
  const updated = install(options, { ...deps, source });
  assert.notEqual(updated.payloadHash, first.payloadHash);
  assert.equal(updated.approvals[0].approved, 7);
  assert.equal(updated.approvals[0].state, 'approved (awaiting first use)');
  assert.equal(lstatSync(hooks).ino, inode);
  assert.equal(readFileSync(hooks, 'utf8'), text);
  assert.equal(readFileSync(config, 'utf8'), approval.join(''));
  const pointer = join(directory, 'current.json');
  const current = JSON.parse(readFileSync(pointer));
  assert.equal(current.previous.payloadHash, first.payloadHash);
  assert.deepEqual(prune({ yes: true }, deps).removed, []);
  assert.ok(existsSync(first.payload));
  const damaged = { ...current, previous: { ...current.previous, generation: 'invalid' } };
  writeFileSync(pointer, JSON.stringify(damaged));
  assert.throws(() => prune({ yes: true }, deps), { code: 'integrity' });
  writeFileSync(pointer, JSON.stringify(current));
  const run = () =>
    spawnSync(
      process.platform === 'win32' ? node : '/bin/sh',
      process.platform === 'win32' ? [join(directory, 'codex-hook.mjs')] : ['-c', settings.hooks.UserPromptSubmit[1].hooks[0].command],
      {
        env: deps.env,
        encoding: 'utf8',
        input: JSON.stringify({
          hook_event_name: 'UserPromptSubmit',
          turn_id: 'turn',
          session_id: 'test',
          prompt: 'HURRY UP 5m\nFix the parser.',
          cwd: dir
        })
      }
    );
  const actual = run();
  assert.equal(actual.status, 0, actual.stderr);
  assert.match(actual.stdout, /Active limit: 5m/);
  assert.equal(status(options, deps).loaded, true);
  writeFileSync(pointer, JSON.stringify({ ...current, payloadHash: '../outside' }));
  assert.equal(run().status, 2);
  assert.equal(status(options, deps).registered, false);
});

test('a replacement interrupted after writing the receipt resumes without a removing marker or an uninstall gap', t => {
  const { options, deps } = fixture(t, 'codex');
  const initial = install(options, deps);
  const dir = join(deps.env.HURRYUP_HOME, 'installations', initial.installationId);
  const marker = join(dir, 'runtime', 'turns', 'removing');
  const next = { ...options, priceAs: 'openai' };
  assert.throws(
    () =>
      install(next, {
        ...deps,
        checkpoint(stage) {
          assert.ok(existsSync(join(dir, 'receipt.json')));
          assert.ok(existsSync(join(initial.root, 'hooks.json')));
          if (stage === 'receipt') throw new Error('power loss');
        }
      }),
    /power loss/
  );
  mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
  writeFileSync(marker, 'removing');
  assert.equal(install(next, deps).recoveryRequired, false);
  assert.equal(existsSync(marker), false);
  writeFileSync(marker, 'removing');
  assert.equal(status(next, deps).recoveryRequired, true);
  assert.equal(install(next, deps).registered, true);
  assert.equal(existsSync(marker), false);
});
