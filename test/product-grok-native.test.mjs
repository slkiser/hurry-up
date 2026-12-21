import { pinnedCLI } from './pinned-cli.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync, mkdirSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { install, uninstall, status } from '../installer/lifecycle.mjs';
import { contract } from '../integrations/registry.mjs';
import { fakeProvider } from '../bench/fake-provider.mjs';
import { toolSpecs, fixtureArguments } from '../bench/fixture-script.mjs';
import { privateTemp } from './private-temp.mjs';

// The released Grok Build binary (isolated bench copy, test/acceptance/install-bench-clis.mjs) against a local scripted model,
// kernel-confined to loopback (macOS sandbox-exec). No network, no provider, no x.ai account. Grok's own hooks directory,
// ~/.claude/settings.json compatibility and ~/.claude.json MCP servers all load exactly as for a user.

async function session(t, GROK, hosts, prompt, { child = false, statusCall = false, searchTools = false } = {}) {
  const dir = privateTemp('hurryup-grok-native-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, 'work');
  mkdirSync(work);
  writeFileSync(join(work, 'TASK.md'), 'Read me.\n');
  const env = { PATH: process.env.PATH, HOME: dir, TERM: 'dumb', BENCH_KEY: 'loopback-only', HURRYUP_HOME: join(dir, 'state') };
  const installs = {};
  for (const host of hosts) {
    const options = {
      mcp: true,
      host,
      scope: 'global',
      project: work,
      activation: 'both',
      mode: 'finish',
      runtimeConfig: { mode: 'finish' }
    };
    const deps = {
      env: { ...env, CLAUDE_CONFIG_DIR: undefined },
      discovery: () => ({ host, version: contract(host).versions.at(-1), available: true, checked: true, contract: contract(host) })
    };
    delete deps.env.CLAUDE_CONFIG_DIR;
    const r = install(options, deps);
    installs[host] = { options, deps, directory: join(env.HURRYUP_HOME, 'installations', r.installationId) };
  }
  let spawned = false;
  const fake = await fakeProvider({
    protocol: 'chat-completions',
    model: 'fixture-model',
    script: body => {
      const specs = toolSpecs(body),
        names = [...specs.keys()],
        text = JSON.stringify(body.messages ?? []);
      if (names.includes('session_title')) return { tool: { name: 'session_title', arguments: { title: 'Fixture' } } };
      const isChild = text.includes('CHILDMARK'),
        results = (body.messages ?? []).filter(m => m.role === 'tool').length;
      // Grok defers MCP tools behind search_tool: searching shows exactly which MCP tools this session can call.
      if (searchTools && !(body.messages ?? []).some(m => m.role === 'tool'))
        return { tool: { name: 'search_tool', arguments: { query: 'hurryup status control fixture probe', limit: 20 } } };
      if (statusCall && !spawned) {
        spawned = true;
        return { tool: { name: 'use_tool', arguments: { tool_name: 'hurryup-grok__hurryup_status', tool_input: {} } } };
      }
      if (child && !isChild && !spawned) {
        spawned = true;
        return {
          tool: {
            name: 'spawn_subagent',
            arguments: { prompt: 'CHILDMARK read TASK.md and report.', description: 'fixture child', background: false }
          }
        };
      }
      if (results === 0 || (isChild && results === 0))
        return { tool: { name: 'read_file', arguments: fixtureArguments(specs.get('read_file')) } };
      return { text: isChild ? 'Child done.' : 'Done.' };
    }
  });
  t.after(() => fake.close());
  if (searchTools) {
    // Positive control: a second MCP server in the same ~/.claude.json the Claude installation registered its server in.
    const file = join(dir, '.claude.json'),
      json = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    (json.mcpServers ??= {})['fixture-probe'] = {
      type: 'stdio',
      command: process.execPath,
      args: [fileURLToPath(new URL('./fixtures/mcp-probe-server.mjs', import.meta.url))]
    };
    writeFileSync(file, JSON.stringify(json, null, 2));
  }
  mkdirSync(join(dir, '.grok'), { recursive: true });
  const config = join(dir, '.grok', 'config.toml'),
    prior = existsSync(config) ? readFileSync(config, 'utf8') : '';
  writeFileSync(
    config,
    `[models]\ndefault = "bench"\nsession_summary = "bench"\n\n[model.bench]\nmodel = "fixture-model"\nbase_url = "${fake.baseURL}"\nenv_key = "BENCH_KEY"\napi_backend = "chat_completions"\ncontext_window = 128000\n` +
      prior
  );
  const port = new URL(fake.baseURL).port;
  const policy = `(version 1) (allow default) (deny network*) (allow network-outbound (remote ip "localhost:${port}")) (allow network-inbound (local ip "localhost:*"))`;
  const run = await new Promise(resolve => {
    const c = spawn('/usr/bin/sandbox-exec', ['-p', policy, GROK, '-p', prompt, '--output-format', 'json', '--yolo', '--no-auto-update'], {
      cwd: work,
      env
    });
    let out = '';
    c.stdout.on('data', d => {
      out += d;
    });
    c.stderr.on('data', () => {});
    const timer = setTimeout(() => c.kill('SIGKILL'), 120000);
    c.on('close', code => {
      clearTimeout(timer);
      resolve({ code, out, pid: c.pid });
    });
  });
  const main = fake.requests.filter(q => !(q.body.tools ?? []).some(x => (x.function?.name ?? x.name) === 'session_title'));
  const rows = host => {
    const f = join(installs[host].directory, 'runtime', 'observations.jsonl');
    return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').map(JSON.parse) : [];
  };
  // Grok's own session log: the hook runs and the notes it showed the user.
  const updates = () => {
    const out = [];
    const walk = d => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name === 'updates.jsonl') out.push(readFileSync(p, 'utf8'));
      }
    };
    walk(join(dir, '.grok', 'sessions'));
    return out.join('\n');
  };
  const records = host => {
    const d = join(installs[host].directory, 'runtime', 'turns');
    return existsSync(d) ? readdirSync(d).map(f => JSON.parse(readFileSync(join(d, f), 'utf8')).value) : [];
  };
  return { run, main, rows, records, installs, dir, updates, requestText: i => JSON.stringify(main[i]?.body ?? {}) };
}

// Every checked version: 1.0.45 (whose source was read), and 1.0.44, 1.0.60 and 1.0.70 (checked by these same loopback runs only).
for (const version of contract('grok').versions) {
  const GROK = pinnedCLI(`grok/grok-${version}`);
  const skip =
    process.platform !== 'darwin'
      ? 'loopback confinement needs macOS sandbox-exec'
      : !existsSync(GROK) && `Grok Build ${version} is not installed under .bench-local`;
  test(
    `real Grok Build ${version} with Hurry Up for Grok: the announcement reaches the model with the first tool result; the turn finishes`,
    { skip },
    async t => {
      const s = await session(t, GROK, ['grok'], 'HURRY UP 5m\nread TASK.md and summarize it.');
      assert.equal(s.run.code, 0, s.run.out);
      assert.ok(s.main.length >= 2);
      assert.doesNotMatch(s.requestText(0), /HURRYUP: Active limit/, 'Grok offers no channel before the first request');
      assert.match(s.requestText(1), /HURRYUP: Active limit: 5m/, 'it arrives with the first tool result');
      const rows = s.rows('grok');
      assert.equal(rows.filter(r => r.kind === 'activation' && r.active).length, 1);
      assert.ok(rows.some(r => r.kind === 'finish'));
      // The hook's parent is the Grok process (sandbox-exec execs it in place): recorded so a request it leaves open stops
      // blocking uninstall once it exits.
      const hosts = s.records('grok').flatMap(r => Object.values(r.hosts ?? {}));
      assert.ok(hosts.length > 0 && hosts.every(h => h.pid === s.run.pid), 'the recorded host process is Grok itself');
      const { options, deps } = s.installs.grok;
      assert.equal(status(options, deps).active, false);
      assert.equal(uninstall(options, deps).registered, false);
    }
  );

  test(
    `real Grok Build ${version} with a helper: the helper is attached, reminded under the shared limit, and finished`,
    { skip },
    async t => {
      const s = await session(t, GROK, ['grok'], 'HURRY UP 5m\nuse a helper to read TASK.md.', { child: true });
      assert.equal(s.run.code, 0, s.run.out);
      const rows = s.rows('grok');
      assert.equal(rows.filter(r => r.kind === 'attach').length, 1);
      assert.ok(
        s.main.some(q => JSON.stringify(q.body).includes('CHILDMARK') && JSON.stringify(q.body).includes('You are a helper sharing')),
        'the helper was told it shares the limit'
      );
      assert.equal(new Set(rows.filter(r => r.kind === 'finish').map(r => r.participant)).size, 2);
    }
  );

  test(
    `real Grok Build ${version} with Hurry Up for Claude Code only: Grok runs Claude's hooks, nothing is blocked, recorded or shown to the model`,
    { skip },
    async t => {
      const s = await session(t, GROK, ['claude'], 'HURRY UP 5m\nread TASK.md and summarize it.', { searchTools: true });
      assert.equal(s.run.code, 0, s.run.out);
      assert.ok(s.main.length >= 3, 'the tools ran: nothing was blocked');
      assert.ok(!s.main.some(q => JSON.stringify(q.body).includes('HURRYUP')), 'no Hurry Up text reached the model');
      // The Claude installation's MCP server lists no tools in Grok: none in any request's tool list, none announced, none found.
      for (const q of s.main)
        assert.deepEqual(
          (q.body.tools ?? []).map(x => x.function?.name ?? x.name).filter(n => /hurryup/i.test(n)),
          []
        );
      assert.match(s.requestText(0), /MCP server connected:\\n- fixture-probe \(1 tool\)/, 'Grok loaded the MCP servers in ~/.claude.json');
      assert.doesNotMatch(s.requestText(0), /- hurryup \(/);
      const found = JSON.parse(s.main[1].body.messages.find(m => m.role === 'tool').content);
      assert.deepEqual(
        found.results.flatMap(r => r.tools.map(x => x.tool_name)),
        ['fixture-probe__fixture_probe_tool'],
        "only the control server's tool exists"
      );
      assert.equal(found.total_hidden_tools, 1);
      assert.deepEqual(s.rows('claude'), []);
      assert.equal(existsSync(join(s.installs.claude.directory, 'loaded.json')), false);
      assert.ok(
        s.updates().includes("Hurry Up isn't installed for Grok Build"),
        'the Claude hook ran in Grok and showed the user its note'
      );
    }
  );

  test(`real Grok Build ${version} with Hurry Up for both: exactly one installation acts in Grok`, { skip }, async t => {
    const s = await session(t, GROK, ['claude', 'grok'], 'HURRY UP 5m\nread TASK.md and summarize it.');
    assert.equal(s.run.code, 0, s.run.out);
    assert.equal((s.requestText(1).match(/HURRYUP: Active limit/g) ?? []).length, 1, 'one announcement, not two');
    assert.deepEqual(s.rows('claude'), []);
    assert.equal(s.rows('grok').filter(r => r.kind === 'capture').length, 1);
    assert.ok(!s.updates().includes("isn't installed for Grok Build"), 'no note when Grok has its own installation');
    assert.match(s.updates(), /HURRYUP: Active limit/, 'the user saw the announcement note');
  });

  test(`real Grok Build ${version}: hurryup_status through use_tool is answered by the hook with the current limit`, { skip }, async t => {
    const s = await session(t, GROK, ['grok'], 'HURRY UP 5m\ncheck the status, then answer.', { statusCall: true });
    assert.equal(s.run.code, 0, s.run.out);
    assert.match(s.requestText(1), /Elapsed/, 'the status text reached the model');
    assert.ok(
      s.rows('grok').every(r => r.kind !== 'boundary' || !/hurryup/.test(r.eventId)),
      'a status call is not task work'
    );
  });
}
