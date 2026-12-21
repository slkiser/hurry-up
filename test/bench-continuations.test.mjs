import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { continuationObservations } from '../bench/evidence.mjs';
import { scenarioPrompt } from '../bench/continuations.mjs';
import { configureHost, hostProtocols } from '../bench/hosts.mjs';
import { environment } from '../bench/workspace.mjs';
const snapshot = {
  participant: 'child',
  receivedAt: 0,
  clockStartHash: 'clock',
  rootTurnHash: 'turn',
  rootSessionHash: 'session',
  limitsHash: 'limit',
  deadlineAt: 1000
};
const states = [
  { ...snapshot, at: 10, elapsedMs: 10 },
  { ...snapshot, at: 30, elapsedMs: 30 }
];
const traffic = [
  { kind: 'request', participant: 'child', trusted: true, at: 5 },
  { kind: 'request', participant: 'child', trusted: true, at: 25 }
];
const compact = {
  kind: 'native-continuation-event',
  variant: 'compaction',
  phase: 'completed',
  participant: 'child',
  identityHash: 'native-compaction-id',
  at: 20,
  trusted: true
};
test('bench compaction requires completed native callback, direct requests on both sides and original state', () => {
  assert.equal(continuationObservations(states, traffic, [compact], { scenario: 'compaction' })[0].passed, true);
  for (const bad of [
    { ...compact, phase: 'started' },
    { ...compact, trusted: false }
  ])
    assert.deepEqual(continuationObservations(states, traffic, [bad], { scenario: 'compaction' }), []);
  assert.deepEqual(
    continuationObservations(
      states,
      traffic.map(e => ({ ...e, trusted: false })),
      [compact],
      { scenario: 'compaction' }
    ),
    []
  );
  assert.equal(
    continuationObservations([states[0], { ...states[1], deadlineAt: 2000 }], traffic, [compact], { scenario: 'compaction' })[0].passed,
    false
  );
});
test('bench child resume joins exact native target and completed action, not another child', () => {
  const before = {
      kind: 'native-tool-before',
      variant: 'child-resume',
      targetHash: 'child',
      participant: 'root',
      eventId: 'pre:resume',
      id: 'native-call',
      trusted: true,
      at: 20
    },
    after = { ...before, kind: 'native-tool-after', at: 29 };
  assert.equal(continuationObservations(states, traffic, [before, after], { scenario: 'child-resume' })[0].passed, true);
  assert.deepEqual(continuationObservations(states, traffic, [before, { ...after, eventId: 'other' }], { scenario: 'child-resume' }), []);
  assert.deepEqual(
    continuationObservations(states, traffic, [{ ...before, targetHash: 'different' }, after], { scenario: 'child-resume' }),
    []
  );
});
test('bench all five compaction controls are configured without changing provider routes', t => {
  assert.deepEqual(hostProtocols('codex'), ['responses']);
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bench-continuations-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const host of ['codex', 'claude', 'opencode', 'pi']) {
    const env = environment(path.join(root, host)),
      protocol = host === 'codex' ? 'responses' : host === 'claude' ? 'messages' : 'chat-completions';
    const result = configureHost(host, {
      env,
      workspace: root,
      route: { protocol, model: 'fixture' },
      gateway: { key: 'local-only', baseURL: 'http://127.0.0.1:4000/v1' },
      limits: { maxOutputTokens: 256, requestsPerCell: 10 },
      continuation: 'compaction'
    });
    assert.ok(result.args.length);
    if (host === 'codex')
      assert.match(fs.readFileSync(path.join(env.CODEX_HOME, 'config.toml'), 'utf8'), /model_auto_compact_token_limit = 1024/);
    if (host === 'claude') assert.equal(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '1');
    if (host === 'pi')
      assert.equal(JSON.parse(fs.readFileSync(path.join(env.PI_CODING_AGENT_DIR, 'settings.json'))).compaction.reserveTokens, 4096);
  }
});
test('bench scenario prompts disclose late creation and native resume rather than reset', () => {
  assert.match(scenarioPrompt('late-child', { host: 'codex', timeMs: 10000 }), /at least 5 seconds/);
  for (const host of ['codex', 'claude', 'opencode'])
    assert.match(scenarioPrompt('child-resume', { host, timeMs: 1000 }), /exact|same native/);
});
test('bench Pi session auto-retry is disabled except one retry in retry/reconnect cells, with no SDK retries', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bench-pi-retry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const continuation of [undefined, 'baseline', 'compaction', 'late-child', 'retry', 'reconnect']) {
    const env = environment(path.join(root, String(continuation)));
    configureHost('pi', {
      env,
      workspace: root,
      route: { protocol: 'chat-completions', model: 'fixture' },
      gateway: { key: 'local-only', baseURL: 'http://127.0.0.1:4000/v1' },
      limits: { maxOutputTokens: 256, requestsPerCell: 10 },
      continuation
    });
    const settings = JSON.parse(fs.readFileSync(path.join(env.PI_CODING_AGENT_DIR, 'settings.json')));
    assert.deepEqual(settings.retry, {
      enabled: ['retry', 'reconnect'].includes(continuation),
      maxRetries: 1,
      provider: { maxRetries: 0 }
    });
    assert.equal(settings.defaultProvider, 'bench');
    assert.equal(Boolean(settings.compaction), continuation === 'compaction');
  }
});
