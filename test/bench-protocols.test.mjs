import test from 'node:test';
import assert from 'node:assert/strict';
import { gateway } from '../bench/gateway.mjs';
import { fakeProvider } from '../bench/fake-provider.mjs';
import { DIALECTS, StreamObserver } from '../bench/protocols.mjs';
import { profile } from './bench-helpers.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';
const p = profile('/tmp/bench-protocol-fixture');
async function rig(t, protocol, script, limits = {}) {
  const fake = await fakeProvider({ protocol, script });
  t.after(() => fake.close());
  const gate = await gateway({
    route: { ...p.routes.approved, protocol, baseURL: fake.baseURL },
    secret: 'supervisor-only-secret',
    limits: { ...p.limits, ...limits }
  });
  t.after(() => gate.close());
  return { fake, gate };
}
function request(gate, protocol, body = {}) {
  return fetch(gate.baseURL.replace(/\/v1$/, '') + DIALECTS[protocol].path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + gate.key },
    body: JSON.stringify({ model: 'fixture-model', input: 'fixture', messages: [{ role: 'user', content: 'fixture' }], ...body })
  });
}
for (const protocol of Object.keys(DIALECTS))
  for (const stream of [false, true])
    test(`bench ${protocol} ${stream ? 'streaming' : 'JSON'} preserves tool and usage frames`, async t => {
      const { fake, gate } = await rig(t, protocol, [{ tool: { name: 'read_file', arguments: { path: 'ranges.mjs' } }, split: true }]);
      const response = await request(gate, protocol, { stream });
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.match(text, /read_file/);
      assert.match(text, /ranges.mjs/);
      assert.ok(gate.observed.some(e => e.kind === 'usage'));
      assert.equal(fake.requests[0].body[DIALECTS[protocol].cap], 128);
      assert.equal(
        fake.requests[0].headers.authorization ?? fake.requests[0].headers['x-api-key'],
        protocol === 'messages' ? 'supervisor-only-secret' : 'Bearer supervisor-only-secret'
      );
      assert.ok(!JSON.stringify(gate.observed).includes('supervisor-only-secret'));
    });
test('bench gateway rejects models, fallback, redirects, credentials, paths and request exhaustion', async t => {
  const { fake, gate } = await rig(t, 'responses', [{ text: 'ok' }, { model: 'unapproved' }], { requestsPerCell: 3 });
  let r = await request(gate, 'responses', { model: 'unapproved' });
  assert.equal(r.status, 502);
  assert.equal(fake.requests.length, 0);
  r = await request(gate, 'responses');
  assert.equal(r.status, 200);
  await r.text();
  r = await request(gate, 'responses');
  assert.equal(r.status, 502);
  r = await request(gate, 'responses');
  assert.equal(r.status, 429);
  assert.equal(fake.requests.length, 2);
  r = await fetch(gate.baseURL + '/responses', { method: 'POST', body: '{}' });
  assert.equal(r.status, 401);
  const second = await rig(t, 'responses', [{ status: 302 }]);
  r = await request(second.gate, 'responses');
  assert.equal(r.status, 502);
  assert.ok(second.gate.observed.some(e => e.code === 'UPSTREAM_REDIRECT'));
});
test('bench response byte ceiling stops oversized streaming output', async t => {
  const { gate } = await rig(t, 'messages', [{ text: 'x'.repeat(50000) }], { maxResponseBytes: 1024 });
  await assert.rejects(async () => {
    const response = await request(gate, 'messages', { stream: true });
    await response.text();
  });
  assert.ok(gate.observed.some(e => e.code === 'RESPONSE_SIZE'));
});
test('bench protocol decoder handles split UTF-8, CRLF and end markers', () => {
  const values = [],
    o = new StreamObserver({ onValue: v => values.push(v) });
  const input = Buffer.from('data: {"text":"é"}\r\n\r\ndata: [DONE]\n');
  for (const b of input) o.push(Buffer.from([b]));
  o.finish();
  assert.deepEqual(values, [{ text: 'é' }]);
});
test('bench gateway aborts upstream after downstream disconnect', async t => {
  let aborted = false;
  let ready;
  const started = new Promise(r => {
    ready = r;
  });
  const gate = await gateway({
    route: p.routes.approved,
    secret: 'not-for-child',
    limits: p.limits,
    fetchImpl: async (url, options) => {
      ready();
      return new Promise((resolve, reject) =>
        options.signal.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(new Error('aborted'));
          },
          { once: true }
        )
      );
    }
  });
  t.after(() => gate.close());
  const controller = new AbortController();
  const promise = fetch(gate.baseURL + '/responses', {
    method: 'POST',
    signal: controller.signal,
    headers: { authorization: 'Bearer ' + gate.key },
    body: JSON.stringify({ model: 'fixture-model' })
  });
  await started;
  controller.abort();
  await assert.rejects(promise);
  for (let i = 0; i < 20 && !aborted; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(aborted, true);
});
test('bench gateway names a response cut off by the stream wall STREAM_WALL, not a protocol failure', async t => {
  const { gate } = await rig(t, 'responses', [{ text: 'too slow', delayMs: 1500 }], { streamWallMs: 300 });
  const r = await request(gate, 'responses', { stream: true });
  assert.equal(r.status, 504);
  await r.text();
  assert.deepEqual(
    gate.observed.filter(e => e.kind === 'guard-rejection').map(e => e.code),
    ['STREAM_WALL']
  );
});
test('bench gateway names STREAM_WALL for a live stream that stalls after response.created (live round 12, Codex)', async t => {
  // A real loopback upstream: the response starts (headers and response.created) and then sends nothing more.
  const model = p.routes.approved.resolvedModel,
    sockets = new Set(),
    server = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1', model, status: 'in_progress' } })}\n\n`
      );
    });
  server.on('connection', c => {
    sockets.add(c);
    c.once('close', () => sockets.delete(c));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const c of sockets) c.destroy();
    server.close();
  });
  const gate = await gateway({
    route: { ...p.routes.approved, protocol: 'responses', baseURL: `http://127.0.0.1:${server.address().port}/v1` },
    secret: 'supervisor-only-secret',
    limits: { ...p.limits, streamWallMs: 400 }
  });
  t.after(() => gate.close());
  const r = await request(gate, 'responses', { stream: true });
  assert.equal(r.status, 200, 'the stream had started');
  await assert.rejects(r.text());
  for (let i = 0; i < 50 && !gate.observed.some(e => e.kind === 'guard-rejection'); i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(
    gate.observed.some(e => e.kind === 'provider-response-identity'),
    'bytes after response.created were read'
  );
  assert.deepEqual(
    gate.observed.filter(e => e.kind === 'guard-rejection').map(e => e.code),
    ['STREAM_WALL']
  );
});
test("bench gateway keeps a real protocol error's code after the stream wall fired (Grok 4.7 review)", async t => {
  // The upstream body ignores the abort and, after the wall, sends a frame from an unapproved model: that is MODEL_FALLBACK.
  const model = p.routes.approved.resolvedModel,
    frame = (type, m) =>
      new TextEncoder().encode(`event: ${type}\ndata: ${JSON.stringify({ type, response: { id: 'resp_1', model: m } })}\n\n`);
  const fetchImpl = async () =>
    new Response(
      new ReadableStream({
        async start(c) {
          c.enqueue(frame('response.created', model));
          await new Promise(r => setTimeout(r, 600));
          c.enqueue(frame('response.in_progress', 'fallback-model'));
          c.close();
        }
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    );
  const gate = await gateway({
    route: { ...p.routes.approved, protocol: 'responses' },
    secret: 'supervisor-only-secret',
    limits: { ...p.limits, streamWallMs: 300 },
    fetchImpl
  });
  t.after(() => gate.close());
  const r = await request(gate, 'responses', { stream: true });
  await r.text().catch(() => {});
  for (let i = 0; i < 100 && !gate.observed.some(e => e.kind === 'guard-rejection'); i++) await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(
    gate.observed.filter(e => e.kind === 'guard-rejection').map(e => e.code),
    ['MODEL_FALLBACK']
  );
});
test('bench gateway names a stream the provider ended with a failure and marks which responses completed (live round 16)', async t => {
  const model = p.routes.approved.resolvedModel,
    frame = v => `event: ${v.type}\ndata: ${JSON.stringify(v)}\n\n`;
  const bodies = [
    [
      { type: 'response.created', response: { id: 'r1', model } },
      {
        type: 'response.failed',
        response: { id: 'r1', model, status: 'failed', error: { code: 'server_error', message: 'secret detail' } }
      }
    ],
    [
      { type: 'response.created', response: { id: 'r2', model } },
      {
        type: 'response.completed',
        response: { id: 'r2', model, status: 'completed', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }
      }
    ]
  ];
  let n = 0;
  const fetchImpl = async () =>
    new Response(bodies[n++].map(frame).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const gate = await gateway({
    route: { ...p.routes.approved, protocol: 'responses' },
    secret: 'supervisor-only-secret',
    limits: p.limits,
    fetchImpl
  });
  t.after(() => gate.close());
  for (const _ of bodies) await (await request(gate, 'responses', { stream: true })).text();
  assert.deepEqual(
    gate.observed.filter(e => e.kind === 'provider-stream-error').map(e => [e.requestId, e.failureType, e.code]),
    [[1, 'response.failed', 'server_error']]
  );
  assert.deepEqual(
    gate.observed.filter(e => e.kind === 'response').map(e => [e.requestId, e.status, e.completed]),
    [
      [1, 200, false],
      [2, 200, true]
    ]
  );
  assert.ok(!JSON.stringify(gate.observed).includes('secret detail'), 'no provider message text is kept');
});
