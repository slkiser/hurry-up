import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { installWithPayload } from './product-install.mjs';
import { uninstall } from '../installer/lifecycle.mjs';
import { contract } from '../integrations/registry.mjs';
import { Store } from '../src/store.mjs';
import { Runtime } from '../src/runtime.mjs';
import { total } from '../src/pricing.mjs';

// Independent native-input fixtures through installer-written subprocess commands.
// Discovery is stubbed explicitly: these tests do not certify a real native run.
const session = 'acceptance-root',
  turn = 'acceptance-turn';
const prices = {
  anthropic: {
    models: {
      selected: { cost: { input: 1, output: 1, cache_read: 1, cache_write: 1 } },
      served: { cost: { input: 5, output: 7, cache_read: 2, cache_write: 3 } }
    }
  }
};
const append = (file, ...rows) => appendFileSync(file, rows.map(row => JSON.stringify(row) + '\n').join(''));
const user = (extra = {}) => ({
  type: 'user',
  sessionId: session,
  version: '2.1.222',
  promptId: turn,
  uuid: 'root-user',
  message: { role: 'user', content: 'fixture-only private request marker' },
  ...extra
});
function response(request, calls, { model = 'served', usage = {}, ...extra } = {}) {
  return {
    type: 'assistant',
    sessionId: session,
    version: '2.1.222',
    uuid: request,
    parentUuid: 'root-user',
    message: {
      id: request,
      model,
      stop_reason: 'tool_use',
      content: calls.map(id => ({ type: 'tool_use', id, name: 'fixture-tool', input: {} })),
      usage: { input_tokens: 200, output_tokens: 30, cache_read_input_tokens: 10, cache_creation_input_tokens: 20, ...usage }
    },
    ...extra
  };
}
function fixture(t, host = 'claude') {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'acceptance transcript ü ')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'),
    temp = path.join(root, 'tmp');
  for (const dir of [home, temp]) mkdirSync(dir, { mode: 0o700 });
  const env = Object.fromEntries(
    ['PATH', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT'].filter(k => process.env[k]).map(k => [k, process.env[k]])
  );
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_DATA_HOME: path.join(home, 'data'),
    XDG_CACHE_HOME: path.join(home, 'cache'),
    APPDATA: path.join(home, 'appdata'),
    LOCALAPPDATA: path.join(home, 'localappdata'),
    CODEX_HOME: path.join(home, '.codex'),
    HURRYUP_HOME: path.join(home, 'hurryup'),
    HURRY_UP_CONFIG_HOME: path.join(home, '.hurry-up'),
    NO_COLOR: '1'
  });
  const options = { host, scope: 'global', project: root, activation: 'both', mode: 'finish', runtimeConfig: { mode: 'finish' } };
  const deps = {
    env,
    discovery: name => ({ host: name, version: contract(name).versions[0], available: true, checked: true, contract: contract(name) })
  };
  const installed = installWithPayload(options, deps);
  const configDirectory = path.dirname(path.dirname(installed.observationPath));
  writeFileSync(path.join(configDirectory, 'pricing.json'), JSON.stringify({ at: Date.now(), data: prices }));
  const fetchMarker = path.join(root, 'unexpected-fetch'),
    preload = path.join(root, 'deny-fetch.cjs');
  writeFileSync(
    preload,
    `globalThis.fetch=async()=>{require('node:fs').writeFileSync(${JSON.stringify(fetchMarker)},'attempt');throw Error('Acceptance forbids fetch');};`
  );
  env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`;
  const settings = installed.paths.find(p => p.endsWith(host === 'claude' ? 'settings.json' : 'hooks.json'));
  assert.ok(settings, 'normal install must write the native hook registration');
  const hooks = JSON.parse(readFileSync(settings, 'utf8')).hooks;
  const transcript = path.join(root, 'native.jsonl');
  writeFileSync(transcript, '');
  const bindings = new Store(path.join(configDirectory, 'runtime', 'bindings'));
  const runtime = new Runtime({ store: new Store(path.join(configDirectory, 'runtime', 'turns')) });
  function callback(hook_event_name, extra = {}) {
    const registration = hooks[hook_event_name][0].hooks[0];
    const input = {
      hook_event_name,
      session_id: session,
      [host === 'claude' ? 'prompt_id' : 'turn_id']: turn,
      transcript_path: transcript,
      ...extra
    };
    const command = process.platform === 'win32' ? (env.ComSpec ?? 'cmd.exe') : '/bin/sh';
    // As a host's command shell runs it: cmd.exe /d /s /c "<command line>", passed verbatim (Node would otherwise escape the
    // command's quotes with backslashes, which cmd.exe does not read).
    const args =
      process.platform === 'win32'
        ? ['/d', '/s', '/c', `"${registration.commandWindows ?? registration.command}"`]
        : ['-c', registration.command];
    const r = spawnSync(command, args, {
      cwd: root,
      env,
      input: JSON.stringify(input),
      encoding: 'utf8',
      timeout: 15000,
      maxBuffer: 1024 * 1024,
      windowsVerbatimArguments: process.platform === 'win32'
    });
    assert.equal(r.error, undefined);
    assert.equal(r.status, 0, 'registered hook subprocess must execute');
    assert.equal(existsSync(fetchMarker), false, 'a hook attempted network pricing instead of using the retained fixture');
    return JSON.parse(r.stdout || '{}');
  }
  const binding = () => bindings.read({ session, turn });
  const state = () => runtime.read(binding().root);
  const receipt = () => runtime.receipt(binding().root);
  const start = () => callback('UserPromptSubmit', { prompt: 'HURRYUP 1m $5', model: 'selected' });
  // The first task tool: the reading activated at receipt, so the model's first response already does task work.
  const control = (extra = {}) => callback('PreToolUse', { tool_name: 'Read', tool_use_id: 'interpret', tool_input: {}, ...extra });
  const boundary = (tool, call, extra = {}) => callback('PreToolUse', { tool_name: tool, tool_use_id: call, tool_input: extra });
  const cost = () => total(state().ledger, state().expected);
  t.after(() => {
    // Close the original root through its installed callback before removal.
    if (binding()) callback('Stop', { last_assistant_message: 'fixture closure' });
    assert.equal(uninstall(options, deps).registered, false);
  });
  return { root, installed, transcript, start, control, callback, boundary, state, receipt, cost };
}

test('ACC-transcript: installed Claude hook prices actual response model, not selected or forged tool metadata', t => {
  const f = fixture(t);
  append(f.transcript, user());
  f.start();
  const forgedPath = path.join(f.root, 'forged.jsonl');
  append(forgedPath, user(), response('forged-request', ['interpret'], { model: 'selected' }));
  append(f.transcript, response('actual-request', ['interpret', 'work', 'delegate']));
  assert.equal(
    f.control({ transcript_path: forgedPath, session_id: 'forged-root' }).hookSpecificOutput.permissionDecision,
    'deny',
    'a forged session binds nothing'
  );
  assert.notEqual(f.control().hookSpecificOutput?.permissionDecision, 'deny', 'the first task tool runs at once');
  const state = f.state(),
    entries = Object.values(state.ledger);
  assert.equal(entries.length, 1);
  assert.equal(state.price.model, 'served');
  assert.equal(entries[0].observation.provider, 'anthropic');
  assert.equal(entries[0].observation.model, 'served');
  assert.equal(entries[0].priced.price.model, 'served');
  assert.match(entries[0].priced.price.catalogHash, /^[a-f0-9]{64}$/);
  // 200*5 + 30*7 + 10*2 + 20*3 nanodollars per thousand = 1,290,000.
  assert.equal(f.cost().amount, '1290000');
  assert.equal(f.cost().known, true);
  assert.notEqual(f.boundary('Bash', 'work').hookSpecificOutput?.permissionDecision, 'deny');
  assert.notEqual(f.boundary('Task', 'delegate').hookSpecificOutput?.permissionDecision, 'deny');
  f.boundary('Bash', 'work');
  assert.equal(f.cost().amount, '1290000');
  assert.equal(Object.keys(f.state().ledger).length, 1, 'hook replay must not duplicate a request');
  append(f.transcript, response('switched-request', ['switch'], { model: 'selected' }));
  assert.notEqual(f.boundary('Bash', 'switch').hookSpecificOutput?.permissionDecision, 'deny');
  assert.equal(f.cost().amount, '1550000', 'each response keeps its own model price after a model switch');
  assert.deepEqual(
    Object.values(f.state().ledger)
      .map(e => e.priced.price.model)
      .sort(),
    ['selected', 'served']
  );
  const diagnostics = readFileSync(f.installed.observationPath, 'utf8');
  const emitted = diagnostics.trim().split('\n').map(JSON.parse);
  const actualUsage = emitted.find(
    r =>
      r.kind === 'accounting' && r.operation === 'usage' && r.modelHash === createHash('sha256').update('served').digest('hex') && r.priced
  );
  assert.ok(actualUsage, 'installed transcript accounting must emit actual-model facts');
  assert.equal(actualUsage.modelVerified, true);
  assert.equal(actualUsage.estimatedUSD, '0.001290000');
  assert.match(actualUsage.priceFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(actualUsage.catalogHash, entries[0].priced.price.catalogHash);
  assert.deepEqual(actualUsage.missingCategories, []);
  assert.equal(actualUsage.accounting.unknownCount, 0);
  for (const sensitive of [f.transcript, forgedPath, 'fixture-only private request marker'])
    assert.equal(diagnostics.includes(sensitive), false);
});

test('ACC-transcript: an unterminated Claude record is an approximate estimate until the exact record completes', t => {
  const f = fixture(t);
  append(f.transcript, user());
  f.start();
  const received = f.receipt().received;
  append(f.transcript, response('interpret-request', ['interpret']));
  f.control();
  const rootBefore = f.state().root,
    startClock = f.state().start;
  assert.ok(Number.isFinite(startClock.wall));
  assert.equal(f.state().intent.limits.timeMs, 60000);
  const line = JSON.stringify(response('work-request', ['work', 'delegate']));
  appendFileSync(f.transcript, line.slice(0, 75));
  // The missing current record gets a labeled estimate: last host-stored context plus visible tool text.
  assert.notEqual(f.boundary('Bash', 'work').hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(f.cost().known, true);
  assert.equal(f.cost().approximate, true);
  const estimate = Object.values(f.state().ledger).find(e => e.observation.basis === 'approximate');
  assert.equal(estimate.observation.source, 'host-counts');
  assert.equal(estimate.observation.revision, 0);
  assert.ok(estimate.observation.tokens.input >= 230);
  const labeled = readFileSync(f.installed.observationPath, 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse)
    .findLast(r => r.kind === 'accounting' && r.basis === 'approximate');
  assert.equal(labeled.accounting.status, 'approximate');
  assert.equal(labeled.accounting.basis, 'approximate');
  assert.match(labeled.accounting.approximateUSD, /^\d+\.\d{9}$/);
  appendFileSync(f.transcript, line.slice(75));
  f.boundary('Bash', 'work');
  assert.equal(f.cost().approximate, true, 'newline-free trailing JSON is still uncommitted');
  appendFileSync(f.transcript, '\n');
  f.callback('PostToolUse', { tool_name: 'Bash', tool_use_id: 'work', tool_input: {} });
  assert.equal(f.cost().known, true);
  assert.equal(f.cost().approximate, false, 'the exact record replaces the estimate');
  assert.equal(f.cost().amount, '2580000');
  assert.deepEqual(f.receipt().received, received);
  assert.deepEqual(f.state().root, rootBefore);
  assert.deepEqual(f.state().start, startClock);
  assert.equal(f.state().intent.limits.timeMs, 60000);
  assert.ok(f.state().elapsed > 0);
});

for (const missing of ['output_tokens', 'cache_read_input_tokens'])
  test(`ACC-transcript: missing Claude ${missing} is unknown, never an assumed zero`, t => {
    const f = fixture(t);
    append(f.transcript, user());
    f.start();
    append(f.transcript, response('interpret-request', ['interpret']));
    f.control();
    const partial = response('partial-request', ['work', 'delegate']);
    delete partial.message.usage[missing];
    append(f.transcript, partial);
    assert.equal(f.boundary('Bash', 'work').hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(f.boundary('Task', 'delegate').hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(f.cost().known, false);
    assert.equal(f.cost().amount, '1290000', 'known subtotal must survive unknown usage');
    const emitted = readFileSync(f.installed.observationPath, 'utf8').trim().split('\n').map(JSON.parse);
    const partialUsage = emitted.findLast(r => r.kind === 'accounting' && r.operation === 'usage');
    assert.equal(partialUsage.priced, false);
    assert.ok(partialUsage.missingCategories.includes(missing === 'output_tokens' ? 'output' : 'cache_read'));
    assert.equal(partialUsage.accounting.status, 'unknown');
    assert.ok(partialUsage.accounting.unknownCount > 0);
    assert.equal(partialUsage.accounting.knownSubtotalUSD, '0.001290000');
  });

test('ACC-transcript: foreign Claude turn, session and child cannot settle current tool expectations', t => {
  const f = fixture(t);
  append(f.transcript, user());
  f.start();
  append(f.transcript, response('interpret-request', ['interpret']));
  f.control();
  append(
    f.transcript,
    response('foreign-session', ['work', 'delegate'], { sessionId: 'other-session' }),
    response('foreign-child', ['work', 'delegate'], { agentId: 'other-child' }),
    user({ promptId: 'another-turn', uuid: 'another-user' }),
    response('foreign-turn', ['work', 'delegate'], { parentUuid: 'another-user' })
  );
  f.boundary('Bash', 'work', { session_id: session, prompt_id: turn, agent_id: 'other-child' });
  f.boundary('Task', 'delegate');
  // Foreign rows never enter the ledger; current expectations are only approximate estimates.
  const entries = Object.values(f.state().ledger),
    exact = entries.filter(e => e.observation.basis !== 'approximate');
  assert.equal(exact.length, 1);
  assert.ok(entries.length > 1 && entries.filter(e => e.observation.basis === 'approximate').every(e => e.observation.revision === 0));
  assert.ok(!entries.some(e => /foreign/.test(e.observation.id)));
  assert.equal(f.cost().approximate, true);
});

test('ACC-transcript: a recorded failed Claude attempt is estimated from host context, never free', t => {
  const f = fixture(t);
  append(f.transcript, user());
  f.start();
  append(f.transcript, response('interpret-request', ['interpret']));
  f.control();
  append(
    f.transcript,
    { type: 'system', subtype: 'api_error', sessionId: session, version: '2.1.222', uuid: 'failed-attempt', parentUuid: 'root-user' },
    response('successful-retry', ['work', 'delegate'])
  );
  f.boundary('Bash', 'work');
  assert.equal(f.cost().known, true);
  assert.equal(f.cost().approximate, true);
  assert.ok(BigInt(f.cost().amount) > 2580000n, 'the failed attempt adds a conservative estimate');
  const failed = Object.values(f.state().ledger).find(e => e.observation.basis === 'approximate');
  assert.equal(failed.observation.source, 'host-counts');
  assert.ok(failed.observation.tokens.input >= 230);
  const before = f.cost().amount;
  f.boundary('Bash', 'work');
  assert.equal(f.cost().amount, before, 'the estimate is recorded once');
});

test('ACC-transcript: Codex selected-model cumulative totals are approximate host counts, never exact or verified', t => {
  const f = fixture(t, 'codex');
  const counts = {
    input_tokens: 200,
    cached_input_tokens: 10,
    cache_write_input_tokens: 20,
    output_tokens: 30,
    reasoning_output_tokens: 2
  };
  const usage = { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: counts, last_token_usage: counts } } };
  append(
    f.transcript,
    { type: 'session_meta', payload: { id: session, cli_version: '0.147.0', model_provider: 'anthropic' } },
    { type: 'turn_context', payload: { turn_id: turn, model: 'selected' } },
    ...['interpret', 'work', 'delegate'].map(call_id => ({ type: 'response_item', payload: { type: 'function_call', call_id } })),
    usage,
    usage
  );
  f.start();
  f.control();
  const entries = Object.values(f.state().ledger);
  assert.equal(entries.length, 1, 'unchanged cumulative notifications must deduplicate');
  assert.equal(entries[0].observation.model, 'selected');
  assert.equal(entries[0].observation.modelVerified, false);
  assert.equal(entries[0].observation.basis, 'approximate');
  assert.equal(entries[0].observation.source, 'host-counts');
  assert.ok(entries[0].priced);
  assert.equal(f.cost().known, true);
  assert.equal(f.cost().approximate, true);
  const emitted = readFileSync(f.installed.observationPath, 'utf8').trim().split('\n').map(JSON.parse);
  const usageRecord = emitted.findLast(r => r.kind === 'accounting' && r.operation === 'usage');
  assert.equal(usageRecord.modelVerified, false);
  assert.equal(usageRecord.basis, 'approximate');
  assert.equal(usageRecord.approximationSource, 'host-counts');
  assert.notEqual(f.boundary('shell', 'work').hookSpecificOutput.permissionDecision, 'deny');
  const settled = readFileSync(f.installed.observationPath, 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse)
    .findLast(r => r.accounting);
  assert.equal(settled.accounting.status, 'approximate');
  assert.equal(settled.accounting.unknownCount, 0);
  assert.equal(settled.accounting.basis, 'approximate');
});
