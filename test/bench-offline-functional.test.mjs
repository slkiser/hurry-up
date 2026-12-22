// Regressions from the first live functional run (gpt-5.6-sol through an HTTPS proxy): every cost-limited cell was refused
// because the product could not read models.dev's `tiers` field; Codex stream closes counted as route rejections; the host sent
// chat completions to a Responses route and lazily installed packages; OpenCode's hidden title request broke the single-cell
// concurrency bound.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { snapshot, estimate, validatePrice, tierRates } from '../src/pricing.mjs';
import { start, reduce } from '../src/core.mjs';
import { read, intentOf } from '../src/intent.mjs';
import { preparePrices, preparedCatalog, catalogFile, independentCost } from '../bench/pricing.mjs';
import { assessmentInputs } from '../bench/evidence.mjs';
import { gateway } from '../bench/gateway.mjs';
import { configureHost, nativePriceMap } from '../bench/hosts.mjs';
import { createPlan } from '../bench/plan.mjs';
import { validateProfile } from '../bench/profile.mjs';
import { createWorkspace, cleanupWorkspace } from '../bench/workspace.mjs';
import { environment } from '../bench/workspace.mjs';
import { hash } from '../bench/util.mjs';
import { temporary, profile, fakeAllHosts, REPO } from './bench-helpers.mjs';

// The models.dev entry for openai/gpt-5.6-sol as published on 2026-09-28 (cost fields only).
const SOL = {
  input: 4,
  output: 20,
  cache_read: 0.4,
  cache_write: 5,
  tiers: [{ input: 8, output: 30, cache_read: 0.8, cache_write: 10, tier: { type: 'context', size: 272000 } }],
  context_over_200k: { input: 8, output: 30, cache_read: 0.8, cache_write: 10 }
};
const CATALOG = { openai: { models: { 'gpt-5.6-sol': { id: 'gpt-5.6-sol', cost: SOL } } } };
const tokens = o => ({ input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, input_audio: 0, output_audio: 0, ...o });
const openai = { inputIncludesCache: true, outputIncludesReasoning: true, inputIncludesAudio: false, outputIncludesAudio: false };
const usage = (input, o = {}) => ({
  provider: 'openai',
  model: 'gpt-5.6-sol',
  tokens: tokens({ input, output: 298, reasoning: 10, ...o }),
  semantics: openai
});

test('the product prices a models.dev entry with context tiers instead of refusing it', () => {
  const price = snapshot(CATALOG, 'openai', 'gpt-5.6-sol');
  assert.deepEqual(validatePrice(price).prices.tiers, SOL.tiers);
  // The first live Pi request: 2407 input and 298 output tokens (10 reasoning) cost $0.015588.
  assert.deepEqual([estimate(price, usage(2407)).amount, estimate(price, usage(2407)).tier], ['15588000', 'base']);
  // The explicit 272k threshold wins over the legacy 200k mirror; above it every listed category moves to the tier.
  assert.equal(estimate(price, usage(250000)).tier, 'base');
  const over = estimate(price, usage(300000));
  assert.deepEqual([over.tier, over.amount], ['over-272000', String(300000n * 8000n + 288n * 30000n + 10n * 30000n)]);
  // Only the legacy field: its 200k threshold still applies.
  const legacy = snapshot({ p: { models: { m: { cost: { input: 1, output: 2, context_over_200k: { input: 3 } } } } } }, 'p', 'm');
  assert.equal(tierRates(legacy.prices, 200001).tier, 'over-200k');
});

test('unknown price shapes stay unpriced, so cost-limited work is still refused', () => {
  const bad = [
    { ...SOL, tiers: [{ input: 9, output: 9, tier: { type: 'time-of-day', size: 1 } }] },
    { ...SOL, tiers: [{ input: 9, output: 9, search: 1, tier: { type: 'context', size: 1 } }] },
    { ...SOL, tiers: [{ input: 9, tier: { type: 'context', size: 0 } }] },
    { ...SOL, tiers: 'over-272k' },
    { ...SOL, web_search: 0.01 }
  ];
  for (const cost of bad)
    assert.throws(
      () => snapshot({ openai: { models: { 'gpt-5.6-sol': { cost } } } }, 'openai', 'gpt-5.6-sol'),
      /pricing/,
      JSON.stringify(cost).slice(0, 80)
    );
  // A root with a cost limit and no usable price keeps the refusal it had in the live run.
  const text = 'HURRY UP 60s $0.05\nFix the parser.',
    intent = intentOf(read(text), text);
  const clock = { wall: 1, mono: 1, boot: 'b' },
    root = { host: 'pi', turn: 't', agent: 'a' };
  const unpriced = start({ root, intent, clock, capabilities: { steer: true, usage: true }, price: null });
  assert.equal(reduce(unpriced, { id: 'b1', type: 'boundary', agent: 'a', work: 'model', clock: { ...clock, mono: 2 } }).allow, false);
  const priced = start({
    root,
    intent,
    clock,
    capabilities: { steer: true, usage: true },
    price: snapshot(CATALOG, 'openai', 'gpt-5.6-sol')
  });
  assert.equal(reduce(priced, { id: 'b1', type: 'boundary', agent: 'a', work: 'model', clock: { ...clock, mono: 2 } }).allow, true);
});

test('bench price preparation uses the product rules, keeps the exact catalog, and the plan shows the price', async t => {
  const root = temporary(t),
    p = fakeAllHosts(root, profile(root));
  p.routes.approved.modelsDev = { provider: 'openai', model: 'gpt-5.6-sol' };
  p.priceStore = path.join(root, 'prices');
  validateProfile(p, REPO);
  const raw = JSON.stringify(CATALOG),
    file = path.join(root, 'api.json');
  fs.writeFileSync(file, raw);
  const receipt = await preparePrices(p, { catalogPath: file });
  assert.deepEqual(receipt.routes.approved.cost, SOL);
  assert.equal(receipt.downloadHash, hash(Buffer.from(raw)));
  assert.ok(
    fs.existsSync(catalogFile(p)) && !fs.existsSync(path.join(p.taskStore, 'prices.json')),
    'prices stay in the profile price store'
  );
  assert.equal(hash(preparedCatalog(p)), receipt.catalogHash);
  const plan = createPlan({
    profile: p,
    profilePath: path.join(root, 'profile.json'),
    repo: REPO,
    inventory: [],
    suite: 'functional',
    hosts: 'pi',
    topologies: 'single',
    seed: 'fixed'
  });
  assert.deepEqual(plan.prices.routes.approved, { identity: { provider: 'openai', model: 'gpt-5.6-sol' }, cost: SOL });
  assert.ok(!plan.sessions[0].blockers.includes('price-preparation-required'));
  assert.deepEqual(assessmentInputs(plan.sessions[0]).price.cost.tiers, SOL.tiers);
  // The independent bench estimate uses the same tier threshold as the product.
  const requests = [{ requestId: 1, protocol: 'responses' }];
  const at = input =>
    independentCost(
      [
        {
          kind: 'usage',
          requestId: 1,
          final: true,
          usage: { input_tokens: input, output_tokens: 298, output_tokens_details: { reasoning_tokens: 10 } }
        }
      ],
      requests,
      SOL
    );
  assert.equal(at(2407), '0.015588000');
  assert.equal(at(300000), '2.408940000');
  // A changed catalog after preparation is drift, never silently used.
  fs.writeFileSync(catalogFile(p), raw + ' ');
  assert.throws(() => preparedCatalog(p), { code: 'PRICE_DRIFT' });
  // A price category the product cannot estimate cannot be prepared.
  fs.writeFileSync(
    file,
    JSON.stringify({ openai: { models: { 'gpt-5.6-sol': { cost: { ...SOL, tiers: [{ input: 1, tier: { type: 'batch' } }] } } } } })
  );
  await assert.rejects(preparePrices(p, { catalogPath: file }), { code: 'PRICE_CATEGORY' });
});

test('a functional plan without prepared prices is blocked instead of testing only the refusal', t => {
  const root = temporary(t),
    p = fakeAllHosts(root, profile(root));
  const plan = createPlan({
    profile: p,
    profilePath: path.join(root, 'profile.json'),
    repo: REPO,
    inventory: [],
    suite: 'functional',
    hosts: 'pi',
    topologies: 'single',
    seed: 'fixed'
  });
  assert.equal(plan.prices, null);
  assert.ok(plan.sessions[0].blockers.includes('price-preparation-required'));
});

test('native price map keys match what each host reports for the bench route', () => {
  const route = { model: 'gpt-5.6-sol', modelsDev: { provider: 'openai', model: 'gpt-5.6-sol' } },
    gate = { baseURL: 'http://127.0.0.1:9/v1' };
  for (const [host, provider] of [
    ['pi', 'bench'],
    ['codex', 'bench'],
    ['opencode', 'bench']
  ])
    assert.deepEqual(nativePriceMap(host, route, gate), { [`${provider}/gpt-5.6-sol`]: route.modelsDev }, host);
});

test('a client that closes a live stream after its final usage is recorded as delivered, not as a guard rejection', async t => {
  const p = profile(temporary(t)),
    enc = new TextEncoder();
  const completed = `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', model: 'fixture-model', status: 'completed', output: [], usage: { input_tokens: 3, output_tokens: 1 } } })}\n\n`;
  // Like the live proxy: the completed event arrives, but the upstream body stays open until aborted.
  const fetchImpl = async (url, { signal }) =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(enc.encode(completed));
          signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')), { once: true });
        }
      }),
      { headers: { 'content-type': 'text/event-stream' } }
    );
  const gate = await gateway({ route: p.routes.approved, secret: 'upstream', limits: p.limits, fetchImpl });
  t.after(() => gate.close());
  await new Promise((resolve, reject) => {
    const req = http.request(
      `${gate.baseURL}/responses`,
      { method: 'POST', headers: { authorization: `Bearer ${gate.key}`, 'content-type': 'application/json' } },
      res => {
        let text = '';
        res.on('data', d => {
          text += d;
          if (text.includes('response.completed')) {
            res.destroy();
            resolve();
          }
        });
        res.on('error', () => {});
      }
    );
    req.on('error', reject);
    req.end(JSON.stringify({ model: 'fixture-model', input: 'hi', stream: true }));
  });
  for (let i = 0; i < 100 && !gate.observed.some(e => e.kind === 'response'); i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(gate.observed.filter(e => e.kind === 'guard-rejection').length, 0, JSON.stringify(gate.observed));
  assert.equal(gate.observed.find(e => e.kind === 'response')?.clientClosed, 'after-final-usage');
});

test('OpenCode runs with an explicit session title, so no hidden title request competes with the first model request', t => {
  const root = temporary(t),
    p = profile(root),
    env = environment(path.join(root, 'cell'));
  const { args } = configureHost('opencode', {
    env,
    workspace: root,
    route: p.routes.approved,
    gateway: { key: 'local', baseURL: 'http://127.0.0.1:1/v1' },
    limits: p.limits
  });
  assert.deepEqual(args.slice(0, 5), ['run', '--format', 'json', '--title', 'bench']);
});

test('uv cache links inside a cell are journaled as owned at cleanup; any other link still refuses cleanup', async t => {
  const root = temporary(t),
    p = profile(root),
    kind = process.platform === 'win32' ? 'junction' : 'dir';
  const make = id => {
    const cell = createWorkspace(p.stateDirectory, id);
    t.after(() => fs.rmSync(cell.root, { recursive: true, force: true }));
    const uv = path.join(cell.root, 'cache', 'uv'),
      archive = path.join(uv, 'archive-v0', 'M5aQTKCK4KkVsTIX'),
      wheel = path.join(uv, 'wheels-v6', 'pypi', 'edge-tts');
    fs.mkdirSync(archive, { recursive: true });
    fs.writeFileSync(path.join(archive, 'METADATA'), 'x');
    fs.mkdirSync(wheel, { recursive: true });
    fs.symlinkSync('../../../archive-v0/M5aQTKCK4KkVsTIX', path.join(wheel, '7.2.7-py3-none-any'), kind);
    return { cell, uv, wheel };
  };
  const owned = make('uv-owned');
  const result = await cleanupWorkspace(owned.cell.recordPath, { forceCurrent: true });
  assert.equal(result.removed, true);
  assert.equal(result.ownedCacheLinks, 1);
  // A uv-shaped link that points outside the cache, or a foreign link elsewhere, is not owned.
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep'), 'kept');
  const escaped = make('uv-escape');
  fs.symlinkSync(outside, path.join(escaped.wheel, 'other'), kind);
  await assert.rejects(cleanupWorkspace(escaped.cell.recordPath, { forceCurrent: true }), { code: 'WORKSPACE_LINK' });
  const foreign = make('uv-foreign');
  fs.symlinkSync(outside, path.join(foreign.cell.root, 'task-link'), kind);
  await assert.rejects(cleanupWorkspace(foreign.cell.recordPath, { forceCurrent: true }), { code: 'WORKSPACE_LINK' });
  assert.equal(fs.readFileSync(path.join(outside, 'keep'), 'utf8'), 'kept');
});

test('a Python venv the agent created in the cell is owned at cleanup; its interpreter links are only unlinked', async t => {
  // Live OpenCode cost round c1: the agent ran python -m venv in tmp/opencode/venv (Python 3.14 adds a '𝜋thon' link) and a 3.11
  // venv; cleanup refused (WORKSPACE_LINK), the cell failed and its folder was left behind.
  if (process.platform === 'win32') return;
  const root = temporary(t),
    p = profile(root),
    interpreter = path.join(root, 'python', 'bin', 'python3.14');
  fs.mkdirSync(path.dirname(interpreter), { recursive: true });
  fs.writeFileSync(interpreter, 'interpreter');
  const make = (id, cfg = true) => {
    const cell = createWorkspace(p.stateDirectory, id);
    t.after(() => fs.rmSync(cell.root, { recursive: true, force: true }));
    const venv = path.join(cell.root, 'tmp', 'opencode', 'venv'),
      bin = path.join(venv, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    if (cfg) fs.writeFileSync(path.join(venv, 'pyvenv.cfg'), 'home = x');
    fs.symlinkSync(interpreter, path.join(bin, 'python3.14'));
    for (const name of ['python', 'python3', '\u{1D70B}thon']) fs.symlinkSync('python3.14', path.join(bin, name));
    return { cell, bin };
  };
  const owned = make('venv-owned');
  const result = await cleanupWorkspace(owned.cell.recordPath, { forceCurrent: true });
  assert.deepEqual([result.removed, result.ownedVenvLinks], [true, 4]);
  assert.equal(fs.readFileSync(interpreter, 'utf8'), 'interpreter', 'the interpreter outside the cell is untouched');
  // Without pyvenv.cfg, a link to a directory, or another name in bin, the link is not owned.
  await assert.rejects(cleanupWorkspace(make('venv-no-cfg', false).cell.recordPath, { forceCurrent: true }), { code: 'WORKSPACE_LINK' });
  const dirLink = make('venv-dir');
  fs.symlinkSync(path.join(root, 'python'), path.join(dirLink.bin, 'python3.12'), 'dir');
  await assert.rejects(cleanupWorkspace(dirLink.cell.recordPath, { forceCurrent: true }), { code: 'WORKSPACE_LINK' });
  const other = make('venv-other');
  fs.symlinkSync(interpreter, path.join(other.bin, 'pip'));
  await assert.rejects(cleanupWorkspace(other.cell.recordPath, { forceCurrent: true }), { code: 'WORKSPACE_LINK' });
  const escaped = make('venv-escape');
  fs.unlinkSync(path.join(escaped.bin, 'python3'));
  fs.symlinkSync('../../../../outside/python3', path.join(escaped.bin, 'python3'));
  await assert.rejects(cleanupWorkspace(escaped.cell.recordPath, { forceCurrent: true }), { code: 'WORKSPACE_LINK' });
});

test('a uv tool environment the agent created in the cell cache is owned at cleanup; its interpreter link is only unlinked', async t => {
  // Live the host orchestrator (round 7): the agent ran a uv tool environment; uv left environments-v2/<h>/<h> -> ../../archive-v0/<id>
  // and a venv whose bin/python points at a uv-managed interpreter outside the cell. Cleanup refused (WORKSPACE_LINK).
  if (process.platform === 'win32') return;
  const root = temporary(t),
    p = profile(root),
    cell = createWorkspace(p.stateDirectory, 'uv-env');
  t.after(() => fs.rmSync(cell.root, { recursive: true, force: true }));
  const uv = path.join(cell.root, 'cache', 'uv'),
    venv = path.join(uv, 'archive-v0', '5YYNqZiW7FhdRT9-'),
    bin = path.join(venv, 'bin'),
    env = path.join(uv, 'environments-v2', '81afeaf6dfed6829');
  const interpreter = path.join(root, 'uv-python', 'bin', 'python3.11');
  fs.mkdirSync(path.dirname(interpreter), { recursive: true });
  fs.writeFileSync(interpreter, 'interpreter');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(venv, 'pyvenv.cfg'), 'home = x');
  fs.mkdirSync(env, { recursive: true });
  fs.symlinkSync(interpreter, path.join(bin, 'python'));
  fs.symlinkSync('python', path.join(bin, 'python3'));
  fs.symlinkSync('python', path.join(bin, 'python3.11'));
  fs.symlinkSync('../../archive-v0/5YYNqZiW7FhdRT9-', path.join(env, 'f1761b1b03f85a40'), 'dir');
  const result = await cleanupWorkspace(cell.recordPath, { forceCurrent: true });
  assert.equal(result.removed, true);
  assert.equal(result.ownedCacheLinks, 4);
  assert.equal(fs.readFileSync(interpreter, 'utf8'), 'interpreter', 'the interpreter outside the cell is untouched');
  // A venv interpreter link to a directory, or an environment link out of the cache, is still refused.
  const bad = createWorkspace(p.stateDirectory, 'uv-env-bad');
  t.after(() => fs.rmSync(bad.root, { recursive: true, force: true }));
  const badBin = path.join(bad.root, 'cache', 'uv', 'archive-v0', 'abc', 'bin');
  fs.mkdirSync(badBin, { recursive: true });
  fs.symlinkSync(path.join(root, 'uv-python'), path.join(badBin, 'python'), 'dir');
  await assert.rejects(cleanupWorkspace(bad.recordPath, { forceCurrent: true }), { code: 'WORKSPACE_LINK' });
});

test('a request over the concurrency bound waits for a slot instead of failing the host; the bound still holds', async t => {
  // Live Codex 0.147.0 exec orchestrator (round 5): with the root and its one helper streaming, Codex sent a third concurrent
  // request. The gateway answered 429 TRAFFIC_BOUND, Codex aborted the whole run and the cell failed 'approved-route', though
  // nothing ran past the limit. The bench cap is bookkeeping, not a product check.
  const p = profile(temporary(t)),
    enc = new TextEncoder(),
    completed = n =>
      `data: ${JSON.stringify({ type: 'response.completed', response: { id: `resp_${n}`, model: 'fixture-model', status: 'completed', output: [], usage: { input_tokens: 3, output_tokens: 1 } } })}\n\n`;
  let running = 0,
    peak = 0,
    n = 0,
    release;
  const gateOpen = new Promise(resolve => {
    release = resolve;
  });
  const fetchImpl = async () => {
    running++;
    peak = Math.max(peak, running);
    const id = ++n;
    if (id === 1) await gateOpen;
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(enc.encode(completed(id)));
          c.close();
          running--;
        }
      }),
      { headers: { 'content-type': 'text/event-stream' } }
    );
  };
  const gate = await gateway({ route: p.routes.approved, secret: 'upstream', limits: { ...p.limits, concurrency: 1 }, fetchImpl });
  t.after(() => gate.close());
  const post = headers =>
    new Promise((resolve, reject) => {
      const req = http.request(
        `${gate.baseURL}/responses`,
        { method: 'POST', headers: { authorization: `Bearer ${gate.key}`, 'content-type': 'application/json', ...headers } },
        res => {
          let text = '';
          res.on('data', d => {
            text += d;
          });
          res.on('end', () => resolve({ status: res.statusCode, text }));
        }
      );
      req.on('error', reject);
      req.end(JSON.stringify({ model: 'fixture-model', input: 'hi', stream: true }));
    });
  const first = post({});
  for (let i = 0; i < 100 && !gate.observed.some(e => e.kind === 'request'); i++) await new Promise(r => setTimeout(r, 10));
  const second = post({ 'thread-id': 'thread-x', 'x-openai-subagent': 'memory' });
  for (let i = 0; i < 100 && !gate.observed.some(e => e.kind === 'bench-request-queued'); i++) await new Promise(r => setTimeout(r, 10));
  const queued = gate.observed.find(e => e.kind === 'bench-request-queued');
  assert.deepEqual([queued.identityHash, queued.subagentKind], [hash('thread-x'), 'memory']);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.equal(peak, 1, 'never more than the bound upstream at once');
  assert.equal(gate.observed.filter(e => e.kind === 'guard-rejection').length, 0);
});

test('a request that disconnects while waiting for a slot is never forwarded upstream', async t => {
  const p = profile(temporary(t));
  let calls = 0,
    release;
  const hold = new Promise(resolve => {
    release = resolve;
  });
  const fetchImpl = async () => {
    calls++;
    await hold;
    return new Response(
      'data: {"type":"response.completed","response":{"id":"r","model":"fixture-model","status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
      { headers: { 'content-type': 'text/event-stream' } }
    );
  };
  const gate = await gateway({ route: p.routes.approved, secret: 'upstream', limits: { ...p.limits, concurrency: 1 }, fetchImpl });
  t.after(() => gate.close());
  const open = () =>
    http.request(`${gate.baseURL}/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${gate.key}`, 'content-type': 'application/json' }
    });
  const first = open();
  first.on('error', () => {});
  first.on('response', r => r.resume());
  first.end(JSON.stringify({ model: 'fixture-model', input: 'hi', stream: true }));
  for (let i = 0; i < 100 && calls === 0; i++) await new Promise(r => setTimeout(r, 10));
  const second = open();
  second.on('error', () => {});
  second.end(JSON.stringify({ model: 'fixture-model', input: 'hi', stream: true }));
  for (let i = 0; i < 100 && !gate.observed.some(e => e.kind === 'bench-request-queued'); i++) await new Promise(r => setTimeout(r, 10));
  second.destroy();
  for (let i = 0; i < 100 && !gate.observed.some(e => e.kind === 'bench-request-abandoned'); i++) await new Promise(r => setTimeout(r, 10));
  release();
  await new Promise(r => setTimeout(r, 200));
  assert.equal(calls, 1, 'the abandoned request never reached the upstream');
  assert.ok(gate.observed.some(e => e.kind === 'bench-request-abandoned'));
  assert.equal(gate.observed.filter(e => e.kind === 'request').length, 1);
});
