import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { hook } from '../integrations/hooks.mjs';
import { Controller } from '../integrations/common.mjs';
import { install } from '../installer/lifecycle.mjs';
import { contract } from '../integrations/registry.mjs';
import { currentLimits, limitsText, limitLabel, fit, cells } from '../integrations/limits.mjs';
import { clock } from '../src/store.mjs';
import { privateTemp } from './private-temp.mjs';

const CLI = fileURLToPath(new URL('../bin/hurry-up.mjs', import.meta.url));

function fixture(t) {
  const dir = privateTemp('hurryup-limits-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    CLAUDE_CONFIG_DIR: join(dir, 'claude'),
    CODEX_HOME: join(dir, 'codex'),
    HURRYUP_HOME: join(dir, 'state')
  };
  for (const key of Object.keys(env)) if (/^(?:T3CODE_)/.test(key)) delete env[key];
  const controllers = new Map();
  const send = (host, event) => {
    if (!controllers.has(host)) {
      const discovery = () => ({ host, version: contract(host).versions.at(-1), available: true, contract: contract(host) });
      const result = install({ host, scope: 'global', activation: 'both', mode: 'stop-now', runtimeConfig: {} }, { env, discovery });
      controllers.set(host, new Controller(join(env.HURRYUP_HOME, 'installations', result.installationId, 'installation.json')));
    }
    return hook(controllers.get(host), { cwd: dir, ...event });
  };
  return { dir, env, send };
}

test('the limits list shows each running request with a limit, in every CLI, until it ends', async t => {
  const f = fixture(t),
    none = { processes: () => false },
    some = { processes: () => true };
  assert.deepEqual(currentLimits(f.env, clock(), none), { running: [], idle: 0 });
  await f.send('claude', {
    session_id: 'a',
    prompt_id: 'a1',
    hook_event_name: 'UserPromptSubmit',
    prompt: 'HURRY UP 10m'
  });
  await f.send('codex', { session_id: 'b', turn_id: 'b1', hook_event_name: 'UserPromptSubmit', prompt: 'hurry up $2' });
  await f.send('claude', { session_id: 'c', prompt_id: 'c1', hook_event_name: 'UserPromptSubmit', prompt: 'Ordinary work' });
  const { running, idle } = currentLimits(f.env, clock(), none);
  assert.equal(idle, 0);
  assert.deepEqual(
    running.map(r => [r.host, r.request]),
    [
      ['claude', 'HURRY UP 10m'],
      ['codex', 'hurry up $2']
    ]
  );
  assert.match(running[0].label, /^(?:10m|9m) left$/);
  assert.equal(running[1].label, 'Model price unavailable. Check pricing or use a time limit. · cost unknown · $2.00 limit');
  // Past the time limit with no step since: reached, as of now.
  const past = clock();
  past.wall += 11 * 60000;
  past.mono += 11 * 60000;
  assert.equal(currentLimits(f.env, past, none).running[0].label, 'limit reached');
  // Ended: not listed.
  await f.send('claude', {
    session_id: 'a',
    prompt_id: 'a1',
    hook_event_name: 'Stop',
    stop_hook_active: false,
    background_tasks: [],
    session_crons: []
  });
  assert.deepEqual(
    currentLimits(f.env, clock(), none).running.map(r => r.host),
    ['codex']
  );
  // No activity for an hour: counted, not listed, once no process of its CLI runs (a CLI that was killed); listed while one
  // runs, since a long tool call sends nothing either.
  const later = clock();
  later.wall += 60 * 60000;
  later.mono += 60 * 60000;
  assert.deepEqual(currentLimits(f.env, later, none), { running: [], idle: 1 });
  assert.deepEqual(
    currentLimits(f.env, later, some).running.map(r => r.host),
    ['codex']
  );
});

// Nothing runs for it and recover has nothing to close, so after an hour it is neither listed nor counted.
test("the limits list shows a request waiting for the user's answer after its turn ended, until an hour without activity", async t => {
  const f = fixture(t),
    none = { processes: () => false };
  await f.send('claude', {
    session_id: 'a',
    prompt_id: 'a1',
    hook_event_name: 'UserPromptSubmit',
    prompt: 'HURRY UP 1m 2m\nHURRY UP and keep it cheap'
  });
  await f.send('claude', {
    session_id: 'a',
    prompt_id: 'a1',
    hook_event_name: 'Stop',
    stop_hook_active: false,
    background_tasks: [],
    session_crons: []
  });
  assert.deepEqual(
    currentLimits(f.env, clock(), none).running.map(r => [r.host, r.request, r.label]),
    [['claude', 'HURRY UP 1m 2m\nHURRY UP and keep it cheap', 'waiting for your answer']]
  );
  const later = clock();
  later.wall += 60 * 60000;
  later.mono += 60 * 60000;
  assert.deepEqual(currentLimits(f.env, later, none), { running: [], idle: 0 });
});

test("the limits list as text: each request's CLI and what is left, then the start of what was asked, no wider than the popup", () => {
  const now = 10 * 60000;
  const lines = limitsText(
    {
      running: [
        {
          host: 'claude',
          request: 'HURRY UP within 10 minutes and under $2: fix the flaky\n parser test in src/parse.ts',
          started: now - 185000,
          label: '7m left · $0.31 of $2.00'
        },
        { host: 'codex', request: 'hurry up, 5 min', started: now - 20000, label: '4m left' },
        {
          host: 'claude',
          request: '赶快：十分钟内修复解析器测试并运行全部测试，然后提交 🚀🚀',
          started: now - 7200000,
          label: 'cost unknown · $2.00 limit'
        }
      ],
      idle: 2
    },
    now,
    64
  );
  assert.deepEqual(lines, [
    'claude · 7m left · $0.31 of $2.00',
    '  HURRY UP within 10 minutes and under $2: fix th…        3m ago',
    '',
    'codex · 4m left',
    '  hurry up, 5 min                                       just now',
    '',
    'claude · cost unknown · $2.00 limit',
    '  赶快：十分钟内修复解析器测试并运行全部测试，然…      2h00m ago',
    '',
    '2 requests have had no activity for at least an hour.'
  ]);
  for (const line of lines) assert.ok(cells(line) <= 64, line);
  assert.deepEqual(limitsText({ running: [], idle: 0 }), ['No active requests with a limit.']);
  assert.deepEqual(limitsText({ running: [], idle: 1 }), [
    'No active requests with a limit.',
    '',
    '1 request has had no activity for at least an hour.'
  ]);
  // Narrow: what is left, then only what was asked, each cut to the width.
  assert.deepEqual(
    limitsText({ running: [{ host: 'codex', request: 'hurry up, 5 min', started: now, label: '4m left' }], idle: 1 }, now, 14),
    ['codex · 4m le…', '  hurry up, 5…', '', '1 request has…']
  );
  // Wide characters and emoji take two cells, also an emoji made of several code points; the cut never splits one.
  assert.deepEqual(
    [
      cells('ab'),
      cells('修复'),
      cells('🚀'),
      cells('é'),
      cells('e\u0301'),
      cells('❤️'),
      cells('❤'),
      cells('👍🏽'),
      cells('👨‍👩‍👧'),
      cells('🇫🇷'),
      cells('1️⃣')
    ],
    [2, 4, 2, 1, 1, 2, 1, 2, 2, 2, 2]
  );
  assert.deepEqual([fit('修复解析', 5), fit('abcdef', 4), fit('a❤️b', 3), fit('a👨‍👩‍👧bc', 4)], ['修复…', 'abc…', 'a…', 'a👨‍👩‍👧…']);
  for (const line of limitsText(
    { running: [{ host: 'codex', request: `fix it ${'❤️'.repeat(40)}`, started: now, label: '4m left' }], idle: 0 },
    now,
    40
  ))
    assert.ok(cells(line) <= 40, line);
});

test('hurry-up limits prints the list, or JSON', t => {
  const f = fixture(t);
  const text = spawnSync(process.execPath, [CLI, 'limits'], { env: f.env, encoding: 'utf8' });
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stdout, 'No active requests with a limit.\n');
  const out = spawnSync(process.execPath, [CLI, 'limits', '--json'], { env: f.env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out.stdout), { version: 1, command: 'limits', ok: true, running: [], idle: 0 });
  assert.equal(spawnSync(process.execPath, [CLI, 'limits', '--host', 'claude'], { env: f.env, encoding: 'utf8' }).status, 64);
});

test('the limit label shows what is left of each limit', () => {
  const receipt = (limits, extra = {}) => ({
    awaiting: false,
    state: {
      intent: { limits },
      elapsed: 3 * 60000,
      triggered: false,
      ledger: {},
      expected: [],
      price: {},
      capabilities: { usage: true },
      inflight: {},
      ...extra
    }
  });
  assert.equal(limitLabel(receipt({ timeMs: 10 * 60000 })), '7m left');
  assert.equal(limitLabel(receipt({ timeMs: 90 * 60000 })), '1h27m left');
  assert.equal(limitLabel(receipt({ timeMs: 3 * 60000 + 40000 })), '40s left');
  assert.equal(limitLabel(receipt({ timeMs: 10 * 60000 }, { triggered: true })), 'limit reached');
  assert.equal(limitLabel({ awaiting: true, state: null }), 'waiting for your answer');
  assert.equal(limitLabel({ awaiting: false, state: null }), null);
  assert.equal(limitLabel(receipt({})), null);
  // A quota limit, in the provider's unit, or unknown until the provider says.
  assert.equal(
    limitLabel(receipt({ quota: { unit: 'requests' } }, { quota: { known: true, used: 12, allowance: 50, unit: 'requests' } })),
    '12 of 50 requests'
  );
  assert.equal(limitLabel(receipt({ quota: { unit: 'requests' } }, { quota: { known: false } })), 'quota unknown');
  // A cost limit: what was spent of it, or the limit alone while the cost is unknown.
  assert.equal(limitLabel(receipt({ cost: '2000000000' })), '$0.00 of $2.00');
  assert.equal(limitLabel(receipt({ timeMs: 10 * 60000, cost: '2000000000' }, { price: null })), '7m left · cost unknown · $2.00 limit');
});

test('limits sanitizes terminal controls in all displayed fields', () => {
  const running = [{ host: 'cli\x1b[0m', request: '\x1b]52;c;secret\x07hello\r\nworld\x00', label: '\x1b[31mactive\x1b[0m', started: 0 }];
  const text = limitsText({ running, idle: 0 }, 0).join(' ');
  assert.doesNotMatch(text, /\p{Cc}|secret/u);
  assert.match(text, /hello world/);
});
