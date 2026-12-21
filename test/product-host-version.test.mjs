import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Controller, packageVersion } from '../integrations/common.mjs';
import { hook } from '../integrations/hooks.mjs';
import { contract } from '../integrations/registry.mjs';
import { install, status } from '../installer/lifecycle.mjs';
import { main } from '../installer/cli.mjs';
import { setDeadline } from '../src/store.mjs';
import { privateTemp } from './private-temp.mjs';

function temp(t) {
  const dir = privateTemp('hurryup-host-version ');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const configFor = (dir, host) => ({
  version: 1,
  installationId: 'v',
  host,
  hostVersion: contract(host).versions.at(-1),
  payloadHash: 'b',
  directory: dir,
  runtimeDirectory: join(dir, 'runtime'),
  activation: 'both',
  config: {},
  capabilities: contract(host).capabilities
});
const clockOptions = {
  now: () => ({ wall: 1000, mono: 1000, boot: 'boot' }),
  fetcher: async () => {
    throw new Error('no network');
  }
};

test('status names an untested running CLI version', async t => {
  const dir = temp(t),
    env = { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: join(dir, 'claude'), HURRYUP_HOME: join(dir, 'state') };
  const options = { host: 'claude', scope: 'global', project: dir, activation: 'both', mode: 'finish', runtimeConfig: { mode: 'finish' } };
  const at = (version, available = version !== null) => ({
    env,
    discovery: () => ({
      host: 'claude',
      version,
      available,
      checked: contract('claude').versions.includes(version),
      contract: contract('claude')
    })
  });
  install(options, at('2.1.281'));
  const upgraded = status(options, at('2.1.999'));
  assert.equal(upgraded.hostSupported, false);
  assert.deepEqual(upgraded.checkedVersions, ['2.1.222', '2.1.281', '2.1.301', '2.1.310', '2.1.316', '2.1.332', '2.1.346']);
  assert.match(
    upgraded.actions[0],
    /^UNTESTED CLI VERSION: claude 2\.1\.999 is installed; this Hurry Up was tested with 2\.1\.222, 2\.1\.281, 2\.1\.301, 2\.1\.310, 2\.1\.316, 2\.1\.332, 2\.1\.346\. Its limits are enforced anyway/
  );
  assert.equal(status(options, at('2.1.281')).hostSupported, true);
  assert.match(status(options, at('2.1.222')).actions.join('\n'), /changed from 2\.1\.281 to 2\.1\.222, a tested version/);
  assert.match(status(options, at('2.1.300-beta.1')).actions[0], /^UNTESTED CLI VERSION: claude 2\.1\.300-beta\.1 is installed/);
  assert.equal(status(options, at(null)).hostSupported, null);
  assert.match(status(options, at(null)).actions.join('\n'), /could not be found to check its version/);
  assert.match(status(options, at(null, true)).actions.join('\n'), /The claude CLI was found, but Hurry Up could not read its version\./);
});

test("Claude Code: the transcript's latest version row is read at prompt capture; an untested one is named, not refused", async t => {
  for (const [version, untested] of [
    ['2.1.999', true],
    ['2.1.281', false],
    ['2.1.310', false],
    ['2.1.316', false],
    ['2.1.332', false],
    ['2.1.346', false]
  ]) {
    const dir = temp(t),
      transcript = join(dir, 'session.jsonl');
    writeFileSync(
      transcript,
      JSON.stringify({ type: 'user', sessionId: 'root', version: '2.1.281', uuid: 'a' }) +
        '\n' +
        JSON.stringify({ type: 'system', sessionId: 'root', version, uuid: 'b' }) +
        '\n'
    );
    const c = new Controller(configFor(dir, 'claude'), clockOptions);
    const out = await hook(c, {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'root',
      prompt_id: 'p1',
      transcript_path: transcript,
      prompt: 'HURRY UP 5m\nFix it.'
    });
    assert.equal(
      /Hurry Up has not been tested with claude 2\.1\.999 .* and enforces this limit anyway/.test(out.hookSpecificOutput.additionalContext),
      untested,
      version
    );
    const tool = await hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: 'root',
      prompt_id: 'p1',
      transcript_path: transcript,
      tool_name: 'Bash',
      tool_use_id: 'w'
    });
    assert.equal(tool.hookSpecificOutput?.permissionDecision, undefined, version);
  }
});

test(
  "Codex: the running program's version is read, not the version that started a resumed session; each build is asked once",
  { skip: process.platform === 'win32' },
  async t => {
    const dir = temp(t),
      transcript = join(dir, 'session.jsonl'),
      program = join(dir, 'codex'),
      asked = join(dir, 'asked');
    writeFileSync(
      transcript,
      JSON.stringify({ type: 'session_meta', payload: { id: 'root', session_id: 'root', cli_version: '0.147.0' } }) + '\n'
    );
    writeFileSync(program, `#!/bin/sh\necho x >> '${asked}'\necho "codex-cli 0.161.0"\n`, { mode: 0o755 });
    const prompt = async (found, turn) => {
      const c = new Controller(configFor(dir, 'codex'), clockOptions);
      c.t3Found = null;
      c.hostLookup = () => found;
      const out = await hook(c, {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'root',
        turn_id: turn,
        transcript_path: transcript,
        prompt: 'HURRY UP 5m\nFix it.'
      });
      await hook(c, { hook_event_name: 'Stop', session_id: 'root', turn_id: turn, transcript_path: transcript });
      return out.hookSpecificOutput.additionalContext;
    };
    assert.match(
      await prompt({ pid: process.pid, executable: program }, 't1'),
      /Hurry Up has not been tested with codex 0\.161\.0 .* and enforces this limit anyway/
    );
    assert.match(await prompt({ pid: process.pid, executable: program }, 't2'), /not been tested with codex 0\.161\.0 /);
    assert.equal(readFileSync(asked, 'utf8'), 'x\n');
    // Where the running program is not found, the session file's version is read.
    assert.doesNotMatch(await prompt(null, 't3'), /not been tested/);
  }
);
test(
  'Codex: a program slower to print its version than the hook has time left is not waited for, and is asked again later',
  { skip: process.platform === 'win32' },
  async t => {
    const dir = temp(t),
      program = join(dir, 'codex'),
      slow = join(dir, 'slow'),
      asked = join(dir, 'asked');
    writeFileSync(slow, '');
    writeFileSync(
      program,
      `#!/bin/sh\necho x >> '${asked}'\nif [ -e '${slow}' ]; then rm '${slow}'; sleep 3; fi\necho "codex-cli 0.161.0"\n`,
      { mode: 0o755 }
    );
    const running = () => {
      const c = new Controller(configFor(dir, 'codex'), clockOptions);
      c.hostLookup = () => ({ pid: process.pid, executable: program });
      return c.runningVersion();
    };
    setDeadline(performance.now() + 1200);
    const started = performance.now();
    try {
      assert.equal(running(), null);
    } finally {
      setDeadline();
    }
    assert.ok(performance.now() - started < 1100);
    assert.equal(running(), '0.161.0');
    assert.equal(running(), '0.161.0');
    assert.equal(readFileSync(asked, 'utf8'), 'x\nx\n');
  }
);
test('packageVersion reads the nearest matching npm package above a host script', t => {
  const dir = temp(t),
    bin = join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'lib');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'bin.js'), '');
  writeFileSync(
    join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json'),
    JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '9.9.9' })
  );
  writeFileSync(join(bin, 'package.json'), JSON.stringify({ type: 'module' }));
  assert.equal(packageVersion(join(bin, 'bin.js'), ['@earendil-works/pi-coding-agent']), '9.9.9');
  assert.equal(packageVersion(join(bin, 'bin.js'), ['@other/package']), null);
  assert.equal(packageVersion(join(dir, 'missing.js'), ['@earendil-works/pi-coding-agent']), null);
});

test('the status text line leads with an untested CLI version', async t => {
  // Windows: a .cmd shim, as npm installs the claude command there (it runs through cmd.exe).
  const dir = temp(t),
    fake = join(dir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  writeFileSync(fake, process.platform === 'win32' ? '@echo 2.1.999 (Claude Code)\r\n' : '#!/bin/sh\necho "2.1.999 (Claude Code)"\n', {
    mode: 0o755
  });
  const env = { HOME: process.env.HOME, HURRYUP_HOME: process.env.HURRYUP_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  Object.assign(process.env, { HOME: dir, HURRYUP_HOME: join(dir, 'state'), CLAUDE_CONFIG_DIR: join(dir, 'claude-home') });
  t.after(() => {
    for (const [k, v] of Object.entries(env))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });
  install(
    {
      host: 'claude',
      scope: 'global',
      project: dir,
      activation: 'both',
      mode: 'finish',
      runtimeConfig: { mode: 'finish' },
      executable: fake
    },
    { discovery: () => ({ host: 'claude', version: '2.1.281', available: true, checked: true, contract: contract('claude') }) }
  );
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = chunk => {
    out.push(String(chunk));
    return true;
  };
  try {
    assert.equal(await main(['status', '--host', 'claude', '--scope', 'global', '--executable', fake]), 0);
  } finally {
    process.stdout.write = write;
  }
  assert.match(
    out.join(''),
    /^claude: UNTESTED CLI VERSION 2\.1\.999 \(tested: 2\.1\.222, 2\.1\.281, 2\.1\.301, 2\.1\.310, 2\.1\.316, 2\.1\.332, 2\.1\.346\), limits enforced anyway; Installed;/
  );
});

test('discovery reports a version the contract does not name whole as the CLI prints it, never as the tested one it starts with', async t => {
  const { discover } = await import('../integrations/registry.mjs');
  const dir = temp(t);
  for (const [printed, version] of [
    ['codex-cli 0.160.0', '0.160.0'],
    ['codex-cli 0.161.0-alpha.1', '0.161.0-alpha.1'],
    ['codex-cli 0.160.0+vendor.1', '0.160.0+vendor.1'],
    ['codex-cli 0.160.0dev', '0.160.0dev'],
    ['codex-cli unknown', null]
  ]) {
    const fake = join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
    writeFileSync(fake, process.platform === 'win32' ? `@echo ${printed}\r\n` : `#!/bin/sh\necho "${printed}"\n`, { mode: 0o755 });
    const found = discover('codex', fake);
    assert.equal(found.version, version, printed);
    assert.equal(found.checked, version === '0.160.0', printed);
    assert.equal(found.available, true);
  }
});

test('a CLI version is read as a whole: a longer version starting with a checked one is not that version (review)', async () => {
  const { versionIn } = await import('../integrations/registry.mjs');
  const pattern = host => contract(host).versionPattern;
  assert.equal(versionIn('1.18.27-beta.1\n', pattern('opencode')), null);
  assert.equal(versionIn('opencode v2.2.5\n', pattern('opencode')), '2.2.5');
  assert.deepEqual(
    contract('opencode').versions,
    ['1.18.27', '1.19.1', '1.19.4', '1.19.6', '2.0.29', '2.0.30', '2.1.4', '2.2.5', '2.5.1'],
    'every checked OpenCode version stays supported'
  );
  assert.equal(versionIn('codex-cli 0.147.0-alpha.2\n', pattern('codex')), null);
  assert.equal(versionIn('codex-cli 0.147.0\n', pattern('codex')), '0.147.0');
  assert.equal(versionIn('codex-cli 0.157.0\n', pattern('codex')), '0.157.0');
  assert.deepEqual(
    contract('codex').versions,
    ['0.147.0', '0.157.0', '0.160.0', '0.163.0', '0.164.0', '0.166.0', '0.177.1', '0.177.3'],
    'every checked Codex version stays supported'
  );
  assert.equal(versionIn('2.1.281 (Claude Code)\n', pattern('claude')), '2.1.281');
  assert.equal(versionIn('11.2.1.281\n', pattern('claude')), null);
  assert.equal(versionIn('GitHub Copilot CLI Version 1.0.125\n', pattern('copilot')), '1.0.125');
  assert.equal(versionIn('GitHub Copilot CLI Version 1.0.125-beta.1\n', pattern('copilot')), null);
  assert.equal(versionIn('2026.10.01-e373342\n', pattern('cursor')), '2026.10.01-e373342');
  assert.equal(versionIn('1.7.2\nabc123\narm64\n', pattern('cursor')), '1.7.2');
  assert.equal(versionIn('1.7.2-beta.1\n', pattern('cursor')), null);
});

test(
  'Cursor discovery falls back to `cursor agent --version` when `cursor --version` rejects without Cursor IDE',
  { skip: process.platform === 'win32' },
  async t => {
    const { discover } = await import('../integrations/registry.mjs');
    const dir = temp(t),
      fake = join(dir, 'cursor');
    writeFileSync(
      fake,
      '#!/bin/sh\nif [ "$1" = "agent" ] && [ "$2" = "--version" ]; then echo "2026.10.01-e373342"; exit 0; fi\necho "Use cursor agent" >&2; exit 1\n',
      { mode: 0o755 }
    );
    const found = discover('cursor', fake);
    assert.equal(found.available, true);
    assert.equal(found.version, '2026.10.01-e373342');
    assert.equal(found.checked, false);

    // Also falls back to `cursor-agent --version` on PATH when `cursor` itself is absent.
    const binDir = temp(t);
    writeFileSync(join(binDir, 'cursor-agent'), '#!/bin/sh\necho "2026.10.01-e373342"\n', { mode: 0o755 });
    const alt = discover('cursor', 'cursor', { ...process.env, PATH: binDir });
    assert.equal(alt.available, true);
    assert.equal(alt.executable, 'cursor-agent');
    assert.equal(alt.version, '2026.10.01-e373342');
    assert.equal(alt.checked, false);
  }
);
