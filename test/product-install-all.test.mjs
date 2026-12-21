import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync, writeFileSync, mkdirSync, cpSync, symlinkSync, readdirSync, existsSync, lstatSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOSTS, contract, executables } from '../integrations/registry.mjs';
import { privateTemp } from './private-temp.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const WINDOWS = process.platform === 'win32' && 'the stand-in CLIs are shell scripts';

// A home with stand-ins for some CLIs on PATH: each prints its CLI's tested version, as `<cli> --version` does.
function fixture(t, found) {
  const dir = privateTemp('hurryup-all-'),
    bin = join(dir, 'bin');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(bin);
  for (const host of found)
    writeFileSync(join(bin, executables[host]), `#!/bin/sh\necho "${contract(host).versions[0]}"\n`, { mode: 0o755 });
  const env = {
    PATH: bin,
    HOME: dir,
    USERPROFILE: dir,
    HURRYUP_HOME: join(dir, 'state'),
    CLAUDE_CONFIG_DIR: join(dir, 'claude'),
    CODEX_HOME: join(dir, 'codex'),
    XDG_CONFIG_HOME: join(dir, '.config'),
    XDG_DATA_HOME: join(dir, '.local/share'),
    XDG_STATE_HOME: join(dir, '.local/state')
  };
  const cli = (args, bin = join(REPO, 'bin/hurry-up.mjs')) =>
    spawnSync(process.execPath, [bin, ...args], { env, cwd: dir, encoding: 'utf8', timeout: 60000 });
  return { dir, env, cli };
}

test(
  'install --host all installs for each CLI found here and skips the others, and the ones where the plugin is on',
  { skip: WINDOWS },
  t => {
    const f = fixture(t, ['claude', 'codex', 'pi']);
    mkdirSync(f.env.CLAUDE_CONFIG_DIR);
    writeFileSync(join(f.env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ enabledPlugins: { 'hurry-up@hurry-up': true } }));
    const r = f.cli(['install', '--host', 'all', '--scope', 'global', '--yes', '--json']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(
      out.results.map(x => [x.host, x.registered]),
      [
        ['codex', true],
        ['pi', true]
      ]
    );
    assert.deepEqual(
      out.skipped.map(s => [s.host, s.code]),
      HOSTS.filter(h => !['codex', 'pi'].includes(h)).map(h => [h, h === 'claude' ? 'plugin' : 'host-unavailable'])
    );
    assert.match(out.skipped.find(s => s.host === 'claude').message, /claude plugin uninstall hurry-up@hurry-up/);
    // In text, one line for each CLI, in the order --help lists them.
    const text = f.cli(['install', '--host', 'all', '--scope', 'global', '--yes']);
    assert.equal(text.status, 0, text.stderr);
    assert.deepEqual(
      text.stdout
        .split('\n')
        .filter(l => /^\S/.test(l))
        .map(l => l.split(':')[0]),
      HOSTS
    );
    assert.match(text.stdout, /^opencode: skipped; CLI not found\.$/m);
    assert.match(text.stdout, /^codex: Needs approval.*\n  .*CODEX_HOME=.* codex.*\/hooks/m);
    assert.match(text.stdout, /^pi: Installed/m);
    // A single CLI is never skipped: what stops it is the answer.
    assert.equal(f.cli(['install', '--host', 'opencode', '--scope', 'global', '--yes', '--json']).status, 2);
  }
);

test('install --host all with none of the CLIs here is an error, and a CLI with the plugin on is not', { skip: WINDOWS }, t => {
  const none = fixture(t, []).cli(['install', '--host', 'all', '--scope', 'global', '--yes', '--json']);
  assert.equal(none.status, 2);
  const out = JSON.parse(none.stdout);
  assert.match(out.error.message, /None of the supported CLIs \(codex, claude, .*\) was found/);
  assert.deepEqual([out.results, out.failed, out.skipped.map(s => s.message)], [[], [], HOSTS.map(() => 'CLI not found.')]);
  const f = fixture(t, ['claude']);
  mkdirSync(f.env.CLAUDE_CONFIG_DIR);
  writeFileSync(join(f.env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ enabledPlugins: { 'hurry-up@hurry-up': true } }));
  const plugin = f.cli(['install', '--host', 'all', '--scope', 'global', '--yes', '--json']);
  assert.equal(plugin.status, 0, plugin.stdout);
  assert.deepEqual(JSON.parse(plugin.stdout).results, []);
});

test('install --host all goes on past a CLI that fails, and reports each one with the error', { skip: WINDOWS }, t => {
  const f = fixture(t, ['claude', 'codex']);
  // Another hurry-up skill where Claude Code's would go: Claude Code fails, Codex is installed.
  mkdirSync(join(f.env.CLAUDE_CONFIG_DIR, 'skills', 'hurry-up'), { recursive: true });
  writeFileSync(join(f.env.CLAUDE_CONFIG_DIR, 'skills', 'hurry-up', 'SKILL.md'), 'mine\n');
  const r = f.cli(['install', '--host', 'all', '--scope', 'global', '--yes', '--json']);
  assert.equal(r.status, 4, r.stdout);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(
    [out.ok, out.error, out.results.map(x => x.host), out.failed.map(x => [x.host, x.code])],
    [false, { code: 'conflict', message: 'Installation failed for claude.' }, ['codex'], [['claude', 'conflict']]]
  );
  assert.equal(out.skipped.length, HOSTS.length - 2);
  const text = f.cli(['install', '--host', 'all', '--scope', 'global', '--yes']);
  assert.equal(text.status, 4);
  assert.match(text.stdout, /^claude: failed; A different hurry-up skill already exists/m);
  assert.equal(text.stderr, 'Installation failed for claude.\n');
});

// npx runs the package from a cache it may delete later. What the installer registers runs from Hurry Up's own copy
// (HURRYUP_HOME/payloads), never from the package it was run from.
for (const [label, sourceDirectory] of [
  ['a package runner cache', 'npx-cache'],
  ['a versioned checkout', 'github-installations/hurry-up/version-1/checkout']
])
  test(`an installation keeps working after ${label} is removed`, { skip: WINDOWS }, t => {
    const f = fixture(t, ['claude']),
      copy = join(f.dir, sourceDirectory, 'hurry-up');
    // What npm publishes (package.json files), with the dependencies the installer itself needs.
    for (const name of [...JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).files, 'package.json'])
      cpSync(join(REPO, name), join(copy, name), { recursive: true });
    symlinkSync(join(REPO, 'node_modules'), join(copy, 'node_modules'));
    const r = f.cli(['install', '--host', 'all', '--scope', 'global', '--yes', '--json'], join(copy, 'bin/hurry-up.mjs'));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const [installed] = JSON.parse(r.stdout).results;
    assert.equal(installed.host, 'claude');
    rmSync(join(f.dir, sourceDirectory), { recursive: true });
    const files = dir =>
      readdirSync(dir).flatMap(name => (statSync(join(dir, name)).isDirectory() ? files(join(dir, name)) : [join(dir, name)]));
    for (const file of [...installed.paths, ...files(f.env.HURRYUP_HOME)])
      assert.equal(readFileSync(file, 'utf8').includes(sourceDirectory), false, file);
    const settings = JSON.parse(readFileSync(join(f.env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8'));
    const [command] = settings.hooks.UserPromptSubmit.flatMap(entry => entry.hooks.map(h => h.command));
    const event = {
      session_id: 'root',
      prompt_id: 'prompt',
      cwd: f.dir,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'HURRY UP 5m\nFix the parser.'
    };
    const hook = spawnSync('/bin/sh', ['-c', command], {
      env: { ...f.env, PATH: `${f.env.PATH}:${process.env.PATH}` },
      cwd: f.dir,
      input: JSON.stringify(event),
      encoding: 'utf8'
    });
    assert.equal(hook.status, 0, hook.stderr);
    const guidance = JSON.parse(hook.stdout).hookSpecificOutput.additionalContext;
    assert.match(guidance, /^HURRYUP: Active limit: 5m/);
    assert.match(guidance, /hurry-up clock or hurry-up status --current/);
    assert.doesNotMatch(guidance, /hurryup_status/);
    assert.match(f.cli(['verify', '--host', 'claude', '--scope', 'global']).stdout, /^claude: Verified active/);
  });

test(
  'all discovers enabled T3 Stable and Nightly profiles once, preserves shadow links and leaves settings untouched',
  { skip: WINDOWS },
  t => {
    const f = fixture(t, ['claude', 'codex', 'antigravity']);
    const home = (f.env.T3CODE_HOME = join(f.dir, 't3'));
    const shared = join(f.dir, 'shared codex'),
      shadow = join(f.dir, 'shadow'),
      claude = join(f.dir, 'custom claude');
    for (const folder of [shared, shadow, claude]) mkdirSync(folder);
    for (const name of ['hooks.json', 'config.toml']) {
      writeFileSync(join(shared, name), name === 'hooks.json' ? '{}' : '');
      symlinkSync(join(shared, name), join(shadow, name));
    }
    symlinkSync(claude, join(f.dir, 'alias'));
    const settings = (state, providerInstances) => {
      const file = join(home, state, 'settings.json');
      mkdirSync(join(home, state), { recursive: true });
      const text = JSON.stringify({ providerInstances });
      writeFileSync(file, text);
      const before = statSync(file).mtimeMs;
      return () => {
        assert.equal(readFileSync(file, 'utf8'), text);
        assert.equal(statSync(file).mtimeMs, before);
      };
    };
    const stable = settings('userdata', {
      first: { driver: 'claudeAgent', enabled: true, config: { homePath: claude } },
      duplicate: { driver: 'claudeAgent', config: { homePath: join(f.dir, 'alias') } },
      default: { driver: 'claudeAgent' },
      off: { driver: 'claudeAgent', enabled: false, config: { homePath: join(f.dir, 'disabled') } },
      shadow: { driver: 'codex', config: { homePath: shared, shadowHomePath: shadow } },
      one: { driver: 'antigravity' },
      two: { driver: 'antigravity', enabled: true },
      disabled: { driver: 'antigravity', enabled: false }
    });
    const nightly = settings('dev', {
      shadow: { driver: 'codex', environment: [{ name: 'CODEX_HOME', value: shadow }] },
      custom: { driver: 'claudeAgent', environment: [{ name: 'CLAUDE_CONFIG_DIR', value: join(f.dir, 'nightly') }] }
    });
    const run = (command, ...extra) => f.cli([command, '--host', 'all', '--scope', 'global', '--yes', ...extra]);
    const r = run('install', '--mcp', '--json');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const { results } = JSON.parse(r.stdout);
    // A default T3 account ignores the standalone CLAUDE_CONFIG_DIR.
    assert.equal(results.length, 9);
    const account = name => join(home, 'userdata', 'providers', 'antigravity', createHash('sha256').update(name).digest('hex'), 'config');
    const expected = [
      f.env.CODEX_HOME,
      shared,
      f.env.CLAUDE_CONFIG_DIR,
      join(f.dir, '.claude'),
      claude,
      join(f.dir, 'nightly'),
      join(f.dir, '.gemini', 'config'),
      account('one'),
      account('two')
    ];
    assert.deepEqual(results.map(r => r.root).sort(), expected.sort());
    assert.ok(results.every(r => r.mcp && r.registered && r.config.mcp));
    assert.match(run('verify').stdout, /Needs approval.*\n.*CODEX_HOME='[^']+shared codex' codex.*\/hooks/);
    const codex = results.find(r => r.root === shared);
    assert.deepEqual(
      codex.approvals.map(a => a.home),
      [shared, shadow]
    );
    assert.match(readFileSync(join(shared, 'hooks.json'), 'utf8'), /codex-hook\.mjs/);
    assert.match(readFileSync(join(f.env.HURRYUP_HOME, 'installations', codex.installationId, 'codex-hook.mjs'), 'utf8'), /entry\.mjs/);
    for (const folder of [account('one'), account('two')]) assert.match(readFileSync(join(folder, 'hooks.json'), 'utf8'), /entry.mjs/);
    assert.equal(run('uninstall').status, 0);
    for (const name of ['hooks.json', 'config.toml']) assert.ok(lstatSync(join(shadow, name)).isSymbolicLink());
    stable();
    nightly();
  }
);

for (const host of ['claude', 'codex'])
  test(host + ' warns about the legacy plugin without writing a duplicate installation', { skip: WINDOWS }, t => {
    const f = fixture(t, [host]),
      claude = host === 'claude';
    const root = claude ? f.env.CLAUDE_CONFIG_DIR : f.env.CODEX_HOME;
    mkdirSync(root);
    const file = join(root, claude ? 'settings.json' : 'config.toml');
    const content = claude
      ? JSON.stringify({ enabledPlugins: { 'hurry-up@hurry-up': true } })
      : '[plugins."hurry-up@hurry-up"]\nenabled=true\n';
    writeFileSync(file, content);
    const result = f.cli(['install', '--host', host, '--scope', 'global', '--yes']);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(claude ? 'claude plugin uninstall hurry-up@hurry-up' : 'codex plugin remove hurry-up@hurry-up'));
    assert.equal(readFileSync(file, 'utf8'), content);
    assert.equal(existsSync(f.env.HURRYUP_HOME), false);
  });

test('a broken Codex profile fails separately while healthy profiles install', { skip: WINDOWS }, t => {
  const f = fixture(t, ['codex', 'claude']);
  const state = join(f.dir, '.t3', 'userdata'),
    broken = join(f.dir, 'broken');
  mkdirSync(state, { recursive: true });
  mkdirSync(broken);
  symlinkSync(join(f.dir, 'missing'), join(broken, 'hooks.json'));
  writeFileSync(
    join(state, 'settings.json'),
    JSON.stringify({
      providerInstances: {
        shadow: { driver: 'codex', config: { homePath: broken } }
      }
    })
  );
  const result = f.cli(['install', '--host', 'all', '--scope', 'global', '--yes', '--json']);
  assert.notEqual(result.status, 0);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(
    out.failed?.map(({ host, root }) => [host, root]),
    [['codex', broken]]
  );
  assert.deepEqual(
    out.results.map(r => [r.host, r.registered]),
    [
      ['codex', true],
      ['claude', true]
    ]
  );
  assert.ok(lstatSync(join(broken, 'hooks.json')).isSymbolicLink());
});

test('T3 Claude with explicit default home shares hooks but registers and verifies both MCP files', { skip: WINDOWS }, t => {
  const f = fixture(t, ['claude']);
  delete f.env.CLAUDE_CONFIG_DIR;
  const state = join(f.dir, '.t3', 'userdata'),
    root = join(f.dir, '.claude');
  mkdirSync(state, { recursive: true });
  writeFileSync(
    join(state, 'settings.json'),
    JSON.stringify({
      providerInstances: {
        explicit: { driver: 'claudeAgent', config: { homePath: '~/.claude' } }
      }
    })
  );
  const run = (command, ...args) => {
    const broken = command === 'verify-broken';
    const r = f.cli([broken ? 'verify' : command, '--host', 'all', '--scope', 'global', '--yes', '--json', ...args]);
    assert.equal(r.status, broken ? 4 : 0, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).ok, !broken);
    return JSON.parse(r.stdout).results.filter(r => r.host === 'claude');
  };
  const results = run('install', '--mcp');
  assert.equal(results.length, 1);
  assert.equal(JSON.parse(readFileSync(join(root, 'settings.json'))).hooks.PreToolUse.length, 1);
  const standalone = join(f.dir, '.claude.json'),
    profile = join(root, '.claude.json');
  const original = readFileSync(standalone, 'utf8');
  assert.ok(JSON.parse(original).mcpServers.hurryup);
  assert.deepEqual(JSON.parse(readFileSync(profile, 'utf8')), JSON.parse(original));
  for (const path of [standalone, profile]) {
    writeFileSync(path, '{}');
    assert.equal(run('verify-broken')[0].mcpVerified, false);
    writeFileSync(path, original);
  }
  assert.equal(run('verify')[0].mcpVerified, true);
  run('install');
  for (const path of [standalone, profile]) assert.equal(existsSync(path), false);
  run('install', '--mcp');
  run('uninstall');
  for (const path of [standalone, profile]) assert.equal(existsSync(path), false);
});

test(
  'a temporary install provides trusted session commands without a global CLI and hands them to the remaining host',
  { skip: WINDOWS },
  t => {
    const f = fixture(t, ['claude', 'codex']);
    const copy = join(f.dir, 'temporary'),
      launcher = join(f.dir, '.hurry-up', 'bin', 'hurry-up.mjs');
    symlinkSync(process.execPath, join(f.env.PATH, 'node'));
    for (const name of [...JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).files, 'package.json'])
      cpSync(join(REPO, name), join(copy, name), { recursive: true });
    symlinkSync(join(REPO, 'node_modules'), join(copy, 'node_modules'));
    const run = (command, host, bin, ...extra) => {
      const r = f.cli([command, '--host', host, '--scope', 'global', '--yes', '--json', ...extra], bin);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return JSON.parse(r.stdout).results[0];
    };
    const temporary = join(copy, 'bin/hurry-up.mjs');
    const first = run('install', 'codex', temporary);
    assert.ok(existsSync(launcher));
    const inode = statSync(launcher).ino;
    writeFileSync(join(copy, 'integrations', 'version.txt'), 'second build');
    const second = run('install', 'claude', temporary);
    assert.notEqual(first.payloadHash, second.payloadHash);
    rmSync(copy, { recursive: true });
    assert.equal(existsSync(join(f.env.PATH, 'hurry-up')), false);
    run('install', 'codex', undefined, '--mcp');
    run('uninstall', 'codex');
    assert.equal(statSync(launcher).ino, inode);
    assert.ok(second.registered && first.registered);
    // Discard the unused payload too. The launcher must locate the surviving installation.
    rmSync(join(f.env.HURRYUP_HOME, 'payloads', first.payloadHash), { recursive: true });
    const directory = join(f.env.HURRYUP_HOME, 'installations', second.installationId);
    const payload = JSON.parse(readFileSync(join(directory, 'receipt.json'))).payload;
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import { Controller } from './integrations/common.mjs';
    import { hook } from './integrations/hooks.mjs';
    import { sessionCommand } from './integrations/shell.mjs';
    import { readFileSync } from 'node:fs';
    import { spawnSync } from 'node:child_process';
    import assert from 'node:assert/strict';
    const config = JSON.parse(readFileSync(process.argv[1]));
    const c = new Controller(config);
    for (const command of ['node ~/.hurry-up/bin/hurry-up.mjs clock && ls', 'node ~/other/hurry-up.mjs clock', 'node "~/.hurry-up/bin/hurry-up.mjs" clock'])
      assert.equal(sessionCommand('Bash',{command},config.launcherIdentity),null);
    c.hostLookup = null;
    c.t3Found = null;
    const event = {session_id:'root',prompt_id:'turn',cwd:process.cwd()};
    await hook(c,{...event,hook_event_name:'UserPromptSubmit',prompt:'Finish in five minutes.'});
    for(const args of ['arm --cap 5m','clock','status --current']) {
      const command = 'node ~/.hurry-up/bin/hurry-up.mjs ' + args;
      const out = await hook(c,{...event,hook_event_name:'PreToolUse',tool_use_id:args,tool_name:'Bash',tool_input:{command}});
      const approved = out.hookSpecificOutput.updatedInput.command;
      const reply = spawnSync('/bin/sh',['-c',approved],{encoding:'utf8'});
      assert.equal(reply.status,0,reply.stderr);
      assert.match(reply.stdout,args.startsWith('arm') ? /Active limit: 5m/ : /active · stop-and-report/);
      assert.notEqual(spawnSync('/bin/sh',['-c',approved]).status,0);
    }
    await hook(c,{...event,hook_event_name:'SessionEnd'});
  `,
        join(directory, 'installation.json')
      ],
      { cwd: payload, env: f.env, encoding: 'utf8' }
    );
    assert.equal(result.status, 0, result.stderr);
    run('uninstall', 'claude');
    assert.equal(existsSync(launcher), false);
  }
);

test('session-only command help works outside a session', t => {
  const f = fixture(t, []);
  for (const name of ['clock', 'arm']) {
    const result = f.cli([name, '--help']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /session/i);
    assert.match(result.stdout, new RegExp('hurry-up ' + name));
  }
});

test('update uses saved profile settings, isolates damaged receipts and honors explicit overrides and filters', { skip: WINDOWS }, t => {
  const f = fixture(t, ['codex', 'claude']);
  const run = (...args) => {
    const result = f.cli([...args, '--json']);
    return { exit: result.status, ...JSON.parse(result.stdout) };
  };
  const first = run(
    'install',
    '--all',
    '--yes',
    '--mode',
    'nudge',
    '--price-as',
    'openai',
    '--cadence',
    'fixed',
    '--interval',
    '31',
    '--mcp'
  );
  assert.equal(first.exit, 0, first.error?.message);
  assert.equal(first.results.length, 2);
  const [codex, claude] = first.results;
  const path = profile => join(f.env.HURRYUP_HOME, 'installations', profile.installationId, 'receipt.json');
  const original = readFileSync(path(codex), 'utf8');
  const preview = run('update', '--dry-run', '--activation', 'automatic', '--host', 'codex');
  assert.equal(preview.counts.updated, 1);
  assert.equal(preview.results[0].approvalImpact, 'preserved');
  assert.equal(readFileSync(path(codex), 'utf8'), original);
  const changed = run('update', '--yes', '--activation', 'automatic', '--host-home', codex.root, '--host', 'codex');
  assert.equal(changed.exit, 0);
  assert.equal(changed.results[0].config.activation, 'automatic');
  assert.equal(changed.results[0].config.mcp, true);
  assert.equal(changed.results[0].config.mode, 'finish');
  assert.equal(changed.results[0].config.priceAs, 'openai');
  assert.equal(changed.results[0].config.runtimeConfig.intervalMs, 31000);
  assert.equal(JSON.parse(readFileSync(path(claude))).options.activation, 'both');
  assert.equal(run('update', '--yes').counts.unchanged, 2);
  writeFileSync(path(codex), '{"secret":"do-not-print"');
  for (const args of [['status'], ['verify'], ['recover', '--host', 'all', '--scope', 'global', '--dry-run'], ['update', '--yes']]) {
    const out = run(...args);
    assert.ok(
      out.results.some(item => item.host === 'claude' && item.registered),
      args.join(' ')
    );
    assert.ok(out.failed.length);
    assert.doesNotMatch(JSON.stringify(out), /do-not-print/);
    if (args[0] === 'verify') assert.notEqual(out.exit, 0);
    if (args[0] === 'update') assert.equal(out.counts.failed, 1);
  }
  writeFileSync(path(codex), 'null');
  const partial = run('update', '--yes', '--activation', 'automatic');
  assert.equal(partial.counts.updated, 1, 'a malformed peer must not break shared ownership lookup');
  assert.equal(partial.counts.failed, 1);
  assert.equal(partial.results[0].host, 'claude');
  const healthy = JSON.parse(readFileSync(path(claude)));
  assert.ok(healthy.shared.some(e => e.launcher));
  assert.ok(!healthy.edits.some(e => e.launcher));
});

test('prune deletes only verified unreferenced payloads and stops on incomplete state', { skip: WINDOWS }, t => {
  const f = fixture(t, ['codex']);
  const scope = ['--host', 'codex', '--scope', 'global', '--yes', '--json'];
  const first = JSON.parse(f.cli(['install', ...scope]).stdout).results[0];
  const directory = join(f.env.HURRYUP_HOME, 'installations', first.installationId);
  const prune = flag => JSON.parse(f.cli(['prune', flag, '--json']).stdout);
  assert.equal(f.cli(['prune']).status, 64);
  assert.deepEqual(prune('--dry-run').candidates, []);
  const receipt = join(directory, 'receipt.json'),
    original = readFileSync(receipt);
  writeFileSync(receipt, 'broken');
  assert.equal(prune('--yes').ok, false);
  assert.ok(existsSync(first.payload));
  writeFileSync(receipt, original);
  assert.equal(f.cli(['uninstall', ...scope]).status, 0);
  const journal = join(directory, 'journal.json');
  writeFileSync(journal, '{}');
  assert.equal(prune('--yes').ok, false);
  assert.ok(existsSync(first.payload));
  rmSync(journal);
  assert.deepEqual(prune('--dry-run').candidates, [first.payload]);
  assert.ok(existsSync(first.payload));
  assert.deepEqual(prune('--yes').removed, [first.payload]);
  assert.equal(existsSync(first.payload), false);
});

test('bad T3 settings stay private and do not hide usable CLI profiles', { skip: WINDOWS }, t => {
  const f = fixture(t, ['pi']);
  const state = join(f.dir, '.t3', 'userdata');
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'settings.json'), '{"providerInstances":{"secret":"do-not-print"');
  const result = f.cli(['install', '--all', '--yes', '--json']);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout + result.stderr, /do-not-print/);
  const out = JSON.parse(result.stdout);
  assert.ok(out.results.some(item => item.host === 'pi' && item.registered));
  assert.match(out.failed[0].message, /T3 Code profiles/);
});

test('update selects disabled T3 profiles by saved name and project installs by their own path', { skip: WINDOWS }, t => {
  const f = fixture(t, ['codex']);
  const state = join(f.dir, '.t3', 'userdata'),
    custom = join(f.dir, 'custom'),
    project = join(f.dir, 'project');
  mkdirSync(state, { recursive: true });
  mkdirSync(project);
  const settings = join(state, 'settings.json');
  const profile = { driver: 'codex', displayName: 'Work account', config: { homePath: custom } };
  writeFileSync(settings, JSON.stringify({ providerInstances: { work: profile } }));
  const run = (...args) => {
    const r = f.cli([...args, '--yes', '--json']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  };
  assert.equal(run('install', '--all').results.length, 2);
  run('install', '--scope', 'project', '--project', project, '--host', 'codex');
  writeFileSync(settings, JSON.stringify({ providerInstances: { work: { ...profile, enabled: false } } }));
  const account = run('update', '--profile', 'Work account', '--price-as', 'openai');
  assert.deepEqual(
    account.results.map(r => r.root),
    [custom]
  );
  assert.equal(account.counts.updated, 1);
  const updated = run('update', '--project', project, '--mode', 'nudge');
  assert.equal(updated.results.length, 1);
  assert.equal(updated.results[0].project, project);
  assert.equal(updated.results[0].config.priceAs, undefined);
  assert.equal(updated.results[0].config.mode, 'finish');
  assert.equal(run('update', '--dry-run').counts.unchanged, 3);
});
