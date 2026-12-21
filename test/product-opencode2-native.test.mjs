import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { pinnedCLI } from './pinned-cli.mjs';
import { install, uninstall, status } from '../installer/lifecycle.mjs';
import { contract, discover } from '../integrations/registry.mjs';
import { fakeProvider } from '../bench/fake-provider.mjs';
import { privateTemp } from './private-temp.mjs';

// The released OpenCode 2 (npm @opencode/cli, its versioned platform binary under .bench-local/cli/) against a local
// scripted model, kernel-confined to loopback (macOS sandbox-exec) and barred from writing outside its fixture under the real home. No
// network, no provider account. `opencode run --standalone` starts its own server process, which loads the installation's
// plugin from $XDG_CONFIG_HOME/opencode/plugins exactly as for a user; HOME, XDG_* and TMPDIR all point into a private temp
// folder. The prompt goes in on stdin (run quotes a message argument that contains spaces, on 1.x too).

const VERSION = '2.2.5',
  VERSION1 = '1.19.4',
  PLATFORM = `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`;
const OPENCODE = pinnedCLI(`opencode2-${VERSION}`, 'node_modules', '@opencode', `cli-${PLATFORM}`, 'bin', 'opencode');
const skip =
  process.platform !== 'darwin'
    ? 'loopback confinement needs macOS sandbox-exec'
    : !existsSync(OPENCODE) &&
      `OpenCode ${VERSION} is not installed under .bench-local (test/acceptance/install-bench-clis.mjs --only=opencode2-${VERSION})`;
// The same installed plugin file under OpenCode 1.x (its pinned bench copy, npm opencode-ai's platform binary).
const OPENCODE1 = pinnedCLI('opencode', 'node_modules', `opencode-${PLATFORM}`, 'bin', 'opencode');
const skip1 =
  process.platform !== 'darwin'
    ? 'loopback confinement needs macOS sandbox-exec'
    : !existsSync(OPENCODE1) && `OpenCode ${VERSION1} is not installed under .bench-local`;

const toolNames = body => (body.tools ?? []).map(x => x.function?.name ?? x.name);
// A helper's first user message is the subagent tool's prompt, which OpenCode opens with this line.
const isHelper = body =>
  JSON.stringify((body.messages ?? []).find(m => m.role === 'user') ?? {}).includes('You are a subagent spawned by another session');
const results = body => (body.messages ?? []).filter(m => m.role === 'tool');

async function session(t, prompt, { mode = 'finish', helper = false, delayMs = 0, v1 = false, compact = false } = {}) {
  const dir = privateTemp('hurryup-opencode2-native-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, 'work'),
    tmp = join(dir, 'tmp'),
    config = join(dir, '.config', 'opencode');
  for (const d of [work, tmp, config]) mkdirSync(d, { recursive: true });
  // compact: a TASK.md whose read result passes the compaction threshold of a 16k-token window.
  writeFileSync(
    join(work, 'TASK.md'),
    compact ? Array.from({ length: 1500 }, (_, i) => `Line ${i}: Read me.`.padEnd(54, '.')).join('\n') + '\n' : 'Read me.\n'
  );
  // OpenCode 2 takes the enclosing git repository as the project.
  spawnSync('git', ['init', '-q', work]);
  const xdg = {
    XDG_CONFIG_HOME: join(dir, '.config'),
    XDG_DATA_HOME: join(dir, '.local', 'share'),
    XDG_CACHE_HOME: join(dir, '.cache'),
    XDG_STATE_HOME: join(dir, '.local', 'state')
  };
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    USER: 'fixture',
    LOGNAME: 'fixture',
    SHELL: '/bin/bash',
    TERM: 'dumb',
    TMPDIR: tmp,
    ...xdg,
    HURRYUP_HOME: join(dir, 'state'),
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    ...(v1 ? { OPENCODE_DISABLE_DEFAULT_PLUGINS: '1' } : {})
  };
  const options = { host: 'opencode', scope: 'global', project: work, activation: 'both', mode, runtimeConfig: { mode } };
  const deps = {
    env: { HOME: dir, PATH: process.env.PATH, TMPDIR: tmp, ...xdg, HURRYUP_HOME: env.HURRYUP_HOME },
    discovery: () => ({
      host: 'opencode',
      version: v1 ? VERSION1 : VERSION,
      available: true,
      checked: true,
      contract: contract('opencode')
    })
  };
  const r = install(options, deps),
    directory = join(env.HURRYUP_HOME, 'installations', r.installationId);
  // The scripted model's prices, as a fresh models.dev download would give them (bench/fake-provider.mjs reports 12 input and 4 output tokens).
  writeFileSync(
    join(directory, 'pricing.json'),
    JSON.stringify({ at: Date.now(), data: { bench: { models: { 'fixture-model': { cost: { input: 1, output: 2 } } } } } })
  );
  // The read tool's argument: filePath on 1.x, path on 2.x.
  const read = { tool: { name: 'read', arguments: v1 ? { filePath: join(work, 'TASK.md') } : { path: 'TASK.md' } } };
  let delayed = false,
    summarized = false;
  const fake = await fakeProvider({
    protocol: 'chat-completions',
    model: 'fixture-model',
    script: body => {
      // OpenCode's compaction request ends with its summary template.
      if (/You MUST use this format/.test(JSON.stringify(body.messages?.at(-1) ?? {}))) {
        summarized = true;
        return { text: '## Objective\n- Read TASK.md.\n' };
      }
      if (!toolNames(body).length) return { text: 'Fixture title' };
      const done = results(body).length;
      if (isHelper(body)) return done === 0 ? read : { text: 'Child done.' };
      if (done > 0 || summarized) return { text: 'Done.' };
      if (helper)
        return {
          tool: {
            name: 'subagent',
            arguments: { agent: 'general', description: 'Read the task', prompt: 'CHILDMARK read TASK.md and summarize it.' }
          }
        };
      if (delayMs && !delayed) {
        delayed = true;
        return { delayMs, ...read };
      }
      return read;
    }
  });
  t.after(() => fake.close());
  // 1.x installs @opencode-ai/plugin into each config folder before it loads plugins, which fails slowly without a network;
  // it skips that once package-lock.json lists it beside a node_modules folder. The installed plugin file imports nothing of it.
  if (v1) {
    mkdirSync(join(config, 'node_modules'));
    writeFileSync(
      join(config, 'package-lock.json'),
      JSON.stringify({ packages: { '': { dependencies: { '@opencode-ai/plugin': VERSION1 } } } })
    );
  }
  const models = { 'fixture-model': { name: 'fixture-model', limit: { context: compact ? 16000 : 128000, output: 4096 } } };
  writeFileSync(
    join(config, 'opencode.json'),
    JSON.stringify(
      v1
        ? {
            model: 'bench/fixture-model',
            small_model: 'bench/fixture-model',
            autoupdate: false,
            share: 'disabled',
            enabled_providers: ['bench'],
            provider: {
              bench: {
                npm: '@ai-sdk/openai-compatible',
                name: 'Bench',
                options: { baseURL: fake.baseURL, apiKey: 'dummy', maxRetries: 0 },
                models
              }
            }
          }
        : {
            model: 'bench/fixture-model',
            share: 'disabled',
            providers: {
              bench: {
                name: 'Bench',
                package: '@opencode/ai/providers/openai-compatible',
                settings: { baseURL: fake.baseURL, apiKey: 'dummy' },
                models
              }
            }
          }
    )
  );
  const port = new URL(fake.baseURL).port,
    real = homedir();
  // The standalone server listens on a loopback port of its own, which run connects to.
  // Scratch may be inside the real home; all writes there stay inside this private fixture directory.
  const policy =
    `(version 1) (allow default) (deny network*) (allow network-outbound (remote ip "localhost:${port}")) (allow network-inbound (local ip "localhost:*")) (allow network-outbound (remote ip "localhost:*")) (allow network* (remote unix-socket)) (allow network* (local unix-socket))` +
    ` (deny file-write* (require-all (subpath ${JSON.stringify(real)}) (require-not (subpath ${JSON.stringify(dir)})))) (deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name "com.apple.secd"))`;
  const started = Date.now();
  const run = await new Promise(resolve => {
    const args = v1
      ? [OPENCODE1, 'run', '--format', 'json', '--title', 'fixture', '--model', 'bench/fixture-model']
      : [OPENCODE, 'run', '--standalone', '--auto', '--format', 'json', '--title', 'fixture', '--model', 'bench/fixture-model'];
    const c = spawn('/usr/bin/sandbox-exec', ['-p', policy, ...args], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '',
      err = '';
    c.stdout.on('data', d => {
      out += d;
    });
    c.stderr.on('data', d => {
      err += d;
    });
    c.stdin.end(prompt);
    const timer = setTimeout(() => c.kill('SIGKILL'), 120000);
    c.on('close', code => {
      clearTimeout(timer);
      resolve({ code, out, err, started, ended: Date.now() });
    });
  });
  const rows = () => {
    const f = join(directory, 'runtime', 'observations.jsonl');
    return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  };
  // OPENCODE2_NATIVE_DEBUG=<dir>: keep what each run saw, for diagnosis.
  if (process.env.OPENCODE2_NATIVE_DEBUG)
    writeFileSync(
      join(process.env.OPENCODE2_NATIVE_DEBUG, `${v1 ? 'v1-' : ''}${mode}-${prompt.slice(0, 40).replace(/\W+/g, '_')}.json`),
      JSON.stringify({ run, requests: fake.requests, rows: rows() }, null, 1)
    );
  const requests = fake.requests.map(q => q.body).filter(b => toolNames(b).length);
  return {
    run,
    env,
    root: requests.filter(b => !isHelper(b)),
    helpers: requests.filter(isHelper),
    rows,
    options,
    deps,
    config,
    text: b => JSON.stringify(b ?? {})
  };
}
const homeWriteDenial = (real, owned) =>
  ` (deny file-write* (require-all (subpath ${JSON.stringify(real)}) (require-not (subpath ${JSON.stringify(owned)}))))`;

const usage = rows => rows.filter(r => r.kind === 'accounting' && r.operation === 'usage' && r.disposition === 'recorded');

test(`real OpenCode ${VERSION}: --version is a checked version the contract tells apart from 1.x`, { skip }, t => {
  const dir = privateTemp('hurryup-opencode2-version-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const found = discover('opencode', OPENCODE, {
    PATH: process.env.PATH,
    HOME: dir,
    TMPDIR: dir,
    XDG_CONFIG_HOME: join(dir, '.config'),
    XDG_DATA_HOME: join(dir, '.local', 'share'),
    XDG_CACHE_HOME: join(dir, '.cache'),
    XDG_STATE_HOME: join(dir, '.local', 'state'),
    OPENCODE_DISABLE_AUTOUPDATE: '1'
  });
  assert.deepEqual([found.version, found.checked, found.available], [VERSION, true, true]);
});

test(
  `real OpenCode ${VERSION} with Hurry Up: the limit is announced, each request is counted, the request finishes; uninstall is clean`,
  { skip },
  async t => {
    const s = await session(t, 'HURRY UP 5m\nread TASK.md and summarize it.');
    assert.equal(s.run.code, 0, s.run.out + s.run.err);
    assert.equal(s.root.length, 2);
    assert.match(s.text(s.root[0]), /HURRYUP: Active limit: 5m/, 'the announcement reaches the first request');
    assert.ok(toolNames(s.root[0]).includes('hurryup_status'), 'the status tool is a top-level tool');
    assert.ok(!s.root.some(b => toolNames(b).includes('hurryup_control')));
    assert.match(s.text(s.root[1]), /Read me\./, 'the read ran');
    const rows = s.rows();
    assert.equal(rows.filter(r => r.kind === 'capture').length, 1);
    assert.equal(rows.filter(r => r.kind === 'activation' && r.active).length, 1);
    assert.equal(usage(rows).length, s.root.length, "each model request's usage is recorded");
    assert.ok(
      usage(rows).every(r => r.basis === 'exact'),
      'from the steps OpenCode reports'
    );
    assert.equal(rows.filter(r => r.kind === 'finish').length, 1, "the execution's end finishes the request");
    assert.ok(
      rows.every(r => r.kind !== 'boundary' || r.allow),
      'nothing was blocked'
    );
    assert.equal(status(s.options, s.deps).active, false);
    const plugin = join(s.config, 'plugins', 'hurry-up.js');
    assert.match(readFileSync(plugin, 'utf8'), /export default \{ id: 'hurry-up', server: .*, setup: /, 'one plugin file for both majors');
    assert.equal(uninstall(s.options, s.deps).registered, false);
    assert.equal(existsSync(plugin), false, 'uninstall removed the plugin');
    assert.equal(existsSync(join(s.config, 'skills', 'hurry-up', 'SKILL.md')), false, 'uninstall removed the skill');
  }
);

test(
  `real OpenCode ${VERSION} with a helper through the subagent tool: attached, told it shares the limit, counted and finished`,
  { skip },
  async t => {
    const s = await session(t, 'HURRY UP 5m\nuse a helper to read TASK.md.', { helper: true });
    assert.equal(s.run.code, 0, s.run.out + s.run.err);
    // The scripted call matches OpenCode's own subagent schema (not a guess).
    const schema = s.root[0].tools.find(x => x.function?.name === 'subagent').function.parameters;
    assert.deepEqual([...schema.required].sort(), ['agent', 'description', 'prompt']);
    assert.ok(s.helpers.length >= 2 && s.helpers.every(b => s.text(b).includes('CHILDMARK')), 'the helper ran');
    assert.match(s.text(s.helpers[0]), /You are a helper sharing the user's Hurry Up limit/);
    const rows = s.rows(),
      attach = rows.filter(r => r.kind === 'attach');
    assert.equal(attach.length, 1);
    const activation = rows.find(r => r.kind === 'activation'),
      helperAgent = attach[0].participant;
    assert.notEqual(helperAgent, activation.participant);
    assert.ok(
      rows.every(r => r.root === activation.root),
      'every row belongs to the one root'
    );
    assert.ok(
      rows.some(r => r.kind === 'boundary' && r.allow && r.eventId.startsWith('pre:')),
      'the delegation was admitted'
    );
    const recorded = usage(rows);
    assert.equal(
      recorded.filter(r => r.participant === helperAgent).length,
      s.helpers.length,
      'each helper request is counted under the shared root'
    );
    assert.equal(recorded.filter(r => r.participant === activation.participant).length, s.root.length);
    assert.equal(new Set(rows.filter(r => r.kind === 'finish').map(r => r.participant)).size, 2, 'both participants finish');
    assert.equal(status(s.options, s.deps).active, false);
  }
);

// OpenCode publishes a step's usage after the next request's context hook has run: that request waits for it, so under a cost
// limit no request is refused as unsettled and none is estimated.
test(`real OpenCode ${VERSION} under a cost limit: each request is admitted after its predecessor's exact usage`, { skip }, async t => {
  const s = await session(t, 'HURRY UP $5\nuse a helper to read TASK.md.', { helper: true });
  assert.equal(s.run.code, 0, s.run.out + s.run.err);
  const rows = s.rows(),
    recorded = usage(rows);
  assert.ok(
    rows.every(r => r.kind !== 'boundary' || r.allow),
    'nothing was refused'
  );
  assert.equal(recorded.length, s.root.length + s.helpers.length);
  assert.ok(
    recorded.every(r => r.basis === 'exact'),
    'no request was estimated'
  );
  assert.equal(status(s.options, s.deps).active, false);
});

// An automatic compaction runs between the read's result and the next request: it is admitted as a model request, and its usage
// (session.compaction.ended) is counted exactly under the request it served before that next request is admitted.
test(
  `real OpenCode ${VERSION}: an automatic compaction is admitted and counted from its report, before the next request`,
  { skip },
  async t => {
    const s = await session(t, 'HURRY UP $5\nread TASK.md and summarize it.', { compact: true });
    assert.equal(s.run.code, 0, s.run.out + s.run.err);
    assert.equal(s.root.length, 2, 'the read, then the request after the compaction');
    const rows = s.rows(),
      models = rows.filter(r => r.kind === 'boundary' && r.eventId.startsWith('model:')),
      recorded = usage(rows);
    assert.equal(models.length, 3, 'two requests and the compaction were admitted');
    assert.ok(
      rows.every(r => r.kind !== 'boundary' || r.allow),
      'nothing was refused'
    );
    assert.equal(recorded.length, 3, 'each request and the compaction are counted');
    assert.ok(
      recorded.every(r => r.basis === 'exact'),
      'from what OpenCode reports'
    );
    assert.equal(recorded.filter(r => r.at < models[2].at).length, 2, 'the compaction is counted before the next request is admitted');
    assert.equal(rows.filter(r => r.kind === 'finish').length, 1);
    assert.equal(status(s.options, s.deps).active, false);
  }
);

for (const mode of ['finish', 'stop-now'])
  test(`real OpenCode ${VERSION} (${mode}): a limit that expired during the first request`, { skip }, async t => {
    const s = await session(t, 'HURRY UP 1s\nread TASK.md and summarize it.', { mode, delayMs: 2000 });
    assert.equal(s.run.code, 0, s.run.out + s.run.err);
    assert.equal(s.root.length, 2, 'the run ends after one more request');
    const rows = s.rows(),
      tool = rows.find(r => r.kind === 'boundary' && r.eventId.startsWith('pre:'));
    if (mode === 'finish') {
      assert.equal(tool.allow, true, 'nudge lets the current work finish');
      assert.match(
        s.text(s.root[1]),
        /Read me\.[^"]*HURRYUP: reached or exceeded: \d+s of the 1s time limit\. Stop expanding scope/,
        'the reminder reaches the model in the tool result'
      );
    } else {
      assert.equal(tool.allow, false);
      assert.equal(tool.refusalReason, 'limit-reached');
      assert.match(
        s.text(s.root[1]),
        /HURRYUP: reached or exceeded: \d+s of the 1s time limit\. Stop now\.[^"]*This tool call was not run\./,
        "the refusal reaches the model as the call's error"
      );
      assert.doesNotMatch(s.text(s.root[1]), /Read me\./, 'the read did not run');
    }
    assert.equal(usage(s.rows()).length, s.root.length);
    assert.ok(rows.some(r => r.kind === 'finish'));
    assert.equal(status(s.options, s.deps).active, false);
  });

test(
  `real OpenCode ${VERSION1} runs the same installed plugin file (its server export): announced, counted, finished`,
  { skip: skip1 },
  async t => {
    const s = await session(t, 'HURRY UP 5m\nread TASK.md and summarize it.', { v1: true });
    assert.equal(s.run.code, 0, s.run.out + s.run.err);
    assert.equal(s.root.length, 2);
    assert.match(s.text(s.root[0]), /HURRYUP: Active limit: 5m/);
    assert.match(s.text(s.root[1]), /Read me\./);
    const rows = s.rows();
    assert.equal(rows.filter(r => r.kind === 'activation' && r.active).length, 1);
    assert.equal(usage(rows).length, s.root.length);
    assert.equal(rows.filter(r => r.kind === 'finish').length, 1);
    assert.equal(status(s.options, s.deps).active, false);
  }
);

test('native OpenCode sandbox permits its disposable home and denies sibling writes', { skip: process.platform !== 'darwin' }, t => {
  const base = privateTemp('hurryup-opencode-policy-');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const owned = join(base, 'owned'),
    sibling = join(base, 'sibling');
  mkdirSync(owned);
  mkdirSync(sibling);
  const allowed = join(owned, 'probe'),
    denied = join(sibling, 'probe');
  const script = `const fs=require('node:fs');fs.writeFileSync(process.argv[1],'owned');try{fs.writeFileSync(process.argv[2],'outside');process.exit(9);}catch(e){if(e.code!=='EPERM')throw e;}`;
  const result = spawnSync(
    '/usr/bin/sandbox-exec',
    ['-p', '(version 1) (allow default)' + homeWriteDenial(base, owned), process.execPath, '-e', script, allowed, denied],
    { encoding: 'utf8', timeout: 10000 }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(allowed, 'utf8'), 'owned');
  assert.equal(existsSync(denied), false);
});
