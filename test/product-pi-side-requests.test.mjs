import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { extension } from '../integrations/pi.mjs';
import { contract } from '../integrations/registry.mjs';
import { hash } from '../src/value.mjs';
import { total } from '../src/pricing.mjs';
import { piToolApi } from './pi-tools.mjs';
import { privateTemp } from './private-temp.mjs';

// Pi's own model requests outside the conversation, as its session journal records them (session-manager appendCompaction,
// branchWithSummary, and from 1.0.0 appendUsage): a compaction and a branch summary carry usage but no provider/model (Pi
// makes them with the session's model); a cache warm names the model that served it.
const usage = u => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, ...u });
const compaction = (id, u, extra = {}) => ({
  type: 'compaction',
  id,
  parentId: null,
  timestamp: '2026-10-06T00:00:00.000Z',
  summary: 'S',
  firstKeptEntryId: id,
  tokensBefore: 1000,
  usage: usage(u),
  fromHook: false,
  ...extra
});
const branchSummary = (id, u) => ({
  type: 'branch_summary',
  id,
  parentId: null,
  timestamp: '2026-10-06T00:00:00.000Z',
  fromId: 'leaf',
  summary: 'S',
  usage: usage(u),
  fromHook: false
});
const cacheWarm = (id, u, model = 'model', provider = 'fixture') => ({
  type: 'usage',
  id,
  parentId: null,
  timestamp: '2026-10-06T00:00:00.000Z',
  kind: 'cache_warm',
  provider,
  model,
  usage: usage(u)
});
const card = { cost: { input: 1, output: 2, cache_read: 0.1, cache_write: 1.25 } };

let installations = 0;
function setup(t) {
  const host = 'pi';
  const dir = privateTemp('pi-side-test-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'pricing.json'), JSON.stringify({ at: Date.now(), data: { fixture: { models: { model: card } } } }));
  let now = 1000;
  const handlers = {},
    tools = {},
    entries = [];
  const config = {
    version: 1,
    installationId: `pi-side-test-${++installations}`,
    host,
    hostVersion: contract(host).versions[0],
    payloadHash: hash('test-payload'),
    directory: dir,
    runtimeDirectory: join(dir, 'runtime'),
    activation: 'both',
    config: { mode: 'finish' },
    capabilities: contract(host).capabilities
  };
  const pi = {
    on: (name, fn) => {
      handlers[name] = fn;
    },
    registerTool: tool => {
      tools[tool.name] = tool;
    },
    appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    sendMessage() {},
    ...piToolApi(tools),
    pi: { VERSION: '18.3.5' }
  };
  const ctx = {
    sessionManager: { getSessionId: () => 'native-pi-root', getEntries: () => entries },
    model: { provider: 'fixture', id: 'model' },
    agent: { kind: 'main', id: 'Main' },
    abort() {},
    isIdle: () => false
  };
  const product = extension(pi, config, {
    now: () => ({ wall: now, mono: now, boot: 'test-boot' }),
    fetcher: async () => assert.fail('no pricing network')
  });
  t.after(() => handlers.session_shutdown?.({}, ctx));
  const c = product.controller;
  const start = async prompt => {
    await handlers.before_agent_start({ prompt }, ctx);
    return product.current();
  };
  const ledger = binding => Object.values(c.runtime.read(binding.root).ledger).map(e => e.observation);
  const side = binding => ledger(binding).filter(o => o.id.startsWith('pi-journal:'));
  const reply = () =>
    handlers.message_end(
      { message: { role: 'assistant', provider: 'fixture', model: 'model', stopReason: 'stop', usage: usage({ input: 10, output: 2 }) } },
      ctx
    );
  return {
    c,
    ctx,
    handlers,
    entries,
    start,
    ledger,
    side,
    reply,
    dir,
    advance: ms => {
      now += ms;
    }
  };
}

test('Pi side requests: compaction, branch summary and cache warm each counted once, from the request on, as the served model', async t => {
  const f = setup(t);
  f.entries.push(compaction('before-root', { input: 9999, output: 99 }));
  const binding = await f.start('HURRY UP 5m\nFix the parser.');
  // Automatic compaction after a response (Pi's agent-end check) and an overflow compaction before a retry.
  f.entries.push(compaction('auto', { input: 1200, output: 80, cacheRead: 300 }));
  // A summary an extension supplied (session_before_compact) may come from any model.
  f.entries.push(compaction('hooked', { input: 5000, output: 5 }, { fromHook: true }));
  await f.handlers.context({ messages: [] }, f.ctx);
  await f.handlers.before_provider_request({}, f.ctx);
  f.entries.push(branchSummary('tree', { input: 400, output: 30 }));
  f.entries.push(cacheWarm('warm', { input: 3, output: 1, cacheRead: 7000 }, 'model-2026', 'fixture'));
  await f.reply();
  await f.handlers.tool_result({ toolName: 'bash', toolCallId: 't1' }, f.ctx);
  await f.handlers.agent_settled({}, f.ctx);
  assert.deepEqual(
    f
      .side(binding)
      .map(o => [o.id.split(':').at(-1), o.provider, o.model, o.tokens.input, o.tokens.output, o.tokens.cache_read])
      .sort(),
    [
      ['auto', 'fixture', 'model', 1200, 80, 300],
      ['tree', 'fixture', 'model', 400, 30, 0],
      ['warm', 'fixture', 'model-2026', 3, 1, 7000]
    ].sort(),
    "not the entry before the request, not the extension's summary; the compaction and branch summary as the session's model"
  );
  assert.ok(f.side(binding).every(o => o.participant === binding.agent && o.final === true));
  // A later entry (Pi idle, the request finished) is not counted under it.
  f.entries.push(compaction('idle', { input: 50, output: 5 }));
  await f.handlers.message_end({ message: { role: 'assistant', stopReason: 'stop', usage: usage({}) } }, f.ctx);
  assert.equal(f.side(binding).length, 3, 'each entry once, only while the request runs');
});

test('Pi side requests are swept before the next model request is admitted', async t => {
  const f = setup(t),
    binding = await f.start('HURRY UP 5m\nFix the parser.');
  f.entries.push(compaction('overflow', { input: 700, output: 40 }));
  await f.handlers.context({ messages: [] }, f.ctx);
  assert.deepEqual(
    f.side(binding).map(o => o.tokens.input),
    [700]
  );
});

test('Pi side requests under a cost limit: an unpriced model is tried again and counted once its price is found', async t => {
  const f = setup(t),
    binding = await f.start('HURRY UP 5m $1\nFix the parser.');
  f.ctx.model = { provider: 'fixture', id: 'later-model' };
  f.entries.push(compaction('auto', { input: 100, output: 10 }));
  f.entries.push(cacheWarm('warm', { input: 1, output: 1, cacheRead: 200 }, 'later-model'));
  await f.handlers.context({ messages: [] }, f.ctx);
  await f.reply();
  assert.deepEqual(f.side(binding), [], 'no price yet');
  const file = join(f.c.install.directory, 'pricing.json'),
    cached = JSON.parse(readFileSync(file, 'utf8'));
  cached.data.fixture.models['later-model'] = card;
  writeFileSync(file, JSON.stringify(cached));
  await f.handlers.before_provider_request({}, f.ctx);
  assert.deepEqual(
    f
      .side(binding)
      .map(o => [o.model, Boolean(o.price)])
      .sort(),
    [
      ['later-model', true],
      ['later-model', true]
    ]
  );
  await f.handlers.agent_settled({}, f.ctx);
  assert.equal(f.side(binding).length, 2, 'each once');
  assert.equal(total(f.c.runtime.read(binding.root).ledger).known, true);
});

test('the Pi contract names the side requests it counts', () => {
  assert.ok(
    contract('pi').limitations.some(
      l => /compaction/.test(l) && /branch summary/.test(l) && /cache warm/.test(l) && /while its request runs/.test(l)
    )
  );
});
