import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureHost, hostProtocols } from '../bench/hosts.mjs';
import { environment } from '../bench/workspace.mjs';
import { textFingerprints, DIALECTS } from '../bench/protocols.mjs';
import { gateway } from '../bench/gateway.mjs';
import { fakeProvider } from '../bench/fake-provider.mjs';
import { nativeEvents } from '../bench/evidence.mjs';
import { hash } from '../bench/util.mjs';
import { profile } from './bench-helpers.mjs';

test('bench Grok Build route: custom provider through the gateway, side requests on the approved model, no prewarm, prompt after -p', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bench-grok-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(hostProtocols('grok'), ['chat-completions', 'responses', 'messages']);
  const env = environment(root);
  const r = configureHost('grok', {
    env,
    workspace: root,
    route: { protocol: 'responses', model: 'fixture-model' },
    gateway: { key: 'local-only', baseURL: 'http://127.0.0.1:4000/v1' },
    limits: { maxOutputTokens: 256, requestsPerCell: 10 },
    effort: 'low',
    cli: { version: '1.0.45' }
  });
  const toml = fs.readFileSync(path.join(env.GROK_HOME, 'config.toml'), 'utf8');
  assert.match(toml, /default = "bench"\nsession_summary = "bench"/);
  assert.match(toml, /base_url = "http:\/\/127\.0\.0\.1:4000\/v1"/);
  assert.match(toml, /api_backend = "responses"/);
  assert.match(toml, /env_key = "HURRYUP_BENCH_LOCAL_KEY"/);
  assert.doesNotMatch(toml, /local-only/, 'the key stays in the environment');
  assert.equal(env.GROK_SAMPLER_SHARED_CLIENT, '0');
  assert.match(toml, /reasoning_effort = "low"/, 'effort is set on the model: the flag is ignored for a custom model');
  assert.deepEqual(r, { args: ['--output-format', 'json', '--yolo', '--no-auto-update', '-p'], stdin: false });
});

test("bench delivery fingerprints see a hook text inside Grok's denial and system-reminder wrappers", () => {
  const text = 'HURRYUP: reached or exceeded: 6s of the 5s time limit.\nHURRYUP: second line.';
  const found = new Set(
    textFingerprints({
      messages: [
        { role: 'tool', content: `Hook denied: ${text}` },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `<system-reminder>\nContext from PostToolUse hook 'global/hurry-up:post_tool_use[0].hooks[0]':\n${text}\n</system-reminder>`
            }
          ]
        }
      ]
    }).map(f => f.hash)
  );
  assert.ok(found.has(hash(text)));
  assert.ok(
    !new Set(
      textFingerprints({ messages: [{ role: 'tool', content: `Hook denied: ${text.slice(0, 40)}… [+17 chars]` }] }).map(f => f.hash)
    ).has(hash(text)),
    'a clipped reason is not the reminder'
  );
});

test('bench gateway binds Grok requests by x-grok-session-id and labels its session-title and turn-summary side requests unbound', async t => {
  const p = profile('/tmp/bench-grok-gateway');
  const fake = await fakeProvider({ protocol: 'chat-completions' });
  t.after(() => fake.close());
  const gate = await gateway({
    nativeHost: 'grok',
    route: { ...p.routes.approved, protocol: 'chat-completions', baseURL: fake.baseURL },
    secret: 'supervisor-only',
    limits: p.limits
  });
  t.after(() => gate.close());
  const send = (headers, tools = []) =>
    fetch(gate.baseURL.replace(/\/v1$/, '') + DIALECTS['chat-completions'].path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + gate.key, ...headers },
      body: JSON.stringify({ model: 'fixture-model', messages: [{ role: 'user', content: 'x' }], tools, stream: false })
    }).then(r => r.text());
  await send({ 'x-grok-session-id': '', 'x-grok-req-id': '' }, [{ type: 'function', function: { name: 'session_title', parameters: {} } }]);
  await send({ 'x-grok-session-id': 'root-session', 'x-grok-req-id': 'r1' }, [
    { type: 'function', function: { name: 'read_file', parameters: {} } }
  ]);
  await send({ 'x-grok-session-id': 'root-session', 'x-grok-req-id': 'xai-turn-summary-1' });
  const requests = gate.observed.filter(e => e.kind === 'request');
  assert.deepEqual(
    requests.map(r => [r.hostAuxiliary ?? null, r.trusted ?? false]),
    [
      ['session-title', false],
      [null, true],
      ['turn-summary', false]
    ]
  );
  assert.equal(requests[1].participant, hash('root-session'));
});

test("bench reads Grok Build's headless JSON answer and session", () => {
  const stdout = JSON.stringify(
    { text: 'Done.\n{"status":"partial","summary":"s"}', stopReason: 'end_turn', sessionId: 'abc', requestId: 'r' },
    null,
    2
  );
  const events = nativeEvents('grok', stdout);
  assert.ok(events.some(e => e.kind === 'native-session' && e.id === hash('abc')));
  assert.ok(events.some(e => e.kind === 'native-answer-claim' && e.claim === 'partial'));
});
