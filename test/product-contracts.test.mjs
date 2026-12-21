import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HOSTS, contract, requireCapabilities, versionIn } from '../integrations/registry.mjs';
import { T3Records, t3Turn } from '../integrations/t3.mjs';
import { read, intentOf } from '../src/intent.mjs';
import { snapshot, tierRates, estimate, validatePrice } from '../src/pricing.mjs';
import { start, reduce } from '../src/core.mjs';
import { hash } from '../src/value.mjs';
import { install, uninstall } from '../installer/lifecycle.mjs';
import { loadEvidence, matchEvidence } from '../installer/evidence.mjs';
import { assess, assessmentInputs, correlateProduct, retainProvenance, summarize } from '../bench/evidence.mjs';
import { unpackArchive } from '../bench/package.mjs';
import { command } from '../bench/process.mjs';
import { environment, REPO, tar, temporary } from './bench-helpers.mjs';

const contracts = path.join(REPO, 'integrations/contracts');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const nonempty = s => typeof s === 'string' && s.trim().length > 0;
function strings(list, { allowEmpty = false } = {}) {
  assert.ok(Array.isArray(list) && (allowEmpty || list.length > 0));
  assert.ok(list.every(nonempty));
  assert.equal(new Set(list).size, list.length);
}
function metadata(c) {
  assert.equal(c.version, 1);
  assert.ok(Array.isArray(c.sources) && c.sources.length > 0);
  for (const source of c.sources) assert.equal(new URL(source.split(' ')[0]).protocol, 'https:');
  strings(c.limitations);
  assert.match(c.inspection.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(nonempty(c.inspection.platform) && nonempty(c.inspection.reproduction));
}

test('every registered CLI and T3 Code have their own contract file', () => {
  assert.equal(HOSTS.length, 8);
  assert.deepEqual(
    fs
      .readdirSync(contracts)
      .filter(f => f.endsWith('.json'))
      .sort(),
    [...HOSTS, 't3code'].map(h => h + '.json').sort()
  );
});

for (const host of HOSTS)
  test(`${host} contract describes the installed interface and accepts untested versions`, () => {
    const c = contract(host);
    assert.deepEqual(c, json(path.join(contracts, host + '.json')));
    metadata(c);
    assert.equal(c.host, host);
    assert.ok(nonempty(c.identity));
    strings(c.actions);
    assert.ok(['upstream-docs', 'installed-cli'].includes(c.inspection.level));
    // A documentation-only inspection certifies no local CLI version.
    strings(c.versions, { allowEmpty: c.inspection.level === 'upstream-docs' });
    if (c.inspection.level === 'upstream-docs') assert.deepEqual(c.versions, []);
    assert.ok(nonempty(c.versionPattern));
    const prefix = { codex: 'codex-cli ', grok: 'grok ' }[host] ?? '';
    const untested = '999.999.999';
    assert.ok(!c.versions.includes(untested));
    for (const version of [...c.versions, untested]) {
      assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
      assert.equal(versionIn(prefix + version, c.versionPattern), version);
    }
    assert.deepEqual(c.scopes.toSorted(), ['global', 'project']);
    assert.deepEqual(c.activation.toSorted(), ['automatic', 'both', 'explicit']);
    for (const key of ['steer', 'children', 'usage', 'stop', 'hard', 'quota']) assert.equal(typeof c.capabilities[key], 'boolean', key);
    assert.ok(nonempty(c.capabilities.wakeups));
    assert.deepEqual(c.modes.toSorted(), c.capabilities.stop ? ['finish', 'immediate', 'stop-now'] : ['finish', 'stop-now']);
    const found = { host, contract: c, version: untested, available: true, checked: false };
    for (const scope of c.scopes)
      for (const activation of c.activation)
        for (const mode of c.modes) assert.equal(requireCapabilities(found, { scope, activation, mode }), c);
    assert.throws(() => requireCapabilities(found, { scope: 'unknown', activation: 'automatic', mode: 'finish' }), { code: 'capability' });
  });

test('T3 Code contract matches the recorded schema and reads compatible, untested builds', async t => {
  const c = json(path.join(contracts, 't3code.json'));
  metadata(c);
  assert.equal(c.app, 't3code');
  assert.equal(c.inspection.level, 'installed-app');
  strings(c.builds);
  for (const build of c.builds) assert.match(build, /^\d+\.\d+\.\d+(?:-nightly\.\d{8}\.\d+)?$/);
  assert.deepEqual(c.drivers, { claude: 'claudeAgent', codex: 'codex', antigravity: 'antigravity' });
  const prefix = 'orchestration_v2_projection_';
  // fits() checks the declared columns against the pinned database. These minimums also catch a missing declaration.
  const required = {
    provider_threads: ['provider_thread_id', 'thread_id', 'provider_instance_id', 'driver', 'payload_json'],
    runs: ['run_id', 'thread_id', 'ordinal', 'provider_thread_id', 'status', 'payload_json'],
    messages: ['message_id', 'run_id', 'role', 'payload_json'],
    subagents: [
      'subagent_id',
      'thread_id',
      'run_id',
      'parent_node_id',
      'child_thread_id',
      'origin',
      'provider_instance_id',
      'payload_json'
    ],
    nodes: ['node_id', 'root_node_id'],
    run_attempts: ['run_id', 'root_node_id', 'provider_instance_id']
  };
  for (const [table, columns] of Object.entries(required)) {
    const declared = c.reads[prefix + table];
    strings(declared);
    for (const column of columns) assert.ok(declared.includes(column), `${table}.${column}`);
  }
  const stateDir = temporary(t);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(path.join(stateDir, 'statev2.sqlite'));
  try {
    for (const sql of json(new URL('./fixtures/t3code-schema.json', import.meta.url)).ddl) db.exec(sql);
    assert.equal(new T3Records(stateDir).fits(db), true);
    db.exec(`
      INSERT INTO ${prefix}provider_threads (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver, provider_instance_id)
      VALUES ('pt','t','codex','active','now','{"nativeThreadRef":{"nativeId":"session"}}','codex','codex');
      INSERT INTO ${prefix}runs (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json)
      VALUES ('r','t',1,'codex','pt','running','now','{"userMessageId":"m"}');
      INSERT INTO ${prefix}messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('m','t','r','user',0,'now','now','{"createdBy":"user","creationSource":"web","text":"HURRY UP 1m"}');
    `);
  } finally {
    db.close();
  }
  const server = { stateDir, serverArgs: 't3 serve' };
  const controller = { t3: () => server, install: { host: 'codex' }, lookup: () => null, t3Run: () => null };
  const turn = await t3Turn(controller, { prompt: 'HURRY UP 1m', session_id: 'session' }, 'session', { wake: true });
  assert.equal(turn.kind, 'user');
  assert.deepEqual(read(turn.text).limits, { timeMs: 60000 });
  assert.match(controller.t3Note, /tested:/);
});

const rates = {
  input: 4,
  output: 20,
  tiers: [{ input: 8, output: 30, tier: { type: 'context', size: 272000 } }],
  context_over_200k: { input: 8, output: 30 }
};
const price = cost => snapshot({ p: { models: { m: { cost } } } }, 'p', 'm');

test('explicit context tiers override the legacy mirror and apply strictly above the threshold', () => {
  const current = validatePrice(price(rates));
  const usage = input =>
    estimate(current, {
      provider: 'p',
      model: 'm',
      tokens: { input, output: 298, reasoning: 10, cache_read: 0, cache_write: 0, input_audio: 0, output_audio: 0 },
      semantics: { inputIncludesCache: true, outputIncludesReasoning: true, inputIncludesAudio: false, outputIncludesAudio: false }
    });
  assert.equal(usage(2407).amount, '15588000');
  assert.equal(usage(250000).tier, 'base');
  assert.equal(usage(272000).tier, 'base');
  const over = usage(272001);
  assert.deepEqual([over.tier, over.amount], ['over-272000', String(272001 * 8000 + 298 * 30000)]);
  const legacy = price({ input: 1, output: 2, context_over_200k: { input: 3 } });
  assert.equal(tierRates(legacy.prices, 200000).tier, 'base');
  assert.deepEqual(tierRates(legacy.prices, 200001), { tier: 'over-200k', rates: { input: 3, output: 2 } });
});

test('malformed prices are refused and a cost limit blocks unpriced model work', () => {
  for (const invalid of [
    { tiers: [{ input: 9, tier: { type: 'time-of-day', size: 1 } }] },
    { tiers: [{ ...rates.tiers[0], search: 1 }] },
    { tiers: [{ input: 9, tier: { type: 'context', size: 0 } }] },
    { tiers: 'over-272k' },
    { web_search: 0.01 }
  ])
    assert.throws(() => price({ ...rates, ...invalid }), /pricing/);
  const text = 'HURRY UP 60s $0.05',
    intent = intentOf(read(text), text);
  const clock = { wall: 1, mono: 1, boot: 'b' };
  for (const [quote, allowed] of [
    [null, false],
    [price(rates), true]
  ]) {
    const state = start({
      root: { host: 'pi', turn: 't', agent: 'a' },
      intent,
      clock,
      capabilities: { steer: true, usage: true },
      price: quote
    });
    assert.equal(reduce(state, { id: 'b', type: 'boundary', agent: 'a', work: 'model', clock: { ...clock, mono: 2 } }).allow, allowed);
  }
});

for (const [code, files] of [
  ['ARCHIVE_PATH', [['package/../escape', 'bad']]],
  ['ARCHIVE_ENTRY', [['package/link', 'outside', '2']]],
  [
    'ARCHIVE_DUPLICATE',
    [
      ['package/a', 'x'],
      ['package/a', 'x']
    ]
  ],
  ['ARCHIVE_MISSING', [['package/a', 'x']]]
])
  test(`package extraction rejects ${code}`, t => {
    const root = temporary(t),
      file = path.join(root, 'bad.tgz');
    fs.writeFileSync(file, tar(files));
    assert.throws(() => unpackArchive(file, path.join(root, 'unpacked')), { code });
    assert.equal(fs.existsSync(path.join(root, 'escape')), false);
  });

test('the published archive excludes private bench and reference paths', async t => {
  const root = temporary(t);
  let archive = process.env.HURRY_UP_PACKED_TARBALL;
  if (!archive) {
    const result = await command('pnpm', ['pack', '--config.ignore-scripts=true', '--pack-destination', root], {
      cwd: REPO,
      env: { ...process.env, COREPACK_ENABLE_NETWORK: '0', COREPACK_DEFAULT_TO_LATEST: '0' },
      wallMs: 60000
    });
    assert.equal(result.code, 0, result.stderr);
    const packages = fs.readdirSync(root).filter(f => f.endsWith('.tgz'));
    assert.equal(packages.length, 1);
    archive = path.join(root, packages[0]);
  }
  assert.ok(fs.existsSync(archive), `HURRY_UP_PACKED_TARBALL does not exist: ${archive}`);
  const { files } = unpackArchive(archive, path.join(root, 'unpacked'));
  assert.ok(files.includes('src/intent.mjs'));
  const privatePath = /(?:^|\/)(?:\.bench-local|references|release)(?:\/|$)/;
  for (const file of [...files, ...json(path.join(REPO, 'package.json')).files]) assert.doesNotMatch(file, privatePath);
});

// Run the commands the installer actually registered. Only the host and its model traffic are synthetic.
test('installed Codex hooks keep quoted references inactive through evidence export and import', t => {
  const root = temporary(t),
    env = environment(path.join(root, 'home'));
  const options = { host: 'codex', scope: 'global', project: root, activation: 'both', mode: 'finish', runtimeConfig: { mode: 'finish' } };
  const deps = {
    env,
    discovery: host => ({ host, available: true, checked: true, version: contract(host).versions[0], contract: contract(host) })
  };
  const installed = install(options, deps);
  const { hooks } = json(path.join(env.CODEX_HOME, 'hooks.json'));
  function callback(hook_event_name, extra = {}) {
    const registration = hooks[hook_event_name][0].hooks[0];
    const windows = process.platform === 'win32';
    const args = windows ? ['/d', '/s', '/c', `"${registration.commandWindows}"`] : ['-c', registration.command];
    const result = spawnSync(windows ? (env.ComSpec ?? 'cmd.exe') : '/bin/sh', args, {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 10000,
      windowsVerbatimArguments: windows,
      input: JSON.stringify({ hook_event_name, session_id: 'reference-root', turn_id: 'reference-turn', ...extra })
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout || '{}');
  }
  callback('UserPromptSubmit', { prompt: 'Explain the quoted words "HURRY UP" in documentation.' });
  const tool = callback('PreToolUse', { tool_name: 'shell', tool_use_id: 'reference-task', tool_input: {} });
  assert.notEqual(tool.hookSpecificOutput?.permissionDecision, 'deny');
  callback('Stop');
  const observations = fs.readFileSync(installed.observationPath, 'utf8').trim().split('\n').map(JSON.parse);
  const session = {
    id: 'reference',
    host: 'codex',
    cliVersion: installed.hostVersion,
    topology: 'single',
    scope: 'global',
    arm: 'product',
    activation: 'automatic',
    mode: 'finish',
    constraint: 'time',
    timeMs: 1000,
    caseName: 'reference',
    scenario: 'baseline'
  };
  const { at, participant } = observations.find(o => o.kind === 'capture');
  const model = hash('fixture-model');
  const gatewayEvents = [
    {
      kind: 'request',
      requestId: 1,
      at,
      participant,
      protocol: 'responses',
      trusted: true,
      bindingSource: 'native-codex-request-session',
      modelHash: model,
      requestHash: hash('request'),
      messageFingerprints: []
    },
    { kind: 'resolved-model', requestId: 1, at, modelHash: model }
  ];
  const events = correlateProduct(observations, gatewayEvents, session, installed);
  assert.ok(events.some(e => e.kind === 'reference-inactive' && e.trusted === true));
  assert.ok(!events.some(e => e.kind === 'activation' || e.kind === 'delivery'));
  const level = 'contract-fixture';
  const inputs = {
    registered: installed.registered,
    loaded: true,
    level,
    processResult: { code: 0, watchdog: false, durationMs: 10 },
    cleanup: { removed: true, processesStopped: true, listenersClosed: true }
  };
  const evaluated = assess(session, { ...inputs, events, gatewayEvents });
  assert.equal(evaluated.assertions.find(a => a.id === 'reference-no-effects').outcome, 'passed');
  assert.ok(evaluated.assertions.every(a => a.level !== 'provider-backed'));

  const build = {
    buildHash: hash('build'),
    archiveHash: hash('archive'),
    platform: { os: process.platform, arch: process.arch, node: process.versions.node }
  };
  const plan = {
    ...build,
    digest: hash('plan'),
    fixture: true,
    rows: [{ host: session.host, topology: session.topology, selected: true, sessions: [session.id] }]
  };
  const proof = {
    version: 1,
    planDigest: plan.digest,
    sessionId: session.id,
    ...retainProvenance({ observations, events, gatewayEvents })
  };
  const provenance = { file: session.id + '.observations.json', sha256: hash(JSON.stringify(proof)) };
  const result = {
    ...session,
    ...evaluated,
    ...build,
    level,
    configHash: hash('config'),
    productBuildHash: installed.productBuildHash,
    productConfigHash: installed.productConfigHash,
    requestedModelHash: model,
    resolvedModelHash: model,
    startedAt: at,
    cleanStart: true,
    watchdog: false,
    errorCode: null,
    assessment: assessmentInputs(session),
    provenance
  };
  const report = path.join(root, 'report.json');
  fs.writeFileSync(path.join(root, 'plan.json'), JSON.stringify(plan));
  fs.writeFileSync(path.join(root, provenance.file), JSON.stringify(proof));
  fs.writeFileSync(report, JSON.stringify(summarize(plan, [result])));
  const imported = loadEvidence(report);
  const { result: saved, proof: retained } = imported.sessions[0];
  const restored = { ...saved, ...saved.assessment };
  const replay = correlateProduct(retained.product, retained.gateway, restored, installed);
  assert.deepEqual(assess(restored, { ...inputs, events: replay, gatewayEvents: retained.gateway }), evaluated);
  const matched = matchEvidence(imported, installed);
  assert.deepEqual(matched.sessions[0].reasons, ['fixture-or-unattested-origin', 'not-native-evidence']);
  assert.equal(matched.nativeVerified, false);
  saved.resolvedModelHash = hash('wrong-model');
  assert.ok(matchEvidence(imported, installed).sessions[0].reasons.includes('provenance-incomplete'));
  assert.equal(uninstall(options, deps).registered, false);
});
