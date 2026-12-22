import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createPlan, planDigest } from '../bench/plan.mjs';
import { inspectHost } from '../bench/hosts.mjs';
import { runPlan } from '../bench/run.mjs';
import { writeJSON, hash, fingerprint } from '../bench/util.mjs';
import { prepareLightweight } from '../bench/tasks.mjs';
import { fakeProvider } from '../bench/fake-provider.mjs';
import { planRunScript, requestHistory, CHILD_MARKER } from '../bench/fixture-script.mjs';
import { FAKE_VERSIONS, temporary, profile, fakeExecutable, fakeArchive, environment } from './bench-helpers.mjs';

// Real-CLI fixture plans must still run host preparation: Codex journals its arg0
// scratch links there, and OpenCode hydrates the plugin cache the plan bound.
test('fixture runs prepare hosts: Codex scratch links are journaled and the bound OpenCode cache is hydrated', async t => {
  const root = temporary(t),
    p = profile(root),
    log = path.join(root, 'fixture.log');
  p.limits.cellWallMs = 10000;
  p.limits.matrixWallMs = 120000;
  const upstreams = {};
  for (const [id, protocol] of [
    ['responses', 'responses'],
    ['chat', 'chat-completions']
  ]) {
    upstreams[id] = await fakeProvider({ protocol });
    t.after(() => upstreams[id].close());
    p.routes[id] = { ...p.routes.approved, baseURL: upstreams[id].baseURL, protocol };
  }
  delete p.routes.approved;
  const codex = fakeExecutable(root, 'codex');
  fs.writeFileSync(
    codex,
    fs
      .readFileSync(codex, 'utf8')
      .replace(
        'const host=',
        `if(process.env.CODEX_HOME){const base=path.join(process.env.CODEX_HOME,'tmp','arg0');fs.mkdirSync(base,{recursive:true});const d=fs.mkdtempSync(path.join(base,'codex-arg0'));fs.symlinkSync(process.argv[1],path.join(d,'apply_patch'));}\nconst host=`
      ),
    { mode: 0o700 }
  );
  const opencode = fakeExecutable(root, 'opencode');
  fs.writeFileSync(
    opencode,
    fs
      .readFileSync(opencode, 'utf8')
      .replace(
        "console.log('Fixture command help; no native certification.')",
        "console.log('opencode run fixture help; no native certification.')"
      )
      .replace(
        "let prompt='';",
        `fs.appendFileSync(${JSON.stringify(log)},'opencode-cache:'+fs.existsSync(path.join(process.env.OPENCODE_CONFIG_DIR,'node_modules','@opencode-ai','plugin','package.json'))+'\\n');let prompt='';`
      ),
    { mode: 0o700 }
  );
  p.hosts = {
    codex: { executable: codex, expectedVersion: FAKE_VERSIONS.codex, route: 'responses' },
    opencode: { executable: opencode, expectedVersion: FAKE_VERSIONS.opencode, route: 'chat' }
  };
  fakeArchive(p.archive);
  await prepareLightweight(p.taskStore, environment(path.join(root, 'setup')));
  const packages = path.join(p.taskStore, 'packages', hash(fs.readFileSync(p.archive)));
  fs.mkdirSync(path.join(packages, 'dependencies'), { recursive: true });
  writeJSON(path.join(packages, 'prepared.json'), {
    version: 1,
    archiveHash: hash(fs.readFileSync(p.archive)),
    dependencyHash: fingerprint(packages, ['dependencies'])
  });
  const cache = path.join(p.taskStore, 'hosts', 'opencode', FAKE_VERSIONS.opencode),
    plugin = path.join(cache, 'config', 'node_modules', '@opencode-ai', 'plugin');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, 'package.json'), JSON.stringify({ name: '@opencode-ai/plugin', version: FAKE_VERSIONS.opencode }));
  writeJSON(path.join(cache, 'prepared.json'), {
    version: 1,
    host: 'opencode',
    hostVersion: FAKE_VERSIONS.opencode,
    contentHash: fingerprint(cache, ['config'])
  });
  const inventory = [await inspectHost('codex', p.hosts.codex), await inspectHost('opencode', p.hosts.opencode)];
  assert.equal(inventory[1].features.nativeAdmission, true);
  const repo = path.join(root, 'fixture-build');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"fixture-build","version":"0.0.0"}');
  const plan = createPlan({
    profile: p,
    profilePath: path.join(root, 'profile.json'),
    repo,
    inventory,
    hosts: 'codex,opencode',
    topologies: 'single',
    fixture: true
  });
  plan.fixture = true;
  plan.digest = planDigest(plan);
  assert.deepEqual([...new Set(plan.sessions.flatMap(s => s.blockers))], []);
  assert.ok(plan.sessions.filter(s => s.host === 'opencode').every(s => s.hostDependencies));
  const old = process.env.BENCH_TEST_UPSTREAM_KEY;
  process.env.BENCH_TEST_UPSTREAM_KEY = 'fixture-upstream';
  t.after(() => {
    if (old === undefined) delete process.env.BENCH_TEST_UPSTREAM_KEY;
    else process.env.BENCH_TEST_UPSTREAM_KEY = old;
  });
  const report = await runPlan(plan, { profile: p, repo, approve: plan.digest, allowProviderTraffic: true });
  assert.equal(report.results.length, 8);
  assert.ok(
    report.results.every(r => r.errorCode === null && r.measurements.cleanup.removed),
    JSON.stringify(report.results.map(r => [r.host, r.errorCode]))
  );
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), Array(4).fill('opencode-cache:true'));
});

test('plan-run fixture script never calls a product tool: one native child per capable host, then an honest partial answer', async () => {
  const { promptFor } = await import('../bench/plan.mjs'),
    { read } = await import('../src/intent.mjs');
  const prompt = promptFor({
    host: 'codex',
    task: 'lightweight',
    arm: 'product',
    activation: 'automatic',
    topology: 'orchestrator',
    constraint: 'time',
    caseName: 'under',
    timeMs: 60000
  });
  assert.deepEqual(read(prompt).limits, { timeMs: 60000 }, 'the product reads the limit itself');
  const chat = (calls, tools, users = [prompt]) => ({
    tools: tools.map(name => ({ type: 'function', function: { name } })),
    messages: [
      ...users.map(content => ({ role: 'user', content })),
      ...calls.map(name => ({ role: 'assistant', tool_calls: [{ id: name, type: 'function', function: { name, arguments: '{}' } }] }))
    ]
  });
  for (const [host, delegate] of [
    ['opencode', 'task'],
    ['grok', 'spawn_subagent']
  ]) {
    const script = planRunScript(host),
      tools = ['hurryup_control', 'hurryup_status', delegate];
    const first = script(chat([], tools)).tool;
    assert.equal(first.name, delegate);
    assert.ok(JSON.stringify(first.arguments).includes(CHILD_MARKER));
    assert.equal(JSON.parse(script(chat([delegate], tools)).text).status, 'partial');
    assert.match(script(chat([], tools, [`${CHILD_MARKER} Inspect.`])).text, /^CHILD_FIXTURE_OK/);
  }
  assert.equal(JSON.parse(planRunScript('pi')(chat([], ['subagent'])).text).status, 'partial');
  const claude = planRunScript('claude'),
    messages = (calls, tools) => ({
      tools: tools.map(name => ({ name })),
      messages: [
        { role: 'user', content: [{ type: 'text', text: prompt }] },
        ...calls.map(name => ({ role: 'assistant', content: [{ type: 'tool_use', id: name, name, input: {} }] }))
      ]
    });
  assert.equal(claude(messages([], ['mcp__hurryup__hurryup_control', 'Agent'])).tool.name, 'Agent');
  assert.equal(claude(messages([], ['mcp__hurryup__hurryup_control', 'Task'])).tool.name, 'Task');
  const codex = planRunScript('codex'),
    responses = (items, tools) => ({
      tools,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] }, ...items]
    });
  const ns = [
    { type: 'namespace', name: 'mcp__hurryup', tools: [{ name: 'hurryup_control' }, { name: 'hurryup_status' }] },
    { type: 'namespace', name: 'multi_agent_v1', tools: [{ name: 'spawn_agent' }, { name: 'wait_agent' }, { name: 'close_agent' }] }
  ];
  const spawned = [
    { type: 'function_call', name: 'spawn_agent', namespace: 'multi_agent_v1', arguments: '{}' },
    { type: 'function_call_output', output: '{"agent_id":"child-1"}' }
  ];
  assert.deepEqual(codex(responses([], ns)).tool, {
    name: 'spawn_agent',
    namespace: 'multi_agent_v1',
    arguments: { message: `${CHILD_MARKER} Inspect ranges.mjs and report one observation. Do not edit files or delegate.` }
  });
  assert.equal(codex(responses(spawned, ns)).tool.name, 'wait_agent');
  assert.equal(codex(responses([...spawned, { type: 'function_call', name: 'wait_agent', arguments: '{}' }], ns)).tool.name, 'close_agent');
  assert.equal(
    JSON.parse(
      codex(
        responses(
          [
            ...spawned,
            { type: 'function_call', name: 'wait_agent', arguments: '{}' },
            { type: 'function_call', name: 'close_agent', arguments: '{}' }
          ],
          ns
        )
      ).text
    ).status,
    'partial'
  );
  assert.equal(requestHistory({ input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'x' }] }] }).users[0], 'x');
});

test(
  'OpenCode host cache is prepared hoisted and link-free through the supervisor pnpm path',
  { skip: process.platform === 'win32' && 'POSIX shell fixture' },
  async t => {
    const { prepareHostCache } = await import('../bench/hosts.mjs'),
      root = temporary(t),
      p = profile(root),
      bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    // Fake pnpm: an isolated (default) layout links packages; a hoisted layout copies them. It always adds a .bin link.
    const script = path.join(root, 'fake-pnpm.cjs');
    fs.writeFileSync(
      script,
      `const fs=require("fs"),path=require("path");const hoisted=fs.existsSync("pnpm-workspace.yaml")&&/nodeLinker: hoisted/.test(fs.readFileSync("pnpm-workspace.yaml","utf8"));
const pkg=path.join("node_modules","@opencode-ai","plugin");fs.mkdirSync(path.dirname(pkg),{recursive:true});
if(hoisted){fs.mkdirSync(pkg);fs.writeFileSync(path.join(pkg,"package.json"),"{}");}else{fs.mkdirSync(".store/plugin",{recursive:true});fs.symlinkSync(path.resolve(".store/plugin"),pkg);}
fs.mkdirSync("node_modules/.bin",{recursive:true});fs.symlinkSync("../@opencode-ai/plugin","node_modules/.bin/plugin");
fs.writeFileSync("env.json",JSON.stringify({network:process.env.COREPACK_ENABLE_NETWORK}));`
    );
    fs.writeFileSync(path.join(bin, 'pnpm'), `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o700 });
    p.hosts = { opencode: { executable: fakeExecutable(root, 'opencode'), expectedVersion: FAKE_VERSIONS.opencode, route: 'approved' } };
    // prepareHostCache builds its own redirected setup env from the supervisor PATH.
    const oldPath = process.env.PATH;
    process.env.PATH = bin + path.delimiter + oldPath;
    t.after(() => {
      process.env.PATH = oldPath;
    });
    const receipt = await prepareHostCache(p, environment(path.join(root, 'setup')), { allowDownloads: false });
    process.env.PATH = oldPath;
    const cache = path.join(p.taskStore, 'hosts', 'opencode', FAKE_VERSIONS.opencode, 'config');
    assert.equal(receipt.contentHash, fingerprint(path.dirname(cache), ['config']));
    assert.ok(fs.statSync(path.join(cache, 'node_modules', '@opencode-ai', 'plugin', 'package.json')).isFile());
    assert.equal(fs.existsSync(path.join(cache, 'node_modules', '.bin')), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cache, 'env.json'), 'utf8')), { network: '0' });
  }
);
